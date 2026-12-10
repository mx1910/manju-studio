import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { deriveShortFilmProgress } from '../src/shortFilmProgress.ts'

const origin = URL.parse(process.argv[2] ?? '')
const model = URL.parse(process.env.MANJU_IMAGE_BASE_URL ?? '')
const database = URL.parse(process.env.MANJU_DATABASE_URL ?? '')
assert(origin?.protocol === 'http:' && origin.hostname === '127.0.0.1' && origin.port)
assert(model?.protocol === 'http:' && model.hostname === '127.0.0.1' && model.port && model.pathname === '/v1')
assert(database?.hostname === '127.0.0.1' && database.port && /^\/manju_acceptance_[a-f0-9]{32}$/u.test(database.pathname))
assert.equal(process.env.MANJU_IMAGE_MODEL, 'asset-image-fixture')
const { pool: db, transaction } = await import('../server/db.ts')
const { hashAssetImagePlan, insertAssetImageJob, matchesPendingAssetImagePlan, makeQuote, assetVersion } = await import('../server/asset-image-jobs.ts')
const { lockGenerationBudget, reserveGenerationUnits } = await import('../server/generation-jobs.ts')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')
const calls = []
const allowImages = Promise.withResolvers()
let legacyPrompt
function checkNewPrompt(prompt) {
  const name = /^资产名称：(.+)$/mu.exec(prompt)?.[1]
  assert(name)
  assert.match(prompt, /资产设定：/u)
  assert.match(prompt, /构图要求：/u)
  assert.match(prompt, /项目统一视觉风格：水彩/u)
  assert.match(prompt, /字样、数字或图案.*对应位置按原文呈现/u)
  if (name === '阿岚') {
    assert.match(prompt, /角色定妆设定图/u)
    assert.match(prompt, /正面、四分之三、正侧面、背面/u)
    assert.match(prompt, /同一套服装/u)
    assert.match(prompt, /真人、动物、机械/u)
  }
  if (name === '旧车站' || name === '码头' || name === '夜市' || name === '旧邮局') {
    assert.match(prompt, /环境概念图/u)
    assert.match(prompt, /地标的前后左右关系/u)
    assert.match(prompt, /空旷地带就保留空旷/u)
  }
  if (name === '黄铜口哨' || name === '玻璃罗盘') {
    assert.match(prompt, /单件道具设定图/u)
    assert.match(prompt, /轮廓、关键部件和操作部位/u)
    assert.match(prompt, /一种明确的开合、完损或装载状态/u)
  }
  return name
}
const provider = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/images/generations' || req.headers.authorization !== 'Bearer film-regression-fixture') {
    res.writeHead(404).end()
    return
  }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  assert.equal(body.model, 'asset-image-fixture')
  const name = legacyPrompt && body.prompt === legacyPrompt ? '码头' : checkNewPrompt(body.prompt)
  if (name === '阿岚') assert.equal(body.size, '1536x1024')
  calls.push(name)
  await allowImages.promise
  if (name === '夜市' && calls.filter(value => value === name).length === 1) {
    res.writeHead(422).end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }))
})

async function api(session, path, status, body, method = body ? 'POST' : 'GET') {
  const binary = Buffer.isBuffer(body)
  const response = await fetch(new URL('/api' + path, origin), {
    method, redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: {
      Origin: origin.origin, ...(session ? { Cookie: session } : {}),
      ...(body && { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }),
    },
    body: binary ? body : body && JSON.stringify(body),
  })
  const data = await response.json()
  assert.equal(response.status, status, `${method} ${path}: ${data.error ?? ''}`)
  return { data, response }
}
async function register(name) {
  const { data, response } = await api(null, '/auth/register', 201, {
    email: `batch-${randomUUID()}@example.com`, password: randomUUID(), displayName: name,
  })
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie)
  return { id: data.user.id, cookie: cookie.split(';', 1)[0] }
}
async function poll(read, matches, message) {
  const deadline = Date.now() + 35_000
  let value
  do {
    value = await read()
    if (matches(value)) return value
    await wait(120)
  } while (Date.now() < deadline)
  assert.fail(message + ' ' + JSON.stringify(value))
}

provider.listen(Number(model.port), model.hostname)
await once(provider, 'listening')
try {
  const owner = await register('批量资产验收')
  const outsider = await register('其他账号')
  const send = async (path, status, body, method) => (await api(owner.cookie, path, status, body, method)).data
  const source = [
    '第1场：旧车站', '人物：林夏、周言、阿岚', '林夏：去码头！',
    '第2场：码头', '周言：去夜市。', '第3场：夜市', '阿岚：门关了。', '第4场：旧邮局', '林夏：从这里走。',
  ].join('\n')
  const created = await send('/projects', 201, { title: '批量参考图', shortFilm: { sourceMode: 'import', sourceText: source } })
  const path = '/projects/' + created.id
  const read = () => send(path, 200)
  const checkpoint = async (stage, status) => send(path + '/short-film/checkpoints', status, { stage, revision: (await read()).revision })
  await send(path + '/short-film', 200, {
    revision: created.revision, title: created.title, synopsis: '三人在城里寻找寄信的地方。',
    durationSeconds: 36, aspect: '16:9', visualStyle: '水彩', confirm: true,
  }, 'PATCH')
  const imported = await send(path + '/script', 201, { mode: 'import', text: source })
  const versionId = imported.versions[0].id
  const design = () => send(path + '/short-film/assets', 200, { versionId })
  await send(path + '/short-film/assets', 409, { versionId })
  await send(path + '/script/approve', 200, { versionId })
  const seeded = await send(path + '/assets', 201, { type: 'character', name: '林夏', description: '已有的红围巾角色设计。' })
  const [existing] = seeded.assets
  await send(path + '/assets', 201, { type: 'character', name: '镜头切换', description: '旧版留下的镜头提示标签。' })
  const unscoped = await send(path + '/assets', 201, { type: 'prop', name: '黄铜口哨', description: '旧道具，等待选入本集。' })
  const olderProp = unscoped.assets.find(row => row.name === '黄铜口哨')
  const prepared = await design()
  const required = prepared.assetRequirements.items
  assert.equal(required.length, 7)
  assert.equal(new Set(required.map(item => item.existingAssetId)).size, 7)
  assert.deepEqual(prepared.assets.find(asset => asset.id === existing.id), existing)
  assert.deepEqual((await design()).assets, prepared.assets)
  assert.deepEqual((await read()).assetRequirements, prepared.assetRequirements)
  const asset = name => prepared.assets.find(asset => asset.name === name)
  const batchPath = path + '/short-film/reference-images'
  const params = '?versionId=' + versionId
  const quote = () => send(batchPath + params, 200)
  await send(batchPath + params, 409)
  await checkpoint('asset-design', 200)
  await api(outsider.cookie, batchPath + params, 404)
  const uploaded = await send(path + '/media?filename=reserved.png', 201, png)
  const mediaId = uploaded.media.at(-1).id
  async function withImage(name) {
    const target = asset(name)
    const revised = await send(`${path}/assets/${target.id}/versions`, 201, { description: name + '的参考图', mediaIds: [mediaId] })
    return revised.assets.find(row => row.id === target.id).versions.at(-1).id
  }
  const officialId = await withImage('林夏')
  await send(`${path}/assets/${existing.id}/approve`, 200, { versionId: officialId })
  const draftId = await withImage('周言')
  const fresh = await quote()
  const states = view => Object.fromEntries(view.items.map(item => [item.name, item.state]))
  assert.equal(states(fresh)['林夏'], 'approved')
  assert.equal(states(fresh)['周言'], 'reuse')
  assert.equal(fresh.items.filter(item => item.state === 'generate').length, 5)
  assert.equal(fresh.estimatedUnits, 5)
  const input = view => ({ versionId, planHash: view.planHash, expectedUnits: view.estimatedUnits, requestId: randomUUID() })
  await api(outsider.cookie, batchPath, 404, input(fresh))
  await send(batchPath, 409, input(fresh))
  assert.equal((await read()).assets.find(row => row.name === '周言').approvedVersionId, null)

  await send('/desktop-settings/models/allowance', 200, { units: 5 })
  const pendingAsset = asset('阿岚')
  const singlePath = `${path}/assets/${pendingAsset.id}/reference-images`
  const { quote: singleQuote } = await send(singlePath + '?versionId=' + pendingAsset.versions[0].id, 200)
  const pending = await send(singlePath, 202, {
    versionId: singleQuote.versionId, planHash: singleQuote.planHash, expectedUnits: singleQuote.estimatedUnits, requestId: randomUUID(),
  })
  await poll(async () => calls.length, count => count === 1, 'Single image was not submitted')
  const dock = asset('码头')
  const dockVersion = dock.versions.at(-1)
  const dockScope = { projectId: created.id, accountId: owner.id, assetId: dock.id }
  // Frozen request from the previous release, submitted while this account still had four units.
  legacyPrompt = [
    '生成一张独立的影视制作参考图。无水印、无文字。 场景参考图。以全景展示空间布局、主要物件与光线。',
    '名称：码头', `资产描述：${dockVersion.description}`, '视觉风格：水彩',
  ].join('\n')
  const legacyJob = await transaction(async client => {
    const version = await assetVersion(client, dockScope, dockVersion.id)
    const current = makeQuote(dockScope, dockVersion.id, version)
    const snapshot = { prompt: legacyPrompt, aspect: '16:9', modelId: 'asset-image-fixture' }
    const digest = (image, units, id = dockVersion.id) => hashAssetImagePlan(created.id, dock.id, id, image, units)
    const planHash = digest(snapshot, 1)
    assert.notEqual(current.quote.planHash, planHash)
    for (const incompatible of [
      digest(snapshot, 2), digest(snapshot, 1, randomUUID()), digest({ ...snapshot, modelId: 'other-model' }, 1),
      digest({ ...snapshot, aspect: '1:1' }, 1), digest({ ...snapshot, prompt: legacyPrompt + '其他画风' }, 1),
    ]) assert.equal(matchesPendingAssetImagePlan(dockScope, version, current, incompatible), false)
    await lockGenerationBudget(client, owner.id)
    await reserveGenerationUnits(client, owner.id, 1)
    return insertAssetImageJob(client, dockScope, dockVersion.id, randomUUID(), { snapshot, quote: { ...current.quote, planHash } })
  })
  const quoted = await quote()
  assert.equal(states(quoted)['阿岚'], 'adopt')
  assert.equal(quoted.items.find(row => row.name === '阿岚').jobId, pending.id)
  assert.equal(states(quoted)['码头'], 'adopt')
  assert.equal(quoted.items.find(row => row.name === '码头').jobId, legacyJob.id)
  assert.equal(quoted.estimatedUnits, 3)
  assert.equal(quoted.availableUnits, '3')
  await send(batchPath, 409, input(fresh))
  const submission = input(quoted)
  await Promise.all([send(batchPath, 202, submission), send(batchPath, 202, submission)])
  await send(batchPath, 409, { ...submission, expectedUnits: submission.expectedUnits + 1 })
  const queued = await quote()
  assert.equal(queued.items.length, 7)
  assert(queued.items.some(item => item.state === 'waiting'), 'Extra items must wait for an account generation slot.')
  assert.equal(queued.availableUnits, '0')
  const { rows: [slots] } = await db.query('SELECT count(*)::int AS active FROM manju_domain.active_generation_slots WHERE requested_by = $1', [owner.id])
  assert(slots.active > 0 && slots.active <= 3, 'A batch must respect the three active slots shared by this account.')
  assert.equal((await read()).assets.find(row => row.name === '周言').approvedVersionId, draftId)
  await checkpoint('asset-images', 409)
  allowImages.resolve()
  const interrupted = await poll(quote, view => view.items.filter(row => row.state === 'approved').length === 6,
    'Expected independent completion of six items and one refusal')
  assert.equal(states(interrupted)['夜市'], 'failed')
  assert.equal(interrupted.estimatedUnits, 1)
  assert.equal(interrupted.availableUnits, '1')
  assert.equal(calls.length, 5, 'A provider refusal must require a new confirmation.')
  await send(batchPath, 202, submission)
  assert.equal(calls.length, 5)
  await send(batchPath, 202, input(interrupted))
  const completed = await poll(quote, view => view.items.every(row => row.state === 'approved'), 'Batch failed to complete on retry')
  assert.equal(completed.estimatedUnits, 0)
  assert.equal(completed.availableUnits, '0')
  assert.deepEqual(calls.toSorted(), ['阿岚', '旧车站', '码头', '夜市', '旧邮局', '夜市'].toSorted())
  const current = await read()
  assert.equal(current.assets.find(row => row.name === '林夏').approvedVersionId, officialId)
  assert.equal(current.assets.find(row => row.name === '周言').approvedVersionId, draftId)
  for (const item of required) {
    const target = current.assets.find(row => row.id === item.existingAssetId)
    const formal = target.versions.find(v => v.id === target.approvedVersionId)
    assert(formal?.mediaIds?.some(id => current.media.some(row => row.id === id)))
  }
  const { rows: [ledger] } = await db.query(`
    SELECT count(*)::int AS jobs, sum(actual_units)::int AS charged
    FROM manju_domain.asset_image_jobs WHERE project_id = $1 AND requested_by = $2`, [created.id, owner.id])
  assert.deepEqual(ledger, { jobs: 6, charged: 5 })
  const { rows: [budget] } = await db.query('SELECT available_units::int AS available, held_units::int AS held FROM manju_domain.generation_budgets WHERE account_id = $1', [owner.id])
  assert.deepEqual(budget, { available: 0, held: 0 })
  await checkpoint('asset-images', 200)
  assert.deepEqual((await read()).shortFilm.confirmedStages, ['asset-design', 'asset-images'])
  await send(path + '/shots/from-script', 200, { versionId })
  await checkpoint('storyboard', 200)
  await send(path + '/assets', 409, { type: 'prop', name: '旧稿道具', description: '过期剧本。', shortFilmVersionId: randomUUID() })
  const newPropName = '玻璃罗盘'
  const expanded = await send(path + '/assets', 201, { type: 'prop', name: newPropName, description: '北向刻度磨损。', shortFilmVersionId: versionId })
  const newProp = expanded.assets.find(row => row.name === newPropName)
  assert(newProp && expanded.shortFilm.additionalAssetIds.includes(newProp.id))
  assert.deepEqual(expanded.shortFilm.confirmedStages, ['asset-design'])
  const progress = deriveShortFilmProgress(expanded, { briefConfirmed: true })
  assert.equal(progress.current?.key, 'asset-images')
  assert.equal(progress.current.ready, false)
  assert.match(progress.current.description, /7\s*\/\s*8/u)
  await checkpoint('asset-images', 409)
  const manualOffer = await quote()
  assert.equal(manualOffer.items.length, 8)
  assert.equal(states(manualOffer)[newPropName], 'generate')
  assert.equal(manualOffer.estimatedUnits, 1)
  assert.equal(states(manualOffer)['镜头切换'], undefined)
  assert.equal(states(manualOffer)[olderProp.name], undefined)
  const includePath = path + '/short-film/assets/' + olderProp.id + '/include'
  await api(outsider.cookie, includePath, 404, { versionId })
  const included = await send(includePath, 200, { versionId })
  assert.deepEqual(new Set(included.shortFilm.additionalAssetIds), new Set([newProp.id, olderProp.id]))
  assert.deepEqual(await send(includePath, 200, { versionId }), included)
  assert.match(deriveShortFilmProgress(await read(), { briefConfirmed: true }).current.description, /7\s*\/\s*9/u)
  await send(batchPath, 409, input(manualOffer))
  await send('/desktop-settings/models/allowance', 200, { units: 2 })
  const inclusiveOffer = await quote()
  assert.equal(inclusiveOffer.items.length, 9)
  assert.equal(inclusiveOffer.estimatedUnits, 2)
  assert.equal(states(inclusiveOffer)[olderProp.name], 'generate')
  await send(batchPath, 202, input(inclusiveOffer))
  await poll(quote, view => view.items.every(item => item.state === 'approved'), 'Manual props did not become official')
  const ready = await read()
  const done = deriveShortFilmProgress(ready, { briefConfirmed: true }).current
  assert.equal(done.key, 'asset-images')
  assert.equal(done.ready, true)
  assert.match(done.description, /9\s*\/\s*9/u)
  assert.deepEqual(calls.slice(6).toSorted(), [newPropName, olderProp.name].toSorted())
  assert.deepEqual((await checkpoint('asset-images', 200)).shortFilm.confirmedStages, ['asset-design', 'asset-images'])
  console.log('Asset image batch PASS: seven script assets; preserved, reused and queued images verified; five units charged once. Added and opted-in props reopened the image stage, changing progress from 7/8 to 7/9 and 9/9. Unrelated assets stayed outside the batch (loopback image provider).')
} finally {
  allowImages.resolve()
  await db.end()
  await new Promise(resolve => provider.close(resolve))
}
