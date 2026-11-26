import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const checkLeaseRecovery = process.argv[3] === '--lease-recovery'
const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Set MANJU_DATABASE_URL to the disposable validation database used by the app.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')

const { pool } = await import('../server/db.ts')
const premise = '深夜下班的档案员捡到一张能指出失物的车票，却要用一段记忆换回失物。🕯️'
const idea = { mode: 'idea', text: premise }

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
    email: `idea-workflow-check-${randomUUID()}@example.com`,
    password: randomUUID(),
    displayName,
  }))
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected the validation account to have a session.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

function verifyDraft(project) {
  assert.equal(project.source.mode, 'idea')
  assert.equal(project.source.text, premise)
  assert.equal(project.versions.length, 1)
  assert.equal(project.approvedScriptId, null)
  assert.deepEqual(project.shots, [])
  const [draft] = project.versions
  assert.equal(draft.sourceId, project.source.id)
  assert.equal(draft.kind, 'template')
  assert.equal(draft.scenes.length, 3)
  assert.equal(draft.scenes.map(scene => scene.text).join(''), draft.text)
  assert.equal([...draft.text.matchAll(/^镜头：[0-9]{2}｜[1-9][0-9]*秒/gmu)].length, 9,
    'The draft should carry nine localized shot suggestions.')
  return draft
}

async function storedArtifacts(scope) {
  const { rows } = await pool.query(`
    SELECT id, producer_task_id, attempt_number, kind, schema_version, payload, sha256,
           encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') AS measured_sha256
    FROM manju_domain.agent_artifacts WHERE (project_id, run_id) = ($1, $2) ORDER BY kind`, scope)
  return rows
}

async function verifyPersistence(project, draft, ownerId, interrupted) {
  const { id: projectId, source } = project
  const { rows: scripts } = await pool.query(`
    SELECT id, mode, original_text FROM manju_domain.scripts
    WHERE project_id = $1 AND episode_id = $1`, [projectId])
  assert.deepEqual(scripts, [{ id: source.id, mode: 'idea', original_text: premise }],
    'The HTTP app and validation script must use the same database and one immutable source.')

  const { rows: runs } = await pool.query(`
    SELECT id, episode_id, script_id, script_version_id, requested_by, workflow_key, workflow_version
    FROM manju_domain.agent_runs WHERE project_id = $1`, [projectId])
  assert.equal(runs.length, 1)
  const [run] = runs
  assert.deepEqual(run, {
    id: run.id, episode_id: projectId, script_id: source.id, script_version_id: null,
    requested_by: ownerId, workflow_key: 'script.idea', workflow_version: 1,
  })
  const scope = [projectId, run.id]
  if (interrupted) assert.equal(run.id, interrupted.runId)

  const { rows: tasks } = await pool.query(`
    SELECT id, role, step_key, state FROM manju_domain.agent_tasks
    WHERE (project_id, run_id) = ($1, $2) ORDER BY step_key`, scope)
  assert.deepEqual(tasks.map(({ role, step_key, state }) => [role, step_key, state]), [
    ['writer', 'script.idea.draft', 'succeeded'],
    ['planner', 'script.idea.plan', 'succeeded'],
    ['reviewer', 'script.idea.review', 'succeeded'],
  ])
  const [writer, planner, reviewer] = tasks
  const { rows: attempts } = await pool.query(`
    SELECT task_id, number, state, failure_code FROM manju_domain.agent_attempts
    WHERE (project_id, run_id) = ($1, $2) ORDER BY task_id, number`, scope)
  assert.equal(attempts.length, interrupted ? 4 : 3)
  for (const task of tasks) {
    const actual = attempts.filter(attempt => attempt.task_id === task.id)
    if (interrupted && task.id === reviewer.id) {
      assert.deepEqual(actual, [
        { task_id: task.id, number: 1, state: 'expired', failure_code: 'lease_expired' },
        { task_id: task.id, number: 2, state: 'succeeded', failure_code: null },
      ])
    } else {
      assert.deepEqual(actual, [{ task_id: task.id, number: 1, state: 'succeeded', failure_code: null }])
    }
  }

  const artifacts = await storedArtifacts(scope)
  assert.deepEqual(artifacts.map(({ kind, producer_task_id, attempt_number, schema_version }) =>
    [kind, producer_task_id, attempt_number, schema_version]), [
    ['review_report', reviewer.id, interrupted ? 2 : 1, 1],
    ['script_proposal', writer.id, 1, 1],
    ['story_plan', planner.id, 1, 1],
  ])
  for (const artifact of artifacts) assert.equal(artifact.sha256, artifact.measured_sha256)
  const [report, proposal, plan] = artifacts
  if (interrupted) assert.deepEqual([proposal, plan], interrupted.artifacts)
  assert.equal(proposal.payload.planId, plan.id)
  assert.equal(proposal.payload.text, draft.text)
  assert.equal(report.payload.planId, plan.id)
  assert.equal(report.payload.draftId, proposal.id)

  const { rows: inputs } = await pool.query(`
    SELECT input.task_id, input.upstream_task_id, input.artifact_id, input.requires_approval
    FROM manju_domain.agent_task_inputs input
    JOIN manju_domain.agent_tasks recipient
      ON (recipient.project_id, recipient.run_id, recipient.id) = (input.project_id, input.run_id, input.task_id)
    JOIN manju_domain.agent_tasks producer
      ON (producer.project_id, producer.run_id, producer.id) = (input.project_id, input.run_id, input.upstream_task_id)
    WHERE (input.project_id, input.run_id) = ($1, $2) ORDER BY recipient.step_key, producer.step_key`, scope)
  assert.deepEqual(inputs, [
    { task_id: writer.id, upstream_task_id: planner.id, artifact_id: plan.id, requires_approval: false },
    { task_id: reviewer.id, upstream_task_id: writer.id, artifact_id: proposal.id, requires_approval: false },
    { task_id: reviewer.id, upstream_task_id: planner.id, artifact_id: plan.id, requires_approval: false },
  ])

  const { rows: publications } = await pool.query(`
    SELECT episode_id, script_id, run_id, draft_version_id, review_id
    FROM manju_domain.script_idea_results WHERE project_id = $1`, [projectId])
  assert.deepEqual(publications, [{
    episode_id: projectId, script_id: source.id, run_id: run.id, draft_version_id: draft.id, review_id: report.id,
  }])
  const { rows: [approvals] } = await pool.query(`
    SELECT
      EXISTS (SELECT 1 FROM manju_domain.script_approvals WHERE project_id = $1) AS script,
      EXISTS (SELECT 1 FROM manju_domain.episode_script_selections WHERE project_id = $1) AS selection,
      EXISTS (SELECT 1 FROM manju_domain.review_decisions WHERE project_id = $1 AND run_id = $2) AS human_review
  `, scope)
  assert.deepEqual(approvals, { script: false, selection: false, human_review: false })
}

async function verifyLeaseRecovery(owner) {
  const { id: projectId } = await json('/projects', 201, post({ title: '一句话创作中断恢复验收' }, owner.session))
  assert.match(projectId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u)
  const { rowCount } = await pool.query('SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2', [projectId, owner.id])
  assert.equal(rowCount, 1, 'The validation app must use the same disposable database.')
  const path = `/projects/${projectId}`
  const resumePath = `${path}/script/idea/resume`
  const trigger = `idea_review_fault_${randomUUID().replaceAll('-', '')}`
  const faultFunction = `manju_domain.${trigger}`

  // Roll back only this project's publication, after the plan and proposal have committed.
  try {
    await pool.query(`
      CREATE FUNCTION ${faultFunction}() RETURNS trigger LANGUAGE plpgsql AS $fixture$
      BEGIN
        RAISE EXCEPTION 'Synthetic idea publication failure';
      END;
      $fixture$;
      CREATE TRIGGER ${trigger} BEFORE INSERT ON manju_domain.script_idea_results
      FOR EACH ROW WHEN (NEW.project_id = '${projectId}'::uuid)
      EXECUTE FUNCTION ${faultFunction}();
    `)
    const stopped = await json(`${path}/script`, 500, post(idea, owner.session))
    assert.equal(typeof stopped.error, 'string')
  } finally {
    await pool.query(`
      DROP TRIGGER IF EXISTS ${trigger} ON manju_domain.script_idea_results;
      DROP FUNCTION IF EXISTS ${faultFunction}();
    `)
  }

  const partial = await json(path, 200, { session: owner.session })
  assert.equal(partial.source.mode, 'idea')
  assert.equal(partial.source.text, premise)
  assert.deepEqual(partial.versions, [])
  assert.equal(partial.approvedScriptId, null)
  assert.deepEqual(partial.shots, [])
  const { rows: runs } = await pool.query(`
    SELECT id FROM manju_domain.agent_runs WHERE project_id = $1 AND workflow_key = 'script.idea'`, [projectId])
  assert.equal(runs.length, 1)
  const [{ id: runId }] = runs
  const { rows: attempts } = await pool.query(`
    SELECT task.id, task.role, attempt.number, attempt.state, attempt.failure_code
    FROM manju_domain.agent_tasks task
    JOIN manju_domain.agent_attempts attempt
      ON (task.project_id, task.run_id, task.id) = (attempt.project_id, attempt.run_id, attempt.task_id)
    WHERE (task.project_id, task.run_id) = ($1, $2) ORDER BY task.role, attempt.number`, [projectId, runId])
  assert.deepEqual(attempts.map(({ role, number, state, failure_code }) => [role, number, state, failure_code]), [
    ['planner', 1, 'succeeded', null],
    ['reviewer', 1, 'running', null],
    ['writer', 1, 'succeeded', null],
  ])
  const artifacts = await storedArtifacts([projectId, runId])
  assert.deepEqual(artifacts.map(({ kind }) => kind), ['script_proposal', 'story_plan'])
  const unpublished = await pool.query('SELECT 1 FROM manju_domain.script_idea_results WHERE project_id = $1', [projectId])
  assert.equal(unpublished.rowCount, 0)

  await json(resumePath, 409, post({}, owner.session))
  const reviewer = attempts.find(attempt => attempt.role === 'reviewer')
  const expired = await pool.query(`
    UPDATE manju_domain.agent_attempts SET lease_expires_at = clock_timestamp() - interval '1 second'
    WHERE (project_id, run_id, task_id, number) = ($1, $2, $3, 1) AND state = 'running'`,
  [projectId, runId, reviewer.id])
  assert.equal(expired.rowCount, 1)

  const complete = await json(resumePath, 200, post({}, owner.session))
  assert.deepEqual(complete.source, partial.source)
  await verifyPersistence(complete, verifyDraft(complete), owner.id, { runId, artifacts })
  assert.deepEqual(await json(resumePath, 200, post({}, owner.session)), complete)
  assert.deepEqual(await json(path, 200, { session: owner.session }), complete)
}

try {
  const owner = await register('一句话创作验收甲')
  const outsider = await register('一句话创作验收乙')
  const { id: projectId } = await json('/projects', 201, post({ title: '一句话创作与交接验收' }, owner.session))
  const path = `/projects/${projectId}`

  await json(`${path}/script`, 404, post(idea, outsider.session))
  await json(`${path}/script/idea/resume`, 404, post({}, outsider.session))
  await json(`${path}/script/idea/resume`, 409, post({}, owner.session))
  const submissions = await Promise.all([1, 2].map(() => request(`${path}/script`, post(idea, owner.session))))
  const outcomes = await Promise.all(submissions.map(async response => ({ status: response.status, data: await response.json() })))
  assert(outcomes.every(({ status }) => status === 201 || status === 409), JSON.stringify(outcomes.map(({ status }) => status)))
  assert(outcomes.some(({ status }) => status === 201), 'At least one concurrent submit must publish the draft.')
  const project = await json(path, 200, { session: owner.session })
  const draft = verifyDraft(project)
  for (const { status, data } of outcomes) if (status === 201) assert.deepEqual(data, project)

  assert.deepEqual(await json(`${path}/script`, 201, post(idea, owner.session)), project)
  assert.deepEqual(await json(`${path}/script/idea/resume`, 200, post({}, owner.session)), project)
  await json(`${path}/script`, 409, post({ ...idea, text: '另一条创意。' }, owner.session))
  await json(`${path}/script`, 404, post(idea, outsider.session))
  await json(`${path}/script/idea/resume`, 404, post({}, outsider.session))
  await verifyPersistence(project, draft, owner.id)

  const editedText = `${draft.text}\n动作：档案员把车票收进衣袋。`
  const edited = await json(`${path}/script/versions`, 201, post({ baseVersionId: draft.id, text: editedText }, owner.session))
  assert.deepEqual(edited.source, project.source)
  assert.equal(edited.approvedScriptId, null)
  assert.deepEqual(edited.shots, [])
  assert.equal(edited.versions.length, 2)
  assert.deepEqual(edited.versions[0], draft)
  const revisedDraft = edited.versions[1]
  assert.equal(revisedDraft.kind, 'edited')
  assert.equal(revisedDraft.baseVersionId, draft.id)
  assert.equal(revisedDraft.text, editedText)
  assert.deepEqual(await json(`${path}/script/idea/resume`, 200, post({}, owner.session)), edited)
  await verifyPersistence(edited, draft, owner.id)

  console.log('SCRIPT-03 PASS: concurrent immutable-idea submission, a reviewed draft, exact persisted role handoffs, tenant isolation, and idempotent resume after editing.')
  if (checkLeaseRecovery) {
    await verifyLeaseRecovery(owner)
    console.log('SCRIPT-03 lease recovery PASS: an expired reviewer retries with the original plan and proposal and publishes once.')
  }
} finally {
  await pool.end()
}
