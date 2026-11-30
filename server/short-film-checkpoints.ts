import type { PoolClient } from 'pg'
import { shortFilmCheckpointStages, type ShortFilmCheckpointStage } from '../shared/domain.ts'
import { maxGeneratedVideoBytes } from './generated-video.ts'
import { HttpError } from './http.ts'
import type { ProjectState } from './model/read-project.ts'

export async function ensureShortFilmCheckpointReady(
  client: PoolClient,
  projectId: string,
  state: ProjectState,
  stage: ShortFilmCheckpointStage,
  confirmed: readonly ShortFilmCheckpointStage[],
): Promise<void> {
  if (!state.shortFilm?.confirmedAt) throw new HttpError(409, '请先确认短片需求。')
  const { approvedScriptId, assetRequirements } = state
  if (!approvedScriptId || state.versions.at(-1)?.id !== approvedScriptId) {
    throw new HttpError(409, '请先确认最新剧本版本。')
  }

  const prerequisites = shortFilmCheckpointStages.slice(0, shortFilmCheckpointStages.indexOf(stage))
  // Approved videos may make the keyframe stage optional.
  if (prerequisites.some(previous => !confirmed.includes(previous) && !(stage === 'videos' && previous === 'keyframes'))) {
    throw new HttpError(409, '请先确认前面的制作步骤。')
  }

  if (stage === 'asset-design' || stage === 'asset-images') {
    const activeAssets = new Map(state.assets.filter(asset => !asset.archivedAt).map(asset => [asset.id, asset]))
    const requiredAssets = assetRequirements?.scriptVersionId === approvedScriptId
      ? assetRequirements.items.map(requirement => activeAssets.get(requirement.existingAssetId ?? ''))
      : undefined
    if (!requiredAssets || requiredAssets.some(asset => !asset?.versions.length)) {
      throw new HttpError(409, '请先为正式剧本的每项所需资产准备设计稿。')
    }
    if (stage === 'asset-images') {
      const imageIds = new Set(state.media.map(media => media.id))
      const missingImage = requiredAssets.some(asset => {
        const approved = asset?.versions.find(version => version.id === asset.approvedVersionId)
        return !approved?.mediaIds?.some(id => imageIds.has(id))
      })
      if (missingImage) throw new HttpError(409, '请先为每项所需资产批准带参考图的版本。')
    }
    return
  }

  const shotIds = state.shots
    .filter(shot => !shot.archivedAt && shot.scriptVersionId === approvedScriptId)
    .map(shot => shot.id)
  if (!shotIds.length) throw new HttpError(409, '请先为正式剧本创建分镜。')
  if (stage === 'storyboard') return

  const kind = stage === 'keyframes' ? 'image' : 'video'
  const { rows } = await client.query<{ shot_id: string }>(`
    SELECT selected.shot_id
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
    WHERE (selected.project_id, selected.episode_id, selected.kind) = ($1, $1, $4)
      AND selected.shot_id = ANY($2::uuid[]) AND manifest.script_version_id = $3
      AND manifest.shot_revision_id = ANY($6::uuid[])
      AND (
        (selected.kind = 'image' AND EXISTS (
          SELECT 1 FROM public.project_media image
          WHERE (image.project_id, image.id, image.mime) = (media.project_id, media.id, media.mime_type)
        ))
        OR (selected.kind = 'video' AND media.mime_type = 'video/mp4' AND media.size_bytes BETWEEN 16 AND $5
          AND EXISTS (
            SELECT 1 FROM public.generated_video_files video
            WHERE (video.project_id, video.id) = (media.project_id, media.id)
          ))
      )
  `, [projectId, shotIds, approvedScriptId, kind, maxGeneratedVideoBytes, Object.values(state.shotRevisionIds ?? {})])
  if (rows.length !== shotIds.length) {
    throw new HttpError(409, stage === 'keyframes' ? '请先为每个分镜批准关键帧。' : '请先为每个分镜批准可导出的正式视频。')
  }
}
