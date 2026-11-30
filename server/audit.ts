import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'

type SecurityEvent =
  | { action: 'auth.registered' | 'auth.login_succeeded' | 'auth.logged_out'; accountId: string }
  | { action: 'auth.login_failed' }
  | { action: 'project.access_denied'; accountId: string; projectId: string }

type ProjectEvent =
  | { action: 'project.created'; subjectId: string; facts: Record<string, never> }
  | { action: 'project.short_film_brief_saved'; subjectId: string; facts: { confirmed: boolean } }
  | { action: 'project.archived' | 'project.restored'; subjectId: string; facts: Record<string, never> }
  | { action: 'project.default_style_changed'; subjectId: string; facts: { assetId: string | null; versionId: string | null } }
  | { action: 'script.approved'; subjectId: string; facts: { episodeId: string } }
  | { action: 'script.analysis_completed'; subjectId: string; facts: { runId: string } }
  | { action: 'script.suggestions_ready'; subjectId: string; facts: { runId: string } }
  | { action: 'script.suggestion_decided'; subjectId: string; facts: { versionId: string; decision: 'accepted' | 'rejected' } }
  | { action: 'storyboard.created'; subjectId: string; facts: { shotCount: number } }
  | { action: 'shot.created'; subjectId: string; facts: { scriptVersionId: string; sceneId: string } }
  | { action: 'shot.archived' | 'shot.restored'; subjectId: string; facts: Record<string, never> }
  | { action: 'shot.order_changed'; subjectId: string; facts: { shotIds: string[] } }
  | { action: 'story.event_confirmed'; subjectId: string; facts: { scriptVersionId: string; sceneId: string; kind: string; sequence: number } }
  | { action: 'canvas.saved'; subjectId: string; facts: { scriptVersionId: string; revision: number; nodeCount: number; edgeCount: number } }
  | { action: 'shot.issue_recorded'; subjectId: string; facts: { shotId: string; manifestId: string; candidateId?: string; category: string; severity: string } }
  | { action: 'shot.issue_status_changed'; subjectId: string; facts: { shotId: string; manifestId: string; status: 'open' | 'resolved' } }
  | { action: 'script.idea_draft_created' | 'script.outline_draft_created'; subjectId: string; facts: { runId: string } }
  | { action: 'asset.approved' | 'asset.selection_changed'; subjectId: string; facts: { assetId: string } }
  | { action: 'asset.requirements_ready'; subjectId: string; facts: { runId: string } }
  | { action: 'asset.short_film_drafts_created'; subjectId: string; facts: { assetCount: number } }
  | { action: 'asset.image_submitted' | 'asset.image_cancelled'; subjectId: string; facts: { assetId: string; baseVersionId: string } }
  | { action: 'asset.image_settled'; subjectId: string; facts: {
    assetId: string; baseVersionId: string; outcome: 'succeeded' | 'failed'; resultVersionId?: string
  } }
  | { action: 'asset.references_upgraded'; subjectId: string; facts: { targetVersionId: string; shotIds: string[] } }
  | { action: 'asset.archived' | 'asset.restored'; subjectId: string; facts: Record<string, never> }
  | { action: 'generation.submitted'; subjectId: string; facts: { manifestId: string } }
  | { action: 'generation.cancelled'; subjectId: string; facts: { manifestId: string } }
  | { action: 'generation.recheck_requested'; subjectId: string; facts: { manifestId: string } }
  | { action: 'shot.candidate_selected'; subjectId: string; facts: { shotId: string; candidateId: string; kind: 'image' | 'video'; decision: 'approve' | 'rollback' } }
  | { action: 'generation.settled'; subjectId: string; facts: { outcome: 'succeeded' | 'failed' } }

export async function recordSecurityEvent(database: Pick<PoolClient, 'query'>, event: SecurityEvent) {
  await database.query(
    'INSERT INTO public.security_audit_events (action, account_id, subject_id) VALUES ($1, $2, $3)',
    [event.action, 'accountId' in event ? event.accountId : null, 'projectId' in event ? event.projectId : null],
  )
}

export async function recordProjectEvent(client: PoolClient, projectId: string, accountId: string, event: ProjectEvent) {
  await client.query(
    `INSERT INTO manju_domain.audit_events (project_id, id, account_id, action, subject_id, facts)
      VALUES ($1, $2, $3, $4, $5, $6)`,
    [projectId, randomUUID(), accountId, event.action, event.subjectId, event.facts],
  )
}
