import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { GenerationFailureCode } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'

interface JobKey {
  projectId: string
  jobId: string
}

interface JobLease extends JobKey {
  leaseToken: string
}

export interface GenerationWorkerTarget {
  kind: 'image' | 'video'
  providerId: string
  modelId: string
}

export interface ClaimedJob extends JobLease {
  episodeId: string
  shotId: string
  manifestId: string
  kind: 'image' | 'video'
  externalTaskId: string | null
  attempt: number
}

type ResultWriter = (client: PoolClient) => Promise<void>

interface JobOutcome {
  state: 'succeeded' | 'failed'
  actualUnits: number
  failureCode?: GenerationFailureCode
}

interface LockedJob {
  state: string
  requested_by: string
  reserved_units: number
}

const uuid = z.string().uuid()
const agnesApprovalQuery = `
  SELECT 1 FROM manju_domain.generation_job_approvals approval
  WHERE (approval.project_id, approval.job_id) = (job.project_id, job.id)
    AND (approval.provider_id = 'agnes' OR approval.provider_id ~ '^desktop-(image|video)-[a-f0-9]{24}$')`
export const knownLocalApprovalQuery = `
  SELECT 1 FROM manju_domain.generation_job_approvals approval
  WHERE (approval.project_id, approval.job_id) = (job.project_id, job.id)
    AND approval.provider_id = 'local'
    AND ((job.kind = 'image' AND approval.model_id IN ('placeholder', 'image-region-placeholder'))
      OR (job.kind = 'video' AND approval.model_id = 'video-placeholder'))`

function checkJobKey({ projectId, jobId }: JobKey) {
  if (!uuid.safeParse(projectId).success || !uuid.safeParse(jobId).success) {
    throw new HttpError(404, '找不到这个生成任务。')
  }
}

function checkLeaseToken(leaseToken: string) {
  if (!uuid.safeParse(leaseToken).success) throw new HttpError(409, '生成任务租约无效。')
}

async function lockJob(client: PoolClient, { projectId, jobId }: JobKey): Promise<LockedJob> {
  const { rows: [job] } = await client.query<LockedJob>(`
    SELECT state, requested_by, reserved_units FROM manju_domain.generation_jobs
    WHERE project_id = $1 AND id = $2 FOR UPDATE`, [projectId, jobId])
  if (!job) throw new HttpError(404, '找不到这个生成任务。')
  return job
}

async function claimJob(
  leaseMs: number, worker?: GenerationWorkerTarget, recovery: 'none' | 'local' | 'receipt' = 'none',
): Promise<ClaimedJob | null> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new HttpError(400, '生成任务租约时长无效。')
  return transaction(async (client) => {
    const { rows: [job] } = await client.query<ClaimedJob>(`
      WITH next_job AS (
        SELECT job.project_id, job.id FROM manju_domain.generation_jobs job
        WHERE (job.state = 'queued'
          OR ($6 = 'local' AND job.state = 'running' AND job.lease_expires_at <= clock_timestamp())
          OR ($6 = 'receipt' AND job.provider_poll_until > clock_timestamp()
            AND (job.state = 'uncertain' OR (job.state = 'running' AND job.lease_expires_at <= clock_timestamp()))))
          AND ($3::text IS NOT NULL OR (NOT EXISTS (${knownLocalApprovalQuery}) AND NOT EXISTS (${agnesApprovalQuery})))
          AND ($3::text IS NULL OR (job.kind = $5 AND EXISTS (
            SELECT 1 FROM manju_domain.generation_job_approvals approval
            WHERE approval.project_id = job.project_id AND approval.job_id = job.id
              AND approval.provider_id = $3 AND approval.model_id = $4
          )))
        ORDER BY CASE WHEN $6 = 'receipt' THEN job.state = 'queued' ELSE false END, job.created_at, job.project_id, job.id
        LIMIT 1 FOR UPDATE OF job SKIP LOCKED
      )
      UPDATE manju_domain.generation_jobs AS job
      SET state = 'running', lease_token = $1,
          lease_expires_at = clock_timestamp() + ($2::double precision * interval '1 millisecond'),
          attempt_count = job.attempt_count + 1
      FROM next_job
      WHERE job.project_id = next_job.project_id AND job.id = next_job.id
      RETURNING job.project_id AS "projectId", job.id AS "jobId", job.lease_token AS "leaseToken",
                job.episode_id AS "episodeId", job.shot_id AS "shotId", job.manifest_id AS "manifestId", job.kind,
                job.external_task_id AS "externalTaskId", job.attempt_count AS attempt`,
    [randomUUID(), leaseMs, worker?.providerId ?? null, worker?.modelId ?? null, worker?.kind ?? null, recovery])
    return job ?? null
  })
}

export function claimGenerationJob(leaseMs = 30_000): Promise<ClaimedJob | null> {
  return claimJob(leaseMs)
}

export function claimLocalGenerationJob(kind: ClaimedJob['kind'], providerId: string, modelId: string, leaseMs = 30_000): Promise<ClaimedJob | null> {
  return claimJob(leaseMs, { kind, providerId, modelId }, 'local')
}

export function claimProviderGenerationJob(worker: GenerationWorkerTarget, leaseMs: number): Promise<ClaimedJob | null> {
  return claimJob(leaseMs, worker, 'receipt')
}

export async function renewProviderSubmissionLease(lease: JobLease, leaseMs: number): Promise<void> {
  await transaction(async (client) => {
    const result = await client.query(`
      UPDATE manju_domain.generation_jobs SET lease_expires_at = clock_timestamp() + ($4::double precision * interval '1 millisecond')
      WHERE project_id = $1 AND id = $2 AND lease_token = $3 AND state = 'running'
        AND lease_expires_at > clock_timestamp() AND external_task_id IS NULL`,
    [lease.projectId, lease.jobId, lease.leaseToken, leaseMs])
    if (!result.rowCount) throw new HttpError(409, '外部生成任务租约已失效。')
  })
}

export async function recordGenerationSubmission(lease: JobLease, externalTaskId: string, pollWindowMs?: number): Promise<void> {
  checkJobKey(lease)
  checkLeaseToken(lease.leaseToken)
  if (typeof externalTaskId !== 'string' || !externalTaskId.trim() || /[\0\uD800-\uDFFF]/u.test(externalTaskId)) {
    throw new HttpError(400, '外部生成任务编号无效。')
  }
  if (pollWindowMs !== undefined && (!Number.isSafeInteger(pollWindowMs) || pollWindowMs <= 0)) {
    throw new HttpError(400, '外部生成任务的查询时长无效。')
  }

  await transaction(async (client) => {
    await lockJob(client, lease)
    const result = await client.query(`
      UPDATE manju_domain.generation_jobs SET external_task_id = $4,
        provider_poll_until = COALESCE(provider_poll_until, clock_timestamp() + ($5::double precision * interval '1 millisecond'))
      WHERE project_id = $1 AND id = $2 AND lease_token = $3 AND state = 'running'
        AND lease_expires_at > clock_timestamp()
        AND (external_task_id IS NULL OR external_task_id = $4)`,
    [lease.projectId, lease.jobId, lease.leaseToken, externalTaskId, pollWindowMs ?? null])
    if (!result.rowCount) throw new HttpError(409, '生成任务租约已失效，或外部任务编号已固定。')
  })
}

export async function deferProviderPolling(lease: JobLease, delayMs: number): Promise<void> {
  await transaction(async (client) => {
    const result = await client.query(`
      UPDATE manju_domain.generation_jobs SET lease_expires_at = clock_timestamp() + ($4::double precision * interval '1 millisecond')
      WHERE project_id = $1 AND id = $2 AND lease_token = $3 AND state = 'running'
        AND lease_expires_at > clock_timestamp() AND provider_poll_until IS NOT NULL`,
    [lease.projectId, lease.jobId, lease.leaseToken, delayMs])
    if (!result.rowCount) throw new HttpError(409, '外部生成任务租约已失效。')
  })
}

export async function markProviderGenerationUncertain(lease: JobLease): Promise<void> {
  await transaction(async (client) => {
    const result = await client.query(`
      UPDATE manju_domain.generation_jobs SET state = 'uncertain', lease_token = NULL, lease_expires_at = NULL,
        provider_poll_until = NULL
      WHERE project_id = $1 AND id = $2 AND lease_token = $3 AND state = 'running'
        AND lease_expires_at > clock_timestamp()`, [lease.projectId, lease.jobId, lease.leaseToken])
    if (!result.rowCount) throw new HttpError(409, '外部生成任务租约已失效。')
  })
}

export async function releaseGenerationReservation(
  client: PoolClient, accountId: string, reservedUnits: number, actualUnits: number,
): Promise<void> {
  const budget = await client.query(`
    UPDATE manju_domain.generation_budgets
    SET held_units = held_units - $2::bigint, available_units = available_units + $3::bigint
    WHERE account_id = $1 AND held_units >= $2::bigint`,
  [accountId, reservedUnits, reservedUnits - actualUnits])
  if (!budget.rowCount) throw new Error('Generation reservation accounting is inconsistent.')
}

async function settleJob(key: JobKey, outcome: JobOutcome, leaseToken: string | null, writeResult?: ResultWriter) {
  checkJobKey(key)
  if ((outcome.state !== 'succeeded' && outcome.state !== 'failed')
    || !Number.isSafeInteger(outcome.actualUnits) || outcome.actualUnits < 0
    || (outcome.failureCode !== undefined && outcome.state !== 'failed')) {
    throw new HttpError(400, '生成任务的结算结果或实际用量无效。')
  }

  await transaction(async (client) => {
    if (writeResult) {
      const project = await client.query('SELECT 1 FROM public.projects WHERE id = $1 FOR UPDATE', [key.projectId])
      if (!project.rowCount) throw new HttpError(404, '找不到这个项目。')
    }
    const job = await lockJob(client, key)
    const expectedState = leaseToken === null ? 'uncertain' : 'running'
    if (job.state !== expectedState) throw new HttpError(409, '生成任务不在可结算状态。')
    if (outcome.actualUnits > job.reserved_units) throw new HttpError(409, '实际用量超过任务预留额度。')

    const updated = await client.query(`
      UPDATE manju_domain.generation_jobs
      SET state = $3, actual_units = $4, lease_token = NULL, lease_expires_at = NULL, failure_code = $7
      WHERE project_id = $1 AND id = $2 AND state = $5
        AND ($6::uuid IS NULL OR (lease_token = $6 AND lease_expires_at > clock_timestamp()))`,
    [key.projectId, key.jobId, outcome.state, outcome.actualUnits, expectedState, leaseToken, outcome.failureCode ?? null])
    if (!updated.rowCount) throw new HttpError(409, '生成任务租约已失效。')
    if (writeResult) await writeResult(client)

    await client.query(`
      INSERT INTO manju_domain.generation_settlements (project_id, job_id, outcome, actual_units, reserved_units)
      VALUES ($1, $2, $3, $4, $5)`,
    [key.projectId, key.jobId, outcome.state, outcome.actualUnits, job.reserved_units])

    await releaseGenerationReservation(client, job.requested_by, job.reserved_units, outcome.actualUnits)
    await recordProjectEvent(client, key.projectId, job.requested_by, {
      action: 'generation.settled', subjectId: key.jobId, facts: { outcome: outcome.state },
    })
  })
}

// Terminal jobs cannot be settled again, even with an identical outcome.
export async function finishGenerationJob(lease: JobLease, outcome: JobOutcome, writeResult?: ResultWriter): Promise<void> {
  checkLeaseToken(lease.leaseToken)
  if (writeResult && outcome.state !== 'succeeded') throw new HttpError(400, '只有成功任务可以保存产出。')
  await settleJob(lease, outcome, lease.leaseToken, writeResult)
}

export async function recoverExpiredGenerationJobs(resumeProviderPolling = false): Promise<number> {
  return transaction(async (client) => {
    const recovered = await client.query(`
      WITH expired AS (
        SELECT job.project_id, job.id FROM manju_domain.generation_jobs job
        WHERE job.state = 'running' AND job.lease_expires_at <= now()
          AND NOT EXISTS (${knownLocalApprovalQuery})
          AND ($1::boolean = false OR job.provider_poll_until IS NULL OR job.provider_poll_until <= now())
        FOR UPDATE OF job SKIP LOCKED
      )
      UPDATE manju_domain.generation_jobs AS job
      SET state = 'uncertain', lease_token = NULL, lease_expires_at = NULL
      FROM expired
      WHERE job.project_id = expired.project_id AND job.id = expired.id`, [resumeProviderPolling])
    return recovered.rowCount ?? 0
  })
}

export function startGenerationRecovery(resumeProviderPolling = false): () => Promise<void> {
  let active: Promise<void> | undefined
  let warningLogged = false
  function sweep() {
    if (active) return
    active = recoverExpiredGenerationJobs(resumeProviderPolling).then(() => { warningLogged = false }).catch(() => {
      if (!warningLogged) console.warn('生成任务状态暂未恢复，稍后重试。')
      warningLogged = true
    }).finally(() => { active = undefined })
  }
  const timer = setInterval(sweep, 10_000)
  timer.unref()
  sweep()
  return async () => {
    clearInterval(timer)
    await active
  }
}

// Only trusted reconciliation code may confirm an uncertain job's final charge.
export async function resolveUncertainGenerationJob(key: JobKey, outcome: JobOutcome): Promise<void> {
  await settleJob(key, outcome, null)
}
