import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { Asset, AssetVersion, ProjectMedia, User } from '../shared/domain.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { mediaStorage } from './media-storage.ts'
import { readProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'

const episodeParams = z.object({ id: z.uuid(), ordinal: z.string().regex(/^[1-9]\d{0,3}$/u).transform(Number) })
const requestBody = z.strictObject({ assetIds: z.array(z.uuid()).min(1) })
const imageLimit = 60
const imageSizeLimit = 100 * 1024 * 1024

async function copyReferenceImages(client: PoolClient, sourceId: string, targetId: string, images: ProjectMedia[]) {
  if (!images.length) return
  const imageIds = images.map(({ id }) => id)
  const copied = await client.query(`
    INSERT INTO public.project_media (project_id, id, mime, content)
    SELECT $2, image.id, image.mime, image.content
    FROM public.project_media image
    JOIN manju_domain.media_files file ON (file.project_id, file.id) = (image.project_id, image.id)
    WHERE image.project_id = $1 AND image.id = ANY($3::uuid[]) AND file.kind = 'image'
      AND file.sha256 = encode(sha256(image.content), 'hex')
  `, [sourceId, targetId, imageIds])
  if (copied.rowCount !== images.length) throw new HttpError(409, '部分共享参考图暂时无法读取。请检查剧集资产后重试。')
  if (mediaStorage) {
    await client.query(`
      INSERT INTO public.project_media_transfers (project_id, media_id, target_id, object_key)
      SELECT $1, id, $2, 'projects/' || $1::uuid::text || '/references/' || id::text
      FROM unnest($3::uuid[]) AS images(id)
    `, [targetId, mediaStorage.targetId, imageIds])
  }
}

type SelectedAsset = { asset: Asset; version: AssetVersion }

function approvedVersions(assets: Asset[]) {
  const selected = new Map<string, SelectedAsset>()
  for (const asset of assets) {
    if (asset.archivedAt || !asset.approvedVersionId) continue
    const version = asset.versions.find(version => version.id === asset.approvedVersionId && (version.approvedAt || version.approved))
    if (version) selected.set(asset.id, { asset, version })
  }
  return selected
}

async function importAssets(client: PoolClient, seriesId: string, episodeId: string, ownerId: string, assetIds: string[]) {
  const source = await readProjectState(client, seriesId)
  const target = await readProjectState(client, episodeId)
  const selected = approvedVersions(source.assets)
  const episodeAssets = new Map(target.assets.map(asset => [asset.id, asset]))
  const eligible = new Map<string, SelectedAsset>()

  for (const id of assetIds) {
    const entry = selected.get(id)
    if (!entry) throw new HttpError(409, '请选择剧集资产库中未归档的正式版本。')
    eligible.set(id, entry)
    const profile = entry.version.profile
    const relatedId = entry.asset.characterId ?? (profile?.type === 'prop' ? profile.holderCharacterId : undefined)
    if (relatedId) {
      const local = episodeAssets.get(relatedId)
      if (local?.archivedAt) throw new HttpError(409, '请先在本集资产库恢复已归档的关联角色。')
      if (!local) {
        const related = selected.get(relatedId)
        if (!related) throw new HttpError(409, '请先为关联角色确认剧集资产版本。')
        eligible.set(relatedId, related)
      }
    }
  }

  const additions: Asset[] = []
  const changes = new Map<string, Asset>()
  const mediaIds = new Set<string>()
  for (const { asset, version } of eligible.values()) {
    const existing = episodeAssets.get(asset.id)
    if (existing?.archivedAt) throw new HttpError(409, '请先在本集资产库恢复已归档的共享资产。')
    if (existing?.versions.some(local => local.id === version.id)) continue
    const updated = { ...asset, versions: [...(existing?.versions ?? []), version], approvedVersionId: version.id }
    if (existing) changes.set(asset.id, updated)
    else additions.push(updated)
    for (const id of version.mediaIds ?? []) mediaIds.add(id)
    for (const { mediaId } of version.profile?.referenceViews ?? []) mediaIds.add(mediaId)
  }

  const importedVersions = additions.length + changes.size
  if (!importedVersions) return { importedAssets: 0, importedVersions: 0 }
  for (const { id } of target.media) mediaIds.delete(id)
  const images = source.media.filter(image => mediaIds.has(image.id))
  if (images.length !== mediaIds.size) throw new HttpError(409, '部分共享资产的参考图已经不可用。')
  const media = [...target.media, ...images]
  if (images.length && (media.length > imageLimit || media.reduce((total, image) => total + image.size, 0) > imageSizeLimit)) {
    throw new HttpError(409, '本集的参考图达到上限。请减少本次选用的共享资产。')
  }

  await copyReferenceImages(client, seriesId, episodeId, images)
  const assets = [...target.assets.map(asset => changes.get(asset.id) ?? asset), ...additions]
  await writeProjectState(client, episodeId, ownerId, target, { ...target, assets, media }, false)
  await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [episodeId])
  return { importedAssets: additions.length, importedVersions }
}

export const seriesAssetsRouter = Router()

seriesAssetsRouter.post('/:id/episodes/:ordinal/shared-assets', async (req, res) => {
  const { id, ordinal } = episodeParams.parse(req.params)
  const { assetIds } = requestBody.parse(req.body)
  const ownerId = (res.locals.user as User).id
  const result = await transaction(async client => {
    const { rows: [parent] } = await client.query<{ archived_at: Date | null }>(`
      SELECT parent.archived_at
      FROM manju_domain.drama_series series
      JOIN public.projects parent ON parent.id = series.series_id AND parent.owner_id = series.owner_id
      WHERE series.series_id = $1 AND series.owner_id = $2
      FOR SHARE OF parent
    `, [id, ownerId])
    if (!parent) throw new HttpError(404, '找不到这部短剧。')
    if (parent.archived_at) throw new HttpError(409, '请先恢复已归档的短剧。')
    const { rows: [series] } = await client.query<{ confirmed_at: Date | null }>(
      'SELECT confirmed_at FROM manju_domain.drama_series WHERE series_id = $1', [id],
    )
    if (!series.confirmed_at) throw new HttpError(409, '请先确认总纲，再选用共享资产。')
    const { rows: [episode] } = await client.query<{ id: string; archived_at: Date | null }>(`
      SELECT child.id, child.archived_at
      FROM manju_domain.drama_series_episodes episode
      JOIN public.projects child ON child.id = episode.project_id AND child.owner_id = $3
      WHERE episode.series_id = $1 AND episode.ordinal = $2
      FOR UPDATE OF child
    `, [id, ordinal, ownerId])
    if (!episode) throw new HttpError(404, '找不到这一集。')
    if (episode.archived_at) throw new HttpError(409, '请先恢复已归档的单集。')
    return importAssets(client, id.toLowerCase(), episode.id, ownerId, assetIds.map(id => id.toLowerCase()))
  })
  res.json(result)
})
