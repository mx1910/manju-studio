import { Router } from 'express'
import { z } from 'zod'
import type { ShotImagePlan, ShotManifest, User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { imageModelOptions } from './image-provider.ts'
import { verifyShotManifestHash } from './shot-manifest.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const scope = z.object({ id: uuid, shotId: uuid })
const planQuery = z.strictObject({ manifestId: uuid })
type ManifestRow = { snapshot: ShotManifest; sha256: string; snapshot_version: number; archived: boolean }

export const shotImagePlanRouter = Router({ mergeParams: true })

shotImagePlanRouter.get('/', async (req, res) => {
  const parsed = scope.safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个镜头。')
  const { id: projectId, shotId } = parsed.data
  const { manifestId } = planQuery.parse(req.query)
  const { id: accountId } = res.locals.user as User
  const { rows: [entry] } = await pool.query<ManifestRow>(`
    SELECT manifest.snapshot, manifest.sha256, manifest.snapshot_version,
           shot.archived_at IS NOT NULL AS archived
    FROM manju_domain.generation_manifests manifest
    JOIN public.projects project ON project.id = manifest.project_id AND project.owner_id = $4
    JOIN manju_domain.shots shot
      ON (shot.project_id, shot.episode_id, shot.id) = (manifest.project_id, manifest.episode_id, manifest.shot_id)
    WHERE (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id) = ($1, $1, $2, $3)
  `, [projectId, shotId, manifestId, accountId])
  if (!entry) throw new HttpError(404, '找不到这个镜头的生产清单。')
  if (entry.archived) throw new HttpError(409, '请先恢复此镜头，再检查生成条件。')
  const { snapshot } = entry
  if (entry.snapshot_version !== 1 || snapshot.schemaVersion !== 1 || !snapshot.generation
    || !snapshot.shotRevisionId || !snapshot.stateSnapshot || !Array.isArray(snapshot.referenceMedia)) {
    throw new HttpError(409, '请先创建带有生成参数和参考图记录的图片生产清单。')
  }
  if (snapshot.generation.kind !== 'image') throw new HttpError(422, '请先选择图片类型的生产清单。')
  if (snapshot.id !== manifestId || snapshot.projectId !== projectId || snapshot.episodeId !== projectId
    || snapshot.shot.id !== shotId || snapshot.generation.scope?.mode !== 'full_shot' || snapshot.generation.scope.shotId !== shotId
    || !verifyShotManifestHash(snapshot, entry.sha256)) {
    throw new HttpError(409, '镜头清单校验未通过，请重新创建清单。')
  }

  const { aspect, seed } = snapshot.generation.parameters
  const plan: ShotImagePlan = {
    manifestId, manifestHash: entry.sha256, aspect, seed, referenceCount: snapshot.referenceMedia.length,
    models: imageModelOptions({ aspect, seed, references: snapshot.referenceMedia }),
  }
  res.set('Cache-Control', 'no-store').json(plan)
})
