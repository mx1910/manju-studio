import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ShotImagePlan, ShotManifest, User } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { pool } from './db.ts'
import { submitConfirmedImageJob } from './generation-jobs.ts'
import { HttpError } from './http.ts'
import { imageModelOptions } from './image-provider.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const scope = z.object({ id: uuid, shotId: uuid })
const planQuery = z.strictObject({ manifestId: uuid })
const approvalInput = planQuery.extend({
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/u),
  providerId: z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/u),
  modelId: z.string().min(1).max(128).refine((id) => id === id.trim() && !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(id)),
  expectedUnits: z.number().int().min(0).max(maxGenerationUnits),
  requestId: uuid,
})
type PlanScope = { projectId: string; shotId: string; manifestId: string; accountId: string }
type ManifestRow = { snapshot: ShotManifest; sha256: string; snapshot_version: number; archived: boolean }

function projectShot(params: unknown) {
  const parsed = scope.safeParse(params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头。')
  return { projectId: parsed.data.id, shotId: parsed.data.shotId }
}

async function readImagePlan(
  database: Pick<PoolClient, 'query'>,
  { projectId, shotId, manifestId, accountId }: PlanScope,
): Promise<ShotImagePlan> {
  const { rows: [entry] } = await database.query<ManifestRow>(`
    SELECT manifest.snapshot, manifest.sha256, manifest.snapshot_version,
           shot.archived_at IS NOT NULL AS archived
    FROM manju_domain.generation_manifests manifest
    JOIN public.projects project ON project.id = manifest.project_id AND project.owner_id = $4
    JOIN manju_domain.shots shot
      ON (shot.project_id, shot.episode_id, shot.id) = (manifest.project_id, manifest.episode_id, manifest.shot_id)
    WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $1, $2, $3)
  `, [projectId, shotId, manifestId, accountId])
  if (!entry) throw new HttpError(404, '找不到这个镜头的生产清单。')
  if (entry.archived) throw new HttpError(409, '请先恢复此镜头，再检查生成条件。')
  const { snapshot } = entry
  if (entry.snapshot_version !== 1 || snapshot.schemaVersion !== 1 || !snapshot.generation
    || !snapshot.shotRevisionId || !snapshot.stateSnapshot || !Array.isArray(snapshot.referenceMedia)) {
    throw new HttpError(409, '请先创建带有生成参数和参考图记录的图片生产清单。')
  }
  if (snapshot.generation.kind !== 'image') throw new HttpError(422, '请先选择图片类型的生产清单。')
  if (snapshot.id !== manifestId || snapshot.projectId !== projectId || snapshot.episodeId !== projectId
    || snapshot.shot.id !== shotId || snapshot.generation.scope?.mode !== 'full_shot' || snapshot.generation.scope.shotId !== shotId
    || !verifyShotManifestHash(snapshot, entry.sha256)) {
    throw new HttpError(409, '镜头清单校验未通过，请重新创建清单。')
  }

  const { aspect, seed } = snapshot.generation.parameters
  return {
    manifestId, manifestHash: entry.sha256, aspect, seed, referenceCount: snapshot.referenceMedia.length,
    models: imageModelOptions({ aspect, seed, references: snapshot.referenceMedia }),
  }
}

export const shotImagePlanRouter = Router({ mergeParams: true })

shotImagePlanRouter.get('/', async (req, res) => {
  const { manifestId } = planQuery.parse(req.query)
  const { id: accountId } = res.locals.user as User
  const plan = await readImagePlan(pool, { ...projectShot(req.params), manifestId, accountId })
  res.set('Cache-Control', 'no-store').json(plan)
})

shotImagePlanRouter.post('/confirm', async (req, res) => {
  const { projectId, shotId } = projectShot(req.params)
  const { id: accountId } = res.locals.user as User
  const { manifestId, manifestHash, providerId, modelId, expectedUnits, requestId } = approvalInput.parse(req.body)
  const job = await submitConfirmedImageJob({
    projectId, episodeId: projectId, shotId, manifestId, userId: accountId, idempotencyKey: requestId, reservedUnits: expectedUnits,
  }, {
    providerId, modelId, manifestHash,
    async checkCurrentQuote(client) {
      const plan = await readImagePlan(client, { projectId, shotId, manifestId, accountId })
      if (plan.manifestHash !== manifestHash) throw new HttpError(409, '生产清单已变化，请重新检查并确认。')
      if (!plan.models.length) throw new HttpError(409, '图片生成服务待配置。')
      const model = plan.models.find((option) => option.providerId === providerId && option.modelId === modelId)
      if (!model || model.incompatibilities.length || model.estimatedUnits !== expectedUnits) {
        throw new HttpError(409, '模型能力或预计用量已变化，请重新检查并确认。')
      }
    },
  })
  res.set('Cache-Control', 'no-store').json(job)
})
