import type { RequestHandler } from 'express'
import { z } from 'zod'
import type { GenerationUsage, User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
type UsageRow = {
  available: string; held: string
  image_used: string; image_reserved: string; image_count: string
  video_used: string; video_reserved: string; video_count: string
}

export const readGenerationUsage: RequestHandler = async (req, res) => {
  const parsed = uuid.safeParse(req.params.id)
  if (!parsed.success) throw new HttpError(404, '找不到这个项目。')
  const projectId = parsed.data
  const { id: accountId } = res.locals.user as User
  const { rows: [usage] } = await pool.query<UsageRow>(`
    SELECT COALESCE(budget.available_units, 0)::text AS available, COALESCE(budget.held_units, 0)::text AS held,
           activity.*
    FROM public.projects project
    LEFT JOIN manju_domain.generation_budgets budget ON budget.account_id = project.owner_id
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(job.actual_units) FILTER (WHERE job.kind = 'image'), 0)::text AS image_used,
             COALESCE(SUM(job.actual_units) FILTER (WHERE job.kind = 'video'), 0)::text AS video_used,
             COALESCE(SUM(job.reserved_units) FILTER (WHERE job.kind = 'image' AND job.state IN ('queued', 'running', 'uncertain')), 0)::text AS image_reserved,
             COALESCE(SUM(job.reserved_units) FILTER (WHERE job.kind = 'video' AND job.state IN ('queued', 'running', 'uncertain')), 0)::text AS video_reserved,
             (COUNT(*) FILTER (WHERE job.kind = 'image'))::text AS image_count,
             (COUNT(*) FILTER (WHERE job.kind = 'video'))::text AS video_count
      FROM (
        SELECT job.kind, job.state, job.reserved_units, settlement.actual_units
        FROM manju_domain.generation_jobs job
        LEFT JOIN manju_domain.generation_settlements settlement
          ON (settlement.project_id, settlement.job_id) = (job.project_id, job.id)
        WHERE job.project_id = project.id AND job.requested_by = project.owner_id
        UNION ALL
        SELECT 'image', job.state, job.reserved_units, settlement.actual_units
        FROM manju_domain.asset_image_jobs job
        LEFT JOIN manju_domain.asset_image_settlements settlement
          ON (settlement.project_id, settlement.job_id) = (job.project_id, job.id)
        WHERE job.project_id = project.id AND job.requested_by = project.owner_id
      ) job
    ) activity
    WHERE project.id = $1 AND project.owner_id = $2
  `, [projectId, accountId])
  if (!usage) throw new HttpError(404, '找不到这个项目。')

  const result: GenerationUsage = {
    projectId,
    account: { availableUnits: usage.available, reservedUnits: usage.held },
    image: { usedUnits: usage.image_used, reservedUnits: usage.image_reserved, taskCount: usage.image_count },
    video: { usedUnits: usage.video_used, reservedUnits: usage.video_reserved, taskCount: usage.video_count },
  }
  res.json(result)
}
