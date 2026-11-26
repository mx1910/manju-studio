import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const serverUrl = process.argv[2]
assert(serverUrl, 'Provide the disposable local app URL: http://127.0.0.1:PORT')
const base = new URL(serverUrl)
assert.equal(base.protocol, 'http:')
assert.equal(base.hostname, '127.0.0.1', 'Use a loopback-only validation server.')
assert(base.pathname === '/' && !base.search && !base.hash && !base.username && !base.password,
  'Provide only an HTTP origin on 127.0.0.1.')

const testPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/ksAAAAASUVORK5CYII=',
  'base64',
)

async function request(path, status, { method = 'GET', session, body, bytes, origin = base.origin } = {}) {
  const response = await fetch(new URL(`/api${path}`, base), {
    method,
    redirect: 'error',
    headers: {
      ...(method === 'GET' ? {} : { Origin: origin }),
      ...(session ? { Cookie: session } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(bytes !== undefined ? { 'Content-Type': 'application/octet-stream' } : {}),
    },
    body: bytes ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(response.status, status, `${method} ${path}`)
  return response
}

async function json(path, status, options) {
  return (await request(path, status, options)).json()
}

async function reject(path, status, options) {
  const response = await request(path, status, options)
  assert.equal(typeof (await response.json()).error, 'string', `${path} should return an API error`)
  assert(!response.headers.getSetCookie().some((value) => /^manju_session=[^;]/u.test(value)),
    'Denied requests should not start a session.')
}

function assignedSession(response) {
  const header = response.headers.getSetCookie().find((value) => value.startsWith('manju_session='))
  assert(header && /;\s*HttpOnly(?:;|$)/i.test(header) && /;\s*SameSite=Strict(?:;|$)/i.test(header),
    'Expected a session cookie with HttpOnly and SameSite=Strict.')
  const session = header.split(';', 1)[0]
  assert(session.length > 'manju_session='.length, 'Expected a nonempty session cookie.')
  return session
}

async function signUp(displayName) {
  const credentials = { email: `account-boundary-${randomUUID()}@example.com`, password: randomUUID() }
  const response = await request('/auth/register', 201, {
    method: 'POST', body: { ...credentials, displayName },
  })
  const session = assignedSession(response)
  const { user } = await response.json()
  assert.equal(user.email, credentials.email)
  assert.equal(user.displayName, displayName)
  assert.equal(typeof user.id, 'string')
  assert.equal('password' in user || 'password_hash' in user || 'password_salt' in user, false)
  assert.deepEqual((await json('/auth/session', 200, { session })).user, user)
  return { credentials, user, session }
}

async function logOut(session) {
  const response = await request('/auth/logout', 204, { method: 'POST', session })
  assert(response.headers.getSetCookie().some((value) => value.startsWith('manju_session=;')),
    'Logout should clear the browser cookie.')
  assert.deepEqual(await json('/auth/session', 200, { session }), { user: null })
  await reject('/projects', 401, { session })
}

async function signIn(account) {
  const response = await request('/auth/login', 200, { method: 'POST', body: account.credentials })
  const session = assignedSession(response)
  assert(session !== account.session, 'Relogin should issue a fresh session.')
  assert.deepEqual((await response.json()).user, account.user)
  return session
}

function post(session, body = {}) {
  return { method: 'POST', session, body }
}

async function verifyMedia(mediaPath, previewPath, ownerSession, expectedPreviewHash) {
  const media = await request(mediaPath, 200, { session: ownerSession })
  assert.match(media.headers.get('content-type') ?? '', /^image\/png\b/i)
  assert.match(media.headers.get('cache-control') ?? '', /\bno-store\b/i)
  assert.deepEqual(Buffer.from(await media.arrayBuffer()), testPng)

  const preview = await request(previewPath, 200, { session: ownerSession })
  assert.match(preview.headers.get('content-type') ?? '', /^image\/svg\+xml\b/i)
  assert.match(preview.headers.get('cache-control') ?? '', /\bno-store\b/i)
  const bytes = Buffer.from(await preview.arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expectedPreviewHash)
}

assert.deepEqual(await json('/auth/session', 200), { user: null })
await reject('/projects', 401)
await reject('/projects', 401, post(undefined, { title: 'No session' }))

const owner = await signUp('边界验收甲')
const other = await signUp('边界验收乙')
assert.notEqual(owner.user.id, other.user.id)
await reject('/auth/register', 409, post(undefined, { ...owner.credentials, displayName: owner.user.displayName }))
await reject('/auth/login', 401, post(undefined, { ...owner.credentials, password: randomUUID() }))

const a = await json('/projects', 201, post(owner.session, { title: '甲的项目' }))
const b = await json('/projects', 201, post(other.session, { title: '乙的项目' }))
const aPath = `/projects/${a.id}`
const bPath = `/projects/${b.id}`
assert.deepEqual((await json('/projects', 200, { session: owner.session })).map(({ id }) => id), [a.id])
assert.deepEqual((await json('/projects', 200, { session: other.session })).map(({ id }) => id), [b.id])
assert.equal((await json(aPath, 200, { session: owner.session })).id, a.id)
assert.equal((await json(bPath, 200, { session: other.session })).id, b.id)
await reject(bPath, 404, { session: owner.session })
await reject(aPath, 404, { session: other.session })
await reject('/projects', 403, {
  ...post(owner.session, { title: '来自其他来源' }), origin: 'https://other-origin.invalid',
})
assert.deepEqual((await json('/projects', 200, { session: owner.session })).map(({ id }) => id), [a.id])

const source = await json(`${aPath}/script`, 201, post(owner.session, {
  mode: 'import', localOnly: true, text: '第1场：书房\n快递员：这封信是给你的。',
}))
const [version] = source.versions
assert.equal(version.kind, 'parsed')
await json(`${aPath}/script/approve`, 200, post(owner.session, { versionId: version.id }))
const story = await json(`${aPath}/shots/from-script`, 200, post(owner.session))
const [shot] = story.shots
assert(shot, 'The fixture script should create a shot.')
const withPreview = await json(`${aPath}/shots/${shot.id}/preview`, 200, post(owner.session, { taskId: randomUUID() }))
const [preview] = withPreview.shotPreviews
assert(preview, 'The local fixture preview should be present.')
const mediaBody = { method: 'POST', bytes: testPng }
const upload = `${aPath}/media?filename=reference.png`
const withMedia = await json(upload, 201, { ...mediaBody, session: owner.session })
const [media] = withMedia.media
assert(media, 'The uploaded fixture should be present.')
const mediaPath = `${aPath}/media/${media.id}`
const previewPath = `${aPath}/shots/${shot.id}/preview/${preview.id}`
await verifyMedia(mediaPath, previewPath, owner.session, preview.sha256)

const updateShot = {
  title: '试改镜头', description: shot.description, composition: shot.composition,
  seconds: shot.seconds, aspect: shot.aspect, bindings: shot.bindings,
}
await reject(`${aPath}/shots/${shot.id}`, 404, { method: 'PATCH', session: other.session, body: updateShot })
await reject(upload, 404, { ...mediaBody, session: other.session })
await reject(`${aPath}/shots/${shot.id}/preview`, 404, post(other.session, { taskId: randomUUID() }))
for (const path of [mediaPath, previewPath]) {
  await reject(path, 401)
  await reject(path, 404, { session: other.session })
  await reject(path.replace(aPath, bPath), 404, { session: other.session })
}
assert.deepEqual(await json(aPath, 200, { session: owner.session }), withMedia,
  'Denied requests should leave the owned project unchanged.')

await logOut(owner.session)
await reject(aPath, 401, { session: owner.session })
await reject(mediaPath, 401, { session: owner.session })
await reject(previewPath, 401, { session: owner.session })
assert.equal((await json(bPath, 200, { session: other.session })).id, b.id,
  'Logging out one account should leave the other session active.')
const ownerRelogin = await signIn(owner)
assert.deepEqual(await json(aPath, 200, { session: ownerRelogin }), withMedia)
await verifyMedia(mediaPath, previewPath, ownerRelogin, preview.sha256)
await reject(aPath, 401, { session: owner.session })

await logOut(other.session)
const otherRelogin = await signIn(other)
assert.equal((await json(bPath, 200, { session: otherRelogin })).id, b.id)
await reject(aPath, 404, { session: otherRelogin })
await logOut(ownerRelogin)
await logOut(otherRelogin)

console.log('SAAS-01 PASS: session lifecycle, project ownership, private media and preview scope, and same-origin writes.')
