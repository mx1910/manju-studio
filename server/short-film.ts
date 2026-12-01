import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { Project, ShortFilmBrief, ShortFilmBriefInput, ShortFilmSeed, ShotAssetBinding } from '../shared/domain.ts'
import {
  scriptDraftInputLimit, scriptImportTextLimit, shortFilmDuration, shortFilmStyleLimit, shortFilmSynopsisLimit,
} from '../shared/domain.ts'
import { HttpError } from './http.ts'

const requiredText = (max: number) =>
  z.string().max(max).refine(value => Boolean(value.trim()) && !/[\0\uD800-\uDFFF]/u.test(value))

export const shortFilmSeed = z.discriminatedUnion('sourceMode', [
  z.strictObject({ sourceMode: z.literal('idea'), sourceText: requiredText(scriptDraftInputLimit) }),
  z.strictObject({ sourceMode: z.literal('import'), sourceText: requiredText(scriptImportTextLimit) }),
])

export const shortFilmBriefInput: z.ZodType<ShortFilmBriefInput> = z.strictObject({
  revision: z.number().int().min(0).max(2147483647),
  title: requiredText(120).transform(value => value.trim()),
  synopsis: requiredText(shortFilmSynopsisLimit).transform(value => value.trim()),
  durationSeconds: z.number().int().min(shortFilmDuration.min).max(shortFilmDuration.max),
  aspect: z.enum(['9:16', '16:9', '1:1']),
  visualStyle: requiredText(shortFilmStyleLimit).transform(value => value.trim()),
  shotMode: z.enum(['auto', 'scene']).optional(),
  confirm: z.boolean().optional(),
})

function suggestBrief({ sourceMode, sourceText }: ShortFilmSeed): ShortFilmBrief {
  const text = sourceText.trim()
  const seconds = Number(/(?:制作|时长[：:\s]*|约)?\b(\d{1,3})\s*秒/u.exec(text)?.[1])
  const durationSeconds = seconds >= shortFilmDuration.min && seconds <= shortFilmDuration.max
    ? seconds : shortFilmDuration.default
  const aspect = /\b16\s*[:：]\s*9\b|横屏/u.test(text) ? '16:9' : /\b1\s*[:：]\s*1\b|方屏/u.test(text) ? '1:1' : '9:16'
  const style = /(?:视觉风格|画风|风格)[：:]\s*([^。；;\r\n]+)/u.exec(text)?.[1]
  return {
    sourceMode, sourceText,
    synopsis: text.slice(0, shortFilmSynopsisLimit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd(),
    durationSeconds, aspect,
    visualStyle: style?.trim().slice(0, shortFilmStyleLimit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || '电影感 · 漫剧',
  }
}

export async function saveShortFilmSeed(client: PoolClient, projectId: string, seed: ShortFilmSeed) {
  const brief = suggestBrief(seed)
  await client.query(`
    INSERT INTO manju_domain.short_film_briefs
      (project_id, source_mode, source_text, synopsis, duration_seconds, aspect, visual_style)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [projectId, brief.sourceMode, brief.sourceText, brief.synopsis, brief.durationSeconds, brief.aspect, brief.visualStyle])
}

export async function readShortFilmBrief(client: PoolClient, projectId: string): Promise<ShortFilmBrief | undefined> {
  const { rows: [row] } = await client.query<Omit<ShortFilmBrief, 'confirmedAt' | 'referenceMediaId'> & { confirmed_at: Date | null; reference_media_id: string | null }>(`
    SELECT source_mode AS "sourceMode", source_text AS "sourceText", synopsis, duration_seconds AS "durationSeconds",
           aspect, visual_style AS "visualStyle", shot_mode AS "shotMode", reference_media_id, confirmed_at,
           ARRAY(
             SELECT checkpoint.stage
             FROM manju_domain.short_film_checkpoints checkpoint
             JOIN manju_domain.episode_script_selections selected USING (project_id, episode_id, script_version_id)
             WHERE checkpoint.project_id = brief.project_id AND checkpoint.episode_id = brief.project_id
               AND checkpoint.confirmed_at >= brief.confirmed_at
             ORDER BY checkpoint.confirmed_at, checkpoint.stage
           ) AS "confirmedStages",
           ARRAY(SELECT extra.asset_id FROM manju_domain.short_film_additional_assets extra
             JOIN manju_domain.episode_script_selections selected USING (project_id, episode_id, script_version_id)
             JOIN manju_domain.assets asset ON (asset.project_id, asset.id) = (extra.project_id, extra.asset_id)
             WHERE extra.project_id = brief.project_id AND asset.archived_at IS NULL
             ORDER BY asset.ordinal) AS "additionalAssetIds"
    FROM manju_domain.short_film_briefs brief WHERE project_id = $1
  `, [projectId])
  if (!row) return undefined
  const { confirmed_at, reference_media_id, additionalAssetIds, ...brief } = row
  return { ...brief, ...(confirmed_at ? { confirmedAt: confirmed_at.toISOString() } : {}),
    ...(reference_media_id ? { referenceMediaId: reference_media_id } : {}),
    ...(additionalAssetIds?.length ? { additionalAssetIds } : {}) }
}

export function ensureShortFilmBriefConfirmed(brief: ShortFilmBrief | undefined) {
  if (brief && !brief.confirmedAt) throw new HttpError(409, '请先确认短片需求，再开始制作剧本。')
}

export function shortFilmSceneBindings(record: Pick<Project, 'assetRequirements' | 'assets'>, versionId: string, limit: number) {
  const bindings = new Map<string, ShotAssetBinding[]>()
  if (record.assetRequirements?.scriptVersionId !== versionId) return bindings
  const active = new Map(record.assets.filter(asset => !asset.archivedAt && asset.approvedVersionId).map(asset => [asset.id, asset]))
  const requirements = record.assetRequirements.items.toSorted((left, right) =>
    Number(left.type === 'character') - Number(right.type === 'character'))
  for (const requirement of requirements) {
    const asset = requirement.existingAssetId ? active.get(requirement.existingAssetId) : undefined
    if (!asset?.approvedVersionId || asset.type !== requirement.type) continue
    for (const sceneId of requirement.sceneIds) {
      const sceneBindings = bindings.get(sceneId) ?? []
      if (sceneBindings.length >= limit || sceneBindings.some(binding => binding.assetId === asset.id)) continue
      if (requirement.type === 'location' && sceneBindings.length) continue
      sceneBindings.push({ assetId: asset.id, versionId: asset.approvedVersionId, direction: '' })
      bindings.set(sceneId, sceneBindings)
    }
  }
  return bindings
}
