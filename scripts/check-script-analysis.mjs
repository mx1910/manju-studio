import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const checkLeaseRecovery = process.argv[3] === '--lease-recovery'

let pool
if (process.env.MANJU_DATABASE_URL) {
  const database = new URL(process.env.MANJU_DATABASE_URL)
  assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
    && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
    'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')
  const databaseModule = await import('../server/db.ts')
  pool = databaseModule.pool
}
assert(!checkLeaseRecovery || pool,
  'Lease recovery requires a disposable local PostgreSQL database shared with the validation app.')

const action = '  动作：窗外飘落一只纸鹤🪶。\r\n\t林夏把纸鹤放在书桌上。'
const dialogue = '林夏（低声）：先等我打开信。'
const narration = '旁白：两年前的那场雨还没停。'
const voiceOver = '小周（画外音）：你的信还在这里。'
const secondDialogue = '小周：末班车到了。🚋'
const script = [
  '时间：黎明',
  '第1场：旧书房',
  '地点：旧书房',
  '人物：林夏、小周',
  action,
  '',
  dialogue,
  narration,
  voiceOver,
  '',
  '第2场：车站',
  '地点：废弃站台',
  secondDialogue,
  '',
  '第3场：空镜',
  '地点：远山',
].join('\r\n')

function segment(kind, text, speaker) {
  const start = script.indexOf(text)
  assert(start >= 0)
  return { kind, start, end: start + text.length, text, ...(speaker ? { speaker } : {}) }
}

const expectedSegments = [
  [
    segment('action', action),
    segment('dialogue', dialogue, '林夏'),
    segment('narration', narration),
    segment('narration', voiceOver, '小周'),
  ],
  [segment('dialogue', secondDialogue, '小周')],
  [],
]

async function request(path, { method = 'GET', session, body } = {}) {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(method === 'GET' ? {} : { Origin: origin.origin }),
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
}

function post(body, session) {
  return { method: 'POST', body, session }
}

async function json(path, status, options) {
  const response = await request(path, options)
  assert.equal(response.status, status, `${options?.method ?? 'GET'} ${path}`)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', post({
    email: `script-analysis-check-${randomUUID()}@example.com`,
    password: randomUUID(),
    displayName,
  }))
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a validation account session.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

async function verifyPersistence({ id: projectId, source }, { id: versionId, scenes }, ownerId) {
  const { rows: runs } = await pool.query(
    `SELECT id, episode_id, script_id, script_version_id, requested_by, workflow_key, workflow_version
       FROM manju_domain.agent_runs WHERE project_id = $1`, [projectId],
  )
  assert.equal(runs.length, 1, 'Only the explicitly analyzed version should have a workflow run.')
  const [run] = runs
  assert.equal(run.workflow_key, 'script.analysis')
  assert.equal(run.workflow_version, 1)
  assert.equal(run.script_version_id, versionId)
  assert.equal(run.script_id, source.id)
  assert.equal(run.requested_by, ownerId)
  const scope = [projectId, run.id]

  const { rows: tasks } = await pool.query(
    `SELECT id, step_key, role, state FROM manju_domain.agent_tasks
       WHERE project_id = $1 AND run_id = $2 ORDER BY step_key`, scope,
  )
  assert.deepEqual(tasks.map(({ step_key, role, state }) => [step_key, role, state]), [
    ['script.analysis.extract', 'writer', 'succeeded'],
    ['script.analysis.review', 'reviewer', 'succeeded'],
  ])
  const [writer, reviewer] = tasks
  const { rows: attempts } = await pool.query(
    `SELECT task_id, number, state FROM manju_domain.agent_attempts
       WHERE project_id = $1 AND run_id = $2`, scope,
  )
  assert.equal(attempts.length, 2)
  assert.deepEqual(new Map(attempts.map(({ task_id, number, state }) => [task_id, [number, state]])),
    new Map([[writer.id, [1, 'succeeded']], [reviewer.id, [1, 'succeeded']]]))

  const { rows: publications } = await pool.query(
    `SELECT episode_id, script_version_id, run_id, analysis_id, review_id
       FROM manju_domain.script_analyses WHERE project_id = $1`, [projectId],
  )
  assert.equal(publications.length, 1)
  const [publication] = publications
  assert.equal(publication.episode_id, run.episode_id)
  assert.equal(publication.script_version_id, versionId)
  assert.equal(publication.run_id, run.id)
  const { rows: inputs } = await pool.query(
    `SELECT task_id, upstream_task_id, artifact_id, requires_approval
       FROM manju_domain.agent_task_inputs WHERE project_id = $1 AND run_id = $2`, scope,
  )
  assert.deepEqual(inputs, [{
    task_id: reviewer.id, upstream_task_id: writer.id, artifact_id: publication.analysis_id, requires_approval: false,
  }])

  const { rows: artifacts } = await pool.query(
    `SELECT id, producer_task_id, kind, schema_version, payload
       FROM manju_domain.agent_artifacts WHERE project_id = $1 AND run_id = $2`, scope,
  )
  assert.equal(artifacts.length, 2)
  const sourceHash = createHash('sha256').update(script).digest('hex')
  assert.deepEqual(artifacts.find(({ id }) => id === publication.analysis_id), {
    id: publication.analysis_id, producer_task_id: writer.id, kind: 'script_analysis', schema_version: 1,
    payload: {
      versionId, sourceHash,
      scenes: scenes.map(({ id, segments }) => ({ id, segments: segments.map(({ text: _text, ...range }) => range) })),
    },
  })
  assert.deepEqual(artifacts.find(({ id }) => id === publication.review_id), {
    id: publication.review_id, producer_task_id: reviewer.id, kind: 'review_report', schema_version: 1,
    payload: { versionId, analysisId: publication.analysis_id, sourceHash, verdict: 'passed' },
  })

  const { rowCount: approvals } = await pool.query(
    'SELECT 1 FROM manju_domain.script_approvals WHERE project_id = $1', [projectId],
  )
  assert.equal(approvals, 0, 'An analysis review must not approve a script for production.')
}

async function recoveryState(projectId, versionId) {
  const { rows: runs } = await pool.query(
    `SELECT id FROM manju_domain.agent_runs
       WHERE project_id = $1 AND script_version_id = $2 AND workflow_key = 'script.analysis'`,
    [projectId, versionId],
  )
  assert.equal(runs.length, 1)
  const [{ id: runId }] = runs
  const scope = [projectId, runId]
  const { rows: attempts } = await pool.query(
    `SELECT task.id, task.step_key, attempt.number, attempt.state, attempt.failure_code
       FROM manju_domain.agent_tasks task
       JOIN manju_domain.agent_attempts attempt
         ON (task.project_id, task.run_id, task.id) = (attempt.project_id, attempt.run_id, attempt.task_id)
      WHERE task.project_id = $1 AND task.run_id = $2 ORDER BY task.step_key, attempt.number`, scope,
  )
  const { rows: artifacts } = await pool.query(
    `SELECT id, producer_task_id, kind, sha256, payload FROM manju_domain.agent_artifacts
       WHERE project_id = $1 AND run_id = $2 ORDER BY kind`, scope,
  )
  const { rows: publications } = await pool.query(
    `SELECT analysis_id, review_id FROM manju_domain.script_analyses
       WHERE project_id = $1 AND script_version_id = $2`, [projectId, versionId],
  )
  return { runId, attempts, artifacts, publications }
}

async function verifyLeaseRecovery(path, originalProject, previousVersion, freshVersion, session) {
  const { id: projectId } = originalProject
  const { id: versionId } = freshVersion
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
  assert.match(projectId, uuid)
  assert.match(versionId, uuid)
  const suffix = randomUUID().replaceAll('-', '')
  const trigger = `script_review_fault_${suffix}`
  const faultFunction = `manju_domain.${trigger}`
  const analyzePath = `${path}/script/versions/${versionId}/analysis`

  // Interrupt only this fixture's publication, after the writer has committed its handoff.
  try {
    await pool.query(`
      CREATE FUNCTION ${faultFunction}() RETURNS trigger LANGUAGE plpgsql AS $fixture$
      BEGIN
        RAISE EXCEPTION 'Synthetic script-analysis publication failure';
      END;
      $fixture$;
      CREATE TRIGGER ${trigger} BEFORE INSERT ON manju_domain.script_analyses
      FOR EACH ROW WHEN (NEW.project_id = '${projectId}'::uuid AND NEW.script_version_id = '${versionId}'::uuid)
      EXECUTE FUNCTION ${faultFunction}();
    `)
    const interrupted = await json(analyzePath, 500, post({}, session))
    assert.equal(typeof interrupted.error, 'string')
  } finally {
    await pool.query(`
      DROP TRIGGER IF EXISTS ${trigger} ON manju_domain.script_analyses;
      DROP FUNCTION IF EXISTS ${faultFunction}();
    `)
  }

  assert.deepEqual(await json(path, 200, { session }), originalProject)
  const stopped = await recoveryState(projectId, versionId)
  assert.deepEqual(stopped.attempts.map(({ step_key, number, state }) => [step_key, number, state]), [
    ['script.analysis.extract', 1, 'succeeded'],
    ['script.analysis.review', 1, 'running'],
  ])
  const [writer, reviewer] = stopped.attempts
  assert.equal(stopped.artifacts.length, 1)
  const [originalArtifact] = stopped.artifacts
  assert.equal(originalArtifact.kind, 'script_analysis')
  assert.equal(originalArtifact.producer_task_id, writer.id)
  assert.deepEqual(stopped.publications, [])
  await json(analyzePath, 409, post({}, session))
  const expired = await pool.query(
    `UPDATE manju_domain.agent_attempts SET lease_expires_at = clock_timestamp() - interval '1 second'
       WHERE (project_id, run_id, task_id, number) = ($1, $2, $3, 1) AND state = 'running'`,
    [projectId, stopped.runId, reviewer.id],
  )
  assert.equal(expired.rowCount, 1)

  const completed = await json(analyzePath, 200, post({}, session))
  assert.equal(completed.revision, originalProject.revision + 1)
  assert.equal(completed.approvedScriptId, originalProject.approvedScriptId)
  assert.deepEqual(completed.source, originalProject.source)
  assert.deepEqual(completed.versions.find(version => version.id === previousVersion.id), previousVersion)
  const recoveredVersion = completed.versions.find(version => version.id === versionId)
  assert(recoveredVersion.scenes.every(scene => Array.isArray(scene.segments)))
  assert.deepEqual({ ...recoveredVersion, scenes: recoveredVersion.scenes.map(({ segments: _segments, ...scene }) => scene) }, freshVersion)
  assert.deepEqual(await json(analyzePath, 200, post({}, session)), completed)

  const recovered = await recoveryState(projectId, versionId)
  assert.equal(recovered.runId, stopped.runId)
  assert.deepEqual(recovered.attempts, [
    writer,
    { ...reviewer, state: 'expired', failure_code: 'lease_expired' },
    { ...reviewer, number: 2, state: 'succeeded', failure_code: null },
  ])
  assert.equal(recovered.artifacts.length, 2)
  assert.deepEqual(recovered.artifacts.find(artifact => artifact.id === originalArtifact.id), originalArtifact)
  const review = recovered.artifacts.find(artifact => artifact.kind === 'review_report')
  assert.equal(review.producer_task_id, reviewer.id)
  assert.equal(review.payload.analysisId, originalArtifact.id)
  assert.deepEqual(recovered.publications, [{ analysis_id: originalArtifact.id, review_id: review.id }])
  assert.deepEqual(await json(path, 200, { session }), completed)
  const { rowCount: approvals } = await pool.query(
    'SELECT 1 FROM manju_domain.script_approvals WHERE project_id = $1', [projectId],
  )
  assert.equal(approvals, 0)
}

try {
  const owner = await register('剧本分析验收甲')
  const outsider = await register('剧本分析验收乙')
  const project = await json('/projects', 201, post({ title: '剧本结构化解析验收' }, owner.session))
  const path = `/projects/${project.id}`
  const imported = await json(`${path}/script`, 201, post({ mode: 'import', localOnly: true, text: script }, owner.session))
  assert.equal(imported.approvedScriptId, null)
  assert.equal(imported.source.text, script)
  const [before] = imported.versions
  assert(before.scenes.every(scene => scene.segments === undefined))
  const analyzePath = `${path}/script/versions/${before.id}/analysis`
  await json(analyzePath, 404, post({}, outsider.session))
  assert.deepEqual(await json(path, 200, { session: owner.session }), imported)

  const concurrent = await Promise.all([
    request(analyzePath, post({}, owner.session)), request(analyzePath, post({}, owner.session)),
  ])
  assert(concurrent.every(response => response.status === 200 || response.status === 409),
    `Expected completed or active analysis, received ${concurrent.map(response => response.status).join(', ')}.`)
  const successes = await Promise.all(concurrent.filter(response => response.status === 200).map(response => response.json()))
  assert(successes.length > 0, 'At least one request must publish completed analysis.')
  const [analyzed] = successes
  for (const result of successes) assert.deepEqual(result, analyzed)
  assert.equal(analyzed.revision, imported.revision + 1)
  assert.equal(analyzed.approvedScriptId, imported.approvedScriptId)
  assert.deepEqual(analyzed.source, imported.source)
  assert.equal(analyzed.versions.length, 1)
  const [after] = analyzed.versions
  assert.equal(after.text, script)
  assert.deepEqual(after.scenes.map(scene => scene.location), ['旧书房', '废弃站台', '远山'])
  assert.deepEqual(after.scenes.map(scene => scene.characters), [['林夏', '小周'], ['小周'], []])
  assert.deepEqual(after.scenes.map(scene => scene.segments), expectedSegments)
  assert.deepEqual({ ...after, scenes: after.scenes.map(({ segments: _segments, ...scene }) => scene) }, before)
  assert.deepEqual(await json(analyzePath, 200, post({}, owner.session)), analyzed)
  assert.deepEqual(await json(path, 200, { session: owner.session }), analyzed)
  await json(analyzePath, 404, post({}, outsider.session))

  const revisionText = script.replace('先等我打开信。', '等车停稳再打开。')
  const revised = await json(`${path}/script/versions`, 201, post({ baseVersionId: before.id, text: revisionText }, owner.session))
  assert.equal(revised.versions.length, 2)
  assert.equal(revised.approvedScriptId, null)
  assert.deepEqual(revised.versions.find(version => version.id === before.id), after)
  const draft = revised.versions.find(version => version.baseVersionId === before.id)
  assert.equal(draft.text, revisionText)
  assert(draft.scenes.every(scene => scene.segments === undefined))
  assert.deepEqual(await json(path, 200, { session: owner.session }), revised)

  if (pool) await verifyPersistence(revised, after, owner.id)
  if (checkLeaseRecovery) await verifyLeaseRecovery(path, revised, after, draft, owner.session)
  console.log(pool
    ? 'SCRIPT-02 PASS: local HTTP, source ranges and version isolation, persisted writer-to-reviewer handoff, and no implicit approval.'
    : 'SCRIPT-02 PASS: local HTTP, source ranges and version isolation. Set MANJU_DATABASE_URL to verify persisted workflow records.')
  if (checkLeaseRecovery) {
    console.log('SCRIPT-02 lease recovery PASS: reviewer retry reuses the writer artifact and publishes exactly once.')
  }
} finally {
  await pool?.end()
}
