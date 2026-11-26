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

const userAgent = `AuditFixture-${randomUUID()}`

async function request(path, status, { method = 'GET', session, body } = {}) {
  const response = await fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      'User-Agent': userAgent,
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

function sessionCookie(response) {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the validation account.')
  return cookie.split(';', 1)[0]
}

async function register() {
  const credentials = {
    email: `audit-check-${randomUUID()}@example.com`,
    password: `audit-password-${randomUUID()}`,
  }
  const displayName = `audit-name-${randomUUID()}`
  const response = await request('/auth/register', 201, post({ ...credentials, displayName }))
  const { user } = await response.json()
  return { id: user.id, credentials, displayName, session: sessionCookie(response) }
}

async function projectEvents(projectId) {
  const { rows } = await pool.query(
    `SELECT to_jsonb(event) AS record FROM manju_domain.audit_events event
      WHERE event.project_id = $1 ORDER BY event.action, event.id`, [projectId],
  )
  return rows.map(({ record }) => record)
}

function verifyRedaction(records, samples) {
  const encoded = JSON.stringify(records)
  assert(samples.every(sample => !encoded.includes(sample)),
    'Audit event rows contain a synthetic credential, private text, or request detail.')
}

try {
  const { rows: [{ watermark }] } = await pool.query(
    'SELECT COALESCE(max(event_id), 0) AS watermark FROM public.security_audit_events',
  )
  const owner = await register()
  const outsider = await register()
  const invalidPassword = `audit-invalid-${randomUUID()}`
  const unknownEmail = `audit-unknown-${randomUUID()}@example.com`
  const badCredentials = await json('/auth/login', 401, post({ email: owner.credentials.email, password: invalidPassword }))
  const unknownAccount = await json('/auth/login', 401, post({ email: unknownEmail, password: invalidPassword }))
  assert.deepEqual(badCredentials, unknownAccount, 'Failed sign-in must not reveal whether the account exists.')
  const signedIn = await request('/auth/login', 200, post(owner.credentials, owner.session))
  const session = sessionCookie(signedIn)
  assert(session !== owner.session, 'Successful sign-in should rotate the existing session.')

  const title = `audit-project-${randomUUID()}`
  const scriptSentinel = `audit-script-${randomUUID()}`
  const script = `第1场：书房\n林夏：${scriptSentinel}`
  const assetName = `audit-asset-${randomUUID()}`
  const assetDescription = `audit-description-${randomUUID()}`
  const project = await json('/projects', 201, post({ title }, session))
  const path = `/projects/${project.id}`
  assert.equal((await projectEvents(project.id)).length, 1, 'The app and audit reader must use the same database.')
  const imported = await json(`${path}/script`, 201, post({ mode: 'import', text: script, localOnly: true }, session))
  const [{ id: versionId }] = imported.versions
  const withAsset = await json(`${path}/assets`, 201,
    post({ type: 'character', name: assetName, description: assetDescription }, session))
  const [{ id: assetId, versions: [{ id: assetVersionId }] }] = withAsset.assets
  const { rows: [{ episode_id: episodeId }] } = await pool.query(
    'SELECT episode_id FROM manju_domain.script_versions WHERE project_id = $1 AND id = $2',
    [project.id, versionId],
  )
  const baseline = await projectEvents(project.id)
  const scriptApproval = `${path}/script/approve`
  const assetApproval = `${path}/assets/${assetId}/approve`
  const scriptApprovalBody = { versionId }
  const assetApprovalBody = { versionId: assetVersionId }
  await request(scriptApproval, 404, post(scriptApprovalBody, outsider.session))
  await request(assetApproval, 404, post(assetApprovalBody, outsider.session))
  assert.deepEqual(await json(path, 200, { session }), withAsset, 'Denied approvals must preserve the project snapshot.')
  assert.deepEqual(await projectEvents(project.id), baseline, 'Denied approvals must not produce project success audit events.')

  const approvedScript = await json(scriptApproval, 200, post(scriptApprovalBody, session))
  assert.equal(approvedScript.approvedScriptId, versionId)
  const approvedAsset = await json(assetApproval, 200, post(assetApprovalBody, session))
  assert.equal(approvedAsset.assets[0].approvedVersionId, assetVersionId)
  await request(scriptApproval, 200, post(scriptApprovalBody, session))
  await request(assetApproval, 200, post(assetApprovalBody, session))
  const projectRows = await projectEvents(project.id)
  assert.deepEqual(projectRows.map(({ project_id, account_id, action, subject_id, facts }) =>
    ({ project_id, account_id, action, subject_id, facts })), [
    { project_id: project.id, account_id: owner.id, action: 'asset.approved', subject_id: assetVersionId, facts: { assetId } },
    { project_id: project.id, account_id: owner.id, action: 'project.created', subject_id: project.id, facts: {} },
    { project_id: project.id, account_id: owner.id, action: 'script.approved', subject_id: versionId, facts: { episodeId } },
  ])

  await request('/auth/logout', 204, post({}, session))
  await request(path, 401, { session })
  const { rows } = await pool.query(
    `SELECT to_jsonb(event) AS record FROM public.security_audit_events event
      WHERE event.event_id > $1 ORDER BY event.event_id`, [watermark],
  )
  const securityRows = rows.map(({ record }) => record)
  assert.deepEqual(securityRows.map(({ account_id, action, subject_id }) => ({ account_id, action, subject_id })), [
    { account_id: owner.id, action: 'auth.registered', subject_id: null },
    { account_id: outsider.id, action: 'auth.registered', subject_id: null },
    { account_id: null, action: 'auth.login_failed', subject_id: null },
    { account_id: null, action: 'auth.login_failed', subject_id: null },
    { account_id: owner.id, action: 'auth.login_succeeded', subject_id: null },
    { account_id: outsider.id, action: 'project.access_denied', subject_id: project.id },
    { account_id: outsider.id, action: 'project.access_denied', subject_id: project.id },
    { account_id: owner.id, action: 'auth.logged_out', subject_id: null },
  ])
  assert([...projectRows, ...securityRows].every(row => Number.isFinite(Date.parse(row.occurred_at))))
  verifyRedaction([...projectRows, ...securityRows], [
    ...Object.values(owner.credentials), ...Object.values(outsider.credentials), invalidPassword, unknownEmail,
    owner.session.split('=')[1], outsider.session.split('=')[1], session.split('=')[1],
    owner.displayName, outsider.displayName, title, scriptSentinel, assetName, assetDescription, userAgent, '127.0.0.1',
  ])
  console.log('SAAS-07 PASS: committed project audit, denied foreign mutations, authentication outcomes, and audit redaction.')
} finally {
  await pool.end()
}
