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
const originalSceneOne = sceneOne.replace('空信封卡在站牌缝里。', '一封信落在地上。')
const middleClue = '中段揭晓：蓝色印章属于邮差的母亲。'
const unmannedIdea = '无人飞船在火星展开太阳帆，全片不得有人物或对白。'
const placeholderDrafts = new Map([
  ['值班员巡查展厅。', '第1场：展厅\n时间：预计 16 秒\n（待补镜头内容）'],
  ['值班员等待开灯。', '第1场：地点待定\n时间：预计 16 秒\n红灯亮起。'],
])
const observed = []
const receivedResume = Promise.withResolvers()
const releaseResume = Promise.withResolvers()
const receivedReview = Promise.withResolvers()
const releaseReview = Promise.withResolvers()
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
        { type: 'text', text: originalSceneOne }, { type: 'text', text: sceneTwo },
      ] } }, { finish_reason: 'length', message: null }]
      break
    case 3:
      receivedReview.resolve()
      await releaseReview.promise
      choices = [{ finish_reason: 'stop', message: { content: completeText } }]
      break
    case 4:
      choices = [{ finish_reason: 'content_filter', message: { content: completeText } }]
      break
    default: {
      const input = JSON.parse(body.messages[1].content)
      let content
      if (typeof input.section === 'string') {
        content = input.section.includes(middleClue) ? middleClue : '邮车穿过小镇。'
      } else if (input.orderedScriptNotes) {
        content = JSON.stringify({
          title: '长稿需求卡', synopsis: input.orderedScriptNotes.join('\n'),
          durationSeconds: 36, aspect: '16:9', visualStyle: '水彩',
        })
      } else if (input.source === unmannedIdea) {
        content = '第1场：火星上空\n时间：预计 30 秒\n无人飞船面向火星。银色太阳帆缓慢展开。'
      } else if (placeholderDrafts.has(input.source)) {
        content = placeholderDrafts.get(input.source)
      } else {
        res.writeHead(500).end()
        return
      }
      choices = [{ finish_reason: 'stop', message: { content } }]
    }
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
    releaseResume.resolve()
    await Promise.race([receivedReview.promise, resumed.then(() => assert.fail('Expected a model call during review.'))])
    const { rows: [reviewer] } = await client.query(`
      SELECT attempt.lease_expires_at > clock_timestamp() + interval '90 seconds' AS covers_request
      FROM manju_domain.agent_attempts attempt JOIN manju_domain.agent_tasks task
        ON (task.project_id, task.run_id, task.id) = (attempt.project_id, attempt.run_id, attempt.task_id)
      WHERE task.project_id = $1 AND task.role = 'reviewer' AND attempt.state = 'running'`, [created.id])
    assert.equal(reviewer?.covers_request, true, 'The reviewer lease must outlive its model timeout.')
    await api(resumePath, 'POST', {}, 409)
  } finally {
    releaseResume.resolve()
    releaseReview.resolve()
    await resumed
  }
  const drafted = await resumed
  assert.deepEqual(drafted.source, reopened.source)
  assert.equal(drafted.versions.length, 1)
  const [version] = drafted.versions
  assert.equal(version.text, completeText)
  assert.deepEqual(version.generation, { source: 'provider', model: fixtureModel, totalTokens: 328 })
  assert.deepEqual((await api(resumePath, 'POST', {}, 200)).versions, drafted.versions)
  assert.equal(observed.length, 3, 'Reopening or replaying the saved draft must not submit another model call.')

  const writerInput = JSON.parse(observed[1].messages[1].content)
  assert.equal(writerInput.source, sourceText)
  assert(writerInput.storyPlan, 'The writer must receive the planner handoff, not only the original premise.')
  assert.match(observed[1].messages[0].content, /潜台词/u)
  assert.match(observed[1].messages[0].content, /原创/u)
  const reviewInput = JSON.parse(observed[2].messages[1].content)
  assert.equal(reviewInput.draft, originalSceneOne + sceneTwo)
  assert.notEqual(version.text, reviewInput.draft)
  assert(reviewInput.storyPlan, 'The reviewer must receive the structured planner handoff.')
  assert.match(observed[2].messages[0].content, /独立的资深中文剧本审稿人/u)
  assert.match(observed[2].messages[0].content, /实质性修订/u)
  assert.match(observed[2].messages[0].content, /人物弧线/u)
  assert.match(observed[2].messages[0].content, /空间连续性/u)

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
    [fixtureModel, 8192, undefined], [fixtureModel, 8192, undefined],
    [fixtureModel, 8192, undefined], [fixtureModel, 8192, undefined],
  ])
  const ideaProject = await api('/projects', 'POST', { title: '火星' }, 201)
  const ideaStart = observed.length
  await api('/projects/' + ideaProject.id + '/script', 'POST', { mode: 'idea', text: unmannedIdea }, 201)
  const ideaCalls = observed.slice(ideaStart).map(call => JSON.parse(call.messages[1].content))
  assert.equal(ideaCalls.length, 2)
  for (const input of ideaCalls) {
    assert.equal(input.source, unmannedIdea)
    assert.equal(input.storyPlan, undefined, 'Local fallback characters and beats must stay out of model-written ideas.')
  }

  // Force a supplementary character across the first section boundary, plus a clue far from both ends.
  const longSource = ('夜'.repeat(7999) + '🌙' + '路'.repeat(30_000) + middleClue).padEnd(80_000, '灯')
  const imported = await api('/projects', 'POST', { title: '邮差', shortFilm: { sourceMode: 'import', sourceText: longSource } }, 201)
  const proposalPath = '/projects/' + imported.id + '/short-film/proposal'
  const proposalInput = { revision: imported.revision, requestId: randomUUID(), instruction: '保留印章的归属。' }
  const proposalStart = observed.length
  const proposed = await api(proposalPath, 'POST', proposalInput, 200)
  const proposalCalls = observed.slice(proposalStart).map(call => JSON.parse(call.messages[1].content))
  const fragments = proposalCalls.slice(0, -1)
  assert(fragments.length > 1)
  assert(fragments.every((part, i) => part.part === i + 1 && part.parts === fragments.length
    && part.section.length <= 8000 && part.section.isWellFormed() && part.instruction === proposalInput.instruction))
  assert.equal(fragments.map(part => part.section).join(''), longSource)
  assert(proposalCalls.at(-1).orderedScriptNotes.includes(middleClue))
  assert.equal(proposed.shortFilm.sourceText, longSource)
  assert(proposed.shortFilm.synopsis.includes(middleClue))
  assert.equal(proposed.shortFilm.proposal.totalTokens, proposalCalls.length * 164)
  await api(proposalPath, 'POST', proposalInput, 200)
  assert.equal(observed.length, proposalStart + proposalCalls.length)
  for (const premise of placeholderDrafts.keys()) {
    const project = await api('/projects', 'POST', {
      title: '占位校验', shortFilm: { sourceMode: 'idea', sourceText: premise },
    }, 201)
    const projectPath = '/projects/' + project.id
    await api(projectPath + '/short-film', 'PATCH', {
      revision: project.revision, title: project.title, synopsis: premise,
      durationSeconds: 16, aspect: '16:9', visualStyle: '写实', shotMode: 'auto', confirm: true,
    }, 200)
    const rejected = await api(projectPath + '/script', 'POST', { mode: 'outline', text: premise, durationSeconds: 16 }, 502)
    assert.match(rejected.error, /地点|动作/u)
    assert.deepEqual((await api(projectPath, 'GET', undefined, 200)).versions, [])
  }
  console.log('Short-film model draft PASS: planner handoff, detailed writer prompt, independent quality-review call, timed exclusive leases, combined token accounting, truncated writer response recovery, and filtered revision. Six action shots preserved their source and exact durations (36s).')
} finally {
  releaseResume.resolve()
  releaseReview.resolve()
  await client.end()
  await new Promise(resolve => provider.close(resolve))
}
