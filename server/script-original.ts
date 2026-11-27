import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { PoolClient } from 'pg'
import { scriptImportByteLimit } from '../shared/domain.ts'
import { pool } from './db.ts'

export const MAX_SCRIPT_FILE_BYTES = scriptImportByteLimit

export async function saveScriptOriginal(client: PoolClient, projectId: string, filename: string, content: Buffer) {
  const id = randomUUID()
  const mime = extname(filename).toLowerCase() === '.docx'
    ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    : 'text/plain'
  const { rows: [file] } = await client.query<{ id: string; size: number; sha256: string }>(`
    WITH media AS (
      INSERT INTO manju_domain.media_files (project_id, id, ordinal, kind, object_key, filename, mime_type, size_bytes, sha256)
      SELECT $1, $2, COALESCE(max(ordinal), 0) + 1, 'document', $3, $4, $5,
             octet_length($6::bytea), encode(sha256($6::bytea), 'hex')
      FROM manju_domain.media_files WHERE project_id = $1
      RETURNING id, project_id, size_bytes::integer AS size, sha256
    ), original AS (
      INSERT INTO public.script_import_files (project_id, id, content)
      SELECT project_id, id, $6 FROM media RETURNING id
    )
    SELECT media.id, media.size, media.sha256 FROM media JOIN original USING (id)
  `, [projectId, id, `public.script_import_files/${projectId.toLowerCase()}/${id}`, filename, mime, content])
  return file
}

export async function findScriptOriginal(projectId: string, ownerId: string) {
  const { rows: [file] } = await pool.query<{ content: Buffer; filename: string }>(`
    SELECT file.content, media.filename
    FROM public.projects project
    JOIN LATERAL (
      SELECT original_file_id
      FROM manju_domain.scripts
      WHERE project_id = project.id AND episode_id = project.id
      ORDER BY created_at, id
      LIMIT 1
    ) script ON true
    JOIN public.script_import_files file ON (file.project_id, file.id) = (project.id, script.original_file_id)
    JOIN manju_domain.media_files media ON (media.project_id, media.id) = (file.project_id, file.id)
    WHERE project.id = $1 AND project.owner_id = $2
  `, [projectId, ownerId])
  return file
}
