import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const database = URL.parse(process.env.MANJU_DATABASE_URL ?? '')
assert(database && ['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/manju_acceptance_[a-f0-9]{32}$/u.test(database.pathname) && !database.search && !database.hash,
'Use the local acceptance runner to create a disposable database for this check.')

const { pool, transaction } = await import('../server/db.ts')
const { agnesConfig, AgnesHttpError } = await import('../server/agnes.ts')
const { buildAssetImagePrompt, hashAssetImagePlan, matchesPendingAssetImagePlan } = await import('../server/asset-image-jobs.ts')
const { processAssetImageJob, recoverSubmittedAssetImages, resolveUncertainAssetImageJob } =
  await import('../server/asset-image-worker.ts')
const { provisionProject } = await import('../server/model/project-store.ts')
const { readProjectState } = await import('../server/model/read-project.ts')
const { writeProjectState } = await import('../server/model/write-project.ts')
const { prepareImage, saveGeneratedImage } = await import('../server/media.ts')
const { lockGenerationBudget, reserveGenerationUnits } = await import('../server/generation-jobs.ts')

assert.equal(agnesConfig, null, 'The fixture must run without provider credentials.')
// Fingerprints from 0.5.0 for this exact input. A changed style must not adopt the old paid request.
const priorHashes = {
  character: '5eecc11984c5f509a00ff26027af2c31be42eebe2a6c6307ef16bffbaa789aa1',
  look: '34e5be6524dd5e46071e3c6b23efae5c6c6f62a5f1ef29d3092950e1910e6ebb',
  prop: '6e367dfddf8e86ae12a476c40bc54431a78618326537394cb5f6140259802045',
  location: '549ea246879c2938056fe7689b75c063a2cb381b3365595a1119ff2710575490',
  style: '32bdacd8580525d455757859fa2854f0e4a7c01f533437ad78a50ff9a6407848',
}
for (const [kind, priorHash] of Object.entries(priorHashes)) {
  const version = { kind, name: 'continuity', description: 'fixed', details: { shape: 'circle', state: 'closed' }, visual_style: 'paper' }
  const scope = { projectId: 'project', assetId: 'asset', accountId: 'account' }
  const snapshot = { prompt: buildAssetImagePrompt(version), aspect: kind === 'location' || kind === 'character' ? '16:9' : '1:1', modelId: 'fixture' }
  const planHash = hashAssetImagePlan(scope.projectId, scope.assetId, 'version', snapshot, 1)
  const plan = { snapshot, quote: { planHash, versionId: 'version', estimatedUnits: 1 } }
  assert.notEqual(planHash, priorHash)
  assert(matchesPendingAssetImagePlan(scope, version, plan, priorHash), kind)
  assert.equal(matchesPendingAssetImagePlan(scope, { ...version, visual_style: 'oil' }, plan, priorHash), false)
  if (kind === 'character') {
    const oldSnapshot = { ...snapshot, aspect: '1:1', prompt: buildAssetImagePrompt(version, 'single-view') }
    const oldHash = hashAssetImagePlan(scope.projectId, scope.assetId, 'version', oldSnapshot, 1)
    assert(matchesPendingAssetImagePlan(scope, version, plan, oldHash))
    assert.equal(matchesPendingAssetImagePlan(scope, version, plan,
      hashAssetImagePlan(scope.projectId, scope.assetId, 'version', { ...oldSnapshot, aspect: '16:9' }, 1)), false)
  }
}
const accountId = randomUUID()
const projectId = randomUUID()
const assetId = randomUUID()
const baseVersionId = randomUUID()
const units = 7
const snapshot = { prompt: 'Pinned mock asset prompt', aspect: '1:1', modelId: 'agnes-image-2.5-flash' }
const digest = hashAssetImagePlan(projectId, assetId, baseVersionId, snapshot, units)
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')
const priorImage = prepareImage('existing.png', bytes)
const createdAt = new Date()
const baseVersion = {
  id: baseVersionId, description: '既有角色版本', createdAt: createdAt.toISOString(), approvedAt: createdAt.toISOString(),
  mediaIds: [priorImage.metadata.id],
  profile: {
    type: 'character', appearance: '黑色短发', physique: '中等身材', identifyingFeatures: '绿色围巾',
    referenceViews: [{ mediaId: priorImage.metadata.id, view: 'front' }],
  },
}

async function enqueue({ state = 'queued', submitted = false, hash = digest } = {}) {
  const id = randomUUID()
  await transaction(async (client) => {
    await lockGenerationBudget(client, accountId)
    await reserveGenerationUnits(client, accountId, units)
    await client.query(`
      INSERT INTO manju_domain.asset_image_jobs (
        project_id, id, asset_id, base_version_id, idempotency_key, requested_by, state, snapshot, snapshot_sha256,
        reserved_units, lease_token, lease_expires_at, submission_started_at
      ) VALUES ($1, $2, $3, $4, $2, $5, $6, $7, $8, $9, $10,
        CASE WHEN $10::uuid IS NOT NULL THEN clock_timestamp() - interval '1 second' END,
        CASE WHEN $11 THEN clock_timestamp() - interval '10 minutes' END)
    `, [projectId, id, assetId, baseVersionId, accountId, state, snapshot, hash, units,
      state === 'running' ? randomUUID() : null, submitted])
  })
  return id
}

async function job(id) {
  const { rows: [row] } = await pool.query(`
    SELECT job.state, job.actual_units, job.lease_token, job.lease_expires_at, job.submission_started_at, job.result_version_id,
           job.failure_code, settlement.outcome
    FROM manju_domain.asset_image_jobs job
    LEFT JOIN manju_domain.asset_image_settlements settlement ON (settlement.project_id, settlement.job_id) = (job.project_id, job.id)
    WHERE (job.project_id, job.id) = ($1, $2)
  `, [projectId, id])
  return row
}

async function balance() {
  const { rows: [row] } = await pool.query('SELECT available_units, held_units FROM manju_domain.generation_budgets WHERE account_id = $1', [accountId])
  return [Number(row.available_units), Number(row.held_units)]
}

let submissions = 0
async function mockImage(prompt) {
  submissions++
  assert.deepEqual(prompt, snapshot)
  return { mime: 'image/png', bytes }
}

try {
  await transaction(async (client) => {
    await client.query(`
      INSERT INTO public.users (id, email, display_name, password_salt, password_hash)
      VALUES ($1, $2, '资产图片验收', 'unused', 'unused')
    `, [accountId, `${accountId}@example.com`])
    await client.query('INSERT INTO public.projects (id, owner_id, title) VALUES ($1, $2, $3)', [projectId, accountId, '图片验证'])
    await provisionProject(client, projectId, accountId, '图片验证', createdAt)
    await client.query('INSERT INTO manju_domain.generation_budgets (account_id, available_units) VALUES ($1, 70)', [accountId])
    const previous = await readProjectState(client, projectId)
    await saveGeneratedImage(client, projectId, priorImage)
    await writeProjectState(client, projectId, accountId, previous, {
      ...previous, assets: [{
        id: assetId, type: 'character', name: '纸鸟', versions: [baseVersion], approvedVersionId: baseVersionId,
      }],
    }, false)
  })

  const success = await enqueue()
  assert.deepEqual(await balance(), [63, 7])
  assert.deepEqual((await Promise.all([processAssetImageJob(units, mockImage), processAssetImageJob(units, mockImage)])).sort(), [false, true])
  assert.equal(submissions, 1)
  const successfulJob = await job(success)
  assert.equal(successfulJob.state, 'succeeded')
  assert.equal(successfulJob.actual_units, units)
  assert.equal(successfulJob.outcome, 'succeeded')
  assert(successfulJob.submission_started_at && !successfulJob.lease_token)
  const project = await transaction(client => readProjectState(client, projectId))
  const asset = project.assets[0]
  assert.equal(asset.approvedVersionId, baseVersionId)
  assert.deepEqual(asset.versions[0], baseVersion)
  const result = asset.versions.find(version => version.id === successfulJob.result_version_id)
  assert.equal(result.approvedAt, undefined)
  assert.equal(result.description, baseVersion.description)
  assert.deepEqual(result.profile, baseVersion.profile)
  assert.equal(result.mediaIds.length, 2)
  assert.equal(result.mediaIds[0], baseVersion.mediaIds[0])
  assert(project.media.some(image => image.id === result.mediaIds[1] && image.mime === 'image/png'))
  assert.deepEqual(await balance(), [63, 0])

  const refused = await enqueue()
  await processAssetImageJob(units, async () => { throw new AgnesHttpError(422) })
  assert.equal((await job(refused)).outcome, 'failed')
  assert.equal((await job(refused)).actual_units, 0)
  assert.deepEqual(await balance(), [63, 0])

  const uncertain = await enqueue()
  await processAssetImageJob(units, async () => { throw new Error('mock timeout') })
  assert.equal((await job(uncertain)).state, 'uncertain')
  assert.equal((await job(uncertain)).outcome, null)
  assert.equal((await job(uncertain)).actual_units, null)
  assert.deepEqual(await balance(), [56, 7])
  assert.equal(await processAssetImageJob(units, mockImage), false)
  await resolveUncertainAssetImageJob({ projectId, jobId: uncertain })
  await assert.rejects(resolveUncertainAssetImageJob({ projectId, jobId: uncertain }), error => error.status === 409)
  assert.deepEqual(await balance(), [63, 0])

  const submitted = await enqueue({ state: 'running', submitted: true })
  await recoverSubmittedAssetImages()
  assert.equal((await job(submitted)).state, 'uncertain')
  assert.equal(await processAssetImageJob(units, mockImage), false)
  await resolveUncertainAssetImageJob({ projectId, jobId: submitted })
  const expiredBeforeSubmission = await enqueue({ state: 'running' })
  await processAssetImageJob(units, mockImage)
  assert.equal((await job(expiredBeforeSubmission)).outcome, 'succeeded')
  assert.equal(submissions, 2)

  const invalid = await enqueue({ hash: '0'.repeat(64) })
  await processAssetImageJob(units, mockImage)
  assert.equal((await job(invalid)).failure_code, 'invalid_plan')
  assert.equal((await job(invalid)).actual_units, 0)
  assert.equal((await job(invalid)).submission_started_at, null)
  assert.equal(submissions, 2)
  assert.deepEqual(await balance(), [56, 0])
  console.log('Asset image worker PASS: isolated claim, pinned unapproved clone, lease recovery, uncertain closure and exact reservation settlement (mock provider).')
} finally {
  await pool.end()
}
