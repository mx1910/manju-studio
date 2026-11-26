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

const scriptText = [
  '第1场：旧站台', '林夏：车票在这里吗？🚉', '',
  '第2场：候车棚', '动作：林夏把湿车票🎫放到窗边。', '林夏：等它干了我们再走。', '',
  '第3场：出口', '动作：天色渐暗。', '',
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
    email: `shot-management-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

async function fixture(title, text, session) {
  const { id } = await json('/projects', 201, session, { title })
  const path = `/projects/${id}`
  const imported = await json(`${path}/script`, 201, session, { mode: 'import', text, localOnly: true })
  return { id, path, version: imported.versions[0] }
}

function activeIds(project, versionId) {
  return project.shots.filter(shot => shot.scriptVersionId === versionId && !shot.archivedAt).map(shot => shot.id)
}

function findShot(project, shotId) {
  const shot = project.shots.find(item => item.id === shotId)
  assert(shot, 'Shot must remain in the project history.')
  return shot
}

function reorder(path, versionId, previousShotIds, shotIds, session, status = 200) {
  return json(`${path}/shots/order`, status, session, { versionId, previousShotIds, shotIds }, 'PATCH')
}

function patchShot(path, shot, session, status, changes) {
  const { title, description, composition, seconds, aspect, bindings } = shot
  return json(`${path}/shots/${shot.id}`, status, session, { title, description, composition, seconds, aspect, bindings, ...changes }, 'PATCH')
}

async function readImage(path, session) {
  const response = await request(path, session)
  assert.equal(response.status, 200)
  return Buffer.from(await response.arrayBuffer())
}

async function verifyPersistence(projectId, ownerId, shot, approval, storedManifest, preview) {
  const scope = [projectId, shot.id]
  const { rows: identities } = await pool.query(`
    SELECT origin, archived_at FROM manju_domain.shots
    WHERE (project_id, episode_id, id) = ($1, $1, $2)
  `, scope)
  assert.deepEqual(identities, [{ origin: 'manual', archived_at: null }])
  const { rows: revisions } = await pool.query(`
    SELECT script_version_id, scene_id, source_start, source_end
    FROM manju_domain.shot_revisions
    WHERE (project_id, episode_id, shot_id) = ($1, $1, $2) ORDER BY revision
  `, scope)
  assert.equal(revisions.length, 2, 'Ordering and archive transitions must not create payload revisions.')
  for (const revision of revisions) assert.deepEqual(revision, {
    script_version_id: approval.id, scene_id: shot.sceneId, source_start: shot.sourceRange.start, source_end: shot.sourceRange.end,
  })
  const { rows: manifests } = await pool.query(`
    SELECT id, snapshot, sha256 FROM manju_domain.generation_manifests
    WHERE (project_id, episode_id, shot_id) = ($1, $1, $2)
  `, scope)
  assert.deepEqual(manifests, [{ id: storedManifest.id, snapshot: storedManifest, sha256: storedManifest.hash }])
  const { rows: previews } = await pool.query(`
    SELECT id, sha256 FROM public.shot_previews WHERE (project_id, shot_id) = ($1, $2)
  `, scope)
  assert.deepEqual(previews, [{ id: preview.id, sha256: preview.sha256 }])
  const { rows: audits } = await pool.query(`
    SELECT account_id, action, facts FROM manju_domain.audit_events
    WHERE (project_id, subject_id) = ($1, $2) AND action IN ('shot.created', 'shot.archived', 'shot.restored')
    ORDER BY occurred_at
  `, scope)
  assert.deepEqual(audits, [
    { account_id: ownerId, action: 'shot.created', facts: { scriptVersionId: approval.id, sceneId: shot.sceneId } },
    { account_id: ownerId, action: 'shot.archived', facts: {} },
    { account_id: ownerId, action: 'shot.restored', facts: {} },
  ])
}

try {
  const owner = await register('镜头管理验收甲')
  const outsider = await register('镜头管理验收乙')
  const { id: projectId, path, version } = await fixture('导演工作室镜头管理验收', scriptText, owner.session)
  const foreign = await fixture('跨项目镜头验收', '第1场：远处\r\n动作：车灯照亮大厅。', outsider.session)
  await json(`${foreign.path}/script/approve`, 200, outsider.session, { versionId: foreign.version.id })
  const [foreignShot] = (await json(`${foreign.path}/shots/from-script`, 200, outsider.session, { versionId: foreign.version.id })).shots
  const scene = version.scenes[1]
  const manualInput = { versionId: version.id, sceneId: scene.id, title: '  窗边补镜  ' }
  await json(`${path}/shots`, 409, owner.session, manualInput)
  await json(`${path}/shots`, 404, outsider.session, manualInput)
  await json(`${path}/script/approve`, 200, owner.session, { versionId: version.id })
  for (const sceneId of [randomUUID(), foreign.version.scenes[0].id]) {
    await json(`${path}/shots`, 404, owner.session, { ...manualInput, sceneId })
  }
  const added = await json(`${path}/shots`, 201, owner.session, manualInput)
  assert.equal(added.shots.length, 1)
  const [manual] = added.shots
  assert.equal(manual.origin, 'manual')
  assert.equal(manual.title, '窗边补镜')
  assert.equal(manual.seconds, 6)
  assert.equal(manual.aspect, '9:16')
  assert.equal(manual.sceneId, scene.id)
  assert.equal(manual.scriptVersionId, version.id)
  assert.deepEqual(manual.sourceRange, { start: scene.start, end: scene.end })
  assert.equal(version.text.slice(manual.sourceRange.start, manual.sourceRange.end), scene.text)
  assert(!Object.hasOwn(manual, 'archivedAt'))

  const planned = await json(`${path}/shots/from-script`, 200, owner.session, { versionId: version.id })
  assert.equal(planned.shots.length, version.scenes.length + 1)
  const generated = planned.shots.filter(shot => shot.id !== manual.id)
  assert(generated.every(shot => shot.origin !== 'manual'))
  assert.deepEqual(generated.map(shot => shot.sceneId), version.scenes.map(item => item.id))
  assert.notEqual(generated.find(shot => shot.sceneId === scene.id).id, manual.id)
  assert.deepEqual(findShot(planned, manual.id), manual)
  assert.deepEqual(await json(`${path}/shots/from-script`, 200, owner.session, { versionId: version.id }), planned)

  const withAsset = await json(`${path}/assets`, 201, owner.session, {
    type: 'character', name: '林夏', description: '站台外观',
  })
  const [asset] = withAsset.assets
  const assetPath = `${path}/assets/${asset.id}`
  const [oldAssetVersion] = asset.versions
  await json(`${assetPath}/approve`, 200, owner.session, { versionId: oldAssetVersion.id })
  const bindings = [{ assetId: asset.id, versionId: oldAssetVersion.id, direction: '保留人物手部动作' }]
  await patchShot(path, manual, owner.session, 200, { bindings, composition: '逆光窗边，慢慢推近' })
  await patchShot(path, generated[0], owner.session, 200, { bindings })
  const manualPath = `${path}/shots/${manual.id}`
  const compiled = await json(`${manualPath}/manifests`, 200, owner.session, {})
  const [manifest] = compiled.manifests
  assert.deepEqual(manifest.shot, findShot(compiled, manual.id))
  assert.equal(manifest.source.text, scene.text)
  assert.deepEqual(manifest.shot.bindings, bindings)
  const previewed = await json(`${manualPath}/preview`, 200, owner.session, { taskId: randomUUID() })
  const [preview] = previewed.shotPreviews
  const imagePath = `${manualPath}/preview/${preview.id}`
  const image = await readImage(imagePath, owner.session)
  assert.equal(createHash('sha256').update(image).digest('hex'), preview.sha256)

  const previousIds = activeIds(previewed, version.id)
  const desired = [generated[1].id, manual.id, generated[2].id, generated[0].id]
  await reorder(path, version.id, previousIds, desired, outsider.session, 404)
  await reorder(path, version.id, previousIds, [foreignShot.id, ...desired.slice(1)], owner.session, 404)
  await reorder(path, version.id, previousIds, desired.slice(0, -1), owner.session, 409)
  await reorder(path, version.id, previousIds, [desired[0], desired[0].toUpperCase(), ...desired.slice(2)], owner.session, 400)
  assert.deepEqual(await json(path, 200, owner.session), previewed)

  const orderResponses = await Promise.all([1, 2].map(() => reorder(path, version.id, previousIds, desired, owner.session)))
  assert.deepEqual(orderResponses[0], orderResponses[1])
  const [ordered] = orderResponses
  assert.equal(ordered.revision, previewed.revision + 1)
  assert.deepEqual(activeIds(ordered, version.id), desired)
  for (const shot of ordered.shots) assert.deepEqual(shot, findShot(previewed, shot.id))
  assert.deepEqual(ordered.manifests, [manifest])
  assert.deepEqual(ordered.shotPreviews, [preview])
  await reorder(path, version.id, previousIds, [...desired.slice(1), desired[0]], owner.session, 409)
  assert.deepEqual(await reorder(path, version.id, previousIds, desired, owner.session), ordered)

  const archive = `${manualPath}/archive`
  await json(archive, 404, outsider.session, { archived: true })
  const archived = await json(archive, 200, owner.session, { archived: true })
  const { archivedAt, ...archivedPayload } = findShot(archived, manual.id)
  assert.equal(new Date(archivedAt).toISOString(), archivedAt)
  assert.deepEqual(archivedPayload, findShot(ordered, manual.id))
  assert.deepEqual(activeIds(archived, version.id), desired.filter(id => id !== manual.id))
  assert.deepEqual(archived.manifests, [manifest])
  assert.deepEqual(archived.shotPreviews, [preview])
  assert.deepEqual(await json(archive, 200, owner.session, { archived: true }), archived)
  assert.deepEqual(await readImage(imagePath, owner.session), image)

  const withNewAsset = await json(`${assetPath}/versions`, 201, owner.session, { description: '备用外观' })
  const newAssetVersion = withNewAsset.assets.find(item => item.id === asset.id).versions.at(-1)
  const archiveBaseline = await json(`${assetPath}/approve`, 200, owner.session, { versionId: newAssetVersion.id })
  await patchShot(path, findShot(archived, manual.id), owner.session, 409, { composition: '归档后不可编辑' })
  await json(`${manualPath}/manifests`, 409, owner.session, {})
  await json(`${manualPath}/preview`, 409, owner.session, { taskId: randomUUID() })
  await json(`${assetPath}/references/upgrade`, 409, owner.session, {
    targetVersionId: newAssetVersion.id,
    items: [generated[0].id, manual.id].map(shotId => ({ shotId, fromVersionId: oldAssetVersion.id })),
  })
  const activeAfterArchive = activeIds(archived, version.id)
  await reorder(path, version.id, activeAfterArchive, desired, owner.session, 404)
  assert.deepEqual(await json(path, 200, owner.session), archiveBaseline, 'Denied operations must not persist a partial edit.')
  const changedActive = [...activeAfterArchive].reverse()
  const activeReordered = await reorder(path, version.id, activeAfterArchive, changedActive, owner.session)
  assert.deepEqual(activeIds(activeReordered, version.id), changedActive)
  assert.deepEqual(findShot(activeReordered, manual.id), findShot(archiveBaseline, manual.id))

  await json(archive, 404, outsider.session, { archived: false })
  const restored = await json(archive, 200, owner.session, { archived: false })
  assert(!Object.hasOwn(findShot(restored, manual.id), 'archivedAt'))
  assert.deepEqual(findShot(restored, manual.id), findShot(ordered, manual.id))
  assert(activeIds(restored, version.id).includes(manual.id))
  assert.deepEqual(activeIds(restored, version.id).filter(id => id !== manual.id), changedActive)
  assert.deepEqual(await json(archive, 200, owner.session, { archived: false }), restored)
  assert.deepEqual(await json(`${manualPath}/manifests`, 200, owner.session, {}), restored)
  assert.deepEqual(await readImage(imagePath, owner.session), image)
  assert.deepEqual(restored.manifests, [manifest])
  assert.deepEqual(restored.shotPreviews, [preview])

  const plannedArchive = `${path}/shots/${generated[2].id}/archive`
  const plannedArchived = await json(plannedArchive, 200, owner.session, { archived: true })
  assert(!activeIds(plannedArchived, version.id).includes(generated[2].id))
  assert.deepEqual(await json(`${path}/shots/from-script`, 200, owner.session, { versionId: version.id }), plannedArchived)
  const fullFirstGroup = await json(plannedArchive, 200, owner.session, { archived: false })

  const edited = await json(`${path}/script/versions`, 201, owner.session, {
    baseVersionId: version.id, text: scriptText.replace('等它干了', '等天亮'),
  })
  const second = edited.versions.at(-1)
  await json(`${path}/shots`, 409, owner.session, { versionId: second.id, sceneId: second.scenes[0].id, title: '尚未批准' })
  await json(`${path}/script/approve`, 200, owner.session, { versionId: second.id })
  await json(`${path}/shots`, 409, owner.session, manualInput)
  await json(`${path}/shots`, 404, owner.session, { ...manualInput, versionId: second.id })
  const versionTwo = await json(`${path}/shots/from-script`, 200, owner.session, { versionId: second.id })
  const secondGroup = activeIds(versionTwo, second.id)
  const firstGroup = activeIds(fullFirstGroup, version.id)
  assert.equal(secondGroup.length, second.scenes.length)
  assert.deepEqual(activeIds(versionTwo, version.id), firstGroup)
  await reorder(path, second.id, secondGroup, [manual.id, ...secondGroup.slice(1)], owner.session, 404)
  const historic = await reorder(path, version.id, firstGroup, [...firstGroup].reverse(), owner.session)
  assert.deepEqual(activeIds(historic, version.id), [...firstGroup].reverse())
  assert.deepEqual(activeIds(historic, second.id), secondGroup)
  assert.deepEqual(historic.manifests, [manifest])
  assert.deepEqual(historic.shotPreviews, [preview])

  if (pool) await verifyPersistence(projectId, owner.id, manual, version, manifest, preview)
  console.log(`SHOT-01 PASS: manual and planned shots, exact source, scoped stale-order guards, archive/restore, preserved history${pool ? ', exact durable payload revisions' : ''}.`)
} finally {
  await pool?.end()
}
