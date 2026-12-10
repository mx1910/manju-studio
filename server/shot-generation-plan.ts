import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ShotImagePlan, ShotManifest, ShotVideoPlan, User } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { agnesVideoModelOptions } from './agnes-video-provider.ts'
import { pool } from './db.ts'
import { submitConfirmedGenerationJob } from './generation-jobs.ts'
import { readGenerationReferences } from './generation-references.ts'
import { HttpError } from './http.ts'
import { imageModelOptions } from './image-provider.ts'
import { isLocalVideoAvailable, localVideoModelId, localVideoProviderId, maxLocalVideoSeconds } from './local-video-provider.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'
import { textModelActive } from './text-model.ts'
import { readPinnedVideoSource } from './video-source.ts'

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
type ManifestRow = { snapshot: ShotManifest; sha256: string; snapshot_version: number; archived: boolean; short_film: boolean; available_units: string }
type GenerationKind = 'image' | 'video'
const generationLabels = { image: '图片', video: '视频' }

function projectShot(params: unknown) {
  const parsed = scope.safeParse(params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头。')
  return { projectId: parsed.data.id, shotId: parsed.data.shotId }
}

async function readGenerationPlan(
  database: Pick<PoolClient, 'query'>,
  { projectId, shotId, manifestId, accountId }: PlanScope,
  kind: GenerationKind,
): Promise<ShotImagePlan | ShotVideoPlan> {
  const { rows: [entry] } = await database.query<ManifestRow>(`
    SELECT manifest.snapshot, manifest.sha256, manifest.snapshot_version,
           shot.archived_at IS NOT NULL AS archived,
           EXISTS (SELECT 1 FROM manju_domain.short_film_briefs brief WHERE brief.project_id = manifest.project_id) AS short_film,
           COALESCE(budget.available_units, 0)::text AS available_units
    FROM manju_domain.generation_manifests manifest
    JOIN public.projects project ON project.id = manifest.project_id AND project.owner_id = $4
    LEFT JOIN manju_domain.generation_budgets budget ON budget.account_id = project.owner_id
    JOIN manju_domain.shots shot
      ON (shot.project_id, shot.episode_id, shot.id) = (manifest.project_id, manifest.episode_id, manifest.shot_id)
    WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $1, $2, $3)
  `, [projectId, shotId, manifestId, accountId])
  if (!entry) throw new HttpError(404, '找不到这个镜头的生产清单。')
  if (entry.archived) throw new HttpError(409, '请先恢复此镜头，再检查生成条件。')
  const { snapshot } = entry
  if (entry.snapshot_version !== 1 || snapshot.schemaVersion !== 1 || !snapshot.generation
    || !snapshot.shotRevisionId || !snapshot.stateSnapshot || !Array.isArray(snapshot.referenceMedia)) {
    throw new HttpError(409, '请先创建带有生成参数和参考图记录的生产清单。')
  }
  if (snapshot.generation.kind !== kind) throw new HttpError(422, `请先选择${generationLabels[kind]}类型的生产清单。`)
  if (snapshot.id !== manifestId || snapshot.projectId !== projectId || snapshot.episodeId !== projectId
    || snapshot.shot.id !== shotId || snapshot.generation.scope?.mode !== 'full_shot' || snapshot.generation.scope.shotId !== shotId
    || !verifyShotManifestHash(snapshot, entry.sha256)) {
    throw new HttpError(409, '镜头清单校验未通过，请重新创建清单。')
  }

  const { aspect, seed, durationSeconds } = snapshot.generation.parameters
  const references = await readGenerationReferences(database, snapshot, snapshot.referenceMedia)
  const sourceImage = kind === 'video' ? snapshot.generation.sourceImage : undefined
  const attachedReferences = sourceImage ? [] : references
  const common = {
    manifestId, manifestHash: entry.sha256, aspect, seed, referenceCount: attachedReferences.length, references: attachedReferences,
    availableUnits: entry.available_units,
  }
  const requireDirection = (models: ShotImagePlan['models']) => {
    if (!entry.short_film || snapshot.shotDirection || snapshot.generation?.purpose === 'standalone') return models
    const reason = textModelActive ? '请重新准备本镜的生成清单，先核对分镜意图。' : '请配置文本模型后重新准备生成，让片场先核对分镜意图。'
    return models.map(model => model.providerId === 'local' ? model : {
      ...model, estimatedUnits: null, incompatibilities: [...model.incompatibilities, reason],
    })
  }
  if (kind === 'image') return { ...common, models: requireDirection(imageModelOptions({ aspect, seed, references })) }

  const pinnedSource = sourceImage && await readPinnedVideoSource(database, snapshot, sourceImage, false)
  const supportedDuration = Number.isSafeInteger(durationSeconds) && durationSeconds >= 1 && durationSeconds <= maxLocalVideoSeconds
  return {
    ...common, durationSeconds,
    ...(sourceImage ? { sourceImage } : {}),
    models: requireDirection([...(isLocalVideoAvailable() ? [{
      providerId: localVideoProviderId, providerName: '本地预览', modelId: localVideoModelId,
      modelName: sourceImage ? '本地首帧演示短片' : '本地演示短片',
      incompatibilities: supportedDuration ? [] : [`本地演示短片支持 1 至 ${maxLocalVideoSeconds} 秒。`],
      estimatedUnits: supportedDuration ? 0 : null,
    }] : []), ...agnesVideoModelOptions({ aspect, seed, durationSeconds, references, sourceImage, hasHostedFrame: Boolean(pinnedSource?.hostedUrl) })]),
  }
}

function generationPlanRouter(kind: GenerationKind) {
  const router = Router({ mergeParams: true })
  router.get('/', async (req, res) => {
    const { manifestId } = planQuery.parse(req.query)
    const { id: accountId } = res.locals.user as User
    const plan = await readGenerationPlan(pool, { ...projectShot(req.params), manifestId, accountId }, kind)
    res.set('Cache-Control', 'no-store').json(plan)
  })

  router.post('/confirm', async (req, res) => {
    const { projectId, shotId } = projectShot(req.params)
    const { id: accountId } = res.locals.user as User
    const { manifestId, manifestHash, providerId, modelId, expectedUnits, requestId } = approvalInput.parse(req.body)
    const job = await submitConfirmedGenerationJob({
      projectId, episodeId: projectId, shotId, manifestId, userId: accountId, idempotencyKey: requestId, reservedUnits: expectedUnits, kind,
    }, {
      providerId, modelId, manifestHash,
      async checkCurrentQuote(client) {
        const plan = await readGenerationPlan(client, { projectId, shotId, manifestId, accountId }, kind)
        if (plan.manifestHash !== manifestHash) throw new HttpError(409, '生产清单已变化，请重新检查并确认。')
        if (!plan.models.length) throw new HttpError(409, `${generationLabels[kind]}生成服务待配置。`)
        const model = plan.models.find((option) => option.providerId === providerId && option.modelId === modelId)
        if (!model || model.incompatibilities.length || model.estimatedUnits !== expectedUnits) {
          throw new HttpError(409, '模型能力或预计用量已变化，请重新检查并确认。')
        }
      },
    })
    res.set('Cache-Control', 'no-store').json(job)
  })
  return router
}

export const shotImagePlanRouter = generationPlanRouter('image')
export const shotVideoPlanRouter = generationPlanRouter('video')
