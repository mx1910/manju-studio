import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { GenerationJob, User } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const MAX_ACTIVE_PER_ACCOUNT = 3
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

type Submission = z.input<typeof submissionSchema>
type ImageApproval = {
  providerId: string
  modelId: string
  manifestHash: string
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
}

const jobColumns = 'id, project_id, episode_id, shot_id, manifest_id, requested_by, kind, state, reserved_units, actual_units, created_at'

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
  }
}

async function requireOwner(client: PoolClient, projectId: string, userId: string) {
  const project = await client.query('SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE', [projectId, userId])
  if (!project.rowCount) throw new HttpError(404, '找不到这个项目。')
}

async function enqueueGenerationJob(submission: Submission, approval?: ImageApproval): Promise<GenerationJob> {
  const parsed = submissionSchema.safeParse(submission)
  if (!parsed.success) throw new HttpError(400, '生成任务参数无效。')
  const input = parsed.data
  return transaction(async (client) => {
    await requireOwner(client, input.projectId, input.userId)
    await client.query('INSERT INTO manju_domain.generation_budgets (account_id) VALUES ($1) ON CONFLICT DO NOTHING', [input.userId])
    await client.query('SELECT 1 FROM manju_domain.generation_budgets WHERE account_id = $1 FOR UPDATE', [input.userId])

    const { rows: [existing] } = await client.query<JobRow>(
      `SELECT ${jobColumns} FROM manju_domain.generation_jobs WHERE project_id = $1 AND idempotency_key = $2`,
      [input.projectId, input.idempotencyKey],
    )
    if (existing) {
      const { rows: [approved] } = await client.query<{ provider_id: string; model_id: string; manifest_sha256: string }>(
        `SELECT provider_id, model_id, manifest_sha256 FROM manju_domain.image_job_approvals WHERE project_id = $1 AND job_id = $2`,
        [input.projectId, existing.id],
      )
      if (existing.requested_by !== input.userId || existing.episode_id !== input.episodeId || existing.shot_id !== input.shotId
        || existing.manifest_id !== input.manifestId || existing.kind !== input.kind || existing.reserved_units !== input.reservedUnits
        || approved?.provider_id !== approval?.providerId || approved?.model_id !== approval?.modelId
        || approved?.manifest_sha256 !== approval?.manifestHash) {
        throw new HttpError(409, '任务标识已用于另一份生成请求。')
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

    const { rows: [active] } = await client.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM manju_domain.generation_jobs
        WHERE requested_by = $1 AND state IN ('queued', 'running', 'uncertain')`,
      [input.userId],
    )
    if (active.count >= MAX_ACTIVE_PER_ACCOUNT) throw new HttpError(409, '待处理任务已达到上限。')

    const reserve = await client.query(
      `UPDATE manju_domain.generation_budgets
          SET available_units = available_units - $2, held_units = held_units + $2
        WHERE account_id = $1 AND available_units >= $2`,
      [input.userId, input.reservedUnits],
    )
    if (!reserve.rowCount) throw new HttpError(409, '可用生成额度不足。')
    const { rows: [job] } = await client.query<JobRow>(
      `INSERT INTO manju_domain.generation_jobs
        (project_id, episode_id, shot_id, id, manifest_id, idempotency_key, kind, state, requested_by, reserved_units)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9) RETURNING ${jobColumns}`,
      [input.projectId, input.episodeId, input.shotId, randomUUID(), input.manifestId,
        input.idempotencyKey, input.kind, input.userId, input.reservedUnits],
    )
    if (approval) {
      await client.query(
        `INSERT INTO manju_domain.image_job_approvals (project_id, job_id, provider_id, model_id, manifest_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.projectId, job.id, approval.providerId, approval.modelId, approval.manifestHash],
      )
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

export function submitConfirmedImageJob(submission: Omit<Submission, 'kind'>, approval: ImageApproval): Promise<GenerationJob> {
  return enqueueGenerationJob({ ...submission, kind: 'image' }, approval)
}

export const generationJobsRouter = Router({ mergeParams: true })

generationJobsRouter.get('/', async (req, res) => {
  const { id: userId } = res.locals.user as User
  const projectId = uuid.safeParse((req.params as { id?: string }).id)
  if (!projectId.success) throw new HttpError(404, '找不到这个项目。')
  const jobs = await transaction(async (client) => {
    await requireOwner(client, projectId.data, userId)
    const { rows } = await client.query<JobRow>(
      `SELECT ${jobColumns} FROM manju_domain.generation_jobs WHERE project_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100`,
      [projectId.data],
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
      `SELECT ${jobColumns} FROM manju_domain.generation_jobs WHERE project_id = $1 AND id = $2`,
      [ids.data.id, ids.data.jobId],
    )
    if (!record) throw new HttpError(404, '找不到这个任务。')
    return view(record)
  })
  res.json(job)
})
