import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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
  '第1场：入口', '动作：许青拾起一把钥匙。🔑', '',
  '第2场：旧站台', '动作：许青把钥匙交给站务员，关掉了手电。',
].join('\r\n')
const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==',
  'base64',
)

function request(path, session, body, method = body === undefined ? 'GET' : 'POST', type = 'application/json') {
  return fetch(new URL('/api' + path, origin), {
    method,
    redirect: 'error',
    headers: {
      ...(session ? { Cookie: session } : {}),
      ...(body === undefined ? {} : { Origin: origin.origin, 'Content-Type': type }),
    },
    body: body === undefined || type !== 'application/json' ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
}

async function json(path, status, session, body, method) {
  const response = await request(path, session, body, method)
  assert.equal(response.status, status, (method ?? (body === undefined ? 'GET' : 'POST')) + ' ' + path)
  return response.json()
}

async function waitForJob(path, session, job) {
  const deadline = Date.now() + 45_000
  let current = job
  while (['queued', 'running'].includes(current.state) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250))
    current = await json(path + '/generation/jobs/' + job.id, 200, session)
  }
  return current
}

async function register(displayName) {
  const response = await request('/auth/register', undefined, {
    email: 'shot-manifest-check-' + randomUUID() + '@example.com', password: randomUUID(), displayName,
  })
  assert.equal(response.status, 201)
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('manju_session='))
  assert(cookie, 'Expected a session for the disposable test account.')
  return cookie.split(';', 1)[0]
}

async function createAsset(path, session, type, name, mediaIds) {
  const project = await json(path + '/assets', 201, session, { type, name, description: name, mediaIds })
  const asset = project.assets.at(-1)
  await json(path + '/assets/' + asset.id + '/approve', 200, session, { versionId: asset.versions[0].id })
  return asset
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])]))
}

function verifyHash(manifest) {
  const { id, createdAt, hash, ...snapshot } = manifest
  assert.match(id, /^[0-9a-f-]{36}$/u)
  assert(Number.isFinite(Date.parse(createdAt)))
  assert.equal(hash, sha256(JSON.stringify(ordered(snapshot))))
}

function verifyGeneration(manifest, shot, kind, seed, lockedAssets, changeableAssets) {
  assert.equal(manifest.generation.kind, kind)
  assert.deepEqual(manifest.generation.parameters, {
    aspect: shot.aspect, durationSeconds: shot.seconds, ...(seed === undefined ? {} : { seed }),
  })
  const { mode, shotId, lockedAssetIds, changeableAssetIds } = manifest.generation.scope
  assert.equal(mode, 'full_shot')
  assert.equal(shotId, shot.id)
  assert.deepEqual([...lockedAssetIds].sort(), [...lockedAssets].sort())
  assert.deepEqual([...changeableAssetIds].sort(), [...changeableAssets].sort())
  verifyHash(manifest)
}

async function verifyPersistence(projectId, shotId, manifests, referenceMedia) {
  const { rows } = await pool.query(
    'SELECT id, snapshot_version, state_snapshot_id, shot_revision_id, sha256, snapshot '
    + 'FROM manju_domain.generation_manifests '
    + 'WHERE (project_id, episode_id, shot_id) = ($1, $1, $2) ORDER BY ordinal',
    [projectId, shotId],
  )
  assert.deepEqual(rows, manifests.map(manifest => ({
    id: manifest.id, snapshot_version: 1, state_snapshot_id: manifest.stateSnapshot.id,
    shot_revision_id: manifest.shotRevisionId, sha256: manifest.hash, snapshot: manifest,
  })))
  for (const { stateSnapshot } of manifests) {
    const { rows: snapshots } = await pool.query(
      'SELECT scene_id, through_sequence, applied_sequences, state, sha256 FROM manju_domain.state_snapshots '
      + 'WHERE (project_id, episode_id, script_version_id, id) = ($1, $1, $2, $3)',
      [projectId, stateSnapshot.scriptVersionId, stateSnapshot.id],
    )
    assert.deepEqual(snapshots, [{
      scene_id: stateSnapshot.sceneId, through_sequence: stateSnapshot.throughSequence,
      applied_sequences: stateSnapshot.appliedSequences, state: stateSnapshot.state, sha256: stateSnapshot.sha256,
    }])
  }
  const { rows: [media] } = await pool.query(
    'SELECT sha256, size_bytes, mime_type FROM manju_domain.media_files WHERE project_id = $1 AND id = $2',
    [projectId, referenceMedia.mediaId],
  )
  assert.deepEqual({ sha256: media.sha256, size: Number(media.size_bytes), mime: media.mime_type }, {
    sha256: referenceMedia.sha256, size: referenceMedia.size, mime: referenceMedia.mime,
  })
}

try {
  const owner = await register('生产清单验收甲')
  const outsider = await register('生产清单验收乙')
  const { id: projectId } = await json('/projects', 201, owner, { title: '镜头生产清单验收' })
  const path = '/projects/' + projectId
  const imported = await json(path + '/script', 201, owner, { mode: 'import', text: script, localOnly: true })
  const [version] = imported.versions
  const [priorScene, scene] = version.scenes
  assert(scene)
  await json(path + '/script/approve', 200, owner, { versionId: version.id })
  const storyboard = await json(path + '/shots/from-script', 200, owner, { versionId: version.id })
  const originalShot = storyboard.shots.find(shot => shot.sceneId === scene.id)
  assert(originalShot)
  const shotPath = path + '/shots/' + originalShot.id
  const compilePath = shotPath + '/manifests'
  const compile = (body = {}) => json(compilePath, 200, owner, body)

  const upload = await request(path + '/media?filename=manifest-reference.png', owner, tinyPng, 'POST', 'application/octet-stream')
  assert.equal(upload.status, 201)
  const [media] = (await upload.json()).media
  const uploadedReference = await request(path + '/media/' + media.id, owner)
  assert.equal(uploadedReference.status, 200)
  const referenceBytes = Buffer.from(await uploadedReference.arrayBuffer())
  assert.deepEqual(referenceBytes, tinyPng)
  const referenceMedia = {
    mediaId: media.id, sha256: sha256(referenceBytes), mime: uploadedReference.headers.get('Content-Type'), size: referenceBytes.length,
  }
  assert.equal((await request(path + '/media/' + media.id, outsider)).status, 404)

  const character = await createAsset(path, owner, 'character', '许青', [media.id])
  const prop = await createAsset(path, owner, 'prop', '钥匙', [media.id])
  const style = await createAsset(path, owner, 'style', '冷色光', [media.id])
  const styleBinding = { assetId: style.id, versionId: style.versions[0].id }
  await json(path + '/default-style', 200, owner, { binding: styleBinding }, 'PATCH')
  const cast = { assetId: character.id, versionId: character.versions[0].id, direction: '面向窗外', localChange: 'allowed' }
  const key = { assetId: prop.id, versionId: prop.versions[0].id, direction: '保留钥匙纹理' }
  const shotInput = {
    title: originalShot.title, description: originalShot.description, composition: '窗外逆光',
    aspect: '16:9', seconds: 5, bindings: [cast, key],
  }
  const bound = await json(shotPath, 200, owner, shotInput, 'PATCH')
  const shot = bound.shots.find(entry => entry.id === originalShot.id)
  assert(shot)
  const positionEvent = { scriptVersionId: version.id, sceneId: priorScene.id, subjectAssetId: character.id, kind: 'position' }
  const confirm = change => json(path + '/story/events', 200, owner, { ...positionEvent, change, requestId: randomUUID() })
  await confirm({ position: 'left', detail: '站台前方' })
  const snapshotInput = { versionId: version.id, sceneId: scene.id }
  const initialSnapshot = await json(path + '/story/snapshots', 200, owner, snapshotInput)
  assert.deepEqual(initialSnapshot.appliedSequences, [1])
  assert.deepEqual(initialSnapshot.state.positions[character.id], { position: 'left', detail: '站台前方' })

  await json(compilePath, 404, outsider, { kind: 'image' })
  await json(compilePath, 401, undefined, { kind: 'image' })
  await json(path + '/shots/' + randomUUID() + '/manifests', 404, owner, {})
  for (const seed of [-1, 4294967296, 1.5, '1']) await json(compilePath, 400, owner, { kind: 'image', seed })
  await json(compilePath, 400, owner, { kind: 'audio' })
  assert.deepEqual((await json(path, 200, owner)).manifests, [])

  const [firstProject, firstReplay] = await Promise.all([compile(), compile({ kind: 'image' })])
  assert.equal(firstProject.manifests.length, 1)
  assert.equal(firstReplay.revision, firstProject.revision)
  assert.deepEqual(firstReplay.manifests, firstProject.manifests)
  const [first] = firstProject.manifests
  assert.equal(first.schemaVersion, 1)
  assert.equal(first.projectId, projectId)
  assert.equal(first.episodeId, projectId)
  assert.match(first.shotRevisionId, /^[0-9a-f-]{36}$/u)
  assert.deepEqual(first.shot, shot)
  assert.deepEqual(first.projectStyle, styleBinding)
  assert.deepEqual(first.source, {
    scriptVersionId: version.id, sceneId: scene.id, title: scene.title,
    start: shot.sourceRange.start, end: shot.sourceRange.end, text: script.slice(shot.sourceRange.start, shot.sourceRange.end),
  })
  assert.deepEqual(first.stateSnapshot, initialSnapshot)
  assert.deepEqual(first.referenceMedia, [referenceMedia])
  assert.deepEqual(first.assets.map(({ id }) => id).sort(), [character.id, prop.id, style.id].sort())
  verifyGeneration(first, shot, 'image', undefined, [prop.id, style.id], [character.id])
  assert.deepEqual((await compile()).manifests, [first])
  const firstPlanPath = shotPath + '/image-plan?manifestId=' + first.id
  const planResponse = await request(firstPlanPath, owner)
  assert.equal(planResponse.status, 200)
  assert.match(planResponse.headers.get('Cache-Control') ?? '', /\bno-store\b/u)
  const { models, references, ...imagePlan } = await planResponse.json()
  assert(Array.isArray(models))
  assert.deepEqual(imagePlan, { manifestId: first.id, manifestHash: first.hash, aspect: '16:9', referenceCount: 1, availableUnits: '0' })
  assert.deepEqual(references, [{
    ...referenceMedia,
    filename: media.filename,
    uses: [character, prop, style].map(asset => ({
      assetId: asset.id, assetVersionId: asset.versions[0].id, assetName: asset.name, assetType: asset.type,
    })),
  }])
  await json(firstPlanPath, 404, outsider)
  await json(firstPlanPath, 401, undefined)
  await json(path + '/shots/' + randomUUID() + '/image-plan?manifestId=' + first.id, 404, owner)
  await json(shotPath + '/image-plan?manifestId=' + randomUUID(), 404, owner)
  const confirmationPath = shotPath + '/image-plan/confirm'
  const confirmation = {
    manifestId: first.id, manifestHash: first.hash, providerId: 'unregistered-fixture',
    modelId: 'fixture@v1', expectedUnits: 0, requestId: randomUUID(),
  }
  const jobsBefore = await json(path + '/generation/jobs', 200, owner)
  await json(confirmationPath, 409, owner, confirmation)
  await json(confirmationPath, 409, owner, { ...confirmation, manifestHash: '0'.repeat(64) })
  await json(confirmationPath, 404, outsider, confirmation)
  await json(confirmationPath, 400, owner, { ...confirmation, expectedUnits: -1 })
  assert.deepEqual(await json(path + '/generation/jobs', 200, owner), jobsBefore)

  const localModel = models.find(model => model.providerId === 'local' && model.modelId === 'placeholder')
  assert.equal(localModel?.estimatedUnits, 0)
  const localConfirmation = { ...confirmation, providerId: localModel.providerId, modelId: localModel.modelId, requestId: randomUUID() }
  const submitted = await json(confirmationPath, 200, owner, localConfirmation)
  const generated = await waitForJob(path, owner, submitted)
  assert.equal(generated.state, 'succeeded')
  assert.equal(generated.actualUnits, 0)
  assert.equal(generated.imageResult?.localPlaceholder, true)
  const outputPath = path + '/media/' + generated.imageResult.mediaId
  const output = await request(outputPath, owner)
  assert.equal(output.status, 200)
  assert.match(output.headers.get('Content-Type'), /^image\/png\b/u)
  assert.equal((await request(outputPath, outsider)).status, 404)
  assert.deepEqual(await json(confirmationPath, 200, owner, localConfirmation), generated)
  assert.deepEqual((await json(path, 200, owner)).media, firstProject.media)
  const candidatePath = shotPath + '/candidates'
  const imageCandidates = await json(candidatePath + '?kind=image', 200, owner)
  assert.equal(imageCandidates.shotId, shot.id)
  assert.equal(imageCandidates.candidates.length, 1)
  assert.equal(imageCandidates.candidates[0].jobId, generated.id)
  assert.equal(imageCandidates.candidates[0].manifestId, first.id)
  assert.equal(imageCandidates.candidates[0].mediaId, generated.imageResult.mediaId)
  assert.equal(imageCandidates.candidates[0].localPlaceholder, true)
  assert.equal(imageCandidates.nextBefore, null)
  await json(candidatePath, 404, outsider)
  await json(path + '/shots/' + randomUUID() + '/candidates', 404, owner)
  assert.deepEqual((await json(candidatePath + '?kind=video', 200, owner)).candidates, [])
  const candidateId = imageCandidates.candidates[0].id
  const reviewPath = shotPath + '/review'
  const candidateReviewPath = reviewPath + '?manifestId=' + first.id + '&candidateId=' + candidateId
  assert.deepEqual((await json(candidateReviewPath, 200, owner)).issues, [])
  await json(candidateReviewPath, 404, outsider)
  const candidateIssue = {
    manifestId: first.id, candidateId, requestId: randomUUID(), category: 'composition',
    severity: 'warning', description: '检查占位图的构图和画幅。',
  }
  const writtenIssue = await json(reviewPath + '/issues', 200, owner, candidateIssue)
  assert.equal(writtenIssue.candidateId, candidateId)
  assert.equal(writtenIssue.issues[0].candidateId, candidateId)
  assert.deepEqual(await json(reviewPath + '/issues', 200, owner, candidateIssue), writtenIssue)
  assert.deepEqual(await json(candidateReviewPath, 200, owner), writtenIssue)
  const originalPixels = Buffer.from(await output.arrayBuffer())
  const editPath = candidatePath + '/' + candidateId + '/local-edit'
  const edit = {
    manifestId: first.id, manifestHash: first.hash, requestId: randomUUID(), assetId: character.id,
    region: { x: 20, y: 25, width: 30, height: 20 }, instruction: '检查所选角色在该区域的局部修改。',
  }
  await json(editPath, 404, outsider, edit)
  await json(editPath, 400, owner, { ...edit, region: { ...edit.region, x: 90 } })
  await json(editPath, 422, owner, { ...edit, assetId: prop.id })
  const editedImage = await waitForJob(path, owner, await json(editPath, 200, owner, edit))
  assert.equal(editedImage.state, 'succeeded')
  assert.equal(editedImage.actualUnits, 0)
  assert.notEqual(editedImage.imageResult.mediaId, generated.imageResult.mediaId)
  assert.deepEqual(await json(editPath, 200, owner, edit), editedImage)
  await json(editPath, 409, owner, { ...edit, instruction: '请求编号重复但内容不同。' })
  const imageHistory = await json(candidatePath + '?kind=image', 200, owner)
  assert.equal(imageHistory.candidates.length, 2)
  assert.equal(imageHistory.candidates[0].sourceCandidateId, candidateId)
  assert.equal(imageHistory.candidates[0].manifestId, first.id)
  assert.deepEqual(imageHistory.candidates[1], imageCandidates.candidates[0])
  const sourceAfterEdit = await request(outputPath, owner)
  assert.deepEqual(Buffer.from(await sourceAfterEdit.arrayBuffer()), originalPixels)

  await confirm({ position: 'right', detail: '转到车厢侧' })
  const secondProject = await compile()
  assert.equal(secondProject.manifests.length, 2)
  assert.deepEqual(secondProject.manifests[0], first)
  const second = secondProject.manifests.at(-1)
  assert.notEqual(second.id, first.id)
  assert.notEqual(second.hash, first.hash)
  assert.equal(second.shotRevisionId, first.shotRevisionId)
  assert.notEqual(second.stateSnapshot.id, initialSnapshot.id)
  assert.deepEqual(second.stateSnapshot.appliedSequences, [1, 2])
  assert.deepEqual(second.stateSnapshot.state.positions[character.id], { position: 'right', detail: '转到车厢侧' })
  await json(reviewPath + '?manifestId=' + second.id + '&candidateId=' + candidateId, 404, owner)
  verifyGeneration(second, shot, 'image', undefined, [prop.id, style.id], [character.id])

  const videoInput = { kind: 'video', seed: 4294967295 }
  const videoProject = await compile(videoInput)
  assert.deepEqual(videoProject.manifests.slice(0, -1), [first, second])
  const video = videoProject.manifests.at(-1)
  assert.notEqual(video.hash, second.hash)
  assert.deepEqual(video.stateSnapshot, second.stateSnapshot)
  assert.deepEqual(video.referenceMedia, [referenceMedia])
  verifyGeneration(video, shot, 'video', videoInput.seed, [prop.id, style.id], [character.id])
  await json(shotPath + '/image-plan?manifestId=' + video.id, 422, owner)
  const videoPlanPath = shotPath + '/video-plan'
  const videoPlan = await json(videoPlanPath + '?manifestId=' + video.id, 200, owner)
  assert.equal(videoPlan.manifestHash, video.hash)
  assert.equal(videoPlan.durationSeconds, shot.seconds)
  assert.equal(videoPlan.seed, videoInput.seed)
  assert.deepEqual(videoPlan.references, references)
  await json(videoPlanPath + '?manifestId=' + video.id, 404, outsider)
  const videoModel = videoPlan.models.find(model => model.providerId === 'local' && model.modelId === 'video-placeholder')
  if (videoModel) {
    const videoConfirmation = {
      manifestId: video.id, manifestHash: video.hash, providerId: videoModel.providerId, modelId: videoModel.modelId,
      expectedUnits: 0, requestId: randomUUID(),
    }
    await json(videoPlanPath + '/confirm', 404, outsider, videoConfirmation)
    const queued = await json(videoPlanPath + '/confirm', 200, owner, videoConfirmation)
    const finished = await waitForJob(path, owner, queued)
    assert.equal(finished.state, 'succeeded')
    assert.equal(finished.actualUnits, 0)
    assert.equal(finished.videoResult?.localPlaceholder, true)
    assert.equal(finished.imageResult, undefined)
    const videoCandidates = await json(candidatePath + '?kind=video', 200, owner)
    assert.equal(videoCandidates.candidates.length, 1)
    assert.equal(videoCandidates.candidates[0].jobId, finished.id)
    assert.equal(videoCandidates.candidates[0].mediaId, finished.videoResult.mediaId)
    assert.deepEqual(await json(candidatePath + '?kind=image', 200, owner), imageHistory)
    const videoOutputPath = path + '/videos/' + finished.videoResult.mediaId
    await request(videoOutputPath, outsider).then(response => assert.equal(response.status, 404))
    const head = await request(videoOutputPath, owner, undefined, 'HEAD')
    assert.equal(head.status, 200)
    assert.match(head.headers.get('Content-Type'), /^video\/mp4\b/u)
    const firstBox = await fetch(new URL('/api' + videoOutputPath, origin), {
      headers: { Cookie: owner, Range: 'bytes=0-15' }, signal: AbortSignal.timeout(15_000),
    })
    assert.equal(firstBox.status, 206)
    assert.equal(firstBox.headers.get('Content-Range'), 'bytes 0-15/' + head.headers.get('Content-Length'))
    assert.equal(Buffer.from(await firstBox.arrayBuffer()).subarray(4, 8).toString(), 'ftyp')
  }
  assert.deepEqual((await compile(videoInput)).manifests, [first, second, video])

  await json(shotPath, 200, owner, { ...shotInput, composition: '灯光移到侧后方' }, 'PATCH')
  const editedActual = await compile({ kind: 'video', seed: 0 })
  const edited = editedActual.manifests.at(-1)
  assert.deepEqual(editedActual.manifests.slice(0, -1), [first, second, video])
  assert.notEqual(edited.shotRevisionId, video.shotRevisionId)
  assert.deepEqual(edited.stateSnapshot, video.stateSnapshot)
  verifyGeneration(edited, edited.shot, 'video', 0, [prop.id, style.id], [character.id])
  assert.deepEqual((await json(path, 200, owner)).manifests, [first, second, video, edited])
  const selectCandidate = (id, detail, status = 200, session = owner) =>
    json(candidatePath + '/' + id + '/select', status, session, detail)
  const approveFirst = { requestId: randomUUID(), expectedSelectionId: null, action: 'approve' }
  const editedCandidateId = imageHistory.candidates[0].id
  await selectCandidate(candidateId, approveFirst, 404, outsider)
  await selectCandidate(candidateId, { ...approveFirst, action: 'rollback' }, 422)
  const officialFirst = await selectCandidate(candidateId, approveFirst)
  assert.equal(officialFirst.candidateId, candidateId)
  assert.deepEqual(await selectCandidate(candidateId, approveFirst), officialFirst)
  await selectCandidate(editedCandidateId, { ...approveFirst, requestId: randomUUID() }, 409)
  const officialEdit = await selectCandidate(editedCandidateId, {
    ...approveFirst, requestId: randomUUID(), expectedSelectionId: officialFirst.id,
  })
  assert.equal(officialEdit.previousSelectionId, officialFirst.id)
  const restored = await selectCandidate(candidateId, {
    requestId: randomUUID(), expectedSelectionId: officialEdit.id, action: 'rollback',
  })
  assert.equal(restored.candidateId, candidateId)
  assert.equal(restored.previousSelectionId, officialEdit.id)
  const candidatesAfterRestore = await json(candidatePath + '?kind=image', 200, owner)
  assert.deepEqual(candidatesAfterRestore.selection, restored)
  assert.deepEqual(candidatesAfterRestore.candidates, imageHistory.candidates.map(item => ({ ...item, wasSelected: true })))
  const videosAfterRestore = await json(candidatePath + '?kind=video', 200, owner)
  assert.equal(videosAfterRestore.selection, null)
  if (videosAfterRestore.candidates.length) {
    const selectedVideo = await selectCandidate(videosAfterRestore.candidates[0].id, { ...approveFirst, requestId: randomUUID() })
    assert.equal(selectedVideo.kind, 'video')
    assert.deepEqual((await json(candidatePath + '?kind=image', 200, owner)).selection, restored)
  }
  const canvasProductionPath = path + '/canvas/' + version.id + '/production'
  const canvasProduction = await json(canvasProductionPath, 200, owner)
  assert.equal(canvasProduction.versionId, version.id)
  assert.deepEqual(canvasProduction.items.find(item => item.shotId === shot.id && item.kind === 'image'), {
    shotId: shot.id, kind: 'image', state: 'succeeded', mediaId: generated.imageResult.mediaId, official: true,
  })
  await json(canvasProductionPath, 404, outsider)
  const exportResponse = await request(path + '/export', owner)
  assert.equal(exportResponse.status, 200)
  assert.match(exportResponse.headers.get('Content-Disposition') ?? '', /^attachment; filename="manju-project-/u)
  const receipt = await exportResponse.json()
  assert.equal(receipt.format, 'manju-studio-project-v1')
  assert.equal(receipt.project.id, projectId)
  assert.equal(receipt.project.source.text, script)
  assert.deepEqual(receipt.project.manifests, [first, second, video, edited])
  assert.equal(receipt.candidates.find(candidate => candidate.id === editedCandidateId).editSourceCandidateId, candidateId)
  assert.equal(receipt.approvals.find(event => event.id === restored.id).current, true)
  assert.equal(receipt.reviews.find(issue => issue.id === writtenIssue.issues[0].id).candidateId, candidateId)
  await json(path + '/export', 404, outsider)
  if (pool) await verifyPersistence(projectId, shot.id, [first, second, video, edited], referenceMedia)
  await json(compilePath, 400, owner, { kind: 'image', useApprovedImage: true })
  const framed = (await compile({ kind: 'video', seed: 0, useApprovedImage: true })).manifests.at(-1)
  assert.notEqual(framed.id, edited.id)
  assert.deepEqual(framed.generation.sourceImage, {
    candidateId, mediaId: generated.imageResult.mediaId, sha256: sha256(originalPixels),
    mime: 'image/png', size: originalPixels.length,
  })
  await selectCandidate(editedCandidateId, { ...approveFirst, requestId: randomUUID(), expectedSelectionId: restored.id })
  const framedPlan = await json(videoPlanPath + '?manifestId=' + framed.id, 200, owner)
  assert.deepEqual(framedPlan.sourceImage, framed.generation.sourceImage)
  assert(framed.referenceMedia.length > 0, 'Asset bindings stay in the locked manifest.')
  assert.deepEqual(framedPlan.references, [], 'The approved first frame is the only image sent to the video model.')
  assert.equal(framedPlan.referenceCount, 0)
  if (framedPlan.models.length) {
    const queued = await json(videoPlanPath + '/confirm', 200, owner, {
      manifestId: framed.id, manifestHash: framed.hash, providerId: 'local', modelId: 'video-placeholder',
      expectedUnits: 0, requestId: randomUUID(),
    })
    const framedResult = await waitForJob(path, owner, queued)
    assert.equal(framedResult.state, 'succeeded')
    const currentVideos = await json(candidatePath + '?kind=video', 200, owner)
    assert.equal(currentVideos.candidates.find(item => item.jobId === framedResult.id).sourceCandidateId, candidateId)
  }
  await json(path + '/archive', 404, outsider, { archived: true })
  const archivedProject = await json(path + '/archive', 200, owner, { archived: true })
  assert(Number.isFinite(Date.parse(archivedProject.archivedAt)))
  assert.deepEqual(await json(path + '/archive', 200, owner, { archived: true }), archivedProject)
  assert(!(await json('/projects', 200, owner)).some(item => item.id === projectId))
  assert((await json('/projects?archived=true', 200, owner)).some(item => item.id === projectId))
  await json(compilePath, 409, owner, { kind: 'video' })
  const archivedReceipt = await json(path + '/export', 200, owner)
  assert.equal(archivedReceipt.project.archivedAt, archivedProject.archivedAt)
  assert.equal(archivedReceipt.project.manifests.at(-1).id, framed.id)
  const restoredProject = await json(path + '/archive', 200, owner, { archived: false })
  assert.equal(restoredProject.archivedAt, undefined)
  assert.deepEqual(restoredProject.manifests, archivedProject.manifests)
  assert((await json('/projects', 200, owner)).some(item => item.id === projectId))

  const deliveryPath = path + '/final-video'
  const initialDelivery = await json(deliveryPath, 200, owner)
  const activeShots = restoredProject.shots.filter(item => !item.archivedAt && item.scriptVersionId === version.id)
  const originalOrder = activeShots.map(item => item.id)
  assert.deepEqual(initialDelivery.shots.map(item => item.shotId), originalOrder)
  assert(initialDelivery.shots.some(item => !item.approved))
  assert(initialDelivery.blockingMessage)
  await json(deliveryPath, 404, outsider)
  await json(deliveryPath, 409, owner, { planHash: initialDelivery.hash })
  if (videoModel) {
    for (const item of initialDelivery.shots.filter(entry => !entry.approved)) {
      const missing = path + '/shots/' + item.shotId
      const { manifests } = await json(missing + '/manifests', 200, owner, { kind: 'video', seed: 3 })
      const manifest = manifests.at(-1)
      assert.equal(manifest.shot.id, item.shotId)
      const queued = await json(missing + '/video-plan/confirm', 200, owner, {
        manifestId: manifest.id, manifestHash: manifest.hash, providerId: 'local', modelId: 'video-placeholder',
        expectedUnits: 0, requestId: randomUUID(),
      })
      const finished = await waitForJob(path, owner, queued)
      assert.equal(finished.state, 'succeeded')
      const { candidates } = await json(missing + '/candidates?kind=video', 200, owner)
      const candidate = candidates.find(entry => entry.jobId === finished.id)
      assert(candidate)
      await json(missing + '/candidates/' + candidate.id + '/select', 200, owner, {
        requestId: randomUUID(), expectedSelectionId: null, action: 'approve',
      })
    }
    const ready = await json(deliveryPath, 200, owner)
    assert(ready.shots.every(item => item.approved))
    assert.equal(ready.blockingMessage, undefined)
    const revisedOrder = originalOrder.toReversed()
    await json(path + '/shots/order', 200, owner, { versionId: version.id, shotIds: revisedOrder, previousShotIds: originalOrder }, 'PATCH')
    await json(deliveryPath, 409, owner, { planHash: ready.hash })
    const revised = await json(deliveryPath, 200, owner)
    assert.deepEqual(revised.shots.map(item => item.shotId), revisedOrder)
    assert.equal(revised.aspect, activeShots.at(-1).aspect)
    await json(deliveryPath, 404, outsider, { planHash: revised.hash })
    const exported = await request(deliveryPath, owner, { planHash: revised.hash })
    if (exported.status !== 200) assert.fail(`Final video export ${exported.status}: ${await exported.text()}`)
    assert.match(exported.headers.get('Content-Type'), /^video\/mp4\b/u)
    assert.match(exported.headers.get('Content-Disposition'), /^attachment; filename=(?:"manju-final-[a-f0-9]{8}\.mp4"|manju-final-[a-f0-9]{8}\.mp4)$/u)
    assert.match(exported.headers.get('Cache-Control'), /no-store/u)
    const assembled = Buffer.from(await exported.arrayBuffer())
    assert.equal(assembled.toString('ascii', 4, 8), 'ftyp')
    const decoded = spawnSync(process.env.MANJU_FFMPEG_PATH || 'ffmpeg',
      ['-v', 'error', '-nostats', '-progress', 'pipe:1', '-i', 'pipe:0', '-map', '0:v', '-map', '0:a', '-f', 'null', '-'],
      { input: assembled, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
    assert.equal(decoded.status, 0, decoded.stderr)
    const elapsedUs = [...decoded.stdout.matchAll(/^out_time_us=(\d+)\s*$/gmu)].at(-1)?.[1]
    assert(Math.abs(Number(elapsedUs) / 1e6 - revised.durationSeconds) < 0.1,
      'Exported picture and sound must end at the approved timeline, including clips with padded audio.')
    console.log(`Final video PASS: ${revisedOrder.length} approved clips, checked order and ownership, downloadable MP4.`)
  }
  console.log('SHOT-05 PASS: canonical manifests, verified media, world-state and revision pinning, concurrent replay, and immutable history.')
} finally {
  await pool?.end()
}
