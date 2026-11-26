import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const appUrl = process.argv[2] ?? ''
assert.match(appUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable validation app as http://127.0.0.1:PORT.')
const origin = new URL(appUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
let pool
if (databaseUrl) {
  const database = new URL(databaseUrl)
  assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
    && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
  'Use an explicitly named disposable PostgreSQL database and port on 127.0.0.1.')
  ;({ pool } = await import('../server/db.ts'))
}

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')
const originalText = '第1场：旧站台\r\n林夏把车票举到灯下。🎫\r\n林夏：我等天亮再走。\r\n'

function request(path, session, { body, type = 'application/json', method = body === undefined ? 'GET' : 'POST' } = {}) {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': type }),
    },
    body: body === undefined || type !== 'application/json' ? body : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
}

async function json(path, status, session, body, method) {
  const response = await request(path, session, { body, method })
  assert.equal(response.status, status, `${method ?? (body === undefined ? 'GET' : 'POST')} ${path}`)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, { body: {
    email: `asset-lock-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  } })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

async function upload(path, session, filename) {
  const response = await request(`${path}/media?filename=${encodeURIComponent(filename)}`, session,
    { body: tinyPng, type: 'application/octet-stream' })
  assert.equal(response.status, 201)
  return (await response.json()).media.at(-1)
}

function getAsset(project, id) {
  const asset = project.assets.find(item => item.id === id)
  assert(asset, `Missing test asset ${id}`)
  return asset
}

async function previewBytes(path, session) {
  const response = await request(path, session)
  assert.equal(response.status, 200)
  return Buffer.from(await response.arrayBuffer())
}

async function verifyLockedVersion(projectId, assetId, versionId, frontId, linkedId, extraId, legacyAsset) {
  const connection = await pool.connect()
  try {
    await connection.query('BEGIN')
    const scope = [projectId, assetId, versionId]
    async function expectLock(statement, params) {
      await connection.query('SAVEPOINT check_lock')
      try {
        await assert.rejects(connection.query(statement, params), { code: '55000' })
      } finally {
        await connection.query('ROLLBACK TO SAVEPOINT check_lock')
        await connection.query('RELEASE SAVEPOINT check_lock')
      }
    }
    await expectLock(`
      INSERT INTO manju_domain.asset_media_links (project_id, asset_id, asset_version_id, media_id, ordinal)
      VALUES ($1, $2, $3, $4, 3)
    `, [...scope, extraId])
    await expectLock(`
      INSERT INTO manju_domain.asset_reference_views (project_id, asset_id, asset_version_id, media_id, view, ordinal)
      VALUES ($1, $2, $3, $4, 'detail', 2)
    `, [...scope, linkedId])
    await expectLock(`
      DELETE FROM manju_domain.asset_reference_views
      WHERE (project_id, asset_id, asset_version_id, media_id) = ($1, $2, $3, $4)
    `, [...scope, frontId])

    const legacy = [projectId, legacyAsset.id, legacyAsset.versions[0].id]
    await connection.query(`
      INSERT INTO manju_domain.asset_approvals (project_id, asset_id, asset_version_id, origin, approved_by, approved_at)
      VALUES ($1, $2, $3, 'legacy', NULL, NULL)
    `, legacy)
    await expectLock(`
      INSERT INTO manju_domain.asset_version_profiles
        (project_id, asset_id, asset_version_id, asset_type, details)
      VALUES ($1, $2, $3, 'character', '{"appearance":"late"}'::jsonb)
    `, legacy)
    await expectLock(`
      INSERT INTO manju_domain.asset_media_links (project_id, asset_id, asset_version_id, media_id, ordinal)
      VALUES ($1, $2, $3, $4, 1)
    `, [...legacy, extraId])
  } finally {
    try {
      await connection.query('ROLLBACK')
    } finally {
      connection.release()
    }
  }
}

async function verifyApprovalRows(projectId, assetId, ownerId, first, second) {
  const scope = [projectId, assetId]
  const { rows: approvals } = await pool.query(`
    SELECT asset_version_id, approved_by, approved_at, origin
    FROM manju_domain.asset_approvals WHERE (project_id, asset_id) = ($1, $2)
  `, scope)
  assert.equal(approvals.length, 2)
  for (const version of [first, second]) {
    assert.deepEqual(approvals.find(row => row.asset_version_id === version.id), {
      asset_version_id: version.id, approved_by: ownerId, approved_at: new Date(version.approvedAt), origin: 'human',
    })
  }
  const { rows: selections } = await pool.query(`
    SELECT asset_version_id FROM manju_domain.asset_selections WHERE (project_id, asset_id) = ($1, $2)
  `, scope)
  assert.deepEqual(selections, [{ asset_version_id: first.id }])
}

try {
  const owner = await register('资产锁定验收甲')
  const outsider = await register('资产锁定验收乙')
  const { id: projectId } = await json('/projects', 201, owner.session, { title: '镜头资产版本锁定验收' })
  const foreign = await json('/projects', 201, outsider.session, { title: '独立账号资产验收' })
  const path = `/projects/${projectId}`
  const front = await upload(path, owner.session, '旧版正面.png')
  const linked = await upload(path, owner.session, '旧版细节.png')
  const extra = await upload(path, owner.session, '新版正面.png')
  const profile = {
    type: 'character', appearance: '藏蓝风衣、卷起袖口', physique: '身形清瘦', identifyingFeatures: '录音机🎙️',
    referenceViews: [{ mediaId: front.id, view: 'front' }],
  }
  const created = await json(`${path}/assets`, 201, owner.session, {
    type: 'character', name: '林夏', description: '旧版人物外观', mediaIds: [front.id, linked.id], profile,
  })
  const [asset] = created.assets
  const sameProjectOther = (await json(`${path}/assets`, 201, owner.session, {
    type: 'character', name: '同项目另一角色', description: '无资料版本',
  })).assets.at(-1)
  const foreignAsset = (await json(`/projects/${foreign.id}/assets`, 201, outsider.session, {
    type: 'character', name: '跨账号角色', description: '独立项目',
  })).assets.at(-1)
  const assetPath = `${path}/assets/${asset.id}`
  const approve = `${assetPath}/approve`
  const select = `${assetPath}/selection`
  const draftVersionId = asset.versions[0].id
  const preApproval = await json(path, 200, owner.session)
  for (const versionId of [sameProjectOther.versions[0].id, foreignAsset.versions[0].id, randomUUID()]) {
    await json(select, 404, owner.session, { versionId })
  }
  await json(select, 404, outsider.session, { versionId: draftVersionId })
  await json(select, 422, owner.session, { versionId: draftVersionId })
  assert.deepEqual(await json(path, 200, owner.session), preApproval, 'Denied selections must not mutate the project.')

  const approved = await json(approve, 200, owner.session, { versionId: draftVersionId })
  const lockedFirst = getAsset(approved, asset.id).versions[0]
  assert.equal(getAsset(approved, asset.id).approvedVersionId, lockedFirst.id)
  assert(lockedFirst.approvedAt)
  assert.deepEqual(lockedFirst.profile, profile)
  assert.deepEqual(lockedFirst.mediaIds, [front.id, linked.id])
  assert.deepEqual(await json(approve, 200, owner.session, { versionId: lockedFirst.id }), approved)
  assert.deepEqual(await json(select, 200, owner.session, { versionId: lockedFirst.id }), approved)
  if (pool) await verifyLockedVersion(projectId, asset.id, lockedFirst.id, front.id, linked.id, extra.id, sameProjectOther)

  const imported = await json(`${path}/script`, 201, owner.session, { mode: 'import', text: originalText, localOnly: true })
  const [script] = imported.versions
  await json(`${path}/script/approve`, 200, owner.session, { versionId: script.id })
  const storyboard = await json(`${path}/shots/from-script`, 200, owner.session, { versionId: script.id })
  const [shot] = storyboard.shots
  const shotPath = `${path}/shots/${shot.id}`
  const bindings = [{ assetId: asset.id, versionId: lockedFirst.id, direction: '保留袖口样式' }]
  const { title, description, composition, seconds, aspect } = shot
  const shotBody = { title, description, composition, seconds, aspect, bindings }
  await json(shotPath, 200, owner.session, shotBody, 'PATCH')
  const previewed = await json(`${shotPath}/preview`, 200, owner.session, { taskId: randomUUID() })
  const [preview] = previewed.shotPreviews
  const previewPath = `${shotPath}/preview/${preview.id}`
  const beforeBytes = await previewBytes(previewPath, owner.session)
  assert.equal(createHash('sha256').update(beforeBytes).digest('hex'), preview.sha256)
  const compiled = await json(`${shotPath}/manifests`, 200, owner.session, {})
  const [firstManifest] = compiled.manifests
  assert.deepEqual(firstManifest.shot.bindings, bindings)
  assert.deepEqual(firstManifest.assets[0].version, lockedFirst)
  assert.deepEqual(firstManifest.assets[0].media.map(item => item.id), lockedFirst.mediaIds)

  const newProfile = { ...profile, appearance: '白色雨衣', referenceViews: [{ mediaId: extra.id, view: 'side' }] }
  const revised = await json(`${assetPath}/versions`, 201, owner.session, {
    description: '新版人物外观', mediaIds: [extra.id], profile: newProfile,
  })
  const newVersionId = getAsset(revised, asset.id).versions[1].id
  await json(select, 422, owner.session, { versionId: newVersionId })
  const approvedSecond = await json(approve, 200, owner.session, { versionId: newVersionId })
  const secondAsset = getAsset(approvedSecond, asset.id)
  const lockedSecond = secondAsset.versions[1]
  assert(lockedSecond.approvedAt)
  assert.deepEqual(secondAsset.versions[0], lockedFirst)
  assert.deepEqual(lockedSecond.profile, newProfile)
  assert.deepEqual(lockedSecond.mediaIds, [extra.id])
  assert.equal(secondAsset.approvedVersionId, lockedSecond.id)
  assert.deepEqual(approvedSecond.manifests, [firstManifest])
  assert.deepEqual(await json(`${shotPath}/manifests`, 200, owner.session, {}), approvedSecond)

  const rollbacks = await Promise.all([1, 2].map(() => json(select, 200, owner.session, { versionId: lockedFirst.id })))
  assert.deepEqual(rollbacks[0], rollbacks[1], 'Concurrent requests should switch the selected version once.')
  const [rolledBack] = rollbacks
  const finalAsset = getAsset(rolledBack, asset.id)
  assert.equal(finalAsset.approvedVersionId, lockedFirst.id)
  assert.deepEqual(finalAsset.versions, [lockedFirst, lockedSecond])
  assert.deepEqual(rolledBack.shots, compiled.shots)
  assert.deepEqual(rolledBack.manifests, [firstManifest])
  assert.deepEqual(rolledBack.shotPreviews, [preview])
  assert.deepEqual(await previewBytes(previewPath, owner.session), beforeBytes)
  assert.deepEqual(await json(`${shotPath}/manifests`, 200, owner.session, {}), rolledBack)

  await json(shotPath, 200, owner.session, { ...shotBody, composition: '从窗外缓慢推近' }, 'PATCH')
  const compiledAgain = await json(`${shotPath}/manifests`, 200, owner.session, {})
  const [savedFirst, freshManifest] = compiledAgain.manifests
  assert.equal(compiledAgain.manifests.length, 2)
  assert.deepEqual(savedFirst, firstManifest)
  assert.notEqual(freshManifest.hash, firstManifest.hash)
  assert.deepEqual(freshManifest.source, firstManifest.source)
  assert.deepEqual(freshManifest.assets, firstManifest.assets)
  assert.deepEqual(freshManifest.shot.bindings, bindings)
  assert.deepEqual(compiledAgain.shotPreviews, [preview])
  assert.deepEqual(await previewBytes(previewPath, owner.session), beforeBytes)
  if (pool) await verifyApprovalRows(projectId, asset.id, owner.id, lockedFirst, lockedSecond)

  console.log(`ASSET-03 PASS: immutable approvals, idempotent approved rollback, exact manifest and preview history${pool ? ', SQL payload locks' : ''}.`)
} finally {
  await pool?.end()
}
