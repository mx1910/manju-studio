import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { CanvasProductionItem, DirectorCanvasBoard, DirectorCanvasNode, User } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { canonicalJson } from './canonical-json.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const coordinate = z.number().min(-1_000_000).max(1_000_000)
const point = { x: coordinate, y: coordinate }
const nodeFields = { id: uuid, ...point }
const viewport = z.strictObject({ ...point, zoom: z.number().min(0.1).max(4) })
const node = z.discriminatedUnion('kind', [
  z.strictObject({ ...nodeFields, kind: z.literal('shot'), shotId: uuid }),
  z.strictObject({ ...nodeFields, kind: z.literal('asset'), assetId: uuid, versionId: uuid }),
  z.strictObject({
    ...nodeFields, kind: z.literal('note'),
    text: z.string().max(1000).refine((value) => Boolean(value.trim()) && !/[\0\uD800-\uDFFF]/u.test(value)),
  }),
])
const edge = z.strictObject({ id: uuid, source: uuid, target: uuid })
const uniqueIds = (items: { id: string }[]) => new Set(items.map(({ id }) => id)).size === items.length
const body = z.strictObject({
  revision: z.number().int().min(0).max(2_147_483_646),
  viewport,
  nodes: z.array(node).max(1500).refine(uniqueIds),
  edges: z.array(edge).max(3000).refine(uniqueIds),
})
const defaultViewport = { x: 32, y: 32, zoom: 1 }
type SceneBoardInput = z.infer<typeof body>
type CanvasRow = { id: string; revision: number; viewport: DirectorCanvasBoard['viewport'] }
type Scope = { projectId: string; versionId: string; accountId: string }

const byId = <T extends { id: string }>(left: T, right: T) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0

function addShotNodes(nodes: DirectorCanvasNode[], shots: string[], saved: DirectorCanvasNode[] = []): DirectorCanvasNode[] {
  const next = new Map(nodes.map((item) => [item.id, item]))
  const savedShots = new Map(saved.flatMap((item) => item.kind === 'shot' ? [[item.shotId, item] as const] : []))
  for (const [index, shotId] of shots.entries()) {
    if (!next.has(shotId)) next.set(shotId, savedShots.get(shotId) ?? {
      id: shotId, kind: 'shot', shotId, x: (index % 4) * 270, y: Math.floor(index / 4) * 170,
    })
  }
  return [...next.values()].sort(byId)
}

async function requireCanvasVersion(client: PoolClient, scope: Scope, writing: boolean): Promise<void> {
  const { projectId, versionId, accountId } = scope
  const { rows: [version] } = await client.query<{ approved: boolean; archived: boolean }>(`
    SELECT approval.script_version_id IS NOT NULL AS approved, project.archived_at IS NOT NULL AS archived
    FROM public.projects project
    JOIN manju_domain.script_versions version ON (version.project_id, version.episode_id) = (project.id, project.id)
    LEFT JOIN manju_domain.script_approvals approval
      ON (approval.project_id, approval.episode_id, approval.script_version_id) = (version.project_id, version.episode_id, version.id)
    WHERE (project.id, project.owner_id, version.id) = ($1, $2, $3)
    FOR ${writing ? 'UPDATE' : 'SHARE'} OF project
  `, [projectId, accountId, versionId])
  if (!version) throw new HttpError(404, '找不到这个项目的剧本画布。')
  if (writing && version.archived) throw new HttpError(409, '请先恢复已归档的项目。')
  if (!version.approved) throw new HttpError(409, '请先批准剧本版本，再打开导演画布。')
}

async function loadBoard(client: PoolClient, scope: Scope, writing: boolean) {
  await requireCanvasVersion(client, scope, writing)
  const { projectId, versionId } = scope
  const { rows: sourceShots } = await client.query<{ id: string }>(`
    SELECT shot.id FROM manju_domain.shots shot
    JOIN LATERAL (
      SELECT script_version_id FROM manju_domain.shot_revisions revision
      WHERE (revision.project_id, revision.episode_id, revision.shot_id) = (shot.project_id, shot.episode_id, shot.id)
      ORDER BY revision DESC LIMIT 1
    ) source ON source.script_version_id = $2
    WHERE (shot.project_id, shot.episode_id) = ($1, $1)
    ORDER BY COALESCE(shot.display_order, shot.ordinal), shot.ordinal
  `, [projectId, versionId])
  const shots = sourceShots.map(({ id }) => id)
  const { rows: [canvas] } = await client.query<CanvasRow>(`
    SELECT id, revision, viewport FROM manju_domain.canvases
    WHERE (project_id, episode_id, script_version_id) = ($1, $1, $2)
  `, [projectId, versionId])
  let nodes: DirectorCanvasNode[] = []
  let edges: DirectorCanvasBoard['edges'] = []
  if (canvas) {
    const keys = [projectId, canvas.id]
    const storedNodes = await client.query<{ node: DirectorCanvasNode }>(`
      SELECT layout || jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'shotId', shot_id, 'assetId', asset_id, 'versionId', asset_version_id
      )) AS node
      FROM manju_domain.canvas_nodes WHERE (project_id, episode_id, canvas_id) = ($1, $1, $2)
      ORDER BY id
    `, keys)
    const storedEdges = await client.query<DirectorCanvasBoard['edges'][number]>(`
      SELECT id, source_node_id AS source, target_node_id AS target
      FROM manju_domain.canvas_edges WHERE (project_id, episode_id, canvas_id) = ($1, $1, $2)
      ORDER BY id
    `, keys)
    nodes = storedNodes.rows.map(({ node: stored }) => stored)
    edges = storedEdges.rows.sort(byId)
  }
  const board: DirectorCanvasBoard = {
    versionId, revision: canvas?.revision ?? 0, viewport: canvas?.viewport ?? defaultViewport,
    nodes: addShotNodes(nodes, shots), edges,
  }
  return { board, canvas, shots }
}

async function validateNodes(client: PoolClient, projectId: string, nodes: DirectorCanvasNode[], board: DirectorCanvasBoard, shots: string[]) {
  const shotIds = new Set(shots)
  const existing = new Map(board.nodes.map((item) => [item.id, item]))
  const assets = nodes.filter((item): item is Extract<DirectorCanvasNode, { kind: 'asset' }> => item.kind === 'asset')
  const allowed = new Map<string, boolean>()
  if (assets.length) {
    const ids = [...new Set(assets.map(({ assetId }) => assetId))]
    const { rows } = await client.query<{ asset_id: string; asset_version_id: string; archived: boolean }>(`
      SELECT asset.id AS asset_id, approval.asset_version_id, asset.archived_at IS NOT NULL AS archived
      FROM manju_domain.asset_approvals approval
      JOIN manju_domain.assets asset ON (asset.project_id, asset.id) = (approval.project_id, approval.asset_id)
      WHERE approval.project_id = $1 AND approval.asset_id = ANY($2::uuid[])
    `, [projectId, ids])
    for (const entry of rows) allowed.set(`${entry.asset_id}/${entry.asset_version_id}`, entry.archived)
  }

  for (const item of nodes) {
    if (item.kind === 'shot') {
      if (item.id !== item.shotId || !shotIds.has(item.shotId)) throw new HttpError(422, '画布镜头必须属于本剧本版本。')
    } else if (shotIds.has(item.id)) {
      throw new HttpError(422, '镜头节点编号只能用于对应镜头。')
    }
    if (item.kind === 'asset') {
      const archived = allowed.get(`${item.assetId}/${item.versionId}`)
      const prior = existing.get(item.id)
      const preserved = prior?.kind === 'asset' && prior.assetId === item.assetId && prior.versionId === item.versionId
      if (archived === undefined || (archived && !preserved)) throw new HttpError(422, '画布素材必须是本项目可用的已批准资产版本。')
    }
  }
}

function validateEdges(nodes: DirectorCanvasNode[], edges: DirectorCanvasBoard['edges']) {
  const ids = new Set(nodes.map(({ id }) => id))
  const links = new Set<string>()
  for (const { source, target } of edges) {
    const key = `${source}/${target}`
    if (!ids.has(source) || !ids.has(target) || source === target || links.has(key)) {
      throw new HttpError(422, '画布连线必须连接不同的现有节点，并且不能重复。')
    }
    links.add(key)
  }
}

async function storeBoard(client: PoolClient, projectId: string, canvas: CanvasRow | undefined, board: DirectorCanvasBoard) {
  const canvasId = canvas?.id ?? randomUUID()
  const keys = [projectId, canvasId]
  if (canvas) {
    await client.query(`
      UPDATE manju_domain.canvases SET revision = $3, viewport = $4 WHERE (project_id, episode_id, id) = ($1, $1, $2)
    `, [...keys, board.revision, board.viewport])
    await client.query('DELETE FROM manju_domain.canvas_edges WHERE (project_id, episode_id, canvas_id) = ($1, $1, $2)', keys)
    await client.query('DELETE FROM manju_domain.canvas_nodes WHERE (project_id, episode_id, canvas_id) = ($1, $1, $2)', keys)
  } else {
    await client.query(`
      INSERT INTO manju_domain.canvases (project_id, episode_id, id, script_version_id, title, revision, viewport)
      VALUES ($1, $1, $2, $3, '导演画布', $4, $5)
    `, [...keys, board.versionId, board.revision, board.viewport])
  }

  const captured = board.nodes.map((item) => ({
    id: item.id,
    shot_id: item.kind === 'shot' ? item.shotId : null,
    asset_id: item.kind === 'asset' ? item.assetId : null,
    asset_version_id: item.kind === 'asset' ? item.versionId : null,
    layout: { kind: item.kind, x: item.x, y: item.y, ...(item.kind === 'note' ? { text: item.text } : {}) },
  }))
  await client.query(`
    INSERT INTO manju_domain.canvas_nodes (project_id, episode_id, canvas_id, id, shot_id, asset_id, asset_version_id, layout)
    SELECT $1, $1, $2, id, shot_id, asset_id, asset_version_id, layout
    FROM jsonb_to_recordset($3::jsonb) AS node(id text, shot_id uuid, asset_id uuid, asset_version_id uuid, layout jsonb)
  `, [...keys, JSON.stringify(captured)])
  await client.query(`
    INSERT INTO manju_domain.canvas_edges (project_id, episode_id, canvas_id, id, source_node_id, target_node_id)
    SELECT $1, $1, $2, id, source, target
    FROM jsonb_to_recordset($3::jsonb) AS edge(id text, source text, target text)
  `, [...keys, JSON.stringify(board.edges)])
  return canvasId
}

async function saveBoard(scope: Scope, input: SceneBoardInput) {
  return transaction(async (client) => {
    const { board, canvas, shots } = await loadBoard(client, scope, true)
    if (board.revision !== input.revision) throw new HttpError(409, '画布已在其他页面更新，请重新载入后再保存。')
    await validateNodes(client, scope.projectId, input.nodes, board, shots)
    const next = {
      versionId: scope.versionId, revision: board.revision, viewport: input.viewport,
      nodes: addShotNodes(input.nodes, shots, board.nodes), edges: [...input.edges].sort(byId),
    }
    validateEdges(next.nodes, next.edges)
    if (canonicalJson(next) === canonicalJson(board)) return board
    next.revision += 1
    const canvasId = await storeBoard(client, scope.projectId, canvas, next)
    await recordProjectEvent(client, scope.projectId, scope.accountId, {
      action: 'canvas.saved', subjectId: canvasId,
      facts: { scriptVersionId: scope.versionId, revision: next.revision, nodeCount: next.nodes.length, edgeCount: next.edges.length },
    })
    return next
  })
}

export const directorCanvasRouter = Router({ mergeParams: true })
const routeScope = z.object({ id: uuid, versionId: uuid })

function authorizedScope(params: unknown, user: User): Scope {
  const parsed = routeScope.safeParse(params)
  if (!parsed.success) throw new HttpError(404, '找不到这个项目的剧本画布。')
  return { projectId: parsed.data.id, versionId: parsed.data.versionId, accountId: user.id }
}

directorCanvasRouter.get('/:versionId', async (req, res) => {
  const scope = authorizedScope(req.params, res.locals.user as User)
  const { board } = await transaction((client) => loadBoard(client, scope, false))
  res.json(board)
})

directorCanvasRouter.get('/:versionId/production', async (req, res) => {
  const scope = authorizedScope(req.params, res.locals.user as User)
  const items = await transaction(async (client) => {
    await requireCanvasVersion(client, scope, false)
    const { rows } = await client.query<{
      shot_id: string; kind: CanvasProductionItem['kind']; state: CanvasProductionItem['state']
      official_media_id: string | null; recent_media_id: string | null
    }>(`
      WITH scoped_jobs AS (
        SELECT job.project_id, job.episode_id, job.shot_id, job.id, job.kind, job.state, job.created_at
        FROM manju_domain.generation_jobs job
        JOIN manju_domain.generation_manifests manifest
          ON (manifest.project_id, manifest.episode_id, manifest.shot_id, manifest.id)
           = (job.project_id, job.episode_id, job.shot_id, job.manifest_id)
        LEFT JOIN manju_domain.short_film_briefs brief ON brief.project_id = job.project_id
        WHERE (job.project_id, job.episode_id, manifest.script_version_id) = ($1, $1, $2)
          AND (brief.project_id IS NULL OR manifest.shot_revision_id = (
            SELECT revision.id FROM manju_domain.shot_revisions revision
            WHERE (revision.project_id, revision.episode_id, revision.shot_id) = (job.project_id, job.episode_id, job.shot_id)
            ORDER BY revision.revision DESC LIMIT 1
          ))
      ), latest AS (
        SELECT DISTINCT ON (shot_id, kind) project_id, episode_id, shot_id, kind, state
        FROM scoped_jobs ORDER BY shot_id, kind, created_at DESC, id DESC
      )
      SELECT latest.shot_id, latest.kind, latest.state, official.media_id AS official_media_id, recent.media_id AS recent_media_id
      FROM latest
      LEFT JOIN manju_domain.shot_selections selected
        ON (selected.project_id, selected.episode_id, selected.shot_id, selected.kind)
         = (latest.project_id, latest.episode_id, latest.shot_id, latest.kind)
      LEFT JOIN manju_domain.shot_selection_events event
        ON (event.project_id, event.episode_id, event.shot_id, event.kind, event.id)
         = (selected.project_id, selected.episode_id, selected.shot_id, selected.kind, selected.selection_id)
      LEFT JOIN LATERAL (
        SELECT candidate.id, candidate.media_id FROM manju_domain.shot_candidates candidate
        JOIN scoped_jobs source
          ON (source.project_id, source.episode_id, source.shot_id, source.id)
           = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
        WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.kind, candidate.id)
            = (event.project_id, event.episode_id, event.shot_id, event.kind, event.candidate_id)
      ) official ON true
      LEFT JOIN LATERAL (
        SELECT candidate.media_id
        FROM manju_domain.shot_candidates candidate
        JOIN scoped_jobs source
          ON (source.project_id, source.episode_id, source.shot_id, source.id)
           = (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.job_id)
        JOIN manju_domain.media_files media ON (media.project_id, media.id) = (candidate.project_id, candidate.media_id)
        WHERE (candidate.project_id, candidate.episode_id, candidate.shot_id, candidate.kind)
            = (latest.project_id, latest.episode_id, latest.shot_id, latest.kind)
          AND official.id IS NULL
        ORDER BY media.ordinal DESC, candidate.id DESC LIMIT 1
      ) recent ON true
      ORDER BY latest.shot_id, latest.kind
    `, [scope.projectId, scope.versionId])
    return rows.map(({ shot_id, kind, state, official_media_id, recent_media_id }): CanvasProductionItem => ({
      shotId: shot_id, kind, state,
      ...(official_media_id ? { mediaId: official_media_id, official: true } : recent_media_id ? { mediaId: recent_media_id } : {}),
    }))
  })
  res.json({ versionId: scope.versionId, items })
})

directorCanvasRouter.put('/:versionId', async (req, res) => {
  const scope = authorizedScope(req.params, res.locals.user as User)
  res.json(await saveBoard(scope, body.parse(req.body)))
})
