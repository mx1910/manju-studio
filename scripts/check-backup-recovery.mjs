import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'

const [mode, baseUrl, fixturePath] = process.argv.slice(2)
assert(['capture', 'restore'].includes(mode) && fixturePath,
  'Usage: node scripts/check-backup-recovery.mjs capture|restore http://127.0.0.1:PORT fixture.json')
const origin = new URL(baseUrl)
assert.equal(origin.href, `http://127.0.0.1:${origin.port}/`, 'Use a dedicated local validation server.')

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')
const script = '第一场 车站大厅\r\n小岚：请留着这张票。🙂\r\n第二场 月台\r\n车灯渐亮。\r\n'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

function request(path, { method = 'GET', cookie, body, binary = false } = {}) {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }),
    },
    body: body === undefined || binary ? body : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  })
}

async function json(path, options, status = 200) {
  const response = await request(path, options)
  assert.equal(response.status, status, `${options?.method ?? 'GET'} ${path}`)
  return response.json()
}

function credentials() {
  return { email: `backup-${randomUUID()}@example.test`, password: randomUUID() }
}

async function authenticate(action, identity) {
  const response = await request(`/auth/${action}`, { method: 'POST', body: identity })
  assert.equal(response.status, action === 'register' ? 201 : 200, `Fixture ${action} failed`)
  return response.headers.getSetCookie()[0].split(';', 1)[0]
}

async function mediaHashes(project, cookie, outsiderCookie) {
  const path = `/projects/${project.id}`
  const links = [
    ...project.media.map((image) => ({ path: `${path}/media/${image.id}`, hash: sha(png) })),
    ...project.shotPreviews.map((preview) => ({
      path: `${path}/shots/${preview.shotId}/preview/${preview.id}`, hash: preview.sha256,
    })),
  ]
  assert.equal(links.length, 3)
  return Promise.all(links.map(async (link) => {
    const response = await request(link.path, { cookie })
    assert.equal(response.status, 200)
    const hash = sha(Buffer.from(await response.arrayBuffer()))
    assert.equal(hash, link.hash)
    assert.equal((await request(link.path, { cookie: outsiderCookie })).status, 404)
    return hash
  }))
}

if (mode === 'capture') {
  const owner = credentials()
  const outsider = credentials()
  const cookie = await authenticate('register', { ...owner, displayName: '备份验收账号' })
  const outsiderCookie = await authenticate('register', { ...outsider, displayName: '访问隔离验收账号' })
  const create = (path, body, status) => json(path, { method: 'POST', cookie, body }, status)
  const { id } = await create('/projects', { title: '备份恢复验收' }, 201)
  const path = `/projects/${id}`
  const imported = await create(`${path}/script`, { mode: 'import', text: script }, 201)
  const baseVersionId = imported.versions[0].id
  const edited = await create(`${path}/script/versions`, { baseVersionId, text: script + '小岚：我们走。' }, 201)
  await create(`${path}/script/approve`, { versionId: edited.versions.at(-1).id })
  await json(`${path}/media?filename=fixture.png`, { method: 'POST', cookie, body: png, binary: true }, 201)
  const storyboard = await create(`${path}/shots/from-script`, {})
  const { id: shotId } = storyboard.shots[0]
  await create(`${path}/shots/${shotId}/manifests`, {})
  for (let revision = 1; revision <= 2; revision++) {
    await create(`${path}/shots/${shotId}/preview`, { taskId: randomUUID() })
  }
  const project = await json(path, { cookie })
  assert.equal(project.source.text, script)
  assert.equal(project.versions.length, 2)
  assert.equal(project.manifests.length, 1)
  const hashes = await mediaHashes(project, cookie, outsiderCookie)
  await writeFile(fixturePath, JSON.stringify({ owner, outsider, project, hashes, archivedSession: cookie }), { flag: 'wx', mode: 0o600 })
  console.log('Backup recovery fixture captured with two script versions, a manifest and three private media files.')
} else {
  const { owner, outsider, project, hashes, archivedSession } = JSON.parse(await readFile(fixturePath, 'utf8'))
  assert.equal((await request(`/projects/${project.id}`, { cookie: archivedSession })).status, 401)
  const cookie = await authenticate('login', owner)
  const outsiderCookie = await authenticate('login', outsider)
  const path = `/projects/${project.id}`
  const recovered = await json(path, { cookie })
  assert.deepEqual(recovered, project)
  assert.deepEqual(await mediaHashes(recovered, cookie, outsiderCookie), hashes)
  assert.equal((await request(path, { cookie: outsiderCookie })).status, 404)
  const continued = await json(`${path}/script/versions`, {
    method: 'POST', cookie, body: { baseVersionId: project.approvedScriptId, text: script + '恢复后添加的草稿。' },
  }, 201)
  assert.equal(continued.versions.length, project.versions.length + 1)
  assert.equal(continued.source.text, project.source.text)
  assert.equal(continued.approvedScriptId, project.approvedScriptId)
  console.log('SAAS-07 PASS: recovered logins, exact project snapshot and media hashes, preserved private scope, and continued version edits.')
}
