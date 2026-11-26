import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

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
  ;({ pool } = await import('../server/db.ts'))
}

const fourScenes = [
  '第1场：旧站台', '动作：林夏沿着站台找票。🎫', '林夏：我再看看窗口。', '',
  '第2场：候车棚', '动作：林夏把票放进旧信封。', '',
  '第3场：出口', '动作：林夏在门边停下，抬头看路牌。', '',
  '第4场：广场', '动作：空镜扫过傍晚广场。', '',
].join('\r\n')

function request(path, session, body, method = body === undefined ? 'GET' : 'POST') {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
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
    email: `asset-impact-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

async function board(path, session, text) {
  const imported = await json(`${path}/script`, 201, session, { mode: 'import', text, localOnly: true })
  const [version] = imported.versions
  await json(`${path}/script/approve`, 200, session, { versionId: version.id })
  const project = await json(`${path}/shots/from-script`, 200, session, { versionId: version.id })
  return project.shots
}

function readAsset(project, assetId) {
  const asset = project.assets.find(item => item.id === assetId)
  assert(asset)
  return asset
}

async function previewBytes(path, session) {
  const response = await request(path, session)
  assert.equal(response.status, 200)
  return Buffer.from(await response.arrayBuffer())
}

async function verifyRows(projectId, ownerId, assetId, shotIds, originalVersionId, targetVersionId, selectedIds) {
  const { rows: audits } = await pool.query(`
    SELECT account_id, subject_id, facts FROM manju_domain.audit_events
    WHERE project_id = $1 AND action = 'asset.references_upgraded'
  `, [projectId])
  assert.deepEqual(audits, [{
    account_id: ownerId,
    subject_id: assetId,
    facts: { targetVersionId, shotIds: selectedIds },
  }])
  const { rows: bindings } = await pool.query(`
    SELECT binding.shot_id, binding.asset_version_id, revision.revision
    FROM manju_domain.shot_asset_bindings binding
    JOIN manju_domain.shot_revisions revision
      ON (revision.project_id, revision.episode_id, revision.shot_id, revision.id)
        = (binding.project_id, binding.episode_id, binding.shot_id, binding.shot_revision_id)
    WHERE (binding.project_id, binding.episode_id, binding.asset_id) = ($1, $1, $2)
    ORDER BY revision.revision
  `, [projectId, assetId])
  for (const [index, shotId] of shotIds.entries()) {
    const history = bindings.filter(item => item.shot_id === shotId)
    const versionIds = index === 3 ? [] : selectedIds.includes(shotId)
      ? [originalVersionId, targetVersionId] : [originalVersionId]
    assert.deepEqual(history.map(item => item.asset_version_id), versionIds)
    assert.deepEqual(history.map(item => item.revision), versionIds.map((_, versionIndex) => 2 + versionIndex))
  }
}

try {
  const owner = await register('资产影响范围验收甲')
  const outsider = await register('资产影响范围验收乙')
  const { id: projectId } = await json('/projects', 201, owner.session, { title: '资产引用批量升级验收' })
  const foreign = await json('/projects', 201, outsider.session, { title: '跨账号镜头验收' })
  const path = `/projects/${projectId}`
  const [foreignShot] = await board(`/projects/${foreign.id}`, outsider.session, '第1场：远处\r\n动作：车灯亮了。')
  const shots = await board(path, owner.session, fourScenes)
  assert.equal(shots.length, 4)

  const withCharacter = await json(`${path}/assets`, 201, owner.session, {
    type: 'character', name: '林夏', description: '藏蓝风衣',
    profile: { type: 'character', appearance: '藏蓝风衣', physique: '瘦高', identifyingFeatures: '卷起袖口', referenceViews: [] },
  })
  const [character] = withCharacter.assets
  const assetPath = `${path}/assets/${character.id}`
  const [original] = character.versions
  await json(`${assetPath}/approve`, 200, owner.session, { versionId: original.id })
  const withStyle = await json(`${path}/assets`, 201, owner.session, {
    type: 'style', name: '暮色画风', description: '保留暗部细线',
  })
  const style = withStyle.assets.at(-1)
  const [styleVersion] = style.versions
  await json(`${path}/assets/${style.id}/approve`, 200, owner.session, { versionId: styleVersion.id })

  for (const [index, shot] of shots.entries()) {
    const { title, description, composition, seconds, aspect } = shot
    const bindings = [{ assetId: style.id, versionId: styleVersion.id, direction: '保持景深与线条' }]
    if (index < 3) bindings.unshift({ assetId: character.id, versionId: original.id, direction: `延续动作 ${index + 1}` })
    const shotPath = `${path}/shots/${shot.id}`
    await json(shotPath, 200, owner.session, { title, description, composition, seconds, aspect, bindings }, 'PATCH')
    await json(`${shotPath}/manifests`, 200, owner.session, {})
    await json(`${shotPath}/preview`, 200, owner.session, { taskId: randomUUID() })
  }

  const withTarget = await json(`${assetPath}/versions`, 201, owner.session, {
    description: '白色雨衣',
    profile: { ...original.profile, appearance: '白色雨衣' },
  })
  const target = readAsset(withTarget, character.id).versions.at(-1)
  await json(`${assetPath}/approve`, 200, owner.session, { versionId: target.id })
  const withAlternate = await json(`${assetPath}/versions`, 201, owner.session, {
    description: '灰色披肩',
    profile: { ...original.profile, appearance: '灰色披肩' },
  })
  const alternate = readAsset(withAlternate, character.id).versions.at(-1)
  await json(`${assetPath}/approve`, 200, owner.session, { versionId: alternate.id })
  const before = await json(`${assetPath}/selection`, 200, owner.session, { versionId: target.id })
  assert.equal(readAsset(before, character.id).approvedVersionId, target.id)
  assert.equal(before.manifests.length, 4)
  assert.equal(before.shotPreviews.length, 4)
  const imageChecks = []
  for (const preview of before.shotPreviews) {
    const url = `${path}/shots/${preview.shotId}/preview/${preview.id}`
    const bytes = await previewBytes(url, owner.session)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), preview.sha256)
    imageChecks.push({ url, bytes })
  }

  const [first, second, third, unbound] = before.shots
  assert.equal(unbound.bindings.length, 1)
  assert.equal(unbound.bindings[0].assetId, style.id)
  const item = (shotId, fromVersionId = original.id) => ({ shotId, fromVersionId })
  const upgrade = `${assetPath}/references/upgrade`
  const requestBody = { targetVersionId: target.id, items: [item(first.id), item(third.id)] }

  await json(upgrade, 404, outsider.session, requestBody)
  await json(upgrade, 400, owner.session, { ...requestBody, items: [item(first.id), item(first.id.toUpperCase())] })
  await json(upgrade, 409, owner.session, { ...requestBody, targetVersionId: alternate.id })
  await json(upgrade, 409, owner.session, { ...requestBody, items: [item(first.id), item(second.id, alternate.id)] })
  await json(upgrade, 422, owner.session, { ...requestBody, items: [item(first.id), item(unbound.id)] })
  for (const badShotId of [foreignShot.id, randomUUID()]) {
    await json(upgrade, 404, owner.session, { ...requestBody, items: [item(first.id), item(badShotId)] })
  }
  assert.deepEqual(await json(path, 200, owner.session), before, 'A failed batch must leave the full project unchanged.')

  const selectedIds = [first.id, third.id]
  const outcomes = await Promise.all([1, 2].map(() => json(upgrade, 200, owner.session, requestBody)))
  assert.deepEqual(outcomes[0], outcomes[1], 'The same concurrent batch should upgrade once.')
  const [upgraded] = outcomes
  assert.equal(upgraded.revision, before.revision + 1)
  const expectedShots = before.shots.map(shot => selectedIds.includes(shot.id) ? {
    ...shot, bindings: shot.bindings.map(binding => binding.assetId === character.id
      ? { ...binding, versionId: target.id } : binding),
  } : shot)
  assert.deepEqual(upgraded.shots, expectedShots)
  assert.deepEqual(upgraded.assets, before.assets)
  assert.deepEqual(upgraded.manifests, before.manifests)
  assert.deepEqual(upgraded.shotPreviews, before.shotPreviews)
  assert.deepEqual(await json(upgrade, 200, owner.session, requestBody), upgraded)

  assert.deepEqual(await json(`${path}/shots/${second.id}/manifests`, 200, owner.session, {}), upgraded)
  const compiled = await json(`${path}/shots/${first.id}/manifests`, 200, owner.session, {})
  assert.equal(compiled.manifests.length, before.manifests.length + 1)
  assert.deepEqual(compiled.manifests.slice(0, -1), before.manifests)
  const fresh = compiled.manifests.at(-1)
  const previous = before.manifests.find(manifest => manifest.shot.id === first.id)
  assert.deepEqual(fresh.source, previous.source)
  assert.deepEqual(fresh.shot, expectedShots[0])
  assert.deepEqual(fresh.assets.find(asset => asset.id === style.id), previous.assets.find(asset => asset.id === style.id))
  const freshVersion = fresh.assets.find(asset => asset.id === character.id).version
  const lockedTarget = readAsset(before, character.id).versions.find(version => version.id === target.id)
  assert.deepEqual(freshVersion, lockedTarget)
  assert.notEqual(fresh.hash, previous.hash)
  assert.deepEqual(compiled.shotPreviews, before.shotPreviews)
  for (const { url, bytes } of imageChecks) assert.deepEqual(await previewBytes(url, owner.session), bytes)

  if (pool) await verifyRows(projectId, owner.id, character.id, before.shots.map(({ id }) => id), original.id, target.id, selectedIds)

  const archivePath = `${assetPath}/archive`
  await json(archivePath, 404, outsider.session, { archived: true })
  const archived = await json(archivePath, 200, owner.session, { archived: true })
  const { archivedAt, ...archivedAsset } = readAsset(archived, character.id)
  assert.equal(new Date(archivedAt).toISOString(), archivedAt)
  assert.deepEqual(archivedAsset, readAsset(compiled, character.id))
  assert.equal(archived.revision, compiled.revision + 1)
  assert.deepEqual(archived.shots, compiled.shots)
  assert.deepEqual(archived.manifests, compiled.manifests)
  assert.deepEqual(archived.shotPreviews, compiled.shotPreviews)
  assert.deepEqual(await json(archivePath, 200, owner.session, { archived: true }), archived)

  const targetBinding = { assetId: character.id, versionId: target.id, direction: '保留雨衣细节' }
  const patchBindings = (shot, bindings, status) => {
    const { title, description, composition, seconds, aspect } = shot
    return json(`${path}/shots/${shot.id}`, status, owner.session, { title, description, composition, seconds, aspect, bindings }, 'PATCH')
  }
  await patchBindings(unbound, [...unbound.bindings, targetBinding], 422)
  await patchBindings(second, second.bindings.map(binding => binding.assetId === character.id
    ? { ...binding, versionId: target.id } : binding), 422)
  await json(`${assetPath}/versions`, 409, owner.session, { description: '归档中不能追加版本' })
  await json(`${assetPath}/approve`, 409, owner.session, { versionId: alternate.id })
  await json(`${assetPath}/selection`, 409, owner.session, { versionId: alternate.id })
  await json(upgrade, 409, owner.session, { targetVersionId: target.id, items: [item(second.id)] })
  assert.deepEqual(await json(path, 200, owner.session), archived)
  for (const shotId of [first.id, second.id]) {
    assert.deepEqual(await json(`${path}/shots/${shotId}/manifests`, 200, owner.session, {}), archived)
  }
  for (const { url, bytes } of imageChecks) assert.deepEqual(await previewBytes(url, owner.session), bytes)

  await json(archivePath, 404, outsider.session, { archived: false })
  const restored = await json(archivePath, 200, owner.session, { archived: false })
  assert.equal(restored.revision, archived.revision + 1)
  assert(!Object.hasOwn(readAsset(restored, character.id), 'archivedAt'))
  assert.deepEqual(restored.assets, compiled.assets)
  assert.deepEqual(restored.shots, compiled.shots)
  assert.deepEqual(restored.manifests, compiled.manifests)
  assert.deepEqual(restored.shotPreviews, compiled.shotPreviews)
  assert.deepEqual(await json(archivePath, 200, owner.session, { archived: false }), restored)

  const rebound = await patchBindings(unbound, [...unbound.bindings, targetBinding], 200)
  assert.deepEqual(rebound.shots, restored.shots.map(shot => shot.id === unbound.id
    ? { ...shot, bindings: [...shot.bindings, targetBinding] } : shot))
  assert.deepEqual(rebound.manifests, restored.manifests)
  assert.deepEqual(rebound.shotPreviews, restored.shotPreviews)
  if (pool) {
    const { rows: archiveAudits } = await pool.query(`
      SELECT account_id, action, facts FROM manju_domain.audit_events
      WHERE (project_id, subject_id) = ($1, $2) AND action IN ('asset.archived', 'asset.restored')
      ORDER BY occurred_at
    `, [projectId, character.id])
    assert.deepEqual(archiveAudits, ['asset.archived', 'asset.restored'].map(action => ({
      account_id: owner.id, action, facts: {},
    })))
  }
  console.log(`ASSET-04 PASS: atomic scoped upgrades, archive and restore, unchanged manifests and previews, idempotent replay${pool ? ', exact audits and binding revisions' : ''}.`)
} finally {
  await pool?.end()
}
