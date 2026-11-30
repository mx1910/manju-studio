import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { ProjectStarterMode, ScriptScene, Shot, SourceScript } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'
import { prepareIdeaStarter } from './script-drafts.ts'
import { buildScriptVersion } from './script.ts'

export type ProjectStarter = { mode: ProjectStarterMode; prompt: string; requestId: string }

export async function readProjectStarter(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{ mode: ProjectStarterMode; shot_id: string | null }>(
    'SELECT mode, shot_id FROM manju_domain.project_starters WHERE project_id = $1', [projectId],
  )
  return rows.at(0)
}

export async function reserveProjectStarter(client: PoolClient, accountId: string, starter: ProjectStarter) {
  const projectId = randomUUID()
  const shotId = starter.mode === 'agent' ? null : randomUUID()
  const hash = createHash('sha256').update(JSON.stringify([starter.mode, starter.prompt])).digest('hex')
  const reserved = await client.query(`
    INSERT INTO manju_domain.project_starters (project_id, account_id, request_id, mode, request_hash, episode_id, shot_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (account_id, request_id) DO NOTHING
  `, [projectId, accountId, starter.requestId, starter.mode, hash, shotId ? projectId : null, shotId])
  if (reserved.rowCount) return { projectId, shotId, reused: false } as const

  const { rows: [existing] } = await client.query<{ project_id: string; request_hash: string }>(`
    SELECT project_id, request_hash FROM manju_domain.project_starters WHERE account_id = $1 AND request_id = $2
  `, [accountId, starter.requestId])
  if (existing?.request_hash !== hash) throw new HttpError(409, '这次创作请求已用于其他内容，请重新提交。')
  return { projectId: existing.project_id, reused: true } as const
}

export async function seedProjectStarter(client: PoolClient, projectId: string, accountId: string, starter: ProjectStarter, shotId: string | null) {
  if (starter.mode === 'agent') {
    await prepareIdeaStarter(client, projectId, accountId, starter.prompt)
    return
  }
  if (!shotId) throw new Error('Media starter did not reserve a shot id')

  const previous = await readProjectState(client, projectId)
  const { prompt } = starter
  const source: SourceScript = { id: randomUUID(), mode: 'import', text: prompt, createdAt: new Date().toISOString() }
  const title = starter.mode === 'image' ? '图片生成' : '视频生成'
  const scene: ScriptScene = {
    id: randomUUID(), title, location: '', text: prompt, start: 0, end: prompt.length, characters: [],
  }
  const version = { ...buildScriptVersion(source, 'parsed'), scenes: [scene] }
  const shot: Shot = {
    id: shotId, scriptVersionId: version.id, sceneId: scene.id, origin: 'manual', sourceRange: { start: 0, end: prompt.length },
    title, description: prompt, composition: '', aspect: '9:16', seconds: 4, bindings: [],
  }
  await writeProjectState(client, projectId, accountId, previous, {
    ...previous, source, versions: [version], approvedScriptId: version.id, shots: [shot],
  }, false)
}
