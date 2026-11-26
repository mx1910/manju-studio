import { randomUUID } from 'node:crypto'
import type { ShotManifest } from '../shared/domain.ts'
import { pool } from './db.ts'
import { claimLocalImageJob, finishGenerationJob, recordGenerationSubmission } from './generation-worker.ts'
import type { ClaimedJob } from './generation-worker.ts'
import { localImageModelId, localImageProvider } from './local-image-provider.ts'
import { prepareImage, saveGeneratedImage } from './media.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

const pollIntervalMs = 750

async function loadManifest(job: ClaimedJob): Promise<ShotManifest | undefined> {
  const { rows: [row] } = await pool.query<{ snapshot: ShotManifest; sha256: string }>(`
    SELECT manifest.snapshot, manifest.sha256
    FROM manju_domain.generation_manifests manifest
    JOIN manju_domain.image_job_approvals approval
      ON approval.project_id = manifest.project_id AND approval.job_id = $5
      AND approval.manifest_sha256 = manifest.sha256 AND approval.provider_id = $6 AND approval.model_id = $7
    WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $2, $3, $4)
      AND manifest.snapshot_version = 1
  `, [job.projectId, job.episodeId, job.shotId, job.manifestId, job.jobId, localImageProvider.id, localImageModelId])
  if (!row || row.snapshot.id !== job.manifestId || row.snapshot.projectId !== job.projectId
    || row.snapshot.episodeId !== job.episodeId || row.snapshot.shot.id !== job.shotId
    || !verifyShotManifestHash(row.snapshot, row.sha256)) return undefined
  return row.snapshot
}

async function renderJob(job: ClaimedJob, manifest: ShotManifest) {
  const signal = AbortSignal.timeout(10_000)
  const { taskId } = await localImageProvider.submit({
    requestId: job.jobId, modelId: localImageModelId, manifest, references: [],
  }, signal)
  if (job.externalTaskId && job.externalTaskId !== taskId) throw new Error('Local image task receipt does not match its manifest.')
  const status = await localImageProvider.status(taskId, signal)
  if (status.state !== 'succeeded' || status.actualUnits !== 0) throw new Error('Local image did not finish at zero units.')
  const result = await localImageProvider.result(taskId, status.resultId, signal)
  const image = prepareImage(`shot-${job.shotId}-placeholder.png`, Buffer.from(result.bytes))
  if (image.metadata.mime !== result.mime) throw new Error('Local image result format does not match its metadata.')
  return { taskId, image }
}

async function executeNextImage(): Promise<boolean> {
  const job = await claimLocalImageJob(localImageProvider.id, localImageModelId)
  if (!job) return false
  const manifest = await loadManifest(job)
  const output = manifest && await renderJob(job, manifest).catch(() => undefined)
  if (!output) {
    await finishGenerationJob(job, { state: 'failed', actualUnits: 0 })
    return true
  }

  if (!job.externalTaskId) await recordGenerationSubmission(job, output.taskId)
  await finishGenerationJob(job, { state: 'succeeded', actualUnits: 0 }, async (client) => {
    await saveGeneratedImage(client, job.projectId, output.image)
    await client.query(`
      INSERT INTO manju_domain.shot_candidates (project_id, episode_id, shot_id, id, job_id, kind, media_id)
      VALUES ($1, $2, $3, $4, $5, 'image', $6)
    `, [job.projectId, job.episodeId, job.shotId, randomUUID(), job.jobId, output.image.metadata.id])
  })
  return true
}

export function startLocalImageJobs(): () => Promise<void> {
  let stopping = false
  let warningLogged = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined

  async function tick() {
    let delay = pollIntervalMs
    try {
      if (await executeNextImage()) delay = 0
      warningLogged = false
    } catch {
      if (!warningLogged) console.warn('本地图片任务暂不可处理，稍后重试。')
      warningLogged = true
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
