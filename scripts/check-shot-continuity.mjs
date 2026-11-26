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

const script = [
  '第1场：车站外', '动作：许青拾起一把湿钥匙。🔑', '',
  '第2场：旧站台', '许青：钥匙在这里。', '周远：先等一等。', '陈静：我去打开储物柜。', '',
].join('\r\n')
const diagnosticCodes = ['character_missing', 'location_missing', 'costume_mismatch', 'prop_holder_mismatch']

function request(path, session, body, method = body === undefined ? 'GET' : 'POST') {
  return fetch(new URL('/api' + path, origin), {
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
  assert.equal(response.status, status, (method ?? (body === undefined ? 'GET' : 'POST')) + ' ' + path)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, {
    email: 'shot-continuity-check-' + randomUUID() + '@example.com', password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

async function createAsset(path, session, type, name, details = {}) {
  const project = await json(path + '/assets', 201, session, { type, name, description: name, ...details })
  const asset = project.assets.at(-1)
  await json(path + '/assets/' + asset.id + '/approve', 200, session, { versionId: asset.versions[0].id })
  return asset
}

function attach(asset, details = {}) {
  return { assetId: asset.id, versionId: asset.versions[0].id, direction: '', ...details }
}

function verifyReview(review, shotId, manifestId) {
  assert.equal(review.shotId, shotId)
  assert.equal(review.manifestId, manifestId)
  assert(Array.isArray(review.rules))
  assert(Array.isArray(review.issues))
  for (const { code, severity, message } of review.rules) {
    assert(typeof code === 'string' && code.length > 0)
    assert(['warning', 'error'].includes(severity))
    assert(typeof message === 'string' && message.length > 0)
  }
}

async function verifyPersistence(projectId, shotId, first, second) {
  const { rows: issues } = await pool.query(
    'SELECT id, manifest_id, category, severity, description, created_at FROM manju_domain.shot_review_issues '
    + 'WHERE (project_id, episode_id, shot_id) = ($1, $1, $2)',
    [projectId, shotId],
  )
  assert.equal(issues.length, 2)
  for (const { manifestId, issues: [item] } of [first, second]) {
    const row = issues.find(issue => issue.id === item.id)
    assert(row, 'Expected one persisted issue per distinct request.')
    assert.equal(row.manifest_id, manifestId)
    assert.equal(row.category, item.category)
    assert.equal(row.severity, item.severity)
    assert.equal(row.description, item.description)
    assert.equal(row.created_at.toISOString(), item.createdAt)
  }
  const { rows: statuses } = await pool.query(
    'SELECT issue_id, revision, status FROM manju_domain.shot_review_issue_status '
    + 'WHERE (project_id, episode_id, shot_id) = ($1, $1, $2) ORDER BY revision',
    [projectId, shotId],
  )
  assert.deepEqual(statuses.filter(row => row.issue_id === first.issues[0].id), [
    { issue_id: first.issues[0].id, revision: 1, status: 'resolved' },
    { issue_id: first.issues[0].id, revision: 2, status: 'open' },
  ])
  assert.deepEqual(statuses.filter(row => row.issue_id === second.issues[0].id), [])
}

try {
  const owner = await register('连续性验收甲')
  const outsider = await register('连续性验收乙')
  const { id: projectId } = await json('/projects', 201, owner, { title: '镜头连续性验收' })
  const path = '/projects/' + projectId
  const imported = await json(path + '/script', 201, owner, { mode: 'import', text: script, localOnly: true })
  const [version] = imported.versions
  const [firstScene, scene] = version.scenes
  assert(scene)
  await json(path + '/script/approve', 200, owner, { versionId: version.id })
  const board = await json(path + '/shots/from-script', 200, owner, { versionId: version.id })
  const shot = board.shots.find(({ sceneId }) => sceneId === scene.id)
  const otherShot = board.shots.find(({ sceneId }) => sceneId === firstScene.id)
  assert(shot && otherShot)
  const shotPath = path + '/shots/' + shot.id
  const otherShotPath = path + '/shots/' + otherShot.id
  const reviewPath = shotPath + '/review'
  const issuePath = reviewPath + '/issues'
  const reviewAt = (manifestId, status = 200, session = owner) =>
    json(reviewPath + '?manifestId=' + manifestId, status, session)
  const compile = async (target = shotPath) => (await json(target + '/manifests', 200, owner, {})).manifests.at(-1)

  const lead = await createAsset(path, owner, 'character', '许青')
  const partner = await createAsset(path, owner, 'character', '周远')
  const missingActor = await createAsset(path, owner, 'character', '陈静')
  const ticket = await createAsset(path, owner, 'prop', '湿钥匙')
  const platform = await createAsset(path, owner, 'location', '旧站台')
  const coat = await createAsset(path, owner, 'look', '雨衣', { characterId: lead.id })
  const newCoat = await json(path + '/assets/' + coat.id + '/versions', 201, owner, { description: '脱下雨衣后的灰外套' })
  const updatedLook = newCoat.assets.find(({ id }) => id === coat.id).versions.at(-1)
  await json(path + '/assets/' + coat.id + '/approve', 200, owner, { versionId: updatedLook.id })
  const event = (asset, kind, change) => json(path + '/story/events', 200, owner, {
    scriptVersionId: version.id, sceneId: firstScene.id, subjectAssetId: asset.id, requestId: randomUUID(), kind, change,
  })
  await event(lead, 'costume', { lookAssetId: coat.id, lookVersionId: updatedLook.id })
  await event(ticket, 'prop_holder', { holderCharacterId: partner.id })

  const { title, description, composition, seconds, aspect } = shot
  const patch = bindings => json(shotPath, 200, owner, { title, description, composition, seconds, aspect, bindings }, 'PATCH')
  await patch([
    attach(lead), attach(partner), attach(coat),
    attach(ticket, { constraints: { kind: 'prop', holderCharacterId: lead.id } }),
  ])
  const old = await compile()
  assert.deepEqual(old.stateSnapshot.state.costumes[lead.id], { lookAssetId: coat.id, lookVersionId: updatedLook.id })
  assert.equal(old.stateSnapshot.state.propHolders[ticket.id], partner.id)
  const originalReview = await reviewAt(old.id)
  verifyReview(originalReview, shot.id, old.id)
  assert.deepEqual(originalReview.issues, [])
  for (const code of diagnosticCodes) {
    assert(originalReview.rules.some(rule => rule.code === code), 'Expected rule code ' + code)
  }
  assert(!originalReview.rules.some(rule => /^(?:face|identity)_(?:matched|verified)$/u.test(rule.code)))
  assert.equal((await request(reviewPath + '?manifestId=' + old.id)).status, 401)
  await reviewAt(old.id, 404, outsider)
  await reviewAt(randomUUID(), 404)
  const otherManifest = await compile(otherShotPath)
  await reviewAt(otherManifest.id, 404)
  await json(otherShotPath + '/review?manifestId=' + old.id, 404, owner)

  const identityIssue = {
    manifestId: old.id, requestId: randomUUID(), category: 'identity', severity: 'warning',
    description: '请人工核对角色妆造和面部是否一致。🎬',
  }
  const [firstIssueReview, replayIssueReview] = await Promise.all([
    json(issuePath, 200, owner, identityIssue),
    json(issuePath, 200, owner, identityIssue),
  ])
  assert.deepEqual(firstIssueReview, replayIssueReview)
  assert.deepEqual(firstIssueReview.rules, originalReview.rules)
  assert.equal(firstIssueReview.issues.length, 1)
  const [issue] = firstIssueReview.issues
  assert.equal(issue.category, identityIssue.category)
  assert.equal(issue.severity, identityIssue.severity)
  assert.equal(issue.description, identityIssue.description)
  assert.equal(issue.status, 'open')
  assert.equal(issue.revision, 0)
  assert.equal(issue.resolvedAt, undefined)
  assert(Number.isFinite(Date.parse(issue.createdAt)))
  await json(issuePath, 409, owner, { ...identityIssue, description: '同一请求编号对应不同问题' })
  await json(issuePath, 404, outsider, identityIssue)
  await json(issuePath, 404, owner, { ...identityIssue, requestId: randomUUID(), manifestId: otherManifest.id })
  const resolve = (status, expectedRevision = 0, session = owner, expected = 200, target = issuePath + '/' + issue.id) =>
    json(target, expected, session, { status, expectedRevision }, 'PATCH')
  await resolve('resolved', 0, outsider, 404)
  await resolve('resolved', 0, owner, 404, otherShotPath + '/review/issues/' + issue.id)
  await resolve('ignored', 0, owner, 400)
  const resolved = await resolve('resolved')
  assert.equal(resolved.manifestId, old.id)
  assert.equal(resolved.issues[0].status, 'resolved')
  assert.equal(resolved.issues[0].revision, 1)
  assert(Number.isFinite(Date.parse(resolved.issues[0].resolvedAt)))
  assert.deepEqual(await resolve('resolved'), resolved)
  await resolve('open', 0, owner, 409)

  await event(ticket, 'prop_holder', { holderCharacterId: missingActor.id })
  await patch([
    attach(lead), attach(partner), attach(missingActor), attach(platform),
    attach(coat, { versionId: updatedLook.id }),
    attach(ticket, { constraints: { kind: 'prop', holderCharacterId: missingActor.id } }),
  ])
  const fixed = await compile()
  assert.notEqual(fixed.id, old.id)
  assert.notEqual(fixed.hash, old.hash)
  assert.equal(fixed.stateSnapshot.state.propHolders[ticket.id], missingActor.id)
  const fixedReview = await reviewAt(fixed.id)
  verifyReview(fixedReview, shot.id, fixed.id)
  assert.deepEqual(fixedReview.issues, [])
  assert(!fixedReview.rules.some(rule => diagnosticCodes.includes(rule.code)))
  assert.deepEqual(await reviewAt(old.id), resolved, 'New images or bindings must not recalculate an old manifest review.')
  await json(issuePath, 409, owner, { ...identityIssue, manifestId: fixed.id })
  const secondReview = await json(issuePath, 200, owner, {
    manifestId: fixed.id, requestId: randomUUID(), category: 'composition', severity: 'error', description: '请人工核对取景框。',
  })
  assert.equal(secondReview.issues.length, 1)
  assert.notEqual(secondReview.issues[0].id, issue.id)
  assert.deepEqual(await reviewAt(old.id), resolved)

  await json(shotPath + '/archive', 200, owner, { archived: true })
  assert.deepEqual(await reviewAt(old.id), resolved)
  assert.deepEqual(await reviewAt(fixed.id), secondReview)
  await resolve('open', 1, owner, 409)
  await json(issuePath, 409, owner, { ...identityIssue, requestId: randomUUID() })
  await json(shotPath + '/archive', 200, owner, { archived: false })
  const reopened = await resolve('open', 1)
  assert.equal(reopened.issues[0].id, issue.id)
  assert.equal(reopened.issues[0].status, 'open')
  assert.equal(reopened.issues[0].revision, 2)
  assert.equal(reopened.issues[0].resolvedAt, undefined)
  await resolve('resolved', 0, owner, 409)
  assert.deepEqual(reopened.rules, originalReview.rules)
  assert.deepEqual(await reviewAt(fixed.id), secondReview)
  const project = await json(path, 200, owner)
  assert.deepEqual(project.manifests.find(({ id }) => id === old.id), old)
  assert.deepEqual(project.manifests.find(({ id }) => id === fixed.id), fixed)

  if (pool) await verifyPersistence(projectId, shot.id, reopened, secondReview)
  console.log('SHOT-07 PASS: pinned continuity rules, manual review isolation, idempotent issue status, and archived history.')
} finally {
  await pool?.end()
}
