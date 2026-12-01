import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { PoolClient } from 'pg'
import { configuredImageModel, generateAgnesAssetImage } from './agnes-image-provider.ts'
import { imageModelConfig, isAgnesSubmissionRefused } from './agnes.ts'
import { assetImageSnapshotSchema, hashAssetImagePlan } from './asset-image-jobs.ts'
import { approveBatchResult, batchApprovalCurrent } from './asset-image-batch.ts'
import { recordProjectEvent } from './audit.ts'
import { transaction } from './db.ts'
import { releaseGenerationReservation } from './generation-worker.ts'
import { availableGenerationSlots, lockGenerationBudget, MAX_ACTIVE_PER_ACCOUNT } from './generation-jobs.ts'
import { HttpError } from './http.ts'
import { MAX_ASSET_REFERENCES, prepareImage, saveGeneratedImage } from './media.ts'
import { readProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'

type JobKey = { projectId: string; jobId: string }
type Lease = JobKey & { leaseToken: string }
type ClaimedJob = Lease & {
  assetId: string
  baseVersionId: string
  reservedUnits: number
  snapshot: unknown
  snapshotHash: string
}
type JobRow = { requested_by: string; asset_id: string; base_version_id: string; reserved_units: number }
type PreparedImage = ReturnType<typeof prepareImage>
type Outcome = { state: 'succeeded'; image: PreparedImage } | { state: 'failed'; failureCode: 'invalid_plan' | 'execution_failed' }

const imageRequestMs = 180_000
const imageLeaseMs = imageRequestMs + 30_000
const checkIntervalMs = 1_000

async function claimNextAssetImageJob(): Promise<ClaimedJob | undefined> {
  return transaction(async (client) => {
    const { rows: [candidate] } = await client.query<{ project_id: string; id: string; requested_by: string; admitted: boolean | null }>(`
      SELECT job.project_id, job.id, job.requested_by, batch.admitted
      FROM manju_domain.asset_image_jobs job
      JOIN public.projects project ON project.id = job.project_id
      LEFT JOIN manju_domain.asset_image_batch_jobs batch ON (batch.project_id, batch.job_id) = (job.project_id, job.id)
      WHERE (job.state = 'queued' OR (job.state = 'running' AND job.submission_started_at IS NULL
          AND job.lease_expires_at <= clock_timestamp()))
        AND (batch.admitted IS DISTINCT FROM false OR
          (SELECT count(*) FROM manju_domain.active_generation_slots slots WHERE slots.requested_by = job.requested_by) < $1)
      ORDER BY job.created_at, job.project_id, job.id
      LIMIT 1 FOR UPDATE OF project SKIP LOCKED
    `, [MAX_ACTIVE_PER_ACCOUNT])
    if (!candidate) return
    if (candidate.admitted === false) {
      await lockGenerationBudget(client, candidate.requested_by)
      if (!await availableGenerationSlots(client, candidate.requested_by)) return
      await client.query('UPDATE manju_domain.asset_image_batch_jobs SET admitted = true WHERE project_id = $1 AND job_id = $2',
        [candidate.project_id, candidate.id])
    }
    const { rows: [job] } = await client.query<ClaimedJob>(`
      UPDATE manju_domain.asset_image_jobs job
      SET state = 'running', lease_token = $1, lease_expires_at = clock_timestamp() + interval '30 seconds'
      WHERE (job.project_id, job.id) = ($2, $3)
        AND (job.state = 'queued' OR (job.state = 'running' AND job.submission_started_at IS NULL
          AND job.lease_expires_at <= clock_timestamp()))
      RETURNING job.project_id AS "projectId", job.id AS "jobId", job.asset_id AS "assetId",
        job.base_version_id AS "baseVersionId", job.lease_token AS "leaseToken", job.reserved_units AS "reservedUnits",
        job.snapshot, job.snapshot_sha256 AS "snapshotHash"
    `, [randomUUID(), candidate.project_id, candidate.id])
    return job
  })
}

async function lockProject(client: PoolClient, projectId: string) {
  const { rows: [project] } = await client.query<{ owner_id: string; archived_at: Date | null }>(`
    SELECT owner_id, archived_at FROM public.projects WHERE id = $1 FOR UPDATE
  `, [projectId])
  if (!project) throw new HttpError(404, '找不到这个项目。')
  return project
}

async function startSubmission(lease: Lease): Promise<boolean> {
  return transaction(async (client) => {
    const project = await lockProject(client, lease.projectId)
    if (project.archived_at || await batchApprovalCurrent(client, lease.projectId, lease.jobId) === false) return false
    const result = await client.query(`
      UPDATE manju_domain.asset_image_jobs job
      SET submission_started_at = clock_timestamp(),
          lease_expires_at = clock_timestamp() + ($5::double precision * interval '1 millisecond')
      FROM manju_domain.assets asset
      WHERE (job.project_id, job.id, job.lease_token, job.requested_by) = ($1, $2, $3, $4)
        AND job.state = 'running' AND job.submission_started_at IS NULL AND job.lease_expires_at > clock_timestamp()
        AND (asset.project_id, asset.id) = (job.project_id, job.asset_id) AND asset.archived_at IS NULL
    `, [lease.projectId, lease.jobId, lease.leaseToken, project.owner_id, imageLeaseMs])
    return Boolean(result.rowCount)
  })
}

async function saveResultVersion(client: PoolClient, projectId: string, jobId: string, job: JobRow, image: PreparedImage, archived: boolean) {
  const previous = await readProjectState(client, projectId)
  const asset = previous.assets.find(entry => entry.id === job.asset_id)
  const base = asset?.versions.find(version => version.id === job.base_version_id)
  if (!asset || !base || (base.mediaIds?.length ?? 0) >= MAX_ASSET_REFERENCES) {
    throw new Error('Locked asset version no longer accepts a reference image.')
  }
  const version = {
    id: randomUUID(), description: base.description, createdAt: new Date().toISOString(),
    mediaIds: [...(base.mediaIds ?? []), image.metadata.id], ...(base.profile ? { profile: base.profile } : {}),
  }
  const assets = previous.assets.map(entry => entry.id === asset.id ? { ...entry, versions: [...entry.versions, version] } : entry)
  await saveGeneratedImage(client, projectId, image)
  const next = { ...previous, assets }
  if (!archived && await batchApprovalCurrent(client, projectId, jobId, previous)) approveBatchResult(next, asset.id, version.id)
  await writeProjectState(client, projectId, job.requested_by, previous, next, false)
  await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [projectId])
  return version.id
}

async function settleAssetImageJob(key: JobKey, leaseToken: string | null, outcome: Outcome) {
  return transaction(async (client) => {
    const project = await lockProject(client, key.projectId)
    const { rows: [job] } = await client.query<JobRow>(`
      SELECT requested_by, asset_id, base_version_id, reserved_units
      FROM manju_domain.asset_image_jobs
      WHERE (project_id, id) = ($1, $2)
        AND (($3::uuid IS NULL AND state = 'uncertain')
          OR (state = 'running' AND lease_token = $3 AND lease_expires_at > clock_timestamp()))
      FOR UPDATE
    `, [key.projectId, key.jobId, leaseToken])
    if (!job) throw new HttpError(409, '资产图任务租约已失效或任务已结算。')

    const versionId = outcome.state === 'succeeded'
      ? await saveResultVersion(client, key.projectId, key.jobId, job, outcome.image, Boolean(project.archived_at)) : null
    const actualUnits = outcome.state === 'succeeded' ? job.reserved_units : 0
    await client.query(`
      UPDATE manju_domain.asset_image_jobs
      SET state = $3, actual_units = $4, result_version_id = $5, failure_code = $6,
          lease_token = NULL, lease_expires_at = NULL
      WHERE (project_id, id) = ($1, $2)
    `, [key.projectId, key.jobId, outcome.state, actualUnits, versionId,
      outcome.state === 'failed' ? outcome.failureCode : null])
    await client.query(`
      INSERT INTO manju_domain.asset_image_settlements (project_id, job_id, outcome, reserved_units, actual_units)
      VALUES ($1, $2, $3, $4, $5)
    `, [key.projectId, key.jobId, outcome.state, job.reserved_units, actualUnits])
    await releaseGenerationReservation(client, job.requested_by, job.reserved_units, actualUnits)
    await recordProjectEvent(client, key.projectId, job.requested_by, {
      action: 'asset.image_settled', subjectId: key.jobId,
      facts: { assetId: job.asset_id, baseVersionId: job.base_version_id, outcome: outcome.state, ...(versionId ? { resultVersionId: versionId } : {}) },
    })
  })
}

async function markUncertain(lease: Lease) {
  return transaction(async (client) => {
    await lockProject(client, lease.projectId)
    await client.query(`
      UPDATE manju_domain.asset_image_jobs
      SET state = 'uncertain', lease_token = NULL, lease_expires_at = NULL
      WHERE (project_id, id, lease_token) = ($1, $2, $3) AND state = 'running' AND submission_started_at IS NOT NULL
    `, [lease.projectId, lease.jobId, lease.leaseToken])
  })
}

export async function recoverSubmittedAssetImages() {
  return transaction(async (client) => {
    const result = await client.query(`
      WITH expired AS (
        SELECT job.project_id, job.id FROM manju_domain.asset_image_jobs job
        JOIN public.projects project ON project.id = job.project_id
        WHERE job.state = 'running' AND job.submission_started_at IS NOT NULL AND job.lease_expires_at <= clock_timestamp()
        ORDER BY job.lease_expires_at, job.project_id, job.id
        LIMIT 100 FOR UPDATE OF project SKIP LOCKED
      )
      UPDATE manju_domain.asset_image_jobs job
      SET state = 'uncertain', lease_token = NULL, lease_expires_at = NULL
      FROM expired WHERE (job.project_id, job.id) = (expired.project_id, expired.id)
        AND job.state = 'running' AND job.submission_started_at IS NOT NULL AND job.lease_expires_at <= clock_timestamp()
    `)
    return result.rowCount ?? 0
  })
}

export async function processAssetImageJob(
  quotedUnits: number, submit: typeof generateAgnesAssetImage = generateAgnesAssetImage,
): Promise<boolean> {
  const job = await claimNextAssetImageJob()
  if (!job) return false
  const snapshot = assetImageSnapshotSchema.safeParse(job.snapshot)
  if (!snapshot.success || job.reservedUnits !== quotedUnits || snapshot.data.modelId !== configuredImageModel.id
    || hashAssetImagePlan(job.projectId, job.assetId, job.baseVersionId, snapshot.data, job.reservedUnits) !== job.snapshotHash
    || !await startSubmission(job)) {
    await settleAssetImageJob(job, job.leaseToken, { state: 'failed', failureCode: 'invalid_plan' })
    return true
  }

  let image: PreparedImage
  try {
    const result = await submit(snapshot.data, AbortSignal.timeout(imageRequestMs))
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[result.mime]
    image = prepareImage(`asset-${job.assetId}-reference.${extension}`, result.bytes)
    if (image.metadata.mime !== result.mime) throw new Error('Asset image type differs from the returned metadata.')
  } catch (error) {
    if (isAgnesSubmissionRefused(error)) {
      await settleAssetImageJob(job, job.leaseToken, { state: 'failed', failureCode: 'execution_failed' })
    } else {
      // A synchronous response can be lost after billing. Keep the reservation for manual reconciliation.
      await markUncertain(job)
    }
    return true
  }

  const save = () => settleAssetImageJob(job, job.leaseToken, { state: 'succeeded', image })
  try {
    await save()
  } catch (error) {
    if (error instanceof HttpError) throw error
    await wait(500)
    await save()
  }
  return true
}

export function resolveUncertainAssetImageJob(key: JobKey): Promise<void> {
  return settleAssetImageJob(key, null, { state: 'failed', failureCode: 'execution_failed' })
}

export function startAssetImageWorker(): () => Promise<void> {
  const units = imageModelConfig?.units
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  let stopping = false
  let nextSweepAt = 0
  let warningLogged = false

  async function tick() {
    let delay = checkIntervalMs
    try {
      if (Date.now() >= nextSweepAt) {
        await recoverSubmittedAssetImages()
        nextSweepAt = Date.now() + 10_000
      }
      if (units !== undefined && await processAssetImageJob(units)) delay = 0
      warningLogged = false
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409)) {
        if (!warningLogged) console.warn('资产参考图任务暂不可处理，稍后重试。')
        warningLogged = true
      }
    }
    if (!stopping) schedule(delay)
  }

  function schedule(delay: number) {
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
