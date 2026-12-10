import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ShotManifest, ShotVideoSource } from '../shared/domain.ts'
import { agnesHostedImageUrl, hostedKeyframeBaseUrl } from './agnes.ts'
import { HttpError } from './http.ts'

type ImageRow = {
  candidate_id: string; media_id: string; sha256: string; mime_type: ShotVideoSource['mime']; size_bytes: string
}

export async function pinApprovedVideoSource(
  client: PoolClient, projectId: string, shotId: string, shotRevisionId?: string,
): Promise<ShotVideoSource> {
  const { rows: [keyframe] } = await client.query<ImageRow>(`
    SELECT candidate.id AS candidate_id, media.id AS media_id, media.sha256, media.mime_type, media.size_bytes
    FROM manju_domain.shot_selections selected
    JOIN manju_domain.shot_selection_events event
      ON (event.project_id, event.episode_id, event.shot_id, event.kind, event.id)
       = (selected.project_id, selected.episode_id, selected.shot_id, selected.kind, selected.selection_id)
    JOIN manju_domain.shot_candidates candidate
      ON (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.kind, candidate.id)
       = (event.project_id, event.episode_id, event.shot_id, event.kind, event.candidate_id)
    JOIN manju_domain.generation_jobs job
      ON (job.project_id, job.episode_id, job.shot_id, job.id)
       = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
    JOIN manju_domain.generation_manifests manifest
      ON (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id)
       = (job.project_id, job.episode_id, job.shot_id, job.manifest_id)
    JOIN manju_domain.media_files media ON (media.project_id, media.id) = (candidate.project_id, candidate.media_id)
    JOIN public.project_media bytes ON (bytes.project_id, bytes.id) = (media.project_id, media.id)
    WHERE (selected.project_id, selected.episode_id, selected.shot_id, selected.kind) = ($1, $1, $2, 'image')
      AND media.mime_type = bytes.mime AND ($3::uuid IS NULL OR manifest.shot_revision_id = $3)
  `, [projectId, shotId, shotRevisionId ?? null])
  if (!keyframe) throw new HttpError(409, '请先为这个镜头批准一张正式图片。')
  return {
    candidateId: keyframe.candidate_id, mediaId: keyframe.media_id, sha256: keyframe.sha256,
    mime: keyframe.mime_type, size: Number(keyframe.size_bytes),
  }
}

export async function readPinnedVideoSource(
  database: Pick<PoolClient, 'query'>, manifest: ShotManifest, source: ShotVideoSource, includeBytes: boolean,
) {
  const { rows: [keyframe] } = await database.query<ImageRow & { content: Buffer | null; agnes_image_url: string | null; agnes_image_base_url: string | null }>(`
    SELECT candidate.id AS candidate_id, media.id AS media_id, media.sha256, media.mime_type, media.size_bytes,
           CASE WHEN $5::boolean THEN bytes.content END AS content, bytes.agnes_image_url, bytes.agnes_image_base_url
    FROM manju_domain.shot_candidates candidate
    JOIN manju_domain.media_files media ON (media.project_id, media.id) = (candidate.project_id, candidate.media_id)
    JOIN public.project_media bytes ON (bytes.project_id, bytes.id) = (media.project_id, media.id)
    WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.id) = ($1, $1, $2, $3)
      AND candidate.kind = 'image' AND media.id = $4 AND media.mime_type = bytes.mime
  `, [manifest.projectId, manifest.shot.id, source.candidateId, source.mediaId, includeBytes])
  if (!keyframe || keyframe.sha256 !== source.sha256 || keyframe.mime_type !== source.mime || Number(keyframe.size_bytes) !== source.size) {
    throw new HttpError(409, '这份视频清单的首帧资料无法核对。')
  }
  if (includeBytes && (!keyframe.content || keyframe.content.length !== source.size
    || createHash('sha256').update(keyframe.content).digest('hex') !== source.sha256)) {
    throw new HttpError(409, '这份视频清单的首帧文件校验未通过。')
  }
  const hostedUrl = keyframe.agnes_image_url && keyframe.agnes_image_base_url === hostedKeyframeBaseUrl
    ? agnesHostedImageUrl(keyframe.agnes_image_url)?.href : undefined
  return { bytes: keyframe.content, hostedUrl }
}
