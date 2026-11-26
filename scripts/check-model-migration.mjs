import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'

const [mode, address, fixturePath] = process.argv.slice(2)
assert(['capture', 'verify'].includes(mode) && address && fixturePath, 'Usage: capture|verify http://127.0.0.1:PORT FIXTURE_FILE')
const origin = new URL(address)
assert.equal(origin.protocol, 'http:')
assert.equal(origin.hostname, '127.0.0.1')
assert.equal(origin.pathname, '/')
assert(!origin.username && !origin.password)

let cookie
function request(path, method = 'GET', body, type) {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': type ?? 'application/json' } : {}),
    },
    body: body === undefined || type ? body : JSON.stringify(body),
  })
}

async function json(path, method, body, type) {
  const response = await request(path, method, body, type)
  const data = await response.json()
  assert(response.ok, `${path}: ${response.status} ${data.error ?? ''}`)
  return data
}

async function signIn(method, credentials) {
  const response = await request(`/auth/${method}`, 'POST', credentials)
  assert(response.ok, await response.text())
  cookie = response.headers.getSetCookie()[0].split(';', 1)[0]
}

async function imageHash(path) {
  const image = await request(path)
  assert(image.ok, `${path}: ${image.status}`)
  return createHash('sha256').update(Buffer.from(await image.arrayBuffer())).digest('hex')
}

async function capture() {
  const credentials = { email: `migration-${randomUUID()}@example.com`, password: randomUUID(), displayName: '本地迁移验证' }
  await signIn('register', credentials)
  const empty = await json('/projects', 'POST', { title: '旧版空项目' })
  const created = await json('/projects', 'POST', { title: '旧版创作项目' })
  const path = `/projects/${created.id}`
  const source = Buffer.from('第1场：站台\r\n林夏：🎬 保持这句台词。\r\n\r\n第2场：门口\r\n周言：先等我。\r\n')
  const imported = await json(`${path}/script/import?filename=${encodeURIComponent('站台原稿.txt')}`, 'POST', source, 'application/octet-stream')
  await json(`${path}/script/approve`, 'POST', { versionId: imported.versions[0].id })
  const storyboard = await json(`${path}/shots/from-script`, 'POST', {})
  const firstShot = storyboard.shots[0]
  const shotPath = `${path}/shots/${firstShot.id}`

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')
  const uploaded = await json(`${path}/media?filename=${encodeURIComponent('参考图.png')}`, 'POST', png, 'application/octet-stream')
  const assetProject = await json(`${path}/assets`, 'POST', { type: 'character', name: '林夏', description: '浅灰外套', mediaIds: [uploaded.media[0].id] })
  const asset = assetProject.assets[0]
  const assetPath = `${path}/assets/${asset.id}`
  await json(`${assetPath}/approve`, 'POST', { versionId: asset.versions[0].id })
  const oldBinding = { assetId: asset.id, versionId: asset.versions[0].id, direction: '面向站台' }
  await json(shotPath, 'PATCH', { ...firstShot, composition: '早期构图', bindings: [oldBinding] })
  await json(`${shotPath}/manifests`, 'POST', {})
  await json(`${shotPath}/preview`, 'POST', { taskId: randomUUID() })

  const expanded = await json(`${assetPath}/versions`, 'POST', { description: '深蓝外套' })
  const latestAsset = expanded.assets[0].versions[1]
  await json(`${assetPath}/approve`, 'POST', { versionId: latestAsset.id })
  await json(shotPath, 'PATCH', { ...firstShot, composition: '当前构图', bindings: [{ ...oldBinding, versionId: latestAsset.id }] })
  await json(`${shotPath}/manifests`, 'POST', {})
  await json(`${shotPath}/preview`, 'POST', { taskId: randomUUID() })
  const edits = await json(`${path}/script/versions`, 'POST', {
    text: imported.versions[0].text.replace('先等我', '等下一班车'),
    baseVersionId: imported.versions[0].id,
  })
  await json(`${path}/script/approve`, 'POST', { versionId: edits.versions[1].id })
  const populated = await json(path)
  const mediaPath = `${path}/media/${populated.media[0].id}`
  const binaries = [{ path: mediaPath, hash: await imageHash(mediaPath) }]
  for (const preview of populated.shotPreviews) {
    const imagePath = `${path}/shots/${preview.shotId}/preview/${preview.id}`
    binaries.push({ path: imagePath, hash: await imageHash(imagePath) })
  }
  assert.equal(populated.manifests.length, 2)
  assert.equal(populated.versions.length, 2)
  assert.equal(populated.shotPreviews.length, 2)
  await writeFile(fixturePath, JSON.stringify({ credentials, empty, populated, binaries }), { mode: 0o600, flag: 'wx' })
  console.log('Saved a legacy fixture with two script versions, two manifests, reference media and two previews.')
}

async function verify() {
  const { credentials, empty, populated, binaries } = JSON.parse(await readFile(fixturePath, 'utf8'))
  await signIn('login', credentials)
  assert.deepEqual(await json(`/projects/${empty.id}`), empty)
  const path = `/projects/${populated.id}`
  assert.deepEqual(await json(path), populated)
  if (populated.source?.filename && !populated.source.file) {
    assert.equal((await request(`${path}/script/original`)).status, 404, 'Legacy text has no original file bytes')
  }
  for (const binary of binaries) assert.equal(await imageHash(binary.path), binary.hash)

  const shotPath = `${path}/shots/${populated.shots[0].id}`
  const unchanged = await json(`${shotPath}/manifests`, 'POST', {})
  assert.deepEqual(unchanged, populated, 'Unchanged migrated manifest must compile idempotently')
  const edited = await json(shotPath, 'PATCH', { ...populated.shots[0], composition: '迁移后的构图' })
  const compiled = await json(`${shotPath}/manifests`, 'POST', {})
  assert.equal(compiled.manifests.length, populated.manifests.length + 1)
  assert.deepEqual(compiled.manifests.slice(0, -1), populated.manifests)
  assert.equal(compiled.manifests.at(-1).shot.composition, edited.shots[0].composition)
  assert.deepEqual(compiled.shots.slice(1), populated.shots.slice(1))
  assert.deepEqual(compiled.source, populated.source)
  assert.deepEqual(compiled.versions, populated.versions)
  console.log('PASS legacy empty and populated projects hydrate exactly, binaries preserve hashes, and new revisions retain history.')
}

await (mode === 'capture' ? capture() : verify())
