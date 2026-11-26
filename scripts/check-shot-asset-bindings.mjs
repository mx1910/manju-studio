import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const appUrl = process.argv[2] ?? ''
assert.match(appUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app as http://127.0.0.1:PORT.')
const origin = new URL(appUrl)
let pool
if (process.env.MANJU_DATABASE_URL) {
  const database = new URL(process.env.MANJU_DATABASE_URL)
  assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
    && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
  'Use an explicitly named disposable PostgreSQL database and port on 127.0.0.1.')
  pool = (await import('../server/db.ts')).pool
}

const originalText = [
  '第1场：旧站台', '动作：林夏和周远辨认两张车票。🎫', '林夏：等天亮再走。', '',
  '第2场：门口', '动作：周远举起录音机。🎙️', '周远：留在门边就好。', '',
].join('\r\n')
const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')

function request(path, session, body, method = body === undefined ? 'GET' : 'POST', contentType = 'application/json') {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': contentType }),
    },
    body: body === undefined || contentType !== 'application/json' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
}

async function json(path, status, session, body, method) {
  const response = await request(path, session, body, method)
  assert.equal(response.status, status, `${method ?? (body === undefined ? 'GET' : 'POST')} ${path}`)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, {
    email: `shot-asset-binding-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

function findById(list, id) {
  const item = list.find(entry => entry.id === id)
  assert(item, 'Expected an item in the disposable project.')
  return item
}

async function approve(path, session, assetId, versionId) {
  const project = await json(`${path}/assets/${assetId}/approve`, 200, session, { versionId })
  return findById(project.assets, assetId)
}

async function createAsset(path, session, type, name, details = {}) {
  const project = await json(`${path}/assets`, 201, session, { type, name, description: name, ...details })
  const asset = project.assets.at(-1)
  return approve(path, session, asset.id, asset.versions[0].id)
}

async function addAssetVersion(path, session, assetId, details) {
  const project = await json(`${path}/assets/${assetId}/versions`, 201, session, details)
  return findById(project.assets, assetId).versions.at(-1)
}

function styleSelection(asset, version = asset.versions[0]) {
  return { assetId: asset.id, versionId: version.id }
}

function shotBinding(asset, direction, localChange) {
  return { ...styleSelection(asset), direction, ...(localChange === undefined ? {} : { localChange }) }
}

function patchBindings(path, session, shot, bindings, status = 200) {
  const { title, description, composition, seconds, aspect } = shot
  return json(`${path}/shots/${shot.id}`, status, session, { title, description, composition, seconds, aspect, bindings }, 'PATCH')
}

function setDefault(path, session, binding, status = 200) {
  return json(`${path}/default-style`, status, session, { binding }, 'PATCH')
}

function checkSnapshot(manifest, shot, directBindings, effectiveDefault, versionById) {
  assert.deepEqual(manifest.shot, shot)
  assert.deepEqual(manifest.shot.bindings, directBindings)
  if (effectiveDefault) assert.deepEqual(manifest.projectStyle, effectiveDefault)
  else assert(!Object.hasOwn(manifest, 'projectStyle'))
  assert.equal(manifest.assets.length, directBindings.length + (effectiveDefault ? 1 : 0))

  for (const { assetId, versionId, direction, localChange } of directBindings) {
    const stored = findById(manifest.assets, assetId)
    assert.equal(stored.direction, direction)
    if (localChange === undefined) assert(!Object.hasOwn(stored, 'localChange'))
    else assert.equal(stored.localChange, localChange)
    assert.deepEqual(stored.version, versionById.get(versionId))
  }
  if (effectiveDefault) {
    const style = findById(manifest.assets, effectiveDefault.assetId)
    assert.equal(style.type, 'style')
    assert.equal(style.localChange, 'locked')
    assert.deepEqual(style.version, versionById.get(effectiveDefault.versionId))
  }
}

async function verifyDefaultSelection(projectId, binding) {
  const { rows } = await pool.query(`
    SELECT asset_id, asset_version_id FROM manju_domain.project_style_selections
    WHERE project_id = $1
  `, [projectId])
  assert.deepEqual(rows, binding ? [{ asset_id: binding.assetId, asset_version_id: binding.versionId }] : [])
}

async function verifyBindingRows(projectId, shotId, bindings) {
  const { rows } = await pool.query(`
    SELECT asset_id, asset_version_id, direction, local_change
    FROM manju_domain.shot_asset_bindings
    WHERE (project_id, episode_id, shot_id) = ($1, $1, $2)
      AND shot_revision_id = (
        SELECT id FROM manju_domain.shot_revisions
        WHERE (project_id, episode_id, shot_id) = ($1, $1, $2)
        ORDER BY revision DESC LIMIT 1
      )
    ORDER BY ordinal
  `, [projectId, shotId])
  assert.deepEqual(rows, bindings.map(({ assetId, versionId, direction, localChange }) => ({
    asset_id: assetId, asset_version_id: versionId, direction, local_change: localChange ?? null,
  })))
}

async function verifyManifests(projectId, manifests) {
  const { rows } = await pool.query(`
    SELECT id, sha256, snapshot FROM manju_domain.generation_manifests
    WHERE (project_id, episode_id) = ($1, $1)
    ORDER BY ordinal
  `, [projectId])
  assert.deepEqual(rows, manifests.map(manifest => ({
    id: manifest.id, sha256: manifest.hash, snapshot: manifest,
  })))
}

try {
  const owner = await register('镜头多资产验收甲')
  const outsider = await register('镜头多资产验收乙')
  const { id: projectId } = await json('/projects', 201, owner, { title: '一镜多资产与画风继承验收' })
  const { id: siblingId } = await json('/projects', 201, owner, { title: '同账号跨项目画风验收' })
  const { id: foreignId } = await json('/projects', 201, outsider, { title: '跨账号画风验收' })
  const path = `/projects/${projectId}`
  const imported = await json(`${path}/script`, 201, owner, { mode: 'import', text: originalText, localOnly: true })
  const [version] = imported.versions
  await json(`${path}/script/approve`, 200, owner, { versionId: version.id })
  const storyboard = await json(`${path}/shots/from-script`, 200, owner, { versionId: version.id })
  const [inheriting, overriding] = storyboard.shots
  assert(inheriting && overriding)

  const lead = await createAsset(path, owner, 'character', '林夏')
  const partner = await createAsset(path, owner, 'character', '周远')
  const leadLook = await createAsset(path, owner, 'look', '藏蓝外观', { characterId: lead.id })
  const alternateLook = await createAsset(path, owner, 'look', '白衣外观', { characterId: lead.id })
  const partnerLook = await createAsset(path, owner, 'look', '黑衣外观', { characterId: partner.id })
  const location = await createAsset(path, owner, 'location', '旧站台')
  const secondLocation = await createAsset(path, owner, 'location', '门口')
  const ticket = await createAsset(path, owner, 'prop', '旧车票')
  const recorder = await createAsset(path, owner, 'prop', '录音机')
  const hintedMedia = await request(`${path}/media?filename=style.png`, owner, tinyPng, 'POST', 'application/octet-stream')
  assert.equal(hintedMedia.status, 201)
  const media = (await hintedMedia.json()).media.at(-1)
  const olderStyle = await createAsset(path, owner, 'style', '项目画风', { mediaIds: [media.id], profile: {
    type: 'style', palette: '灰蓝与暖橙', linework: '疏密变化的细线', lighting: '侧逆光',
    realism: '半写实', conventions: '字幕保留底部空间', referenceViews: [{ mediaId: media.id, view: 'overview' }],
  } })
  const newerStyleVersion = await addAssetVersion(path, owner, olderStyle.id, { description: '新画风，暖棕' })
  const styleWithTwoApprovals = await approve(path, owner, olderStyle.id, newerStyleVersion.id)
  const later = findById(styleWithTwoApprovals.versions, newerStyleVersion.id)
  const styleDraft = await addAssetVersion(path, owner, olderStyle.id, { description: '未批准的风格草稿' })
  const explicitStyle = await createAsset(path, owner, 'style', '镜头独有画风')
  const siblingStyle = await createAsset(`/projects/${siblingId}`, owner, 'style', '同账号另一项目画风')
  const foreignStyle = await createAsset(`/projects/${foreignId}`, outsider, 'style', '其他账号画风')

  const directBindings = [
    shotBinding(leadLook, '外观连续，袖口位置保持不变', 'locked'),
    shotBinding(lead, '手里拿湿车票', 'allowed'),
    shotBinding(partnerLook, '雨后外套有湿痕'),
    shotBinding(partner, '手持黑色录音机', 'locked'),
    shotBinding(location, '使用站台北侧', 'locked'),
    shotBinding(ticket, '允许水渍形状略有变化', 'allowed'),
    shotBinding(recorder, '贴上节目编号'),
  ]
  const overrideBindings = [...directBindings, shotBinding(explicitStyle, '单镜使用粗线条', 'locked')]
  const originalDefault = styleSelection(olderStyle)
  const newDefault = styleSelection(olderStyle, later)
  const versionById = new Map([
    lead, partner, leadLook, partnerLook, location, ticket, recorder, olderStyle, explicitStyle,
  ].map(asset => [asset.versions[0].id, asset.versions[0]]))
  versionById.set(later.id, later)
  const before = await json(path, 200, owner)

  const wrongAssets = [
    { bindings: [...directBindings, shotBinding(alternateLook, '重复外观')], status: 422 },
    { bindings: directBindings.filter(binding => binding.assetId !== lead.id), status: 422 },
    { bindings: [...directBindings, shotBinding(secondLocation, '第二主场景')], status: 422 },
    { bindings: [...directBindings, shotBinding(ticket, '重复道具')], status: 422 },
    { bindings: [...directBindings, shotBinding(foreignStyle, '跨项目画风')], status: 404 },
    { bindings: [...directBindings, shotBinding(explicitStyle, '无效修改约束', 'unknown')], status: 400 },
  ]
  for (const { bindings, status } of wrongAssets) {
    await patchBindings(path, owner, inheriting, bindings, status)
  }
  await setDefault(path, outsider, originalDefault, 404)
  await setDefault(path, owner, styleSelection(olderStyle, styleDraft), 422)
  await setDefault(path, owner, styleSelection(lead), 422)
  for (const invalid of [siblingStyle, foreignStyle]) await setDefault(path, owner, styleSelection(invalid), 404)
  await setDefault(path, owner, styleSelection(olderStyle, foreignStyle.versions[0]), 404)
  assert.deepEqual(await json(path, 200, owner), before, 'Rejected binding/default updates must leave the project unchanged.')

  const inheritedPatch = await patchBindings(path, owner, inheriting, directBindings)
  const inheritedShot = findById(inheritedPatch.shots, inheriting.id)
  assert.deepEqual(inheritedShot.bindings, directBindings)
  await patchBindings(path, owner, overriding, overrideBindings)
  const inheritedCompile = `${path}/shots/${inheriting.id}/manifests`
  const overrideCompile = `${path}/shots/${overriding.id}/manifests`
  const noDefault = await json(inheritedCompile, 200, owner, {})
  const [withoutStyle] = noDefault.manifests
  checkSnapshot(withoutStyle, inheritedShot, directBindings, undefined, versionById)
  assert(!Object.hasOwn(noDefault, 'defaultStyle'))

  const defaultSet = await setDefault(path, owner, originalDefault)
  assert.deepEqual(defaultSet.defaultStyle, originalDefault)
  assert.equal(findById(defaultSet.assets, olderStyle.id).approvedVersionId, later.id)
  assert.deepEqual(await setDefault(path, owner, originalDefault), defaultSet)
  if (pool) await verifyDefaultSelection(projectId, originalDefault)
  await json(`${path}/assets/${olderStyle.id}/archive`, 409, owner, { archived: true })
  const inherited = await json(inheritedCompile, 200, owner, {})
  assert.equal(inherited.manifests.length, 2)
  const firstInheritance = inherited.manifests.at(-1)
  checkSnapshot(firstInheritance, inheritedShot, directBindings, originalDefault, versionById)
  assert.deepEqual(findById(firstInheritance.assets, olderStyle.id).media.map(item => item.id), [media.id])
  assert.deepEqual(inherited.manifests[0], withoutStyle)

  const overridden = await json(overrideCompile, 200, owner, {})
  const explicit = overridden.manifests.at(-1)
  const overrideShot = findById(overridden.shots, overriding.id)
  checkSnapshot(explicit, overrideShot, overrideBindings, undefined, versionById)
  assert(!explicit.assets.some(item => item.id === olderStyle.id))

  const switched = await setDefault(path, owner, newDefault)
  assert.deepEqual(switched.defaultStyle, newDefault)
  assert.deepEqual(switched.manifests, overridden.manifests)
  assert.deepEqual(await json(overrideCompile, 200, owner, {}), switched, 'An explicit style ignores later default changes.')
  const compiledNewDefault = await json(inheritedCompile, 200, owner, {})
  checkSnapshot(compiledNewDefault.manifests.at(-1), inheritedShot, directBindings, newDefault, versionById)
  assert.deepEqual(compiledNewDefault.manifests.slice(0, -1), overridden.manifests)
  if (pool) await verifyDefaultSelection(projectId, newDefault)

  const compositeStyleBindings = [...overrideBindings, shotBinding(olderStyle, '第二项显式画风，使用旧版色调', 'allowed')]
  const withCompositeStyles = await patchBindings(path, owner, overriding, compositeStyleBindings)
  const compositeShot = findById(withCompositeStyles.shots, overriding.id)
  const compiledComposite = await json(overrideCompile, 200, owner, {})
  checkSnapshot(compiledComposite.manifests.at(-1), compositeShot, compositeStyleBindings, undefined, versionById)
  assert.deepEqual(compiledComposite.manifests.slice(0, -1), compiledNewDefault.manifests)

  const cleared = await setDefault(path, owner, null)
  assert(!Object.hasOwn(cleared, 'defaultStyle'))
  assert.deepEqual(cleared.manifests, compiledComposite.manifests)
  assert.deepEqual(await setDefault(path, owner, null), cleared)
  assert.deepEqual(await json(inheritedCompile, 200, owner, {}), cleared, 'Clearing the style can reuse the original no-default snapshot.')
  if (pool) await verifyDefaultSelection(projectId, null)
  const archived = await json(`${path}/assets/${olderStyle.id}/archive`, 200, owner, { archived: true })
  assert(findById(archived.assets, olderStyle.id).archivedAt)
  await setDefault(path, owner, originalDefault, 409)
  assert.deepEqual(await json(overrideCompile, 200, owner, {}), archived)
  assert.deepEqual(archived.manifests, cleared.manifests)

  if (pool) {
    await verifyBindingRows(projectId, inheriting.id, directBindings)
    await verifyBindingRows(projectId, overriding.id, compositeStyleBindings)
    await verifyManifests(projectId, archived.manifests)
  }
  console.log(`SHOT-02 PASS: scene and cast constraints, exact optional local change, scoped default inheritance, explicit override, preserved manifest history${pool ? ', durable snapshot equality' : ''}.`)
} finally {
  await pool?.end()
}
