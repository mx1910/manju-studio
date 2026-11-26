import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Provide the initialized offline validation database in MANJU_DATABASE_URL.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
  'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')

const { pool } = await import('../server/db.ts')
const { AgentToolError, createAgentToolDispatcher } = await import('../server/agent-tools.ts')
const roles = ['asset', 'storyboard', 'reviewer', 'director']

function isDenied(code) {
  return (error) => error instanceof AgentToolError && error.code === code
}

async function projectFixture(client, ownerId, name) {
  const [workspaceId, projectId, episodeId, scriptId, approvedId, draftId, currentId] =
    Array.from({ length: 7 }, () => randomUUID())
  const original = `${name}原稿`
  const approvedText = `${name}旧批准稿`
  const draftText = `${name}修订草稿`
  await client.query('INSERT INTO manju_domain.workspaces (id, title) VALUES ($1, $2)', [workspaceId, name])
  await client.query('INSERT INTO manju_domain.workspace_members VALUES ($1, $2, $3)', [workspaceId, ownerId, 'owner'])
  await client.query('INSERT INTO manju_domain.projects (id, workspace_id, title) VALUES ($1, $2, $3)', [projectId, workspaceId, name])
  await client.query('INSERT INTO manju_domain.episodes VALUES ($1, $2, 1, $3)', [projectId, episodeId, name])
  await client.query(
    `INSERT INTO manju_domain.scripts (project_id, episode_id, id, mode, original_text)
     VALUES ($1, $2, $3, 'import', $4)`, [projectId, episodeId, scriptId, original],
  )
  await client.query(
    `INSERT INTO manju_domain.script_versions (project_id, episode_id, script_id, id, ordinal, kind, body)
     VALUES ($1, $2, $3, $4, 1, 'parsed', $5), ($1, $2, $3, $6, 2, 'edited', $7),
            ($1, $2, $3, $8, 3, 'edited', $9)`,
    [projectId, episodeId, scriptId, approvedId, approvedText, draftId, draftText, currentId, `${name}新正式稿`],
  )
  await client.query(
    `INSERT INTO manju_domain.script_approvals (project_id, episode_id, script_version_id, approved_by)
     VALUES ($1, $2, $3, $5), ($1, $2, $4, $5)`, [projectId, episodeId, approvedId, currentId, ownerId],
  )
  await client.query(
    'INSERT INTO manju_domain.episode_script_selections VALUES ($1, $2, $3)', [projectId, episodeId, currentId],
  )
  return { workspaceId, projectId, episodeId, scriptId, approvedId, draftId, original, approvedText, draftText }
}

async function addAsset(client, { projectId }, ownerId, name) {
  const [assetId, approvedId, draftId] = Array.from({ length: 3 }, () => randomUUID())
  const description = `${name}的灰色外套`
  await client.query(
    `INSERT INTO manju_domain.assets (project_id, id, ordinal, kind, name) VALUES ($1, $2, 1, 'character', $3)`,
    [projectId, assetId, name],
  )
  await client.query(
    `INSERT INTO manju_domain.asset_versions (project_id, asset_id, id, revision, description)
     VALUES ($1, $2, $3, 1, $4), ($1, $2, $5, 2, '蓝色外套')`, [projectId, assetId, approvedId, description, draftId],
  )
  await client.query(
    `INSERT INTO manju_domain.asset_approvals (project_id, asset_id, asset_version_id, approved_by)
     VALUES ($1, $2, $3, $4)`, [projectId, assetId, approvedId, ownerId],
  )
  return { approved: { assetId, versionId: approvedId }, draft: { assetId, versionId: draftId }, name, description }
}

async function addRun(client, { projectId, episodeId, scriptId }, requestedBy, versionId) {
  const runId = randomUUID()
  await client.query(
    `INSERT INTO manju_domain.agent_runs
       (project_id, id, episode_id, script_id, script_version_id, requested_by, workflow_version, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, 1, $7)`, [projectId, runId, episodeId, scriptId, versionId, requestedBy, randomUUID()],
  )
  return { projectId, runId }
}

async function addTask(client, { projectId, runId }, role, stepKey, state = 'running') {
  const taskId = randomUUID()
  const token = randomUUID()
  await client.query(
    'INSERT INTO manju_domain.agent_tasks (project_id, run_id, id, role, step_key, state) VALUES ($1, $2, $3, $4, $5, $6)',
    [projectId, runId, taskId, role, stepKey, state],
  )
  await client.query(
    `INSERT INTO manju_domain.agent_attempts (project_id, run_id, task_id, number, state, lease_token, lease_expires_at)
     VALUES ($1, $2, $3, 1, $4, $5, clock_timestamp() + interval '5 minutes')`, [projectId, runId, taskId, state, token],
  )
  return { taskId, token, call: createAgentToolDispatcher(client, token) }
}

async function addArtifact(client, { projectId, runId }, { taskId }, payload) {
  const artifactId = randomUUID()
  const encoded = JSON.stringify(payload)
  const digest = createHash('sha256').update(encoded).digest('hex')
  await client.query(
    `INSERT INTO manju_domain.agent_artifacts
       (project_id, run_id, producer_task_id, attempt_number, id, kind, schema_version, payload, sha256)
     VALUES ($1, $2, $3, 1, $4, 'script_proposal', 1, $5, $6)`, [projectId, runId, taskId, artifactId, encoded, digest],
  )
  return { artifactId, kind: 'script_proposal', schemaVersion: 1, payload }
}

async function bindApprovedArtifact(client, { projectId, runId }, consumer, producer, artifact, ownerId) {
  await client.query(
    `INSERT INTO manju_domain.agent_task_dependencies (project_id, run_id, task_id, upstream_task_id)
     VALUES ($1, $2, $3, $4)`, [projectId, runId, consumer.taskId, producer.taskId],
  )
  await client.query(
    `INSERT INTO manju_domain.review_decisions (project_id, run_id, artifact_id, decision, account_id)
     VALUES ($1, $2, $3, 'approved', $4)`, [projectId, runId, artifact.artifactId, ownerId],
  )
  await client.query(
    `INSERT INTO manju_domain.agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id)
     VALUES ($1, $2, $3, $4, $5)`, [projectId, runId, consumer.taskId, producer.taskId, artifact.artifactId],
  )
}

const client = await pool.connect()
try {
  await client.query('BEGIN')
  const [ownerId, foreignOwnerId, editorId] = Array.from({ length: 3 }, () => randomUUID())
  await client.query('INSERT INTO manju_domain.accounts (id) VALUES ($1), ($2), ($3)', [ownerId, foreignOwnerId, editorId])
  const main = await projectFixture(client, ownerId, '甲方项目')
  const foreign = await projectFixture(client, foreignOwnerId, '乙方项目')
  await client.query('INSERT INTO manju_domain.workspace_members VALUES ($1, $2, $3)', [main.workspaceId, editorId, 'editor'])
  const asset = await addAsset(client, main, ownerId, '送信人')
  const foreignAsset = await addAsset(client, foreign, foreignOwnerId, '另一项目的送信人')

  const originalRun = await addRun(client, main, ownerId, null)
  const originalWriter = await addTask(client, originalRun, 'writer', 'original')
  assert.deepEqual(await originalWriter.call('script.read', {}), {
    scriptId: main.scriptId, versionId: null, mode: 'import', text: main.original,
  })
  await assert.rejects(originalWriter.call('asset.readApproved', asset.approved), isDenied('forbidden'))
  const originalReviewer = await addTask(client, originalRun, 'reviewer', 'original-review')
  await assert.rejects(originalReviewer.call('script.read', {}), isDenied('unavailable'))

  const draftRun = await addRun(client, main, ownerId, main.draftId)
  const draftWriter = await addTask(client, draftRun, 'writer', 'draft')
  const draftReviewer = await addTask(client, draftRun, 'reviewer', 'draft-review')
  const draftOutput = { scriptId: main.scriptId, versionId: main.draftId, mode: 'import', text: main.draftText }
  assert.deepEqual(await draftWriter.call('script.read', {}), draftOutput)
  await assert.rejects(draftReviewer.call('script.read', {}), isDenied('unavailable'))
  await client.query(
    `INSERT INTO manju_domain.script_approvals (project_id, episode_id, script_version_id, approved_by)
     VALUES ($1, $2, $3, $4)`, [main.projectId, main.episodeId, main.draftId, ownerId],
  )
  assert.deepEqual(await draftReviewer.call('script.read', {}), draftOutput)

  const approvedRun = await addRun(client, main, editorId, main.approvedId)
  const producer = await addTask(client, approvedRun, 'writer', 'producer', 'succeeded')
  const bound = await addArtifact(client, approvedRun, producer, { title: '已绑定提案', sceneCount: 3 })
  const unbound = await addArtifact(client, approvedRun, producer, { title: '未绑定提案', sceneCount: 2 })
  const readers = new Map()
  for (const role of roles) {
    const task = await addTask(client, approvedRun, role, role)
    readers.set(role, task)
    assert.deepEqual(await task.call('script.read', {}), {
      scriptId: main.scriptId, versionId: main.approvedId, mode: 'import', text: main.approvedText,
    })
    assert.deepEqual(await task.call('asset.readApproved', asset.approved), {
      ...asset.approved, kind: 'character', name: asset.name, description: asset.description,
    })
  }
  const consumer = readers.get('asset')
  await bindApprovedArtifact(client, approvedRun, consumer, producer, bound, ownerId)
  await client.query(
    `INSERT INTO manju_domain.review_decisions (project_id, run_id, artifact_id, decision, account_id)
     VALUES ($1, $2, $3, 'approved', $4)`,
    [approvedRun.projectId, approvedRun.runId, unbound.artifactId, ownerId],
  )
  assert.deepEqual(await consumer.call('handoff.read', { artifactId: bound.artifactId }), bound)
  await assert.rejects(consumer.call('handoff.read', { artifactId: unbound.artifactId }), isDenied('unavailable'))
  await assert.rejects(readers.get('storyboard').call('handoff.read', { artifactId: bound.artifactId }), isDenied('unavailable'))
  await assert.rejects(consumer.call('asset.readApproved', asset.draft), isDenied('unavailable'))
  await assert.rejects(consumer.call('asset.readApproved', foreignAsset.approved), isDenied('unavailable'))

  const foreignRun = await addRun(client, foreign, foreignOwnerId, foreign.approvedId)
  const foreignProducer = await addTask(client, foreignRun, 'writer', 'producer', 'succeeded')
  const foreignArtifact = await addArtifact(client, foreignRun, foreignProducer, { title: '外部项目提案' })
  await assert.rejects(consumer.call('handoff.read', { artifactId: foreignArtifact.artifactId }), isDenied('unavailable'))
  await assert.rejects(consumer.call('script.read', { projectId: foreign.projectId }), isDenied('invalid_arguments'))
  await assert.rejects(consumer.call('handoff.read', { artifactId: 'not-an-id' }), isDenied('invalid_arguments'))
  await assert.rejects(consumer.call('asset.readApproved', { ...asset.approved, role: 'director' }), isDenied('invalid_arguments'))
  await assert.rejects(consumer.call('workspace.list', {}), isDenied('unknown_tool'))
  assert.throws(() => createAgentToolDispatcher(client, 'invalid-token'), isDenied('inactive_lease'))
  await assert.rejects(createAgentToolDispatcher(client, randomUUID())('script.read', {}), isDenied('inactive_lease'))
  await assert.rejects(producer.call('script.read', {}), isDenied('inactive_lease'))

  await client.query(
    `UPDATE manju_domain.agent_attempts SET lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE lease_token = $1`, [originalWriter.token],
  )
  await assert.rejects(originalWriter.call('script.read', {}), isDenied('inactive_lease'))
  await client.query(
    `UPDATE manju_domain.agent_tasks SET state = 'cancelled'
       WHERE project_id = $1 AND run_id = $2 AND id = $3`, [draftRun.projectId, draftRun.runId, draftWriter.taskId],
  )
  await assert.rejects(draftWriter.call('script.read', {}), isDenied('inactive_lease'))
  await client.query(
    `UPDATE manju_domain.workspace_members SET role = 'viewer' WHERE workspace_id = $1 AND account_id = $2`,
    [main.workspaceId, editorId],
  )
  await assert.rejects(consumer.call('handoff.read', { artifactId: bound.artifactId }), isDenied('inactive_lease'))
} finally {
  try {
    await client.query('ROLLBACK')
  } finally {
    client.release()
    await pool.end()
  }
}

console.log('SAAS-06 PASS: approved exact versions and bound handoffs only, project and role isolation, and live lease/membership checks.')
