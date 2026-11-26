import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Set MANJU_DATABASE_URL to the disposable validation database used by the app.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')

const { pool } = await import('../server/db.ts')
const duplicate = '林夏: 这张票留下！🎫'
const thirdLine = '动作: 林夏把车票举到灯下。'
const script = [
  '第1场：旧站台', '动作：车灯越过站台，广播亮起。🚆', duplicate, '',
  '第2场：候车棚', '动作：窗外的雨停了。☔', duplicate, thirdLine, '',
].join('\r\n')
const cleanScript = ['第1场：码头', '动作：海风吹动门帘。', '林夏：我先回去。', ''].join('\r\n')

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
    email: `suggestion-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected the disposable test account to have a session.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

async function fixture(title, source, session) {
  const { id } = await json('/projects', 201, session, { title })
  const path = `/projects/${id}`
  const project = await json(`${path}/script`, 201, session, { mode: 'import', text: source, localOnly: true })
  const [base] = project.versions
  assert.equal(project.source.text, source)
  assert.equal(base.text, source)
  assert.equal(base.suggestions, undefined)
  return { path, project, base, endpoint: `${path}/script/versions/${base.id}/suggestions` }
}

function version(project, id) {
  const found = project.versions.find(item => item.id === id)
  assert(found, `Expected persisted version ${id}.`)
  return found
}

function checkDraft(project, base, suggestion) {
  const draft = version(project, suggestion.draftVersionId)
  assert.equal(draft.kind, 'edited')
  assert.equal(draft.baseVersionId, base.id)
  assert.equal(draft.sourceId, base.sourceId)
  assert.equal(draft.text, base.text.slice(0, suggestion.start) + suggestion.replacement + base.text.slice(suggestion.end))
  return draft
}

function checkPreserved(project, source, base, approved) {
  assert.deepEqual(project.source, source)
  assert.equal(project.approvedScriptId, approved.id)
  assert.deepEqual(version(project, approved.id), approved)
  const { suggestions, ...baseWithoutSuggestions } = version(project, base.id)
  assert.deepEqual(baseWithoutSuggestions, base)
  assert.deepEqual(project.shots, [])
  return suggestions
}

async function verifySet(project, base, expectedCount, ownerId) {
  const { rows: sets } = await pool.query(`
    SELECT s.run_id, s.proposal_id, s.review_id, r.script_version_id, r.requested_by, r.workflow_key, r.workflow_version
    FROM manju_domain.script_suggestion_sets s
    JOIN manju_domain.agent_runs r ON (r.project_id, r.id) = (s.project_id, s.run_id)
    WHERE (s.project_id, s.episode_id, s.script_version_id) = ($1, $1, $2)`, [project.id, base.id])
  assert.equal(sets.length, 1, 'Use the same disposable database for the app and the verifier.')
  const [set] = sets
  assert.equal(set.workflow_key, 'script.suggestions')
  assert.equal(set.workflow_version, 1)
  assert.equal(set.script_version_id, base.id)
  assert.equal(set.requested_by, ownerId)
  const scope = [project.id, set.run_id]
  const { rows: artifacts } = await pool.query(`
    SELECT artifact.id, artifact.kind, artifact.payload, task.role, task.step_key, task.state
    FROM manju_domain.agent_artifacts artifact
    JOIN manju_domain.agent_tasks task
      ON (task.project_id, task.run_id, task.id) = (artifact.project_id, artifact.run_id, artifact.producer_task_id)
    WHERE (artifact.project_id, artifact.run_id) = ($1, $2) ORDER BY artifact.kind`, scope)
  assert.deepEqual(artifacts.map(({ id, kind, role, step_key, state }) => [id, kind, role, step_key, state]), [
    [set.review_id, 'review_report', 'reviewer', 'script.suggestions.review', 'succeeded'],
    [set.proposal_id, 'script_suggestions', 'writer', 'script.suggestions.extract', 'succeeded'],
  ])
  const [review, proposal] = artifacts
  assert.deepEqual(review.payload, { versionId: base.id, proposalId: proposal.id, count: expectedCount, verdict: 'pass' })
  assert.equal(proposal.payload.versionId, base.id)
  assert.equal(proposal.payload.sourceHash, createHash('sha256').update(base.text).digest('hex'))
  assert.equal(proposal.payload.items.length, expectedCount)
  const { rows: inputs } = await pool.query(`
    SELECT consumer.role, producer.role AS upstream_role, i.artifact_id, i.requires_approval
    FROM manju_domain.agent_task_inputs i
    JOIN manju_domain.agent_tasks consumer
      ON (consumer.project_id, consumer.run_id, consumer.id) = (i.project_id, i.run_id, i.task_id)
    JOIN manju_domain.agent_tasks producer
      ON (producer.project_id, producer.run_id, producer.id) = (i.project_id, i.run_id, i.upstream_task_id)
    WHERE (i.project_id, i.run_id) = ($1, $2)`, scope)
  assert.deepEqual(inputs, [{ role: 'reviewer', upstream_role: 'writer', artifact_id: proposal.id, requires_approval: false }])
  const { rows: audit } = await pool.query(`
    SELECT account_id, facts FROM manju_domain.audit_events
    WHERE project_id = $1 AND subject_id = $2 AND action = 'script.suggestions_ready'`, [project.id, base.id])
  assert.deepEqual(audit, [{ account_id: ownerId, facts: { runId: set.run_id } }])
}

async function verifyDecisions(projectId, sourceId, baseId, ownerId, approvedId, suggestions) {
  const expected = suggestions.map(item => ({
    suggestion_id: item.id, decision: item.status, script_id: sourceId, draft_version_id: item.draftVersionId ?? null, decided_by: ownerId,
  })).sort((left, right) => left.suggestion_id.localeCompare(right.suggestion_id))
  const { rows: decisions } = await pool.query(`
    SELECT suggestion_id, decision, script_id, draft_version_id, decided_by
    FROM manju_domain.script_suggestion_decisions
    WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2) ORDER BY suggestion_id`, [projectId, baseId])
  assert.deepEqual(decisions, expected)
  const { rows: audit } = await pool.query(`
    SELECT subject_id, account_id, facts FROM manju_domain.audit_events
    WHERE project_id = $1 AND action = 'script.suggestion_decided' ORDER BY subject_id`, [projectId])
  assert.deepEqual(audit, expected.map(item => ({
    subject_id: item.suggestion_id, account_id: ownerId, facts: { versionId: baseId, decision: item.decision },
  })))
  const { rows: approvals } = await pool.query(`
    SELECT script_version_id FROM manju_domain.script_approvals WHERE project_id = $1`, [projectId])
  assert.deepEqual(approvals, [{ script_version_id: approvedId }])
}

try {
  const owner = await register('优化建议验收甲')
  const outsider = await register('优化建议验收乙')
  const { path, project: original, base, endpoint } = await fixture('并发建议与 UTF-16 验收', script, owner.session)
  const clean = await fixture('空建议结果验收', cleanScript, owner.session)
  const approvedText = `${script}动作：林夏离开候车棚。\r\n`
  const revision = await json(`${path}/script/versions`, 201, owner.session, { baseVersionId: base.id, text: approvedText })
  const approved = revision.versions.at(-1)
  assert.equal(approved.text, approvedText)
  await json(`${path}/script/approve`, 200, owner.session, { versionId: approved.id })

  await json(endpoint, 401, undefined, {})
  await json(endpoint, 404, outsider.session, {})
  await json(`${clean.path}/script/versions/${base.id}/suggestions`, 404, owner.session, {})
  const generated = await json(endpoint, 200, owner.session, {})
  const initial = checkPreserved(generated, original.source, base, approved)
  assert.equal(initial.length, 3)
  assert.equal(generated.versions.length, 2)
  assert.equal(new Set(initial.map(item => item.id)).size, 3)
  for (const suggestion of initial) {
    assert(Number.isInteger(suggestion.start) && Number.isInteger(suggestion.end))
    assert.equal(script.slice(suggestion.start, suggestion.end), suggestion.excerpt)
    assert.notEqual(suggestion.excerpt, suggestion.replacement)
    assert(suggestion.reason && suggestion.impact)
    assert.equal(suggestion.status, 'pending')
    assert.equal(suggestion.draftVersionId, undefined)
  }
  const [reject, accept] = initial.filter(suggestion => suggestion.excerpt === duplicate)
  const contested = initial.find(suggestion => suggestion.excerpt === thirdLine)
  assert.equal(reject.start, script.indexOf(duplicate))
  assert.equal(accept.start, script.lastIndexOf(duplicate))
  assert.notEqual(accept.start, Array.from(script.slice(0, accept.start)).length,
    'Astral characters must make the offset test genuinely sensitive to UTF-16.')
  assert(contested)
  assert.deepEqual(await json(endpoint, 200, owner.session, {}), generated)

  const decisionPath = item => `${endpoint}/${item.id}/decision`
  await json(decisionPath(accept), 404, outsider.session, { decision: 'accepted' })
  await json(`${path}/script/versions/${approved.id}/suggestions/${accept.id}/decision`, 404, owner.session, { decision: 'accepted' })
  await json(decisionPath(accept), 400, owner.session, { decision: 'accepted', replacement: '不能由请求注入替换正文。' })

  const accepts = await Promise.all([1, 2].map(() => json(decisionPath(accept), 200, owner.session, { decision: 'accepted' })))
  const [accepted] = accepts
  assert.deepEqual(accepts[1], accepted)
  assert.equal(accepted.versions.length, 3)
  assert.equal(accepted.revision, generated.revision + 1)
  const acceptedSuggestions = checkPreserved(accepted, original.source, base, approved)
  const acceptedItem = acceptedSuggestions.find(item => item.id === accept.id)
  assert.equal(acceptedItem.status, 'accepted')
  const acceptedDraft = checkDraft(accepted, base, acceptedItem)
  assert.equal(acceptedDraft.text.indexOf(duplicate), reject.start)
  assert.equal(acceptedDraft.text.lastIndexOf(duplicate), reject.start, 'Leave the other matching scene untouched.')
  await json(decisionPath(accept), 409, owner.session, { decision: 'rejected' })

  const rejected = await json(decisionPath(reject), 200, owner.session, { decision: 'rejected' })
  const rejectedItem = checkPreserved(rejected, original.source, base, approved).find(item => item.id === reject.id)
  assert.equal(rejectedItem.status, 'rejected')
  assert.equal(rejectedItem.draftVersionId, undefined)
  assert.equal(rejected.revision, accepted.revision + 1)
  assert.equal(rejected.versions.length, accepted.versions.length)
  assert.deepEqual(await json(decisionPath(reject), 200, owner.session, { decision: 'rejected' }), rejected)
  await json(decisionPath(reject), 409, owner.session, { decision: 'accepted' })

  const competing = await Promise.all(['accepted', 'rejected'].map(async decision => {
    const response = await request(decisionPath(contested), owner.session, { decision })
    return { decision, status: response.status, result: await response.json() }
  }))
  assert.deepEqual(competing.map(({ status }) => status).sort(), [200, 409])
  const winner = competing.find(({ status }) => status === 200)
  const finished = await json(path, 200, owner.session)
  assert.deepEqual(finished, winner.result)
  const recorded = checkPreserved(finished, original.source, base, approved)
  const contestedItem = recorded.find(item => item.id === contested.id)
  assert.equal(contestedItem.status, winner.decision)
  assert.equal(finished.revision, rejected.revision + 1)
  assert.equal(finished.versions.length, winner.decision === 'accepted' ? 4 : 3)
  if (winner.decision === 'accepted') checkDraft(finished, base, contestedItem)
  else assert.equal(contestedItem.draftVersionId, undefined)
  assert.deepEqual(await json(decisionPath(contested), 200, owner.session, { decision: winner.decision }), finished)
  assert.deepEqual(await json(endpoint, 200, owner.session, {}), finished)
  await verifySet(finished, base, 3, owner.id)
  await verifyDecisions(original.id, original.source.id, base.id, owner.id, approved.id, recorded)

  const checkedClean = await json(clean.endpoint, 200, owner.session, {})
  assert.deepEqual(version(checkedClean, clean.base.id).suggestions, [])
  assert.equal(checkedClean.versions.length, 1)
  assert.equal(checkedClean.approvedScriptId, null)
  assert.deepEqual(await json(clean.endpoint, 200, owner.session, {}), checkedClean)
  await verifySet(checkedClean, clean.base, 0, owner.id)
  console.log('SCRIPT-05 PASS: exact UTF-16 source ranges, independent draft and approval, serialized decisions, tenant isolation, audited role handoffs, and an explicit empty result.')
} finally {
  await pool.end()
}
