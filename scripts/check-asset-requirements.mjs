import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { parseScenes, classifyScriptLine } from '../server/script.ts'
import { extractAssetRequirements, reconcileCharacterRequirements } from '../server/asset-requirement-roles.ts'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Set MANJU_DATABASE_URL to the disposable validation database used by the app.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')
const { pool } = await import('../server/db.ts')

// Before 0.1.18 these two kinds of directions were stored in the approved plan as names.
const directionScene = '第1场：邮局\n镜头切换：相机跟至门口。\n乔叔在信纸上写下：“好。”\n小周（画外音）：出发。'
const namedScene = '第2场：影棚\n人物：镜头切换\n镜头切换：把灯打开。'
const cueScenes = parseScenes(directionScene + '\n' + namedScene)
assert.deepEqual(cueScenes.map(scene => scene.characters), [['乔叔', '小周'], ['镜头切换']])
assert.deepEqual(classifyScriptLine('镜头特写：水落在纸上。'), {kind: 'action'})
assert.deepEqual(classifyScriptLine('乔叔在信纸上写下：“好。”'), {kind: 'action'})
const prior = [
  { type: 'character', name: '镜头切换', sceneIds: cueScenes.map(s => s.id) },
  { type: 'character', name: '乔叔在信纸上写下', sceneIds: [cueScenes[0].id] },
  { type: 'character', name: '小周', sceneIds: [cueScenes[0].id] },
]
const repaired = reconcileCharacterRequirements(prior, { versionId: randomUUID(), scenes: cueScenes })
const namesAndScenes = items => items.filter(i => i.type === 'character').map(i => [i.name, i.sceneIds]).sort()
assert.deepEqual(namesAndScenes(repaired),
  namesAndScenes(extractAssetRequirements({ versionId: randomUUID(), scenes: cueScenes }).items))

const script = [
  '第1场：旧站台', '人物：林夏、乔叔', '环境声：窗外有雨声。', '屏幕文字：请稍候。', '00:04 镜头推近。',
  '林夏：这趟车什么时候开？🚉', '乔叔：天亮以后。', '',
  '第2场：候车棚', '人物：林夏、阿塘', '阿塘：我留下来等。', '林夏：那我陪你。', '',
  '第3场：旧站台', '人物：乔叔', '乔叔：信放在门边。', '',
].join('\r\n')
const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')

function request(path, session, body, type = 'application/json') {
  return fetch(new URL(`/api${path}`, origin), {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': type }),
    },
    body: body === undefined || type !== 'application/json' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
}

async function json(path, status, session, body) {
  const response = await request(path, session, body)
  assert.equal(response.status, status, `${body === undefined ? 'GET' : 'POST'} ${path}`)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, {
    email: `asset-need-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected the disposable test account to have a session.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

function checkRequirements(project, version, assets, { extraName, otherLocation }) {
  assert.equal(project.approvedScriptId, version.id)
  assert.equal(project.assetRequirements.scriptVersionId, version.id)
  assert.deepEqual(project.assets, assets, 'A requirements run must not create, revise or approve assets.')
  const [first, second, third] = version.scenes
  const expected = new Map([
    ['character/林夏', { sceneIds: [first.id, second.id], existing: '林夏' }],
    ['character/乔叔', { sceneIds: [first.id, third.id] }],
    [`character/${extraName}`, { sceneIds: [second.id] }],
    ['location/旧站台', { sceneIds: [first.id, third.id], existing: '旧站台' }],
    [`location/${otherLocation}`, { sceneIds: [second.id] }],
  ])
  const items = project.assetRequirements.items
  assert.equal(items.length, expected.size)
  const seen = new Set()
  for (const item of items) {
    const key = `${item.type}/${item.name}`
    assert(!seen.has(key), `Duplicate asset requirement: ${key}`)
    seen.add(key)
    const match = expected.get(key)
    assert(match, `Unexpected requirement: ${key}`)
    assert.deepEqual(item.sceneIds, match.sceneIds)
    const existing = match.existing && assets.find(asset => asset.type === item.type && asset.name === match.existing)
    assert.equal(item.existingAssetId ?? undefined, existing?.id)
  }
  return items
}

async function verifyRun(projectId, versionId, ownerId, itemCount) {
  const params = [projectId, versionId]
  const { rows: sets } = await pool.query(`
    SELECT run_id, plan_id, review_id FROM manju_domain.asset_requirement_sets
    WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2)`, params)
  assert.equal(sets.length, 1, 'Expected one set in the same disposable database used by the app.')
  const { rows: runs } = await pool.query(`
    SELECT id, requested_by, script_version_id, workflow_version, workflow_key
    FROM manju_domain.agent_runs WHERE project_id = $1 AND script_version_id = $2`, params)
  assert.equal(runs.length, 1)
  const [run] = runs
  assert.equal(run.id, sets[0].run_id)
  assert.equal(run.requested_by, ownerId)
  assert.equal(run.script_version_id, versionId)
  assert.equal(run.workflow_version, 1)
  assert.equal(run.workflow_key, 'asset.requirements')
  const scope = [projectId, run.id]
  const { rows: published } = await pool.query(`
    SELECT artifact.id, artifact.kind, artifact.payload, task.role, task.state,
           attempt.number, attempt.state AS attempt_state
    FROM manju_domain.agent_artifacts artifact
    JOIN manju_domain.agent_tasks task
      ON (task.project_id, task.run_id, task.id) = (artifact.project_id, artifact.run_id, artifact.producer_task_id)
    JOIN manju_domain.agent_attempts attempt
      ON (attempt.project_id, attempt.run_id, attempt.task_id, attempt.number)
        = (artifact.project_id, artifact.run_id, artifact.producer_task_id, artifact.attempt_number)
    WHERE (artifact.project_id, artifact.run_id) = ($1, $2) ORDER BY artifact.kind`, scope)
  assert.deepEqual(published.map(({ kind, role, state, number, attempt_state }) => [kind, role, state, number, attempt_state]), [
    ['asset_plan', 'asset', 'succeeded', 1, 'succeeded'],
    ['review_report', 'reviewer', 'succeeded', 1, 'succeeded'],
  ])
  const [plan, review] = published
  assert.equal(sets[0].plan_id, plan.id)
  assert.equal(sets[0].review_id, review.id)
  assert.equal(plan.payload.versionId ?? plan.payload.scriptVersionId, versionId)
  assert.equal(plan.payload.items.length, itemCount)
  assert.equal(review.payload.versionId ?? review.payload.scriptVersionId, versionId)
  assert.equal(review.payload.planId ?? review.payload.proposalId, plan.id)
  const { rows: inputs } = await pool.query(`
    SELECT input.artifact_id, consumer.role AS receiver, producer.role AS sender, input.requires_approval
    FROM manju_domain.agent_task_inputs input
    JOIN manju_domain.agent_tasks consumer
      ON (consumer.project_id, consumer.run_id, consumer.id) = (input.project_id, input.run_id, input.task_id)
    JOIN manju_domain.agent_tasks producer
      ON (producer.project_id, producer.run_id, producer.id) = (input.project_id, input.run_id, input.upstream_task_id)
    WHERE (input.project_id, input.run_id) = ($1, $2)`, scope)
  assert.deepEqual(inputs, [{ artifact_id: plan.id, receiver: 'reviewer', sender: 'asset', requires_approval: false }])
}

async function uploadImage(path, session, filename) {
  const response = await request(`${path}/media?filename=${encodeURIComponent(filename)}`, session, tinyPng, 'application/octet-stream')
  assert.equal(response.status, 201)
  const project = await response.json()
  return project.media.at(-1).id
}

async function verifyProfileRows(projectId, assetId, version) {
  const { type, referenceViews, ...details } = version.profile
  const scope = [projectId, assetId, version.id]
  const { rows: stored } = await pool.query(`
    SELECT asset_type, details FROM manju_domain.asset_version_profiles
    WHERE (project_id, asset_id, asset_version_id) = ($1, $2, $3)`, scope)
  assert.deepEqual(stored, [{ asset_type: type, details }])
  const { rows: views } = await pool.query(`
    SELECT media_id, view FROM manju_domain.asset_reference_views
    WHERE (project_id, asset_id, asset_version_id) = ($1, $2, $3) ORDER BY ordinal`, scope)
  assert.deepEqual(views, referenceViews.map(({ mediaId, view }) => ({ media_id: mediaId, view })))
}

async function checkProfiles(owner, outsider) {
  const { id } = await json('/projects', 201, owner.session, { title: '角色与场景多角度资料验收' })
  const other = await json('/projects', 201, outsider.session, { title: '隔离参考图验收' })
  const path = `/projects/${id}`
  const front = await uploadImage(path, owner.session, 'front.png')
  const side = await uploadImage(path, owner.session, 'side.png')
  const foreign = await uploadImage(`/projects/${other.id}`, outsider.session, 'outside.png')
  const characterProfile = {
    type: 'character', appearance: '深蓝外套，短发', physique: '身形清瘦', identifyingFeatures: '右肩布贴',
    referenceViews: [{ mediaId: front, view: 'front' }, { mediaId: side, view: 'side' }],
  }
  const locationProfile = {
    type: 'location', layout: '两侧长凳，中间留空', fixedObjects: '北侧站牌与候车钟', lighting: '顶灯照向站台',
    referenceViews: [{ mediaId: side, view: 'overview' }],
  }
  const content = { description: '第一份可核对资料。', profile: characterProfile, mediaIds: [front, side] }
  const withCharacter = await json(`${path}/assets`, 201, owner.session, { type: 'character', name: '林夏', ...content })
  const [character] = withCharacter.assets
  const [first] = character.versions
  assert.equal(character.approvedVersionId, null)
  assert.deepEqual(first.profile, characterProfile)
  assert.deepEqual(first.mediaIds, [front, side])
  const withLocation = await json(`${path}/assets`, 201, owner.session, {
    type: 'location', name: '旧站台', description: '场景的空间和光线。', profile: locationProfile, mediaIds: [side],
  })
  const location = withLocation.assets.find(asset => asset.type === 'location')
  assert.deepEqual(location.versions[0].profile, locationProfile)
  const versionEndpoint = `${path}/assets/${character.id}/versions`
  const beforeBadRequests = await json(path, 200, owner.session)
  await json(versionEndpoint, 404, outsider.session, content)
  await json(versionEndpoint, 422, owner.session, { ...content, profile: locationProfile })
  await json(versionEndpoint, 422, owner.session, { ...content, mediaIds: [front] })
  await json(versionEndpoint, 422, owner.session, {
    ...content,
    profile: { ...characterProfile, referenceViews: [{ mediaId: front, view: 'front' }, { mediaId: front, view: 'side' }] },
  })
  await json(versionEndpoint, 422, owner.session, {
    ...content, mediaIds: [foreign],
    profile: { ...characterProfile, referenceViews: [{ mediaId: foreign, view: 'front' }] },
  })
  assert.deepEqual(await json(path, 200, owner.session), beforeBadRequests)

  const approved = await json(`${path}/assets/${character.id}/approve`, 200, owner.session, { versionId: first.id })
  const approvedFirst = approved.assets.find(asset => asset.id === character.id).versions[0]
  const revisedProfile = { ...characterProfile, appearance: '灰布外套，短发' }
  const revised = await json(versionEndpoint, 201, owner.session, { ...content, profile: revisedProfile })
  const updated = revised.assets.find(asset => asset.id === character.id)
  assert.equal(updated.approvedVersionId, first.id)
  assert.deepEqual(updated.versions[0], approvedFirst)
  assert.deepEqual(updated.versions[1].profile, revisedProfile)
  assert.equal(updated.versions[1].approvedAt, undefined)
  assert.deepEqual(await json(path, 200, owner.session), revised)
  await verifyProfileRows(id, character.id, updated.versions[0])
  await verifyProfileRows(id, character.id, updated.versions[1])
  await verifyProfileRows(id, location.id, location.versions[0])
}

try {
  const owner = await register('资产需求验收甲')
  const outsider = await register('资产需求验收乙')
  const { id } = await json('/projects', 201, owner.session, { title: '角色与场景需求验收' })
  const path = `/projects/${id}`
  const endpoint = `${path}/assets/requirements`
  const imported = await json(`${path}/script`, 201, owner.session, { mode: 'import', text: script, localOnly: true })
  const [version] = imported.versions
  assert.equal(version.scenes.length, 3)
  await json(endpoint, 401, undefined, { versionId: version.id })
  await json(endpoint, 404, outsider.session, { versionId: version.id })
  await json(endpoint, 409, owner.session, { versionId: version.id })
  await json(`${path}/script/approve`, 200, owner.session, { versionId: version.id })

  const createdCharacter = await json(`${path}/assets`, 201, owner.session, {
    type: 'character', name: '林夏', description: '已建立的站台旅客。',
  })
  const [character] = createdCharacter.assets
  await json(`${path}/assets/${character.id}/approve`, 200, owner.session, { versionId: character.versions[0].id })
  const createdLocation = await json(`${path}/assets`, 201, owner.session, {
    type: 'location', name: '旧站台', description: '已建立的场景。',
  })
  const station = createdLocation.assets.find(asset => asset.type === 'location')
  await json(`${path}/assets/${station.id}/approve`, 200, owner.session, { versionId: station.versions[0].id })
  const withUnapproved = await json(`${path}/assets`, 201, owner.session, {
    type: 'character', name: '候车棚', description: '同名不同类型的未审批记录。',
  })
  assert.equal(withUnapproved.assets.at(-1).approvedVersionId, null)
  assert(!withUnapproved.assetRequirements)
  const outcomes = await Promise.all([1, 2].map(async () => {
    const response = await request(endpoint, owner.session, { versionId: version.id })
    return { status: response.status, result: await response.json() }
  }))
  assert(outcomes.every(({ status }) => status === 200 || status === 409))
  assert(outcomes.some(({ status }) => status === 200), 'At least one request should publish the reviewed requirement set.')
  const generated = await json(path, 200, owner.session)
  for (const outcome of outcomes) if (outcome.status === 200) assert.deepEqual(outcome.result, generated)
  const items = checkRequirements(generated, version, withUnapproved.assets, { extraName: '阿塘', otherLocation: '候车棚' })
  assert.deepEqual(generated.source, imported.source)
  assert.deepEqual(generated.versions, imported.versions)
  assert.deepEqual(await json(endpoint, 200, owner.session, { versionId: version.id }), generated)
  await verifyRun(id, version.id, owner.id, items.length)

  const revisedText = script.replaceAll('候车棚', '售票厅').replaceAll('阿塘', '陈叔')
  const edited = await json(`${path}/script/versions`, 201, owner.session, { baseVersionId: version.id, text: revisedText })
  const next = edited.versions.at(-1)
  await json(endpoint, 409, owner.session, { versionId: next.id })
  const changed = await json(`${path}/script/approve`, 200, owner.session, { versionId: next.id })
  assert(!changed.assetRequirements, 'An older set must not be shown for the new approval.')
  await json(endpoint, 409, owner.session, { versionId: version.id })
  await json(endpoint, 404, outsider.session, { versionId: next.id })
  const nextProject = await json(endpoint, 200, owner.session, { versionId: next.id })
  const nextItems = checkRequirements(nextProject, next, withUnapproved.assets, { extraName: '陈叔', otherLocation: '售票厅' })
  assert.deepEqual(nextProject.source, imported.source)
  await verifyRun(id, next.id, owner.id, nextItems.length)
  await verifyRun(id, version.id, owner.id, items.length)
  await checkProfiles(owner, outsider)
  console.log('ASSET-01 PASS: deduplicated scoped requirements, approved-version fencing, persisted Asset/Reviewer handoff, and versioned profiles with owned references.')
} finally {
  await pool.end()
}
