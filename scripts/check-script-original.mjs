import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import JSZip from 'jszip'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)

const txtText = '第1场：书房\r\n林夏：这封信仍在原处🪶。\r\n\t（留空）\r\n'
const txtBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(txtText, 'utf8')])
const docxText = '第1场：书房\n\n林夏：这是原本的结尾📩。\n\n'
// Minimal WordprocessingML document with two paragraphs and a bold scene heading.
const docxBytes = Buffer.from(`
UEsDBBQAAAAIAAAAIQAXmADX6wAAALIBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbH1QyU4DMQy98xWRr2gmAweEUKc9sByB
Q/kAK/HMRM2mOC3t3+NpoQdUONpvs99itQ9e7aiwS7GHm7YDRdEk6+LYw8f6pbkHxRWjRZ8i9XAghtXyarE+ZGIl4sg9TLXm
B63ZTBSQ25QpCjKkErDKWEad0WxwJH3bdXfapFgp1qbOHiBmTzTg1lf1vJf96ZJCnkE9nphzWA+Ys3cGq+B6F+2vmOY7ohXl
kcOTy3wtBNCXI2bo74Qf4ZuUU5wl9Y6lvmIQmv5MxWqbzDaItP3f58KlaRicobN+dsslGWKW1oNvz0hAF88f6GPlyy9QSwME
FAAAAAgAAAAhAD+t/vqvAAAALAEAAAsAAABfcmVscy8ucmVsc43POw7CMAwA0J1TRN5pWgaEUEMXhNQVlQNEiZtWNB/F4dPb
k4EBKgZG/57tunnaid0x0uidgKoogaFTXo/OCLh0p/UOGCXptJy8QwEzEjSHVX3GSaY8Q8MYiGXEkYAhpbDnnNSAVlLhA7pc
6X20MuUwGh6kukqDfFOWWx4/DVigrNUCYqsrYN0c8B/c9/2o8OjVzaJLP3YsOrIso8Ek4OGj5vqdLjILPJ/Dv548vABQSwME
FAAAAAgAAAAhADWAulLxAAAAOAEAABEAAAB3b3JkL2RvY3VtZW50LnhtbLOxr8jNUShLLSrOzM+zVTLUM1BSSM1Lzk/JzEu3
VQoNcdO1UFIoLknMS0nMyc9LtVWqTC1Wsrfjsim3SslPLs1NzStRAJqQV2xVbquUUVJSYKWvX5yckZqbWKyXX5CaB5RLyy/K
TSwBcovS9cvzi1IKivKTU4uLgRbk5ugbGRiY6ecmZuYp2QGNTMpPqQSbXQDiFYGJADCVpG9now/nldg9X7PG8OmcXe/3zHqy
c9mzjv0gyRKIEjBZgGZMid2zedOfLukHanixf+azGeuf9s1/NmfN81ktz3dPfrph34f5k1c+bmjCZow+1F0gBszPdgBQSwEC
FAAUAAAACAAAACEAF5gA1+sAAACyAQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUABQAAAAI
AAAAIQA/rf76rwAAACwBAAALAAAAAAAAAAAAAACAARwBAABfcmVscy8ucmVsc1BLAQIUABQAAAAIAAAAIQA1gLpS8QAAADgB
AAARAAAAAAAAAAAAAACAAfQBAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAAAUAwAAAAA=
`, 'base64')
const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')

async function request(path, status, { method = 'GET', session, body, bytes, encoding } = {}) {
  const response = await fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(method === 'GET' ? {} : { Origin: origin.origin }),
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(bytes === undefined ? {} : { 'Content-Type': 'application/octet-stream' }),
      ...(encoding ? { 'Content-Encoding': encoding } : {}),
    },
    body: bytes ?? (body === undefined ? undefined : JSON.stringify(body)),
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

async function register(displayName) {
  const response = await request('/auth/register', 201, post({
    email: `original-script-check-${randomUUID()}@example.com`,
    password: randomUUID(),
    displayName,
  }))
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a validation account session.')
  return cookie.split(';', 1)[0]
}

async function projectPath(title, session) {
  const { id } = await json('/projects', 201, post({ title }, session))
  return `/projects/${id}`
}

function upload(path, filename, bytes, session, status = 201) {
  return json(`${path}/script/import?filename=${encodeURIComponent(filename)}`, status, { method: 'POST', bytes, session })
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function checkDownload(path, source, bytes, session) {
  const response = await request(`${path}/script/original`, 200, { session })
  const disposition = response.headers.get('content-disposition') ?? ''
  assert.match(disposition, /^attachment(?:;|$)/iu)
  const encodedFilename = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/iu.exec(disposition)?.[1]
  assert(encodedFilename, 'Attachment with a Chinese filename requires a UTF-8 filename parameter.')
  assert.equal(decodeURIComponent(encodedFilename), source.filename)
  assert.match(response.headers.get('cache-control') ?? '', /\bno-store\b/iu)
  const downloaded = Buffer.from(await response.arrayBuffer())
  assert.deepEqual(downloaded, bytes)
  assert.equal(sha256(downloaded), source.file.sha256)
}

async function verifyOriginal({ filename, bytes, text }, owner, outsider) {
  const path = await projectPath(`原稿验收 ${filename}`, owner)
  const first = await upload(path, filename, bytes, owner)
  const { source, versions: [parsed] } = first
  assert.equal(source.mode, 'import')
  assert.equal(source.text, text)
  assert.equal(source.filename, filename)
  assert.equal(source.file.size, bytes.length)
  assert.equal(source.file.sha256, sha256(bytes))
  assert.equal(typeof source.file.id, 'string')
  assert.equal(parsed.kind, 'parsed')
  assert.equal(parsed.text, text)
  assert.equal(parsed.sourceId, source.id)
  await request(`${path}/script/original`, 401)
  await request(`${path}/script/original`, 404, { session: outsider })
  await checkDownload(path, source, bytes, owner)

  await upload(path, '覆盖尝试.txt', Buffer.from('尝试替换原稿。', 'utf8'), owner, 409)
  assert.deepEqual(await json(path, 200, { session: owner }), first)
  await checkDownload(path, source, bytes, owner)

  const revisedText = `导演修订\n${text}`
  const revised = await json(`${path}/script/versions`, 201, post({ baseVersionId: parsed.id, text: revisedText }, owner))
  assert.deepEqual(revised.source, source)
  const draft = revised.versions.find(version => version.baseVersionId === parsed.id)
  assert.equal(draft.text, revisedText)
  const approved = await json(`${path}/script/approve`, 200, post({ versionId: draft.id }, owner))
  assert.equal(approved.approvedScriptId, draft.id)
  assert.deepEqual(approved.source, source)
  await checkDownload(path, approved.source, bytes, owner)
  const withMedia = await json(`${path}/media?filename=reference.png`, 201, { method: 'POST', bytes: pngBytes, session: owner })
  assert.equal(withMedia.media.length, 1)
  assert.deepEqual(withMedia.source, source)
}

const owner = await register('原稿验收甲')
const outsider = await register('原稿验收乙')
await verifyOriginal({ filename: '鞋盒里的信🪶.txt', bytes: txtBytes, text: txtText }, owner, outsider)
await verifyOriginal({ filename: '纸鹤原本📩.docx', bytes: docxBytes, text: docxText }, owner, outsider)

const invalidPath = await projectPath('空文件及格式验收', owner)
await upload(invalidPath, '空文件.txt', Buffer.alloc(0), owner, 422)
await upload(invalidPath, '空白.txt', Buffer.from(' \r\n\t ', 'utf8'), owner, 422)
await upload(invalidPath, '无效编码.txt', Buffer.from([0xc3, 0x28]), owner, 422)
await upload(invalidPath, '损坏.docx', Buffer.from('invalid ZIP', 'utf8'), owner, 422)
const oversizedDocx = await JSZip.loadAsync(docxBytes)
oversizedDocx.file('word/document.xml', '<!--' + ' '.repeat(2 * 1024 * 1024) + '-->')
const oversizedDocxBytes = await oversizedDocx.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
await upload(invalidPath, '解压超出限制.docx', oversizedDocxBytes, owner, 422)
await request(`${invalidPath}/script/import?filename=test.txt`, 415, {
  method: 'POST', bytes: txtBytes, session: owner, encoding: 'gzip',
})
await upload(invalidPath, '不支持.pdf', Buffer.from('unsupported fixture', 'utf8'), owner, 415)
const unchanged = await json(invalidPath, 200, { session: owner })
assert.equal(unchanged.source, null)
assert.deepEqual(unchanged.versions, [])
await request(`${invalidPath}/script/original`, 404, { session: owner })

const pastedPath = await projectPath('粘贴原稿验收', outsider)
const pasted = await json(`${pastedPath}/script`, 201, post({ mode: 'import', localOnly: true, text: txtText }, outsider))
assert.equal(pasted.source.text, txtText)
assert.equal(pasted.source.file, undefined)
await request(`${pastedPath}/script/original`, 404, { session: outsider })

console.log('SCRIPT-01 PASS: exact TXT and DOCX originals, private attachment downloads, immutable imports, and invalid input handling.')
