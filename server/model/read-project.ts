import type { PoolClient } from 'pg'
import type { Asset, AssetProfile, AssetRequirement, AssetVersion, Project, ProjectMedia, ProjectSummary, ScriptScene, ScriptSuggestion, ScriptVersion, Shot, ShotManifest, SourceScript, StoryEvent } from '../../shared/domain.ts'
import { assetRequirementKey, reconcileScriptRequirements } from '../asset-requirement-roles.ts'
import { readSceneSegments, reconcileSceneCharacters } from '../script.ts'
import type { ScriptAnalysis } from '../script-analysis.ts'
import { readShortFilmBrief } from '../short-film.ts'

export type ProjectState = Omit<Project, keyof ProjectSummary>

interface SourceRow {
  id: string
  mode: SourceScript['mode']
  original_text: string
  original_filename: string | null
  original_file: SourceScript['file'] | null
  created_at: Date
  approved_script_id: string | null
}

interface VersionRow {
  id: string
  script_id: string
  base_version_id: string | null
  kind: ScriptVersion['kind']
  body: string
  created_at: Date
  generation: ScriptVersion['generation'] | null
}

interface SceneRow {
  id: string
  script_version_id: string
  title: string
  location: string
  characters: string[]
  source_start: number
  source_end: number
}

interface AssetRow {
  id: string
  kind: Asset['type']
  name: string
  character_id: string | null
  approved_version_id: string | null
  archived_at: Date | null
}

interface AssetVersionRow {
  id: string
  asset_id: string
  description: string
  created_at: Date
  has_approval: boolean
  approved_at: Date | null
  media_ids: string[]
  profile: AssetProfile | null
}

interface MediaRow {
  id: string
  filename: string
  mime_type: ProjectMedia['mime']
  size_bytes: string
  created_at: Date
}

interface ShotRow {
  id: string
  revision_id: string
  script_version_id: string
  scene_id: string
  source_start: number | null
  source_end: number | null
  origin: Shot['origin'] | null
  archived_at: Date | null
  title: string
  description: string
  composition: string
  duration_ms: number
  aspect: Shot['aspect']
  bindings: Shot['bindings']
}

interface PreviewRow {
  id: string
  shot_id: string
  revision: number
  created_at: Date
  sha256: string
}

function groupBy<T>(rows: T[], getKey: (row: T) => string) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const key = getKey(row)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return groups
}

// The caller holds the project row lock for authorization and a consistent read across tables.
export async function readProjectState(client: PoolClient, projectId: string): Promise<ProjectState> {
  const params = [projectId]
  const shortFilm = await readShortFilmBrief(client, projectId)
  const { rows: [defaultStyle] } = await client.query<NonNullable<Project['defaultStyle']>>(`
    SELECT asset_id AS "assetId", asset_version_id AS "versionId"
    FROM manju_domain.project_style_selections WHERE project_id = $1
  `, params)
  const { rows: [origin] } = await client.query<SourceRow>(`
    SELECT s.id, s.mode, s.original_text, s.original_filename, s.created_at,
           CASE WHEN original.id IS NOT NULL THEN
             jsonb_build_object('id', media.id, 'size', media.size_bytes, 'sha256', media.sha256)
           END AS original_file,
           selection.script_version_id AS approved_script_id
    FROM manju_domain.scripts s
    LEFT JOIN public.script_import_files original ON (original.project_id, original.id) = (s.project_id, s.original_file_id)
    LEFT JOIN manju_domain.media_files media ON (media.project_id, media.id) = (original.project_id, original.id)
    LEFT JOIN manju_domain.episode_script_selections selection
      ON selection.project_id = s.project_id AND selection.episode_id = s.episode_id
    WHERE s.project_id = $1 AND s.episode_id = $1
    ORDER BY s.created_at, s.id
    LIMIT 1`, params)

  const { rows: versionRows } = await client.query<VersionRow>(`
    SELECT v.id, v.script_id, v.base_version_id, v.kind, v.body, v.created_at,
           CASE WHEN g.model_id IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object(
             'source', 'provider', 'model', g.model_id, 'totalTokens', g.total_tokens
           )) END AS generation
    FROM manju_domain.script_versions v
    LEFT JOIN manju_domain.script_text_generation g
      ON (g.project_id, g.episode_id, g.version_id) = (v.project_id, v.episode_id, v.id)
    WHERE v.project_id = $1 AND v.episode_id = $1
    ORDER BY v.ordinal, v.created_at, v.id`, params)
  const { rows: sceneRows } = await client.query<SceneRow>(`
    SELECT id, script_version_id, title, location, characters, source_start, source_end
    FROM manju_domain.scenes
    WHERE project_id = $1 AND episode_id = $1
    ORDER BY script_version_id, ordinal`, params)
  const { rows: analyses } = await client.query<{ version_id: string; scenes: ScriptAnalysis['scenes'] }>(`
    SELECT DISTINCT ON (published.script_version_id)
      published.script_version_id AS version_id, artifact.payload -> 'scenes' AS scenes
    FROM manju_domain.script_analyses published
    JOIN manju_domain.agent_runs run ON (run.project_id, run.id) = (published.project_id, published.run_id)
    JOIN manju_domain.agent_artifacts artifact
      ON (artifact.project_id, artifact.run_id, artifact.id) = (published.project_id, published.run_id, published.analysis_id)
    WHERE published.project_id = $1 AND published.episode_id = $1
    ORDER BY published.script_version_id, run.workflow_version DESC`, params)
  const { rows: suggestionSets } = await client.query<{ version_id: string; suggestions: ScriptSuggestion[] }>(`
    SELECT published.script_version_id AS version_id, COALESCE((
      SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', suggestion.id, 'type', suggestion.type, 'start', suggestion.source_start,
        'end', suggestion.source_end, 'excerpt', suggestion.excerpt, 'replacement', suggestion.replacement,
        'reason', suggestion.reason, 'impact', suggestion.impact, 'status', COALESCE(decision.decision, 'pending'),
        'draftVersionId', decision.draft_version_id
      )) ORDER BY suggestion.ordinal)
      FROM manju_domain.script_suggestions suggestion
      LEFT JOIN manju_domain.script_suggestion_decisions decision
        ON (decision.project_id, decision.episode_id, decision.script_version_id, decision.suggestion_id)
          = (suggestion.project_id, suggestion.episode_id, suggestion.script_version_id, suggestion.id)
      WHERE (suggestion.project_id, suggestion.episode_id, suggestion.script_version_id)
        = (published.project_id, published.episode_id, published.script_version_id)
    ), '[]'::jsonb) AS suggestions
    FROM manju_domain.script_suggestion_sets published
    WHERE published.project_id = $1 AND published.episode_id = $1
  `, params)

  const { rows: assetRows } = await client.query<AssetRow>(`
    SELECT a.id, a.kind, a.name, a.character_id, a.archived_at, selection.asset_version_id AS approved_version_id
    FROM manju_domain.assets a
    LEFT JOIN manju_domain.asset_selections selection
      ON selection.project_id = a.project_id AND selection.asset_id = a.id
    WHERE a.project_id = $1
    ORDER BY a.ordinal, a.id`, params)
  const { rows: assetVersionRows } = await client.query<AssetVersionRow>(`
    SELECT v.id, v.asset_id, v.description, v.created_at, approval.approved_at,
           approval.asset_version_id IS NOT NULL AS has_approval,
           ARRAY(SELECT l.media_id
                 FROM manju_domain.asset_media_links l
                 WHERE l.project_id = v.project_id AND l.asset_id = v.asset_id AND l.asset_version_id = v.id
                 ORDER BY l.ordinal) AS media_ids,
           CASE WHEN profile.asset_type IS NOT NULL THEN profile.details || jsonb_build_object(
             'type', profile.asset_type, 'referenceViews', COALESCE((
               SELECT jsonb_agg(jsonb_build_object('mediaId', angle.media_id, 'view', angle.view) ORDER BY angle.ordinal)
               FROM manju_domain.asset_reference_views angle
               WHERE (angle.project_id, angle.asset_id, angle.asset_version_id) = (v.project_id, v.asset_id, v.id)
             ), '[]'::jsonb)
           ) || CASE WHEN profile.holder_character_id IS NOT NULL
            THEN jsonb_build_object('holderCharacterId', profile.holder_character_id)
            ELSE '{}'::jsonb
           END END AS profile
    FROM manju_domain.asset_versions v
    LEFT JOIN manju_domain.asset_approvals approval
      ON approval.project_id = v.project_id AND approval.asset_id = v.asset_id AND approval.asset_version_id = v.id
    LEFT JOIN manju_domain.asset_version_profiles profile
      ON (profile.project_id, profile.asset_id, profile.asset_version_id) = (v.project_id, v.asset_id, v.id)
    WHERE v.project_id = $1
    ORDER BY v.asset_id, v.revision`, params)

  const { rows: [requirements] } = await client.query<{ script_version_id: string; items: AssetRequirement[] }>(`
    SELECT published.script_version_id, plan.payload -> 'items' AS items
    FROM manju_domain.asset_requirement_sets published
    JOIN manju_domain.agent_artifacts plan
      ON (plan.project_id, plan.run_id, plan.id) = (published.project_id, published.run_id, published.plan_id)
    WHERE (published.project_id, published.episode_id, published.script_version_id) = ($1, $1, $2)
  `, [projectId, origin?.approved_script_id ?? null])

  const { rows: mediaRows } = await client.query<MediaRow>(`
    SELECT media.id, media.filename, media.mime_type, media.size_bytes, media.created_at
    FROM manju_domain.media_files media
    WHERE media.project_id = $1 AND media.kind = 'image' AND media.mime_type IN ('image/png', 'image/jpeg', 'image/webp')
      AND NOT EXISTS (
        SELECT 1 FROM manju_domain.shot_candidates candidate
        WHERE candidate.project_id = media.project_id AND candidate.media_id = media.id
      )
    ORDER BY media.ordinal, media.id`, params)

  const { rows: shotRows } = await client.query<ShotRow>(`
     SELECT s.id, latest.id AS revision_id, s.origin, s.archived_at, latest.script_version_id, latest.scene_id, latest.source_start, latest.source_end, latest.title, latest.description,
           latest.composition, latest.duration_ms, latest.aspect,
           COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                       'assetId', b.asset_id, 'versionId', b.asset_version_id, 'direction', b.direction, 'localChange', b.local_change,
                       'constraints', b.spatial_constraints
                     )) ORDER BY b.ordinal)
                     FROM manju_domain.shot_asset_bindings b
                     WHERE b.project_id = s.project_id AND b.episode_id = s.episode_id
                       AND b.shot_id = s.id AND b.shot_revision_id = latest.id), '[]'::jsonb) AS bindings
    FROM manju_domain.shots s
    JOIN LATERAL (
      SELECT id, script_version_id, scene_id, source_start, source_end, title, description, composition, duration_ms, aspect
      FROM manju_domain.shot_revisions r
      WHERE r.project_id = s.project_id AND r.episode_id = s.episode_id AND r.shot_id = s.id
      ORDER BY r.revision DESC
      LIMIT 1
    ) latest ON true
    WHERE s.project_id = $1 AND s.episode_id = $1
    ORDER BY COALESCE(s.display_order, s.ordinal), s.ordinal`, params)

  const { rows: manifests } = await client.query<{ snapshot: ShotManifest }>(`
    SELECT snapshot
    FROM manju_domain.generation_manifests
    WHERE project_id = $1 AND episode_id = $1
    ORDER BY ordinal, id`, params)
  const { rows: previews } = await client.query<PreviewRow>(`
    SELECT id, shot_id, revision, created_at, sha256
    FROM public.shot_previews
    WHERE project_id = $1
    ORDER BY ordinal`, params)
  const { rows: storyEvents } = await client.query<StoryEvent>(`
    SELECT script_version_id AS "scriptVersionId", scene_id AS "sceneId", subject_asset_id AS "subjectAssetId",
           kind, change, sequence
    FROM manju_domain.story_events
    WHERE project_id = $1 AND episode_id = $1 AND request_id IS NOT NULL
    ORDER BY script_version_id, sequence`, params)

  const scenesByVersion = groupBy(sceneRows, (row) => row.script_version_id)
  const scriptsById = new Map(versionRows.map(row => [row.id, row.body]))
  for (const scene of sceneRows) {
    const body = scriptsById.get(scene.script_version_id)
    if (body !== undefined) scene.characters = reconcileSceneCharacters(scene.characters, body.slice(scene.source_start, scene.source_end))
  }
  const analysisByScene = new Map(analyses.flatMap(({ version_id, scenes }) =>
    scenes.map(({ id, segments }) => [`${version_id}/${id}`, segments] as const)))
  const suggestionsByVersion = new Map(suggestionSets.map(({ version_id, suggestions }) => [version_id, suggestions]))
  const catalog = new Map<string, string>()
  for (const { kind, name, id, archived_at } of assetRows) {
    if (archived_at) continue
    const key = `${kind}/${assetRequirementKey(kind, name)}`
    if (!catalog.has(key)) catalog.set(key, id)
  }
  const versionsByAsset = groupBy(assetVersionRows, (row) => row.asset_id)
  const requirementScenes = requirements ? scenesByVersion.get(requirements.script_version_id) ?? [] : []
  const approvedText = requirements ? scriptsById.get(requirements.script_version_id) ?? '' : ''
  const selectedAssets = new Set(shortFilm?.additionalAssetIds ?? [])
  const intent = shortFilm?.confirmedAt && shortFilm.assetIntent?.scriptVersionId === requirements?.script_version_id
    ? shortFilm.assetIntent?.intent : undefined
  const knownProps = [
    ...(intent?.props ?? []),
    ...assetRows.filter(asset => asset.kind === 'prop' && !asset.archived_at && selectedAssets.has(asset.id)).map(asset => asset.name),
  ]

  return {
     ...(shortFilm ? {
       shortFilm,
       shotRevisionIds: Object.fromEntries(shotRows.filter(row => !row.archived_at).map(row => [row.id, row.revision_id])),
     } : {}),
    ...(defaultStyle ? { defaultStyle } : {}),
    ...(storyEvents.length ? { storyEvents } : {}),
    source: origin ? {
      id: origin.id,
      mode: origin.mode,
      text: origin.original_text,
      ...(origin.original_filename !== null ? { filename: origin.original_filename } : {}),
      ...(origin.original_file ? { file: origin.original_file } : {}),
      createdAt: origin.created_at.toISOString(),
    } : null,
    approvedScriptId: origin?.approved_script_id ?? null,
    ...(requirements ? { assetRequirements: {
      scriptVersionId: requirements.script_version_id,
      items: reconcileScriptRequirements(requirements.items, {
        versionId: requirements.script_version_id, scenes: requirementScenes,
      }, new Map(requirementScenes.map(scene => [scene.id, approvedText.slice(scene.source_start, scene.source_end)])),
      knownProps, intent?.sceneFixtures ?? [], intent?.characters ?? []).map((item) => {
        const existingAssetId = catalog.get(`${item.type}/${assetRequirementKey(item.type, item.name)}`)
        return existingAssetId ? { ...item, existingAssetId } : item
      }),
    } } : {}),
    versions: versionRows.map((row) => ({
      id: row.id,
      sourceId: row.script_id,
      ...(row.base_version_id !== null ? { baseVersionId: row.base_version_id } : {}),
      kind: row.kind,
      text: row.body,
      ...(row.generation ? { generation: row.generation } : {}),
      ...(suggestionsByVersion.has(row.id) ? { suggestions: suggestionsByVersion.get(row.id) } : {}),
      scenes: (scenesByVersion.get(row.id) ?? []).map((scene): ScriptScene => {
        const segments = analysisByScene.get(`${row.id}/${scene.id}`)
        return {
          id: scene.id,
          title: scene.title,
          location: scene.location,
          // Stored offsets use JavaScript UTF-16 code units, unlike PostgreSQL substring.
          text: row.body.slice(scene.source_start, scene.source_end),
          characters: scene.characters,
          start: scene.source_start,
          end: scene.source_end,
          ...(segments ? { segments: readSceneSegments(row.body, scene.source_start, scene.source_end, segments) } : {}),
        }
      }),
      createdAt: row.created_at.toISOString(),
    })),
    assets: assetRows.map((row) => ({
      id: row.id,
      type: row.kind,
      name: row.name,
      ...(row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {}),
      ...(row.character_id !== null ? { characterId: row.character_id } : {}),
      versions: (versionsByAsset.get(row.id) ?? []).map((version): AssetVersion => ({
        id: version.id,
        description: version.description,
        createdAt: version.created_at.toISOString(),
        ...(version.approved_at ? { approvedAt: version.approved_at.toISOString() }
          : version.has_approval ? { approved: true } : {}),
        ...(version.media_ids.length ? { mediaIds: version.media_ids } : {}),
        ...(version.profile ? { profile: version.profile } : {}),
      })),
      approvedVersionId: row.approved_version_id,
    })),
    media: mediaRows.map((row) => ({
      id: row.id,
      filename: row.filename,
      mime: row.mime_type,
      size: Number(row.size_bytes),
      createdAt: row.created_at.toISOString(),
    })),
    shots: shotRows.map((row) => ({
      id: row.id,
      scriptVersionId: row.script_version_id,
      sceneId: row.scene_id,
      ...(row.origin ? { origin: row.origin } : {}),
      ...(row.archived_at ? { archivedAt: row.archived_at.toISOString() } : {}),
      ...(row.source_start !== null && row.source_end !== null ? {
        sourceRange: { start: row.source_start, end: row.source_end },
      } : {}),
      title: row.title,
      description: row.description,
      composition: row.composition,
      seconds: row.duration_ms / 1000,
      aspect: row.aspect,
      bindings: row.bindings,
    })),
    manifests: manifests.map(({ snapshot }) => snapshot),
    shotPreviews: previews.map((row) => ({
      id: row.id,
      shotId: row.shot_id,
      revision: row.revision,
      createdAt: row.created_at.toISOString(),
      sha256: row.sha256,
    })),
  }
}
