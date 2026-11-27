import type { RequestHandler } from 'express'
import { z } from 'zod'
import type { ShotCandidateSelection, User } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const scope = z.object({ id: uuid, shotId: uuid, candidateId: uuid })
const selectionInput = z.strictObject({
  requestId: uuid,
  expectedSelectionId: uuid.nullable(),
  action: z.enum(['approve', 'rollback']),
})
type SelectionRow = {
  id: string
  candidate_id: string
  kind: ShotCandidateSelection['kind']
  selected_at: Date
  action: ShotCandidateSelection['action']
  previous_selection_id: string | null
  selected_by: string
}
const selectionColumns = 'id, candidate_id, kind, selected_at, action, previous_selection_id, selected_by'

function view(row: SelectionRow): ShotCandidateSelection {
  return {
    id: row.id, candidateId: row.candidate_id, kind: row.kind, selectedAt: row.selected_at.toISOString(), action: row.action,
    ...(row.previous_selection_id ? { previousSelectionId: row.previous_selection_id } : {}),
  }
}

export const selectShotCandidate: RequestHandler = async (req, res) => {
  const parsed = scope.safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头的候选。')
  const { id: projectId, shotId, candidateId } = parsed.data
  const { id: accountId } = res.locals.user as User
  const input = selectionInput.parse(req.body)
  const selection = await transaction(async (client) => {
    const { rows: [shot] } = await client.query<{ archived: boolean }>(`
      SELECT shot.archived_at IS NOT NULL OR project.archived_at IS NOT NULL AS archived
      FROM public.projects project
      JOIN manju_domain.shots shot ON (shot.project_id, shot.episode_id) = (project.id, project.id)
      WHERE project.id = $1 AND shot.id = $2 AND project.owner_id = $3
      FOR UPDATE OF project
    `, [projectId, shotId, accountId])
    if (!shot) throw new HttpError(404, '找不到这个镜头。')
    const { rows: [candidate] } = await client.query<{ kind: ShotCandidateSelection['kind'] }>(`
      SELECT kind FROM manju_domain.shot_candidates WHERE (project_id, episode_id, shot_id, id) = ($1, $1, $2, $3)
    `, [projectId, shotId, candidateId])
    if (!candidate) throw new HttpError(404, '找不到这个镜头的候选。')
    const keys = [projectId, shotId, candidate.kind]
    const { rows: [prior] } = await client.query<SelectionRow>(`
      SELECT ${selectionColumns} FROM manju_domain.shot_selection_events
      WHERE (project_id, episode_id, shot_id, kind, id) = ($1, $1, $2, $3, $4)
    `, [...keys, input.requestId])
    if (prior) {
      if (prior.candidate_id !== candidateId || prior.action !== input.action || prior.selected_by !== accountId
        || prior.previous_selection_id !== input.expectedSelectionId) throw new HttpError(409, '请求编号已用于另一项候选决定。')
      return view(prior)
    }
    if (shot.archived) throw new HttpError(409, '请先恢复已归档的项目或镜头，再修改正式候选。')

    const { rows: [current] } = await client.query<{ selection_id: string; candidate_id: string }>(`
      SELECT selected.selection_id, event.candidate_id
      FROM manju_domain.shot_selections selected
      JOIN manju_domain.shot_selection_events event
        ON (event.project_id, event.episode_id, event.shot_id, event.kind, event.id)
         = (selected.project_id, selected.episode_id, selected.shot_id, selected.kind, selected.selection_id)
      WHERE (selected.project_id, selected.episode_id, selected.shot_id, selected.kind) = ($1, $1, $2, $3)
    `, keys)
    if ((current?.selection_id ?? null) !== input.expectedSelectionId) {
      throw new HttpError(409, '正式候选已变化，请刷新后再确认。')
    }
    if (current?.candidate_id === candidateId) throw new HttpError(409, '此候选已是正式版本。')
    if (input.action === 'rollback') {
      const historical = await client.query(`
        SELECT 1 FROM manju_domain.shot_selection_events
        WHERE (project_id, episode_id, shot_id, kind, candidate_id) = ($1, $1, $2, $3, $4)
        LIMIT 1
      `, [...keys, candidateId])
      if (!current || !historical.rowCount) throw new HttpError(422, '请选择曾批准过的候选回退。')
    }

    const { rows: [decided] } = await client.query<SelectionRow>(`
      INSERT INTO manju_domain.shot_selection_events
        (project_id, episode_id, shot_id, kind, id, candidate_id, selected_by, action, previous_selection_id)
      VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING ${selectionColumns}
    `, [...keys, input.requestId, candidateId, accountId, input.action, input.expectedSelectionId])
    await client.query(`
      INSERT INTO manju_domain.shot_selections (project_id, episode_id, shot_id, kind, selection_id)
      VALUES ($1, $1, $2, $3, $4)
      ON CONFLICT (project_id, episode_id, shot_id, kind) DO UPDATE SET selection_id = EXCLUDED.selection_id
    `, [...keys, decided.id])
    await recordProjectEvent(client, projectId, accountId, {
      action: 'shot.candidate_selected', subjectId: decided.id,
      facts: { shotId, candidateId, kind: candidate.kind, decision: input.action },
    })
    return view(decided)
  })
  res.json(selection)
}
