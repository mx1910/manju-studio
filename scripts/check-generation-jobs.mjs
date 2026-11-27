import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Set MANJU_DATABASE_URL to the disposable validation database.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
  'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')

const { pool } = await import('../server/db.ts')
const { submitConfirmedGenerationJob, submitGenerationJob } = await import('../server/generation-jobs.ts')
const {
  claimGenerationJob, recordGenerationSubmission, finishGenerationJob,
  recoverExpiredGenerationJobs, resolveUncertainGenerationJob,
} = await import('../server/generation-worker.ts')

async function request(path, status, { method = 'GET', session, body } = {}) {
  const response = await fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(method === 'GET' ? {} : { Origin: origin.origin }),
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(response.status, status, `${method} ${path}`)
  return response
}

function post(body, session) {
  return { method: 'POST', body, session }
}

async function json(path, status, options) {
  return (await request(path, status, options)).json()
}

async function signUp(displayName) {
  const response = await request('/auth/register', 201, post({
    email: `generation-check-${randomUUID()}@example.com`,
    password: randomUUID(),
    displayName,
  }))
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a local session for the validation account.')
  const { user } = await response.json()
  return { userId: user.id, session: cookie.split(';', 1)[0] }
}

async function fixture(title, { session }) {
  const { id: projectId } = await json('/projects', 201, post({ title }, session))
  const path = `/projects/${projectId}`
  const imported = await json(`${path}/script`, 201, post({
    mode: 'import', localOnly: true, text: '第1场：小院\n林夏：等天亮再出发。',
  }, session))
  assert.equal(imported.versions.length, 1)
  await json(`${path}/script/approve`, 200, post({ versionId: imported.versions[0].id }, session))
  const { shots } = await json(`${path}/shots/from-script`, 200, post({}, session))
  assert.equal(shots.length, 1)
  const [{ id: shotId }] = shots
  const { manifests } = await json(`${path}/shots/${shotId}/manifests`, 200, post({}, session))
  assert.equal(manifests.length, 1)
  const [{ id: manifestId }] = manifests
  const { rows: [manifest] } = await pool.query(
    'SELECT episode_id FROM manju_domain.generation_manifests WHERE project_id = $1 AND shot_id = $2 AND id = $3',
    [projectId, shotId, manifestId],
  )
  assert(manifest, 'The HTTP app and validation script must use the same database.')
  return { projectId, episodeId: manifest.episode_id, shotId, manifestId }
}

async function fund(accountId, availableUnits) {
  await pool.query(
    'INSERT INTO manju_domain.generation_budgets (account_id, available_units, held_units) VALUES ($1, $2, 0)',
    [accountId, availableUnits],
  )
}

async function checkBalance(accountId, availableUnits, heldUnits) {
  const { rows: [balance] } = await pool.query(
    'SELECT available_units, held_units FROM manju_domain.generation_budgets WHERE account_id = $1', [accountId],
  )
  assert(balance, 'Expected a funded validation account.')
  assert.deepEqual([Number(balance.available_units), Number(balance.held_units)], [availableUnits, heldUnits])
}

function checkScope(job, fixture) {
  const { projectId, episodeId, shotId, manifestId } = job
  assert.deepEqual({ projectId, episodeId, shotId, manifestId }, fixture)
}

try {
  const { rows: [{ occupied }] } = await pool.query(
    'SELECT EXISTS (SELECT 1 FROM manju_domain.generation_jobs) AS occupied',
  )
  assert.equal(occupied, false, 'Use a fresh database so validation cannot claim any pre-existing jobs.')
  const owner = await signUp('任务验收甲')
  const other = await signUp('任务验收乙')
  await request('/auth/profile', 401, { method: 'PATCH', body: { displayName: '未登录修改' } })
  await request('/auth/profile', 400, { method: 'PATCH', session: owner.session, body: { displayName: '   ' } })
  const profile = await json('/auth/profile', 200, { method: 'PATCH', session: owner.session, body: { displayName: '  任务账户甲  ' } })
  assert.equal(profile.user.id, owner.userId)
  assert.equal(profile.user.displayName, '任务账户甲')
  assert.deepEqual(await json('/auth/session', 200, { session: owner.session }), profile)
  assert.equal((await json('/auth/session', 200, { session: other.session })).user.displayName, '任务验收乙')
  const ownerFixture = await fixture('任务验收项目甲', owner)
  const otherFixture = await fixture('任务验收项目乙', other)
  await fund(owner.userId, 10)
  await fund(other.userId, 20)

  const ownerPath = `/projects/${ownerFixture.projectId}/generation/jobs`
  const otherPath = `/projects/${otherFixture.projectId}/generation/jobs`
  const usagePath = `/projects/${ownerFixture.projectId}/generation/usage`
  await request(usagePath, 404, { session: other.session })
  const submission = {
    ...ownerFixture, userId: owner.userId, kind: 'image', reservedUnits: 6, idempotencyKey: randomUUID(),
  }
  await assert.rejects(submitGenerationJob({ ...submission, userId: other.userId }), { status: 404 })
  await assert.rejects(submitGenerationJob({ ...submission, manifestId: otherFixture.manifestId }), { status: 404 })
  await request(ownerPath, 404, { session: other.session })
  await request(ownerPath, 401)
  await checkBalance(owner.userId, 10, 0)
  await checkBalance(other.userId, 20, 0)

  const [job, replay] = await Promise.all([submitGenerationJob(submission), submitGenerationJob(submission)])
  assert.deepEqual(job, replay, 'Concurrent replays must return the same job.')
  checkScope(job, ownerFixture)
  assert.equal(job.kind, 'image')
  assert.equal(job.state, 'queued')
  assert.equal(job.reservedUnits, 6)
  await checkBalance(owner.userId, 4, 6)
  const activeUsage = await json(usagePath, 200, { session: owner.session })
  assert.deepEqual(activeUsage.account, { availableUnits: '4', reservedUnits: '6' })
  assert.deepEqual(activeUsage.image, { usedUnits: '0', reservedUnits: '6', taskCount: '1' })
  await assert.rejects(submitGenerationJob({ ...submission, kind: 'video' }), { status: 409 })
  assert.deepEqual(await json(ownerPath, 200, { session: owner.session }), [job])
  assert.deepEqual(await json(otherPath, 200, { session: other.session }), [])
  const jobPath = `${ownerPath}/${job.id}`
  assert.deepEqual(await json(jobPath, 200, { session: owner.session }), job)
  await request(jobPath, 404, { session: other.session })
  await request(`${otherPath}/${job.id}`, 404, { session: other.session })

  const claimResults = await Promise.all([claimGenerationJob(), claimGenerationJob()])
  const claims = claimResults.filter(Boolean)
  assert.equal(claims.length, 1, 'Concurrent workers must not take the same queued job.')
  const [claim] = claims
  checkScope(claim, ownerFixture)
  assert.equal(claim.jobId, job.id)
  assert.equal(claim.kind, job.kind)
  assert.equal((await json(jobPath, 200, { session: owner.session })).state, 'running')
  await assert.rejects(recordGenerationSubmission({ ...claim, leaseToken: randomUUID() }, randomUUID()), { status: 409 })
  await recordGenerationSubmission(claim, `fixture-${randomUUID()}`)
  await assert.rejects(finishGenerationJob(claim, { state: 'succeeded', actualUnits: 7 }), { status: 409 })
  await checkBalance(owner.userId, 4, 6)
  await finishGenerationJob(claim, { state: 'succeeded', actualUnits: 4 })
  const complete = await json(jobPath, 200, { session: owner.session })
  assert.equal(complete.state, 'succeeded')
  assert.equal(complete.actualUnits, 4)
  assert.deepEqual(await submitGenerationJob(submission), complete)
  await assert.rejects(finishGenerationJob(claim, { state: 'succeeded', actualUnits: 4 }), { status: 409 })
  await checkBalance(owner.userId, 6, 0)

  const videoPath = `/projects/${ownerFixture.projectId}/shots/${ownerFixture.shotId}/manifests`
  const videoProject = await json(videoPath, 200, post({ kind: 'video' }, owner.session))
  const videoManifest = videoProject.manifests.find(({ generation }) => generation?.kind === 'video')
  assert(videoManifest)
  await assert.rejects(submitGenerationJob({ ...submission, kind: 'video', idempotencyKey: randomUUID() }), { status: 422 })
  const competing = await Promise.allSettled([1, 2].map(() => submitGenerationJob({
    ...submission, kind: 'video', manifestId: videoManifest.id, reservedUnits: 4, idempotencyKey: randomUUID(),
  })))
  const admitted = competing.filter(result => result.status === 'fulfilled')
  const refused = competing.filter(result => result.status === 'rejected')
  assert.equal(admitted.length, 1, 'Only one reservation can fit the remaining balance.')
  assert.equal(refused.length, 1)
  assert.equal(refused[0].reason.status, 409)
  const uncertainJob = admitted[0].value
  await checkBalance(owner.userId, 2, 4)

  const expired = await claimGenerationJob()
  assert.equal(expired?.jobId, uncertainJob.id)
  const externalId = `fixture-${randomUUID()}`
  await recordGenerationSubmission(expired, externalId)
  const update = await pool.query(
    `UPDATE manju_domain.generation_jobs SET lease_expires_at = clock_timestamp() - interval '1 second'
     WHERE project_id = $1 AND id = $2 AND lease_token = $3`,
    [expired.projectId, expired.jobId, expired.leaseToken],
  )
  assert.equal(update.rowCount, 1)
  await assert.rejects(finishGenerationJob(expired, { state: 'failed', actualUnits: 0 }), { status: 409 })
  assert([0, 1].includes(await recoverExpiredGenerationJobs()), 'The background sweep may recover the expired job first.')
  assert.equal(await recoverExpiredGenerationJobs(), 0)
  assert.equal(await claimGenerationJob(), null, 'An uncertain job must not be automatically resubmitted.')
  const uncertainPath = `${ownerPath}/${uncertainJob.id}`
  const uncertain = await json(uncertainPath, 200, { session: owner.session })
  assert.equal(uncertain.state, 'uncertain')
  assert.equal(uncertain.actualUnits, null)
  const { rows: [receipt] } = await pool.query(
    'SELECT external_task_id, lease_token, lease_expires_at FROM manju_domain.generation_jobs WHERE project_id = $1 AND id = $2',
    [expired.projectId, expired.jobId],
  )
  assert.deepEqual(receipt, { external_task_id: externalId, lease_token: null, lease_expires_at: null })
  await checkBalance(owner.userId, 2, 4)
  await assert.rejects(finishGenerationJob(expired, { state: 'failed', actualUnits: 0 }), { status: 409 })
  const resolution = { state: 'failed', actualUnits: 1 }
  const jobRef = { projectId: expired.projectId, jobId: expired.jobId }
  await assert.rejects(resolveUncertainGenerationJob({ ...jobRef, projectId: otherFixture.projectId }, resolution), { status: 404 })
  await resolveUncertainGenerationJob(jobRef, resolution)
  const resolved = await json(uncertainPath, 200, { session: owner.session })
  assert.equal(resolved.state, 'failed')
  assert.equal(resolved.actualUnits, 1)
  await assert.rejects(resolveUncertainGenerationJob(jobRef, resolution), { status: 409 })
  await checkBalance(owner.userId, 5, 0)
  await checkBalance(other.userId, 20, 0)
  const { rows: settlements } = await pool.query(
    `SELECT job_id, outcome, actual_units, reserved_units
       FROM manju_domain.generation_settlements WHERE project_id = $1`, [ownerFixture.projectId],
  )
  assert.equal(settlements.length, 2)
  assert.deepEqual(new Map(settlements.map(({ job_id, outcome, actual_units, reserved_units }) =>
    [job_id, [outcome, actual_units, reserved_units]])), new Map([
    [job.id, ['succeeded', 4, 6]],
    [uncertainJob.id, ['failed', 1, 4]],
  ]))

  const { rows: [imageManifest] } = await pool.query(
    'SELECT sha256 FROM manju_domain.generation_manifests WHERE project_id = $1 AND shot_id = $2 AND id = $3',
    [ownerFixture.projectId, ownerFixture.shotId, ownerFixture.manifestId],
  )
  const imageRequest = {
    ...ownerFixture, userId: owner.userId, kind: 'image', reservedUnits: 3, idempotencyKey: randomUUID(),
  }
  let quoteChecks = 0
  const approval = {
    providerId: 'local-fixture', modelId: 'image@fixture', manifestHash: imageManifest.sha256,
    async checkCurrentQuote() { quoteChecks += 1 },
  }
  await assert.rejects(submitConfirmedGenerationJob(imageRequest, {
    ...approval, async checkCurrentQuote() { throw Object.assign(new Error('Changed quote'), { status: 409 }) },
  }), { status: 409 })
  await checkBalance(owner.userId, 5, 0)
  const [imageJob, repeated] = await Promise.all([
    submitConfirmedGenerationJob(imageRequest, approval), submitConfirmedGenerationJob(imageRequest, approval),
  ])
  assert.deepEqual(imageJob, repeated)
  assert.equal(quoteChecks, 1)
  await checkBalance(owner.userId, 2, 3)
  await assert.rejects(submitConfirmedGenerationJob(imageRequest, { ...approval, modelId: 'other@fixture' }), { status: 409 })
  await assert.rejects(submitConfirmedGenerationJob({ ...imageRequest, reservedUnits: 2 }, approval), { status: 409 })
  await assert.rejects(submitGenerationJob({ ...imageRequest, kind: 'image' }), { status: 409 })
  const { rows: [storedApproval] } = await pool.query(
    'SELECT provider_id, model_id, manifest_sha256 FROM manju_domain.generation_job_approvals WHERE project_id = $1 AND job_id = $2',
    [imageJob.projectId, imageJob.id],
  )
  assert.deepEqual(storedApproval, {
    provider_id: approval.providerId, model_id: approval.modelId, manifest_sha256: approval.manifestHash,
  })
  const imageClaim = await claimGenerationJob()
  assert.equal(imageClaim?.jobId, imageJob.id)
  await finishGenerationJob(imageClaim, { state: 'failed', actualUnits: 0 })
  await checkBalance(owner.userId, 5, 0)
  const cancelInput = { ...submission, reservedUnits: 2, idempotencyKey: randomUUID() }
  const cancelTarget = await submitGenerationJob(cancelInput)
  assert.equal(cancelTarget.canCancel, true)
  await checkBalance(owner.userId, 3, 2)
  const cancelPath = `${ownerPath}/${cancelTarget.id}/cancel`
  await request(cancelPath, 404, post({}, other.session))
  const [cancelled, sameCancellation] = await Promise.all([
    json(cancelPath, 200, post({}, owner.session)), json(cancelPath, 200, post({}, owner.session)),
  ])
  assert.deepEqual(cancelled, sameCancellation)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.actualUnits, null)
  assert.equal(cancelled.canCancel, false)
  assert.deepEqual(await submitGenerationJob(cancelInput), cancelled)
  await checkBalance(owner.userId, 5, 0)
  assert.equal(await claimGenerationJob(), null)
  assert.deepEqual(await json(usagePath, 200, { session: owner.session }), {
    projectId: ownerFixture.projectId,
    account: { availableUnits: '5', reservedUnits: '0' },
    image: { usedUnits: '4', reservedUnits: '0', taskCount: '3' },
    video: { usedUnits: '1', reservedUnits: '0', taskCount: '1' },
  })
  const listedJobs = await json(ownerPath, 200, { session: owner.session })
  assert.deepEqual(await json(ownerPath + '?limit=2', 200, { session: owner.session }), listedJobs.slice(0, 2))
  assert.deepEqual(await json(ownerPath + '?limit=2&before=' + listedJobs[1].id, 200, { session: owner.session }), listedJobs.slice(2))
  assert.deepEqual(await json(ownerPath + '?kind=image&state=cancelled', 200, { session: owner.session }), [cancelled])
  await request(ownerPath + '?limit=101', 400, { session: owner.session })
  console.log('SAAS-04 PASS: job ownership, replay and reservation limits, exclusive claims, exact settlement, and uncertain-state recovery.')
} finally {
  await pool.end()
}
