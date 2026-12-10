import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { ShotGenerationReference, ShotManifest } from '../shared/domain.ts'
import { configuredImageModel, generateAgnesImage } from './agnes-image-provider.ts'
import { signedAgnesMediaUrl } from './agnes-media.ts'
import {
  AgnesFrameUnavailable, agnesVideoModelOptions, agnesVideoReferences, downloadAgnesVideo, readAgnesVideoStatus, submitAgnesVideo,
} from './agnes-video-provider.ts'
import { AgnesHttpError, AgnesOutputError, agnesVideoPollWindowMs, imageModelConfig, isAgnesSubmissionRefused, videoModelConfigs } from './agnes.ts'
import type { MediaModelConfig } from './agnes.ts'
import { pool } from './db.ts'
import { saveGeneratedVideo } from './generated-video.ts'
import { loadApprovedGeneration, writeGenerationCandidate } from './generation-artifacts.ts'
import { readGenerationReferences } from './generation-references.ts'
import {
  claimProviderGenerationJob, deferProviderPolling, finishGenerationJob, markProviderGenerationUncertain,
  recordGenerationSubmission, renewProviderSubmissionLease,
} from './generation-worker.ts'
import type { ClaimedJob, GenerationWorkerTarget } from './generation-worker.ts'
import { HttpError } from './http.ts'
import { imageModelOptions } from './image-provider.ts'
import { prepareImage, saveGeneratedImage } from './media.ts'
import { readPinnedVideoSource } from './video-source.ts'

const imageRequestMs = 180_000
const videoRequestMs = 20_000
const imageLeaseMs = imageRequestMs + 30_000
const videoLeaseMs = 65_000
type ApprovedManifest = ShotManifest & {
  generation: NonNullable<ShotManifest['generation']>
  referenceMedia: NonNullable<ShotManifest['referenceMedia']>
}

function isApprovedManifest(manifest: ShotManifest, job: ClaimedJob): manifest is ApprovedManifest {
  return manifest.generation?.scope.mode === 'full_shot' && manifest.generation.scope.shotId === job.shotId
    && Array.isArray(manifest.referenceMedia)
}

async function lockedImageBytes(projectId: string, references: readonly ShotGenerationReference[]) {
  if (!references.length) return []
  const { rows } = await pool.query<{ id: string; mime: string; content: Buffer }>(`
    SELECT id, mime, content FROM public.project_media
    WHERE project_id = $1 AND id = ANY($2::uuid[])
  `, [projectId, references.map(({ mediaId }) => mediaId)])
  const byId = new Map(rows.map((row) => [row.id, row]))
  return references.map((pin) => {
    const row = byId.get(pin.mediaId)
    if (!row || row.mime !== pin.mime || row.content.length !== pin.size
      || createHash('sha256').update(row.content).digest('hex') !== pin.sha256) {
      throw new HttpError(422, 'Agnes 图片参考素材无法校验。')
    }
    return { ...pin, bytes: row.content }
  })
}

function failBeforeSubmission(job: ClaimedJob) {
  return finishGenerationJob(job, { state: 'failed', actualUnits: 0, failureCode: 'invalid_plan' })
}

async function handleSubmissionError(job: ClaimedJob, error: unknown) {
  const diagnosis = error instanceof AgnesHttpError ? `HTTP ${error.status}`
    : error instanceof AgnesOutputError ? error.message
      : error instanceof Error ? error.name : 'Unknown error'
  console.warn('Media provider submission failed', { jobId: job.jobId, diagnosis })
  if (isAgnesSubmissionRefused(error)) {
    await finishGenerationJob(job, { state: 'failed', actualUnits: 0, failureCode: 'execution_failed' })
    return
  }
  // Without a receipt a timed-out submission might have run. The application never sends it again automatically.
  await markProviderGenerationUncertain(job)
}

async function executeImage(job: ClaimedJob, manifest: ApprovedManifest, reservedUnits: number) {
  if (!imageModelConfig) return failBeforeSubmission(job)
  const imageBaseUrl = imageModelConfig.baseUrl
  let locked: Awaited<ReturnType<typeof lockedImageBytes>>
  try {
    const references = await readGenerationReferences(pool, manifest, manifest.referenceMedia)
    const option = imageModelOptions({ ...manifest.generation.parameters, references })
      .find(({ providerId, modelId }) => providerId === imageModelConfig.providerId && modelId === configuredImageModel.id)
    if (option?.estimatedUnits !== reservedUnits) return failBeforeSubmission(job)
    locked = await lockedImageBytes(job.projectId, references)
  } catch (error) {
    if (error instanceof HttpError) return failBeforeSubmission(job)
    throw error
  }
  await renewProviderSubmissionLease(job, imageLeaseMs)
  let image: ReturnType<typeof prepareImage>
  let hostedUrl: string | undefined
  try {
    const result = await generateAgnesImage({
      requestId: job.jobId, modelId: configuredImageModel.id, manifest, references: locked,
    }, AbortSignal.timeout(imageRequestMs))
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[result.mime]
    image = prepareImage(`shot-${job.shotId}-model.${extension}`, result.bytes)
    hostedUrl = result.hostedUrl
    if (image.metadata.mime !== result.mime) throw new Error('Agnes image result format differs from its metadata.')
  } catch (error) {
    return handleSubmissionError(job, error)
  }
  const saveResult = () => finishGenerationJob(job, { state: 'succeeded', actualUnits: reservedUnits }, async (client) => {
    await saveGeneratedImage(client, job.projectId, image)
    if (hostedUrl) {
      await client.query(`UPDATE public.project_media SET agnes_image_url = $3, agnes_image_base_url = $4
        WHERE project_id = $1 AND id = $2`, [job.projectId, image.metadata.id, hostedUrl, imageBaseUrl])
    }
    await writeGenerationCandidate(client, job, image.metadata.id)
  })
  try {
    await saveResult()
  } catch (error) {
    if (error instanceof HttpError) throw error
    // The image API is synchronous. Reattempt persistence using the same bytes and lease, with no new provider request.
    await wait(500)
    await saveResult()
  }
}

async function submitVideo(job: ClaimedJob, manifest: ApprovedManifest, config: MediaModelConfig, reservedUnits: number) {
  const { modelId, providerId, protocol } = config
  let firstFrameUrl: string | undefined
  let hostedFrameUrl: string | undefined
  let firstFrameBytes: Buffer | undefined
  let referenceUrls: { mediaId: string; url: string }[] = []
  try {
    const { sourceImage, parameters } = manifest.generation
    const references = await readGenerationReferences(pool, manifest, manifest.referenceMedia)
    const pinned = sourceImage && await readPinnedVideoSource(pool, manifest, sourceImage, protocol === 'compatible')
    const requirements = { ...parameters, sourceImage, references, hasHostedFrame: Boolean(pinned?.hostedUrl) }
    const option = agnesVideoModelOptions(requirements).find((model) => model.modelId === modelId && model.providerId === providerId)
    if (option?.estimatedUnits !== reservedUnits) return failBeforeSubmission(job)
    if (sourceImage) {
      if (protocol === 'agnes' && pinned?.hostedUrl) hostedFrameUrl = pinned.hostedUrl
      else if (protocol === 'agnes') firstFrameUrl = signedAgnesMediaUrl(job, sourceImage)
      else if (pinned?.bytes) firstFrameBytes = pinned.bytes
      else return failBeforeSubmission(job)
    }
    if (protocol === 'agnes') {
      referenceUrls = agnesVideoReferences(requirements).map((pin) => ({ mediaId: pin.mediaId, url: signedAgnesMediaUrl(job, pin) }))
    }
  } catch (error) {
    if (error instanceof HttpError) return failBeforeSubmission(job)
    throw error
  }
  await renewProviderSubmissionLease(job, videoLeaseMs)
  let receipt: { taskId: string }
  try {
    // A hosted first frame requires one preflight download followed by the video request.
    const deadline = AbortSignal.timeout(hostedFrameUrl ? 2 * videoRequestMs : videoRequestMs)
    receipt = await submitAgnesVideo({ modelId, manifest, firstFrameUrl, hostedFrameUrl, firstFrameBytes, references: referenceUrls }, deadline)
  } catch (error) {
    if (error instanceof AgnesFrameUnavailable) return failBeforeSubmission(job)
    return handleSubmissionError(job, error)
  }
  await recordGenerationSubmission(job, receipt.taskId, agnesVideoPollWindowMs)
  await deferProviderPolling(job, 2_000)
}

async function pollVideo(job: ClaimedJob, manifest: ShotManifest, modelId: string, taskId: string, reservedUnits: number) {
  let bytes: Buffer
  try {
    const status = await readAgnesVideoStatus(modelId, taskId, AbortSignal.timeout(videoRequestMs))
    if (status.state === 'pending') return deferProviderPolling(job, 2_000)
    if (status.state === 'failed') {
      // App generation units cover usable output. Supplier charges are tracked on the Agnes account separately.
      return finishGenerationJob(job, { state: 'failed', actualUnits: 0, failureCode: 'execution_failed' })
    }
    bytes = await downloadAgnesVideo(modelId, taskId, status.url, AbortSignal.timeout(videoRequestMs))
  } catch (error) {
    if (error instanceof AgnesOutputError) {
      console.warn('Video provider output could not be saved', { jobId: job.jobId, diagnosis: error.message })
      return markProviderGenerationUncertain(job)
    }
    return deferProviderPolling(job, 15_000)
  }
  await finishGenerationJob(job, { state: 'succeeded', actualUnits: reservedUnits }, async (client) => {
    const mediaId = await saveGeneratedVideo(client, job.projectId, bytes)
    await writeGenerationCandidate(client, job, mediaId, manifest.generation?.sourceImage?.candidateId)
  })
}

async function executeNext(worker: GenerationWorkerTarget, config: MediaModelConfig): Promise<boolean> {
  const job = await claimProviderGenerationJob(worker, worker.kind === 'image' ? imageLeaseMs : videoLeaseMs)
  if (!job) return false
  const approved = await loadApprovedGeneration(job, worker)
  if (!approved || !isApprovedManifest(approved.manifest, job)) {
    if (job.externalTaskId) await markProviderGenerationUncertain(job)
    else await failBeforeSubmission(job)
    return true
  }
  const { manifest, reservedUnits } = approved
  if (worker.kind === 'image') await executeImage(job, manifest, reservedUnits)
  else if (job.externalTaskId) await pollVideo(job, manifest, worker.modelId, job.externalTaskId, reservedUnits)
  else await submitVideo(job, manifest, config, reservedUnits)
  return true
}

function startWorker(kind: GenerationWorkerTarget['kind'], config: MediaModelConfig): () => Promise<void> {
  let stopping = false
  let warningLogged = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  const worker = { kind, modelId: config.modelId, providerId: config.providerId }

  async function tick() {
    let delay = 1_000
    try {
      if (await executeNext(worker, config)) delay = 0
      warningLogged = false
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409)) {
        if (!warningLogged) console.warn('模型生成任务暂不可处理，稍后重新检查。')
        warningLogged = true
      }
    }
    schedule(delay)
  }

  function schedule(delay: number) {
    if (stopping) return
    timer = setTimeout(() => { active = tick() }, delay)
    timer.unref()
  }

  schedule(0)
  return async () => {
    stopping = true
    if (timer) clearTimeout(timer)
    await active
  }
}

export function startAgnesGenerationJobs(): (() => Promise<void>) | null {
  if (!imageModelConfig && !videoModelConfigs.length) return null
  const stopWorkers = [
    ...(imageModelConfig ? [startWorker('image', imageModelConfig)] : []),
    ...videoModelConfigs.map(config => startWorker('video', config)),
  ]
  return async () => { await Promise.all(stopWorkers.map((stop) => stop())) }
}
