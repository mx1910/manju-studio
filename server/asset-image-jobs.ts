import { createHash, randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { AssetImageJob, AssetImageJobsView, AssetImageQuote, AssetType, User } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { agnesProviderId, imageModelConfig } from './agnes.ts'
import { recordProjectEvent } from './audit.ts'
import { canonicalJson } from './canonical-json.ts'
import { transaction } from './db.ts'
import { lockGenerationBudget, reserveGenerationUnits } from './generation-jobs.ts'
import { releaseGenerationReservation } from './generation-worker.ts'
import { HttpError } from './http.ts'
import { imageModelOptions } from './image-provider.ts'
import { MAX_ASSET_REFERENCES } from './media.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const routeScope = z.object({ id: uuid, assetId: uuid })
const quoteQuery = z.strictObject({ versionId: uuid })
const submit = z.strictObject({
  versionId: uuid,
  planHash: z.string().regex(/^[a-f0-9]{64}$/u),
  expectedUnits: z.number().int().positive().max(maxGenerationUnits),
  requestId: uuid,
})
export const assetImageSnapshotSchema = z.strictObject({
  prompt: z.string().min(1).max(12_000).refine(value => Boolean(value.trim()) && !/[\0\uD800-\uDFFF]/u.test(value)),
  aspect: z.enum(['1:1', '16:9']),
  modelId: z.string().min(1).max(128),
})
type AssetImageSnapshot = z.infer<typeof assetImageSnapshotSchema>
type Scope = { projectId: string; assetId: string; accountId: string }
type QuoteContext = {
  kind: AssetType
  name: string
  description: string
  details: Record<string, string> | null
  archived_at: Date | null
  visual_style: string | null
  reference_count: number
}
type JobRow = {
  id: string
  project_id: string
  asset_id: string
  base_version_id: string
  requested_by: string
  snapshot_sha256: string
  state: AssetImageJob['state']
  reserved_units: number
  actual_units: number | null
  created_at: Date
  failure_code: AssetImageJob['failureCode'] | null
  result_version_id: string | null
}

const jobColumns = `id, project_id, asset_id, base_version_id, requested_by, snapshot_sha256, state, reserved_units,
  actual_units, created_at, failure_code, result_version_id`
const assetInstructions: Record<AssetType, string> = {
  character: '角色设定图。完整展示角色的外观、体型与识别特征，背景简洁。',
  location: '场景参考图。以全景展示空间布局、主要物件与光线。',
  look: '造型设定图。清楚展示全套服装、发型、配饰和装备，背景简洁。',
  prop: '道具设定图。清楚展示道具轮廓、材质和关键细节，背景简洁。',
  style: '视觉风格参考图。突出材质、色彩、线条和光影。',
}
const profileLabels: Record<string, string> = {
  appearance: '外观', physique: '体型', identifyingFeatures: '识别特征',
  layout: '场景布局', fixedObjects: '固定物品', lighting: '光线',
  clothing: '服装', makeup: '妆容', hair: '发型', accessories: '配饰', equipment: '装备',
  shape: '外形', scale: '尺寸比例', state: '使用状态',
  palette: '色彩', linework: '线条', realism: '写实程度', conventions: '风格规范',
}

export function hashAssetImagePlan(
  projectId: string, assetId: string, versionId: string, snapshot: AssetImageSnapshot, reservedUnits: number,
): string {
  const provider = imageModelConfig && imageModelConfig.providerId !== agnesProviderId
    ? { providerId: imageModelConfig.providerId } : {}
  return createHash('sha256').update(canonicalJson({ projectId, assetId, versionId, snapshot, reservedUnits, ...provider })).digest('hex')
}

function toJob(row: JobRow): AssetImageJob {
  return {
    id: row.id, projectId: row.project_id, assetId: row.asset_id, baseVersionId: row.base_version_id,
    state: row.state, reservedUnits: row.reserved_units, actualUnits: row.actual_units,
    createdAt: row.created_at.toISOString(), canCancel: row.state === 'queued',
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.result_version_id ? { resultVersionId: row.result_version_id } : {}),
  }
}

function requestScope(params: unknown, user: User): Scope {
  const parsed = routeScope.safeParse(params)
  if (!parsed.success) throw new HttpError(404, '找不到这个项目资产。')
  return { projectId: parsed.data.id, assetId: parsed.data.assetId, accountId: user.id }
}

async function archivedProject(client: PoolClient, { projectId, accountId }: Scope): Promise<boolean> {
  const { rows: [project] } = await client.query<{ archived_at: Date | null }>(`
    SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE
  `, [projectId, accountId])
  if (!project) throw new HttpError(404, '找不到这个项目。')
  return Boolean(project.archived_at)
}

export async function assetVersion(client: PoolClient, scope: Scope, versionId: string): Promise<QuoteContext> {
  const { rows: [version] } = await client.query<QuoteContext>(`
    SELECT asset.kind, asset.name, asset.archived_at, version.description, profile.details, brief.visual_style,
      (SELECT count(*)::integer FROM manju_domain.asset_media_links link
       WHERE (link.project_id, link.asset_id, link.asset_version_id) = (version.project_id, version.asset_id, version.id))
      AS reference_count
    FROM manju_domain.assets asset
    JOIN manju_domain.asset_versions version ON (version.project_id, version.asset_id) = (asset.project_id, asset.id)
    LEFT JOIN manju_domain.asset_version_profiles profile
      ON (profile.project_id, profile.asset_id, profile.asset_version_id) = (version.project_id, version.asset_id, version.id)
    LEFT JOIN manju_domain.short_film_briefs brief ON brief.project_id = asset.project_id AND brief.confirmed_at IS NOT NULL
    WHERE (asset.project_id, asset.id, version.id) = ($1, $2, $3)
  `, [scope.projectId, scope.assetId, versionId])
  if (!version) throw new HttpError(404, '找不到这个资产版本。')
  return version
}

export function makeQuote(scope: Scope, versionId: string, version: QuoteContext): { quote: AssetImageQuote; snapshot: AssetImageSnapshot } | null {
  if (version.archived_at || version.reference_count >= MAX_ASSET_REFERENCES || !version.description.trim()) return null
  const aspect = version.kind === 'location' ? '16:9' : '1:1'
  const config = imageModelConfig
  if (!config) return null
  const model = imageModelOptions({ aspect, references: [] })
    .find(({ providerId, modelId }) => providerId === config.providerId && modelId === config.modelId)
  if (!model?.estimatedUnits) return null
  const details = Object.entries(profileLabels).flatMap(([field, label]) => {
    const value = version.details?.[field]
    return typeof value === 'string' && value.trim() ? [`${label}：${value.trim()}`] : []
  })
  const prompt = [
    `生成一张独立的影视制作参考图。无水印、无文字。 ${assetInstructions[version.kind]}`,
    `名称：${version.name}`,
    `资产描述：${version.description.trim()}`,
    ...details,
    version.visual_style && `视觉风格：${version.visual_style}`,
  ].filter(Boolean).join('\n')
  const parsed = assetImageSnapshotSchema.safeParse({ prompt, aspect, modelId: model.modelId })
  if (!parsed.success) return null
  const snapshot = parsed.data
  const planHash = hashAssetImagePlan(scope.projectId, scope.assetId, versionId, snapshot, model.estimatedUnits)
  return { quote: { planHash, versionId, modelId: model.modelId, modelName: model.modelName, estimatedUnits: model.estimatedUnits }, snapshot }
}

export const assetImageJobsRouter = Router({ mergeParams: true })

export async function insertAssetImageJob(
  client: PoolClient, scope: Scope, versionId: string, requestId: string, plan: NonNullable<ReturnType<typeof makeQuote>>,
) {
  const { projectId, accountId, assetId } = scope
  const { rows: [job] } = await client.query<JobRow>(`
    INSERT INTO manju_domain.asset_image_jobs
      (project_id, id, asset_id, base_version_id, idempotency_key, requested_by, state, snapshot, snapshot_sha256, reserved_units)
    VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9) RETURNING ${jobColumns}
  `, [projectId, randomUUID(), assetId, versionId, requestId, accountId, plan.snapshot, plan.quote.planHash, plan.quote.estimatedUnits])
  await recordProjectEvent(client, projectId, accountId, {
    action: 'asset.image_submitted', subjectId: job.id, facts: { assetId, baseVersionId: versionId },
  })
  return toJob(job)
}

assetImageJobsRouter.get('/', async (req, res) => {
  const scope = requestScope(req.params, res.locals.user as User)
  const { versionId } = quoteQuery.parse(req.query)
  const status = await transaction(async (client): Promise<AssetImageJobsView> => {
    const archived = await archivedProject(client, scope)
    const version = await assetVersion(client, scope, versionId)
    const { rows: jobs } = await client.query<JobRow>(`
      SELECT ${jobColumns} FROM manju_domain.asset_image_jobs
      WHERE (project_id, asset_id, requested_by) = ($1, $2, $3)
      ORDER BY state IN ('queued', 'running', 'uncertain') DESC, created_at DESC, id DESC LIMIT 50
    `, [scope.projectId, scope.assetId, scope.accountId])
    return { quote: archived ? null : makeQuote(scope, versionId, version)?.quote ?? null, jobs: jobs.map(toJob) }
  })
  res.json(status)
})

assetImageJobsRouter.post('/', async (req, res) => {
  const scope = requestScope(req.params, res.locals.user as User)
  const { versionId, planHash, expectedUnits, requestId } = submit.parse(req.body)
  const { projectId, assetId, accountId } = scope
  const result = await transaction(async (client) => {
    if (await archivedProject(client, scope)) throw new HttpError(409, '请先恢复已归档的项目。')
    await lockGenerationBudget(client, accountId)
    const { rows: [existing] } = await client.query<JobRow>(`
      SELECT ${jobColumns} FROM manju_domain.asset_image_jobs WHERE (project_id, idempotency_key) = ($1, $2)
    `, [projectId, requestId])
    if (existing) {
      if (existing.asset_id !== assetId || existing.base_version_id !== versionId || existing.requested_by !== accountId
        || existing.snapshot_sha256 !== planHash || existing.reserved_units !== expectedUnits) {
        throw new HttpError(409, '任务标识已用于另一份资产图请求。')
      }
      return toJob(existing)
    }
    const version = await assetVersion(client, scope, versionId)
    if (version.archived_at) throw new HttpError(409, '请先恢复已归档的资产。')
    if (version.reference_count >= MAX_ASSET_REFERENCES) throw new HttpError(409, '此资产版本的参考图片已达到上限。')
    const plan = makeQuote(scope, versionId, version)
    if (!plan) throw new HttpError(409, '无法生成参考图，请检查资产描述和图片模型设置。')
    if (plan.quote.planHash !== planHash || plan.quote.estimatedUnits !== expectedUnits) {
      throw new HttpError(409, '图片设置或额度报价已变化，请刷新后重新确认。')
    }
    // A batch confirmation authorizes one image per design, including requests waiting for an execution slot.
    const pending = await client.query(`
      SELECT 1 FROM manju_domain.asset_image_batch_jobs plan
      JOIN manju_domain.asset_image_jobs job ON (job.project_id, job.id) = (plan.project_id, plan.job_id)
      WHERE job.project_id = $1 AND job.asset_id = $2 AND job.base_version_id = $3
        AND job.state IN ('queued', 'running', 'uncertain')
    `, [projectId, assetId, versionId])
    if (pending.rowCount) throw new HttpError(409, '此版本的批量参考图任务仍在处理中，请查看现有任务。')
    await reserveGenerationUnits(client, accountId, expectedUnits)
    return insertAssetImageJob(client, scope, versionId, requestId, plan)
  })
  res.status(202).json(result)
})

assetImageJobsRouter.post('/:jobId/cancel', async (req, res) => {
  const scope = requestScope(req.params, res.locals.user as User)
  const parsed = z.object({ jobId: uuid }).safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个资产图任务。')
  z.strictObject({}).parse(req.body ?? {})
  const { jobId } = parsed.data
  const { projectId, assetId, accountId } = scope
  const result = await transaction(async (client) => {
    await archivedProject(client, scope)
    const { rows: [job] } = await client.query<JobRow>(`
      SELECT ${jobColumns} FROM manju_domain.asset_image_jobs
      WHERE (project_id, asset_id, id, requested_by) = ($1, $2, $3, $4) FOR UPDATE
    `, [projectId, assetId, jobId, accountId])
    if (!job) throw new HttpError(404, '找不到这个资产图任务。')
    if (job.state === 'cancelled') return toJob(job)
    if (job.state !== 'queued') throw new HttpError(409, '只能取消尚未开始执行的资产图任务。')

    await client.query(`UPDATE manju_domain.asset_image_jobs SET state = 'cancelled' WHERE (project_id, id) = ($1, $2)`, [projectId, jobId])
    await releaseGenerationReservation(client, accountId, job.reserved_units, 0)
    await recordProjectEvent(client, projectId, accountId, {
      action: 'asset.image_cancelled', subjectId: job.id, facts: { assetId, baseVersionId: job.base_version_id },
    })
    return toJob({ ...job, state: 'cancelled' })
  })
  res.json(result)
})
