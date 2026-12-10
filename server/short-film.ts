import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { AssetRequirement, Project, ScriptScene, ShortFilmBrief, ShortFilmBriefInput, ShortFilmSeed, ShotAssetBinding } from '../shared/domain.ts'
import { classifyScriptLine, explicitScriptProps } from './script.ts'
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
    visualStyle: style?.trim().slice(0, shortFilmStyleLimit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd()
      || '沿用原作的视觉设定。未指定媒介时按题材选择，全片保持一致。',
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
  const { rows: [row] } = await client.query<Omit<ShortFilmBrief, 'confirmedAt' | 'referenceMediaId' | 'creativeIntent' | 'assetIntent'> & {
    confirmed_at: Date | null; reference_media_id: string | null; creative_intent: ShortFilmBrief['creativeIntent'] | null
    asset_intent: ShortFilmBrief['assetIntent'] | null
  }>(`
    SELECT source_mode AS "sourceMode", source_text AS "sourceText", synopsis, duration_seconds AS "durationSeconds",
           aspect, visual_style AS "visualStyle", shot_mode AS "shotMode", reference_media_id, confirmed_at, creative_intent,
           (SELECT jsonb_build_object('scriptVersionId', cache.script_version_id, 'intent', cache.intent)
            FROM manju_domain.short_film_asset_intents cache
            JOIN manju_domain.episode_script_selections selected USING (project_id, episode_id, script_version_id)
            WHERE cache.project_id = brief.project_id AND cache.intent IS NOT NULL) AS asset_intent,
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
  const { confirmed_at, reference_media_id, creative_intent, asset_intent, additionalAssetIds, ...brief } = row
  return { ...brief, ...(confirmed_at ? { confirmedAt: confirmed_at.toISOString() } : {}),
    ...(reference_media_id ? { referenceMediaId: reference_media_id } : {}),
    ...(creative_intent ? { creativeIntent: creative_intent } : {}),
    ...(asset_intent ? { assetIntent: asset_intent } : {}),
    ...(additionalAssetIds?.length ? { additionalAssetIds } : {}) }
}

export function ensureShortFilmBriefConfirmed(brief: ShortFilmBrief | undefined) {
  if (brief && !brief.confirmedAt) throw new HttpError(409, '请先确认短片需求，再开始制作剧本。')
}

export function shortFilmAssetDescription(requirement: AssetRequirement, scenes: ScriptScene[], brief: ShortFilmBrief) {
  const { type, name, sceneIds } = requirement
  const related = scenes.filter(scene => sceneIds.includes(scene.id))
  const lines = related.flatMap(scene => scene.text.split(/\r\n?|\n/u).map(line => line.trim()))
  const actions = lines.filter(line => classifyScriptLine(line)?.kind === 'action')
  const fixtures = (brief.assetIntent?.intent.sceneFixtures ?? brief.creativeIntent?.sceneFixtures ?? []).filter(fixture =>
    actions.some(line => line.includes(fixture)) || (related.length === scenes.length && new Set(scenes.map(scene => scene.location)).size === 1))
  const evidence = type === 'location'
    ? actions.filter(line => line.includes(name) || fixtures.some(fixture => line.includes(fixture)))
    : lines.filter(line => (actions.includes(line) && line.includes(name)) || (type === 'prop' && explicitScriptProps(line).includes(name)))
  const titles = [...new Set(related.map(scene => scene.title))].join('、').slice(0, 600)
  // Include the next action in the same scene when it continues a named character's
  // description with a pronoun. Searching for only the name loses these references.
  const characterPassages = type === 'character' ? related.flatMap(scene => {
    const rows = scene.text.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean)
    return rows.flatMap((line, i) => {
      if (!line.includes(name) || classifyScriptLine(line)?.kind !== 'action') return []
      const following = rows[i + 1]
      return following && /^(?:她|他|它|其|they\b|she\b|he\b|it\b)/iu.test(following)
        ? [line, following] : [line]
    })
  }) : []
  const selected = characterPassages.length ? characterPassages : evidence.length || type !== 'location' ? evidence : actions.slice(0, 2)
  const namedInSource = type === 'character' && brief.sourceMode === 'idea' && brief.sourceText.includes(name)
  return [
    `${{ character: '角色', location: '场景', prop: '道具' }[type]}：${name}`,
    `出现场次：${titles}`,
    `视觉风格：${brief.visualStyle}`,
    namedInSource && `原始创意中的人物语境（按正式剧本及最新确认的修订理解姓名、代称和身份）：${brief.sourceText.slice(Math.max(0, brief.sourceText.indexOf(name) - 120), brief.sourceText.indexOf(name) + 340)}`,
    type === 'location' && fixtures.length && `本场固定设施：${fixtures.join('、')}。保持安装位置、相互方位和实际用途。`,
    selected.length && `${type === 'location' ? '正式剧本的空间依据（只画地点及属于地点的布景；下列人物动作只交代动线与设施用途）'
      : '正式剧本依据（只取与这项资产有关的外观和状态）'}：\n${[...new Set(selected)].join('\n')}`,
  ].filter(Boolean).join('\n').slice(0, 4000).replace(/[\uD800-\uDBFF]$/u, '')
}

export function shortFilmSceneBindings(record: Pick<Project, 'assetRequirements' | 'assets'>, versionId: string, limit: number) {
  const bindings = new Map<string, ShotAssetBinding[]>()
  if (record.assetRequirements?.scriptVersionId !== versionId) return bindings
  const active = new Map(record.assets.filter(asset => !asset.archivedAt && asset.approvedVersionId).map(asset => [asset.id, asset]))
  const order = { location: 0, character: 1, prop: 2 }
  const requirements = record.assetRequirements.items.toSorted((left, right) => order[left.type] - order[right.type])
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
