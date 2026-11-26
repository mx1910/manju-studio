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
  '第1场：旧站台', '林夏：我的车票在这里。🎫', '',
  '第2场：检票口', '张远：请把票收好。', '',
  '第3场：车窗边', '动作：两人坐下，打开车窗。',
].join('\r\n')
const emptyState = { costumes: {}, propHolders: {}, positions: {}, environments: {}, notes: [] }

function request(path, session, body, method = body === undefined ? 'GET' : 'POST') {
  return fetch(new URL('/api' + path, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })
}

async function json(path, status, session, body, method) {
  const response = await request(path, session, body, method)
  assert.equal(response.status, status, (method ?? (body === undefined ? 'GET' : 'POST')) + ' ' + path)
  return response.json()
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, {
    email: 'world-state-check-' + randomUUID() + '@example.com', password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

async function createAsset(path, session, type, name, extra = {}) {
  const project = await json(path + '/assets', 201, session, { type, name, description: name, ...extra })
  return project.assets.at(-1)
}

function event(version, scene, asset, kind, change) {
  return { scriptVersionId: version.id, sceneId: scene.id, subjectAssetId: asset.id, requestId: randomUUID(), kind, change }
}

function checkSnapshot(snapshot, version, scene, appliedSequences, state) {
  assert.match(snapshot.id, /^[0-9a-f-]{36}$/u)
  assert.equal(snapshot.scriptVersionId, version.id)
  assert.equal(snapshot.sceneId, scene.id)
  assert.deepEqual(snapshot.appliedSequences, appliedSequences)
  assert.equal(snapshot.throughSequence, appliedSequences.at(-1) ?? null)
  assert.deepEqual(snapshot.state, state)
  assert.match(snapshot.sha256, /^[0-9a-f]{64}$/u)
}

async function verifyPersistence(projectId, version, confirmed, snapshots) {
  const { rows: events } = await pool.query(
    'SELECT sequence, request_id, kind, change FROM manju_domain.story_events '
    + 'WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2) ORDER BY sequence',
    [projectId, version.id],
  )
  assert.deepEqual(events, confirmed.map(({ requestId, kind, change }, index) => ({
    sequence: index + 1, request_id: requestId, kind, change,
  })))
  for (const snapshot of snapshots) {
    const { rows } = await pool.query(
      'SELECT scene_id, through_sequence, applied_sequences, state, sha256 FROM manju_domain.state_snapshots '
      + 'WHERE (project_id, episode_id, script_version_id, id) = ($1, $1, $2, $3)',
      [projectId, snapshot.scriptVersionId, snapshot.id],
    )
    assert.deepEqual(rows, [{
      scene_id: snapshot.sceneId, through_sequence: snapshot.throughSequence, applied_sequences: snapshot.appliedSequences,
      state: snapshot.state, sha256: snapshot.sha256,
    }])
  }
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await assert.rejects(
      client.query('UPDATE manju_domain.state_snapshots SET state = $3 WHERE (project_id, id) = ($1, $2)',
        [projectId, snapshots[0].id, { replaced: true }]),
      { code: '55000' },
    )
  } finally {
    try {
      await client.query('ROLLBACK')
    } finally {
      client.release()
    }
  }
}

try {
  const owner = await register('剧情状态验收甲')
  const outsider = await register('剧情状态验收乙')
  const { id: projectId } = await json('/projects', 201, owner, { title: '剧情状态验收' })
  const { id: foreignId } = await json('/projects', 201, outsider, { title: '跨项目剧情验收' })
  const path = '/projects/' + projectId
  const eventPath = path + '/story/events'
  const snapshotPath = path + '/story/snapshots'
  const initial = await json(path + '/script', 201, owner, { mode: 'import', text: script, localOnly: true })
  const [version] = initial.versions
  assert.equal(version.text, script)
  assert.equal(version.scenes.length, 3)
  const [first, second, third] = version.scenes
  const snapshotBody = (scene, pinned = version) => ({ versionId: pinned.id, sceneId: scene.id })
  const snapshotAt = (scene, pinned) => json(snapshotPath, 200, owner, snapshotBody(scene, pinned))
  const approve = (asset, versionId) => json(path + '/assets/' + asset.id + '/approve', 200, owner, { versionId })

  const lead = await createAsset(path, owner, 'character', '林夏')
  const partner = await createAsset(path, owner, 'character', '张远')
  const ticket = await createAsset(path, owner, 'prop', '湿车票')
  const station = await createAsset(path, owner, 'location', '旧站台')
  const coat = await createAsset(path, owner, 'look', '雨披', { characterId: lead.id })
  const foreign = await createAsset('/projects/' + foreignId, outsider, 'character', '外部角色')
  const laterHolder = event(version, third, ticket, 'prop_holder', { holderCharacterId: partner.id })
  await json(eventPath, 409, owner, laterHolder)
  await json(snapshotPath, 409, owner, snapshotBody(first))
  await json(eventPath, 401, undefined, laterHolder)
  await json(snapshotPath, 404, outsider, snapshotBody(first))
  await json(eventPath, 404, outsider, laterHolder)

  await json(path + '/script/approve', 200, owner, { versionId: version.id })
  await approve(coat, coat.versions[0].id)
  const newCoat = await json(path + '/assets/' + coat.id + '/versions', 201, owner, { description: '另一件待批准雨披' })
  const draftCoatVersion = newCoat.assets.find(asset => asset.id === coat.id).versions.at(-1)
  await json(eventPath, 422, owner, event(version, first, lead, 'costume', {
    lookAssetId: coat.id, lookVersionId: draftCoatVersion.id,
  }))
  await approve(coat, draftCoatVersion.id)
  await json(eventPath, 422, owner, event(version, first, partner, 'costume', {
    lookAssetId: coat.id, lookVersionId: coat.versions[0].id,
  }))
  await json(eventPath, 422, owner, event(version, first, lead, 'prop_holder', { holderCharacterId: partner.id }))
  await json(eventPath, 422, owner, event(version, first, ticket, 'prop_holder', { holderCharacterId: foreign.id }))
  await json(eventPath, 422, owner, event(version, first, ticket, 'prop_holder', { holderCharacterId: station.id }))
  await json(eventPath, 404, owner, { ...laterHolder, sceneId: randomUUID() })
  await json(eventPath, 404, owner, { ...laterHolder, scriptVersionId: randomUUID() })
  await json(eventPath, 404, owner, { ...laterHolder, subjectAssetId: foreign.id })
  await json(eventPath, 400, owner, event(version, first, lead, 'position', { position: 'up' }))
  await json(snapshotPath, 404, owner, { ...snapshotBody(first), versionId: randomUUID() })
  await json(snapshotPath, 404, owner, { ...snapshotBody(first), sceneId: randomUUID() })

  const snapshots = []
  const empty = await snapshotAt(first)
  snapshots.push(empty)
  checkSnapshot(empty, version, first, [], emptyState)
  assert.deepEqual(await snapshotAt(first), empty)

  const confirmed = [
    laterHolder,
    event(version, first, lead, 'costume', { lookAssetId: coat.id, lookVersionId: coat.versions[0].id }),
    event(version, first, ticket, 'prop_holder', { holderCharacterId: lead.id }),
    event(version, first, lead, 'position', { position: 'left', detail: '站在旧钟下' }),
    event(version, first, station, 'environment', { description: '天降小雨' }),
    event(version, first, ticket, 'note', { text: '车票上有水渍。' }),
  ]
  let project
  for (const [index, input] of confirmed.entries()) {
    project = await json(eventPath, 200, owner, input)
    const { requestId: _requestId, ...payload } = input
    assert.deepEqual(project.storyEvents.find(item => item.sequence === index + 1), { ...payload, sequence: index + 1 })
  }
  const replay = await json(eventPath, 200, owner, confirmed[2])
  assert.equal(replay.revision, project.revision)
  assert.deepEqual(replay.storyEvents, project.storyEvents)
  await json(eventPath, 409, owner, { ...confirmed[2], change: { holderCharacterId: partner.id } })

  const firstState = {
    costumes: { [lead.id]: { lookAssetId: coat.id, lookVersionId: coat.versions[0].id } },
    propHolders: { [ticket.id]: lead.id },
    positions: { [lead.id]: { position: 'left', detail: '站在旧钟下' } },
    environments: { [station.id]: '天降小雨' },
    notes: [{ assetId: ticket.id, text: '车票上有水渍。', sequence: 6 }],
  }
  const atFirst = await snapshotAt(first)
  const atSecond = await snapshotAt(second)
  const [atThird, concurrentThird] = await Promise.all([snapshotAt(third), snapshotAt(third)])
  assert.deepEqual(concurrentThird, atThird)
  snapshots.push(atFirst, atSecond, atThird)
  checkSnapshot(atFirst, version, first, [2, 3, 4, 5, 6], firstState)
  checkSnapshot(atSecond, version, second, [2, 3, 4, 5, 6], firstState)
  const finalState = { ...firstState, propHolders: { [ticket.id]: partner.id } }
  checkSnapshot(atThird, version, third, [2, 3, 4, 5, 6, 1], finalState)
  assert.notEqual(atFirst.id, empty.id)
  assert.notEqual(atFirst.sha256, empty.sha256)
  assert.notEqual(atFirst.id, atSecond.id)

  const release = event(version, first, ticket, 'prop_holder', { holderCharacterId: null })
  confirmed.push(release)
  const [released, releaseReplay] = await Promise.all([
    json(eventPath, 200, owner, release), json(eventPath, 200, owner, release),
  ])
  assert.equal(released.revision, releaseReplay.revision)
  assert.deepEqual(released.storyEvents, releaseReplay.storyEvents)
  const [firstAfterRelease, secondAfterRelease, thirdAfterRelease] = await Promise.all([
    snapshotAt(first), snapshotAt(second), snapshotAt(third),
  ])
  snapshots.push(firstAfterRelease, secondAfterRelease, thirdAfterRelease)
  const releasedState = { ...firstState, propHolders: { [ticket.id]: null } }
  checkSnapshot(firstAfterRelease, version, first, [2, 3, 4, 5, 6, 7], releasedState)
  checkSnapshot(secondAfterRelease, version, second, [2, 3, 4, 5, 6, 7], releasedState)
  checkSnapshot(thirdAfterRelease, version, third, [2, 3, 4, 5, 6, 7, 1], finalState)
  assert.notEqual(thirdAfterRelease.id, atThird.id)
  assert.notEqual(thirdAfterRelease.sha256, atThird.sha256)
  assert.deepEqual(await snapshotAt(third), thirdAfterRelease)

  const revised = await json(path + '/script/versions', 201, owner, {
    text: script + '\r\n张远：旅程开始了。', baseVersionId: version.id,
  })
  const nextVersion = revised.versions.at(-1)
  await json(snapshotPath, 409, owner, snapshotBody(nextVersion.scenes[0], nextVersion))
  await json(path + '/script/approve', 200, owner, { versionId: nextVersion.id })
  await json(eventPath, 409, owner, event(version, first, ticket, 'note', { text: '旧版不再添加事件。' }))
  assert.deepEqual(await snapshotAt(third), thirdAfterRelease)
  const nextSnapshot = await snapshotAt(nextVersion.scenes[0], nextVersion)
  snapshots.push(nextSnapshot)
  checkSnapshot(nextSnapshot, nextVersion, nextVersion.scenes[0], [], emptyState)

  if (pool) await verifyPersistence(projectId, version, confirmed, snapshots)
  console.log('SHOT-04 PASS: five event kinds, scene-order inheritance, scoped idempotency, and immutable versioned snapshots.')
} finally {
  await pool?.end()
}
