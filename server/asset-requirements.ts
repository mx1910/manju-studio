import type { PoolClient } from 'pg'
import { AgentToolError, createAgentToolDispatcher } from './agent-tools.ts'
import { claimWorkflowStep, finishWorkflowStep, prepareVersionWorkflow } from './agent-workflow.ts'
import type { StepClaim, VersionWorkflowRun } from './agent-workflow.ts'
import { extractAssetRequirements, reviewAssetRequirements } from './asset-requirement-roles.ts'
import { recordProjectEvent } from './audit.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'

const workflowKey = 'asset.requirements'
const extractStep = `${workflowKey}.extract`
const reviewStep = `${workflowKey}.review`
type Artifact =
  | { kind: 'asset_plan'; payload: ReturnType<typeof extractAssetRequirements> }
  | { kind: 'review_report'; payload: { scriptVersionId: string; planId: string; count: number; verdict: 'pass' } }

async function executeStep(run: VersionWorkflowRun, claim: StepClaim): Promise<Artifact> {
  const tool = createAgentToolDispatcher(pool, claim.token)
  if (claim.step === extractStep) {
    const source = await tool('script.approved.assets', {})
    if (!('assetScenes' in source) || source.versionId !== run.versionId) throw new Error('Missing approved asset source')
    return { kind: 'asset_plan', payload: extractAssetRequirements({ versionId: source.versionId, scenes: source.assetScenes }) }
  }

  if (claim.step !== reviewStep) throw new Error('Unknown asset requirement step')
  const artifactId = claim.inputs[extractStep]
  const handoff = await tool('handoff.read', { artifactId })
  const source = await tool('script.approved.assets', { artifactId })
  if (!('assetScenes' in source) || source.versionId !== run.versionId || !('artifactId' in handoff)
    || handoff.kind !== 'asset_plan' || handoff.schemaVersion !== 1) {
    throw new Error('Missing approved asset handoff')
  }
  const plan = reviewAssetRequirements({ versionId: source.versionId, scenes: source.assetScenes }, handoff.payload)
  return {
    kind: 'review_report',
    payload: { scriptVersionId: plan.scriptVersionId, planId: handoff.artifactId, count: plan.items.length, verdict: 'pass' },
  }
}

async function publish(client: PoolClient, run: VersionWorkflowRun, planId: string, reviewId: string) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE', [run.projectId, run.accountId],
  )
  if (!rowCount) throw new HttpError(404, '找不到这个项目。')
  await client.query(`
    INSERT INTO manju_domain.asset_requirement_sets (project_id, episode_id, script_version_id, run_id, plan_id, review_id)
    VALUES ($1, $1, $2, $3, $4, $5)
  `, [run.projectId, run.versionId, run.runId, planId, reviewId])
  await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [run.projectId])
  await recordProjectEvent(client, run.projectId, run.accountId, {
    action: 'asset.requirements_ready', subjectId: run.versionId, facts: { runId: run.runId },
  })
}

export async function generateAssetRequirements(projectId: string, versionId: string, accountId: string) {
  const run = await prepareVersionWorkflow(projectId, versionId, accountId, workflowKey)
  for (let index = 0; index < 2; index++) {
    const claim = await claimWorkflowStep(run)
    if (!claim) break
    let artifact: Artifact
    try {
      artifact = await executeStep(run, claim)
    } catch (error) {
      await finishWorkflowStep(run, claim, 'asset_requirements_failed')
      if (error instanceof AgentToolError && error.code === 'storage_error') {
        throw new HttpError(503, '暂时无法读取正式剧本，请稍后重试。')
      }
      throw new HttpError(422, '资产需求未通过剧本核对，请稍后重试。')
    }
    const publishResult = artifact.kind === 'review_report'
      ? (client: PoolClient, reviewId: string) => publish(client, run, artifact.payload.planId, reviewId)
      : undefined
    await finishWorkflowStep(run, claim, artifact, publishResult)
  }
  const { rowCount } = await pool.query(`
    SELECT 1 FROM manju_domain.asset_requirement_sets published
    JOIN manju_domain.episode_script_selections selected
      ON (selected.project_id, selected.episode_id, selected.script_version_id)
        = (published.project_id, published.episode_id, published.script_version_id)
    WHERE (published.project_id, published.script_version_id, published.run_id) = ($1, $2, $3)
  `, [projectId, versionId, run.runId])
  if (!rowCount) throw new HttpError(409, '资产需求尚未生成，或正式剧本已切换。')
}
