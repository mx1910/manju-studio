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
  pool = (await import('../server/db.ts')).pool
}

const script = [
  '第1场：旧站台', '动作：林夏弯腰拣起湿票🎫，递给周远。', '周远：放在我这儿。', '',
  '第2场：出站口', '动作：两人走进傍晚的灯光。', '',
].join('\r\n')

function request(path, session, body, method = body === undefined ? 'GET' : 'POST') {
  return fetch(new URL(`/api${path}`, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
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
    email: `shot-blocking-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

function itemById(list, id) {
  const item = list.find(entry => entry.id === id)
  assert(item)
  return item
}

async function createAsset(path, session, type, name, extra = {}) {
  const project = await json(`${path}/assets`, 201, session, { type, name, description: name, ...extra })
  const asset = project.assets.at(-1)
  const result = await json(`${path}/assets/${asset.id}/approve`, 200, session, { versionId: asset.versions[0].id })
  return itemById(result.assets, asset.id)
}

function binding(asset, direction, constraints, localChange) {
  return {
    assetId: asset.id, versionId: asset.versions[0].id, direction,
    ...(constraints ? { constraints } : {}), ...(localChange ? { localChange } : {}),
  }
}

function patchBindings(path, session, shot, bindings, status = 200) {
  const { title, description, composition, seconds, aspect } = shot
  return json(`${path}/shots/${shot.id}`, status, session, { title, description, composition, seconds, aspect, bindings }, 'PATCH')
}

async function previewImage(path, session) {
  const response = await request(path, session)
  assert.equal(response.status, 200)
  return Buffer.from(await response.arrayBuffer())
}

function verifyManifest(manifest, shot, assets) {
  assert.deepEqual(manifest.shot, shot)
  assert.equal(manifest.assets.length, shot.bindings.length)
  for (const { assetId, versionId, direction, constraints, localChange } of shot.bindings) {
    const snapshot = itemById(manifest.assets, assetId)
    const version = itemById(itemById(assets, assetId).versions, versionId)
    assert.deepEqual(snapshot.version, version)
    assert.equal(snapshot.direction, direction)
    if (constraints) assert.deepEqual(snapshot.constraints, constraints)
    else assert(!Object.hasOwn(snapshot, 'constraints'))
    if (localChange) assert.equal(snapshot.localChange, localChange)
    else assert(!Object.hasOwn(snapshot, 'localChange'))
  }
}

async function verifyRevisions(projectId, shotId, previous, current) {
  const { rows: revisions } = await pool.query(`
    SELECT revision, id FROM manju_domain.shot_revisions
    WHERE (project_id, episode_id, shot_id) = ($1, $1, $2)
    ORDER BY revision
  `, [projectId, shotId])
  assert.deepEqual(revisions.map(({ revision }) => revision), [1, 2, 3])
  for (const [index, bindings] of [previous, current].entries()) {
    const { rows } = await pool.query(`
      SELECT asset_id, asset_version_id, direction, local_change, spatial_constraints, holder_character_id
      FROM manju_domain.shot_asset_bindings
      WHERE (project_id, episode_id, shot_id, shot_revision_id) = ($1, $1, $2, $3)
      ORDER BY ordinal
    `, [projectId, shotId, revisions[index + 1].id])
    assert.deepEqual(rows, bindings.map(({ assetId, versionId, direction, localChange, constraints }) => ({
      asset_id: assetId, asset_version_id: versionId, direction, local_change: localChange ?? null,
      spatial_constraints: constraints ?? null, holder_character_id: constraints?.holderCharacterId ?? null,
    })))
  }
  return revisions.at(-1).id
}

async function verifyDeferredHolderScope(projectId, shotId, revisionId, holderId) {
  const connection = await pool.connect()
  try {
    await connection.query('BEGIN')
    const removed = await connection.query(`
      DELETE FROM manju_domain.shot_asset_bindings
      WHERE (project_id, episode_id, shot_id, shot_revision_id, asset_id) = ($1, $1, $2, $3, $4)
    `, [projectId, shotId, revisionId, holderId])
    assert.equal(removed.rowCount, 1, 'The rollback-only probe must target the holder row of the disposable revision.')
    await assert.rejects(connection.query('SET CONSTRAINTS ALL IMMEDIATE'), {
      code: '23503', constraint: 'binding_holder_same_revision',
    })
  } finally {
    try {
      await connection.query('ROLLBACK')
    } finally {
      connection.release()
    }
  }
}

try {
  const owner = await register('站位验收甲')
  const outsider = await register('站位验收乙')
  const { id: projectId } = await json('/projects', 201, owner, { title: '人物站位与道具持有验收' })
  const { id: foreignId } = await json('/projects', 201, outsider, { title: '跨项目道具持有人验收' })
  const path = `/projects/${projectId}`
  const imported = await json(`${path}/script`, 201, owner, { mode: 'import', text: script, localOnly: true })
  const [version] = imported.versions
  await json(`${path}/script/approve`, 200, owner, { versionId: version.id })
  const storyboard = await json(`${path}/shots/from-script`, 200, owner, { versionId: version.id })
  const [shot, otherShot] = storyboard.shots
  assert(shot && otherShot)
  const shotPath = `${path}/shots/${shot.id}`
  const compile = `${shotPath}/manifests`

  const lead = await createAsset(path, owner, 'character', '林夏')
  const partner = await createAsset(path, owner, 'character', '周远')
  const absent = await createAsset(path, owner, 'character', '只在另一场登场')
  const foreignCharacter = await createAsset(`/projects/${foreignId}`, outsider, 'character', '外部角色')
  const room = await createAsset(path, owner, 'location', '旧站台')
  const ticket = await createAsset(path, owner, 'prop', '旧车票', { profile: {
    type: 'prop', shape: '长方形', scale: '手掌大小', state: '被雨打湿', holderCharacterId: lead.id, referenceViews: [],
  } })
  const recorder = await createAsset(path, owner, 'prop', '录音机')
  const box = await createAsset(path, owner, 'prop', '信箱')
  const before = await json(path, 200, owner)

  const firstBindings = [
    binding(ticket, '保留印章', { kind: 'prop', holderCharacterId: lead.id, position: 'left', state: '湿票折角向外' }, 'allowed'),
    binding(recorder, '拾音孔向外', { kind: 'prop', holderCharacterId: partner.id, position: 'right', state: '录音指示灯亮' }, 'locked'),
    binding(lead, '卷起袖口', { kind: 'character', position: 'left', depth: 'foreground', facing: 'right', size: 'large', action: '弯腰拾票🎫' }, 'allowed'),
    binding(partner, '雨衣收紧', { kind: 'character', position: 'right', depth: 'background', facing: 'left', size: 'small', action: '抬手接票' }, 'locked'),
    binding(box, '压住盖板', { kind: 'prop', position: 'center', state: '放在地上，无人持有' }),
    binding(room, '顶灯照向站台'),
  ]
  const replace = (list, asset, constraints) => list.map(item => item.assetId === asset.id ? { ...item, constraints } : item)

  for (const invalidHolder of [absent.id, foreignCharacter.id, room.id, randomUUID()]) {
    await patchBindings(path, owner, shot,
      replace(firstBindings, ticket, { ...firstBindings[0].constraints, holderCharacterId: invalidHolder }), 422)
  }
  await patchBindings(path, owner, shot, replace(firstBindings, ticket, { kind: 'character', position: 'center' }), 422)
  await patchBindings(path, owner, shot, replace(firstBindings, lead, { kind: 'prop', position: 'center' }), 422)
  await patchBindings(path, owner, shot, replace(firstBindings, room, { kind: 'character', position: 'center' }), 422)
  await patchBindings(path, owner, shot, replace(firstBindings, lead, { kind: 'character', facing: 'up' }), 400)
  await patchBindings(path, owner, shot, replace(firstBindings, ticket, { kind: 'prop', position: 'around' }), 400)
  await patchBindings(path, owner, shot, replace(firstBindings, ticket, { kind: 'prop', holderCharacterId: 'not-a-uuid' }), 400)
  await patchBindings(path, outsider, shot, firstBindings, 404)
  assert.deepEqual(await json(path, 200, owner), before, 'Invalid blocking edits must not persist any bindings.')

  const saved = await patchBindings(path, owner, shot, firstBindings)
  const savedShot = itemById(saved.shots, shot.id)
  assert.deepEqual(savedShot, { ...shot, bindings: firstBindings })
  assert.deepEqual(itemById(saved.shots, otherShot.id), otherShot)
  assert(!Object.hasOwn(savedShot.bindings.find(item => item.assetId === box.id).constraints, 'holderCharacterId'))
  const compiled = await json(compile, 200, owner, {})
  const [firstManifest] = compiled.manifests
  verifyManifest(firstManifest, savedShot, saved.assets)
  const { start, end } = shot.sourceRange
  assert.equal(firstManifest.source.text, version.text.slice(start, end))
  const previewed = await json(`${shotPath}/preview`, 200, owner, { taskId: randomUUID() })
  const [preview] = previewed.shotPreviews
  const previewPath = `${shotPath}/preview/${preview.id}`
  const image = await previewImage(previewPath, owner)
  assert.equal(createHash('sha256').update(image).digest('hex'), preview.sha256)

  await patchBindings(path, owner, savedShot, firstBindings.filter(item => item.assetId !== lead.id), 422)
  assert.deepEqual(await json(path, 200, owner), previewed, 'Removing a still-linked holder must be atomic.')

  const transferredTicket = { ...firstBindings[0].constraints, holderCharacterId: partner.id, position: 'right', state: '车票已递到周远手中' }
  const releasedRecorder = { kind: 'prop', position: 'center', state: '录音机放到长凳上' }
  let transferred = replace(firstBindings, ticket, transferredTicket)
  transferred = replace(transferred, recorder, releasedRecorder)
  transferred = replace(transferred, partner, { ...firstBindings[3].constraints, depth: 'midground', facing: 'camera', size: 'medium' })
  const moved = await patchBindings(path, owner, savedShot, transferred)
  const newShot = itemById(moved.shots, shot.id)
  assert.deepEqual(newShot, { ...savedShot, bindings: transferred })
  assert.deepEqual(itemById(moved.shots, otherShot.id), otherShot)
  assert.equal(itemById(moved.assets, ticket.id).versions[0].profile.holderCharacterId, lead.id,
    'Shot-level transfer must never rewrite the approved prop profile.')
  assert.deepEqual(moved.manifests, [firstManifest])
  assert.deepEqual(moved.shotPreviews, [preview])
  const recompiled = await json(compile, 200, owner, {})
  assert.equal(recompiled.manifests.length, 2)
  const [retained, secondManifest] = recompiled.manifests
  assert.deepEqual(retained, firstManifest)
  verifyManifest(secondManifest, newShot, moved.assets)
  assert.deepEqual(secondManifest.source, firstManifest.source)
  assert.notEqual(secondManifest.hash, firstManifest.hash)
  assert.deepEqual(itemById(firstManifest.assets, ticket.id).constraints, firstBindings[0].constraints)
  assert.deepEqual(itemById(secondManifest.assets, ticket.id).constraints, transferredTicket)

  const withArchivedActor = await json(`${path}/assets/${partner.id}/archive`, 200, owner, { archived: true })
  assert(itemById(withArchivedActor.assets, partner.id).archivedAt)
  assert.deepEqual(itemById(withArchivedActor.shots, shot.id), newShot)
  assert.deepEqual(await json(compile, 200, owner, {}), withArchivedActor)
  const archivePath = `${shotPath}/archive`
  const archived = await json(archivePath, 200, owner, { archived: true })
  const { archivedAt, ...archivedShot } = itemById(archived.shots, shot.id)
  assert(archivedAt)
  assert.deepEqual(archivedShot, newShot)
  await patchBindings(path, owner, newShot, firstBindings, 409)
  await json(compile, 409, owner, {})
  assert.deepEqual(archived.manifests, recompiled.manifests)
  assert.deepEqual(archived.shotPreviews, [preview])
  assert.deepEqual(await previewImage(previewPath, owner), image)
  const restored = await json(archivePath, 200, owner, { archived: false })
  assert.deepEqual(itemById(restored.shots, shot.id), newShot)
  assert.deepEqual(restored.manifests, recompiled.manifests)
  assert.deepEqual(await json(compile, 200, owner, {}), restored)

  if (pool) {
    const latest = await verifyRevisions(projectId, shot.id, firstBindings, transferred)
    await verifyDeferredHolderScope(projectId, shot.id, latest, partner.id)
    assert.deepEqual(await json(path, 200, owner), restored)
  }
  console.log(`SHOT-03 PASS: independent actor blocking, scoped prop holders and handoff, exact historical snapshots and archive behavior${pool ? ', JSONB and deferred revision scope' : ''}.`)
} finally {
  await pool?.end()
}
