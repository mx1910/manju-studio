import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const serverUrl = process.argv[2] ?? ''
assert.match(serverUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/u,
  'Provide the disposable app origin as http://127.0.0.1:PORT.')
const origin = new URL(serverUrl)
const databaseUrl = process.env.MANJU_DATABASE_URL
let pool
if (databaseUrl) {
  const database = new URL(databaseUrl)
  assert(['postgresql:', 'postgres:'].includes(database.protocol) && database.hostname === '127.0.0.1'
    && database.port && /^\/[^/]+$/u.test(database.pathname) && !database.search && !database.hash,
  'Use an explicit PostgreSQL database name and port on 127.0.0.1 for validation.')
  pool = (await import('../server/db.ts')).pool
}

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
    email: `script-storyboard-check-${randomUUID()}@example.com`, password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected the disposable test account to have a session.')
  const { user } = await response.json()
  return { id: user.id, session: cookie.split(';', 1)[0] }
}

async function fixture(title, input, session) {
  const { id } = await json('/projects', 201, session, { title })
  const path = `/projects/${id}`
  const project = await json(`${path}/script`, 201, session, input)
  const [version] = project.versions
  assert.equal(project.source.text, input.text)
  assert.equal(project.approvedScriptId, null)
  assert.deepEqual(project.shots, [])
  return { path, project, version }
}

function checkRanges(version, shots, requireRange = true) {
  let previousEnd = 0
  assert.equal(new Set(shots.map(shot => shot.id)).size, shots.length)
  return shots.map(shot => {
    assert.equal(shot.scriptVersionId, version.id)
    const scene = version.scenes.find(item => item.id === shot.sceneId)
    assert(scene, 'Every shot needs the scene of its pinned script version.')
    if (requireRange) assert(shot.sourceRange, 'This shot needs an exact source range.')
    const { start, end } = shot.sourceRange ?? scene
    assert(Number.isInteger(start) && Number.isInteger(end))
    assert(start >= scene.start && end > start && end <= scene.end && start >= previousEnd,
      'Shot ranges must be nonempty, ordered, non-overlapping, and contained in the scene.')
    assert.notEqual(version.text.slice(start - 1, start + 1), '\r\n', 'Do not split a CRLF at the start.')
    assert.notEqual(version.text.slice(end - 1, end + 1), '\r\n', 'Do not split a CRLF at the end.')
    const text = version.text.slice(start, end)
    assert(text.trim())
    assert(!/[\uD800-\uDFFF]/u.test(text), 'Do not split an astral character.')
    assert(Number.isInteger(shot.seconds) && shot.seconds >= 1 && shot.seconds <= 120)
    previousEnd = end
    return { scene, start, end, text }
  })
}

function checkIdeaMarkers(version, shots) {
  assert.equal(shots.length, 9)
  const markers = [...version.text.matchAll(/^镜头：[0-9]{2}｜([1-9][0-9]*)秒[^\r\n]*$/gmu)]
  assert.equal(markers.length, shots.length)
  const ranges = checkRanges(version, shots)
  for (const [index, range] of ranges.entries()) {
    const marker = markers[index]
    assert(marker.index >= range.start && marker.index + marker[0].length <= range.end,
      'The corresponding marker must belong to this exact range.')
    assert.equal(shots[index].seconds, Number(marker[1]))
    assert.equal([...range.text.matchAll(/^镜头：/gmu)].length, 1)
  }
  assert.equal(shots.reduce((seconds, shot) => seconds + shot.seconds, 0), 60)
}

function checkManifest(manifest, projectId, version, shot) {
  const [range] = checkRanges(version, [shot])
  assert.deepEqual(manifest.shot, shot)
  assert.deepEqual(manifest.source, {
    scriptVersionId: version.id, sceneId: shot.sceneId, title: range.scene.title,
    text: range.text, start: range.start, end: range.end,
  })
  assert.equal(manifest.projectId, projectId)
  const { id, hash, createdAt, ...content } = manifest
  assert(id && createdAt)
  const canonical = JSON.stringify(content, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value)
  assert.equal(hash, createHash('sha256').update(canonical).digest('hex'))
}

async function verifyDatabase(projectId, firstVersion, nextVersion, shot, originalManifest, editedManifest, ownerId) {
  if (!pool) return
  const { rows: revisions } = await pool.query(`
    SELECT id, revision, script_version_id, scene_id, source_start, source_end
    FROM manju_domain.shot_revisions WHERE (project_id, episode_id, shot_id) = ($1, $1, $2)
    ORDER BY revision`, [projectId, shot.id])
  assert.deepEqual(revisions.map(({ revision, script_version_id, scene_id, source_start, source_end }) =>
    [revision, script_version_id, scene_id, source_start, source_end]), [1, 2].map(revision =>
    [revision, firstVersion.id, shot.sceneId, shot.sourceRange.start, shot.sourceRange.end]))
  const { rows: manifests } = await pool.query(`
    SELECT id, shot_revision_id, script_version_id, sha256, snapshot FROM manju_domain.generation_manifests
    WHERE (project_id, episode_id, shot_id) = ($1, $1, $2) ORDER BY ordinal`, [projectId, shot.id])
  assert.deepEqual(manifests, [originalManifest, editedManifest].map((manifest, index) => ({
    id: manifest.id, shot_revision_id: revisions[index].id, script_version_id: firstVersion.id,
    sha256: manifest.hash, snapshot: manifest,
  })))
  const { rows: audits } = await pool.query(`
    SELECT account_id, subject_id, facts FROM manju_domain.audit_events
    WHERE project_id = $1 AND action = 'storyboard.created' ORDER BY occurred_at`, [projectId])
  assert.deepEqual(audits, [firstVersion, nextVersion].map(({ id }) => ({
    account_id: ownerId, subject_id: id, facts: { shotCount: 9 },
  })))
}

try {
  const owner = await register('分镜关联验收甲')
  const outsider = await register('分镜关联验收乙')
  const idea = await fixture('一句话正式版与分镜', {
    mode: 'idea', text: '图书管理员整理旧书时看见书页里的纸燕动了。📚',
  }, owner.session)
  const { path, project, version } = idea
  const fromScript = `${path}/shots/from-script`
  const approve = `${path}/script/approve`
  await json(fromScript, 409, owner.session, { versionId: version.id })
  await json(fromScript, 404, outsider.session, { versionId: version.id })
  await json(approve, 404, outsider.session, { versionId: version.id })
  const approved = await json(approve, 200, owner.session, { versionId: version.id })
  assert.equal(approved.approvedScriptId, version.id)
  assert.deepEqual(approved.shots, [], 'Approving the script does not create shots by itself.')
  const submissions = await Promise.all([1, 2].map(() => json(fromScript, 200, owner.session, { versionId: version.id })))
  const [storyboard] = submissions
  assert.deepEqual(submissions[1], storyboard)
  assert.equal(storyboard.revision, approved.revision + 1)
  checkIdeaMarkers(version, storyboard.shots)
  assert.deepEqual(await json(fromScript, 200, owner.session, {}), storyboard)

  const shot = storyboard.shots[4]
  const shotPath = `${path}/shots/${shot.id}`
  const manifestPath = `${shotPath}/manifests`
  await json(manifestPath, 404, outsider.session, {})
  const compiled = await json(manifestPath, 200, owner.session, {})
  assert.equal(compiled.manifests.length, 1)
  const [originalManifest] = compiled.manifests
  checkManifest(originalManifest, project.id, version, shot)
  assert.deepEqual(await json(manifestPath, 200, owner.session, {}), compiled)

  const { title, seconds, aspect, bindings } = shot
  const updated = await json(shotPath, 200, owner.session,
    { title, description: '纸燕落在旧书边，镜头移向书脊。', composition: '缓慢推近', seconds, aspect, bindings }, 'PATCH')
  const editedShot = updated.shots.find(item => item.id === shot.id)
  assert.deepEqual(editedShot.sourceRange, shot.sourceRange)
  assert.deepEqual(updated.manifests, [originalManifest])
  const recompiled = await json(manifestPath, 200, owner.session, {})
  const [savedFirst, editedManifest] = recompiled.manifests
  assert.deepEqual(savedFirst, originalManifest)
  assert.notEqual(editedManifest.hash, originalManifest.hash)
  checkManifest(editedManifest, project.id, version, editedShot)
  assert.deepEqual(editedManifest.source, originalManifest.source)

  const changedText = `${version.text}\n动作：书页轻轻合上。🐦`
  const withDraft = await json(`${path}/script/versions`, 201, owner.session, { baseVersionId: version.id, text: changedText })
  const nextVersion = withDraft.versions.at(-1)
  assert.equal(nextVersion.text, changedText)
  assert.equal(withDraft.approvedScriptId, version.id)
  await json(fromScript, 409, owner.session, { versionId: nextVersion.id })
  const nextApproved = await json(approve, 200, owner.session, { versionId: nextVersion.id })
  assert.equal(nextApproved.approvedScriptId, nextVersion.id)
  assert.deepEqual(nextApproved.shots, recompiled.shots)
  assert.deepEqual(nextApproved.manifests, recompiled.manifests)
  await json(fromScript, 409, owner.session, { versionId: version.id })
  const newStoryboard = await json(fromScript, 200, owner.session, { versionId: nextVersion.id })
  assert.equal(newStoryboard.shots.length, 18)
  assert.deepEqual(newStoryboard.shots.filter(item => item.scriptVersionId === version.id), recompiled.shots)
  checkIdeaMarkers(nextVersion, newStoryboard.shots.filter(item => item.scriptVersionId === nextVersion.id))
  assert.deepEqual(newStoryboard.manifests, recompiled.manifests)
  assert.deepEqual(newStoryboard.source, project.source)
  assert.deepEqual(await json(manifestPath, 200, owner.session, {}), newStoryboard)
  await verifyDatabase(project.id, version, nextVersion, shot, originalManifest, editedManifest, owner.id)

  const outline = await fixture('五分钟单场大纲分镜', { mode: 'outline', durationSeconds: 300, localOnly: true,
    text: '地点：旧码头\r\n人物：林夏、乔叔\r\n林夏走到木箱旁。🧭\r\n乔叔说：“你把它留在这里。”\r\n林夏把木箱放回原处，退到桥下。' },
  owner.session)
  assert.equal(outline.version.scenes.length, 1)
  await json(`${outline.path}/script/approve`, 200, owner.session, { versionId: outline.version.id })
  const longBoard = await json(`${outline.path}/shots/from-script`, 200, owner.session, { versionId: outline.version.id })
  assert(longBoard.shots.length >= 3)
  checkRanges(outline.version, longBoard.shots)
  assert.equal(longBoard.shots.reduce((seconds, item) => seconds + item.seconds, 0), 300)
  await json(`${outline.path}/shots/${shot.id}/manifests`, 404, owner.session, {})

  const pasted = await fixture('三场粘贴原稿分镜', { mode: 'import', localOnly: true,
    text: '第1场：岸边\r\n林夏：风停了。🌊\r\n\r\n第2场：木桥\r\n乔叔：过桥吧。\r\n\r\n第3场：船舱\r\n林夏：我们明天见。\r\n' },
  owner.session)
  await json(`${pasted.path}/script/approve`, 200, owner.session, { versionId: pasted.version.id })
  const pastedBoard = await json(`${pasted.path}/shots/from-script`, 200, owner.session, {})
  assert.equal(pastedBoard.shots.length, 3)
  assert.deepEqual(pastedBoard.shots.map(item => item.sceneId), pasted.version.scenes.map(scene => scene.id))
  checkRanges(pasted.version, pastedBoard.shots, false)

  console.log('SCRIPT-06 PASS: approval and stale-version gates, nine exact markers, a 300-second outline, isolated pinned manifests, and concurrent storyboard idempotence.')
} finally {
  await pool?.end()
}
