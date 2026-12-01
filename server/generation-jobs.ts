import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { GenerationJob, ShotLocalImageEdit, User } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { agnesVideoPollWindowMs, videoModelConfigs } from './agnes.ts'
import { recordProjectEvent } from './audit.ts'
import { transaction } from './db.ts'
import { knownLocalApprovalQuery, releaseGenerationReservation } from './generation-worker.ts'
import { HttpError } from './http.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
export const MAX_ACTIVE_PER_ACCOUNT = 3
const submissionSchema = z.object({
  projectId: uuid,
  episodeId: uuid,
  shotId: uuid,
  manifestId: uuid,
  userId: uuid,
  idempotencyKey: uuid,
  kind: z.enum(['image', 'video']),
  reservedUnits: z.number().int().min(0).max(maxGenerationUnits),
})
const listQuery = z.strictObject({
  shotId: uuid.optional(),
  manifestId: uuid.optional(),
  kind: z.enum(['image', 'video']).optional(),
  state: z.enum(['queued', 'running', 'succeeded', 'failed', 'uncertain', 'cancelled']).optional(),
  before: uuid.optional(),
  limit: z.string().regex(/^[1-9]\d{0,2}$/u).transform(Number).pipe(z.number().int().max(100)).optional(),
})

type Submission = z.input<typeof submissionSchema>
type GenerationApproval = {
  providerId: string
  modelId: string
  manifestHash: string
  edit?: ShotLocalImageEdit
  checkCurrentQuote: (client: PoolClient) => Promise<void>
}
type JobRow = {
  id: string
  project_id: string
  episode_id: string
  shot_id: string
  manifest_id: string
  requested_by: string
  kind: Submission['kind']
  state: GenerationJob['state']
  reserved_units: number
  actual_units: number | null
  created_at: Date
  external_task_id: string | null
  failure_code: GenerationJob['failureCode'] | null
  is_local?: boolean
  media_result?: GenerationJob['imageResult'] | null
}

const jobColumns = 'id, project_id, episode_id, shot_id, manifest_id, requested_by, kind, state, reserved_units, actual_units, created_at, external_task_id, failure_code'
const jobWithResult = `
  job.*, EXISTS (${knownLocalApprovalQuery}) AS is_local, (
    SELECT jsonb_build_object('mediaId', candidate.media_id)
      || CASE WHEN approval.provider_id = 'local' THEN '{"localPlaceholder": true}'::jsonb ELSE '{}'::jsonb END
    FROM manju_domain.shot_candidates candidate
    LEFT JOIN manju_domain.generation_job_approvals approval
      ON (approval.project_id, approval.job_id) = (candidate.project_id, candidate.job_id)
    WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
          = (job.project_id, job.episode_id, job.shot_id, job.id)
      AND candidate.kind = job.kind
    ORDER BY candidate.id LIMIT 1
  ) AS media_result`

function canCancel(row: JobRow): boolean {
  return (row.state === 'queued' && !row.external_task_id) || (row.state === 'running' && row.is_local === true)
}

function view(row: JobRow): GenerationJob {
  return {
    id: row.id,
    projectId: row.project_id,
    episodeId: row.episode_id,
    shotId: row.shot_id,
    manifestId: row.manifest_id,
    kind: row.kind,
    state: row.state,
    reservedUnits: row.reserved_units,
    actualUnits: row.actual_units,
    createdAt: row.created_at.toISOString(),
    canCancel: canCancel(row),
    ...(row.kind === 'video' && row.state === 'uncertain' && row.external_task_id ? { canRecheck: true } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.media_result ? row.kind === 'image' ? { imageResult: row.media_result } : { videoResult: row.media_result } : {}),
  }
}

async function requireOwner(client: PoolClient, projectId: string, userId: string, writing = false) {
  const { rows: [project] } = await client.query<{ archived_at: Date | null }>(
    'SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE', [projectId, userId],
  )
  if (!project) throw new HttpError(404, '找不到这个项目。')
  if (writing && project.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
}

export async function lockGenerationBudget(client: PoolClient, accountId: string): Promise<void> {
  await client.query('INSERT INTO manju_domain.generation_budgets (account_id) VALUES ($1) ON CONFLICT DO NOTHING', [accountId])
  await client.query('SELECT 1 FROM manju_domain.generation_budgets WHERE account_id = $1 FOR UPDATE', [accountId])
}

// Call under the account's budget row lock so both kinds of task share the active limit.
export async function availableGenerationSlots(client: PoolClient, accountId: string): Promise<number> {
  const { rows: [active] } = await client.query<{ count: number }>(`
    SELECT count(*)::integer AS count FROM manju_domain.active_generation_slots WHERE requested_by = $1`, [accountId],
  )
  return Math.max(0, MAX_ACTIVE_PER_ACCOUNT - active.count)
}

export async function reserveGenerationUnits(client: PoolClient, accountId: string, units: number): Promise<void> {
  if (!await availableGenerationSlots(client, accountId)) throw new HttpError(409, '待处理任务已达到上限。')
  await holdGenerationUnits(client, accountId, units)
}

export async function holdGenerationUnits(client: PoolClient, accountId: string, units: number): Promise<void> {
  const reserve = await client.query(
    `UPDATE manju_domain.generation_budgets
        SET available_units = available_units - $2, held_units = held_units + $2
      WHERE account_id = $1 AND available_units >= $2`, [accountId, units],
  )
  if (!reserve.rowCount) throw new HttpError(409, '可用生成额度不足。')
}

async function enqueueGenerationJob(submission: Submission, approval?: GenerationApproval): Promise<GenerationJob> {
  const parsed = submissionSchema.safeParse(submission)
  if (!parsed.success) throw new HttpError(400, '生成任务参数无效。')
  const input = parsed.data
  if (approval?.edit && input.kind !== 'image') throw new HttpError(422, '此局部修改需要图片任务。')
  return transaction(async (client) => {
    await requireOwner(client, input.projectId, input.userId, true)
    await lockGenerationBudget(client, input.userId)

    const { rows: [existing] } = await client.query<JobRow>(
      `SELECT ${jobWithResult} FROM manju_domain.generation_jobs job WHERE job.project_id = $1 AND job.idempotency_key = $2`,
      [input.projectId, input.idempotencyKey],
    )
    if (existing) {
      const { rows: [approved] } = await client.query<{ provider_id: string; model_id: string; manifest_sha256: string }>(
        `SELECT provider_id, model_id, manifest_sha256 FROM manju_domain.generation_job_approvals WHERE project_id = $1 AND job_id = $2`,
        [input.projectId, existing.id],
      )
      if (existing.requested_by !== input.userId || existing.episode_id !== input.episodeId || existing.shot_id !== input.shotId
        || existing.manifest_id !== input.manifestId || existing.kind !== input.kind || existing.reserved_units !== input.reservedUnits
        || approved?.provider_id !== approval?.providerId || approved?.model_id !== approval?.modelId
        || approved?.manifest_sha256 !== approval?.manifestHash) {
        throw new HttpError(409, '任务标识已用于另一份生成请求。')
      }
      if (approval?.edit) {
        const { rows: [storedEdit] } = await client.query<ShotLocalImageEdit>(`
          SELECT source_candidate_id AS "sourceCandidateId", asset_id AS "assetId", region, instruction
          FROM manju_domain.generation_image_edits WHERE project_id = $1 AND job_id = $2
        `, [input.projectId, existing.id])
        if (!isDeepStrictEqual(storedEdit, approval.edit)) throw new HttpError(409, '任务标识已用于另一份局部修改。')
      }
      return view(existing)
    }

    const { rows: [manifest] } = await client.query<{ archived: boolean; snapshot_version: number; output_kind: string | null }>(
      `SELECT shot.archived_at IS NOT NULL AS archived, manifest.snapshot_version,
              manifest.snapshot -> 'generation' ->> 'kind' AS output_kind
         FROM manju_domain.generation_manifests manifest
         JOIN manju_domain.shots shot
           ON (shot.project_id, shot.episode_id, shot.id) = (manifest.project_id, manifest.episode_id, manifest.shot_id)
        WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $2, $3, $4)`,
      [input.projectId, input.episodeId, input.shotId, input.manifestId],
    )
    if (!manifest) throw new HttpError(404, '找不到这个镜头生产清单。')
    if (manifest.archived) throw new HttpError(409, '请先恢复此镜头，再提交生成任务。')
    if (manifest.snapshot_version >= 1 && manifest.output_kind !== input.kind) {
      throw new HttpError(422, '生成类型与锁定的生产清单不一致。')
    }
    if (approval) await approval.checkCurrentQuote(client)

    await reserveGenerationUnits(client, input.userId, input.reservedUnits)
    const { rows: [job] } = await client.query<JobRow>(
      `INSERT INTO manju_domain.generation_jobs
        (project_id, episode_id, shot_id, id, manifest_id, idempotency_key, kind, state, requested_by, reserved_units)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9) RETURNING ${jobColumns}`,
      [input.projectId, input.episodeId, input.shotId, randomUUID(), input.manifestId,
        input.idempotencyKey, input.kind, input.userId, input.reservedUnits],
    )
    if (approval) {
      await client.query(
        `INSERT INTO manju_domain.generation_job_approvals (project_id, job_id, provider_id, model_id, manifest_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.projectId, job.id, approval.providerId, approval.modelId, approval.manifestHash],
      )
      if (approval.edit) {
        const { sourceCandidateId, assetId, region, instruction } = approval.edit
        await client.query(`
          INSERT INTO manju_domain.generation_image_edits
            (project_id, episode_id, shot_id, job_id, source_candidate_id, asset_id, region, instruction)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `, [input.projectId, input.episodeId, input.shotId, job.id, sourceCandidateId, assetId, JSON.stringify(region), instruction])
      }
    }
    await recordProjectEvent(client, input.projectId, input.userId, {
      action: 'generation.submitted', subjectId: job.id, facts: { manifestId: input.manifestId },
    })
    return view(job)
  })
}

// Internal entry point for callers that already determined the reservation amount.
export function submitGenerationJob(submission: Submission): Promise<GenerationJob> {
  return enqueueGenerationJob(submission)
}

export function submitConfirmedGenerationJob(submission: Submission, approval: GenerationApproval): Promise<GenerationJob> {
  return enqueueGenerationJob(submission, approval)
}

export const generationJobsRouter = Router({ mergeParams: true })

generationJobsRouter.get('/', async (req, res) => {
  const { id: userId } = res.locals.user as User
  const projectId = uuid.safeParse((req.params as { id?: string }).id)
  if (!projectId.success) throw new HttpError(404, '找不到这个项目。')
  const filters = listQuery.parse(req.query)
  const jobs = await transaction(async (client) => {
    await requireOwner(client, projectId.data, userId)
    const { rows } = await client.query<JobRow>(
      `SELECT ${jobWithResult} FROM manju_domain.generation_jobs job
       WHERE job.project_id = $1 AND ($2::uuid IS NULL OR job.shot_id = $2)
         AND ($3::uuid IS NULL OR job.manifest_id = $3) AND ($4::text IS NULL OR job.kind = $4)
         AND ($5::text IS NULL OR job.state = $5)
         AND ($6::uuid IS NULL OR (job.created_at, job.id) < (
           SELECT boundary_job.created_at, boundary_job.id FROM manju_domain.generation_jobs boundary_job
           WHERE boundary_job.project_id = $1 AND boundary_job.id = $6
         ))
       ORDER BY job.created_at DESC, job.id DESC LIMIT $7`,
      [projectId.data, filters.shotId ?? null, filters.manifestId ?? null, filters.kind ?? null,
        filters.state ?? null, filters.before ?? null, filters.limit ?? 100],
    )
    return rows.map(view)
  })
  res.json(jobs)
})

generationJobsRouter.get('/:jobId', async (req, res) => {
  const { id: userId } = res.locals.user as User
  const ids = z.object({ id: uuid, jobId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个任务。')
  const job = await transaction(async (client) => {
    await requireOwner(client, ids.data.id, userId)
    const { rows: [record] } = await client.query<JobRow>(
      `SELECT ${jobWithResult} FROM manju_domain.generation_jobs job WHERE job.project_id = $1 AND job.id = $2`,
      [ids.data.id, ids.data.jobId],
    )
    if (!record) throw new HttpError(404, '找不到这个任务。')
    return view(record)
  })
  res.json(job)
})

generationJobsRouter.post('/:jobId/cancel', async (req, res) => {
  const { id: userId } = res.locals.user as User
  const ids = z.object({ id: uuid, jobId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个任务。')
  z.strictObject({}).parse(req.body)
  const { id: projectId, jobId } = ids.data
  const job = await transaction(async (client) => {
    await requireOwner(client, projectId, userId, true)
    const { rows: [record] } = await client.query<JobRow>(`
      SELECT ${jobWithResult} FROM manju_domain.generation_jobs job
      WHERE job.project_id = $1 AND job.id = $2 AND job.requested_by = $3
      FOR UPDATE OF job
    `, [projectId, jobId, userId])
    if (!record) throw new HttpError(404, '找不到这个任务。')
    if (record.state === 'cancelled') return view(record)
    if (!canCancel(record)) throw new HttpError(409, '此任务当前无法取消，请刷新状态。')

    const { rows: [cancelled] } = await client.query<JobRow>(`
      UPDATE manju_domain.generation_jobs
      SET state = 'cancelled', lease_token = NULL, lease_expires_at = NULL
      WHERE project_id = $1 AND id = $2
      RETURNING ${jobColumns}
    `, [projectId, jobId])
    await releaseGenerationReservation(client, userId, record.reserved_units, 0)
    await recordProjectEvent(client, projectId, userId, {
      action: 'generation.cancelled', subjectId: jobId, facts: { manifestId: record.manifest_id },
    })
    return view(cancelled)
  })
  res.json(job)
})

generationJobsRouter.post('/:jobId/recheck', async (req, res) => {
  const { id: userId } = res.locals.user as User
  const ids = z.object({ id: uuid, jobId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个任务。')
  z.strictObject({}).parse(req.body)
  const { id: projectId, jobId } = ids.data
  const job = await transaction(async client => {
    await requireOwner(client, projectId, userId, true)
    const { rows: [record] } = await client.query<JobRow & { provider_id: string; model_id: string }>(`
      SELECT job.*, approval.provider_id, approval.model_id
      FROM manju_domain.generation_jobs job
      JOIN manju_domain.generation_job_approvals approval
        ON (approval.project_id, approval.job_id) = (job.project_id, job.id)
      WHERE (job.project_id, job.id, job.requested_by) = ($1, $2, $3)
      FOR UPDATE OF job
    `, [projectId, jobId, userId])
    if (!record) throw new HttpError(404, '找不到这个任务。')
    if (record.kind !== 'video' || !record.external_task_id || !['uncertain', 'running'].includes(record.state)) {
      throw new HttpError(409, '当前任务没有可重新取回的视频回执。')
    }
    if (!videoModelConfigs.some(config => config.providerId === record.provider_id && config.modelId === record.model_id)) {
      throw new HttpError(409, '请先恢复提交任务时使用的视频服务和模型。')
    }
    if (record.state === 'running') return view(record)
    // Keep the original receipt and reservation so the worker only queries that video.
    const { rows: [scheduled] } = await client.query<JobRow>(`
      UPDATE manju_domain.generation_jobs
      SET state = 'running', lease_token = $3, lease_expires_at = clock_timestamp(),
          provider_poll_until = clock_timestamp() + ($4::double precision * interval '1 millisecond')
      WHERE project_id = $1 AND id = $2 RETURNING ${jobColumns}
    `, [projectId, jobId, randomUUID(), agnesVideoPollWindowMs])
    await recordProjectEvent(client, projectId, userId, {
      action: 'generation.recheck_requested', subjectId: jobId, facts: { manifestId: record.manifest_id },
    })
    return view(scheduled)
  })
  res.json(job)
})
