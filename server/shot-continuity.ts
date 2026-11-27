import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { Shot, ShotContinuityReview, ShotManifest, ShotReviewIssue, User } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { checkShotContinuity } from './continuity-rules.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import type { ProjectState } from './model/read-project.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const pathScope = z.object({ id: uuid, shotId: uuid })
const recordIssue = z.strictObject({
  manifestId: uuid, requestId: uuid, candidateId: uuid.optional(),
  category: z.enum(['identity', 'costume', 'composition', 'continuity', 'prop', 'other']),
  severity: z.enum(['warning', 'error']),
  description: z.string().trim().min(1).max(1000).refine((value) => !/[\0\uD800-\uDFFF]/u.test(value)),
})
const statusInput = z.strictObject({
  status: z.enum(['open', 'resolved']),
  expectedRevision: z.number().int().nonnegative(),
  candidateId: uuid.optional(),
})
type Scope = { projectId: string; shotId: string; accountId: string }
type ReviewContext = { record: ProjectState; shot: Shot }
type IssueRow = Pick<ShotReviewIssue, 'id' | 'category' | 'severity' | 'description' | 'status' | 'revision'> & {
  created_at: Date
  resolved_at: Date | null
  candidate_id: string | null
}

function ownedScope(params: unknown, user: User): Scope {
  const parsed = pathScope.safeParse(params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头。')
  return { projectId: parsed.data.id, shotId: parsed.data.shotId, accountId: user.id }
}

async function reviewContext(client: PoolClient, scope: Scope, writing: boolean): Promise<ReviewContext> {
  const { rows: [project] } = await client.query<{ archived_at: Date | null }>(
    `SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR ${writing ? 'UPDATE' : 'SHARE'}`,
    [scope.projectId, scope.accountId],
  )
  if (!project) throw new HttpError(404, '找不到这个项目。')
  if (writing && project.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
  const record = await readProjectState(client, scope.projectId)
  const shot = record.shots.find(({ id }) => id === scope.shotId)
  if (!shot) throw new HttpError(404, '找不到这个镜头。')
  if (writing && shot.archivedAt) throw new HttpError(409, '请先恢复此镜头，再记录或处理问题。')
  return { record, shot }
}

function scopedManifest(context: ReviewContext, manifestId: string): ShotManifest {
  const manifest = context.record.manifests.find((entry) => entry.id === manifestId && entry.shot.id === context.shot.id)
  if (!manifest) throw new HttpError(404, '找不到这个镜头的生产清单。')
  return manifest
}

async function requireCandidate(client: PoolClient, scope: Scope, manifestId: string, candidateId: string): Promise<void> {
  const { rowCount } = await client.query(`
    SELECT 1 FROM manju_domain.shot_candidates candidate
    JOIN manju_domain.generation_jobs job
      ON (job.project_id, job.episode_id, job.shot_id, job.id)
       = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
    WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.id) = ($1, $1, $2, $3)
      AND job.manifest_id = $4
  `, [scope.projectId, scope.shotId, candidateId, manifestId])
  if (!rowCount) throw new HttpError(404, '找不到这个镜头清单下的候选。')
}

async function buildReview(
  client: PoolClient, scope: Scope, context: ReviewContext, manifest: ShotManifest, candidateId?: string,
): Promise<ShotContinuityReview> {
  const keys = [scope.projectId, scope.shotId, manifest.id, candidateId ?? null]
  const { rows } = await client.query<IssueRow>(`
    SELECT issue.id, issue.category, issue.severity, issue.description, issue.created_at, issue.candidate_id,
           COALESCE(latest.status, 'open') AS status, COALESCE(latest.revision, 0) AS revision,
           CASE WHEN latest.status = 'resolved' THEN latest.changed_at END AS resolved_at
    FROM manju_domain.shot_review_issues issue
    LEFT JOIN LATERAL (
      SELECT status, revision, changed_at FROM manju_domain.shot_review_issue_status event
      WHERE (event.project_id, event.episode_id, event.shot_id, event.issue_id)
        = (issue.project_id, issue.episode_id, issue.shot_id, issue.id)
      ORDER BY revision DESC LIMIT 1
    ) latest ON true
    WHERE (issue.project_id, issue.episode_id, issue.shot_id, issue.manifest_id) = ($1, $1, $2, $3)
      AND ($4::uuid IS NULL OR issue.candidate_id = $4)
    ORDER BY issue.created_at, issue.id
  `, keys)
  const approvedAssetKeys = new Set(context.record.assets.flatMap((asset) =>
    asset.versions.filter(({ approvedAt, approved }) => approvedAt || approved).map(({ id }) => `${asset.id}/${id}`),
  ))
  const version = context.record.versions.find(({ id }) => id === manifest.source.scriptVersionId)
  return {
    shotId: scope.shotId, manifestId: manifest.id,
    ...(candidateId ? { candidateId } : {}),
    rules: checkShotContinuity(manifest, version, approvedAssetKeys),
    issues: rows.map(({ created_at, resolved_at, candidate_id, ...issue }) => ({
      ...issue, createdAt: created_at.toISOString(),
      ...(candidate_id ? { candidateId: candidate_id } : {}),
      ...(resolved_at ? { resolvedAt: resolved_at.toISOString() } : {}),
    })),
  }
}

export const shotContinuityRouter = Router({ mergeParams: true })

shotContinuityRouter.get('/', async (req, res) => {
  const scope = ownedScope(req.params, res.locals.user as User)
  const { manifestId, candidateId } = z.object({ manifestId: uuid, candidateId: uuid.optional() }).parse(req.query)
  res.json(await transaction(async (client) => {
    const context = await reviewContext(client, scope, false)
    const manifest = scopedManifest(context, manifestId)
    if (candidateId) await requireCandidate(client, scope, manifest.id, candidateId)
    return buildReview(client, scope, context, manifest, candidateId)
  }))
})

shotContinuityRouter.post('/issues', async (req, res) => {
  const scope = ownedScope(req.params, res.locals.user as User)
  const input = recordIssue.parse(req.body)
  res.json(await transaction(async (client) => {
    const context = await reviewContext(client, scope, true)
    const manifest = scopedManifest(context, input.manifestId)
    if (input.candidateId) await requireCandidate(client, scope, manifest.id, input.candidateId)
    const keys = [scope.projectId, scope.shotId, input.requestId]
    const { rows: [prior] } = await client.query<{
      manifest_id: string; candidate_id: string | null; category: string; severity: string; description: string
    }>(`
      SELECT manifest_id, candidate_id, category, severity, description FROM manju_domain.shot_review_issues
      WHERE (project_id, episode_id, shot_id, id) = ($1, $1, $2, $3)
    `, keys)
    if (prior) {
      if (prior.manifest_id !== manifest.id || prior.candidate_id !== (input.candidateId ?? null)
        || prior.category !== input.category || prior.severity !== input.severity
        || prior.description !== input.description) throw new HttpError(409, '此记录编号已用于另一条问题。')
      return buildReview(client, scope, context, manifest, input.candidateId)
    }
    await client.query(`
      INSERT INTO manju_domain.shot_review_issues
        (project_id, episode_id, shot_id, id, manifest_id, category, severity, description, created_by, candidate_id)
      VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [...keys, manifest.id, input.category, input.severity, input.description, scope.accountId, input.candidateId ?? null])
    await recordProjectEvent(client, scope.projectId, scope.accountId, {
      action: 'shot.issue_recorded', subjectId: input.requestId,
      facts: { shotId: scope.shotId, manifestId: manifest.id, candidateId: input.candidateId, category: input.category, severity: input.severity },
    })
    return buildReview(client, scope, context, manifest, input.candidateId)
  }))
})

shotContinuityRouter.patch('/issues/:issueId', async (req, res) => {
  const scope = ownedScope(req.params, res.locals.user as User)
  const id = uuid.safeParse(req.params.issueId)
  if (!id.success) throw new HttpError(404, '找不到这条问题。')
  const { status, expectedRevision, candidateId } = statusInput.parse(req.body)
  res.json(await transaction(async (client) => {
    const context = await reviewContext(client, scope, true)
    const keys = [scope.projectId, scope.shotId, id.data]
    const { rows: [issue] } = await client.query<{ manifest_id: string; candidate_id: string | null; status: string; revision: number }>(`
      SELECT issue.manifest_id, issue.candidate_id, COALESCE(latest.status, 'open') AS status, COALESCE(latest.revision, 0) AS revision
      FROM manju_domain.shot_review_issues issue
      LEFT JOIN LATERAL (
        SELECT status, revision FROM manju_domain.shot_review_issue_status event
        WHERE (event.project_id, event.episode_id, event.shot_id, event.issue_id)
          = (issue.project_id, issue.episode_id, issue.shot_id, issue.id)
        ORDER BY revision DESC LIMIT 1
      ) latest ON true
      WHERE (issue.project_id, issue.episode_id, issue.shot_id, issue.id) = ($1, $1, $2, $3)
    `, keys)
    if (!issue || (candidateId && issue.candidate_id !== candidateId)) throw new HttpError(404, '找不到这条问题。')
    const manifest = scopedManifest(context, issue.manifest_id)
    if (issue.status === status) return buildReview(client, scope, context, manifest, candidateId)
    if (issue.revision !== expectedRevision) throw new HttpError(409, '问题状态已变化，请重新加载复核。')

    await client.query(`
      INSERT INTO manju_domain.shot_review_issue_status (project_id, episode_id, shot_id, issue_id, revision, status, changed_by)
      VALUES ($1, $1, $2, $3, $4, $5, $6)
    `, [...keys, issue.revision + 1, status, scope.accountId])
    await recordProjectEvent(client, scope.projectId, scope.accountId, {
      action: 'shot.issue_status_changed', subjectId: id.data,
      facts: { shotId: scope.shotId, manifestId: manifest.id, status },
    })
    return buildReview(client, scope, context, manifest, candidateId)
  }))
})
