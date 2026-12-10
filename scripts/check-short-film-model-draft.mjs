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
const interpretations = []
const correctionRequest = '只改信封颜色，改为蓝色。'
const ambiguousRequest = '把那一处转给另一个人。'
const unresolvedRequest = '只改第二场信封的归属。'
const roomLight = '阿禾离开值班室，给下一班的人留灯。'
const handedLight = '阿禾把桌上的灯递给换班同事，同事提着灯走进雾里。'
const newScene = '第1场：邮局\n阿禾递给小薇一枚铜牌。小薇接住铜牌。'
const supersededScene = newScene + '\n邮局安静下来。'
const shotQuote = '先定住信封右下角卷起的纸边。'
const shotStates = { openingState: '信封卡在站牌缝里，纸角卷起。', intendedAction: '风把纸角压平。', closingState: '信封仍卡在原处，纸角已平。' }
const repairIssue = '固定墙面误列为独立道具。' + '请对照证据和场景说明，改正分类并准确记录人物的操作。'.repeat(12)
function interpret(input) {
  if (input.context?.shot) {
    if (input.candidate) return { verdict: 'accept' }
    const composition = input.context.shot.composition
    return { decision: 'ready', intent: {
      goal: '看清纸角在风中的变化', situation: '站台空镜', ...shotStates,
      ...(composition === '缺起点' ? { openingState: '' } : {}),
      ...(composition === '缺结尾' ? { closingState: '' } : {}),
      characters: [], sceneFixtures: [], props: [], preserve: [], allowedChanges: [],
      evidence: [composition],
    } }
  }
  if (input.instruction === ambiguousRequest) return { decision: 'clarify', question: '您指的是哪一场、哪位收件人？' }
  const needsRepair = input.instruction === unresolvedRequest || (input.instruction === correctionRequest && !input.correction)
  const lightStory = input.source === roomLight || input.source === handedLight
  if (input.source === newScene) {
    if (input.candidate) return {
      verdict: 'accept', supportedProps: [{ name: '铜牌', use: 'transferred', quote: '阿禾递给小薇一枚铜牌', cue: '递给', reason: '持有人从阿禾变为小薇。' }],
    }
    return { decision: 'ready', intent: {
      goal: '交接铜牌', situation: '两人站在邮局', intendedAction: '阿禾递出铜牌，小薇接住。', openingState: '阿禾持有铜牌', closingState: '小薇持有铜牌',
      characters: ['阿禾', '小薇'], sceneFixtures: [], props: ['铜牌'], preserve: [], allowedChanges: [], evidence: ['S2'],
    } }
  }
  if (lightStory && input.candidate) return {
    verdict: 'accept', issues: [], supportedProps: [
      { name: '灯', use: 'transferred', quote: '阿禾把桌上的灯递给换班同事', cue: '递给', reason: '阿禾交给同事，持有人变化。' },
      { name: '灯', use: 'carried', quote: input.source, cue: '灯', reason: '只重复了名词，实际使用没有证据。' },
    ],
  }
  if (input.candidate) return input.candidate.props.includes('固定墙面')
    ? { verdict: 'repair', issues: [repairIssue] } : { verdict: 'accept' }
  return { decision: 'ready', intent: {
    goal: input.instruction || '忠实呈现原作', situation: '', intendedAction: '依照原稿的动作与顺序',
    openingState: '', closingState: '', characters: [], sceneFixtures: [], props: lightStory ? ['灯'] : needsRepair ? ['固定墙面'] : [],
    preserve: [], allowedChanges: [], evidence: [(input.instruction || input.source.trim()).slice(0, 20)],
  } }
}
const receivedResume = Promise.withResolvers()
const releaseResume = Promise.withResolvers()
const receivedReview = Promise.withResolvers()
const releaseReview = Promise.withResolvers()
const receivedAssetIntent = Promise.withResolvers()
const releaseAssetIntent = Promise.withResolvers()
const receivedSuperseded = Promise.withResolvers()
const releaseSuperseded = Promise.withResolvers()
const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions'
    || req.headers.authorization !== 'Bearer film-regression-fixture') {
    res.writeHead(404).end()
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  const input = JSON.parse(body.messages[1].content)
  if (input.operation) {
    interpretations.push(input)
    if (input.source === newScene && !input.candidate) {
      receivedAssetIntent.resolve()
      await releaseAssetIntent.promise
    }
    if (input.source === supersededScene && !input.candidate) {
      receivedSuperseded.resolve()
      await releaseSuperseded.promise
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(interpret(input)) } }],
      usage: { total_tokens: 164 } }))
    return
  }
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
      let content
      if (input.scriptLines) {
        const target = input.scriptLines.find(row => row.text.includes('空信封'))
        content = JSON.stringify(input.edits
          ? { approved: input.instruction === '只改信封颜色，改为蓝色。' }
          : { edits: [{ line: target.line, before: '空信封', after: '蓝色空信封' }] })
      } else if (typeof input.section === 'string') {
        content = input.section.includes(middleClue) ? middleClue : '邮车穿过小镇。'
      } else if ([roomLight, handedLight].includes(input.input)) {
        content = JSON.stringify({ title: '交班', synopsis: input.input, durationSeconds: 16, aspect: '16:9', visualStyle: '实景' })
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
  assert.deepEqual(version.generation, { source: 'provider', model: fixtureModel, totalTokens: 656 })
  assert.equal(interpretations.length, 2, 'Resuming writing must reuse the verified plan.')
  assert.deepEqual((await api(resumePath, 'POST', {}, 200)).versions, drafted.versions)
  assert.equal(observed.length, 3, 'Reopening or replaying the saved draft must not submit another model call.')

  const writerInput = JSON.parse(observed[1].messages[1].content)
  assert.equal(writerInput.source, sourceText)
  assert.deepEqual(writerInput.creativeIntent, drafted.shortFilm.creativeIntent)
  assert.equal(writerInput.creativeIntent.goal, '忠实呈现原作')
  assert(writerInput.storyPlan, 'The writer must receive the planner handoff, not only the original premise.')
  assert.match(observed[1].messages[0].content, /潜台词/u)
  assert.match(observed[1].messages[0].content, /原创/u)
  const reviewInput = JSON.parse(observed[2].messages[1].content)
  assert.equal(reviewInput.draft, originalSceneOne + sceneTwo)
  assert.deepEqual(reviewInput.creativeIntent, writerInput.creativeIntent)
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
  const originalShot = board.shots[0]
  const shotSuggestion = await api(`${path}/shots/${originalShot.id}/suggestion`, 'POST', {
    revision: board.revision, instruction: '只把“特写”改成“中景”',
  }, 200)
  assert.deepEqual(shotSuggestion, {
    description: originalShot.description.replace('特写', '中景'), composition: originalShot.composition,
    dialogue: [], generation: { source: 'provider', model: fixtureModel, totalTokens: 328 },
  })
  const withAsset = await api(path + '/assets', 'POST', {
    type: 'location', name: '旧邮局', description: '室内吊灯持续亮着。\r\n门左侧有开关。',
  }, 201)
  const asset = withAsset.assets.find(item => item.name === '旧邮局')
  const assetSuggestion = await api(`${path}/assets/${asset.id}/revision-suggestion`, 'POST', {
    versionId: asset.versions[0].id, instruction: '只把“门左侧”改成“门右侧”',
  }, 200)
  assert.deepEqual(assetSuggestion, { versionId: asset.versions[0].id, description: asset.versions[0].description.replace('门左侧', '门右侧') })
  assert.deepEqual((await api(path, 'GET', undefined, 200)).assets, withAsset.assets)
  assert.deepEqual((await api(path, 'GET', undefined, 200)).shots, board.shots)
  assert.deepEqual(observed.map(body => [body.model, body.max_completion_tokens, body.max_tokens]), [
    [fixtureModel, 8192, undefined], [fixtureModel, 8192, undefined],
    [fixtureModel, 8192, undefined], [fixtureModel, 8192, undefined],
  ])
  const shotPath = `${path}/shots/${originalShot.id}`
  const updateComposition = composition => api(shotPath, 'PATCH', {
    title: originalShot.title, description: originalShot.description, seconds: originalShot.seconds,
    aspect: originalShot.aspect, bindings: originalShot.bindings, composition,
  }, 200)
  const compile = (kind, status) => api(shotPath + '/manifests', 'POST', { kind }, status)
  await updateComposition(shotQuote)
  const shotCalls = interpretations.length
  const imageDirection = (await compile('image', 200)).manifests.at(-1).shotDirection
  const { sourceHash, ...frames } = imageDirection
  assert.match(sourceHash, /^[0-9a-f]{64}$/u)
  assert.deepEqual(frames, { openingFrame: shotStates.openingState, action: shotStates.intendedAction, closingFrame: shotStates.closingState })
  const review = interpretations.at(-1)
  assert.deepEqual(review.candidate.evidence, [shotQuote])
  assert(review.instruction.includes(shotQuote) && !review.source.includes(shotQuote), 'The latest composition alone supports this evidence.')
  const videoProject = await compile('video', 200)
  const videoManifest = videoProject.manifests.at(-1)
  assert.equal(videoManifest.generation.kind, 'video')
  assert.deepEqual(videoManifest.shotDirection, imageDirection)
  assert.equal(interpretations.length - shotCalls, 2, 'Image and video share one verified interpretation.')
  for (const [kind, composition] of [['image', '缺起点'], ['video', '缺结尾']]) {
    await updateComposition(composition)
    const stop = await compile(kind, 422)
    assert.match(stop.error, /起始画面或结束状态/u)
    assert.deepEqual((await api(path, 'GET', undefined, 200)).manifests, videoProject.manifests,
      'Production cannot save a manifest based on an incomplete first or last frame.')
  }
  const importText = '\r\n第1场：邮局\r\n她拿起桌上的空信封。\r\n\r\n第2场：台阶\n她停下。  '
  const importedRevision = await api('/projects', 'POST', {
    title: '信封', shortFilm: { sourceMode: 'import', sourceText: importText },
  }, 201)
  const importPath = '/projects/' + importedRevision.id
  await api(importPath + '/short-film', 'PATCH', {
    revision: importedRevision.revision, title: '信封', synopsis: '她拿起空信封，在台阶上停下。',
    durationSeconds: 16, aspect: '16:9', visualStyle: '纪实', shotMode: 'auto', confirm: true,
  }, 200)
  const editBase = await api(importPath + '/script', 'POST', { mode: 'import', text: importText }, 201)
  const suggestion = (instruction, status) => api(importPath + '/short-film/script-suggestion', 'POST', {
    baseVersionId: editBase.versions[0].id, revision: editBase.revision, instruction,
  }, status)
  const exact = await suggestion('只把“空信封”改成“蓝色空信封”。', 200)
  assert.equal(exact.text, importText.replace('空信封', '蓝色空信封'))
  assert.equal(exact.generation.totalTokens, 492)
  const start = interpretations.length
  const verified = await suggestion(correctionRequest, 200)
  assert.equal(verified.text, exact.text)
  assert.equal(verified.generation.totalTokens, 984)
  assert.equal(interpretations.length - start, 4)
  assert.deepEqual(interpretations[start + 2].correction.issues, [repairIssue])
  const actionCount = observed.length
  assert.match((await suggestion(ambiguousRequest, 422)).error, /哪一场/u)
  assert.match((await suggestion(unresolvedRequest, 502)).error, /两次解释/u)
  assert.equal(observed.length, actionCount, 'Ambiguity or repeated misinterpretation cannot reach a writer.')
  const rejectedScope = await suggestion('只把第二场的动作改为坐下。', 422)
  assert.match(rejectedScope.error, /修改范围/u)
  assert.deepEqual((await api(importPath, 'GET', undefined, 200)).versions, editBase.versions)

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
  assert.equal(proposed.shortFilm.proposal.totalTokens, (proposalCalls.length + 2) * 164)
  assert.deepEqual(proposed.shortFilm.creativeIntent, proposalCalls.at(-1).creativeIntent)
  await api(proposalPath, 'POST', proposalInput, 200)
  assert.equal(observed.length, proposalStart + proposalCalls.length)
  for (const [source, props] of [[roomLight, []], [handedLight, ['灯']]]) {
    const project = await api('/projects', 'POST', { title: '交班', shortFilm: { sourceMode: 'idea', sourceText: source } }, 201)
    const updated = await api('/projects/' + project.id + '/short-film/proposal', 'POST', { revision: project.revision, requestId: randomUUID() }, 200)
    assert.deepEqual(updated.shortFilm.creativeIntent.props, props)
    assert.deepEqual(JSON.parse(observed.at(-1).messages[1].content).creativeIntent.props, props,
      'The proposal receives only props supported by literal evidence of their independent use.')
  }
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
  const originalIntent = drafted.shortFilm.creativeIntent
  const design = versionId => api(path + '/short-film/assets', 'POST', { versionId }, 200)
  const designStart = interpretations.length
  const firstDesign = await design(version.id)
  assert.equal(firstDesign.shortFilm.assetIntent.scriptVersionId, version.id)
  assert.deepEqual(firstDesign.shortFilm.creativeIntent, originalIntent)
  await design(version.id)
  assert.equal(interpretations.length - designStart, 2, 'Repeat design must reuse the approved version’s interpretation.')

  const revised = await api(path + '/script/versions', 'POST', { baseVersionId: version.id, text: newScene }, 201)
  const revisedId = revised.versions.find(item => item.text === newScene).id
  const approved = await api(path + '/script/approve', 'POST', { versionId: revisedId }, 200)
  assert.equal(approved.shortFilm.assetIntent, undefined, 'A newly approved script has its own asset interpretation.')
  const working = design(revisedId)
  try {
    await Promise.race([receivedAssetIntent.promise, working.then(() => assert.fail('Expected asset interpretation.'))])
    await api(path + '/short-film/assets', 'POST', { versionId: revisedId }, 409)
  } finally {
    releaseAssetIntent.resolve()
    await working
  }
  const secondDesign = await working
  assert.deepEqual(secondDesign.shortFilm.creativeIntent, originalIntent)
  assert.deepEqual(interpretations.at(-1).context.authorIntent, originalIntent)
  assert.equal(secondDesign.shortFilm.assetIntent.scriptVersionId, revisedId)
  assert.deepEqual(secondDesign.shortFilm.assetIntent.intent.evidence, ['阿禾递给小薇一枚铜牌。'])
  for (const [type, name] of [['character', '阿禾'], ['character', '小薇'], ['prop', '铜牌']]) {
    assert(secondDesign.assetRequirements.items.some(item => item.type === type && item.name === name))
  }
  await api(path + '/script/approve', 'POST', { versionId: version.id }, 200)
  const restored = await design(version.id)
  assert.deepEqual(restored.shortFilm.assetIntent, firstDesign.shortFilm.assetIntent)
  assert(!restored.assetRequirements.items.some(item => item.name === '小薇' || item.name === '铜牌'))
  assert.equal(interpretations.length - designStart, 4, 'Concurrent creation or reapproval cannot resubmit a version.')
  const superseded = await api(path + '/script/versions', 'POST', { baseVersionId: revisedId, text: supersededScene }, 201)
  const supersededId = superseded.versions.find(item => item.text === supersededScene).id
  await api(path + '/script/approve', 'POST', { versionId: supersededId }, 200)
  const abandoned = api(path + '/short-film/assets', 'POST', { versionId: supersededId }, 409)
  try {
    await Promise.race([receivedSuperseded.promise, abandoned.then(() => assert.fail('Expected in-flight analysis.'))])
    await api(path + '/script/approve', 'POST', { versionId: version.id }, 200)
  } finally {
    releaseSuperseded.resolve()
    await abandoned
  }
  assert.deepEqual((await api(path, 'GET', undefined, 200)).shortFilm.assetIntent, firstDesign.shortFilm.assetIntent)
  const staleRows = await client.query('SELECT 1 FROM manju_domain.short_film_asset_intents WHERE script_version_id = $1', [supersededId])
  assert.equal(staleRows.rowCount, 0, 'A superseded request must release its claim and cannot publish a stale interpretation.')
  console.log('Short-film model draft PASS: verified intent, revision scope, grounded assets by version, silent characters, image/video direction reuse, rejection of missing frame states, leases, token accounting and six timed shots (36s).')
} finally {
  releaseResume.resolve()
  releaseReview.resolve()
  releaseAssetIntent.resolve()
  releaseSuperseded.resolve()
  await client.end()
  await new Promise(resolve => provider.close(resolve))
}
