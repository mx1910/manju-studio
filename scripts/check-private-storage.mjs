import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'

const origin = new URL(process.argv[2] ?? '')
const endpoint = new URL(process.env.MANJU_S3_ENDPOINT ?? '')
const database = new URL(process.env.MANJU_DATABASE_URL ?? '')
for (const url of [origin, endpoint, database]) assert.equal(url.hostname, '127.0.0.1')
assert.equal(origin.protocol, 'http:')
assert.equal(endpoint.protocol, 'http:')
assert.equal(database.protocol, 'postgresql:')
assert.equal(process.env.MANJU_MEDIA_STORAGE, 's3')
const bucket = process.env.MANJU_S3_BUCKET
assert.match(bucket, /^[a-z0-9-]+$/)

const { pool } = await import('../server/db.ts')
const { mediaStorage } = await import('../server/media-storage.ts')
assert(mediaStorage)

const hash = (content) => createHash('sha256').update(content).digest('hex')
const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')

function request(path, { method = 'GET', body, cookie, binary = false } = {}) {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' } : {}),
    },
    body: body === undefined || binary ? body : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  })
}

async function register() {
  const response = await request('/auth/register', { method: 'POST', body: {
    email: `storage-check-${randomUUID()}@example.com`, password: randomUUID(), displayName: '私有媒体验收',
  } })
  assert.equal(response.status, 201, await response.text())
  return response.headers.getSetCookie()[0].split(';', 1)[0]
}

async function awaitDelivery(projectId, mediaId) {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const { rows: [receipt] } = await pool.query(
      'SELECT object_key, status, attempts FROM public.project_media_transfers WHERE project_id = $1 AND media_id = $2 AND target_id = $3',
      [projectId, mediaId, mediaStorage.targetId],
    )
    if (receipt?.status === 'stored') return receipt
    await setTimeout(100)
  }
  throw new Error('S3 media transfer did not complete')
}

try {
  const cookie = await register()
  const outsider = await register()
  const created = await request('/projects', { cookie, method: 'POST', body: { title: '私有存储验收项目' } })
  assert.equal(created.status, 201)
  const { id: projectId } = await created.json()
  const uploaded = await request(`/projects/${projectId}/media?filename=private-check.png`, {
    method: 'POST', cookie, body: bytes, binary: true,
  })
  const project = await uploaded.json()
  assert.equal(uploaded.status, 201, project.error)
  const [asset] = project.media
  assert.equal(asset.size, bytes.length)
  assert.deepEqual(Object.keys(asset).sort(), ['createdAt', 'filename', 'id', 'mime', 'size'])
  const mediaPath = `/projects/${projectId}/media/${asset.id}`
  const receipt = await awaitDelivery(projectId, asset.id)
  assert.equal(receipt.attempts, 1)
  const digest = hash(bytes)
  assert.deepEqual(await mediaStorage.get(receipt.object_key, bytes.length, digest), bytes)
  await mediaStorage.put(receipt.object_key, bytes, 'image/png', digest)
  const conflict = Buffer.from(bytes)
  conflict[conflict.length - 1] ^= 1
  await assert.rejects(mediaStorage.put(receipt.object_key, conflict, 'image/png', hash(conflict)))
  assert.deepEqual(await mediaStorage.get(receipt.object_key, bytes.length, digest), bytes)

  const anonymous = await fetch(new URL(`/${bucket}/${receipt.object_key}`, endpoint), { redirect: 'error', signal: AbortSignal.timeout(3000) })
  assert.equal(anonymous.status, 403)
  assert.equal((await request(mediaPath)).status, 401)
  assert.equal((await request(mediaPath, { cookie: outsider })).status, 404)
  const trace = process.env.MANJU_S3_TEST_TRACE
  const traceBefore = trace ? (await readFile(trace, 'utf8')).length : 0
  const owned = await request(mediaPath, { cookie })
  assert.equal(owned.status, 200)
  assert.deepEqual(Buffer.from(await owned.arrayBuffer()), bytes)
  if (trace) {
    assert.match((await readFile(trace, 'utf8')).slice(traceBefore), /(?:^|\n)GET 200(?:\n|$)/)
  }
  console.log('PASS private S3 delivery, byte integrity, conditional writes, and owner-only application reads.')
} finally {
  mediaStorage.close()
  await pool.end()
}
