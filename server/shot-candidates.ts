import { Router } from 'express'
import { z } from 'zod'
import type { ShotCandidate, ShotCandidatePage, User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { requestLocalImageEdit } from './shot-image-edits.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const scope = z.object({ id: uuid, shotId: uuid })
const listQuery = z.strictObject({
  kind: z.enum(['image', 'video']).optional(),
  before: z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number).pipe(z.number().int().max(2147483647)).optional(),
})
const pageSize = 30
type CandidateRow = { candidate: (Omit<ShotCandidate, 'sourceCandidateId'> & {
  ordinal: number; local: boolean; sourceCandidateId: string | null
}) | null }

export const shotCandidatesRouter = Router({ mergeParams: true })

shotCandidatesRouter.get('/', async (req, res) => {
  const parsed = scope.safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头。')
  const { id: projectId, shotId } = parsed.data
  const { kind, before } = listQuery.parse(req.query)
  const { id: accountId } = res.locals.user as User
  const { rows } = await pool.query<CandidateRow>(`
    SELECT CASE WHEN page.id IS NOT NULL THEN row_to_json(page) END AS candidate
    FROM manju_domain.shots shot
    JOIN public.projects project ON project.id = shot.project_id AND project.owner_id = $3
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.job_id AS "jobId", job.manifest_id AS "manifestId",
             candidate.media_id AS "mediaId", candidate.kind, media.created_at AS "createdAt",
             edits.source_candidate_id AS "sourceCandidateId",
             media.ordinal, COALESCE(approval.provider_id = 'local', false) AS local
      FROM manju_domain.shot_candidates candidate
      JOIN manju_domain.generation_jobs job
        ON (job.project_id, job.episode_id, job.shot_id, job.id)
         = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
      JOIN manju_domain.media_files media
        ON (media.project_id, media.id) = (candidate.project_id, candidate.media_id)
      LEFT JOIN manju_domain.generation_job_approvals approval
        ON (approval.project_id, approval.job_id) = (job.project_id, job.id)
      LEFT JOIN manju_domain.generation_image_edits edits
        ON (edits.project_id, edits.job_id) = (job.project_id, job.id)
      WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id) = (shot.project_id, shot.episode_id, shot.id)
        AND ($4::text IS NULL OR candidate.kind = $4) AND ($5::integer IS NULL OR media.ordinal < $5)
      ORDER BY media.ordinal DESC, candidate.id DESC
      LIMIT $6
    ) page ON true
    WHERE (shot.project_id, shot.episode_id, shot.id) = ($1, $1, $2)
    ORDER BY page.ordinal DESC NULLS LAST, page.id DESC
  `, [projectId, shotId, accountId, kind ?? null, before ?? null, pageSize + 1])
  if (!rows.length) throw new HttpError(404, '找不到这个镜头。')
  const page = rows.slice(0, pageSize).flatMap(({ candidate }) => candidate ? [candidate] : [])
  const result: ShotCandidatePage = {
    shotId,
    candidates: page.map(({ ordinal: _ordinal, local, sourceCandidateId, ...candidate }) => ({
      ...candidate, ...(local ? { localPlaceholder: true } : {}), ...(sourceCandidateId ? { sourceCandidateId } : {}),
    })),
    nextBefore: rows.length > pageSize ? page.at(-1)?.ordinal ?? null : null,
  }
  res.json(result)
})

shotCandidatesRouter.post('/:candidateId/local-edit', requestLocalImageEdit)
