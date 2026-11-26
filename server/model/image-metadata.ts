import type { PoolClient } from 'pg'
import type { ProjectMedia } from '../../shared/domain.ts'

export async function recordImageMetadata(client: PoolClient, projectId: string, image: ProjectMedia): Promise<void> {
  const objectKey = `public.project_media/${projectId}/${image.id}`
  const result = await client.query(
    `INSERT INTO manju_domain.media_files
     (project_id, id, kind, object_key, filename, mime_type, size_bytes, sha256, created_at, ordinal)
     SELECT project_id, id, 'image', $3, $4, mime, octet_length(content), encode(sha256(content), 'hex'), $5,
            (SELECT COALESCE(max(ordinal), 0) + 1 FROM manju_domain.media_files WHERE project_id = $1)
     FROM public.project_media
     WHERE project_id = $1 AND id = $2 AND mime = $6 AND octet_length(content) = $7`,
    [projectId, image.id, objectKey, image.filename, image.createdAt, image.mime, image.size],
  )
  if (result.rowCount !== 1) throw new Error('Project media bytes do not match the registered image')
}
