import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ImageEditRegion, ShotManifest, ShotVideoSource } from '../shared/domain.ts'
import { pool } from './db.ts'
import { saveGeneratedVideo } from './generated-video.ts'
import { claimLocalGenerationJob, finishGenerationJob, recordGenerationSubmission } from './generation-worker.ts'
import type { ClaimedJob } from './generation-worker.ts'
import { HttpError } from './http.ts'
import { localImageModelId, localImageProvider } from './local-image-provider.ts'
import { renderLocalImageRegion } from './local-image-region.ts'
import { isLocalVideoAvailable, localVideoModelId, localVideoProviderId, renderLocalVideo } from './local-video-provider.ts'
import { prepareImage, saveGeneratedImage } from './media.ts'
import { localImageEditModelId } from './shot-image-edits.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'
import { readPinnedVideoSource } from './video-source.ts'

const pollIntervalMs = 750
const maxLocalAttempts = 3

type LocalResult = { taskId: string; sourceImageId?: string; save: (client: PoolClient, projectId: string) => Promise<string> }
interface LocalWorker {
  kind: ClaimedJob['kind']
  providerId: string
  modelId: string
  leaseMs: number
  render: (job: ClaimedJob, manifest: ShotManifest) => Promise<LocalResult>
}

async function loadManifest(job: ClaimedJob, worker: LocalWorker): Promise<ShotManifest | undefined> {
  const { rows: [row] } = await pool.query<{ snapshot: ShotManifest; sha256: string }>(`
    SELECT manifest.snapshot, manifest.sha256
    FROM manju_domain.generation_manifests manifest
    JOIN manju_domain.generation_job_approvals approval
      ON approval.project_id = manifest.project_id AND approval.job_id = $5
      AND approval.manifest_sha256 = manifest.sha256 AND approval.provider_id = $6 AND approval.model_id = $7
    WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $2, $3, $4)
      AND manifest.snapshot_version = 1
  `, [job.projectId, job.episodeId, job.shotId, job.manifestId, job.jobId, worker.providerId, worker.modelId])
  if (!row || row.snapshot.id !== job.manifestId || row.snapshot.projectId !== job.projectId
    || row.snapshot.episodeId !== job.episodeId || row.snapshot.shot.id !== job.shotId
    || row.snapshot.generation?.kind !== worker.kind
    || !verifyShotManifestHash(row.snapshot, row.sha256)) return undefined
  return row.snapshot
}

async function renderImageJob(job: ClaimedJob, manifest: ShotManifest): Promise<LocalResult> {
  const signal = AbortSignal.timeout(10_000)
  const { taskId } = await localImageProvider.submit({
    requestId: job.jobId, modelId: localImageModelId, manifest, references: [],
  }, signal)
  const status = await localImageProvider.status(taskId, signal)
  if (status.state !== 'succeeded' || status.actualUnits !== 0) throw new Error('Local image did not finish at zero units.')
  const result = await localImageProvider.result(taskId, status.resultId, signal)
  const image = prepareImage(`shot-${job.shotId}-placeholder.png`, Buffer.from(result.bytes))
  if (image.metadata.mime !== result.mime) throw new Error('Local image result format does not match its metadata.')
  return {
    taskId,
    async save(client, projectId) {
      await saveGeneratedImage(client, projectId, image)
      return image.metadata.id
    },
  }
}

async function renderVideoJob(job: ClaimedJob, manifest: ShotManifest): Promise<LocalResult> {
  const pinned = manifest.generation?.sourceImage
  let source: { bytes: Buffer; mime: ShotVideoSource['mime'] } | undefined
  if (pinned) {
    const bytes = await readPinnedVideoSource(pool, manifest, pinned, true)
    if (!bytes) throw new Error('Locked video source bytes are missing.')
    source = { bytes, mime: pinned.mime }
  }
  const { taskId, bytes } = await renderLocalVideo(manifest, job.jobId, AbortSignal.timeout(40_000), source)
  return {
    taskId, sourceImageId: pinned?.candidateId,
    save: (client, projectId) => saveGeneratedVideo(client, projectId, bytes),
  }
}

async function renderRegionJob(job: ClaimedJob, manifest: ShotManifest): Promise<LocalResult> {
  const { rows: [source] } = await pool.query<{
    region: ImageEditRegion; asset_id: string; content: Buffer; size_bytes: string; sha256: string
  }>(`
    SELECT edit.region, edit.asset_id, bytes.content, media.size_bytes, media.sha256
    FROM manju_domain.generation_image_edits edit
    JOIN manju_domain.shot_candidates candidate
      ON (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.id)
       = (edit.project_id, edit.episode_id, edit.shot_id, edit.source_candidate_id)
    JOIN manju_domain.generation_jobs source_job
      ON (source_job.project_id, source_job.episode_id, source_job.shot_id, source_job.id)
       = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
    JOIN manju_domain.media_files media ON (media.project_id, media.id) = (candidate.project_id, candidate.media_id)
    JOIN public.project_media bytes ON (bytes.project_id, bytes.id) = (media.project_id, media.id)
    WHERE (edit.project_id, edit.episode_id, edit.shot_id, edit.job_id) = ($1, $2, $3, $4)
      AND source_job.manifest_id = $5 AND candidate.kind = 'image' AND media.mime_type = 'image/png'
  `, [job.projectId, job.episodeId, job.shotId, job.jobId, job.manifestId])
  if (!source || !manifest.generation?.scope.changeableAssetIds.includes(source.asset_id)
    || source.content.length !== Number(source.size_bytes)
    || createHash('sha256').update(source.content).digest('hex') !== source.sha256) {
    throw new Error('Local edit source could not be verified.')
  }
  const content = await renderLocalImageRegion(source.content, source.region, AbortSignal.timeout(10_000))
  const image = prepareImage(`shot-${job.shotId}-region.png`, content)
  return {
    taskId: `local-image-region-v1.${job.jobId}`,
    async save(client, projectId) {
      await saveGeneratedImage(client, projectId, image)
      return image.metadata.id
    },
  }
}

async function executeNext(worker: LocalWorker): Promise<boolean> {
  const job = await claimLocalGenerationJob(worker.kind, worker.providerId, worker.modelId, worker.leaseMs)
  if (!job) return false
  if (job.attempt > maxLocalAttempts) {
    await finishGenerationJob(job, { state: 'failed', actualUnits: 0, failureCode: 'recovery_limit' })
    return true
  }
  const manifest = await loadManifest(job, worker)
  if (!manifest) {
    await finishGenerationJob(job, { state: 'failed', actualUnits: 0, failureCode: 'invalid_plan' })
    return true
  }
  const output = await worker.render(job, manifest).catch(() => undefined)
  if (!output || (job.externalTaskId && job.externalTaskId !== output.taskId)) {
    await finishGenerationJob(job, { state: 'failed', actualUnits: 0, failureCode: 'execution_failed' })
    return true
  }

  if (!job.externalTaskId) await recordGenerationSubmission(job, output.taskId)
  await finishGenerationJob(job, { state: 'succeeded', actualUnits: 0 }, async (client) => {
    const mediaId = await output.save(client, job.projectId)
    await client.query(`
      INSERT INTO manju_domain.shot_candidates (project_id, episode_id, shot_id, id, job_id, kind, media_id, source_image_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [job.projectId, job.episodeId, job.shotId, randomUUID(), job.jobId, job.kind, mediaId, output.sourceImageId ?? null])
  })
  return true
}

function startWorker(worker: LocalWorker): () => Promise<void> {
  let stopping = false
  let warningLogged = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined

  async function tick() {
    let delay = pollIntervalMs
    try {
      if (await executeNext(worker)) delay = 0
      warningLogged = false
    } catch (cause) {
      if (!(cause instanceof HttpError && cause.status === 409)) {
        if (!warningLogged) console.warn(`本地${worker.kind === 'image' ? '图片' : '视频'}任务暂不可处理，稍后重试。`)
        warningLogged = true
      }
    }
    schedule(delay)
  }

  function schedule(delay: number) {
    if (stopping) return
    timer = setTimeout(() => {
      timer = undefined
      active = tick()
    }, delay)
    timer.unref()
  }

  schedule(0)
  return async () => {
    stopping = true
    if (timer) clearTimeout(timer)
    await active
  }
}

export function startLocalGenerationJobs(): () => Promise<void> {
  isLocalVideoAvailable()
  const stopImages = startWorker({
    kind: 'image', providerId: localImageProvider.id, modelId: localImageModelId, leaseMs: 30_000, render: renderImageJob,
  })
  const stopVideos = startWorker({
    kind: 'video', providerId: localVideoProviderId, modelId: localVideoModelId, leaseMs: 60_000, render: renderVideoJob,
  })
  const stopRegionEdits = startWorker({
    kind: 'image', providerId: localImageProvider.id, modelId: localImageEditModelId, leaseMs: 30_000, render: renderRegionJob,
  })
  return async () => { await Promise.all([stopImages(), stopVideos(), stopRegionEdits()]) }
}
