import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { outlineDuration } from '../shared/domain.ts'
import { AgentToolError, createAgentToolDispatcher } from './agent-tools.ts'
import { claimWorkflowStep, finishWorkflowStep } from './agent-workflow.ts'
import type { StepClaim, WorkflowRun } from './agent-workflow.ts'
import { recordProjectEvent } from './audit.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { draftIdea, ideaPlanSchema, planIdea, reviewIdea } from './idea-roles.ts'
import { readProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'
import { draftOutline, outlinePlanSchema, planOutline, reviewOutline } from './outline-roles.ts'
import { buildScriptVersion, MAX_SCRIPT_LENGTH } from './script.ts'
import { ensureShortFilmBriefConfirmed, readShortFilmBrief } from './short-film.ts'

type DraftMode = 'idea' | 'outline'
interface DraftFlow {
  resultTable: 'script_idea_results' | 'script_outline_results'
  auditAction: 'script.idea_draft_created' | 'script.outline_draft_created'
  plan: (text: string, seconds: number) => object
  write: (payload: unknown) => string
  review: (text: string, payload: unknown, proposal: string) => object
}

const workflows: Record<DraftMode, DraftFlow> = {
  idea: {
    resultTable: 'script_idea_results', auditAction: 'script.idea_draft_created',
    plan: planIdea,
    write: (payload) => draftIdea(ideaPlanSchema.parse(payload)),
    review: (text, payload, proposal) => reviewIdea(text, ideaPlanSchema.parse(payload), proposal),
  },
  outline: {
    resultTable: 'script_outline_results', auditAction: 'script.outline_draft_created',
    plan: planOutline,
    write: (payload) => draftOutline(outlinePlanSchema.parse(payload)),
    review: (text, payload, proposal) => reviewOutline(text, outlinePlanSchema.parse(payload), proposal),
  },
}

const workflowVersion = 1
const defaultDurationSeconds = outlineDuration.default
const proposalSchema = z.strictObject({ planId: z.uuid(), text: z.string().min(1).max(MAX_SCRIPT_LENGTH) })
type Proposal = z.infer<typeof proposalSchema>
type DraftRun = WorkflowRun & { scriptId: string; mode: DraftMode; durationSeconds: number }
type DraftRequest = { text: string; durationSeconds?: number }
type DraftArtifact =
  | { kind: 'story_plan'; payload: object }
  | { kind: 'script_proposal'; payload: Proposal }
  | { kind: 'review_report'; payload: object; proposal: Proposal }

async function prepareDraft(client: PoolClient, projectId: string, accountId: string, mode: DraftMode, input?: DraftRequest): Promise<DraftRun> {
  const workflowKey = `script.${mode}`
  const { rows: [project] } = await client.query<{ archived_at: Date | null }>(
    'SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE', [projectId, accountId],
  )
  if (!project) throw new HttpError(404, '找不到这个项目。')
  if (project.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')

  const { rows: [source] } = await client.query<{ id: string; mode: string; original_text: string }>(`
    SELECT id, mode, original_text FROM manju_domain.scripts
    WHERE project_id = $1 AND episode_id = $1 ORDER BY created_at, id LIMIT 1
  `, [projectId])
  if (source && (source.mode !== mode || (input && source.original_text !== input.text))) {
    throw new HttpError(409, '此项目已有原稿。请继续处理已保存的版本。')
  }
  if (!source && !input) throw new HttpError(409, '请先保存原始输入。')
  if (!source) ensureShortFilmBriefConfirmed(await readShortFilmBrief(client, projectId))

  const scriptId = source?.id ?? randomUUID()
  const scope = { projectId, accountId, scriptId, versionId: null, workflowKey, workflowVersion, mode }
  const { rows: [existing] } = await client.query<{ id: string; duration_seconds: number | null }>(`
    SELECT run.id, settings.duration_seconds FROM manju_domain.agent_runs run
    LEFT JOIN manju_domain.script_outline_settings settings
      ON (settings.project_id, settings.run_id) = (run.project_id, run.id)
    WHERE run.project_id = $1 AND run.episode_id = $1 AND run.script_id = $2
      AND run.workflow_key = $3 AND run.workflow_version = $4
  `, [projectId, scriptId, workflowKey, workflowVersion])
  if (existing) {
    if (mode === 'outline' && existing.duration_seconds === null) {
      throw new HttpError(409, '该扩写任务缺少已保存的目标时长。')
    }
    const durationSeconds = existing.duration_seconds ?? defaultDurationSeconds
    if (input?.durationSeconds !== undefined && input.durationSeconds !== durationSeconds) {
      throw new HttpError(409, '当前任务已保存目标时长。请按原设置继续生成。')
    }
    return { ...scope, runId: existing.id, durationSeconds }
  }
  if (source || !input) throw new HttpError(409, '此项目已有原稿。请从现有剧本创建新版本。')

  await client.query(`
    INSERT INTO manju_domain.scripts (project_id, episode_id, id, mode, original_text) VALUES ($1, $1, $2, $3, $4)
  `, [projectId, scriptId, mode, input.text])
  await client.query(`
    UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1
  `, [projectId])
  const runId = randomUUID()
  const planner = randomUUID()
  const writer = randomUUID()
  const reviewer = randomUUID()
  const durationSeconds = input.durationSeconds ?? defaultDurationSeconds
  await client.query(`
    INSERT INTO manju_domain.agent_runs
      (project_id, id, episode_id, script_id, requested_by, workflow_version, idempotency_key, workflow_key)
    VALUES ($1, $2, $1, $3, $4, $5, $2, $6)
  `, [projectId, runId, scriptId, accountId, workflowVersion, workflowKey])
  if (mode === 'outline') {
    await client.query(
      'INSERT INTO manju_domain.script_outline_settings (project_id, run_id, duration_seconds) VALUES ($1, $2, $3)',
      [projectId, runId, durationSeconds],
    )
  }
  await client.query(`
    INSERT INTO manju_domain.agent_tasks (project_id, run_id, id, role, step_key, state)
    VALUES ($1, $2, $3, 'planner', $6, 'ready'), ($1, $2, $4, 'writer', $7, 'pending'),
           ($1, $2, $5, 'reviewer', $8, 'pending')
  `, [projectId, runId, planner, writer, reviewer, `${workflowKey}.plan`, `${workflowKey}.draft`, `${workflowKey}.review`])
  await client.query(`
    INSERT INTO manju_domain.agent_task_dependencies (project_id, run_id, task_id, upstream_task_id, requires_approval)
    VALUES ($1, $2, $4, $3, false), ($1, $2, $5, $3, false), ($1, $2, $5, $4, false)
  `, [projectId, runId, planner, writer, reviewer])
  return { ...scope, runId, durationSeconds }
}

export async function prepareIdeaStarter(client: PoolClient, projectId: string, accountId: string, text: string) {
  await prepareDraft(client, projectId, accountId, 'idea', { text })
}

async function executeDraftStep(run: DraftRun, claim: StepClaim): Promise<DraftArtifact> {
  const tool = createAgentToolDispatcher(pool, claim.token)
  const planStep = `${run.workflowKey}.plan`
  const draftStep = `${run.workflowKey}.draft`
  const reviewStep = `${run.workflowKey}.review`
  const flow = workflows[run.mode]
  if (claim.step === planStep) {
    const source = await tool('script.draft.source', {})
    if (!('scriptId' in source) || source.scriptId !== run.scriptId || source.mode !== run.mode) throw new Error('Missing draft source')
    return { kind: 'story_plan', payload: flow.plan(source.text, run.durationSeconds) }
  }

  const planning = await tool('handoff.read', { artifactId: claim.inputs[planStep] })
  if (!('artifactId' in planning) || planning.kind !== 'story_plan' || planning.schemaVersion !== 1) {
    throw new Error('Missing story plan')
  }
  if (run.mode === 'outline' && planning.payload.durationSeconds !== run.durationSeconds) {
    throw new Error('Outline plan has the wrong duration')
  }
  if (claim.step === draftStep) {
    return { kind: 'script_proposal', payload: { planId: planning.artifactId, text: flow.write(planning.payload) } }
  }
  if (claim.step !== reviewStep) throw new Error('Unknown draft step')

  const writing = await tool('handoff.read', { artifactId: claim.inputs[draftStep] })
  if (!('artifactId' in writing) || writing.kind !== 'script_proposal' || writing.schemaVersion !== 1) {
    throw new Error('Missing script proposal')
  }
  const source = await tool('script.draft.source', { artifactId: writing.artifactId })
  if (!('scriptId' in source) || source.scriptId !== run.scriptId || source.mode !== run.mode) throw new Error('Missing draft source')
  const proposal = proposalSchema.parse(writing.payload)
  if (proposal.planId !== planning.artifactId) throw new Error('Draft refers to a different story plan')
  const review = flow.review(source.text, planning.payload, proposal.text)
  return { kind: 'review_report', payload: { ...review, planId: planning.artifactId, draftId: writing.artifactId }, proposal }
}

async function publishDraft(client: PoolClient, run: DraftRun, proposal: Proposal, reviewId: string) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE', [run.projectId, run.accountId],
  )
  if (!rowCount) throw new HttpError(404, '找不到这个项目。')
  const previous = await readProjectState(client, run.projectId)
  if (previous.source?.id !== run.scriptId || previous.versions.length) throw new HttpError(409, '这份原始输入已保存草稿。')
  const version = buildScriptVersion(previous.source, 'template', proposal.text)
  await writeProjectState(client, run.projectId, run.accountId, previous, { ...previous, versions: [version] }, false)
  await client.query(`
    INSERT INTO manju_domain.${workflows[run.mode].resultTable}
      (project_id, episode_id, script_id, run_id, draft_version_id, review_id)
    VALUES ($1, $1, $2, $3, $4, $5)
  `, [run.projectId, run.scriptId, run.runId, version.id, reviewId])
  await client.query(`
    UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1
  `, [run.projectId])
  await recordProjectEvent(client, run.projectId, run.accountId, {
    action: workflows[run.mode].auditAction, subjectId: version.id, facts: { runId: run.runId },
  })
}

export async function generateScriptDraft(projectId: string, accountId: string, mode: DraftMode, input?: DraftRequest) {
  const run = await transaction(client => prepareDraft(client, projectId, accountId, mode, input))
  for (let index = 0; index < 3; index++) {
    const claim = await claimWorkflowStep(run)
    if (!claim) break
    let artifact: DraftArtifact
    try {
      artifact = await executeDraftStep(run, claim)
    } catch (error) {
      await finishWorkflowStep(run, claim, 'script_draft_failed')
      if (error instanceof AgentToolError && error.code === 'storage_error') {
        throw new HttpError(503, '暂时无法读取创作任务，请稍后重试。')
      }
      throw new HttpError(422, '草稿未通过审阅，可返回项目继续生成。')
    }
    const publish = artifact.kind === 'review_report'
      ? (client: PoolClient, reviewId: string) => publishDraft(client, run, artifact.proposal, reviewId)
      : undefined
    await finishWorkflowStep(run, claim, artifact, publish)
  }
  const { rowCount } = await pool.query(
    `SELECT 1 FROM manju_domain.${workflows[run.mode].resultTable} WHERE project_id = $1 AND run_id = $2`,
    [run.projectId, run.runId],
  )
  if (!rowCount) throw new HttpError(409, '草稿仍在生成，请稍后继续。')
}
