import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { AssetScriptSource } from './asset-requirement-roles.ts'
import { explicitScriptProps, reconcileSceneCharacters } from './script.ts'

type AgentRole = 'planner' | 'writer' | 'asset' | 'storyboard' | 'reviewer' | 'director'
type AgentToolCode = 'unknown_tool' | 'invalid_arguments' | 'inactive_lease' | 'forbidden' | 'unavailable' | 'storage_error'

type ScriptSource = {
  scriptId: string
  versionId: string | null
  mode: 'import' | 'idea' | 'outline'
  text: string
}

type AgentHandoff = {
  artifactId: string
  kind: 'story_plan' | 'script_proposal' | 'script_analysis' | 'script_suggestions' | 'asset_plan' | 'shot_plan' | 'review_report'
  schemaVersion: number
  payload: Record<string, unknown>
}

type StructuredScriptSource = {
  versionId: string
  text: string
  scenes: Array<{ id: string; start: number; end: number }>
}

type AssetScriptMetadata = { versionId: string; assetScenes: AssetScriptSource['scenes'] }
type StoredAssetScript = {
  versionId: string
  text: string
  assetScenes: Array<AssetScriptSource['scenes'][number] & { start: number; end: number }>
}

type ApprovedAsset = {
  assetId: string
  versionId: string
  kind: string
  name: string
  description: string
}

const toolMessages: Record<AgentToolCode, string> = {
  unknown_tool: '该工具未开放。',
  invalid_arguments: '工具参数无效。',
  inactive_lease: '任务执行权限已失效。',
  forbidden: '当前角色无权使用该工具。',
  unavailable: '当前任务无法读取该内容。',
  storage_error: '工具暂时无法读取数据。',
}

export class AgentToolError extends Error {
  readonly code: AgentToolCode

  constructor(code: AgentToolCode) {
    super(toolMessages[code])
    this.name = 'AgentToolError'
    this.code = code
  }
}

const uuid = z.uuid()
const noArgs = z.strictObject({})
const handoffArgs = z.strictObject({ artifactId: uuid })
const structureArgs = z.strictObject({ artifactId: uuid.optional() })
const assetArgs = z.strictObject({ assetId: uuid, versionId: uuid })
const assetRoles: readonly AgentRole[] = ['asset', 'storyboard', 'reviewer', 'director']
const allRoles: readonly AgentRole[] = ['writer', ...assetRoles]
const structureRoles: readonly AgentRole[] = ['writer', 'reviewer']
const draftRoles: readonly AgentRole[] = ['planner', 'reviewer']
const assetRequirementRoles: readonly AgentRole[] = ['asset', 'reviewer']

const scriptQuery = `
  SELECT jsonb_build_object(
    'scriptId', s.id, 'versionId', version.id, 'mode', s.mode,
    'text', CASE WHEN scope.script_version_id IS NULL THEN s.original_text ELSE version.body END
  ) AS data
  FROM manju_domain.scripts s
  LEFT JOIN manju_domain.script_versions version
    ON (version.project_id, version.episode_id, version.script_id, version.id)
      = (s.project_id, s.episode_id, s.id, scope.script_version_id)
  LEFT JOIN manju_domain.script_approvals approval
    ON (approval.project_id, approval.episode_id, approval.script_version_id)
      = (version.project_id, version.episode_id, version.id)
  WHERE (s.project_id, s.episode_id, s.id) = (scope.project_id, scope.episode_id, scope.script_id)
    AND (scope.role = 'writer' OR approval.project_id IS NOT NULL)
`

const handoffQuery = `
  SELECT jsonb_build_object(
    'artifactId', artifact.id, 'kind', artifact.kind, 'schemaVersion', artifact.schema_version,
    'payload', artifact.payload
  ) AS data
  FROM manju_domain.agent_task_inputs input
  JOIN manju_domain.agent_artifacts artifact
    ON (artifact.project_id, artifact.run_id, artifact.producer_task_id, artifact.id)
      = (input.project_id, input.run_id, input.upstream_task_id, input.artifact_id)
  WHERE (input.project_id, input.run_id, input.task_id, input.artifact_id)
    = (scope.project_id, scope.run_id, scope.task_id, $3::uuid)
`

const structureQuery = `
  SELECT jsonb_build_object(
    'versionId', version.id, 'text', version.body,
    'scenes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', scene.id, 'start', scene.source_start, 'end', scene.source_end)
        ORDER BY scene.ordinal)
      FROM manju_domain.scenes scene
      WHERE (scene.project_id, scene.episode_id, scene.script_version_id)
        = (version.project_id, version.episode_id, version.id)
    ), '[]'::jsonb)
  ) AS data
  FROM manju_domain.script_versions version
  WHERE (version.project_id, version.episode_id, version.script_id, version.id)
    = (scope.project_id, scope.episode_id, scope.script_id, scope.script_version_id)
    AND scope.workflow_key IN ('script.analysis', 'script.suggestions') AND scope.workflow_version = 1
    AND (
      (scope.role = 'writer' AND scope.step_key = scope.workflow_key || '.extract' AND $3::uuid IS NULL)
      OR (scope.role = 'reviewer' AND scope.step_key = scope.workflow_key || '.review' AND EXISTS (
        SELECT 1 FROM manju_domain.agent_task_inputs input
        JOIN manju_domain.agent_artifacts artifact
          ON (artifact.project_id, artifact.run_id, artifact.producer_task_id, artifact.id)
            = (input.project_id, input.run_id, input.upstream_task_id, input.artifact_id)
        JOIN manju_domain.agent_tasks producer
          ON (producer.project_id, producer.run_id, producer.id)
            = (input.project_id, input.run_id, input.upstream_task_id)
        WHERE (input.project_id, input.run_id, input.task_id, input.artifact_id)
          = (scope.project_id, scope.run_id, scope.task_id, $3::uuid)
          AND producer.role = 'writer' AND producer.step_key = scope.workflow_key || '.extract'
          AND artifact.kind = CASE scope.workflow_key
            WHEN 'script.analysis' THEN 'script_analysis' ELSE 'script_suggestions' END
          AND artifact.schema_version = 1
      ))
    )
`

const draftQuery = `
  SELECT jsonb_build_object('scriptId', script.id, 'versionId', NULL, 'mode', script.mode, 'text', script.original_text) AS data
  FROM manju_domain.scripts script
  WHERE (script.project_id, script.episode_id, script.id) = (scope.project_id, scope.episode_id, scope.script_id)
    AND script.mode IN ('idea', 'outline') AND scope.script_version_id IS NULL
    AND scope.workflow_key = ('script.' || script.mode) AND scope.workflow_version = 1
    AND (
      (scope.role = 'planner' AND scope.step_key = scope.workflow_key || '.plan' AND $3::uuid IS NULL)
      OR (scope.role = 'reviewer' AND scope.step_key = scope.workflow_key || '.review' AND EXISTS (
        SELECT 1 FROM manju_domain.agent_task_inputs input
        JOIN manju_domain.agent_artifacts artifact
          ON (artifact.project_id, artifact.run_id, artifact.producer_task_id, artifact.id)
            = (input.project_id, input.run_id, input.upstream_task_id, input.artifact_id)
        JOIN manju_domain.agent_tasks producer
          ON (producer.project_id, producer.run_id, producer.id)
            = (input.project_id, input.run_id, input.upstream_task_id)
        WHERE (input.project_id, input.run_id, input.task_id, input.artifact_id)
          = (scope.project_id, scope.run_id, scope.task_id, $3::uuid)
          AND producer.role = 'writer' AND producer.step_key = scope.workflow_key || '.draft'
          AND artifact.kind = 'script_proposal' AND artifact.schema_version = 1
      ))
    )
`

const assetRequirementQuery = `
  SELECT jsonb_build_object(
    'versionId', version.id, 'text', version.body, 'assetScenes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', scene.id, 'title', scene.title,
        'location', scene.location, 'characters', scene.characters,
        'start', scene.source_start, 'end', scene.source_end) ORDER BY scene.ordinal)
      FROM manju_domain.scenes scene
      WHERE (scene.project_id, scene.episode_id, scene.script_version_id)
        = (version.project_id, version.episode_id, version.id)
    ), '[]'::jsonb)
  ) AS data
  FROM manju_domain.script_versions version
  JOIN manju_domain.script_approvals approval
    ON (approval.project_id, approval.episode_id, approval.script_version_id)
      = (version.project_id, version.episode_id, version.id)
  WHERE (version.project_id, version.episode_id, version.script_id, version.id)
    = (scope.project_id, scope.episode_id, scope.script_id, scope.script_version_id)
    AND scope.workflow_key = 'asset.requirements' AND scope.workflow_version = 1
    AND (
      (scope.role = 'asset' AND scope.step_key = 'asset.requirements.extract' AND $3::uuid IS NULL)
      OR (scope.role = 'reviewer' AND scope.step_key = 'asset.requirements.review' AND EXISTS (
        SELECT 1 FROM manju_domain.agent_task_inputs input
        JOIN manju_domain.agent_artifacts artifact
          ON (artifact.project_id, artifact.run_id, artifact.producer_task_id, artifact.id)
            = (input.project_id, input.run_id, input.upstream_task_id, input.artifact_id)
        JOIN manju_domain.agent_tasks producer
          ON (producer.project_id, producer.run_id, producer.id)
            = (input.project_id, input.run_id, input.upstream_task_id)
        WHERE (input.project_id, input.run_id, input.task_id, input.artifact_id)
          = (scope.project_id, scope.run_id, scope.task_id, $3::uuid)
          AND producer.role = 'asset' AND producer.step_key = 'asset.requirements.extract'
          AND artifact.kind = 'asset_plan' AND artifact.schema_version = 1
      ))
    )
`

const assetQuery = `
  SELECT jsonb_build_object(
    'assetId', asset.id, 'versionId', version.id, 'kind', asset.kind,
    'name', asset.name, 'description', version.description
  ) AS data
  FROM manju_domain.asset_approvals approval
  JOIN manju_domain.asset_versions version
    ON (version.project_id, version.asset_id, version.id)
      = (approval.project_id, approval.asset_id, approval.asset_version_id)
  JOIN manju_domain.assets asset
    ON (asset.project_id, asset.id) = (version.project_id, version.asset_id)
  WHERE (approval.project_id, approval.asset_id, approval.asset_version_id)
    = (scope.project_id, $3::uuid, $4::uuid)
`

export function createAgentToolDispatcher(database: Pick<PoolClient, 'query'>, leaseToken: string) {
  if (!uuid.safeParse(leaseToken).success) throw new AgentToolError('inactive_lease')

  async function read<T>(roles: readonly AgentRole[], selection: string, ids: Array<string | null> = []): Promise<T> {
    // Use a single statement so the authorization and returned data share one snapshot.
    const { rows: [result] } = await database.query<{ role: AgentRole; data: T | null }>(`
      WITH active_task AS (
        SELECT task.project_id, task.run_id, task.id AS task_id, task.role, task.step_key,
          run.episode_id, run.script_id, run.script_version_id, run.workflow_key, run.workflow_version
        FROM manju_domain.agent_attempts attempt
        JOIN manju_domain.agent_tasks task
          ON (task.project_id, task.run_id, task.id) = (attempt.project_id, attempt.run_id, attempt.task_id)
        JOIN manju_domain.agent_runs run ON (run.project_id, run.id) = (task.project_id, task.run_id)
        JOIN manju_domain.projects project ON project.id = run.project_id
        JOIN manju_domain.workspace_members member
          ON (member.workspace_id, member.account_id) = (project.workspace_id, run.requested_by)
        WHERE attempt.lease_token = $1 AND attempt.state = 'running' AND task.state = 'running'
          AND attempt.lease_expires_at > clock_timestamp() AND member.role IN ('owner', 'editor')
      )
      SELECT scope.role, result.data
      FROM active_task scope
      LEFT JOIN LATERAL (${selection}) result ON scope.role = ANY($2::text[])
    `, [leaseToken, roles, ...ids]).catch(() => {
      throw new AgentToolError('storage_error')
    })
    if (!result) throw new AgentToolError('inactive_lease')
    if (!roles.includes(result.role)) throw new AgentToolError('forbidden')
    if (result.data === null) throw new AgentToolError('unavailable')
    return result.data
  }

  return async (name: string, args: unknown) => {
    switch (name) {
      case 'script.read': {
        if (!noArgs.safeParse(args).success) throw new AgentToolError('invalid_arguments')
        return read<ScriptSource>(allRoles, scriptQuery)
      }
      case 'handoff.read': {
        const parsed = handoffArgs.safeParse(args)
        if (!parsed.success) throw new AgentToolError('invalid_arguments')
        return read<AgentHandoff>(allRoles, handoffQuery, [parsed.data.artifactId])
      }
      case 'script.structure.source': {
        const parsed = structureArgs.safeParse(args)
        if (!parsed.success) throw new AgentToolError('invalid_arguments')
        return read<StructuredScriptSource>(structureRoles, structureQuery, [parsed.data.artifactId ?? null])
      }
      case 'script.draft.source': {
        const parsed = structureArgs.safeParse(args)
        if (!parsed.success) throw new AgentToolError('invalid_arguments')
        return read<ScriptSource>(draftRoles, draftQuery, [parsed.data.artifactId ?? null])
      }
      case 'script.approved.assets': {
        const parsed = structureArgs.safeParse(args)
        if (!parsed.success) throw new AgentToolError('invalid_arguments')
        const source = await read<StoredAssetScript>(assetRequirementRoles, assetRequirementQuery, [parsed.data.artifactId ?? null])
        // Compare UTF-16 scene offsets locally and expose only approved asset metadata to the role.
        const assetScenes = source.assetScenes.map(({ id, title, location, characters, start, end }) => {
          const sceneText = source.text.slice(start, end)
          const props = explicitScriptProps(sceneText)
          return { id, title, location, characters: reconcileSceneCharacters(characters, sceneText), ...(props.length ? { props } : {}) }
        })
        return { versionId: source.versionId, assetScenes } satisfies AssetScriptMetadata
      }
      case 'asset.readApproved': {
        const parsed = assetArgs.safeParse(args)
        if (!parsed.success) throw new AgentToolError('invalid_arguments')
        return read<ApprovedAsset>(assetRoles, assetQuery, [parsed.data.assetId, parsed.data.versionId])
      }
      default:
        throw new AgentToolError('unknown_tool')
    }
  }
}
