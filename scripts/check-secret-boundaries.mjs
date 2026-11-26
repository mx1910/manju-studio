import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable production app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const fixturePath = process.argv[3]
assert(fixturePath, 'Provide the path to the synthetic provider secret fixture.')
const fixture = (await readFile(fixturePath, 'utf8')).trim()
assert(fixture, 'Expected a nonempty synthetic provider secret.')

async function request(path, expectedStatus, { method = 'GET', session, body } = {}) {
  const url = new URL(path, origin)
  assert(url.origin === origin.origin && !url.username && !url.password,
    'Validation requests must stay on the supplied loopback origin.')
  const response = await fetch(url, {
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
  const content = await response.text()
  assert(!content.includes(fixture) && ![...response.headers.values()].some(value => value.includes(fixture)),
    'An application response exposed the synthetic provider secret.')
  assert.equal(response.status, expectedStatus, `${method} ${url.pathname}`)
  return { headers: response.headers, content }
}

function post(body, session) {
  return { method: 'POST', body, session }
}

async function json(path, status, options) {
  return JSON.parse((await request(path, status, options)).content)
}

function referencedAssets(html) {
  const refs = new Set()
  for (const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/giu)) {
    const script = /^<script\b/iu.test(tag)
    const stylesheet = /\srel\s*=\s*["'](?:stylesheet|modulepreload)["']/iu.test(tag)
    if (!script && !stylesheet) continue
    const attribute = script ? /\ssrc\s*=\s*["']([^"']+)["']/iu : /\shref\s*=\s*["']([^"']+)["']/iu
    const ref = attribute.exec(tag)?.[1]
    if (ref) refs.add(ref)
  }
  return refs
}

await request('/api/config', 401)
for (const protectedPath of ['/.env', '/server/text-model.ts', '/server/secrets.ts']) {
  await request(protectedPath, 404)
}
const { content: html } = await request('/', 200)
const assets = referencedAssets(html)
assert([...assets].some(ref => /\.js(?:[?#]|$)/u.test(ref)), 'Expected the built JavaScript entry in production HTML.')
for (const asset of assets) await request(asset, 200)

const registration = await request('/api/auth/register', 201, post({
  email: `secret-check-${randomUUID()}@example.com`,
  password: randomUUID(),
  displayName: '服务端密钥验收',
}))
const cookie = registration.headers.getSetCookie().find(value => value.startsWith('manju_session='))
assert(cookie, 'Expected a session for the validation account.')
const session = cookie.split(';', 1)[0]
assert.deepEqual(await json('/api/config', 200, { session }), { textProvider: 'deepseek' })

const successful = await json('/api/projects', 201, post({ title: '密钥验收·成功' }, session))
const successPath = `/api/projects/${successful.id}`
const generated = await json(`${successPath}/script`, 201, post({
  mode: 'outline', text: 'fixture-provider-success',
}, session))
assert.equal(generated.versions.length, 1)
assert.equal(generated.versions[0].kind, 'generated')
assert(generated.versions[0].text.includes('本地密钥验收'), 'Expected the local provider fixture response.')
await request(`${successPath}/generation/jobs`, 404, post({ kind: 'image', reservedUnits: 1 }, session))

const rejected = await json('/api/projects', 201, post({ title: '密钥验收·拒绝' }, session))
const rejectionPath = `/api/projects/${rejected.id}`
const failure = await json(`${rejectionPath}/script`, 502, post({
  mode: 'outline', text: 'fixture-provider-rejection',
}, session))
assert.deepEqual(failure, { error: 'DeepSeek 没有返回完整草稿。请检查配置或稍后重试。' })
const unchanged = await json(rejectionPath, 200, { session })
assert.equal(unchanged.source, null)
assert.deepEqual(unchanged.versions, [])

console.log('SAAS-05 PASS: production assets and client responses omit the secret, provider rejection preserves the project, and job submission remains server-only.')
