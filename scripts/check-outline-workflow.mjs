import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Set MANJU_DATABASE_URL to the disposable database used by the app.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')

const { pool } = await import('../server/db.ts')
const ending = '结局：孟青把木箱放回原处，独自留在码头，不登上客船。'
const outline = [
  '1、开端\r\n地点：旧渡口\r\n人物：孟青、乔叔\r\n孟青把行李放在木箱旁。🚢',
  '2、发展\r\n地点：候船棚\r\n乔叔说：“这只木箱必须留在渡口。”',
  '3、转折\r\n地点：岸边\r\n孟青接过一张借条，认出父亲的字迹。',
  '4、高潮\r\n地点：栈桥\r\n孟青问：“我能把木箱放回去吗？”',
  ending,
].join('\r\n\r\n') + '\r\n'
const submission = { mode: 'outline', text: outline, durationSeconds: 75, localOnly: true }

function request(path, session, body) {
  return fetch(new URL(`/api${path}`, origin), {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
}

async function json(path, status, session, body) {
  const response = await request(path, session, body)
  assert.equal(response.status, status, `${body === undefined ? 'GET' : 'POST'} ${path}`)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, {
    email: `outline-workflow-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected the disposable test account to have a session.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

function verifyDraft(project, durationSeconds) {
  assert.equal(project.source.mode, 'outline')
  assert.equal(project.source.text, outline)
  assert.equal(project.approvedScriptId, null)
  assert.deepEqual(project.shots, [])
  assert.equal(project.versions.length, 1)
  const [draft] = project.versions
  assert.equal(draft.kind, 'template')
  assert.equal(draft.sourceId, project.source.id)
  assert(draft.scenes.length >= 2, 'The numbered outline should produce multiple filmable scenes.')
  const excerpts = draft.scenes.map(scene => {
    const lines = scene.text.split('\n')
    const citation = lines.find(line => line.startsWith('原文：'))
    const timing = lines.find(line => line.startsWith('时间：'))
    assert(citation, 'Each scene needs a reversible quotation from the original outline.')
    assert(lines.some(line => /^动作：【扩写】\S/u.test(line)), 'Each scene needs a marked action addition.')
    assert.match(timing ?? '', /^时间：预计 [1-9][0-9]* 秒$/u)
    return { text: JSON.parse(citation.slice('原文：'.length)), seconds: Number(timing.match(/[0-9]+/u)[0]) }
  })
  assert.equal(excerpts.map(excerpt => excerpt.text).join(''), outline, 'Preserve the complete source in order, including CRLF and emoji.')
  assert(excerpts.at(-1).text.includes(ending), 'The published draft must retain the explicit ending.')
  assert.equal(excerpts.reduce((total, excerpt) => total + excerpt.seconds, 0), durationSeconds)
  assert.match(draft.text, /^乔叔：【扩写】这只木箱必须留在渡口。$/mu)
  assert.match(draft.text, /^孟青：【扩写】我能把木箱放回去吗？$/mu)
  return draft
}

async function verifyPersistence(project, draft, ownerId, durationSeconds) {
  const { id: projectId, source } = project
  const { rows: runs } = await pool.query(`
    SELECT run.id, run.episode_id, run.script_id, run.script_version_id, run.requested_by,
           run.workflow_key, run.workflow_version, settings.duration_seconds
    FROM manju_domain.agent_runs run
    LEFT JOIN manju_domain.script_outline_settings settings
      ON (settings.project_id, settings.run_id) = (run.project_id, run.id)
    WHERE run.project_id = $1`, [projectId])
  assert.equal(runs.length, 1, 'The HTTP app and check must share one disposable database and one outline run.')
  const [run] = runs
  assert.deepEqual(run, {
    id: run.id, episode_id: projectId, script_id: source.id, script_version_id: null, requested_by: ownerId,
    workflow_key: 'script.outline', workflow_version: 1, duration_seconds: durationSeconds,
  })
  const scope = [projectId, run.id]
  const { rows: artifacts } = await pool.query(`
    SELECT artifact.id, artifact.kind, artifact.payload, artifact.schema_version, artifact.sha256, task.role, task.step_key,
           task.state, attempt.number, attempt.state AS attempt_state,
           encode(sha256(convert_to(artifact.payload::text, 'UTF8')), 'hex') AS measured_sha256
    FROM manju_domain.agent_artifacts artifact
    JOIN manju_domain.agent_tasks task
      ON (task.project_id, task.run_id, task.id) = (artifact.project_id, artifact.run_id, artifact.producer_task_id)
    JOIN manju_domain.agent_attempts attempt
      ON (attempt.project_id, attempt.run_id, attempt.task_id, attempt.number)
        = (artifact.project_id, artifact.run_id, artifact.producer_task_id, artifact.attempt_number)
    WHERE (artifact.project_id, artifact.run_id) = ($1, $2) ORDER BY artifact.kind`, scope)
  assert.deepEqual(artifacts.map(({ kind, role, step_key }) => [kind, role, step_key]), [
    ['review_report', 'reviewer', 'script.outline.review'],
    ['script_proposal', 'writer', 'script.outline.draft'],
    ['story_plan', 'planner', 'script.outline.plan'],
  ])
  for (const artifact of artifacts) {
    assert.equal(artifact.sha256, artifact.measured_sha256)
    assert.equal(artifact.state, 'succeeded')
    assert.equal(artifact.attempt_state, 'succeeded')
    assert.equal(artifact.number, 1)
    assert.equal(artifact.schema_version, 1)
  }
  const [review, proposal, plan] = artifacts
  assert.equal(plan.payload.source, outline)
  assert.equal(plan.payload.sourceHash, createHash('sha256').update(outline).digest('hex'))
  assert.equal(plan.payload.durationSeconds, durationSeconds)
  assert.equal(proposal.payload.planId, plan.id)
  assert.equal(proposal.payload.text, draft.text)
  assert.equal(review.payload.planId, plan.id)
  assert.equal(review.payload.draftId, proposal.id)
  assert.equal(review.payload.verdict, 'pass')
  assert.equal(review.payload.metrics.durationSeconds, durationSeconds)
  assert(review.payload.additions.every(({ line }) => line.includes('【扩写】')))

  const { rows: inputs } = await pool.query(`
    SELECT recipient.role, producer.role AS upstream_role, input.artifact_id, input.requires_approval
    FROM manju_domain.agent_task_inputs input
    JOIN manju_domain.agent_tasks recipient
      ON (recipient.project_id, recipient.run_id, recipient.id) = (input.project_id, input.run_id, input.task_id)
    JOIN manju_domain.agent_tasks producer
      ON (producer.project_id, producer.run_id, producer.id) = (input.project_id, input.run_id, input.upstream_task_id)
    WHERE (input.project_id, input.run_id) = ($1, $2) ORDER BY recipient.role, producer.role`, scope)
  assert.deepEqual(inputs, [
    { role: 'reviewer', upstream_role: 'planner', artifact_id: plan.id, requires_approval: false },
    { role: 'reviewer', upstream_role: 'writer', artifact_id: proposal.id, requires_approval: false },
    { role: 'writer', upstream_role: 'planner', artifact_id: plan.id, requires_approval: false },
  ])
  const { rows: publications } = await pool.query(`
    SELECT episode_id, script_id, run_id, draft_version_id, review_id
    FROM manju_domain.script_outline_results WHERE project_id = $1`, [projectId])
  assert.deepEqual(publications, [{
    episode_id: projectId, script_id: source.id, run_id: run.id, draft_version_id: draft.id, review_id: review.id,
  }])
  const approval = await pool.query('SELECT 1 FROM manju_domain.script_approvals WHERE project_id = $1', [projectId])
  assert.equal(approval.rowCount, 0)
}

try {
  const owner = await register('大纲扩写验收甲')
  const outsider = await register('大纲扩写验收乙')
  const { id } = await json('/projects', 201, owner.session, { title: '大纲扩写与交接验收' })
  const path = `/projects/${id}`
  const submit = `${path}/script`
  const resume = `${submit}/outline/resume`
  await json(submit, 401, undefined, submission)
  await json(submit, 404, outsider.session, submission)
  await json(resume, 404, outsider.session, {})
  await json(resume, 409, owner.session, {})
  await json(submit, 400, owner.session, { ...submission, durationSeconds: 14 })
  await json(submit, 400, owner.session, { ...submission, durationSeconds: 301 })
  const outcomes = await Promise.all([1, 2].map(async () => {
    const response = await request(submit, owner.session, submission)
    return { status: response.status, project: await response.json() }
  }))
  assert(outcomes.every(({ status }) => status === 201 || status === 409))
  assert(outcomes.some(({ status }) => status === 201), 'One concurrent submit should publish the draft.')
  const project = await json(path, 200, owner.session)
  const draft = verifyDraft(project, submission.durationSeconds)
  for (const result of outcomes) if (result.status === 201) assert.deepEqual(result.project, project)
  assert.deepEqual(await json(submit, 201, owner.session, submission), project)
  assert.deepEqual(await json(resume, 200, owner.session, {}), project)
  await json(submit, 409, owner.session, { ...submission, durationSeconds: 45 })
  await json(submit, 409, owner.session, { ...submission, text: '另一份大纲。' })
  await json(resume, 404, outsider.session, {})
  assert.deepEqual(await json(path, 200, owner.session), project)
  await verifyPersistence(project, draft, owner.id, submission.durationSeconds)

  const quick = await json('/projects', 201, owner.session, { title: '大纲扩写最短时长验收' })
  const shortProject = await json(`/projects/${quick.id}/script`, 201, owner.session, { ...submission, durationSeconds: 15 })
  const shortDraft = verifyDraft(shortProject, 15)
  assert(shortDraft.scenes.length < draft.scenes.length, 'A shorter target should condense the scene layout.')
  console.log('SCRIPT-04 PASS: exact outline and ending, marked additions, requested duration, three persisted role handoffs, tenant isolation, and idempotent resume.')
} finally {
  await pool.end()
}
