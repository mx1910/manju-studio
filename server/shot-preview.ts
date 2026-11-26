import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Shot, ShotPreview } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'

const MAX_REVISIONS = 20
const dimensions = { '9:16': [540, 960], '16:9': [960, 540], '1:1': [640, 640] } as const
const palettes = [
  { background: '#192a3d', accent: '#83c4f9', base: '#284761', glow: '#496b89' },
  { background: '#34283b', accent: '#f3b7d0', base: '#573a51', glow: '#80566d' },
  { background: '#223b35', accent: '#9ae1c1', base: '#2f5549', glow: '#48796a' },
  { background: '#463023', accent: '#f9c490', base: '#6b4a35', glow: '#94684f' },
  { background: '#282741', accent: '#cbc4ff', base: '#413c62', glow: '#625782' },
] as const

function xmlText(text: string, maxLength: number): string {
  const characters = Array.from(text.replace(/[\u0000-\u001F\uFFFE\uFFFF]/gu, ' ').trim())
  const shortened = characters.length > maxLength ? characters.slice(0, maxLength - 1).join('') + '…' : characters.join('')
  return shortened.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function renderPreview(shot: Shot, ordinal: number, revision: number): Buffer {
  const [width, height] = dimensions[shot.aspect]
  const { background, accent, base, glow } = palettes[(ordinal + revision - 2) % palettes.length]
  const number = String(ordinal).padStart(2, '0')
  const centerX = Math.round(width / 2)
  const centerY = Math.round(height * 0.51)
  const radius = Math.round(Math.min(width, height) * 0.23)
  const title = xmlText(shot.title, Math.floor((width - 96) / 30))
  const label = xmlText(shot.composition || shot.description, Math.floor((width - 96) / 19))
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <title>镜头 ${number} 本地占位图 v${revision}</title>
  <rect width="${width}" height="${height}" fill="${background}"/>
  <rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="20" fill="none" stroke="${glow}" stroke-width="2"/>
  <circle cx="${centerX}" cy="${centerY}" r="${radius}" fill="${base}"/>
  <circle cx="${centerX}" cy="${centerY}" r="${radius - 14}" fill="none" stroke="${glow}" stroke-width="2"/>
  <path d="M ${centerX - radius - 24} ${centerY} H ${centerX - radius + 12} M ${centerX + radius - 12} ${centerY} H ${centerX + radius + 24}" stroke="${accent}" stroke-width="2" opacity=".65"/>
  <g font-family="system-ui, sans-serif" text-anchor="middle">
    <text x="${centerX}" y="72" fill="${accent}" font-size="19">本地占位图 · v${revision}</text>
    <text x="${centerX}" y="112" fill="#ffffff" font-size="30" font-weight="600">${title}</text>
    <text x="${centerX}" y="${centerY - 36}" fill="${accent}" font-size="18">镜头</text>
    <text x="${centerX}" y="${centerY + 57}" fill="#ffffff" font-size="94" font-weight="700">${number}</text>
    <text x="${centerX}" y="${height - 86}" fill="#ffffff" font-size="19">${label}</text>
    <text x="${centerX}" y="${height - 52}" fill="${accent}" font-size="17">${shot.aspect} · ${shot.seconds} 秒</text>
  </g>
</svg>`
  return Buffer.from(svg, 'utf8')
}

export async function saveShotPreview(
  client: PoolClient,
  projectId: string,
  previews: ShotPreview[],
  taskId: string,
  shot: Shot,
  ordinal: number,
): Promise<boolean> {
  const existing = previews.find((item) => item.id === taskId)
  if (existing) {
    if (existing.shotId !== shot.id) throw new HttpError(409, '此任务已用于另一个镜头。')
    return false
  }

  const latest = previews.reduce((highest, item) => item.shotId === shot.id ? Math.max(highest, item.revision) : highest, 0)
  if (latest >= MAX_REVISIONS) throw new HttpError(409, `此镜头已保存 ${MAX_REVISIONS} 个占位版本。`)
  const revision = latest + 1
  const content = renderPreview(shot, ordinal, revision)
  const metadata: ShotPreview = {
    id: taskId,
    shotId: shot.id,
    revision,
    createdAt: new Date().toISOString(),
    sha256: createHash('sha256').update(content).digest('hex'),
  }
  await client.query(
    `INSERT INTO public.shot_previews (project_id, id, shot_id, revision, content, created_at, sha256, ordinal)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [projectId, metadata.id, metadata.shotId, metadata.revision, content, metadata.createdAt, metadata.sha256, previews.length + 1],
  )
  previews.push(metadata)
  return true
}

export async function findShotPreview(projectId: string, ownerId: string, shotId: string, previewId: string) {
  const { rows } = await pool.query<{ content: Buffer }>(
    `SELECT preview.content FROM shot_previews preview
     INNER JOIN projects project ON project.id = preview.project_id
     WHERE preview.project_id = $1 AND project.owner_id = $2 AND preview.shot_id = $3 AND preview.id = $4`,
    [projectId, ownerId, shotId, previewId],
  )
  return rows[0]?.content
}
