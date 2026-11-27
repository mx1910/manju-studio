import type { RequestHandler } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ShotManifest, User } from '../shared/domain.ts'
import { submitConfirmedGenerationJob } from './generation-jobs.ts'
import { HttpError } from './http.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

export const localImageEditModelId = 'image-region-placeholder'
const uuid = z.uuid().transform((value) => value.toLowerCase())
const scope = z.object({ id: uuid, shotId: uuid, candidateId: uuid })
const percent = z.number().int().min(0).max(99)
const span = z.number().int().min(1).max(100)
const request = z.strictObject({
  manifestId: uuid,
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/u),
  requestId: uuid,
  assetId: uuid,
  instruction: z.string().trim().min(1).max(1000).refine((value) => !/[\0\uD800-\uDFFF]/u.test(value)),
  region: z.strictObject({ x: percent, y: percent, width: span, height: span })
    .refine(({ x, y, width, height }) => x + width <= 100 && y + height <= 100),
})

async function loadSourceManifest(client: PoolClient, projectId: string, shotId: string, candidateId: string) {
  const { rows: [entry] } = await client.query<{ id: string; snapshot: ShotManifest; sha256: string }>(`
    SELECT manifest.id, manifest.snapshot, manifest.sha256
    FROM manju_domain.shot_candidates candidate
    JOIN manju_domain.generation_jobs job
      ON (job.project_id, job.episode_id, job.shot_id, job.id)
       = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
    JOIN manju_domain.generation_manifests manifest
      ON (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id)
       = (job.project_id, job.episode_id, job.shot_id, job.manifest_id)
    JOIN manju_domain.generation_job_approvals approval
      ON (approval.project_id, approval.job_id) = (job.project_id, job.id)
    WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.id) = ($1, $1, $2, $3)
      AND candidate.kind = 'image' AND manifest.snapshot_version = 1
      AND approval.provider_id = 'local' AND approval.model_id IN ('placeholder', $4)
  `, [projectId, shotId, candidateId, localImageEditModelId])
  if (!entry) throw new HttpError(404, '找不到这个镜头可局部修改的本地候选。')
  return entry
}

export const requestLocalImageEdit: RequestHandler = async (req, res) => {
  const parsed = scope.safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头的候选。')
  const { id: projectId, shotId, candidateId } = parsed.data
  const { id: accountId } = res.locals.user as User
  const { manifestId, manifestHash, requestId, assetId, region, instruction } = request.parse(req.body)
  const job = await submitConfirmedGenerationJob({
    projectId, episodeId: projectId, shotId, manifestId, userId: accountId, idempotencyKey: requestId,
    kind: 'image', reservedUnits: 0,
  }, {
    providerId: 'local', modelId: localImageEditModelId, manifestHash,
    edit: { sourceCandidateId: candidateId, assetId, region, instruction },
    async checkCurrentQuote(client) {
      const { id, snapshot, sha256 } = await loadSourceManifest(client, projectId, shotId, candidateId)
      const generation = snapshot.generation
      if (id !== manifestId || sha256 !== manifestHash || !verifyShotManifestHash(snapshot, sha256)
        || snapshot.id !== id || snapshot.projectId !== projectId || snapshot.shot.id !== shotId
        || generation?.kind !== 'image' || generation.scope.shotId !== shotId) {
        throw new HttpError(409, '源候选与所选图片清单不一致。')
      }
      if (!generation.scope.changeableAssetIds.includes(assetId)
        || !snapshot.assets.some((asset) => asset.id === assetId && asset.localChange === 'allowed')) {
        throw new HttpError(422, '所选资产在此次清单中未开放局部修改。')
      }
    },
  })
  res.json(job)
}
