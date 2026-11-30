import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const origin = URL.parse(process.argv[2] ?? '')
assert(origin?.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port && origin.pathname === '/'
  && !origin.username && !origin.password && !origin.search && !origin.hash,
'Provide a disposable validation app as http://127.0.0.1:PORT.')

async function request(path, status, { session, body, method = body ? 'POST' : 'GET', timeout = 15_000 } = {}) {
  const response = await fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body ? { Origin: origin.origin, 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  })
  if (response.ok && response.headers.get('content-type')?.startsWith('video/mp4')) {
    assert.equal(response.status, status, `${method} ${path}`)
    return { response, data: Buffer.from(await response.arrayBuffer()) }
  }
  const data = await response.json()
  assert.equal(response.status, status, `${method} ${path} ${JSON.stringify(data.error ?? '')}`)
  return { response, data }
}

async function register(displayName) {
  const { response } = await request('/auth/register', 201, { body: {
    email: `film-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  } })
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie)
  return cookie.split(';', 1)[0]
}

const owner = await register('短片制作验收甲')
const outsider = await register('短片制作验收乙')
const get = async (path, status = 200, session = owner) => (await request(path, status, { session })).data
const post = async (path, body, status = 200) => (await request(path, status, { session: owner, body })).data
const save = async (id, body, status = 200, session = owner) =>
  (await request(`/projects/${id}/short-film`, status, { session, body, method: 'PATCH' })).data

const sourceText = '车站的纸鸟将一张善意纸条送给赶末班车的旅客。做成36秒横屏短片。风格：复古水彩'
const { id, revision, shortFilm, ...created } = await post('/projects', {
  title: '纸鸟来信', shortFilm: { sourceMode: 'idea', sourceText },
}, 201)
assert.equal(created.mode, 'short-film')
assert.equal(created.source, null)
assert.equal(shortFilm.sourceText, sourceText)
assert.equal(shortFilm.durationSeconds, 36)
assert.equal(shortFilm.aspect, '16:9')
assert.equal(shortFilm.visualStyle, '复古水彩')
assert.equal(shortFilm.confirmedAt, undefined)

const projectPath = `/projects/${id}`
assert.equal((await get('/projects')).find(project => project.id === id)?.mode, 'short-film')
await get(projectPath, 404, outsider)
await post(`${projectPath}/script`, { mode: 'outline', text: sourceText, durationSeconds: 36, localOnly: true }, 409)
const briefInput = {
  revision, title: '末班路上', synopsis: '一只纸鸟给疲惫的乘客送来一张善意纸条。',
  durationSeconds: 36, aspect: '16:9', visualStyle: '复古水彩', confirm: true,
}
await save(id, briefInput, 404, outsider)
const confirmed = await save(id, briefInput)
assert.equal(confirmed.revision, revision + 1)
assert.equal(confirmed.title, briefInput.title)
assert(confirmed.shortFilm.confirmedAt)
assert.deepEqual((await get(projectPath)).shortFilm, confirmed.shortFilm)
assert.equal((await save(id, briefInput)).revision, confirmed.revision, 'A replay of the confirmed brief is idempotent.')
await save(id, { ...briefInput, title: '过期内容' }, 409)

const drafted = await post(`${projectPath}/script`, {
  mode: 'outline', text: briefInput.synopsis, durationSeconds: briefInput.durationSeconds, localOnly: true,
}, 201)
assert.equal(drafted.source.text, briefInput.synopsis)
assert.equal(drafted.versions.length, 1)
await post(`${projectPath}/script/approve`, { versionId: drafted.versions[0].id })
const storyboard = await post(`${projectPath}/shots/from-script`, { versionId: drafted.versions[0].id })
assert(storyboard.shots.length > 0)
assert(storyboard.shots.every(shot => shot.aspect === briefInput.aspect && shot.composition.includes(briefInput.visualStyle)))
assert(storyboard.shots.every(shot => shot.seconds >= 4 && shot.seconds <= 12))
assert.equal(storyboard.shots.reduce((total, shot) => total + shot.seconds, 0), briefInput.durationSeconds)

const deliveryPath = `${projectPath}/final-video`
const beforeDelivery = await get(deliveryPath)
assert(beforeDelivery.blockingMessage)
await post(deliveryPath, { planHash: beforeDelivery.hash }, 409)

const firstShotPath = `${projectPath}/shots/${storyboard.shots[0].id}`
const firstManifest = (await post(`${firstShotPath}/manifests`, { kind: 'video' })).manifests.at(-1)
const localModel = (await get(`${firstShotPath}/video-plan?manifestId=${firstManifest.id}`)).models
  .find(model => model.providerId === 'local' && model.modelId === 'video-placeholder')

if (localModel) {
  for (const [index, shot] of storyboard.shots.entries()) {
    const shotPath = `${projectPath}/shots/${shot.id}`
    const manifest = index === 0 ? firstManifest : (await post(`${shotPath}/manifests`, { kind: 'video' })).manifests.at(-1)
    const queued = await post(`${shotPath}/video-plan/confirm`, {
      manifestId: manifest.id, manifestHash: manifest.hash, providerId: localModel.providerId,
      modelId: localModel.modelId, expectedUnits: 0, requestId: randomUUID(),
    })
    const deadline = Date.now() + 45_000
    let job = queued
    while ((job.state === 'queued' || job.state === 'running') && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250))
      job = await get(`${projectPath}/generation/jobs/${job.id}`)
    }
    assert.equal(job.state, 'succeeded', `Local video for shot ${index + 1}`)
    assert.equal(job.actualUnits, 0)
    assert.equal(job.videoResult.localPlaceholder, true)
    const { candidates } = await get(`${shotPath}/candidates?kind=video`)
    const candidate = candidates.find(entry => entry.jobId === job.id)
    assert(candidate)
    await post(`${shotPath}/candidates/${candidate.id}/select`, {
      requestId: randomUUID(), expectedSelectionId: null, action: 'approve',
    })
  }

  const ready = await get(deliveryPath)
  assert.equal(ready.blockingMessage, undefined)
  assert.equal(ready.aspect, briefInput.aspect)
  assert.equal(ready.durationSeconds, briefInput.durationSeconds)
  assert(ready.shots.every(shot => shot.approved))
  assert.equal(ready.exportedAt, undefined)
  const { response, data } = await request(deliveryPath, 200, {
    session: owner, body: { planHash: ready.hash }, timeout: 90_000,
  })
  assert.match(response.headers.get('content-disposition'), /^attachment; filename=.*\.mp4"?$/u)
  assert.equal(data.toString('ascii', 4, 8), 'ftyp')
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,duration', '-of', 'json', 'pipe:0'],
  { input: data, encoding: 'utf8', timeout: 5000, windowsHide: true })
  if (probe.error?.code !== 'ENOENT') {
    assert.equal(probe.status, 0, 'Inspect the downloaded video stream.')
    const { streams: [stream] } = JSON.parse(probe.stdout)
    assert(stream.width / stream.height === 16 / 9)
    assert(Math.abs(Number(stream.duration) - briefInput.durationSeconds) < 0.1)
  }
  let delivered = await get(deliveryPath)
  const receiptDeadline = Date.now() + 2000
  while (!delivered.exportedAt && Date.now() < receiptDeadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
    delivered = await get(deliveryPath)
  }
  assert(Number.isFinite(Date.parse(delivered.exportedAt)), 'Get the persisted export receipt after download.')
  const shotIds = ready.shots.map(shot => shot.shotId)
  const reversedShotIds = shotIds.toReversed()
  const setOrder = (shotIds, previousShotIds) => request(`${projectPath}/shots/order`, 200, {
    method: 'PATCH', session: owner, body: { shotIds, previousShotIds, versionId: storyboard.approvedScriptId },
  })
  await setOrder(reversedShotIds, shotIds)
  const reordered = await get(deliveryPath)
  assert.notEqual(reordered.hash, ready.hash)
  assert.equal(reordered.exportedAt, undefined, 'A previous export cannot mark a changed plan as delivered.')
  await setOrder(shotIds, reversedShotIds)
  console.log(`Short-film export verified: ${ready.shots.length} local clips, ${ready.durationSeconds}s, ${ready.aspect}, downloadable MP4.`)
}

const beforeEdit = await get(projectPath)
const edited = await save(id, {
  ...briefInput, revision: beforeEdit.revision, visualStyle: '手绘线稿', confirm: false,
})
assert.equal(edited.shortFilm.confirmedAt, undefined)
assert.equal(edited.shortFilm.sourceText, sourceText)
assert.deepEqual(edited.shots, storyboard.shots, 'Editing the brief preserves existing shots.')
assert.equal(edited.approvedScriptId, storyboard.approvedScriptId)
assert.deepEqual((await post(`${projectPath}/shots/from-script`, { versionId: storyboard.approvedScriptId })).shots,
  storyboard.shots, 'Rebuilding after a brief edit keeps the same shot boundaries.')

const archived = await post(`${projectPath}/archive`, { archived: true })
assert.equal((await get('/projects?archived=true')).find(project => project.id === id)?.mode, 'short-film')
await save(id, { ...briefInput, revision: archived.revision }, 409)

const original = '\r\n第1场：旧车站\r\n林夏：请留下这张纸🌸。\r\n\r\n第2场：回家路上\r\n周言：她会找到纸条。\r\n  '
const imported = await post('/projects', {
  title: '试读原稿', shortFilm: { sourceMode: 'import', sourceText: original },
}, 201)
assert.equal(imported.shortFilm.sourceText, original)
const importedPath = `/projects/${imported.id}`
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2qkAAAAASUVORK5CYII=', 'base64')
const uploadReference = session => fetch(new URL(`/api${importedPath}/media?filename=reference.png&purpose=short-film-reference`, origin), {
  method: 'POST',
  headers: { Cookie: session, Origin: origin.origin, 'Content-Type': 'application/octet-stream' },
  body: png,
})
assert.equal((await uploadReference(outsider)).status, 404)
const upload = await uploadReference(owner)
assert.equal(upload.status, 201)
const referenced = await upload.json()
const referenceId = referenced.shortFilm.referenceMediaId
assert.equal(referenced.media[0].id, referenceId)

const importedBrief = { ...briefInput, revision: referenced.revision, title: imported.title, durationSeconds: 20, shotMode: 'scene' }
await save(imported.id, importedBrief)
assert.equal((await uploadReference(owner)).status, 409, 'A confirmed demand card retains its selected image.')
const importedProject = await post(`/projects/${imported.id}/script`, { mode: 'import', text: original }, 201)
assert.equal(importedProject.source.text, original)
assert.equal(importedProject.versions[0].text, original)

const designPath = `${importedPath}/short-film/assets`
const versionId = importedProject.versions[0].id
await request(designPath, 404, { session: outsider, body: { versionId } })
await post(designPath, { versionId }, 409)
await post(`${importedPath}/script/approve`, { versionId })
await post(designPath, { versionId: randomUUID() }, 409)
const manual = await post(`${importedPath}/assets`, {
  type: 'character', name: '林夏', description: '已有手动设计稿。',
}, 201)
const matchingAsset = manual.assets[0]
const designed = await post(designPath, { versionId })
assert.equal(designed.assetRequirements.scriptVersionId, versionId)
assert.equal(designed.assets.length, 5)
assert.deepEqual(designed.assets[0], matchingAsset, 'Recognized pre-existing assets must be preserved.')
assert(designed.assets.every(asset => asset.approvedVersionId === null && asset.versions.length === 1))
const firstLocation = designed.assets.find(asset => asset.type === 'location' && asset.name === '旧车站')
const secondLocation = designed.assets.find(asset => asset.type === 'location' && asset.name === '回家路上')
const unapprovedCharacter = designed.assets.find(asset => asset.type === 'character' && asset.name === '周言')
const referenceStyle = designed.assets.find(asset => asset.type === 'style')
assert(firstLocation && secondLocation && unapprovedCharacter && referenceStyle)
assert.deepEqual(referenceStyle.versions[0].mediaIds, [referenceId])
assert(firstLocation.versions[0].description.includes('出现场次：第1场：旧车站'))
assert(firstLocation.versions[0].description.includes('视觉风格：复古水彩'))
assert.deepEqual((await post(designPath, { versionId })).assets, designed.assets, 'Repeat generation reuses prior drafts.')
for (const asset of [firstLocation, secondLocation, matchingAsset, referenceStyle]) {
  const approved = await post(`${importedPath}/assets/${asset.id}/approve`, { versionId: asset.versions[0].id })
  if (asset === referenceStyle) assert.equal(approved.defaultStyle.assetId, referenceStyle.id)
}
await post(`${importedPath}/assets/${secondLocation.id}/archive`, { archived: true })
const bound = await post(`${importedPath}/shots/from-script`, { versionId })
const [firstScene, secondScene] = importedProject.versions[0].scenes
assert.deepEqual(bound.shots.map(shot => shot.seconds), [10, 10])
assert(bound.shots[0].description.includes('林夏：请留下这张纸🌸。'))
await save(imported.id, { ...importedBrief, revision: bound.revision, shotMode: 'auto' }, 409)
const manifest = (await post(`${importedPath}/shots/${bound.shots[0].id}/manifests`, { kind: 'image' })).manifests.at(-1)
assert(manifest.referenceMedia.some(reference => reference.mediaId === referenceId))
for (const shot of bound.shots.filter(shot => shot.sceneId === firstScene.id)) {
  assert.deepEqual(shot.bindings.map(({ assetId, versionId }) => [assetId, versionId]), [
    [firstLocation.id, firstLocation.versions[0].id], [matchingAsset.id, matchingAsset.versions[0].id],
  ])
}
assert(bound.shots.some(shot => shot.sceneId === secondScene.id))
assert(bound.shots.filter(shot => shot.sceneId === secondScene.id).every(shot => !shot.bindings.length))
await post(`${importedPath}/assets/${unapprovedCharacter.id}/approve`, { versionId: unapprovedCharacter.versions[0].id })
assert.deepEqual((await post(`${importedPath}/shots/from-script`, { versionId })).shots, bound.shots,
  'Approving a new asset must not overwrite existing shot bindings.')

const legacy = await post('/projects', { title: '普通工作室项目' }, 201)
assert.equal(legacy.mode, undefined)
assert.equal(legacy.shortFilm, undefined)
await post(`/projects/${legacy.id}/script`, { mode: 'import', text: original }, 201)
const agent = await post('/projects', { title: 'Agent 工作台', agentStarter: { prompt: sourceText, requestId: randomUUID() } }, 201)
const agentPath = `/projects/${agent.id}`
const continueAgent = `${agentPath}/short-film/from-agent`
await post(continueAgent, {}, 409)
const agentDraft = await post(`${agentPath}/script/idea/resume`, {})
assert(agentDraft.versions[0])
const agentApproved = await post(`${agentPath}/script/approve`, { versionId: agentDraft.versions[0].id })
const converted = await post(continueAgent, {})
assert.equal(converted.id, agent.id)
assert.equal(converted.mode, 'short-film')
assert.equal(converted.shortFilm.sourceText, sourceText)
assert.deepEqual(converted.versions, agentApproved.versions)
assert.equal((await post(continueAgent, {})).revision, converted.revision)
await post(`${agentPath}/shots/from-script`, {}, 409)
await post(`${agentPath}/shots`, {
  versionId: agentDraft.versions[0].id, sceneId: agentDraft.versions[0].scenes[0].id, title: '需求确认前的镜头',
}, 409)
await save(agent.id, { ...briefInput, revision: converted.revision, title: agent.title, durationSeconds: 24 })
const agentStoryboard = await post(`${agentPath}/shots/from-script`, {})
assert.equal(agentStoryboard.shots.reduce((sum, shot) => sum + shot.seconds, 0), 24)
console.log('Short-film brief, authorization, reopening, pinned asset drafts and bindings, storyboard and exact import verified.')
