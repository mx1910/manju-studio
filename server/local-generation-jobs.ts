import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ShotManifest } from '../shared/domain.ts'
import { pool } from './db.ts'
import { saveGeneratedVideo } from './generated-video.ts'
import { claimLocalGenerationJob, finishGenerationJob, recordGenerationSubmission } from './generation-worker.ts'
import type { ClaimedJob } from './generation-worker.ts'
import { HttpError } from './http.ts'
import { localImageModelId, localImageProvider } from './local-image-provider.ts'
import { isLocalVideoAvailable, localVideoModelId, localVideoProviderId, renderLocalVideo } from './local-video-provider.ts'
import { prepareImage, saveGeneratedImage } from './media.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

const pollIntervalMs = 750
const maxLocalAttempts = 3

type LocalResult = { taskId: string; save: (client: PoolClient, projectId: string) => Promise<string> }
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
  const { taskId, bytes } = await renderLocalVideo(manifest, job.jobId, AbortSignal.timeout(40_000))
  return { taskId, save: (client, projectId) => saveGeneratedVideo(client, projectId, bytes) }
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
      INSERT INTO manju_domain.shot_candidates (project_id, episode_id, shot_id, id, job_id, kind, media_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [job.projectId, job.episodeId, job.shotId, randomUUID(), job.jobId, job.kind, mediaId])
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
  return async () => { await Promise.all([stopImages(), stopVideos()]) }
}
