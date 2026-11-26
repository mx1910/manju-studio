import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const appUrl = process.argv[2] ?? ''
assert.match(appUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app as http://127.0.0.1:PORT.')
const origin = new URL(appUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
assert(databaseUrl, 'Set MANJU_DATABASE_URL to the disposable database used by the app.')
const database = new URL(databaseUrl)
assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
  && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
'Use an explicitly named local PostgreSQL database and port.')
const { pool } = await import('../server/db.ts')

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')

function request(path, session, body, type = 'application/json') {
  return fetch(new URL(`/api${path}`, origin), {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': type }),
    },
    body: body === undefined || type !== 'application/json' ? body : JSON.stringify(body),
    redirect: 'error',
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
    email: `asset-profile-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

async function upload(path, session, filename) {
  const response = await request(`${path}/media?filename=${encodeURIComponent(filename)}`, session, tinyPng, 'application/octet-stream')
  assert.equal(response.status, 201)
  const project = await response.json()
  return project.media.at(-1).id
}

async function createAsset(path, session, data) {
  const project = await json(`${path}/assets`, 201, session, data)
  return project.assets.at(-1)
}

async function verifyProfileRows(projectId, assetId, version) {
  const { type, holderCharacterId, referenceViews, ...details } = version.profile
  const scope = [projectId, assetId, version.id]
  const { rows: profiles } = await pool.query(`
    SELECT asset_type, holder_character_id, details
    FROM manju_domain.asset_version_profiles
    WHERE (project_id, asset_id, asset_version_id) = ($1, $2, $3)`, scope)
  assert.deepEqual(profiles, [{ asset_type: type, holder_character_id: holderCharacterId ?? null, details }])
  const { rows: views } = await pool.query(`
    SELECT media_id, view, ordinal FROM manju_domain.asset_reference_views
    WHERE (project_id, asset_id, asset_version_id) = ($1, $2, $3)
    ORDER BY ordinal`, scope)
  assert.deepEqual(views, referenceViews.map(({ mediaId, view }, index) => ({
    media_id: mediaId, view, ordinal: index + 1,
  })))
}

const character = name => ({ type: 'character', name, description: `测试角色 ${name}` })

try {
  const owner = await register('资产资料验收甲')
  const outsider = await register('资产资料验收乙')
  const { id: projectId } = await json('/projects', 201, owner, { title: '外观道具画风资料验收' })
  const { id: siblingId } = await json('/projects', 201, owner, { title: '同账号另一项目验收' })
  const { id: foreignId } = await json('/projects', 201, outsider, { title: '跨账号引用验收' })
  const path = `/projects/${projectId}`
  const sibling = `/projects/${siblingId}`
  const foreign = `/projects/${foreignId}`

  const lead = await createAsset(path, owner, character('林夏'))
  const partner = await createAsset(path, owner, character('周远'))
  const location = await createAsset(path, owner, { type: 'location', name: '旧站台', description: '主站台' })
  const legacyStyle = await createAsset(path, owner, { type: 'style', name: '旧版画风', description: '无结构化资料的历史形式' })
  const siblingCharacter = await createAsset(sibling, owner, character('另一项目的角色'))
  const foreignCharacter = await createAsset(foreign, outsider, character('其他账号的角色'))
  const front = await upload(path, owner, '正面.png')
  const detail = await upload(path, owner, '细节.png')
  const foreignImage = await upload(foreign, outsider, '其他项目.png')

  const lookProfile = {
    type: 'look', clothing: '藏蓝风衣，袖口折起', makeup: '自然妆，右颊带浅伤妆', hair: '束成低马尾',
    accessories: '铜制胸针', equipment: '旧录音笔🎙️',
    referenceViews: [{ mediaId: front, view: 'front' }, { mediaId: detail, view: 'detail' }],
  }
  const propProfile = {
    type: 'prop', shape: '圆角长方形', scale: '约 8 厘米', state: '封皮有水渍', holderCharacterId: lead.id,
    referenceViews: [{ mediaId: detail, view: 'detail' }],
  }
  const styleProfile = {
    type: 'style', palette: '灰蓝与暖橙', linework: '疏密有变化的细线', lighting: '侧逆光',
    realism: '半写实', conventions: '字幕留在画面底部', referenceViews: [{ mediaId: front, view: 'overview' }],
  }

  const lookInput = { type: 'look', name: '值班外观', characterId: lead.id, description: '初始外观', mediaIds: [detail, front], profile: lookProfile }
  const propInput = { type: 'prop', name: '旧通行证', description: '初始道具', mediaIds: [detail], profile: propProfile }
  const styleInput = { type: 'style', name: '秋夜画风', description: '初始画风', mediaIds: [front], profile: styleProfile }

  await json(`${path}/assets`, 422, owner, { ...lookInput, characterId: undefined })
  await json(`${path}/assets`, 422, owner, { ...lookInput, characterId: location.id })
  await json(`${path}/assets`, 404, owner, { ...lookInput, characterId: siblingCharacter.id })
  for (const invalidHolder of [siblingCharacter.id, foreignCharacter.id, location.id, randomUUID()]) {
    await json(`${path}/assets`, 422, owner, { ...propInput, profile: { ...propProfile, holderCharacterId: invalidHolder } })
  }
  await json(`${path}/assets`, 422, owner, { ...styleInput, profile: { ...styleProfile, referenceViews: [{ mediaId: detail, view: 'detail' }] } })
  await json(`${path}/assets`, 422, owner, {
    ...styleInput, mediaIds: [foreignImage],
    profile: { ...styleProfile, referenceViews: [{ mediaId: foreignImage, view: 'overview' }] },
  })
  await json(`${path}/assets`, 422, owner, {
    ...lookInput, profile: { ...lookProfile, referenceViews: [...lookProfile.referenceViews, { mediaId: front, view: 'side' }] },
  })
  await json(`${path}/assets`, 422, owner, { ...propInput, profile: styleProfile })
  await json(`${path}/assets`, 404, outsider, lookInput)
  assert.equal((await json(path, 200, owner)).assets.length, 4, 'Rejected creations must not leave assets.')

  const look = await createAsset(path, owner, lookInput)
  const prop = await createAsset(path, owner, propInput)
  const style = await createAsset(path, owner, styleInput)
  assert.equal(look.characterId, lead.id)
  const firsts = [
    [look, lookInput], [prop, propInput], [style, styleInput],
  ]
  for (const [asset, input] of firsts) {
    const [version] = asset.versions
    assert.equal(asset.approvedVersionId, null)
    assert.deepEqual(version.profile, input.profile)
    assert.deepEqual(version.mediaIds, input.mediaIds)
    await verifyProfileRows(projectId, asset.id, version)
    await json(`${path}/assets/${asset.id}/approve`, 200, owner, { versionId: version.id })
  }

  const nexts = [
    [look, { description: '室外备选', mediaIds: [front], profile: {
      ...lookProfile, clothing: '米色雨披', makeup: '素妆', accessories: '', equipment: '', referenceViews: [{ mediaId: front, view: 'side' }],
    } }],
    [prop, { description: '转手以后的版本', mediaIds: [front], profile: {
      ...propProfile, state: '水渍干透', holderCharacterId: partner.id, referenceViews: [{ mediaId: front, view: 'back' }],
    } }],
    [style, { description: '白天备选', mediaIds: [detail], profile: {
      ...styleProfile, palette: '浅青与米白', lighting: '柔和顶光', referenceViews: [{ mediaId: detail, view: 'detail' }],
    } }],
  ]
  for (const [asset, input] of nexts) {
    await json(`${path}/assets/${asset.id}/versions`, 201, owner, input)
  }
  await json(`${path}/assets/${prop.id}/versions`, 422, owner, {
    ...nexts[1][1], profile: { ...nexts[1][1].profile, holderCharacterId: foreignCharacter.id },
  })
  await json(`${path}/assets/${look.id}/versions`, 422, owner, { ...nexts[0][1], profile: styleProfile })
  await json(`${path}/assets/${style.id}/versions`, 404, outsider, nexts[2][1])
  await json(path, 404, outsider)

  const { holderCharacterId: unusedHolder, ...unheld } = propProfile
  await json(`${path}/assets/${prop.id}/versions`, 201, owner, {
    description: '无人持有版本', mediaIds: [detail], profile: unheld,
  })
  const saved = await json(path, 200, owner)
  for (const [asset, input] of nexts) {
    const found = saved.assets.find(item => item.id === asset.id)
    const [first, next] = found.versions
    assert.equal(found.versions.length, asset.id === prop.id ? 3 : 2)
    assert.equal(found.approvedVersionId, first.id)
    assert.deepEqual(first.profile, firsts.find(([item]) => item.id === asset.id)[1].profile)
    assert.deepEqual(next.profile, input.profile)
    assert.deepEqual(next.mediaIds, input.mediaIds)
    assert.notEqual(first.id, next.id)
    assert.equal(next.approvedAt, undefined)
    await verifyProfileRows(projectId, found.id, first)
    await verifyProfileRows(projectId, found.id, next)
  }
  const unheldVersion = saved.assets.find(asset => asset.id === prop.id).versions[2]
  assert.deepEqual(unheldVersion.profile, unheld)
  await verifyProfileRows(projectId, prop.id, unheldVersion)
  assert.equal(saved.assets.find(asset => asset.id === legacyStyle.id).versions[0].profile, undefined)
  console.log('ASSET-02 PASS: independent look, prop and style versions; ordered profile rows; project-scoped holders and references.')
} finally {
  await pool.end()
}
