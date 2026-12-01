import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'

export interface WorkflowRun {
  projectId: string
  runId: string
  accountId: string
  versionId: string | null
  workflowKey: string
  workflowVersion: number
}

export type VersionWorkflowRun = WorkflowRun & { versionId: string }

export interface StepClaim {
  taskId: string
  step: string
  number: number
  token: string
  inputs: Record<string, string | undefined>
}

export interface WorkflowArtifact {
  kind: 'script_analysis' | 'script_suggestions' | 'story_plan' | 'script_proposal' | 'asset_plan' | 'review_report'
  payload: object
}

export async function prepareVersionWorkflow(
  projectId: string,
  versionId: string,
  accountId: string,
  workflowKey: 'script.analysis' | 'script.suggestions' | 'asset.requirements',
): Promise<VersionWorkflowRun> {
  return transaction(async (client) => {
    const workflowVersion = 1
    const { rows: [version] } = await client.query<{ script_id: string; approved_version_id: string | null }>(`
      SELECT version.script_id, selection.script_version_id AS approved_version_id
      FROM public.projects project
      JOIN manju_domain.script_versions version ON (version.project_id, version.episode_id) = (project.id, project.id)
      LEFT JOIN manju_domain.episode_script_selections selection
        ON (selection.project_id, selection.episode_id) = (version.project_id, version.episode_id)
      WHERE project.id = $1 AND project.owner_id = $2 AND version.id = $3
      FOR UPDATE OF project
    `, [projectId, accountId, versionId])
    if (!version) throw new HttpError(404, '找不到这个剧本版本。')
    if (workflowKey === 'asset.requirements' && version.approved_version_id !== versionId) {
      throw new HttpError(409, '请使用当前正式剧本提取资产需求。')
    }

    const { rows: [existing] } = await client.query<{ id: string }>(`
      SELECT id FROM manju_domain.agent_runs
      WHERE project_id = $1 AND episode_id = $1 AND script_version_id = $2
        AND workflow_key = $3 AND workflow_version = $4
    `, [projectId, versionId, workflowKey, workflowVersion])
    const scope = { projectId, versionId, accountId, workflowKey, workflowVersion }
    if (existing) return { ...scope, runId: existing.id }

    const runId = randomUUID()
    const extractor = randomUUID()
    const role = workflowKey === 'asset.requirements' ? 'asset' : 'writer'
    const reviewer = randomUUID()
    await client.query(`
      INSERT INTO manju_domain.agent_runs
        (project_id, id, episode_id, script_id, script_version_id, requested_by, workflow_version, idempotency_key, workflow_key)
      VALUES ($1, $2, $1, $3, $4, $5, $6, $2, $7)
    `, [projectId, runId, version.script_id, versionId, accountId, workflowVersion, workflowKey])
    await client.query(`
      INSERT INTO manju_domain.agent_tasks (project_id, run_id, id, role, step_key, state)
      VALUES ($1, $2, $3, $7, $5, 'ready'), ($1, $2, $4, 'reviewer', $6, 'pending')
    `, [projectId, runId, extractor, reviewer, `${workflowKey}.extract`, `${workflowKey}.review`, role])
    await client.query(`
      INSERT INTO manju_domain.agent_task_dependencies (project_id, run_id, task_id, upstream_task_id, requires_approval)
      VALUES ($1, $2, $3, $4, false)
    `, [projectId, runId, reviewer, extractor])
    return { ...scope, runId }
  })
}

async function lockRun(client: PoolClient, run: WorkflowRun) {
  const { rowCount } = await client.query(`
    SELECT run.id
    FROM manju_domain.agent_runs run
    JOIN manju_domain.projects project ON project.id = run.project_id
    JOIN manju_domain.workspace_members member
      ON (member.workspace_id, member.account_id) = (project.workspace_id, run.requested_by)
    WHERE (run.project_id, run.id, run.requested_by, run.workflow_key, run.workflow_version) = ($1, $2, $3, $4, $5)
      AND run.script_version_id IS NOT DISTINCT FROM $6::uuid
      AND member.role IN ('owner', 'editor')
    FOR UPDATE OF run FOR SHARE OF member
  `, [run.projectId, run.runId, run.accountId, run.workflowKey, run.workflowVersion, run.versionId])
  if (!rowCount) throw new HttpError(404, '找不到这个剧本任务。')
}

export async function claimWorkflowStep(
  run: WorkflowRun,
  extendedLease?: { step?: string; steps?: string[]; seconds: number },
): Promise<StepClaim | null> {
  return transaction(async (client) => {
    await lockRun(client, run)
    const keys = [run.projectId, run.runId]
    const { rows: [task] } = await client.query<{ id: string; step_key: string; inputs: StepClaim['inputs'] }>(`
      SELECT task.id, task.step_key, COALESCE((
        SELECT jsonb_object_agg(producer.step_key, input.artifact_id)
        FROM manju_domain.agent_task_inputs input
        JOIN manju_domain.agent_tasks producer
          ON (producer.project_id, producer.run_id, producer.id) = (input.project_id, input.run_id, input.upstream_task_id)
        WHERE (input.project_id, input.run_id, input.task_id) = (task.project_id, task.run_id, task.id)
      ), '{}'::jsonb) AS inputs
      FROM manju_domain.agent_tasks task
      WHERE task.project_id = $1 AND task.run_id = $2 AND task.state IN ('ready', 'running', 'failed')
        AND NOT EXISTS (
          SELECT 1 FROM manju_domain.agent_task_dependencies dependency
          WHERE (dependency.project_id, dependency.run_id, dependency.task_id) = (task.project_id, task.run_id, task.id)
          AND NOT EXISTS (
            SELECT 1 FROM manju_domain.agent_task_inputs input
            WHERE (input.project_id, input.run_id, input.task_id, input.upstream_task_id)
              = (dependency.project_id, dependency.run_id, dependency.task_id, dependency.upstream_task_id)
          )
        )
      ORDER BY (task.state = 'running') DESC, task.step_key
      LIMIT 1
    `, keys)
    if (!task) return null

    const scope = [...keys, task.id]
    const { rows: [previous] } = await client.query<{ number: number; state: string; live: boolean }>(`
      SELECT number, state, lease_expires_at > clock_timestamp() AS live
      FROM manju_domain.agent_attempts
      WHERE (project_id, run_id, task_id) = ($1, $2, $3)
      ORDER BY number DESC LIMIT 1
    `, scope)
    if (previous?.state === 'running') {
      if (previous.live) throw new HttpError(409, '任务正在运行，稍后刷新查看。')
      await client.query(`
        UPDATE manju_domain.agent_attempts SET state = 'expired', failure_code = 'lease_expired'
        WHERE (project_id, run_id, task_id, number) = ($1, $2, $3, $4)
      `, [...scope, previous.number])
    }
    const number = (previous?.number ?? 0) + 1
    const token = randomUUID()
    const leaseIsExtended = extendedLease?.step === task.step_key || extendedLease?.steps?.includes(task.step_key)
    const leaseSeconds = leaseIsExtended && extendedLease ? extendedLease.seconds : 30
    await client.query(`
      INSERT INTO manju_domain.agent_attempts (project_id, run_id, task_id, number, state, lease_token, lease_expires_at)
      VALUES ($1, $2, $3, $4, 'running', $5, clock_timestamp() + make_interval(secs => $6))
    `, [...scope, number, token, leaseSeconds])
    await client.query(`
      UPDATE manju_domain.agent_tasks SET state = 'running' WHERE (project_id, run_id, id) = ($1, $2, $3)
    `, scope)
    return { taskId: task.id, step: task.step_key, number, token, inputs: task.inputs }
  })
}

export async function finishWorkflowStep(
  run: WorkflowRun,
  claim: StepClaim,
  result: WorkflowArtifact | string,
  publish?: (client: PoolClient, artifactId: string) => Promise<void>,
) {
  return transaction(async (client) => {
    await lockRun(client, run)
    const scope = [run.projectId, run.runId, claim.taskId]
    const failure = typeof result === 'string'
    const state = failure ? 'failed' : 'succeeded'
    const { rowCount } = await client.query(`
      UPDATE manju_domain.agent_attempts attempt SET state = $6, failure_code = $7
      WHERE (attempt.project_id, attempt.run_id, attempt.task_id, attempt.number, attempt.lease_token) = ($1, $2, $3, $4, $5)
        AND attempt.state = 'running' AND attempt.lease_expires_at > clock_timestamp()
        AND EXISTS (SELECT 1 FROM manju_domain.agent_tasks task
          WHERE (task.project_id, task.run_id, task.id) = ($1, $2, $3) AND task.state = 'running')
    `, [...scope, claim.number, claim.token, state, failure ? result : null])
    if (!rowCount) throw new HttpError(409, '当前任务已过期，请重试。')
    await client.query(`
      UPDATE manju_domain.agent_tasks SET state = $4 WHERE (project_id, run_id, id) = ($1, $2, $3)
    `, [...scope, state])
    if (failure) return

    const artifactId = randomUUID()
    const payload = JSON.stringify(result.payload)
    await client.query(`
      INSERT INTO manju_domain.agent_artifacts
        (project_id, run_id, producer_task_id, attempt_number, id, kind, schema_version, payload, sha256)
      VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb, encode(sha256(convert_to($7::jsonb::text, 'UTF8')), 'hex'))
    `, [...scope, claim.number, artifactId, result.kind, payload])

    await client.query(`
      INSERT INTO manju_domain.agent_task_inputs (project_id, run_id, task_id, upstream_task_id, artifact_id, requires_approval)
      SELECT project_id, run_id, task_id, upstream_task_id, $4, false
      FROM manju_domain.agent_task_dependencies
      WHERE (project_id, run_id, upstream_task_id) = ($1, $2, $3) AND NOT requires_approval
    `, [...scope, artifactId])
    await client.query(`
      UPDATE manju_domain.agent_tasks task SET state = 'ready'
      WHERE task.project_id = $1 AND task.run_id = $2 AND task.state = 'pending'
        AND EXISTS (
          SELECT 1 FROM manju_domain.agent_task_dependencies dependency
          WHERE (dependency.project_id, dependency.run_id, dependency.task_id, dependency.upstream_task_id)
            = (task.project_id, task.run_id, task.id, $3)
        )
        AND NOT EXISTS (
          SELECT 1 FROM manju_domain.agent_task_dependencies dependency
          WHERE (dependency.project_id, dependency.run_id, dependency.task_id) = (task.project_id, task.run_id, task.id)
            AND NOT EXISTS (
              SELECT 1 FROM manju_domain.agent_task_inputs input
              WHERE (input.project_id, input.run_id, input.task_id, input.upstream_task_id)
                = (dependency.project_id, dependency.run_id, dependency.task_id, dependency.upstream_task_id)
            )
        )
    `, scope)
    await publish?.(client, artifactId)
  })
}
