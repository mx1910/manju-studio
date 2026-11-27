import { Router } from 'express'
import { z } from 'zod'
import type { ShotCandidate, ShotCandidatePage, ShotCandidateSelection, User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { selectShotCandidate } from './shot-candidate-selection.ts'
import { requestLocalImageEdit } from './shot-image-edits.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const scope = z.object({ id: uuid, shotId: uuid })
const listQuery = z.strictObject({
  kind: z.enum(['image', 'video']).optional(),
  before: z.string().regex(/^[1-9]\d{0,9}$/u).transform(Number).pipe(z.number().int().max(2147483647)).optional(),
})
const pageSize = 30
type CandidateRow = {
  candidate: (Omit<ShotCandidate, 'sourceCandidateId' | 'wasSelected'> & {
    ordinal: number; local: boolean; sourceCandidateId: string | null; wasSelected: boolean
  }) | null
  selection: (Omit<ShotCandidateSelection, 'previousSelectionId'> & { previousSelectionId: string | null }) | null
}

export const shotCandidatesRouter = Router({ mergeParams: true })

shotCandidatesRouter.get('/', async (req, res) => {
  const parsed = scope.safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头。')
  const { id: projectId, shotId } = parsed.data
  const { kind, before } = listQuery.parse(req.query)
  const { id: accountId } = res.locals.user as User
  const { rows } = await pool.query<CandidateRow>(`
    SELECT CASE WHEN page.id IS NOT NULL THEN row_to_json(page) END AS candidate,
           CASE WHEN chosen.id IS NOT NULL THEN row_to_json(chosen) END AS selection
    FROM manju_domain.shots shot
    JOIN public.projects project ON project.id = shot.project_id AND project.owner_id = $3
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.job_id AS "jobId", job.manifest_id AS "manifestId",
             candidate.media_id AS "mediaId", candidate.kind, media.created_at AS "createdAt",
             COALESCE(edits.source_candidate_id, candidate.source_image_id) AS "sourceCandidateId",
             EXISTS (
               SELECT 1 FROM manju_domain.shot_selection_events history
               WHERE (history.project_id, history.episode_id, history.shot_id, history.kind, history.candidate_id)
                   = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.kind, candidate.id)
             ) AS "wasSelected",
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
    LEFT JOIN LATERAL (
      SELECT event.id, event.candidate_id AS "candidateId", event.kind, event.selected_at AS "selectedAt", event.action,
             event.previous_selection_id AS "previousSelectionId"
      FROM manju_domain.shot_selections selected
      JOIN manju_domain.shot_selection_events event
        ON (event.project_id, event.episode_id, event.shot_id, event.kind, event.id)
         = (selected.project_id, selected.episode_id, selected.shot_id, selected.kind, selected.selection_id)
      WHERE (selected.project_id, selected.episode_id, selected.shot_id, selected.kind)
          = (shot.project_id, shot.episode_id, shot.id, $4)
    ) chosen ON true
    WHERE (shot.project_id, shot.episode_id, shot.id) = ($1, $1, $2)
    ORDER BY page.ordinal DESC NULLS LAST, page.id DESC
  `, [projectId, shotId, accountId, kind ?? null, before ?? null, pageSize + 1])
  if (!rows.length) throw new HttpError(404, '找不到这个镜头。')
  const page = rows.slice(0, pageSize).flatMap(({ candidate }) => candidate ? [candidate] : [])
  const chosen = rows[0].selection
  const result: ShotCandidatePage = {
    shotId,
    candidates: page.map(({ ordinal: _ordinal, local, sourceCandidateId, wasSelected, ...candidate }) => ({
      ...candidate, ...(local ? { localPlaceholder: true } : {}), ...(sourceCandidateId ? { sourceCandidateId } : {}),
      ...(wasSelected ? { wasSelected: true } : {}),
    })),
    nextBefore: rows.length > pageSize ? page.at(-1)?.ordinal ?? null : null,
    selection: chosen && {
      id: chosen.id, candidateId: chosen.candidateId, kind: chosen.kind, action: chosen.action,
      selectedAt: new Date(chosen.selectedAt).toISOString(),
      ...(chosen.previousSelectionId ? { previousSelectionId: chosen.previousSelectionId } : {}),
    },
  }
  res.json(result)
})

shotCandidatesRouter.post('/:candidateId/local-edit', requestLocalImageEdit)
shotCandidatesRouter.post('/:candidateId/select', selectShotCandidate)
