import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ShotManifest } from '../shared/domain.ts'
import { pool } from './db.ts'
import type { ClaimedJob, GenerationWorkerTarget } from './generation-worker.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

export async function loadApprovedGeneration(job: ClaimedJob, worker: GenerationWorkerTarget) {
  const { rows: [row] } = await pool.query<{ snapshot: ShotManifest; sha256: string; reserved_units: number }>(`
    SELECT manifest.snapshot, manifest.sha256, job.reserved_units
    FROM manju_domain.generation_manifests manifest
    JOIN manju_domain.generation_job_approvals approval
      ON approval.project_id = manifest.project_id AND approval.job_id = $5
      AND approval.manifest_sha256 = manifest.sha256 AND approval.provider_id = $6 AND approval.model_id = $7
    JOIN manju_domain.generation_jobs job
      ON (job.project_id, job.id, job.episode_id, job.shot_id, job.manifest_id)
       = (approval.project_id, approval.job_id, manifest.episode_id, manifest.shot_id, manifest.id)
    JOIN public.projects project ON project.id = job.project_id AND project.owner_id = job.requested_by
    WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $2, $3, $4)
      AND manifest.snapshot_version = 1
  `, [job.projectId, job.episodeId, job.shotId, job.manifestId, job.jobId, worker.providerId, worker.modelId])
  if (!row || row.snapshot.id !== job.manifestId || row.snapshot.projectId !== job.projectId
    || row.snapshot.episodeId !== job.episodeId || row.snapshot.shot.id !== job.shotId
    || row.snapshot.generation?.kind !== worker.kind
    || !verifyShotManifestHash(row.snapshot, row.sha256)) return undefined
  return { manifest: row.snapshot, reservedUnits: row.reserved_units }
}

export async function writeGenerationCandidate(client: PoolClient, job: ClaimedJob, mediaId: string, sourceImageId?: string) {
  await client.query(`
    INSERT INTO manju_domain.shot_candidates (project_id, episode_id, shot_id, id, job_id, kind, media_id, source_image_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [job.projectId, job.episodeId, job.shotId, randomUUID(), job.jobId, job.kind, mediaId, sourceImageId ?? null])
}
