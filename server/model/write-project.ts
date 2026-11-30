import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { PoolClient } from 'pg'
import type { Asset, Shot, ShotManifest } from '../../shared/domain.ts'
import { recordProjectEvent } from '../audit.ts'
import { recordImageMetadata } from './image-metadata.ts'
import type { ProjectState } from './read-project.ts'

async function writeScripts(
  client: PoolClient, projectId: string, ownerId: string,
  previous: ProjectState, next: ProjectState, legacy: boolean,
) {
  const { source } = next
  if (source && (legacy || !previous.source)) {
    await client.query(
      `INSERT INTO manju_domain.scripts
       (project_id, episode_id, id, mode, original_text, original_filename, created_at, original_file_id)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7)`,
      [projectId, source.id, source.mode, source.text, source.filename ?? null, source.createdAt, legacy ? null : source.file?.id ?? null],
    )
  }

  const storedVersionIds = new Set(legacy ? [] : previous.versions.map((version) => version.id))
  for (const [index, version] of next.versions.entries()) {
    if (storedVersionIds.has(version.id)) continue
    await client.query(
      `INSERT INTO manju_domain.script_versions
       (project_id, episode_id, script_id, id, base_version_id, kind, body, created_at, ordinal)
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8)`,
      [projectId, version.sourceId, version.id, version.baseVersionId ?? null, version.kind, version.text, version.createdAt, index + 1],
    )
    if (!legacy && version.generation) {
      await client.query(`
        INSERT INTO manju_domain.script_text_generation (project_id, episode_id, version_id, model_id, total_tokens)
        VALUES ($1, $1, $2, $3, $4)
      `, [projectId, version.id, version.generation.model, version.generation.totalTokens ?? null])
    }
    for (const [sceneIndex, scene] of version.scenes.entries()) {
      if (scene.start < 0 || scene.end > version.text.length || version.text.slice(scene.start, scene.end) !== scene.text) {
        throw new Error('Script scene offsets do not match the original version text')
      }
      await client.query(
        `INSERT INTO manju_domain.scenes
         (project_id, episode_id, script_version_id, id, ordinal, title, location, source_start, source_end, characters)
         VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [projectId, version.id, scene.id, sceneIndex + 1, scene.title, scene.location, scene.start, scene.end, scene.characters],
      )
    }
  }

  const approvalIds = new Set<string>()
  if (next.approvedScriptId && (legacy || next.approvedScriptId !== previous.approvedScriptId)) {
    approvalIds.add(next.approvedScriptId)
  }
  if (legacy) {
    for (const shot of next.shots) approvalIds.add(shot.scriptVersionId)
    for (const manifest of next.manifests) approvalIds.add(manifest.shot.scriptVersionId)
  }
  for (const versionId of approvalIds) {
    await client.query(
      `INSERT INTO manju_domain.script_approvals
       (project_id, episode_id, script_version_id, origin, approved_by, approved_at)
       VALUES ($1, $1, $2, $3, $4, $5) ON CONFLICT (project_id, episode_id, script_version_id) DO NOTHING`,
      [projectId, versionId, legacy ? 'legacy' : 'human', legacy ? null : ownerId, legacy ? null : new Date().toISOString()],
    )
  }
  if (next.approvedScriptId && (legacy || next.approvedScriptId !== previous.approvedScriptId)) {
    await client.query(
      `INSERT INTO manju_domain.episode_script_selections (project_id, episode_id, script_version_id)
       VALUES ($1, $1, $2) ON CONFLICT (project_id, episode_id) DO UPDATE SET script_version_id = EXCLUDED.script_version_id`,
      [projectId, next.approvedScriptId],
    )
    if (!legacy) await recordProjectEvent(client, projectId, ownerId, {
      action: 'script.approved', subjectId: next.approvedScriptId, facts: { episodeId: projectId },
    })
  }
}

async function writeMedia(client: PoolClient, projectId: string, previous: ProjectState, next: ProjectState, legacy: boolean) {
  const storedMediaIds = new Set(legacy ? [] : previous.media.map((item) => item.id))
  for (const item of next.media) {
    if (storedMediaIds.has(item.id)) continue
    await recordImageMetadata(client, projectId, item)
  }
}

function assetEvidence(state: ProjectState): Map<string, string | null> {
  const approvals = new Map<string, string | null>()
  const remember = (assetId: string, versionId: string, date?: string) => {
    const key = `${assetId}/${versionId}`
    if (!approvals.get(key)) approvals.set(key, date ?? null)
  }
  for (const asset of state.assets) {
    for (const version of asset.versions) {
      if (version.approved || version.approvedAt || asset.approvedVersionId === version.id) {
        remember(asset.id, version.id, version.approvedAt)
      }
    }
  }
  for (const shot of state.shots) {
    for (const binding of shot.bindings) remember(binding.assetId, binding.versionId)
  }
  for (const manifest of state.manifests) {
    for (const binding of manifest.shot.bindings) remember(binding.assetId, binding.versionId)
    for (const asset of manifest.assets) remember(asset.id, asset.version.id, asset.version.approvedAt)
  }
  return approvals
}

async function writeAssets(
  client: PoolClient, projectId: string, ownerId: string,
  previous: ProjectState, next: ProjectState, legacy: boolean,
) {
  const existing = new Map((legacy ? [] : previous.assets).map((asset) => [asset.id, asset]))
  const newAssets = next.assets.map((asset, index) => ({ asset, ordinal: index + 1 })).filter(({ asset }) => !existing.has(asset.id))
  // Insert identity assets before their dependent looks while retaining workspace order.
  for (const { asset, ordinal } of [...newAssets.filter(({ asset }) => asset.type !== 'look'), ...newAssets.filter(({ asset }) => asset.type === 'look')]) {
    await client.query(
      `INSERT INTO manju_domain.assets (project_id, id, kind, name, character_id, ordinal) VALUES ($1, $2, $3, $4, $5, $6)`,
      [projectId, asset.id, asset.type, asset.name, asset.characterId ?? null, ordinal],
    )
  }

  const historicalApprovals = legacy ? assetEvidence(next) : new Map<string, string | null>()
  for (const asset of next.assets) {
    const prior = existing.get(asset.id)
    if (!legacy && prior?.archivedAt !== asset.archivedAt) {
      await client.query(
        'UPDATE manju_domain.assets SET archived_at = $3 WHERE project_id = $1 AND id = $2',
        [projectId, asset.id, asset.archivedAt ?? null],
      )
    }
    const oldVersions = new Map(prior?.versions.map((version) => [version.id, version]))
    const selectionChanged = asset.approvedVersionId !== (prior?.approvedVersionId ?? null)
    for (const [index, version] of asset.versions.entries()) {
      const oldVersion = oldVersions.get(version.id)
      if (!oldVersion) {
        await client.query(
          `INSERT INTO manju_domain.asset_versions (project_id, asset_id, id, revision, description, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [projectId, asset.id, version.id, index + 1, version.description, version.createdAt],
        )
        for (const [mediaIndex, mediaId] of (version.mediaIds ?? []).entries()) {
          await client.query(
            `INSERT INTO manju_domain.asset_media_links (project_id, asset_id, asset_version_id, media_id, ordinal)
             VALUES ($1, $2, $3, $4, $5)`,
            [projectId, asset.id, version.id, mediaId, mediaIndex + 1],
          )
        }
        if (version.profile && !legacy) {
          const { type, referenceViews, holderCharacterId, ...details } = { holderCharacterId: undefined, ...version.profile }
          await client.query(`
            INSERT INTO manju_domain.asset_version_profiles (project_id, asset_id, asset_version_id, asset_type, details, holder_character_id)
            VALUES ($1, $2, $3, $4, $5, $6)
          `, [projectId, asset.id, version.id, type, details, holderCharacterId ?? null])
          for (const [index, { mediaId, view }] of referenceViews.entries()) {
            await client.query(`
              INSERT INTO manju_domain.asset_reference_views (project_id, asset_id, asset_version_id, media_id, view, ordinal)
              VALUES ($1, $2, $3, $4, $5, $6)
            `, [projectId, asset.id, version.id, mediaId, view, index + 1])
          }
        }
      }

      const legacyKey = `${asset.id}/${version.id}`
      const newApproval = legacy ? historicalApprovals.has(legacyKey)
        : !oldVersion?.approvedAt && !oldVersion?.approved
          && (Boolean(version.approvedAt) || (selectionChanged && asset.approvedVersionId === version.id))
      if (newApproval) {
        const date = legacy ? historicalApprovals.get(legacyKey) ?? null : version.approvedAt ?? new Date().toISOString()
        await client.query(
          `INSERT INTO manju_domain.asset_approvals (project_id, asset_id, asset_version_id, origin, approved_by, approved_at)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (project_id, asset_id, asset_version_id) DO NOTHING`,
          [projectId, asset.id, version.id, legacy ? 'legacy' : 'human', legacy ? null : ownerId, date],
        )
      }
    }
    if (asset.approvedVersionId && selectionChanged) {
      await client.query(
        `INSERT INTO manju_domain.asset_selections (project_id, asset_id, asset_version_id)
         VALUES ($1, $2, $3) ON CONFLICT (project_id, asset_id) DO UPDATE SET asset_version_id = EXCLUDED.asset_version_id`,
        [projectId, asset.id, asset.approvedVersionId],
      )
      if (!legacy) {
        const previouslyApproved = oldVersions.get(asset.approvedVersionId)
        await recordProjectEvent(client, projectId, ownerId, {
          action: previouslyApproved?.approvedAt || previouslyApproved?.approved ? 'asset.selection_changed' : 'asset.approved',
          subjectId: asset.approvedVersionId, facts: { assetId: asset.id },
        })
      }
    }
  }
}

async function writeShotRevision(client: PoolClient, projectId: string, shot: Shot, assets: Map<string, Asset>) {
  const id = randomUUID()
  const range = shot.sourceRange
  await client.query(
    `INSERT INTO manju_domain.shot_revisions
     (project_id, episode_id, shot_id, id, revision, script_version_id, scene_id, title, description, composition, duration_ms, aspect${range ? ', source_start, source_end' : ''})
     SELECT $1, $1, $2, $3, COALESCE(MAX(revision), 0) + 1, $4, $5, $6, $7, $8, $9, $10${range ? ', $11, $12' : ''}
     FROM manju_domain.shot_revisions WHERE project_id = $1 AND episode_id = $1 AND shot_id = $2`,
    [projectId, shot.id, id, shot.scriptVersionId, shot.sceneId, shot.title, shot.description, shot.composition, shot.seconds * 1000, shot.aspect,
      ...(range ? [range.start, range.end] : [])],
  )
  for (const [index, binding] of shot.bindings.entries()) {
    const asset = assets.get(binding.assetId)
    if (!asset) throw new Error('Shot revision references an asset outside the project state')
    const bindingDetails = [
      ...(binding.localChange ? [{ column: 'local_change', value: binding.localChange }] : []),
      ...(binding.constraints ? [{ column: 'spatial_constraints', value: binding.constraints }] : []),
    ]
    const columns = bindingDetails.map(({ column }) => `, ${column}`).join('')
    const parameters = bindingDetails.map((_, index) => `, $${index + 9}`).join('')
    await client.query(
      `INSERT INTO manju_domain.shot_asset_bindings
       (project_id, episode_id, shot_id, shot_revision_id, asset_id, asset_kind, asset_version_id, direction, ordinal${columns})
       VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8${parameters})`,
      [projectId, shot.id, id, asset.id, asset.type, binding.versionId, binding.direction, index + 1,
        ...bindingDetails.map(({ value }) => value)],
    )
  }
  return id
}

async function writeManifest(client: PoolClient, projectId: string, manifest: ShotManifest, ordinal: number, revisionId: string) {
  if (manifest.schemaVersion && (!manifest.stateSnapshot || manifest.shotRevisionId !== revisionId
    || manifest.stateSnapshot.scriptVersionId !== manifest.shot.scriptVersionId || manifest.stateSnapshot.sceneId !== manifest.shot.sceneId)) {
    throw new Error('Shot manifest has inconsistent revision or state provenance')
  }
  await client.query(
    `INSERT INTO manju_domain.generation_manifests
     (project_id, episode_id, shot_id, id, shot_revision_id, script_version_id, snapshot_version, snapshot, sha256, created_at, ordinal, state_snapshot_id)
     VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [projectId, manifest.shot.id, manifest.id, revisionId, manifest.shot.scriptVersionId, manifest.schemaVersion ?? 0,
      JSON.stringify(manifest), manifest.hash, manifest.createdAt, ordinal, manifest.stateSnapshot?.id ?? null],
  )
}

async function writeShotsAndManifests(client: PoolClient, projectId: string, previous: ProjectState, next: ProjectState, legacy: boolean) {
  const previousShots = new Map((legacy ? [] : previous.shots).map((shot) => [shot.id, shot]))
  const positions = new Map(previous.shots.map((shot, index) => [shot.id, index]))
  const shots = new Map(next.shots.map((shot) => [shot.id, shot]))
  const assets = new Map(next.assets.map((asset) => [asset.id, asset]))
  for (const [index, shot] of next.shots.entries()) {
    const old = previousShots.get(shot.id)
    if (!old) {
      const hasOrigin = !legacy && Boolean(shot.origin)
      await client.query(
        `INSERT INTO manju_domain.shots (project_id, episode_id, id, ordinal${hasOrigin ? ', origin' : ''})
         VALUES ($1, $1, $2, $3${hasOrigin ? ', $4' : ''})`,
        [projectId, shot.id, index + 1, ...(hasOrigin ? [shot.origin] : [])],
      )
    } else if (positions.get(shot.id) !== index || old.archivedAt !== shot.archivedAt) {
      await client.query(`
        UPDATE manju_domain.shots SET display_order = $3, archived_at = $4
        WHERE project_id = $1 AND episode_id = $1 AND id = $2
      `, [projectId, shot.id, index + 1, shot.archivedAt ?? null])
    }
  }

  // Backfill historical revisions before saving the currently editable shot revision.
  const storedManifestIds = new Set(legacy ? [] : previous.manifests.map((manifest) => manifest.id))
  const newManifests = next.manifests.map((manifest, index) => ({ manifest, ordinal: index + 1 }))
    .filter(({ manifest }) => !storedManifestIds.has(manifest.id))
  for (const { manifest } of newManifests) {
    if (manifest.projectId.toLowerCase() !== projectId || !shots.has(manifest.shot.id)
      || manifest.shot.scriptVersionId !== manifest.source.scriptVersionId || manifest.shot.sceneId !== manifest.source.sceneId
      || (manifest.shot.sourceRange && (
        manifest.shot.sourceRange.start !== manifest.source.start || manifest.shot.sourceRange.end !== manifest.source.end
      ))) {
      throw new Error('Generation manifest has inconsistent project or shot provenance')
    }
  }
  if (legacy) {
    for (const { manifest, ordinal } of newManifests) {
      const revisionId = await writeShotRevision(client, projectId, manifest.shot, assets)
      await writeManifest(client, projectId, manifest, ordinal, revisionId)
    }
  }

  let reviewStoryboardAgain = false
  for (const shot of next.shots) {
    const old = previousShots.get(shot.id)
    const { archivedAt: _archived, ...current } = shot
    const { archivedAt: _priorArchive, ...previousEdition } = old ?? {}
    const revised = !old || !isDeepStrictEqual(previousEdition, current)
    if (revised) await writeShotRevision(client, projectId, shot, assets)
    if (shot.scriptVersionId === next.approvedScriptId && (revised || old?.archivedAt !== shot.archivedAt)) {
      reviewStoryboardAgain = true
    }
  }
  if (!legacy && next.shortFilm && reviewStoryboardAgain) {
    await client.query(`
      DELETE FROM manju_domain.short_film_checkpoints
      WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2)
        AND stage IN ('storyboard', 'keyframes', 'videos')
    `, [projectId, next.approvedScriptId])
  }
  if (!legacy) {
    for (const { manifest, ordinal } of newManifests) {
      if (!isDeepStrictEqual(shots.get(manifest.shot.id), manifest.shot)) {
        throw new Error('Generation manifest does not match the current shot revision')
      }
      const revision = await client.query<{ id: string }>(
        `SELECT id FROM manju_domain.shot_revisions
         WHERE project_id = $1 AND episode_id = $1 AND shot_id = $2 ORDER BY revision DESC LIMIT 1`,
        [projectId, manifest.shot.id],
      )
      if (!revision.rows[0]) throw new Error('Generation manifest could not locate its shot revision')
      await writeManifest(client, projectId, manifest, ordinal, revision.rows[0].id)
    }
  }
}

export async function writeProjectState(
  client: PoolClient, projectId: string, ownerId: string,
  previous: ProjectState, next: ProjectState, legacy: boolean,
): Promise<void> {
  const id = projectId.toLowerCase()
  await writeScripts(client, id, ownerId, previous, next, legacy)
  await writeMedia(client, id, previous, next, legacy)
  await writeAssets(client, id, ownerId, previous, next, legacy)
  if (!legacy && !isDeepStrictEqual(previous.defaultStyle, next.defaultStyle)) {
    if (next.defaultStyle) {
      await client.query(`
        INSERT INTO manju_domain.project_style_selections (project_id, asset_id, asset_version_id)
        VALUES ($1, $2, $3) ON CONFLICT (project_id)
        DO UPDATE SET asset_id = EXCLUDED.asset_id, asset_version_id = EXCLUDED.asset_version_id
      `, [id, next.defaultStyle.assetId, next.defaultStyle.versionId])
    } else {
      await client.query('DELETE FROM manju_domain.project_style_selections WHERE project_id = $1', [id])
    }
  }
  await writeShotsAndManifests(client, id, previous, next, legacy)
}
