import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import type { ShotManifest } from '../shared/domain.ts'
import { agnesMediaOrigin, nativeVideoModelConfig, videoModelConfigs } from './agnes.ts'
import { pool } from './db.ts'
import type { ClaimedJob } from './generation-worker.ts'
import { HttpError } from './http.ts'
import { MAX_MEDIA_SIZE } from './media.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

type MediaPin = { mediaId: string; mime: string; size: number; sha256: string }
type LinkScope = { projectId: string; jobId: string; mediaId: string }
type MediaRow = {
  snapshot: ShotManifest
  manifest_sha256: string
  manifest_id: string
  episode_id: string
  shot_id: string
  mime_type: string
  size_bytes: number
  content: Buffer
}

const linkLifetimeSeconds = 60 * 60
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const id = z.uuid().refine((value) => value === value.toLowerCase())
const linkScope = z.object({ projectId: id, jobId: id, mediaId: id })
const query = z.strictObject({
  expires: z.string().regex(/^[1-9][0-9]{0,11}$/u),
  sha256: digest,
  signature: digest,
})
const imageMimes = new Set(['image/png', 'image/jpeg', 'image/webp'])
const missingMedia = () => new HttpError(404, '找不到可以提供给 Agnes 的参考图。')

function mediaPath({ projectId, jobId, mediaId }: LinkScope): string {
  return `/api/provider-media/agnes/${projectId}/${jobId}/${mediaId}`
}

function sign(apiKey: string, path: string, expires: string, sha256: string): Buffer {
  const key = createHmac('sha256', apiKey).update('manju:agnes-media:v1').digest()
  return createHmac('sha256', key).update(`${path}\n${expires}\n${sha256}`).digest()
}

export function signedAgnesMediaUrl(job: ClaimedJob, pin: MediaPin): string {
  if (!agnesMediaOrigin || !nativeVideoModelConfig || job.kind !== 'video' || !imageMimes.has(pin.mime)
    || !digest.safeParse(pin.sha256).success || !Number.isSafeInteger(pin.size) || pin.size < 1 || pin.size > MAX_MEDIA_SIZE) {
    throw missingMedia()
  }
  const scope = linkScope.parse({ projectId: job.projectId, jobId: job.jobId, mediaId: pin.mediaId })
  const path = mediaPath(scope)
  const expires = String(Math.floor(Date.now() / 1000) + linkLifetimeSeconds)
  const url = new URL(path, agnesMediaOrigin)
  url.searchParams.set('expires', expires)
  url.searchParams.set('sha256', pin.sha256)
  url.searchParams.set('signature', sign(nativeVideoModelConfig.apiKey, path, expires, pin.sha256).toString('hex'))
  return url.href
}

export const agnesMediaRouter = Router()

agnesMediaRouter.get('/:projectId/:jobId/:mediaId', async (req, res) => {
  const scope = linkScope.safeParse(req.params)
  const link = query.safeParse(req.query)
  if (!agnesMediaOrigin || !nativeVideoModelConfig || !scope.success || !link.success) throw missingMedia()

  const { expires, sha256, signature } = link.data
  const now = Math.floor(Date.now() / 1000)
  if (Number(expires) <= now || Number(expires) > now + linkLifetimeSeconds
    || !timingSafeEqual(Buffer.from(signature, 'hex'), sign(nativeVideoModelConfig.apiKey, mediaPath(scope.data), expires, sha256))) {
    throw missingMedia()
  }

  const { projectId, jobId, mediaId } = scope.data
  const { rows: [media] } = await pool.query<MediaRow>(`
    SELECT manifest.snapshot, manifest.sha256 AS manifest_sha256, manifest.id AS manifest_id,
           job.episode_id, job.shot_id, media.mime_type, media.size_bytes::integer AS size_bytes, image.content
    FROM manju_domain.generation_jobs job
    JOIN manju_domain.generation_job_approvals approval
      ON (approval.project_id, approval.job_id) = (job.project_id, job.id)
    JOIN manju_domain.generation_manifests manifest
      ON (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id)
       = (job.project_id, job.episode_id, job.shot_id, job.manifest_id)
      AND manifest.sha256 = approval.manifest_sha256 AND manifest.snapshot_version = 1
    JOIN manju_domain.media_files media ON (media.project_id, media.id) = (job.project_id, $3)
      AND media.kind = 'image' AND media.sha256 = $4 AND media.size_bytes BETWEEN 1 AND $5
    JOIN public.project_media image ON (image.project_id, image.id) = (media.project_id, media.id)
      AND image.mime = media.mime_type AND octet_length(image.content) = media.size_bytes
    WHERE (job.project_id, job.id) = ($1, $2) AND job.kind = 'video' AND job.state IN ('running', 'uncertain')
      AND approval.provider_id = $6 AND approval.model_id = ANY($7::text[])
  `, [projectId, jobId, mediaId, sha256, MAX_MEDIA_SIZE, nativeVideoModelConfig.providerId,
    videoModelConfigs.filter(config => config.protocol === 'agnes').map(config => config.modelId)])
  if (!media || !imageMimes.has(media.mime_type)) throw missingMedia()

  const { snapshot } = media
  if (snapshot.id !== media.manifest_id || snapshot.projectId !== projectId || snapshot.episodeId !== media.episode_id
    || snapshot.shot.id !== media.shot_id || snapshot.schemaVersion !== 1 || snapshot.generation?.kind !== 'video'
    || snapshot.generation.scope.mode !== 'full_shot' || snapshot.generation.scope.shotId !== media.shot_id
    || !verifyShotManifestHash(snapshot, media.manifest_sha256)) throw missingMedia()

  const firstFrame = snapshot.generation.sourceImage
  const allowedPins = firstFrame ? [firstFrame] : snapshot.referenceMedia ?? []
  const pin = allowedPins.find((candidate) => candidate.mediaId === mediaId)
  if (!pin || pin.sha256 !== sha256 || pin.mime !== media.mime_type || pin.size !== media.size_bytes
    || media.content.length !== pin.size || createHash('sha256').update(media.content).digest('hex') !== sha256) throw missingMedia()

  res.set({
    'Cache-Control': 'private, no-store',
    'Content-Length': String(media.content.length),
    'Content-Type': media.mime_type,
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : media.content)
})
