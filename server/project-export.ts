import type { PoolClient } from 'pg'

export async function readProjectExportActivity(client: PoolClient, projectId: string) {
  const { rows: canvases } = await client.query(`
    SELECT canvas.script_version_id AS "versionId", canvas.revision, canvas.viewport,
           COALESCE((
             SELECT jsonb_agg(node.layout || jsonb_strip_nulls(jsonb_build_object(
               'id', node.id, 'shotId', node.shot_id, 'assetId', node.asset_id, 'versionId', node.asset_version_id
             )) ORDER BY node.id)
             FROM manju_domain.canvas_nodes node
             WHERE (node.project_id, node.episode_id, node.canvas_id) = (canvas.project_id, canvas.episode_id, canvas.id)
           ), '[]'::jsonb) AS nodes,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('id', edge.id, 'source', edge.source_node_id, 'target', edge.target_node_id) ORDER BY edge.id)
             FROM manju_domain.canvas_edges edge
             WHERE (edge.project_id, edge.episode_id, edge.canvas_id) = (canvas.project_id, canvas.episode_id, canvas.id)
           ), '[]'::jsonb) AS edges
    FROM manju_domain.canvases canvas WHERE canvas.project_id = $1
    ORDER BY canvas.script_version_id
  `, [projectId])
  const { rows: candidates } = await client.query(`
    SELECT candidate.id, candidate.shot_id AS "shotId", candidate.job_id AS "jobId", candidate.kind,
           job.manifest_id AS "manifestId", edits.source_candidate_id AS "editSourceCandidateId",
           candidate.source_image_id AS "sourceImageId", media.id AS "mediaId", media.filename,
           media.sha256, media.size_bytes::text AS size, media.mime_type AS mime, media.created_at AS "createdAt"
    FROM manju_domain.shot_candidates candidate
    JOIN manju_domain.generation_jobs job
      ON (job.project_id, job.episode_id, job.shot_id, job.id)
       = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
    JOIN manju_domain.media_files media ON (media.project_id, media.id) = (candidate.project_id, candidate.media_id)
    LEFT JOIN manju_domain.generation_image_edits edits
      ON (edits.project_id, edits.job_id) = (job.project_id, job.id)
    WHERE candidate.project_id = $1
    ORDER BY media.ordinal, candidate.id
  `, [projectId])
  const { rows: approvals } = await client.query(`
    SELECT event.id, event.shot_id AS "shotId", event.kind, event.candidate_id AS "candidateId", event.action,
           event.previous_selection_id AS "previousSelectionId", event.selected_at AS "selectedAt",
           COALESCE(selected.selection_id = event.id, false) AS current
    FROM manju_domain.shot_selection_events event
    LEFT JOIN manju_domain.shot_selections selected
      ON (selected.project_id, selected.episode_id, selected.shot_id, selected.kind)
       = (event.project_id, event.episode_id, event.shot_id, event.kind)
    WHERE event.project_id = $1
    ORDER BY event.selected_at, event.id
  `, [projectId])
  const { rows: reviews } = await client.query(`
    SELECT issue.id, issue.shot_id AS "shotId", issue.manifest_id AS "manifestId", issue.candidate_id AS "candidateId",
           issue.category, issue.severity, issue.description, issue.created_at AS "createdAt",
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('revision', state.revision, 'status', state.status, 'changedAt', state.changed_at)
               ORDER BY state.revision)
             FROM manju_domain.shot_review_issue_status state
             WHERE (state.project_id, state.episode_id, state.shot_id, state.issue_id)
                 = (issue.project_id, issue.episode_id, issue.shot_id, issue.id)
           ), '[]'::jsonb) AS changes
    FROM manju_domain.shot_review_issues issue WHERE issue.project_id = $1
    ORDER BY issue.created_at, issue.id
  `, [projectId])
  return { canvases, candidates, approvals, reviews }
}
