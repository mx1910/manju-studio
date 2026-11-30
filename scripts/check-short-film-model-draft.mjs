import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import pg from 'pg'

const origin = URL.parse(process.argv[2] ?? '')
const modelUrl = URL.parse(process.env.MANJU_TEXT_BASE_URL ?? '')
const database = URL.parse(process.env.MANJU_DATABASE_URL ?? '')
assert(origin?.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port && origin.pathname === '/')
assert(modelUrl?.protocol === 'http:' && modelUrl.hostname === '127.0.0.1' && modelUrl.port && modelUrl.pathname === '/v1')
assert(database?.hostname === '127.0.0.1' && database.port && /^\/manju_acceptance_[a-f0-9]{32}$/u.test(database.pathname),
  'Run against a disposable database with check:acceptance -- short-film-model-draft.')
const fixtureModel = 'gpt-5-fixture'
assert.equal(process.env.MANJU_TEXT_MODEL, fixtureModel)
const cameraLines = [
  '镜头1（5秒）：特写，空信封卡在站牌缝里。',
  '镜头2（6秒）：近景，她顺着邮戳的方向翻过站牌。',
  '镜头3（7秒）：中景，她取回遗落的信纸，跑向站口。',
  '镜头1（6秒）：全景，末班邮车停在邮局门口。',
  '镜头2（6秒）：特写，她把信纸装入信封，贴好邮票。',
  '镜头3（6秒）：近景，车门关闭前她把信送进邮袋。',
]
const sceneOne = ['第1场：旧车站', '时间：预计 18 秒', ...cameraLines.slice(0, 3), ''].join('\n')
const sceneTwo = ['第2场：邮局', '时间：预计 18 秒', ...cameraLines.slice(3)].join('\n')
const completeText = sceneOne + sceneTwo
const observed = []
const receivedResume = Promise.withResolvers()
const releaseResume = Promise.withResolvers()
const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions'
    || req.headers.authorization !== 'Bearer film-regression-fixture') {
    res.writeHead(404).end()
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  observed.push(body)
  let choices
  switch (observed.length) {
    case 1:
      choices = [{ finish_reason: 'length', message: { content: '', reasoning_content: 'private fixture thought' } }]
      break
    case 2:
      receivedResume.resolve()
      await releaseResume.promise
      choices = [{ finish_reason: 'stop', message: { content: [
        { type: 'text', text: sceneOne }, { type: 'text', text: sceneTwo },
      ] } }, { finish_reason: 'length', message: null }]
      break
    case 3:
      choices = [{ finish_reason: 'content_filter', message: { content: completeText } }]
      break
    default:
      res.writeHead(500).end()
      return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ choices, usage: { total_tokens: 164 } }))
})

let session
async function api(path, method, body, status) {
  const response = await fetch(new URL('/api' + path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { Origin: origin.origin, ...(session ? { Cookie: session } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json()
  assert.equal(response.status, status, `${method} ${path}: ${data.error ?? ''}`)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  if (cookie) session = cookie.split(';', 1)[0]
  return data
}

const client = new pg.Client({ connectionString: database.href })
provider.listen(Number(modelUrl.port), modelUrl.hostname)
await once(provider, 'listening')
try {
  await client.connect()
  await api('/auth/register', 'POST', {
    email: `film-model-${randomUUID()}@example.com`, password: randomUUID(), displayName: '短片编剧验收',
  }, 201)
  assert.equal((await api('/config', 'GET', undefined, 200)).textModel, fixtureModel)
  const sourceText = '邮车开走前，一位邮差找回遗失的信。'
  const created = await api('/projects', 'POST', {
    title: '最后一封信', shortFilm: { sourceMode: 'idea', sourceText },
  }, 201)
  const path = `/projects/${created.id}`
  const confirmed = await api(path + '/short-film', 'PATCH', {
    revision: created.revision, title: created.title, synopsis: sourceText,
    durationSeconds: 36, aspect: '16:9', visualStyle: '水彩', shotMode: 'auto', confirm: true,
  }, 200)
  const failure = await api(path + '/script', 'POST', { mode: 'outline', text: sourceText, durationSeconds: 36 }, 502)
  assert.match(failure.error, /输出上限/u)
  assert(!failure.error.includes('private fixture thought'))
  const reopened = await api(path, 'GET', undefined, 200)
  assert.deepEqual(reopened.shortFilm, confirmed.shortFilm)
  assert.equal(reopened.source.text, sourceText)
  assert.deepEqual(reopened.versions, [])
  assert.equal(observed.length, 1)

  const resumePath = path + '/script/outline/resume'
  const resumed = api(resumePath, 'POST', {}, 200)
  try {
    // If the writer returns early, surface its actual result instead of waiting for a missing model request.
    await Promise.race([receivedResume.promise, resumed.then(() => assert.fail('Expected a model call during resume.'))])
    const { rows: [writer] } = await client.query(`
      SELECT attempt.lease_expires_at > clock_timestamp() + interval '90 seconds' AS covers_request
      FROM manju_domain.agent_attempts attempt JOIN manju_domain.agent_tasks task
        ON (task.project_id, task.run_id, task.id) = (attempt.project_id, attempt.run_id, attempt.task_id)
      WHERE task.project_id = $1 AND task.role = 'writer' AND attempt.state = 'running'`, [created.id])
    assert.equal(writer?.covers_request, true, 'The writer lease must outlive its model timeout.')
    await api(resumePath, 'POST', {}, 409)
  } finally {
    releaseResume.resolve()
    await resumed
  }
  const drafted = await resumed
  assert.deepEqual(drafted.source, reopened.source)
  assert.equal(drafted.versions.length, 1)
  const [version] = drafted.versions
  assert.equal(version.text, completeText)
  assert.deepEqual(version.generation, { source: 'provider', model: fixtureModel, totalTokens: 164 })
  assert.deepEqual((await api(resumePath, 'POST', {}, 200)).versions, drafted.versions)
  assert.equal(observed.length, 2, 'Reopening or replaying the saved draft must not submit another model call.')

  const filtered = await api(path + '/short-film/script-suggestion', 'POST', {
    baseVersionId: version.id, revision: drafted.revision, instruction: '给信封加一个邮戳。',
  }, 502)
  assert.match(filtered.error, /过滤/u)
  assert.deepEqual((await api(path, 'GET', undefined, 200)).versions, drafted.versions)
  const analyzed = await api(`${path}/script/versions/${version.id}/analysis`, 'POST', {}, 200)
  const scenes = analyzed.versions[0].scenes
  assert.deepEqual(scenes.map(scene => scene.location), ['旧车站', '邮局'])
  for (const [index, scene] of scenes.entries()) {
    assert.deepEqual(scene.characters, [], 'A camera label must not create a character.')
    assert(scene.segments.every(segment => segment.kind === 'action' && !segment.speaker))
    assert.deepEqual(scene.segments.flatMap(segment => segment.text.split('\n')), cameraLines.slice(index * 3, index * 3 + 3))
  }
  await api(path + '/script/approve', 'POST', { versionId: version.id }, 200)
  const board = await api(path + '/shots/from-script', 'POST', { versionId: version.id }, 200)
  assert.deepEqual(board.shots.map(shot => shot.seconds), [5, 6, 7, 6, 6, 6])
  for (const [index, shot] of board.shots.entries()) {
    const rangeText = completeText.slice(shot.sourceRange.start, shot.sourceRange.end)
    assert.equal(shot.scriptVersionId, version.id)
    assert.equal(shot.sceneId, scenes[Math.floor(index / 3)].id)
    assert.deepEqual(rangeText.split('\n').filter(line => line.startsWith('镜头')), [cameraLines[index]])
    assert(shot.description.includes(cameraLines[index].split('：')[1]))
  }
  assert.deepEqual((await api(path, 'GET', undefined, 200)).shots, board.shots)
  assert.deepEqual(observed.map(body => [body.model, body.max_completion_tokens, body.max_tokens]), [
    [fixtureModel, 8192, undefined], [fixtureModel, 8192, undefined], [fixtureModel, 8192, undefined],
  ])
  console.log('Short-film model draft PASS: truncated result, retained brief, exclusive resume, segmented draft and filtered revision. Six timed action shots preserved their source and exact durations (36s).')
} finally {
  releaseResume.resolve()
  await client.end()
  await new Promise(resolve => provider.close(resolve))
}
