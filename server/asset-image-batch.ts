import { createHash, randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { AssetImageBatchItem, AssetImageBatchView } from '../shared/asset-image-batch.ts'
import type { Asset, AssetImageJob, User } from '../shared/domain.ts'
import { shortFilmRequiredAssetIds } from '../shared/short-film-assets.ts'
import { assetVersion, insertAssetImageJob, makeQuote, matchesPendingAssetImagePlan } from './asset-image-jobs.ts'
import { canonicalJson } from './canonical-json.ts'
import { transaction } from './db.ts'
import { availableGenerationSlots, holdGenerationUnits, lockGenerationBudget } from './generation-jobs.ts'
import { HttpError } from './http.ts'
import { readProjectState, type ProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'

type Scope = { projectId: string; accountId: string }
type Job = {
  id: string; asset_id: string; base_version_id: string; state: AssetImageJob['state']; snapshot_sha256: string
  context_hash: string | null; prior_selection: string | null; admitted: boolean | null
}
type Plan = NonNullable<ReturnType<typeof makeQuote>>
const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')
const uuid = z.uuid().transform(value => value.toLowerCase())
const submit = z.strictObject({ versionId: uuid, expectedUnits: z.number().int().nonnegative().safe(), requestId: uuid, planHash: z.string().regex(/^[a-f0-9]{64}$/u) })

// This identity survives other members of the same batch finishing, but changes when the brief or list of required assets changes.
function designContext(state: ProjectState, versionId: string) {
  const brief = state.shortFilm
  const required = state.assetRequirements
  if (state.approvedScriptId !== versionId || state.versions.at(-1)?.id !== versionId
    || !brief?.confirmedAt || !brief.confirmedStages?.includes('asset-design') || required?.scriptVersionId !== versionId) return null
  return hash([versionId, brief.confirmedAt, brief.visualStyle, brief.referenceMediaId ?? null, required.items])
}

function applyApproval(state: ProjectState, asset: Asset, versionId: string) {
  const version = asset.versions.find(entry => entry.id === versionId)!
  if (!version.approved && !version.approvedAt) version.approvedAt = new Date().toISOString()
  asset.approvedVersionId = versionId
  if (!state.defaultStyle && asset.type === 'style' && state.shortFilm?.referenceMediaId
    && version.mediaIds?.includes(state.shortFilm.referenceMediaId)) state.defaultStyle = { assetId: asset.id, versionId }
}

// Called under the same project lock as the existing worker's start and result transactions.
export async function batchApprovalCurrent(client: PoolClient, projectId: string, jobId: string, state?: ProjectState) {
  const { rows: [entry] } = await client.query<{
    script_version_id: string; context_hash: string; prior_selection: string | null; base_version_id: string; asset_id: string
  }>(`
    SELECT batch.script_version_id, link.context_hash, link.prior_selection, job.base_version_id, job.asset_id
    FROM manju_domain.asset_image_batch_jobs link
    JOIN manju_domain.asset_image_batches batch USING (project_id, request_id)
    JOIN manju_domain.asset_image_jobs job ON (job.project_id, job.id) = (link.project_id, link.job_id)
    WHERE (link.project_id, link.job_id) = ($1, $2)
  `, [projectId, jobId])
  if (!entry) return undefined
  const current = state ?? await readProjectState(client, projectId)
  const asset = current.assets.find(asset => asset.id === entry.asset_id)
  return designContext(current, entry.script_version_id) === entry.context_hash && shortFilmRequiredAssetIds(current)?.includes(entry.asset_id)
    && !!asset && !asset.archivedAt
    && asset.versions.at(-1)?.id === entry.base_version_id && asset.approvedVersionId === entry.prior_selection
}

export function approveBatchResult(state: ProjectState, assetId: string, versionId: string) {
  applyApproval(state, state.assets.find(asset => asset.id === assetId)!, versionId)
}

async function lockedState(client: PoolClient, scope: Scope, writing: boolean) {
  const { rows: [project] } = await client.query<{ archived_at: Date | null }>(`
    SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR ${writing ? 'UPDATE' : 'SHARE'}
  `, [scope.projectId, scope.accountId])
  if (!project) throw new HttpError(404, '找不到这个项目。')
  if (project.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
  return readProjectState(client, scope.projectId)
}

async function readPlan(client: PoolClient, scope: Scope, state: ProjectState, versionId: string) {
  const contextHash = designContext(state, versionId)
  if (!contextHash) throw new HttpError(409, '请先确认当前剧本和资产设计，再准备参考图。')
  const { projectId, accountId } = scope
  const { rows: jobs } = await client.query<Job>(`
    SELECT DISTINCT ON (job.asset_id) job.id, job.asset_id, job.base_version_id, job.state, job.snapshot_sha256,
           link.context_hash, link.prior_selection, link.admitted
    FROM manju_domain.asset_image_jobs job LEFT JOIN manju_domain.asset_image_batch_jobs link
      ON (link.project_id, link.job_id) = (job.project_id, job.id)
    WHERE job.project_id = $1 AND job.requested_by = $2
    ORDER BY job.asset_id, (job.state IN ('queued', 'running', 'uncertain')) DESC, job.created_at DESC, job.id DESC
  `, [projectId, accountId])
  const latestJob = new Map(jobs.map(job => [job.asset_id, job]))
  const assetMap = new Map(state.assets.map(asset => [asset.id, asset]))
  const ids = new Set(shortFilmRequiredAssetIds(state))
  const mediaIds = new Set(state.media.map(media => media.id))
  const plans = new Map<string, Plan>()
  const items: AssetImageBatchItem[] = []
  const versionLocks: unknown[] = []
  let modelName: string | undefined
  for (const id of ids) {
    const asset = id && assetMap.get(id)
    const latest = asset && asset.versions.at(-1)
    if (!asset || asset.archivedAt || !latest) throw new HttpError(409, '所需资产设计已变化，请重新准备本集的资产设计。')
    const approved = asset.versions.find(version => version.id === asset.approvedVersionId)
    const hasImage = (v: typeof latest | undefined) => v?.mediaIds?.some(mediaId => mediaIds.has(mediaId))
    const item: AssetImageBatchItem = { assetId: asset.id, name: asset.name, type: asset.type, versionId: latest.id, state: 'generate', estimatedUnits: 0 }
    items.push(item)
    versionLocks.push([asset.id, latest.id, asset.approvedVersionId])
    if (approved && hasImage(approved)) {
      Object.assign(item, { versionId: approved.id, state: 'approved' })
      continue
    }
    const usable = asset.versions.findLast(hasImage)
    if (usable) {
      Object.assign(item, { versionId: usable.id, state: 'reuse' })
      continue
    }
    const job = latestJob.get(asset.id)
    const pending = job && (job.state === 'queued' || job.state === 'running' || job.state === 'uncertain')
    if (pending && job.context_hash === contextHash && job.prior_selection === asset.approvedVersionId && job.base_version_id === latest.id) {
      item.state = job.admitted === false && job.state === 'queued' ? 'waiting' : job.state as 'queued' | 'running' | 'uncertain'
      item.jobId = job.id
      continue
    }
    const assetScope = { ...scope, assetId: asset.id }
    const version = await assetVersion(client, assetScope, latest.id)
    const plan = makeQuote(assetScope, latest.id, version)
    if (plan) {
      plans.set(asset.id, plan)
      modelName = plan.quote.modelName
    }
    if (pending) {
      item.jobId = job.id
      if (!job.context_hash && job.base_version_id === latest.id && plan
        && matchesPendingAssetImagePlan(assetScope, version, plan, job.snapshot_sha256)) {
        item.state = 'adopt'
        item.detail = job.state === 'uncertain' ? '已有任务待核对，本次不会重新生成。' : '已有任务，继续使用原来的额度预留。'
      } else {
        item.state = 'blocked'
        item.detail = '此资产已有其他设置的任务，请先完成或核对该任务。'
      }
    } else if (!plan) {
      item.state = 'blocked'
      item.detail = '请检查图片模型设置和资产描述。'
    } else {
      item.estimatedUnits = plan.quote.estimatedUnits
      if (job?.base_version_id === latest.id && (job.state === 'failed' || job.state === 'cancelled')) {
        item.state = 'failed'
        item.jobId = job.id
        item.detail = '本项未完成，可确认重新生成。'
      }
    }
  }
  const { rows: [budget] } = await client.query<{ available: string }>(
    'SELECT available_units::text AS available FROM manju_domain.generation_budgets WHERE account_id = $1', [accountId])
  const estimatedUnits = items.reduce((sum, item) => sum + item.estimatedUnits, 0)
  const availableUnits = budget?.available ?? '0'
  const planHash = hash([contextHash, versionLocks, items.map(i => [i.assetId, i.versionId, i.state, i.jobId ?? null, plans.get(i.assetId)?.quote.planHash ?? null])])
  const view: AssetImageBatchView = { versionId, items, planHash, estimatedUnits, availableUnits, modelName,
    canSubmit: items.some(i => ['generate', 'reuse', 'adopt', 'failed'].includes(i.state)) && BigInt(availableUnits) >= BigInt(estimatedUnits) }
  return { view, plans, contextHash }
}

export const assetImageBatchRouter = Router({ mergeParams: true })
assetImageBatchRouter.get('/', async (req, res) => {
  const scope = { projectId: z.object({ id: uuid }).parse(req.params).id, accountId: (res.locals.user as User).id }
  const { versionId } = z.strictObject({ versionId: uuid }).parse(req.query)
  res.json(await transaction(async client => (await readPlan(client, scope, await lockedState(client, scope, false), versionId)).view))
})

assetImageBatchRouter.post('/', async (req, res) => {
  const scope = { projectId: z.object({ id: uuid }).parse(req.params).id, accountId: (res.locals.user as User).id }
  const { versionId, requestId, expectedUnits, planHash } = submit.parse(req.body)
  const { projectId, accountId } = scope
  const result = await transaction(async client => {
    const state = await lockedState(client, scope, true)
    await lockGenerationBudget(client, accountId)
    const { rows: [prior] } = await client.query<{ plan_hash: string; script_version_id: string; estimated_units: string }>(
      'SELECT plan_hash, script_version_id, estimated_units FROM manju_domain.asset_image_batches WHERE project_id = $1 AND request_id = $2', [projectId, requestId])
    const { view, plans, contextHash } = await readPlan(client, scope, state, versionId)
    if (prior) {
      if (prior.plan_hash !== planHash || prior.script_version_id !== versionId || Number(prior.estimated_units) !== expectedUnits) {
        throw new HttpError(409, '本次确认标识已用于其他参考图计划。')
      }
      return view
    }
    if (view.planHash !== planHash || view.estimatedUnits !== expectedUnits) throw new HttpError(409, '参考图计划已变化，请刷新后重新确认。')
    if (BigInt(view.availableUnits) < BigInt(expectedUnits)) throw new HttpError(409, '可用生成额度不足。')
    if (!view.canSubmit) throw new HttpError(409, '当前没有可提交的参考图，请刷新进度。')
    await client.query(`INSERT INTO manju_domain.asset_image_batches
      (project_id, request_id, episode_id, script_version_id, plan_hash, estimated_units) VALUES ($1, $2, $1, $3, $4, $5)`,
    [projectId, requestId, versionId, planHash, expectedUnits])
    let slots = await availableGenerationSlots(client, accountId)
    if (expectedUnits) await holdGenerationUnits(client, accountId, expectedUnits)
    const next = structuredClone(state)
    let reused = false
    for (const item of view.items) {
      const asset = next.assets.find(asset => asset.id === item.assetId)!
      if (item.state === 'reuse') {
        applyApproval(next, asset, item.versionId)
        reused = true
      } else if (['adopt', 'generate', 'failed'].includes(item.state)) {
        const adopt = item.state === 'adopt'
        const jobId = adopt ? item.jobId! : (await insertAssetImageJob(client, { ...scope, assetId: item.assetId }, item.versionId,
          randomUUID(), plans.get(item.assetId)!)).id
        const admitted = adopt || slots > 0
        if (!adopt && slots > 0) slots--
        await client.query(`INSERT INTO manju_domain.asset_image_batch_jobs
          (project_id, job_id, request_id, context_hash, prior_selection, admitted) VALUES ($1, $2, $3, $4, $5, $6)`,
        [projectId, jobId, requestId, contextHash, asset.approvedVersionId, admitted])
      }
    }
    if (reused) {
      await writeProjectState(client, projectId, accountId, state, next, false)
      await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [projectId])
    }
    return (await readPlan(client, scope, next, versionId)).view
  })
  res.status(202).json(result)
})
