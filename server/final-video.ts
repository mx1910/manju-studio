import { createHash } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import type { FinalVideoPlan, User } from '../shared/domain.ts'
import { pool, transaction } from './db.ts'
import {
  encodeFinalVideo, FinalVideoEncodingError, isFinalVideoEncoderAvailable, maxFinalVideoClips, maxFinalVideoSeconds,
} from './final-video-encoder.ts'
import { maxGeneratedVideoBytes } from './generated-video.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'

type SelectedClip = { shot_id: string; selection_id: string; media_id: string; sha256: string; size: number }
const uuid = z.uuid().transform((value) => value.toLowerCase())
const exportInput = z.strictObject({ planHash: z.string().regex(/^[a-f0-9]{64}$/u) })
const activeExports = new Set<string>()
const maxConcurrentExports = 2

function projectIdFrom(params: unknown) {
  const scope = z.object({ id: uuid }).safeParse(params)
  if (!scope.success) throw new HttpError(404, '找不到这个项目。')
  return scope.data.id
}

async function readExportPlan(projectId: string, accountId: string) {
  return transaction(async (client) => {
    const { rows: [project] } = await client.query<{ archived_at: Date | null }>(`
      SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE
    `, [projectId, accountId])
    if (!project) throw new HttpError(404, '找不到这个项目。')
    const state = await readProjectState(client, projectId)
    const shots = state.shots.filter((shot) => !shot.archivedAt && shot.scriptVersionId === state.approvedScriptId)
    const { rows } = await client.query<SelectedClip>(`
      SELECT current.shot_id, current.selection_id, media.id AS media_id, media.sha256,
             media.size_bytes::integer AS size
      FROM manju_domain.shot_selections current
      JOIN manju_domain.shot_selection_events event
        ON (event.project_id, event.episode_id, event.shot_id, event.kind, event.id)
         = (current.project_id, current.episode_id, current.shot_id, current.kind, current.selection_id)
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
      JOIN public.generated_video_files file ON (file.project_id, file.id) = (media.project_id, media.id)
      WHERE (current.project_id, current.episode_id, current.kind) = ($1, $1, 'video')
        AND current.shot_id = ANY($2::uuid[]) AND manifest.script_version_id = $3
        AND media.mime_type = 'video/mp4' AND media.size_bytes BETWEEN 16 AND $4
        AND ($5::uuid[] IS NULL OR manifest.shot_revision_id = ANY($5))
    `, [projectId, shots.map(({ id }) => id), state.approvedScriptId, maxGeneratedVideoBytes,
      state.shotRevisionIds ? Object.values(state.shotRevisionIds) : null])
    const selected = new Map(rows.map((row) => [row.shot_id, row]))
    const durationSeconds = shots.reduce((total, shot) => total + shot.seconds, 0)
    const aspect = shots[0]?.aspect ?? null
    const hash = createHash('sha256').update(JSON.stringify([
      projectId, state.approvedScriptId, aspect, shots.map(({ id, seconds }) => [id, seconds, selected.get(id) ?? null]),
    ])).digest('hex')
    const checklist = shots.map(({ id, title, seconds }) => ({ shotId: id, title, seconds, approved: selected.has(id) }))
    const limitsExceeded = shots.length > maxFinalVideoClips || durationSeconds > maxFinalVideoSeconds
    let blockingMessage: string | undefined
    if (project.archived_at) blockingMessage = '恢复项目后即可导出成片。'
    else if (!state.approvedScriptId) blockingMessage = '请先批准剧本。'
    else if (!shots.length) blockingMessage = '请先为当前剧本创建镜头。'
    else if (limitsExceeded) blockingMessage = `当前一次可导出 ${maxFinalVideoClips} 个镜头，合计最多 ${maxFinalVideoSeconds} 秒。`
    else if (shots.length !== selected.size) blockingMessage = '请在导演台为当前剧本的每个镜头批准正式视频。'
    else if (!isFinalVideoEncoderAvailable()) blockingMessage = '成片编码暂不可用，请检查 FFmpeg 配置。'

    const exportedAt = state.shortFilm
      ? (await client.query<{ last_exported_at: Date }>(`
          SELECT last_exported_at FROM manju_domain.short_film_briefs
          WHERE project_id = $1 AND last_export_plan_hash = $2
        `, [projectId, hash])).rows[0]?.last_exported_at.toISOString()
      : undefined
    const plan: FinalVideoPlan = {
      hash, aspect, durationSeconds, shots: checklist,
      ...(blockingMessage ? { blockingMessage } : {}), ...(exportedAt ? { exportedAt } : {}),
    }
    return { plan, shortFilm: Boolean(state.shortFilm), clips: shots.flatMap(({ id }) => {
      const clip = selected.get(id)
      return clip ? [clip] : []
    }) }
  })
}

async function readClip(projectId: string, clip: SelectedClip): Promise<Buffer> {
  const { rows: [video] } = await pool.query<{ content: Buffer }>(`
    SELECT content FROM public.generated_video_files
    WHERE project_id = $1 AND id = $2 AND octet_length(content) = $3
  `, [projectId, clip.media_id, clip.size])
  if (!video || createHash('sha256').update(video.content).digest('hex') !== clip.sha256) {
    throw new HttpError(409, '正式视频文件无法校验，请检查候选片段后再导出。')
  }
  return video.content
}

export const finalVideoRouter = Router({ mergeParams: true })

finalVideoRouter.get('/', async (req, res) => {
  const projectId = projectIdFrom(req.params)
  const { id: accountId } = res.locals.user as User
  const { plan } = await readExportPlan(projectId, accountId)
  res.json(plan)
})

finalVideoRouter.post('/', async (req, res) => {
  const projectId = projectIdFrom(req.params)
  const { id: accountId } = res.locals.user as User
  const { planHash } = exportInput.parse(req.body)
  const { plan, clips, shortFilm } = await readExportPlan(projectId, accountId)
  if (plan.hash !== planHash) throw new HttpError(409, '正式镜头或排序已变化，请刷新导出清单。')
  if (plan.blockingMessage || !plan.aspect) throw new HttpError(409, plan.blockingMessage ?? '成片暂不可导出。')
  if (activeExports.has(accountId)) throw new HttpError(409, '此账户已有正在导出的成片。')
  if (activeExports.size >= maxConcurrentExports) throw new HttpError(503, '成片服务正在导出其他影片，请稍后重试。')
  if (res.destroyed) return

  activeExports.add(accountId)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  let result: Awaited<ReturnType<typeof encodeFinalVideo>> | undefined
  try {
    result = await encodeFinalVideo({ aspect: plan.aspect, clips: clips.map((clip) => () => readClip(projectId, clip)), signal: controller.signal })
    controller.signal.throwIfAborted()
    const path = result.path
    await new Promise<void>((resolve, reject) => {
      res.download(path, `manju-final-${projectId.slice(0, 8)}.mp4`, {
        acceptRanges: false, cacheControl: false, lastModified: false, headers: { 'Content-Type': 'video/mp4' },
      }, (error) => error ? reject(error) : resolve())
    })
    if (shortFilm) {
      await pool.query(`
        UPDATE manju_domain.short_film_briefs SET last_export_plan_hash = $2, last_exported_at = clock_timestamp()
        WHERE project_id = $1
      `, [projectId, planHash]).catch(() => console.warn('短片已下载，导出记录暂未保存。'))
    }
  } catch (error) {
    if (controller.signal.aborted) return
    if (error instanceof FinalVideoEncodingError) {
      const status = error.code === 'unavailable' ? 503 : error.code === 'timeout' ? 504 : 422
      throw new HttpError(status, error.message)
    }
    throw error
  } finally {
    res.off('close', cancel)
    activeExports.delete(accountId)
    await result?.dispose().catch(() => console.warn('成片临时文件暂未清理。'))
  }
})
