import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ProjectMedia } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { mediaStorage, storageStatus } from './media-storage.ts'
import { recordImageMetadata } from './model/image-metadata.ts'

export const MAX_MEDIA_SIZE = 5 * 1024 * 1024
export const MAX_ASSET_REFERENCES = 12
const MAX_PROJECT_MEDIA = 60
const MAX_PROJECT_MEDIA_SIZE = 100 * 1024 * 1024
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
let lastReadWarning = 0

interface SavedImage {
  metadata: ProjectMedia
  content: Buffer
}

function imageMime(content: Buffer): ProjectMedia['mime'] | undefined {
  if (content.length >= 33 && content.subarray(0, 8).equals(PNG_SIGNATURE)
    && content.readUInt32BE(8) === 13 && content.toString('latin1', 12, 16) === 'IHDR'
    && content.readUInt32BE(16) > 0 && content.readUInt32BE(20) > 0) return 'image/png'

  if (content.length >= 10 && content[0] === 0xff && content[1] === 0xd8 && content[2] === 0xff) return 'image/jpeg'

  if (content.length >= 20 && content.toString('latin1', 0, 4) === 'RIFF' && content.toString('latin1', 8, 12) === 'WEBP'
    && content.readUInt32LE(4) === content.length - 8 && ['VP8 ', 'VP8L', 'VP8X'].includes(content.toString('latin1', 12, 16))) {
    const size = content.readUInt32LE(16)
    if (size && 20 + size + (size % 2) <= content.length) return 'image/webp'
  }
}

export function prepareImage(filename: string, content: unknown): SavedImage {
  if (!Buffer.isBuffer(content) || !content.length) throw new HttpError(400, '请选择要上传的参考图片。')
  if (content.length > MAX_MEDIA_SIZE) throw new HttpError(413, '参考图片最大 5 MiB。')
  const mime = imageMime(content)
  if (!mime) throw new HttpError(415, '请选择有效的 PNG、JPEG 或 WebP 图片。')
  return {
    metadata: { id: randomUUID(), filename, mime, size: content.length, createdAt: new Date().toISOString() },
    content,
  }
}

async function storeImageBytes(client: PoolClient, projectId: string, image: SavedImage) {
  await client.query(
    'INSERT INTO project_media (project_id, id, mime, content) VALUES ($1, $2, $3, $4)',
    [projectId, image.metadata.id, image.metadata.mime, image.content],
  )
  if (mediaStorage) {
    const id = image.metadata.id
    await client.query(
      `INSERT INTO public.project_media_transfers (project_id, media_id, target_id, object_key)
       VALUES ($1, $2, $3, $4)`,
      [projectId, id, mediaStorage.targetId, `projects/${projectId.toLowerCase()}/references/${id}`],
    )
  }
}

export async function saveImage(client: PoolClient, projectId: string, images: ProjectMedia[], image: SavedImage) {
  const totalSize = images.reduce((total, item) => total + item.size, image.metadata.size)
  if (images.length >= MAX_PROJECT_MEDIA || totalSize > MAX_PROJECT_MEDIA_SIZE) {
    throw new HttpError(409, `此项目已达到参考图片上限（${MAX_PROJECT_MEDIA} 张或 100 MiB）。`)
  }
  await storeImageBytes(client, projectId, image)
  images.push(image.metadata)
}

// The caller holds the project row lock and writes the candidate in this transaction.
export async function saveGeneratedImage(client: PoolClient, projectId: string, image: SavedImage): Promise<void> {
  await storeImageBytes(client, projectId, image)
  await recordImageMetadata(client, projectId, image.metadata)
}

export async function enqueueExistingImages() {
  if (!mediaStorage) return
  await pool.query(
    `INSERT INTO public.project_media_transfers (project_id, media_id, target_id, object_key)
     SELECT media.project_id, media.id, $1, 'projects/' || media.project_id || '/references/' || media.id
       FROM public.project_media media
       JOIN manju_domain.media_files metadata ON metadata.project_id = media.project_id AND metadata.id = media.id
     ON CONFLICT (project_id, media_id, target_id) DO NOTHING`,
    [mediaStorage.targetId],
  )
}

export function referenceImages(images: ProjectMedia[], mediaIds?: string[]): ProjectMedia[] | undefined {
  if (!mediaIds?.length) return undefined
  if (new Set(mediaIds).size !== mediaIds.length) throw new HttpError(422, '同一资产版本不能重复引用参考图片。')
  return mediaIds.map((id) => {
    const image = images.find((item) => item.id === id)
    if (!image) throw new HttpError(422, '资产版本只能引用此项目内的参考图片。')
    return image
  })
}

export async function findImage(projectId: string, ownerId: string, imageId: string) {
  type StoredImage = { content: Buffer; mime: ProjectMedia['mime'] }
  const scoped = [projectId, ownerId, imageId]
  if (mediaStorage) {
    const { rows: [remote] } = await pool.query<{ object_key: string; attempts: number; size_bytes: string; sha256: string; mime: ProjectMedia['mime'] }>(
      `SELECT transfer.object_key, transfer.attempts, metadata.size_bytes, metadata.sha256, media.mime
         FROM public.project_media media
         JOIN public.projects project ON project.id = media.project_id
         JOIN manju_domain.media_files metadata ON metadata.project_id = media.project_id AND metadata.id = media.id
         JOIN public.project_media_transfers transfer ON transfer.project_id = media.project_id AND transfer.media_id = media.id
        WHERE media.project_id = $1 AND project.owner_id = $2 AND media.id = $3
          AND transfer.target_id = $4 AND transfer.status = 'stored'`,
      [...scoped, mediaStorage.targetId],
    )
    if (remote) {
      try {
        const content = await mediaStorage.get(remote.object_key, Number(remote.size_bytes), remote.sha256)
        return { content, mime: remote.mime }
      } catch (error) {
        if (Date.now() - lastReadWarning > 60_000) {
          lastReadWarning = Date.now()
          console.warn('私有媒体暂时从数据库副本读取。')
        }
        if (storageStatus(error) === 404) {
          await pool.query(
            `UPDATE public.project_media_transfers SET status = 'pending', stored_at = NULL, next_attempt_at = now()
              WHERE project_id = $1 AND media_id = $2 AND target_id = $3 AND status = 'stored' AND attempts = $4`,
            [projectId, imageId, mediaStorage.targetId, remote.attempts],
          ).catch(() => {})
        }
      }
    }
  }
  const { rows } = await pool.query<StoredImage>(
    `SELECT media.content, media.mime FROM public.project_media media
     INNER JOIN public.projects project ON project.id = media.project_id
     WHERE media.project_id = $1 AND project.owner_id = $2 AND media.id = $3`,
    scoped,
  )
  return rows[0]
}
