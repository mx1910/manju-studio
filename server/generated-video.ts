import { createHash, randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'

export const maxGeneratedVideoBytes = 16 * 1024 * 1024

// The caller holds the project row lock and records the candidate in the same transaction.
export async function saveGeneratedVideo(client: PoolClient, projectId: string, bytes: Buffer): Promise<string> {
  if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > maxGeneratedVideoBytes
    || bytes.toString('ascii', 4, 8) !== 'ftyp' || bytes.readUInt32BE(0) < 16 || bytes.readUInt32BE(0) > bytes.length) {
    throw new Error('Generated video must be a bounded MP4.')
  }
  const id = randomUUID()
  const objectKey = `public.generated_video_files/${projectId}/${id}`
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await client.query(`
    INSERT INTO manju_domain.media_files
      (project_id, id, ordinal, kind, filename, object_key, mime_type, size_bytes, sha256)
    SELECT $1, $2, COALESCE(max(ordinal), 0) + 1, 'video', 'shot-video.mp4', $3, 'video/mp4', $4, $5
    FROM manju_domain.media_files WHERE project_id = $1
  `, [projectId, id, objectKey, bytes.length, sha256])
  await client.query(
    'INSERT INTO public.generated_video_files (project_id, id, content) VALUES ($1, $2, $3)',
    [projectId, id, bytes],
  )
  return id
}

type ByteRange = { start: number; end: number }

function readRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | undefined {
  const value = header?.trim()
  if (!value || !/^bytes=/i.test(value) || value.includes(',')) return undefined
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value)
  if (!match || (!match[1] && !match[2])) return 'unsatisfiable'
  if (!match[1]) {
    const suffix = Number(match[2])
    return suffix > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : 'unsatisfiable'
  }
  const start = Number(match[1])
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return start < size && start <= end ? { start, end } : 'unsatisfiable'
}

const uuid = z.uuid().transform(value => value.toLowerCase())
const params = z.object({ id: uuid, mediaId: uuid })
const ownedVideo = `
  FROM public.generated_video_files video
  JOIN public.projects project ON project.id = video.project_id AND project.owner_id = $3
  JOIN manju_domain.media_files media ON (media.project_id, media.id, media.kind) = (video.project_id, video.id, video.kind)
  WHERE (video.project_id, video.id) = ($1, $2)`

export const generatedVideoRouter = Router({ mergeParams: true })

generatedVideoRouter.get('/:mediaId', async (req, res) => {
  const parsed = params.safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个视频。')
  const { id: accountId } = res.locals.user as User
  const scope = [parsed.data.id, parsed.data.mediaId, accountId]
  const { rows: [video] } = await pool.query<{ size: number }>(
    `SELECT media.size_bytes::integer AS size ${ownedVideo}`, scope,
  )
  if (!video) throw new HttpError(404, '找不到这个视频。')

  const range = req.method === 'GET' && !req.get('If-Range') ? readRange(req.get('Range'), video.size) : undefined
  const headers = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Type': 'video/mp4',
  }
  if (range === 'unsatisfiable') {
    res.set({ ...headers, 'Content-Range': `bytes */${video.size}` }).status(416).end()
    return
  }
  const start = range?.start ?? 0
  const length = (range?.end ?? video.size - 1) - start + 1
  const responseHeaders = {
    ...headers,
    'Content-Length': String(length),
    ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${video.size}` } : {}),
  }
  if (req.method === 'HEAD') {
    res.set(responseHeaders).status(200).end()
    return
  }
  const { rows: [bytes] } = await pool.query<{ content: Buffer }>(
    `SELECT substring(video.content FROM $4::integer FOR $5::integer) AS content ${ownedVideo}`,
    [...scope, start + 1, length],
  )
  if (!bytes) throw new HttpError(404, '找不到这个视频。')
  if (bytes.content.length !== length) throw new HttpError(500, '视频数据暂不可用。')
  res.set(responseHeaders).status(range ? 206 : 200).end(bytes.content)
})
