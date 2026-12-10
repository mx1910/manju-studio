import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ManifestCompileInput, ProjectMedia, ScriptVersion, ShotManifest, StoryEvent } from '../shared/domain.ts'
import { deriveSceneWorldState } from '../shared/world-state.ts'
import { canonicalJson } from './canonical-json.ts'
import { HttpError } from './http.ts'
import { persistStorySnapshot } from './story-world.ts'
import { pinApprovedVideoSource } from './video-source.ts'

export const manifestCompileInput = z.strictObject({
  kind: z.enum(['image', 'video']).optional(),
  seed: z.number().int().min(0).max(0xffff_ffff).optional(),
  useApprovedImage: z.boolean().optional(),
}).refine(input => !input.useApprovedImage || input.kind === 'video')

type ExistingManifest = Omit<ShotManifest, 'id' | 'hash' | 'createdAt'>
type Baseline = Pick<ShotManifest, 'projectId' | 'shot' | 'source' | 'assets' | 'projectStyle' | 'creativeIntent' | 'shotDirection'>
type Reference = NonNullable<ShotManifest['referenceMedia']>[number]

function contentOf({ id: _id, hash: _hash, createdAt: _createdAt, ...content }: ShotManifest): ExistingManifest {
  return content
}

export function verifyShotManifestHash(manifest: ShotManifest, expectedHash: string): boolean {
  return manifest.hash === expectedHash && createHash('sha256').update(canonicalJson(contentOf(manifest))).digest('hex') === expectedHash
}

async function referenceMedia(client: PoolClient, baseline: Baseline): Promise<Reference[]> {
  const ids = [...new Set(baseline.assets.flatMap((asset) => asset.media?.map(({ id }) => id) ?? []))]
  if (!ids.length) return []
  const { rows } = await client.query<{ id: string; mime_type: ProjectMedia['mime']; size_bytes: string; sha256: string }>(`
    SELECT id, mime_type, size_bytes, sha256
    FROM manju_domain.media_files WHERE project_id = $1 AND id = ANY($2::uuid[]) AND kind = 'image'
  `, [baseline.projectId, ids])
  const byId = new Map(rows.map((entry) => [entry.id, entry]))
  return ids.map((mediaId) => {
    const media = byId.get(mediaId)
    if (!media) throw new HttpError(422, '生产清单中的参考图缺少可校验的媒体记录。')
    return { mediaId, sha256: media.sha256, mime: media.mime_type, size: Number(media.size_bytes) }
  })
}

export async function compileShotManifest(
  client: PoolClient, baseline: Baseline, version: ScriptVersion, events: StoryEvent[],
  previous: ShotManifest[], input: ManifestCompileInput & { purpose?: 'standalone'; requireCurrentSource?: boolean },
): Promise<ShotManifest | null> {
  const { projectId, shot, source, assets } = baseline
  const sceneId = source.sceneId
  const existing = previous.filter(({ shot: previousShot }) => previousShot.id === shot.id)
  if (input.kind === undefined && input.seed === undefined) {
    const legacy = canonicalJson(baseline)
    if (!existing.some(({ schemaVersion }) => schemaVersion === 1)
      && existing.some((manifest) => !manifest.schemaVersion && canonicalJson(contentOf(manifest)) === legacy)
      && !deriveSceneWorldState(version, sceneId, events).appliedSequences.length) return null
  }

  const { rows: [revision] } = await client.query<{ id: string }>(`
    SELECT id FROM manju_domain.shot_revisions
    WHERE (project_id, episode_id, shot_id, script_version_id) = ($1, $1, $2, $3)
    ORDER BY revision DESC LIMIT 1
  `, [projectId, shot.id, version.id])
  if (!revision) throw new HttpError(409, '镜头修订未保存，请刷新后重试。')

  const stateSnapshot = await persistStorySnapshot(client, projectId, version, sceneId, events)
  const sourceImage = input.kind === 'video' && input.useApprovedImage
    ? await pinApprovedVideoSource(client, projectId, shot.id, input.requireCurrentSource ? revision.id : undefined) : undefined
  const snapshot: ExistingManifest = {
    ...baseline,
    schemaVersion: 1,
    episodeId: projectId,
    shotRevisionId: revision.id,
    stateSnapshot,
    referenceMedia: await referenceMedia(client, baseline),
    generation: {
      kind: input.kind ?? 'image',
      ...(input.purpose ? { purpose: input.purpose } : {}),
      parameters: {
        aspect: shot.aspect,
        durationSeconds: shot.seconds,
        ...(input.seed === undefined ? {} : { seed: input.seed }),
      },
      scope: {
        mode: 'full_shot', shotId: shot.id,
        lockedAssetIds: assets.filter(({ localChange }) => localChange !== 'allowed').map(({ id }) => id),
        changeableAssetIds: assets.filter(({ localChange }) => localChange === 'allowed').map(({ id }) => id),
      },
      ...(sourceImage ? { sourceImage } : {}),
    },
  }
  const canonical = canonicalJson(snapshot)
  const hash = createHash('sha256').update(canonical).digest('hex')
  if (existing.some((manifest) => manifest.hash === hash || canonicalJson(contentOf(manifest)) === canonical)) return null
  return { ...snapshot, hash, id: randomUUID(), createdAt: new Date().toISOString() }
}
