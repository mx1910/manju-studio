import { randomUUID } from 'node:crypto'
import { raw, Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type {
  Asset, AssetProfile, AssetType, AssetVersion, Project, ScriptMode, ScriptVersion,
  Shot, ShotAssetBinding, ShotManifest, SourceScript, User,
} from '../shared/domain.ts'
import { assetReferenceViewKinds, mediaStarterPromptLimit, outlineDuration, scriptDraftInputLimit, shortFilmCheckpointStages } from '../shared/domain.ts'
import { assetImageJobsRouter } from './asset-image-jobs.ts'
import { assetImageBatchRouter } from './asset-image-batch.ts'
import { generateAssetRequirements } from './asset-requirements.ts'
import { assetRevisionSuggestionRouter } from './asset-revision-suggestion.ts'
import { recordProjectEvent, recordSecurityEvent } from './audit.ts'
import { pool, transaction } from './db.ts'
import { directorCanvasRouter } from './director-canvas.ts'
import { finalVideoRouter } from './final-video.ts'
import { generationJobsRouter } from './generation-jobs.ts'
import { readGenerationUsage } from './generation-usage.ts'
import { generatedVideoRouter } from './generated-video.ts'
import { HttpError } from './http.ts'
import { findImage, MAX_ASSET_REFERENCES, MAX_MEDIA_SIZE, prepareImage, referenceImages, saveImage } from './media.ts'
import { projectSummary, provisionProject } from './model/project-store.ts'
import { readProjectExportActivity } from './project-export.ts'
import { readProjectStarter, reserveProjectStarter, seedProjectStarter } from './project-starters.ts'
import type { ProjectStarter } from './project-starters.ts'
import type { ProjectRow } from './model/project-store.ts'
import { readProjectState } from './model/read-project.ts'
import type { ProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'
import { buildScriptVersion, MAX_SCRIPT_LENGTH, readScriptFile } from './script.ts'
import { analyzeScriptVersion } from './script-analysis.ts'
import { generateScriptDraft, rewriteScriptWithModel } from './script-drafts.ts'
import { findScriptOriginal, MAX_SCRIPT_FILE_BYTES, saveScriptOriginal } from './script-original.ts'
import { planScriptShots } from './script-shot-planning.ts'
import { prepareShotDirection, shotDirectionInput } from './shot-direction.ts'
import { ensureShortFilmAssetIntent } from './short-film-asset-intent.ts'
import { textModelActive } from './text-model.ts'
import { decideScriptSuggestion, generateScriptSuggestions } from './script-suggestions.ts'
import { findShotPreview, saveShotPreview } from './shot-preview.ts'
import { proposeShotRevision } from './shot-revision-suggestion.ts'
import { shotCandidatesRouter } from './shot-candidates.ts'
import { shotContinuityRouter } from './shot-continuity.ts'
import { shotImagePlanRouter, shotVideoPlanRouter } from './shot-generation-plan.ts'
import { compileShotManifest, manifestCompileInput } from './shot-manifest.ts'
import {
  ensureShortFilmBriefConfirmed, readShortFilmBrief, saveShortFilmSeed, shortFilmAssetDescription, shortFilmBriefInput, shortFilmSceneBindings, shortFilmSeed,
} from './short-film.ts'
import { ensureShortFilmCheckpointReady } from './short-film-checkpoints.ts'
import { proposeShortFilm, readShortFilmProposal } from './short-film-proposal.ts'
import { shortFilmScriptRevisionRouter } from './short-film-script-revision.ts'
import { confirmStoryEvent, snapshotStoryScene, storyEventInput, storySnapshotInput } from './story-world.ts'

const columns = 'id, title, revision, created_at, updated_at, archived_at'
const uuid = z.string().uuid().transform((value) => value.toLowerCase())
const text = (max: number) => z.string().max(max).refine((value) => !/[\0\uD800-\uDFFF]/u.test(value))
const requiredText = (max: number) => text(max).refine((value) => Boolean(value.trim()))
const scriptText = requiredText(MAX_SCRIPT_LENGTH)
const versionAction = z.object({ versionId: uuid })
const referenceViews = z.array(z.strictObject({ mediaId: uuid, view: z.enum(assetReferenceViewKinds) })).max(MAX_ASSET_REFERENCES)
const assetProfile = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('character'), appearance: text(1000), physique: text(1000), identifyingFeatures: text(1000), referenceViews }),
  z.strictObject({ type: z.literal('location'), layout: text(1000), fixedObjects: text(1000), lighting: text(1000), referenceViews }),
  z.strictObject({ type: z.literal('look'), clothing: text(1000), makeup: text(1000), hair: text(1000), accessories: text(1000), equipment: text(1000), referenceViews }),
  z.strictObject({ type: z.literal('prop'), shape: text(1000), scale: text(1000), state: text(1000), holderCharacterId: uuid.optional(), referenceViews }),
  z.strictObject({ type: z.literal('style'), palette: text(1000), linework: text(1000), lighting: text(1000), realism: text(1000), conventions: text(1000), referenceViews }),
])
const assetVersionInput = z.object({
  description: requiredText(4000), mediaIds: z.array(uuid).max(MAX_ASSET_REFERENCES).optional(), profile: assetProfile.optional(),
})
const bindingReference = z.strictObject({ assetId: uuid, versionId: uuid })
const position = z.enum(['left', 'center', 'right']).optional()
const spatialConstraints = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('character'), position, depth: z.enum(['foreground', 'midground', 'background']).optional(),
    facing: z.enum(['camera', 'left', 'right', 'away']).optional(), size: z.enum(['small', 'medium', 'large']).optional(),
    action: text(500).optional(),
  }),
  z.strictObject({ kind: z.literal('prop'), position, holderCharacterId: uuid.optional(), state: text(500).optional() }),
])
const bindingInput = z.object({
  ...bindingReference.shape, direction: text(1000), localChange: z.enum(['locked', 'allowed']).optional(),
  constraints: spatialConstraints.optional(),
})
const upgradeReferencesInput = z.strictObject({
  targetVersionId: uuid,
  items: z.array(z.strictObject({ shotId: uuid, fromVersionId: uuid })).min(1).max(100)
    .refine((items) => new Set(items.map(({ shotId }) => shotId)).size === items.length),
})
const shotTitle = requiredText(120).transform((value) => value.trim())
const projectCreateInput = z.object({
  title: shotTitle,
  shortFilm: shortFilmSeed.optional(),
  agentStarter: z.strictObject({ prompt: requiredText(scriptDraftInputLimit), requestId: uuid }).optional(),
  mediaStarter: z.strictObject({ kind: z.enum(['image', 'video']), prompt: requiredText(mediaStarterPromptLimit), requestId: uuid }).optional(),
}).refine(({ shortFilm, agentStarter, mediaStarter }) => [shortFilm, agentStarter, mediaStarter].filter(Boolean).length <= 1)
const maxShotBindings = 30
const shotIds = z.array(uuid).min(1).max(4000).refine((ids) => new Set(ids).size === ids.length)
const shotInput = z.object({
  title: shotTitle,
  description: requiredText(4000),
  composition: text(4000),
  seconds: z.number().int().min(1).max(120),
  aspect: z.enum(['9:16', '16:9', '1:1']),
  bindings: z.array(bindingInput).max(maxShotBindings),
})
const assetName = requiredText(120).transform((value) => value.trim())
const assetInput = assetVersionInput.extend({
  type: z.enum(['character', 'look', 'location', 'prop', 'style']),
  name: assetName,
  characterId: uuid.optional(),
  shortFilmVersionId: uuid.optional(),
})

async function project(client: PoolClient, row: ProjectRow, state?: ProjectState): Promise<Project> {
  const record = state ?? await readProjectState(client, row.id)
  const proposal = record.shortFilm ? await readShortFilmProposal(client, row.id) : undefined
  const starter = await readProjectStarter(client, row.id)
  const { rows: [series] } = await client.query<{ is_series: boolean; series_id: string | null; ordinal: number | null }>(`
    SELECT EXISTS(SELECT 1 FROM manju_domain.drama_series WHERE series_id = $1) AS is_series, episode.series_id, episode.ordinal
    FROM (SELECT $1::uuid AS id) p LEFT JOIN manju_domain.drama_series_episodes episode ON episode.project_id = p.id
  `, [row.id])
  return {
    ...projectSummary({ ...row, is_short_film: Boolean(record.shortFilm), is_series: series.is_series, starter_mode: starter?.mode }),
    ...record,
    ...(record.shortFilm && proposal ? { shortFilm: { ...record.shortFilm, proposal } } : {}),
    ...(starter?.shot_id ? { starterShotId: starter.shot_id } : {}),
    ...(series.series_id && series.ordinal ? { seriesEpisode: { seriesId: series.series_id, ordinal: series.ordinal } } : {}),
  }
}

function ownedRow(row: ProjectRow | undefined): ProjectRow {
  if (!row) throw new HttpError(404, '找不到这个项目。')
  return row
}

async function readOwnedProject(id: string, userId: string) {
  return transaction(async (client) => {
    const { rows: [row] } = await client.query<ProjectRow>(
      `SELECT ${columns} FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE`, [id, userId],
    )
    return project(client, ownedRow(row))
  })
}

async function changeProject(
  id: string,
  userId: string,
  change: (record: ProjectState, client: PoolClient) => boolean | Promise<boolean>,
  expectedRevision?: number,
): Promise<Project> {
  if (!uuid.safeParse(id).success) throw new HttpError(404, '找不到这个项目。')
  const changed = await transaction(async (client) => {
    const { rows: [existing] } = await client.query<ProjectRow>(
      `SELECT ${columns} FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
      [id, userId],
    )
    if (!existing) {
      await recordSecurityEvent(client, { action: 'project.access_denied', accountId: userId, projectId: id })
      return null
    }
    if (existing.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
    if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
      throw new HttpError(409, '作品已有修改，请刷新后再操作。')
    }
    const pendingSeries = await client.query(`
      SELECT 1 FROM manju_domain.drama_series WHERE series_id = $1 AND confirmed_at IS NULL
    `, [existing.id])
    if (pendingSeries.rowCount) throw new HttpError(409, '请先确认短剧总纲，再管理制作资产。')
    const previous = await readProjectState(client, existing.id)
    const record = structuredClone(previous)
    if (!(await change(record, client))) return project(client, existing, previous)
    await writeProjectState(client, existing.id, userId, previous, record, false)
    const updated = await client.query<ProjectRow>(
      `UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp()
       WHERE id = $1 AND owner_id = $2 RETURNING ${columns}`,
      [existing.id, userId],
    )
    return project(client, ownedRow(updated.rows[0]))
  })
  if (!changed) throw new HttpError(404, '找不到这个项目。')
  return changed
}

function addScript(
  record: ProjectState,
  mode: ScriptMode,
  text: string,
  filename?: string,
) {
  if (record.source) throw new HttpError(409, '此项目已有原稿。请从现有剧本创建新版本。')
  ensureShortFilmBriefConfirmed(record.shortFilm)
  const source: SourceScript = { id: randomUUID(), mode, text, filename, createdAt: new Date().toISOString() }
  record.versions.push(buildScriptVersion(source, mode === 'import' ? 'parsed' : 'template'))
  record.source = source
  return source
}

function findVersion(record: ProjectState, versionId: string): ScriptVersion {
  const version = record.versions.find((item) => item.id === versionId)
  if (!version) throw new HttpError(404, '找不到这个剧本版本。')
  return version
}

function shortFilmAssetContext(record: ProjectState, versionId: string) {
  const brief = record.shortFilm
  if (!brief) throw new HttpError(404, '这个项目没有短片需求。')
  if (!brief.confirmedAt) throw new HttpError(409, '请先确认短片需求，再创建设计稿。')
  if (record.approvedScriptId !== versionId) throw new HttpError(409, '请从当前正式剧本创建设计稿。')
  return { brief, version: findVersion(record, versionId) }
}

function findAsset(record: ProjectState, assetId: string): Asset {
  const asset = record.assets.find((item) => item.id === assetId.toLowerCase())
  if (!asset) throw new HttpError(404, '找不到这个资产。')
  return asset
}

function requireActiveAsset(asset: Asset) {
  if (asset.archivedAt) throw new HttpError(409, '请先恢复此资产，再更改它的版本或引用。')
}

function findShot(record: ProjectState, shotId: string): Shot {
  const shot = record.shots.find((item) => item.id === shotId.toLowerCase())
  if (!shot) throw new HttpError(404, '找不到这个镜头。')
  return shot
}

function requireActiveShot(shot: Shot) {
  if (shot.archivedAt) throw new HttpError(409, '请先恢复此镜头，再编辑或生成。')
}

function sameShotOrder(left: string[], right: string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function newAssetVersion(record: ProjectState, type: AssetType, input: {
  description: string; mediaIds?: string[]; profile?: AssetProfile
}): AssetVersion {
  const media = referenceImages(record.media, input.mediaIds)
  const mediaIds = media?.map((image) => image.id)
  if (input.profile) {
    if (input.profile.type !== type) throw new HttpError(422, '资料类型必须与该资产一致。')
    if (input.profile.type === 'prop' && input.profile.holderCharacterId) {
      const holderId = input.profile.holderCharacterId
      if (!record.assets.some((asset) => asset.id === holderId && asset.type === 'character')) {
        throw new HttpError(422, '道具持有人必须是本项目的角色。')
      }
    }
    const referenced = new Set(input.profile.referenceViews.map(({ mediaId }) => mediaId))
    if (referenced.size !== input.profile.referenceViews.length || [...referenced].some((id) => !mediaIds?.includes(id))) {
      throw new HttpError(422, '每张参考图只能设置一个视角，且必须属于本版本的参考图。')
    }
  }
  return {
    id: randomUUID(), description: input.description, createdAt: new Date().toISOString(), mediaIds,
    ...(input.profile ? { profile: input.profile } : {}),
  }
}

function bindingDetails(record: ProjectState, bindings: ShotAssetBinding[]): ShotManifest['assets'] {
  const assetIds = new Set<string>()
  const characterIds = new Set<string>()
  const charactersWithLooks = new Set<string>()
  const requiredHolders = new Set<string>()
  let hasLocation = false
  const details: ShotManifest['assets'] = []

  for (const binding of bindings) {
    const asset = findAsset(record, binding.assetId)
    if (assetIds.has(asset.id)) throw new HttpError(422, '同一镜头只能绑定同一资产的一种版本。')
    assetIds.add(asset.id)

    const version = asset.versions.find((item) => item.id === binding.versionId)
    if (!version || (!version.approvedAt && !version.approved && version.id !== asset.approvedVersionId)) {
      throw new HttpError(422, '镜头只能绑定已批准的资产版本。')
    }
    if (asset.type === 'location') {
      if (hasLocation) throw new HttpError(422, '同一镜头只能绑定一个主场景。')
      hasLocation = true
    }
    if (asset.type === 'character') characterIds.add(asset.id)
    if (binding.constraints) {
      if (binding.constraints.kind !== asset.type) throw new HttpError(422, '站位或持有关系必须与绑定的资产类型一致。')
      if (binding.constraints.kind === 'prop' && binding.constraints.holderCharacterId) {
        requiredHolders.add(binding.constraints.holderCharacterId)
      }
    }
    if (asset.type === 'look') {
      if (!asset.characterId || charactersWithLooks.has(asset.characterId)) {
        throw new HttpError(422, '同一镜头中，每个角色只可使用一种外观。')
      }
      charactersWithLooks.add(asset.characterId)
    }

    const { approved: _legacyApproval, ...versionSnapshot } = version
    const snapshot = {
      id: asset.id, type: asset.type, name: asset.name, characterId: asset.characterId,
      version: versionSnapshot, direction: binding.direction, media: referenceImages(record.media, version.mediaIds),
      ...(binding.localChange ? { localChange: binding.localChange } : {}),
      ...(binding.constraints ? { constraints: binding.constraints } : {}),
    }
    details.push(snapshot)
  }

  for (const characterId of charactersWithLooks) {
    if (!characterIds.has(characterId)) throw new HttpError(422, '绑定外观时，请同时绑定所属角色的已批准版本。')
  }
  for (const holderId of requiredHolders) {
    if (!characterIds.has(holderId)) throw new HttpError(422, '道具持有人必须是此镜头内已绑定的角色。')
  }
  return details
}

export const projectRouter = Router()
projectRouter.use('/:id', async (req, res, next) => {
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)
    || (req.method === 'POST' && /^\/archive\/?$/iu.test(req.path))) return next()
  const id = uuid.safeParse(req.params.id)
  if (!id.success) return next()
  const { id: accountId } = res.locals.user as User
  const archived = await pool.query(
    'SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 AND archived_at IS NOT NULL',
    [id.data, accountId],
  )
  if (archived.rowCount) throw new HttpError(409, '请先恢复已归档的项目。')
  next()
})
projectRouter.use('/:id/canvas', directorCanvasRouter)
projectRouter.use('/:id/short-film/script-suggestion', shortFilmScriptRevisionRouter)
projectRouter.use('/:id/shots/:shotId/review', shotContinuityRouter)
projectRouter.use('/:id/shots/:shotId/candidates', shotCandidatesRouter)
projectRouter.use('/:id/shots/:shotId/image-plan', shotImagePlanRouter)
projectRouter.use('/:id/shots/:shotId/video-plan', shotVideoPlanRouter)
projectRouter.use('/:id/assets/:assetId/reference-images', assetImageJobsRouter)
projectRouter.use('/:id/short-film/reference-images', assetImageBatchRouter)
projectRouter.use('/:id/assets/:assetId/revision-suggestion', assetRevisionSuggestionRouter)
projectRouter.use('/:id/videos', generatedVideoRouter)
projectRouter.use('/:id/final-video', finalVideoRouter)
projectRouter.use('/:id/generation/jobs', generationJobsRouter)
projectRouter.get('/:id/generation/usage', readGenerationUsage)

projectRouter.get('/', async (req, res) => {
  const user = res.locals.user as User
  const { archived } = z.object({ archived: z.enum(['true', 'false']).optional() }).parse(req.query)
  const { rows } = await pool.query<ProjectRow>(
    `SELECT ${columns}, EXISTS (
      SELECT 1 FROM manju_domain.short_film_briefs WHERE project_id = public.projects.id
    ) AS is_short_film, (
      SELECT mode FROM manju_domain.project_starters WHERE project_id = public.projects.id
    ) AS starter_mode, EXISTS (
      SELECT 1 FROM manju_domain.drama_series WHERE series_id = public.projects.id
    ) AS is_series
    FROM public.projects WHERE owner_id = $1 AND (archived_at IS NOT NULL) = $2
      AND NOT EXISTS (SELECT 1 FROM manju_domain.drama_series_episodes WHERE project_id = public.projects.id)
    ORDER BY updated_at DESC, id DESC`,
    [user.id, archived === 'true'],
  )
  res.json(rows.map(projectSummary))
})

projectRouter.post('/', async (req, res) => {
  const user = res.locals.user as User
  const { title, shortFilm, agentStarter, mediaStarter } = projectCreateInput.parse(req.body)
  const starter: ProjectStarter | undefined = agentStarter ? { ...agentStarter, mode: 'agent' }
    : mediaStarter ? { prompt: mediaStarter.prompt, requestId: mediaStarter.requestId, mode: mediaStarter.kind } : undefined
  const { status, record } = await transaction(async (client) => {
    const reservation = starter ? await reserveProjectStarter(client, user.id, starter) : undefined
    if (reservation?.reused) {
      const { rows: [row] } = await client.query<ProjectRow>(
        `SELECT ${columns} FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE`, [reservation.projectId, user.id],
      )
      return { status: 200, record: await project(client, ownedRow(row)) }
    }
    const { rows: [row] } = await client.query<ProjectRow>(
      `INSERT INTO public.projects (id, owner_id, title) VALUES ($1, $2, $3) RETURNING ${columns}`,
      [reservation?.projectId ?? randomUUID(), user.id, title],
    )
    await provisionProject(client, row.id, user.id, row.title, row.created_at)
    if (shortFilm) await saveShortFilmSeed(client, row.id, shortFilm)
    await recordProjectEvent(client, row.id, user.id, { action: 'project.created', subjectId: row.id, facts: {} })
    if (starter && reservation) {
      await seedProjectStarter(client, row.id, user.id, starter, reservation.shotId)
      const { rows: [updated] } = await client.query<ProjectRow>(`SELECT ${columns} FROM public.projects WHERE id = $1`, [row.id])
      return { status: 201, record: await project(client, ownedRow(updated)) }
    }
    return { status: 201, record: await project(client, row) }
  })
  res.status(status).json(record)
})

projectRouter.get('/:id', async (req, res) => {
  const user = res.locals.user as User
  if (!uuid.safeParse(req.params.id).success) throw new HttpError(404, '找不到这个项目。')
  res.json(await readOwnedProject(req.params.id, user.id))
})

projectRouter.patch('/:id/short-film', async (req, res) => {
  const id = uuid.safeParse(req.params.id)
  if (!id.success) throw new HttpError(404, '找不到这个项目。')
  const { revision, title, synopsis, durationSeconds, aspect, visualStyle, shotMode, confirm } = shortFilmBriefInput.parse(req.body)
  const { id: accountId } = res.locals.user as User
  const result = await transaction(async (client) => {
    const { rows: [row] } = await client.query<ProjectRow>(
      `SELECT ${columns} FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE`, [id.data, accountId],
    )
    if (!row) {
      await recordSecurityEvent(client, { action: 'project.access_denied', accountId, projectId: id.data })
      return null
    }
    if (row.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
    const brief = await readShortFilmBrief(client, id.data)
    if (!brief) throw new HttpError(404, '这个项目没有短片需求。')
    const selectedMode = shotMode ?? brief.shotMode ?? 'auto'
    const changedMode = selectedMode !== (brief.shotMode ?? 'auto')
    const changed = synopsis !== brief.synopsis || durationSeconds !== brief.durationSeconds
      || aspect !== brief.aspect || visualStyle !== brief.visualStyle || changedMode
    const confirmed = Boolean(confirm || (brief.confirmedAt && !changed))
    if (!changed && title === row.title && confirmed === Boolean(brief.confirmedAt)) return project(client, row)
    if (row.revision !== revision) throw new HttpError(409, '需求已在别处更新，请刷新项目再重试。')
    if (changedMode || (selectedMode === 'scene' && durationSeconds !== brief.durationSeconds)) {
      const state = await readProjectState(client, id.data)
      if (state.shots.some(shot => shot.origin !== 'manual' && shot.scriptVersionId === state.approvedScriptId)) {
        throw new HttpError(409, '正式剧本已生成分镜。请先批准新的剧本版本，再调整拆分方式或每场一镜的时长。')
      }
    }

    await client.query(`
      UPDATE manju_domain.short_film_briefs
      SET creative_intent = CASE WHEN synopsis <> $2 OR $9 THEN NULL ELSE creative_intent END,
          synopsis = $2, duration_seconds = $3, aspect = $4, visual_style = $5, shot_mode = $8,
          confirmed_at = CASE WHEN NOT $6 THEN NULL WHEN $7 THEN clock_timestamp()
                         ELSE COALESCE(confirmed_at, clock_timestamp()) END
      WHERE project_id = $1
    `, [id.data, synopsis, durationSeconds, aspect, visualStyle, confirmed, changed, selectedMode, title !== row.title])
    const { rows: [updated] } = await client.query<ProjectRow>(`
      UPDATE public.projects SET title = $2, revision = revision + 1, updated_at = clock_timestamp()
      WHERE id = $1 RETURNING ${columns}
    `, [id.data, title])
    if (title !== row.title) await client.query('UPDATE manju_domain.projects SET title = $2 WHERE id = $1', [id.data, title])
    await recordProjectEvent(client, id.data, accountId, {
      action: 'project.short_film_brief_saved', subjectId: id.data, facts: { confirmed },
    })
    return project(client, updated)
  })
  if (!result) throw new HttpError(404, '找不到这个项目。')
  res.json(result)
})

projectRouter.post('/:id/short-film/proposal', async (req, res) => {
  const id = uuid.safeParse(req.params.id)
  if (!id.success) throw new HttpError(404, '找不到这个项目。')
  const { revision, requestId, instruction } = z.strictObject({
    revision: z.number().int().min(0).max(2147483647),
    requestId: uuid,
    instruction: requiredText(600).transform(value => value.trim()).optional(),
  }).parse(req.body)
  const { id: accountId } = res.locals.user as User
  await proposeShortFilm(id.data, accountId, revision, requestId, instruction)
  res.json(await readOwnedProject(id.data, accountId))
})

projectRouter.post('/:id/short-film/checkpoints', async (req, res) => {
  const { stage, revision } = z.strictObject({
    stage: z.enum(shortFilmCheckpointStages),
    revision: z.number().int().min(0).max(2147483647),
  }).parse(req.body)
  const { id: accountId } = res.locals.user as User
  const id = req.params.id
  res.json(await changeProject(id, accountId, async (record, client) => {
    if (!record.shortFilm) throw new HttpError(404, '这个项目没有短片需求。')
    const confirmed = record.shortFilm.confirmedStages ?? []
    if (confirmed.includes(stage)) return false
    await ensureShortFilmCheckpointReady(client, id, record, stage, confirmed)
    await client.query(`
      INSERT INTO manju_domain.short_film_checkpoints (project_id, episode_id, script_version_id, stage)
      VALUES ($1, $1, $2, $3)
      ON CONFLICT (project_id, episode_id, script_version_id, stage) DO UPDATE
      SET confirmed_at = EXCLUDED.confirmed_at
    `, [id, record.approvedScriptId, stage])
    return true
  }, revision))
})

projectRouter.post('/:id/short-film/from-agent', async (req, res) => {
  const { id: accountId } = res.locals.user as User
  const id = req.params.id
  res.json(await changeProject(id, accountId, async (record, client) => {
    const starter = await readProjectStarter(client, id)
    if (starter?.mode !== 'agent' || record.source?.mode !== 'idea') {
      throw new HttpError(404, '这个作品没有可继续制作的 Agent 剧本。')
    }
    if (record.shortFilm) return false
    if (!record.approvedScriptId) throw new HttpError(409, '请先确认正式剧本。')
    if (record.shots.length) throw new HttpError(409, '这个作品已有分镜，可在分镜工作区继续制作。')
    await saveShortFilmSeed(client, id, { sourceMode: 'idea', sourceText: record.source.text })
    return true
  }))
})

projectRouter.post('/:id/short-film/assets', async (req, res) => {
  const id = uuid.safeParse(req.params.id)
  if (!id.success) throw new HttpError(404, '找不到这个项目。')
  const { versionId } = versionAction.parse(req.body)
  const { id: accountId } = res.locals.user as User
  const current = await readOwnedProject(id.data, accountId)
  if (current.archivedAt) throw new HttpError(409, '请先恢复已归档的项目。')
  const { brief: currentBrief, version: approved } = shortFilmAssetContext(current, versionId)
  if (textModelActive) await ensureShortFilmAssetIntent(id.data, accountId, currentBrief, approved)
  await generateAssetRequirements(id.data, versionId, accountId)

  res.json(await changeProject(id.data, accountId, async (record, client) => {
    const { brief, version } = shortFilmAssetContext(record, versionId)
    const requirements = record.assetRequirements
    if (requirements?.scriptVersionId !== versionId) throw new HttpError(409, '资产需求已变化，请刷新后重试。')
    let assetCount = 0
    const referenceId = brief.referenceMediaId
    if (referenceId && !record.assets.some(asset => !asset.archivedAt && asset.type === 'style'
      && asset.versions.some(version => version.mediaIds?.includes(referenceId)))) {
      const reference = newAssetVersion(record, 'style', {
        description: `使用这张图片参考色彩、光线和视觉氛围。画风：${brief.visualStyle}`,
        mediaIds: [referenceId],
      })
      record.assets.push({ id: randomUUID(), type: 'style', name: '创作参考图', versions: [reference], approvedVersionId: null })
      assetCount++
    }
    for (const requirement of requirements.items) {
      const { type, name, existingAssetId } = requirement
      if (existingAssetId) continue
      if (!assetName.safeParse(name).success) throw new HttpError(422, '请将剧本资产名称缩短到 120 字以内。')
      const description = shortFilmAssetDescription(requirement, version.scenes, brief)
      record.assets.push({ id: randomUUID(), type, name, versions: [newAssetVersion(record, type, { description })], approvedVersionId: null })
      assetCount++
    }
    if (!assetCount) return false
    await recordProjectEvent(client, id.data, accountId, {
      action: 'asset.short_film_drafts_created', subjectId: versionId, facts: { assetCount },
    })
    return true
  }))
})

projectRouter.post('/:id/archive', async (req, res) => {
  const id = uuid.safeParse(req.params.id)
  if (!id.success) throw new HttpError(404, '找不到这个项目。')
  const { archived } = z.strictObject({ archived: z.boolean() }).parse(req.body)
  const { id: accountId } = res.locals.user as User
  const result = await transaction(async (client) => {
    const { rows: [row] } = await client.query<ProjectRow>(
      `SELECT ${columns} FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE`, [id.data, accountId],
    )
    const current = ownedRow(row)
    if (Boolean(current.archived_at) === archived) return project(client, current)
    const { rows: [updated] } = await client.query<ProjectRow>(`
      UPDATE public.projects
      SET archived_at = CASE WHEN $2::boolean THEN clock_timestamp() END,
          revision = revision + 1, updated_at = clock_timestamp()
      WHERE id = $1 RETURNING ${columns}
    `, [current.id, archived])
    await recordProjectEvent(client, current.id, accountId, {
      action: archived ? 'project.archived' : 'project.restored', subjectId: current.id, facts: {},
    })
    return project(client, updated)
  })
  res.json(result)
})

projectRouter.get('/:id/export', async (req, res) => {
  const id = uuid.safeParse(req.params.id)
  if (!id.success) throw new HttpError(404, '找不到这个项目。')
  const { id: accountId } = res.locals.user as User
  const receipt = await transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const { rows: [row] } = await client.query<ProjectRow>(
      `SELECT ${columns} FROM public.projects WHERE id = $1 AND owner_id = $2`, [id.data, accountId],
    )
    const state = await project(client, ownedRow(row))
    return {
      format: 'manju-studio-project-v1', exportedAt: new Date().toISOString(), project: state,
      ...await readProjectExportActivity(client, state.id),
    }
  })
  res.set('Content-Disposition', `attachment; filename="manju-project-${id.data}.json"`).json(receipt)
})

projectRouter.patch('/:id/default-style', async (req, res) => {
  const { binding } = z.strictObject({ binding: bindingReference.nullable() }).parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    if (binding) {
      const asset = findAsset(record, binding.assetId)
      requireActiveAsset(asset)
      if (asset.type !== 'style') throw new HttpError(422, '项目默认画风只能选择画风资产。')
      const version = asset.versions.find(({ id }) => id === binding.versionId)
      if (!version) throw new HttpError(404, '找不到这个画风版本。')
      if (!version.approvedAt && !version.approved) throw new HttpError(422, '请选择已批准的画风版本。')
      if (record.defaultStyle?.assetId === binding.assetId && record.defaultStyle.versionId === binding.versionId) return false
      record.defaultStyle = binding
    } else {
      if (!record.defaultStyle) return false
      delete record.defaultStyle
    }
    await recordProjectEvent(client, req.params.id, user.id, {
      action: 'project.default_style_changed', subjectId: req.params.id,
      facts: { assetId: binding?.assetId ?? null, versionId: binding?.versionId ?? null },
    })
    return true
  }))
})

projectRouter.post('/:id/story/events', async (req, res) => {
  const input = storyEventInput.parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record, client) =>
    confirmStoryEvent(client, req.params.id, user.id, record, input)))
})

projectRouter.post('/:id/story/snapshots', async (req, res) => {
  const projectId = uuid.safeParse(req.params.id)
  if (!projectId.success) throw new HttpError(404, '找不到这个项目。')
  const { versionId, sceneId } = storySnapshotInput.parse(req.body)
  const user = res.locals.user as User
  res.json(await snapshotStoryScene(projectId.data, user.id, versionId, sceneId))
})

projectRouter.post('/:id/media', async (req, res, next) => {
  const user = res.locals.user as User
  if (!uuid.safeParse(req.params.id).success) throw new HttpError(404, '找不到这个项目。')
  const { rowCount } = await pool.query('SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2', [req.params.id, user.id])
  if (!rowCount) {
    await recordSecurityEvent(pool, { action: 'project.access_denied', accountId: user.id, projectId: req.params.id })
    throw new HttpError(404, '找不到这个项目。')
  }
  next()
}, raw({ type: 'application/octet-stream', limit: MAX_MEDIA_SIZE }), async (req, res) => {
  const { filename: name, purpose } = z.object({
    filename: requiredText(255), purpose: z.literal('short-film-reference').optional(),
  }).parse(req.query)
  const filename = name.split(/[\\/]/u).at(-1)?.trim()
  if (!filename) throw new HttpError(400, '参考图片文件名无效。')
  const image = prepareImage(filename, req.body)
  const user = res.locals.user as User
  res.status(201).json(await changeProject(req.params.id, user.id, async (record, client) => {
    if (purpose) ensureShortFilmReferenceEditable(record)
    await saveImage(client, req.params.id, record.media, image)
    if (purpose) await client.query(
      'UPDATE manju_domain.short_film_briefs SET reference_media_id = $2 WHERE project_id = $1',
      [req.params.id, image.metadata.id],
    )
    return true
  }))
})

function ensureShortFilmReferenceEditable(record: ProjectState) {
  if (!record.shortFilm) throw new HttpError(404, '这个项目没有短片需求。')
  if (record.shortFilm.confirmedAt) throw new HttpError(409, '短片需求已确认。可以在资产库管理后续参考图。')
}

projectRouter.delete('/:id/short-film/reference', async (req, res) => {
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    ensureShortFilmReferenceEditable(record)
    if (!record.shortFilm?.referenceMediaId) return false
    await client.query('UPDATE manju_domain.short_film_briefs SET reference_media_id = NULL WHERE project_id = $1', [req.params.id])
    return true
  }))
})

projectRouter.get('/:id/media/:mediaId', async (req, res) => {
  const user = res.locals.user as User
  if (!uuid.safeParse(req.params.id).success || !uuid.safeParse(req.params.mediaId).success) {
    throw new HttpError(404, '找不到这张参考图片。')
  }
  const image = await findImage(req.params.id, user.id, req.params.mediaId)
  if (!image) throw new HttpError(404, '找不到这张参考图片。')
  res.set({
    'Content-Type': image.mime,
    'Content-Length': String(image.content.length),
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  }).end(image.content)
})

projectRouter.post('/:id/script', async (req, res) => {
  const { mode, text, localOnly, durationSeconds, textModel } = z.object({
    mode: z.enum(['import', 'outline', 'idea']),
    text: scriptText,
    localOnly: z.boolean().optional(),
    durationSeconds: z.number().int().min(outlineDuration.min).max(outlineDuration.max).optional(),
    textModel: z.literal('deepseek').optional(),
  }).parse(req.body)
  if (mode !== 'import' && text.length > scriptDraftInputLimit) throw new HttpError(422, '一句话创意或大纲最长 8,000 字。')
  if (textModel && (mode === 'import' || localOnly)) throw new HttpError(422, '文本模型生成仅适用于一句话创作和大纲扩写。')
  const user = res.locals.user as User
  if (mode !== 'import' && (!localOnly || mode === 'outline')) {
    const id = uuid.safeParse(req.params.id)
    if (!id.success) throw new HttpError(404, '找不到这个项目。')
    await generateScriptDraft(id.data, user.id, mode, {
      text, ...(mode === 'outline' && durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(localOnly ? { writerSource: 'local' } : textModel ? { writerSource: 'provider' } : {}),
    })
    return res.status(201).json(await readOwnedProject(id.data, user.id))
  }
  res.status(201).json(await changeProject(req.params.id, user.id, (record) => {
    addScript(record, mode, text)
    return true
  }))
})

projectRouter.post('/:id/script/:mode/resume', async (req, res) => {
  const input = z.object({ id: uuid, mode: z.enum(['idea', 'outline']) }).safeParse(req.params)
  if (!input.success) throw new HttpError(404, '找不到这个创作任务。')
  const { id, mode } = input.data
  const user = res.locals.user as User
  await generateScriptDraft(id, user.id, mode)
  res.json(await readOwnedProject(id, user.id))
})

projectRouter.post('/:id/script/with-model', async (req, res) => {
  const id = uuid.safeParse(req.params.id)
  if (!id.success) throw new HttpError(404, '找不到这个项目。')
  const { baseVersionId, requestId } = z.strictObject({ baseVersionId: uuid, requestId: uuid }).parse(req.body)
  const user = res.locals.user as User
  await rewriteScriptWithModel(id.data, user.id, baseVersionId, requestId)
  res.json(await readOwnedProject(id.data, user.id))
})

projectRouter.post('/:id/script/import', raw({
  type: 'application/octet-stream', limit: MAX_SCRIPT_FILE_BYTES, inflate: false,
}), async (req, res) => {
  const name = requiredText(255).parse(req.query.filename)
  const filename = name.split(/[\\/]/u).at(-1)?.trim()
  if (!filename || /[\u0000-\u001f\u007f-\u009f]/u.test(filename) || !Buffer.isBuffer(req.body)) {
    throw new HttpError(400, '请选择文件名有效的剧本文件。')
  }
  const content = req.body
  const user = res.locals.user as User
  res.status(201).json(await changeProject(req.params.id, user.id, async (record, client) => {
    if (record.source) throw new HttpError(409, '此项目已有原稿。请从现有剧本创建新版本。')
    const text = await readScriptFile(filename, content)
    const source = addScript(record, 'import', text, filename)
    source.file = await saveScriptOriginal(client, req.params.id, filename, content)
    return true
  }))
})

projectRouter.get('/:id/script/original', async (req, res) => {
  const user = res.locals.user as User
  const id = uuid.safeParse(req.params.id)
  const file = id.success ? await findScriptOriginal(id.data, user.id) : undefined
  if (!file) throw new HttpError(404, '找不到可下载的原稿文件。')
  res.attachment(file.filename).set({
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(file.content.length),
    'Cross-Origin-Resource-Policy': 'same-origin',
  }).end(file.content)
})

projectRouter.post('/:id/script/versions', async (req, res) => {
  const { text, baseVersionId, expectedRevision } = z.object({
    text: scriptText, baseVersionId: uuid, expectedRevision: z.number().int().nonnegative().optional(),
  }).parse(req.body)
  const user = res.locals.user as User
  res.status(201).json(await changeProject(req.params.id, user.id, (record) => {
    const { source } = record
    const base = findVersion(record, baseVersionId)
    if (!source || base.sourceId !== source.id) throw new HttpError(422, '该版本缺少可追溯的原稿。')
    const version = { ...buildScriptVersion(source, 'edited', text), baseVersionId }
    record.versions.push(version)
    return true
  }, expectedRevision))
})

projectRouter.post('/:id/script/versions/:versionId/analysis', async (req, res) => {
  const ids = z.object({ id: uuid, versionId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个剧本版本。')
  const { id, versionId } = ids.data
  const user = res.locals.user as User
  await analyzeScriptVersion(id, versionId, user.id)
  res.json(await readOwnedProject(id, user.id))
})

projectRouter.post('/:id/script/versions/:versionId/suggestions', async (req, res) => {
  const ids = z.object({ id: uuid, versionId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个剧本版本。')
  const { id, versionId } = ids.data
  const user = res.locals.user as User
  await generateScriptSuggestions(id, versionId, user.id)
  res.json(await readOwnedProject(id, user.id))
})

projectRouter.post('/:id/script/versions/:versionId/suggestions/:suggestionId/decision', async (req, res) => {
  const ids = z.object({ id: uuid, versionId: uuid, suggestionId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这条优化建议。')
  const { decision } = z.strictObject({ decision: z.enum(['accepted', 'rejected']) }).parse(req.body)
  const { id, versionId, suggestionId } = ids.data
  const user = res.locals.user as User
  await decideScriptSuggestion(id, versionId, suggestionId, user.id, decision)
  res.json(await readOwnedProject(id, user.id))
})

projectRouter.post('/:id/script/approve', async (req, res) => {
  const { versionId } = versionAction.parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record) => {
    const version = findVersion(record, versionId)
    if (record.approvedScriptId === version.id) return false
    record.approvedScriptId = version.id
    return true
  }))
})

projectRouter.post('/:id/shots/from-script', async (req, res) => {
  const user = res.locals.user as User
  const { versionId } = z.object({ versionId: uuid.optional() }).parse(req.body ?? {})
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    if (!record.approvedScriptId) throw new HttpError(409, '请先批准正式剧本版本。')
    if (versionId && versionId !== record.approvedScriptId) throw new HttpError(409, '正式剧本已切换，请刷新后重新生成分镜。')
    const version = findVersion(record, record.approvedScriptId)
    const current = record.shots.filter((shot) => shot.scriptVersionId === version.id && shot.origin !== 'manual')
    if (record.shortFilm && !record.shortFilm.confirmedAt && !current.length) {
      throw new HttpError(409, '请先确认短片需求，再生成分镜。')
    }
    const guidedOutline = Boolean(record.shortFilm && record.source?.mode === 'outline')
    // A planned outline scene keeps its original cuts when the duration rules change.
    const plannedScenes = new Set(current.filter((shot) => guidedOutline || !shot.sourceRange).map((shot) => shot.sceneId))
    if (guidedOutline && version.scenes.every(scene => plannedScenes.has(scene.id))) return false
    const brief = record.shortFilm?.confirmedAt ? record.shortFilm : undefined
    const sceneBrief = record.shortFilm?.shotMode === 'scene' ? record.shortFilm : undefined
    const targetSeconds = sceneBrief?.durationSeconds
      ?? (guidedOutline || record.source?.mode === 'idea' ? brief?.durationSeconds : undefined)
    const options = targetSeconds !== undefined || (guidedOutline && version.kind === 'template')
      ? { mode: 'short-film' as const, targetSeconds, oneShotPerScene: Boolean(sceneBrief), preferSceneTimings: guidedOutline }
      : undefined
    // Earlier releases may already have cut the same passage at different offsets.
    const pending = planScriptShots(version, options).filter(draft => !plannedScenes.has(draft.sceneId)
      && !current.some(shot => shot.sceneId === draft.sceneId && shot.sourceRange
        && draft.sourceRange.start < shot.sourceRange.end && shot.sourceRange.start < draft.sourceRange.end))
    if (!pending.length) return false

    const initialBindings = record.shortFilm ? shortFilmSceneBindings(record, version.id, maxShotBindings) : undefined
    for (const draft of pending) {
      record.shots.push({
        ...draft,
        id: randomUUID(),
        scriptVersionId: version.id,
        composition: brief ? `视觉风格：${brief.visualStyle}` : '',
        aspect: brief?.aspect ?? '9:16',
        bindings: initialBindings?.get(draft.sceneId) ?? [],
      })
    }
    await recordProjectEvent(client, req.params.id, user.id, {
      action: 'storyboard.created', subjectId: version.id, facts: { shotCount: pending.length },
    })
    return true
  }))
})

projectRouter.post('/:id/shots/:shotId/suggestion', async (req, res) => {
  const params = z.object({ id: uuid, shotId: uuid }).safeParse(req.params)
  if (!params.success) throw new HttpError(404, '找不到这个镜头。')
  const { id: accountId } = res.locals.user as User
  const result = await proposeShotRevision(params.data.id, accountId, params.data.shotId, req.body)
  res.json(result)
})

projectRouter.post('/:id/shots', async (req, res) => {
  const { versionId, sceneId, title } = z.strictObject({ versionId: uuid, sceneId: uuid, title: shotTitle }).parse(req.body)
  const user = res.locals.user as User
  const result = await changeProject(req.params.id, user.id, async (record, client) => {
    if (record.approvedScriptId !== versionId) throw new HttpError(409, '请从当前正式剧本添加镜头。')
    if (record.shortFilm && !record.shortFilm.confirmedAt && !record.shots.length) {
      throw new HttpError(409, '请先确认短片需求，再添加镜头。')
    }
    const version = findVersion(record, versionId)
    const scene = version.scenes.find((entry) => entry.id === sceneId)
    if (!scene) throw new HttpError(404, '找不到这个场次。')
    const brief = record.shortFilm?.confirmedAt ? record.shortFilm : undefined
    const shot: Shot = {
      id: randomUUID(), scriptVersionId: versionId, sceneId, title,
      origin: 'manual', sourceRange: { start: scene.start, end: scene.end },
      description: scene.text.trim().slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, '') || title,
      composition: brief ? `视觉风格：${brief.visualStyle}` : '',
      seconds: 6, aspect: brief?.aspect ?? '9:16', bindings: [],
    }
    record.shots.push(shot)
    await recordProjectEvent(client, req.params.id, user.id, {
      action: 'shot.created', subjectId: shot.id, facts: { scriptVersionId: versionId, sceneId },
    })
    return true
  })
  res.status(201).json(result)
})

projectRouter.patch('/:id/shots/order', async (req, res) => {
  const input = z.strictObject({ versionId: uuid, shotIds, previousShotIds: shotIds }).parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    findVersion(record, input.versionId)
    const isIncluded = (shot: Shot) => shot.scriptVersionId === input.versionId && !shot.archivedAt
    const active = record.shots.filter(isIncluded)
    const byId = new Map(active.map((shot) => [shot.id, shot]))
    const desired = input.shotIds.map((id) => {
      const shot = byId.get(id)
      if (!shot) throw new HttpError(404, '找不到这个版本内的可排序镜头。')
      return shot
    })
    const currentIds = active.map(({ id }) => id)
    if (sameShotOrder(currentIds, input.shotIds)) return false
    if (desired.length !== active.length || !sameShotOrder(currentIds, input.previousShotIds)) {
      throw new HttpError(409, '镜头顺序已变化，请刷新后重试。')
    }
    let index = 0
    record.shots = record.shots.map((shot) => isIncluded(shot) ? desired[index++] : shot)
    await recordProjectEvent(client, req.params.id, user.id, {
      action: 'shot.order_changed', subjectId: input.versionId, facts: { shotIds: input.shotIds },
    })
    return true
  }))
})

projectRouter.post('/:id/shots/:shotId/archive', async (req, res) => {
  const { archived } = z.strictObject({ archived: z.boolean() }).parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    const shot = findShot(record, req.params.shotId)
    if (Boolean(shot.archivedAt) === archived) return false
    if (archived) shot.archivedAt = new Date().toISOString()
    else delete shot.archivedAt
    await recordProjectEvent(client, req.params.id, user.id, {
      action: archived ? 'shot.archived' : 'shot.restored', subjectId: shot.id, facts: {},
    })
    return true
  }))
})

projectRouter.patch('/:id/shots/:shotId', async (req, res) => {
  const { expectedRevision, ...input } = shotInput.extend({
    expectedRevision: z.number().int().nonnegative().optional(),
  }).parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record) => {
    const shot = findShot(record, req.params.shotId)
    requireActiveShot(shot)
    const original = new Map(shot.bindings.map((binding) => [binding.assetId, binding.versionId]))
    for (const binding of input.bindings) {
      if (original.get(binding.assetId) !== binding.versionId && findAsset(record, binding.assetId).archivedAt) {
        throw new HttpError(422, '已归档的资产不能新绑定或切换镜头版本。')
      }
    }
    bindingDetails(record, input.bindings)
    Object.assign(shot, input)
    return true
  }, expectedRevision))
})

projectRouter.post('/:id/shots/:shotId/manifests', async (req, res) => {
  const input = manifestCompileInput.parse(req.body ?? {})
  const user = res.locals.user as User
  let direction: ShotManifest['shotDirection']
  if (textModelActive && input.kind) {
    const current = await readOwnedProject(uuid.parse(req.params.id), user.id)
    if (current.archivedAt) throw new HttpError(409, '请先恢复已归档的项目。')
    direction = await prepareShotDirection(current, req.params.shotId)
  }
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    const shot = findShot(record, req.params.shotId)
    requireActiveShot(shot)
    const version = findVersion(record, shot.scriptVersionId)
    const scene = version.scenes.find((item) => item.id === shot.sceneId)
    if (!scene) throw new HttpError(422, '镜头缺少可追溯的剧本场次。')
    const { start, end } = shot.sourceRange ?? scene
    const explicitStyle = shot.bindings.some(({ assetId }) => findAsset(record, assetId).type === 'style')
    const projectStyle = explicitStyle ? undefined : record.defaultStyle
    const effectiveBindings: ShotAssetBinding[] = projectStyle
      ? [...shot.bindings, { ...projectStyle, direction: '', localChange: 'locked' }]
      : shot.bindings
    if (direction && shotDirectionInput(record, shot.id)?.sourceHash !== direction.sourceHash) {
      throw new HttpError(409, '解读期间分镜或场记已修改，请用当前版本重新准备。')
    }
    const baseline = {
      projectId: req.params.id.toLowerCase(),
      shot,
      source: {
        scriptVersionId: version.id, sceneId: scene.id, title: scene.title, text: version.text.slice(start, end), start, end,
      },
      assets: bindingDetails(record, effectiveBindings),
      ...(record.shortFilm?.creativeIntent ? { creativeIntent: record.shortFilm.creativeIntent } : {}),
      ...(direction ? { shotDirection: direction } : {}),
      ...(projectStyle ? { projectStyle } : {}),
    }
    const starter = input.kind && !input.useApprovedImage && !effectiveBindings.length && !shot.composition && !record.storyEvents?.length
      && baseline.source.text === shot.description ? await readProjectStarter(client, baseline.projectId) : undefined
    const standalone = starter?.mode === input.kind && starter?.shot_id === shot.id
    const manifest = await compileShotManifest(client, baseline, version, record.storyEvents ?? [], record.manifests, {
      ...input,
      ...(standalone ? { purpose: 'standalone' } : {}),
      ...(record.shortFilm ? { requireCurrentSource: true } : {}),
    })
    if (!manifest) return false
    record.manifests.push(manifest)
    return true
  }))
})

projectRouter.post('/:id/shots/:shotId/preview', async (req, res) => {
  const { taskId } = z.object({ taskId: uuid }).parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record, client) => {
    const shot = findShot(record, req.params.shotId)
    requireActiveShot(shot)
    const ordinal = record.shots.filter((item) => item.scriptVersionId === shot.scriptVersionId && !item.archivedAt)
      .findIndex((item) => item.id === shot.id) + 1
    return saveShotPreview(client, req.params.id, record.shotPreviews, taskId, shot, ordinal)
  }))
})

projectRouter.get('/:id/shots/:shotId/preview/:previewId', async (req, res) => {
  const user = res.locals.user as User
  const ids = z.object({ id: uuid, shotId: uuid, previewId: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个镜头的占位图。')
  const { id, shotId, previewId } = ids.data
  const content = await findShotPreview(id, user.id, shotId, previewId)
  if (!content) throw new HttpError(404, '找不到这个镜头的占位图。')
  res.set({
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Content-Length': String(content.length),
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
  }).end(content)
})

projectRouter.post('/:id/assets/requirements', async (req, res) => {
  const ids = z.object({ id: uuid }).safeParse(req.params)
  if (!ids.success) throw new HttpError(404, '找不到这个项目。')
  const { versionId } = versionAction.parse(req.body)
  const { id: projectId } = ids.data
  const user = res.locals.user as User
  await generateAssetRequirements(projectId, versionId, user.id)
  res.json(await readOwnedProject(projectId, user.id))
})

async function includeShortFilmAsset(client: PoolClient, record: ProjectState, projectId: string, versionId: string, assetId: string) {
  const { brief } = shortFilmAssetContext(record, versionId)
  if (record.versions.at(-1)?.id !== versionId) throw new HttpError(409, '请先确认最新剧本后再加入本集资产。')
  if (record.assetRequirements?.scriptVersionId === versionId && record.assetRequirements.items.some(item => item.existingAssetId === assetId)) return false
  const added = await client.query(`INSERT INTO manju_domain.short_film_additional_assets
    (project_id, episode_id, script_version_id, asset_id) VALUES ($1, $1, $2, $3) ON CONFLICT DO NOTHING`, [projectId, versionId, assetId])
  if (!added.rowCount) return false
  await client.query(`DELETE FROM manju_domain.short_film_checkpoints
    WHERE project_id = $1 AND script_version_id = $2 AND stage <> 'asset-design'`, [projectId, versionId])
  brief.additionalAssetIds = [...(brief.additionalAssetIds ?? []), assetId]
  return true
}

projectRouter.post('/:id/short-film/assets/:assetId/include', async (req, res) => {
  const { versionId } = versionAction.parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record, client) => {
    const asset = findAsset(record, req.params.assetId)
    requireActiveAsset(asset)
    return includeShortFilmAsset(client, record, req.params.id, versionId, asset.id)
  }))
})

projectRouter.post('/:id/assets', async (req, res) => {
  const { type, name, characterId, shortFilmVersionId, ...input } = assetInput.parse(req.body)
  const user = res.locals.user as User
  res.status(201).json(await changeProject(req.params.id, user.id, async (record, client) => {
    if (type === 'look') {
      if (!characterId || findAsset(record, characterId).type !== 'character') {
        throw new HttpError(422, '请为外观选择此项目内的角色。')
      }
    } else if (characterId) {
      throw new HttpError(422, '只有外观资产可以指定所属角色。')
    }
    const version = newAssetVersion(record, type, input)
    const id = randomUUID()
    record.assets.push({ id, type, name, characterId, versions: [version], approvedVersionId: null })
    if (shortFilmVersionId) await includeShortFilmAsset(client, record, req.params.id, shortFilmVersionId, id)
    return true
  }))
})

projectRouter.post('/:id/assets/:assetId/versions', async (req, res) => {
  const { expectedRevision, ...input } = assetVersionInput.extend({
    expectedRevision: z.number().int().nonnegative().optional(),
  }).parse(req.body)
  const user = res.locals.user as User
  res.status(201).json(await changeProject(req.params.id, user.id, (record) => {
    const asset = findAsset(record, req.params.assetId)
    requireActiveAsset(asset)
    asset.versions.push(newAssetVersion(record, asset.type, input))
    return true
  }, expectedRevision))
})

projectRouter.post('/:id/assets/:assetId/approve', async (req, res) => {
  const { versionId } = versionAction.parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record) => {
    const asset = findAsset(record, req.params.assetId)
    requireActiveAsset(asset)
    const version = asset.versions.find((item) => item.id === versionId)
    if (!version) throw new HttpError(404, '找不到这个资产版本。')
    if (asset.approvedVersionId === version.id && (version.approvedAt || version.approved)) return false
    const approvedAt = new Date().toISOString()
    if (!version.approved) version.approvedAt ??= approvedAt
    asset.approvedVersionId = version.id
    if (!record.defaultStyle && asset.type === 'style' && record.shortFilm?.referenceMediaId
      && version.mediaIds?.includes(record.shortFilm.referenceMediaId)) {
      record.defaultStyle = { assetId: asset.id, versionId: version.id }
    }
    return true
  }))
})

projectRouter.post('/:id/assets/:assetId/selection', async (req, res) => {
  const { versionId } = versionAction.parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, (record) => {
    const asset = findAsset(record, req.params.assetId)
    requireActiveAsset(asset)
    const version = asset.versions.find((item) => item.id === versionId)
    if (!version) throw new HttpError(404, '找不到这个资产版本。')
    if (!version.approvedAt && !version.approved) throw new HttpError(422, '请先批准此版本，再选为正式版本。')
    if (asset.approvedVersionId === version.id) return false
    asset.approvedVersionId = version.id
    return true
  }))
})

projectRouter.post('/:id/assets/:assetId/references/upgrade', async (req, res) => {
  const { targetVersionId, items } = upgradeReferencesInput.parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    const asset = findAsset(record, req.params.assetId)
    requireActiveAsset(asset)
    if (asset.approvedVersionId !== targetVersionId) {
      throw new HttpError(409, '资产的正式版本已切换，请刷新后重新选择镜头。')
    }

    const updated: string[] = []
    for (const { shotId, fromVersionId } of items) {
      const shot = findShot(record, shotId)
      requireActiveShot(shot)
      const binding = shot.bindings.find(({ assetId }) => assetId === asset.id)
      if (!binding) throw new HttpError(422, '选中的镜头没有绑定该资产。')
      if (binding.versionId === targetVersionId) continue
      if (binding.versionId !== fromVersionId) {
        throw new HttpError(409, '选中的镜头已有不同的资产绑定，请刷新后重新选择。')
      }
      binding.versionId = targetVersionId
      bindingDetails(record, shot.bindings)
      updated.push(shot.id)
    }
    if (!updated.length) return false
    await recordProjectEvent(client, req.params.id, user.id, {
      action: 'asset.references_upgraded', subjectId: asset.id, facts: { targetVersionId, shotIds: updated },
    })
    return true
  }))
})

projectRouter.post('/:id/assets/:assetId/archive', async (req, res) => {
  const { archived } = z.strictObject({ archived: z.boolean() }).parse(req.body)
  const user = res.locals.user as User
  res.json(await changeProject(req.params.id, user.id, async (record, client) => {
    const asset = findAsset(record, req.params.assetId)
    if (Boolean(asset.archivedAt) === archived) return false
    if (archived && record.defaultStyle?.assetId === asset.id) {
      throw new HttpError(409, '请先切换或清除项目默认画风，再归档此资产。')
    }
    if (archived) asset.archivedAt = new Date().toISOString()
    else delete asset.archivedAt
    await recordProjectEvent(client, req.params.id, user.id, {
      action: archived ? 'asset.archived' : 'asset.restored', subjectId: asset.id, facts: {},
    })
    return true
  }))
})
