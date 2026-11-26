import type { PoolClient } from 'pg'
import type { ProjectMedia, ShotGenerationReference, ShotManifest } from '../shared/domain.ts'
import { HttpError } from './http.ts'

type PinnedReference = NonNullable<ShotManifest['referenceMedia']>[number]
type MediaRecord = { id: string; mime_type: ProjectMedia['mime']; size_bytes: string; sha256: string }

function staleReferences() {
  return new HttpError(409, '生产清单的参考素材无法核对，请检查资产绑定后重新创建清单。')
}

export async function readGenerationReferences(
  database: Pick<PoolClient, 'query'>, manifest: ShotManifest, pins: PinnedReference[],
): Promise<ShotGenerationReference[]> {
  const references = new Map<string, ShotGenerationReference>(
    pins.map((pin) => [pin.mediaId, { ...pin, filename: '', uses: [] }]),
  )
  if (references.size !== pins.length) throw staleReferences()

  for (const asset of manifest.assets) {
    const media = asset.media ?? []
    const declaredIds = asset.version.mediaIds ?? []
    const declaredViews = asset.version.profile?.referenceViews ?? []
    const mediaById = new Map(media.map((image) => [image.id, image]))
    const mediaIds = new Set(declaredIds)
    const views = new Map(declaredViews.map(({ mediaId, view }) => [mediaId, view]))
    if (mediaById.size !== media.length || mediaIds.size !== declaredIds.length || views.size !== declaredViews.length
      || mediaById.size !== mediaIds.size || [...views.keys()].some((mediaId) => !mediaIds.has(mediaId))) throw staleReferences()

    for (const mediaId of mediaIds) {
      const image = mediaById.get(mediaId)
      const reference = references.get(mediaId)
      if (!image || !reference || reference.mime !== image.mime || reference.size !== image.size) throw staleReferences()
      if (reference.uses.length && reference.filename !== image.filename) throw staleReferences()

      reference.filename = image.filename
      const view = views.get(mediaId)
      reference.uses.push({
        assetId: asset.id, assetVersionId: asset.version.id, assetName: asset.name, assetType: asset.type,
        ...(view ? { view } : {}),
      })
    }
  }

  if (!references.size) return []
  const { rows } = await database.query<MediaRecord>(`
    SELECT id, mime_type, size_bytes, sha256
    FROM manju_domain.media_files
    WHERE project_id = $1 AND kind = 'image' AND id = ANY($2::uuid[])
  `, [manifest.projectId, [...references.keys()]])
  const records = new Map(rows.map((record) => [record.id, record]))

  for (const reference of references.values()) {
    const record = records.get(reference.mediaId)
    if (!reference.uses.length || !record || record.sha256 !== reference.sha256
      || record.mime_type !== reference.mime || Number(record.size_bytes) !== reference.size) throw staleReferences()
  }
  return [...references.values()]
}
