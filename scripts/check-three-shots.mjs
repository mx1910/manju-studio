import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { threeShotIdea, threeShotScript } from '../shared/three-shot-example.ts'

const origin = new URL(process.argv[2] ?? 'http://127.0.0.1:5173')
assert.equal(origin.protocol, 'http:')
assert.equal(origin.hostname, '127.0.0.1', 'Use a dedicated local validation server.')
assert.equal(origin.pathname, '/')
assert(!origin.username && !origin.password)

let cookie
async function request(path, method = 'GET', body) {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
}

async function json(path, method, body) {
  const response = await request(path, method, body)
  const result = await response.json()
  assert(response.ok, `${method ?? 'GET'} ${path}: ${response.status} ${result.error ?? ''}`)
  return result
}

const registration = await request('/auth/register', 'POST', {
  email: `three-shots-${randomUUID()}@example.com`,
  password: randomUUID(),
  displayName: '三镜头验证',
})
assert.equal(registration.status, 201, await registration.text())
cookie = registration.headers.getSetCookie()[0].split(';', 1)[0]

async function imageBytes(path, shotId, preview) {
  const image = await request(`${path}/shots/${shotId}/preview/${preview.id}`)
  assert.equal(image.status, 200)
  assert.match(image.headers.get('content-type'), /^image\/svg\+xml\b/i)
  const bytes = Buffer.from(await image.arrayBuffer())
  assert.equal(createHash('sha256').update(bytes).digest('hex'), preview.sha256)
  return bytes
}

async function checkProject(mode, sourceText) {
  const project = await json('/projects', 'POST', { title: `三镜头验证 ${mode}` })
  const path = `/projects/${project.id}`
  const imported = await json(`${path}/script`, 'POST', { mode, text: sourceText, localOnly: true })
  const [version] = imported.versions
  assert.equal(imported.source.text, sourceText)
  assert.equal(version.kind, mode === 'idea' ? 'template' : 'parsed')
  if (mode === 'import') {
    assert.equal(version.text, sourceText)
    assert.equal(version.scenes.map((scene) => scene.text).join(''), sourceText)
  }
  await json(`${path}/script/approve`, 'POST', { versionId: version.id })
  const storyboard = await json(`${path}/shots/from-script`, 'POST', {})
  const shots = storyboard.shots
  assert.equal(shots.length, 3)
  assert(shots.every((shot) => shot.scriptVersionId === version.id))
  for (const shot of shots) {
    await json(`${path}/shots/${shot.id}/preview`, 'POST', { taskId: randomUUID() })
  }

  const before = await json(path)
  const originalBytes = await Promise.all(shots.map((shot) => {
    const preview = before.shotPreviews.find((item) => item.shotId === shot.id)
    assert.equal(preview.revision, 1)
    return imageBytes(path, shot.id, preview)
  }))

  const secondPath = `${path}/shots/${shots[1].id}/preview`
  const originalSecond = before.shotPreviews.find((item) => item.shotId === shots[1].id)
  assert.equal((await request(`${path}/shots/${shots[0].id}/preview/${originalSecond.id}`)).status, 404)
  const redo = { taskId: randomUUID() }
  const redone = await json(secondPath, 'POST', redo)
  const retry = await json(secondPath, 'POST', redo)
  assert.deepEqual(retry.shotPreviews, redone.shotPreviews)
  assert.equal(retry.revision, redone.revision)
  assert.equal((await request(`${path}/shots/${shots[0].id}/preview`, 'POST', redo)).status, 409)

  const after = await json(path)
  assert.deepEqual(after.shots, before.shots)
  assert.deepEqual(after.versions, before.versions)
  assert.deepEqual(after.source, before.source)
  for (const [index, shot] of shots.entries()) {
    const previous = before.shotPreviews.find((item) => item.shotId === shot.id)
    const versions = after.shotPreviews.filter((item) => item.shotId === shot.id)
    assert.deepEqual(versions[0], previous)
    assert.deepEqual(await imageBytes(path, shot.id, versions[0]), originalBytes[index])
    if (index === 1) {
      assert.equal(versions.length, 2)
      assert.equal(versions[1].revision, 2)
      assert.notDeepEqual(await imageBytes(path, shot.id, versions[1]), originalBytes[index])
    } else {
      assert.equal(versions.length, 1)
    }
  }
  console.log(`${mode}: 3 shots, revisions 1/2/1, original text and S1/S3 image bytes preserved.`)
}

await checkProject('idea', threeShotIdea)
await checkProject('import', threeShotScript)
