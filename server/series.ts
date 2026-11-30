import { createHash, randomUUID } from 'node:crypto'
import { raw, Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { DramaSeries, DramaSeriesDraftInput, DramaSeriesEpisode, DramaSeriesOutline, DramaSeriesSummary, SeriesCreateInput, User } from '../shared/domain.ts'
import { scriptDraftInputLimit, scriptImportTextLimit, seriesEpisodeCount, shortFilmDuration, shortFilmStyleLimit, shortFilmSynopsisLimit } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { planIdea } from './idea-roles.ts'
import { provisionProject } from './model/project-store.ts'
import { MAX_SCRIPT_FILE_BYTES } from './script-original.ts'
import { readScriptFile } from './script.ts'
import { seriesAssetsRouter } from './series-assets.ts'

const text = (limit: number) => z.string().max(limit).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const requiredText = (limit: number) => text(limit).refine(value => Boolean(value.trim()))
const titleInput = requiredText(120).transform(value => value.trim())
const seriesSettings = {
  requestId: z.uuid(),
  title: titleInput,
  episodeCount: z.number().int().min(seriesEpisodeCount.min).max(seriesEpisodeCount.max),
  durationSeconds: z.number().int().min(shortFilmDuration.min).max(shortFilmDuration.max),
  aspect: z.enum(['9:16', '16:9', '1:1']),
  visualStyle: requiredText(shortFilmStyleLimit).transform(value => value.trim()),
}
const createInput: z.ZodType<SeriesCreateInput> = z.discriminatedUnion('sourceMode', [
  z.strictObject({ ...seriesSettings, sourceMode: z.literal('idea'), sourceText: requiredText(scriptDraftInputLimit) }),
  z.strictObject({ ...seriesSettings, sourceMode: z.literal('import'), sourceText: requiredText(scriptImportTextLimit) }),
])
const outlineInput = z.strictObject({ genre: text(120), audience: text(160), synopsis: text(shortFilmSynopsisLimit), world: text(4000), characters: text(4000) })
const episodeDraftInput = z.strictObject({
  ordinal: z.number().int().min(1).max(seriesEpisodeCount.max), title: titleInput,
  synopsis: text(shortFilmSynopsisLimit), sourceText: text(scriptImportTextLimit),
})
const draftInput: z.ZodType<DramaSeriesDraftInput> = z.strictObject({
  revision: z.number().int().min(0).max(2147483647), title: titleInput, outline: outlineInput,
  episodes: z.array(episodeDraftInput).min(seriesEpisodeCount.min).max(seriesEpisodeCount.max), confirm: z.boolean().optional(),
})

interface SeriesRow {
  id: string
  title: string
  revision: number
  updated_at: Date
  archived_at: Date | null
  confirmed_at: Date | null
  episode_count: number
  duration_seconds: number
  aspect: DramaSeries['aspect']
  visual_style: string
  source_mode: DramaSeries['sourceMode']
  source_text: string
  genre: string
  audience: string
  synopsis: string
  world: string
  characters: string
}
type EpisodeRow = {
  ordinal: number; title: string; synopsis: string; source_text: string; project_id: string | null; archived_at: Date | null
}
type EpisodeDraft = DramaSeriesDraftInput['episodes'][number]
const summaryColumns = `p.id, p.title, p.revision, p.updated_at, p.archived_at,
  s.confirmed_at, s.episode_count, s.duration_seconds, s.aspect, s.visual_style`
const detailColumns = `${summaryColumns}, s.source_mode, s.source_text, s.genre, s.audience, s.synopsis, s.world, s.characters`
const seriesFrom = 'FROM manju_domain.drama_series s JOIN public.projects p ON p.id = s.series_id AND p.owner_id = s.owner_id'

function summary(row: SeriesRow): DramaSeriesSummary {
  return {
    id: row.id, title: row.title, revision: row.revision, episodeCount: row.episode_count,
    durationSeconds: row.duration_seconds, aspect: row.aspect, visualStyle: row.visual_style, updatedAt: row.updated_at.toISOString(),
    ...(row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {}),
    ...(row.confirmed_at ? { confirmedAt: row.confirmed_at.toISOString() } : {}),
  }
}

async function readOwnedSeries(client: PoolClient, seriesId: string, ownerId: string, write = false) {
  const lock = write ? 'FOR UPDATE OF p' : 'FOR SHARE OF p'
  const owned = await client.query(`SELECT p.id ${seriesFrom} WHERE p.id = $1 AND p.owner_id = $2 ${lock}`, [seriesId, ownerId])
  if (!owned.rowCount) throw new HttpError(404, '找不到这个短剧。')
  // Read the aggregate after the lock. A joined row selected while waiting on p can otherwise predate that lock.
  const { rows: [row] } = await client.query<SeriesRow>(
    `SELECT ${detailColumns} ${seriesFrom} WHERE p.id = $1 AND p.owner_id = $2`, [seriesId, ownerId],
  )
  if (!row) throw new HttpError(404, '找不到这个短剧。')
  const { rows: episodeRows } = await client.query<EpisodeRow>(`
    SELECT e.ordinal, e.title, e.synopsis, e.source_text, e.project_id, p.archived_at
    FROM manju_domain.drama_series_episodes e LEFT JOIN public.projects p ON p.id = e.project_id
    WHERE e.series_id = $1 ORDER BY e.ordinal
  `, [seriesId])
  const episodes: DramaSeriesEpisode[] = episodeRows.map(episode => ({
    ordinal: episode.ordinal, title: episode.title, synopsis: episode.synopsis, sourceText: episode.source_text,
    ...(episode.project_id ? { projectId: episode.project_id } : {}),
    ...(episode.archived_at ? { archivedAt: episode.archived_at.toISOString() } : {}),
  }))
  return {
    ...summary(row), sourceMode: row.source_mode, sourceText: row.source_text,
    outline: { genre: row.genre, audience: row.audience, synopsis: row.synopsis, world: row.world, characters: row.characters },
    episodes,
  } satisfies DramaSeries
}

const episodeHeading = /^(?:第\s*[0-9０-９零〇一二三四五六七八九十百]+\s*集|episode\s+\d+)(?=$|[\s【】\[\]：:、.．|｜·・\-—])/iu
const phases = ['开端', '发展', '转折', '收束']
const clipText = (value: string, length: number) => value.slice(0, length).replace(/[\uD800-\uDBFF]$/u, '').trim()
const preview = (value: string) => clipText(value, shortFilmSynopsisLimit)

function draftSeries(input: SeriesCreateInput): { outline: DramaSeriesOutline; episodes: EpisodeDraft[] } {
  const { sourceMode, sourceText, episodeCount } = input
  const outline: DramaSeriesOutline = { genre: '', audience: '', synopsis: preview(sourceText), world: '', characters: '' }
  const episodes = Array.from({ length: episodeCount }, (_, index) => ({
    ordinal: index + 1, title: `第 ${index + 1} 集`, synopsis: '', sourceText: '',
  }))
  if (sourceMode === 'import') {
    const headings = [...sourceText.matchAll(/[^\r\n]+/gu)].filter(line =>
      episodeHeading.test(line[0].trim().replace(/^#{1,6}\s+|^[【\[]/u, '')),
    )
    if (headings.length !== episodeCount) {
      episodes[0].sourceText = sourceText
      return { outline, episodes }
    }
    for (const [index, episode] of episodes.entries()) {
      episode.title = clipText(headings[index][0], 120)
      episode.sourceText = sourceText.slice(index ? headings[index].index : 0, headings[index + 1]?.index ?? sourceText.length)
      episode.synopsis = preview(episode.sourceText)
    }
    return { outline, episodes }
  }

  const plan = planIdea(sourceText)
  outline.world = [...new Set(plan.beats.map(beat => beat.location))].join('、')
  outline.characters = plan.characters.join('、')
  const actions = plan.beats.flatMap((beat, phase) => beat.action.split('\n').map(action => ({ phase, action })))
  for (const [index, episode] of episodes.entries()) {
    const from = Math.floor(index * actions.length / episodeCount)
    const end = Math.max(from + 1, Math.floor((index + 1) * actions.length / episodeCount))
    episode.title += ` · ${phases[actions[from].phase]}`
    episode.synopsis = actions.slice(from, end).map(({ action }) => action).join('\n')
  }
  return { outline, episodes }
}

// A manual split may drop whitespace at episode edges or normalize line endings in a text area.
// Map accepted partitions back to the original offsets before writing the episode source.
function matchImportedParts(source: string, episodes: EpisodeDraft[]) {
  const normalized = source.replace(/\r\n|\r/gu, '\n')
  const offsets: number[] = []
  for (let index = 0; index < source.length; index += 1) {
    offsets.push(index)
    if (source[index] === '\r' && source[index + 1] === '\n') index += 1
  }
  offsets.push(source.length)
  const starts = [0]
  let cursor = 0
  for (const [index, episode] of episodes.entries()) {
    const part = episode.sourceText.replace(/\r\n|\r/gu, '\n').trim()
    while (cursor < normalized.length && /\s/u.test(normalized[cursor])) cursor += 1
    if (!part || !normalized.startsWith(part, cursor)) {
      throw new HttpError(422, `第 ${episode.ordinal} 集需要一段按原顺序保留的剧本原文。`)
    }
    if (index) starts.push(offsets[cursor])
    cursor += part.length
  }
  if (normalized.slice(cursor).trim()) throw new HttpError(422, '还有剧本原文未分到任何一集，请检查分集内容。')
  return episodes.map((episode, index) => ({ ...episode, sourceText: source.slice(starts[index], starts[index + 1]) }))
}

async function createProjectRecord(client: PoolClient, id: string, ownerId: string, title: string) {
  const { rows: [row] } = await client.query<{ created_at: Date }>(
    'INSERT INTO public.projects (id, owner_id, title) VALUES ($1, $2, $3) RETURNING created_at', [id, ownerId, title],
  )
  await provisionProject(client, id, ownerId, title, row.created_at)
  await recordProjectEvent(client, id, ownerId, { action: 'project.created', subjectId: id, facts: {} })
}

async function createSeries(client: PoolClient, accountId: string, input: SeriesCreateInput) {
  const id = randomUUID()
  const { requestId, title, sourceMode, sourceText, episodeCount, durationSeconds, aspect, visualStyle } = input
  const hash = createHash('sha256').update(JSON.stringify([title, sourceMode, sourceText, episodeCount, durationSeconds, aspect, visualStyle])).digest('hex')
  const { outline, episodes } = draftSeries(input)
  const reserved = await client.query(`
    INSERT INTO manju_domain.drama_series
      (series_id, owner_id, request_id, request_hash, source_mode, source_text, episode_count, duration_seconds,
       aspect, visual_style, genre, audience, synopsis, world, characters)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
    ON CONFLICT (owner_id, request_id) DO NOTHING
  `, [id, accountId, requestId, hash, sourceMode, sourceText, episodeCount, durationSeconds,
    aspect, visualStyle, outline.genre, outline.audience, outline.synopsis, outline.world, outline.characters])
  if (!reserved.rowCount) {
    const { rows: [existing] } = await client.query<{ series_id: string; request_hash: string }>(`
      SELECT series_id, request_hash FROM manju_domain.drama_series WHERE owner_id = $1 AND request_id = $2
    `, [accountId, requestId])
    if (!existing || existing.request_hash !== hash) throw new HttpError(409, '这次新建请求已用于其他短剧，请重新提交。')
    return { status: 200, result: await readOwnedSeries(client, existing.series_id, accountId) }
  }
  await createProjectRecord(client, id, accountId, title)
  for (const episode of episodes) {
    await client.query(`
      INSERT INTO manju_domain.drama_series_episodes (series_id, ordinal, title, synopsis, source_text)
      VALUES ($1, $2, $3, $4, $5)
    `, [id, episode.ordinal, episode.title, episode.synopsis, episode.sourceText])
  }
  return { status: 201, result: await readOwnedSeries(client, id, accountId) }
}

async function provisionEpisode(client: PoolClient, series: DramaSeries, ownerId: string, episode: EpisodeDraft, seriesTitle: string) {
  const childId = randomUUID()
  const prefix = `${clipText(seriesTitle, 42)} · `
  const title = `${prefix}${clipText(episode.title, 120 - prefix.length)}`
  const sourceText = series.sourceMode === 'import' ? episode.sourceText : episode.sourceText.trim() || episode.synopsis.trim()
  const synopsis = episode.synopsis.trim() || preview(sourceText)
  await createProjectRecord(client, childId, ownerId, title)
  await client.query(`
    INSERT INTO manju_domain.short_film_briefs
      (project_id, source_mode, source_text, synopsis, duration_seconds, aspect, visual_style, confirmed_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
  `, [childId, series.sourceMode, sourceText, synopsis, series.durationSeconds, series.aspect, series.visualStyle])
  return childId
}

function seriesIdFrom(id: string) {
  if (!z.uuid().safeParse(id).success) throw new HttpError(404, '找不到这个短剧。')
  return id.toLowerCase()
}

export const seriesRouter = Router()
seriesRouter.use(seriesAssetsRouter)

seriesRouter.get('/', async (req, res) => {
  const { archived } = z.strictObject({ archived: z.enum(['true', 'false']).optional() }).parse(req.query)
  const owner = res.locals.user as User
  const { rows } = await pool.query<SeriesRow>(`
    SELECT ${summaryColumns} ${seriesFrom}
    WHERE p.owner_id = $1 AND (p.archived_at IS NOT NULL) = $2 ORDER BY p.updated_at DESC, p.id DESC
  `, [owner.id, archived === 'true'])
  res.json(rows.map(summary))
})

seriesRouter.post('/import', raw({ type: 'application/octet-stream', limit: MAX_SCRIPT_FILE_BYTES, inflate: false }), async (req, res) => {
  const name = requiredText(255).parse(req.query.filename)
  const filename = name.split(/[\\/]/u).at(-1)?.trim()
  if (!filename || /[\u0000-\u001f\u007f-\u009f]/u.test(filename) || !Buffer.isBuffer(req.body)) {
    throw new HttpError(400, '请选择文件名有效的剧本文件。')
  }
  const result = await readScriptFile(filename, req.body)
  if (!requiredText(scriptImportTextLimit).safeParse(result).success) {
    throw new HttpError(422, `剧本为空、包含无效字符或超过 ${scriptImportTextLimit} 字。`)
  }
  res.json({ text: result })
})

seriesRouter.post('/', async (req, res) => {
  const owner = res.locals.user as User
  const input = createInput.parse(req.body)
  const { status, result } = await transaction(client => createSeries(client, owner.id, input))
  res.status(status).json(result)
})

seriesRouter.get('/:id', async (req, res) => {
  const owner = res.locals.user as User
  const id = seriesIdFrom(req.params.id)
  res.json(await transaction(client => readOwnedSeries(client, id, owner.id)))
})

seriesRouter.patch('/:id', async (req, res) => {
  const owner = res.locals.user as User
  const id = seriesIdFrom(req.params.id)
  const input = draftInput.parse(req.body)
  const result = await transaction(async client => {
    const current = await readOwnedSeries(client, id, owner.id, true)
    if (current.archivedAt) throw new HttpError(409, '请先恢复已归档的短剧。')
    if (input.episodes.length !== current.episodeCount || input.episodes.some((episode, index) => episode.ordinal !== index + 1)) {
      throw new HttpError(422, '请按顺序提供短剧的全部分集。')
    }
    const confirm = input.confirm === true
    if (confirm && !input.outline.synopsis.trim()) throw new HttpError(422, '请填写短剧剧情概要。')
    let episodes = input.episodes
    if (confirm && current.sourceMode === 'import') episodes = matchImportedParts(current.sourceText, episodes)
    if (confirm && current.sourceMode === 'idea' && episodes.some(episode => !episode.synopsis.trim() || episode.sourceText.length > scriptDraftInputLimit)) {
      throw new HttpError(422, '请填写每一集的梗概，单集创意最多 8000 字。')
    }
    const unchanged = current.title === input.title
      && (Object.keys(input.outline) as (keyof DramaSeriesOutline)[]).every(key => input.outline[key] === current.outline[key])
      && episodes.every((episode, index) => episode.title === current.episodes[index].title
        && episode.synopsis === current.episodes[index].synopsis && episode.sourceText === current.episodes[index].sourceText)
    if (unchanged && (current.confirmedAt || !confirm)) return current
    if (current.confirmedAt) throw new HttpError(409, '分集制作已开始，剧集总纲已确认。')
    if (input.revision !== current.revision) throw new HttpError(409, '短剧已在别处更新，请刷新后重试。')

    const { genre, audience, synopsis, world, characters } = input.outline
    await client.query(`
      UPDATE manju_domain.drama_series SET genre = $2, audience = $3, synopsis = $4, world = $5, characters = $6,
        confirmed_at = CASE WHEN $7 THEN clock_timestamp() ELSE NULL END WHERE series_id = $1
    `, [id, genre, audience, synopsis, world, characters, confirm])
    for (const episode of episodes) {
      const child = confirm ? await provisionEpisode(client, current, owner.id, episode, input.title) : null
      await client.query(`
        UPDATE manju_domain.drama_series_episodes SET title = $3, synopsis = $4, source_text = $5, project_id = $6
        WHERE series_id = $1 AND ordinal = $2
      `, [id, episode.ordinal, episode.title, episode.synopsis, episode.sourceText, child])
    }
    await client.query(`
      UPDATE public.projects SET title = $2, revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1
    `, [id, input.title])
    if (input.title !== current.title) await client.query('UPDATE manju_domain.projects SET title = $2 WHERE id = $1', [id, input.title])
    return readOwnedSeries(client, id, owner.id)
  })
  res.json(result)
})
