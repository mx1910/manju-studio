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
  '第1场：码头', '动作：周榆把纸船🚢放在栈道边。', '',
  '第2场：旧路灯', '周榆：这里就能看到回来的船。', '',
].join('\r\n')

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
    email: 'director-canvas-check-' + randomUUID() + '@example.com', password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

async function projectWithScript(session, title) {
  const { id } = await json('/projects', 201, session, { title })
  const path = '/projects/' + id
  const project = await json(path + '/script', 201, session, { mode: 'import', text: script, localOnly: true })
  return { id, path, version: project.versions[0] }
}

function approveScript(project, session, version = project.version) {
  return json(project.path + '/script/approve', 200, session, { versionId: version.id })
}

function storyboard(project, session, version = project.version) {
  return json(project.path + '/shots/from-script', 200, session, { versionId: version.id })
}

async function createAsset(project, session, type, name, approve = true) {
  const result = await json(project.path + '/assets', 201, session, { type, name, description: name })
  const asset = result.assets.at(-1)
  const reference = { assetId: asset.id, versionId: asset.versions[0].id }
  if (approve) await json(project.path + '/assets/' + asset.id + '/approve', 200, session, { versionId: reference.versionId })
  return reference
}

function sorted(graphItems) {
  return [...graphItems].sort((left, right) => left.id.localeCompare(right.id))
}

function checkBoard(actual, expected) {
  assert.equal(actual.versionId, expected.versionId)
  assert.equal(actual.revision, expected.revision)
  assert.deepEqual(actual.viewport, expected.viewport)
  assert.deepEqual(sorted(actual.nodes), sorted(expected.nodes))
  assert.deepEqual(sorted(actual.edges), sorted(expected.edges))
}

function save(path, session, board, changes = {}, status = 200) {
  const { versionId: _versionId, ...draft } = board
  return json(path, status, session, { ...draft, ...changes }, 'PUT')
}

function checkShotNodes(board, shotIds) {
  assert.deepEqual(board.nodes.filter(node => node.kind === 'shot').map(node => node.shotId).sort(), [...shotIds].sort())
  for (const node of board.nodes.filter(node => node.kind === 'shot')) {
    assert.equal(node.id, node.shotId)
    assert(Number.isFinite(node.x) && Number.isFinite(node.y))
  }
}

async function verifyPersistence(projectId, boards) {
  const { rows } = await pool.query(
    'SELECT id, script_version_id, revision, viewport FROM manju_domain.canvases '
    + 'WHERE (project_id, episode_id) = ($1, $1)',
    [projectId],
  )
  assert.equal(rows.length, boards.length)
  for (const board of boards) {
    const canvas = rows.find(row => row.script_version_id === board.versionId)
    assert(canvas)
    assert.equal(canvas.revision, board.revision)
    assert.deepEqual(canvas.viewport, board.viewport)
    const scope = [projectId, canvas.id]
    const { rows: nodes } = await pool.query(
      'SELECT id, shot_id, layout FROM manju_domain.canvas_nodes '
      + 'WHERE (project_id, episode_id, canvas_id) = ($1, $1, $2)',
      scope,
    )
    assert.deepEqual(sorted(nodes.map(({ id, shot_id, layout }) => ({ id, shot_id, x: layout.x, y: layout.y }))),
      sorted(board.nodes.map(node => ({
        id: node.id, shot_id: node.kind === 'shot' ? node.shotId : null, x: node.x, y: node.y,
      }))))
    const { rows: edges } = await pool.query(
      'SELECT id, source_node_id AS source, target_node_id AS target FROM manju_domain.canvas_edges '
      + 'WHERE (project_id, episode_id, canvas_id) = ($1, $1, $2)',
      scope,
    )
    assert.deepEqual(sorted(edges), sorted(board.edges))
  }
}

try {
  const owner = await register('画布验收甲')
  const outsider = await register('画布验收乙')
  const project = await projectWithScript(owner, '独立导演画布验收')
  const foreign = await projectWithScript(outsider, '跨账号导演画布验收')
  const canvasPath = project.path + '/canvas/' + project.version.id
  assert.equal((await request(canvasPath)).status, 401)
  await json(canvasPath, 404, outsider)
  await json(canvasPath, 409, owner)
  await json(project.path + '/canvas/' + randomUUID(), 404, owner)
  await approveScript(project, owner)
  await approveScript(foreign, outsider)
  const populated = await storyboard(project, owner)
  const otherStoryboard = await storyboard(foreign, outsider)
  const [lead, next] = populated.shots
  const [foreignShot] = otherStoryboard.shots
  assert(lead && next && foreignShot)
  await json(project.path + '/canvas/' + foreign.version.id, 404, owner)

  const activeReference = await createAsset(project, owner, 'location', '码头参考')
  const draftReference = await createAsset(project, owner, 'style', '未批准画风', false)
  const archivedReference = await createAsset(project, owner, 'prop', '已归档道具')
  const foreignReference = await createAsset(foreign, outsider, 'character', '另一个项目角色')
  await json(project.path + '/assets/' + archivedReference.assetId + '/archive', 200, owner, { archived: true })
  const initial = await json(canvasPath, 200, owner)
  assert.equal(initial.versionId, project.version.id)
  assert(Number.isSafeInteger(initial.revision) && initial.revision >= 0)
  checkShotNodes(initial, populated.shots.map(({ id }) => id))

  const note = { id: randomUUID(), kind: 'note', x: 360, y: -104, text: '现场记录 🚢\n改用侧光。' }
  const assetNode = { id: randomUUID(), kind: 'asset', x: 816, y: 250, ...activeReference }
  const newNodes = [
    ...initial.nodes.map(node => node.id === lead.id ? { ...node, x: -12.5, y: 84.125 }
      : node.id === next.id ? { ...node, x: 510.5, y: -90 } : node),
    note, assetNode,
  ]
  const viewport = { x: -226.75, y: 109.5, zoom: 0.85 }
  const edges = [
    { id: randomUUID(), source: lead.id, target: note.id },
    { id: randomUUID(), source: note.id, target: assetNode.id },
  ]
  const saved = await save(canvasPath, owner, initial, { nodes: newNodes, edges, viewport })
  checkBoard(saved, { versionId: project.version.id, revision: initial.revision + 1, nodes: newNodes, edges, viewport })
  checkBoard(await json(canvasPath, 200, owner), saved)
  checkBoard(await save(canvasPath, owner, saved), saved)
  checkBoard(await save(canvasPath, owner, saved, { nodes: saved.nodes.filter(node => node.id !== next.id) }), saved)
  await save(canvasPath, owner, initial, { viewport: { ...viewport, x: 742 } }, 409)
  await save(canvasPath, outsider, saved, {}, 404)

  await save(canvasPath, owner, saved, { edges: [...saved.edges, { id: randomUUID(), source: note.id, target: randomUUID() }] }, 422)
  await save(canvasPath, owner, saved, { edges: [...saved.edges, { id: randomUUID(), source: note.id, target: note.id }] }, 422)
  await save(canvasPath, owner, saved, { edges: [...saved.edges, { ...edges[0], id: randomUUID() }] }, 422)
  await save(canvasPath, owner, saved, { edges: [...saved.edges, edges[0]] }, 400)
  await save(canvasPath, owner, saved, { nodes: [...saved.nodes, note] }, 400)
  await save(canvasPath, owner, saved, {
    nodes: [...saved.nodes, { id: foreignShot.id, kind: 'shot', shotId: foreignShot.id, x: 245, y: 420 }],
  }, 422)
  await save(canvasPath, owner, saved, {
    nodes: [...saved.nodes, { id: randomUUID(), kind: 'shot', shotId: lead.id, x: 245, y: 420 }],
  }, 422)
  for (const reference of [draftReference, archivedReference, foreignReference, { ...activeReference, versionId: randomUUID() }]) {
    await save(canvasPath, owner, saved, {
      nodes: [...saved.nodes, { ...assetNode, ...reference, id: randomUUID() }],
    }, 422)
  }
  checkBoard(await json(canvasPath, 200, owner), saved)

  const beforeShotEdit = await json(project.path, 200, owner)
  assert.deepEqual(beforeShotEdit.shots, populated.shots, 'Canvas layout must not mutate shared shot data.')
  const { description, composition, seconds, aspect, bindings } = lead
  const shotEdit = await json(project.path + '/shots/' + lead.id, 200, owner, {
    title: '普通导演台改名后的镜头', description, composition, seconds, aspect, bindings,
  }, 'PATCH')
  assert.equal(shotEdit.shots.find(shot => shot.id === lead.id).title, '普通导演台改名后的镜头')
  checkBoard(await json(canvasPath, 200, owner), saved)
  await json(project.path + '/assets/' + activeReference.assetId + '/archive', 200, owner, { archived: true })
  checkBoard(await save(canvasPath, owner, saved), saved)
  await save(canvasPath, owner, saved, { nodes: [...saved.nodes, { ...assetNode, id: randomUUID() }] }, 422)

  const added = await json(project.path + '/shots', 201, owner, {
    versionId: project.version.id, sceneId: next.sceneId, title: '从简易导演台加一个镜头',
  })
  const manual = added.shots.find(shot => shot.origin === 'manual')
  assert(manual)
  const withNewShot = await json(canvasPath, 200, owner)
  checkShotNodes(withNewShot, [lead.id, next.id, manual.id])
  assert.deepEqual(sorted(withNewShot.nodes.filter(node => node.id !== manual.id)), sorted(saved.nodes))
  assert.deepEqual(sorted(withNewShot.edges), sorted(saved.edges))
  await json(project.path + '/shots/' + manual.id + '/archive', 200, owner, { archived: true })
  const withArchivedShot = await json(canvasPath, 200, owner)
  checkBoard(withArchivedShot, withNewShot)
  const historicalBoard = await save(canvasPath, owner, withArchivedShot, {
    viewport: { ...viewport, zoom: 1.25 },
  })
  checkShotNodes(historicalBoard, [lead.id, next.id, manual.id])

  const revised = await json(project.path + '/script/versions', 201, owner, {
    baseVersionId: project.version.id, text: script + '\r\n周榆：天色刚好。',
  })
  const latest = revised.versions.at(-1)
  const latestPath = project.path + '/canvas/' + latest.id
  await json(latestPath, 409, owner)
  await approveScript(project, owner, latest)
  const newerShots = await storyboard(project, owner, latest)
  const scopedShots = newerShots.shots.filter(shot => shot.scriptVersionId === latest.id)
  const latestBoard = await json(latestPath, 200, owner)
  checkShotNodes(latestBoard, scopedShots.map(({ id }) => id))
  assert(latestBoard.nodes.every(node => node.kind !== 'shot' || ![lead.id, next.id, manual.id].includes(node.id)))
  assert(!latestBoard.nodes.some(node => node.id === note.id || node.id === assetNode.id))
  await save(latestPath, owner, latestBoard, {
    nodes: [...latestBoard.nodes, { kind: 'shot', id: lead.id, shotId: lead.id, x: 90, y: 70 }],
  }, 422)
  const { versionId: _latestVersionId, ...latestDraft } = latestBoard
  const updates = await Promise.all([
    request(latestPath, owner, { ...latestDraft, viewport: { x: 90, y: -50, zoom: 0.9 } }, 'PUT'),
    request(latestPath, owner, { ...latestDraft, viewport: { x: 100, y: 50, zoom: 1.1 } }, 'PUT'),
  ])
  assert.deepEqual(updates.map(response => response.status).sort(), [200, 409])
  const savedLatest = await updates.find(response => response.ok).json()
  assert.equal(savedLatest.revision, latestBoard.revision + 1)
  checkBoard(await json(latestPath, 200, owner), savedLatest)
  checkBoard(await json(canvasPath, 200, owner), historicalBoard)

  if (pool) await verifyPersistence(project.id, [historicalBoard, savedLatest])
  console.log('SHOT-06 PASS: shared shot identity, scoped canvas persistence, optimistic revisions, and historical isolation.')
} finally {
  await pool?.end()
}
