import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { outlineDuration } from '../shared/domain.ts'
import { creativeIntentSchema } from '../shared/creative-intent.ts'
import { AgentToolError, createAgentToolDispatcher } from './agent-tools.ts'
import { claimWorkflowStep, finishWorkflowStep } from './agent-workflow.ts'
import type { StepClaim, WorkflowRun } from './agent-workflow.ts'
import { recordProjectEvent } from './audit.ts'
import { intentWorkflowTimeoutMs, understandCreativeIntent } from './creative-intent.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { draftIdea, ideaPlanSchema, planIdea, reviewIdea } from './idea-roles.ts'
import { readProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'
import { draftOutline, outlinePlanSchema, planOutline, reviewOutline } from './outline-roles.ts'
import { checkProviderDraft } from './provider-script-review.ts'
import { buildScriptVersion, MAX_SCRIPT_LENGTH } from './script.ts'
import { ensureShortFilmBriefConfirmed, readShortFilmBrief } from './short-film.ts'
import {
  combineTextGeneration, expandWithTextModel, reviewScriptWithTextModel, scriptModelTimeoutMs, textModelActive, TextModelError,
  type ShortFilmScriptTiming,
} from './text-model.ts'

type DraftMode = 'idea' | 'outline'
interface DraftFlow {
  resultTable: 'script_idea_results' | 'script_outline_results'
  auditAction: 'script.idea_draft_created' | 'script.outline_draft_created'
  plan: (text: string, seconds: number) => object
  readSource: (payload: unknown) => string
  write: (payload: unknown) => string
  review: (text: string, payload: unknown, proposal: string) => object
}

const workflows: Record<DraftMode, DraftFlow> = {
  idea: {
    resultTable: 'script_idea_results', auditAction: 'script.idea_draft_created',
    plan: planIdea,
    readSource: (payload) => ideaPlanSchema.parse(payload).premise,
    write: (payload) => draftIdea(ideaPlanSchema.parse(payload)),
    review: (text, payload, proposal) => reviewIdea(text, ideaPlanSchema.parse(payload), proposal),
  },
  outline: {
    resultTable: 'script_outline_results', auditAction: 'script.outline_draft_created',
    plan: planOutline,
    readSource: (payload) => outlinePlanSchema.parse(payload).source,
    write: (payload) => draftOutline(outlinePlanSchema.parse(payload)),
    review: (text, payload, proposal) => reviewOutline(text, outlinePlanSchema.parse(payload), proposal),
  },
}

const workflowVersion = 1
const defaultDurationSeconds = outlineDuration.default
const generationSchema = z.strictObject({ source: z.literal('provider'), model: z.string().min(1).max(128), totalTokens: z.number().int().nonnegative().optional() })
const intentHandoff = z.strictObject({ intent: creativeIntentSchema, generation: generationSchema.optional() })
const proposalSchema = z.strictObject({
  planId: z.uuid(), text: z.string().min(1).max(MAX_SCRIPT_LENGTH),
  generation: generationSchema.optional(), creativeIntent: creativeIntentSchema.optional(),
})
type Proposal = z.infer<typeof proposalSchema>
type WriterSource = 'local' | 'provider'
type DraftRun = WorkflowRun & {
  scriptId: string; mode: DraftMode; durationSeconds: number; writerSource: WriterSource; filmTiming?: ShortFilmScriptTiming
}
type DraftRequest = { text: string; durationSeconds?: number; writerSource?: WriterSource }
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
  const brief = await readShortFilmBrief(client, projectId)
  if (!source) ensureShortFilmBriefConfirmed(brief)
  const filmTiming = brief?.confirmedAt ? {
    durationSeconds: brief.durationSeconds, shotMode: brief.shotMode, aspect: brief.aspect,
    visualStyle: brief.visualStyle, creativeIntent: brief.creativeIntent, confirmedAt: brief.confirmedAt,
  } : undefined

  const scriptId = source?.id ?? randomUUID()
  const scope = { projectId, accountId, scriptId, versionId: null, workflowKey, workflowVersion, mode }
  const { rows: [existing] } = await client.query<{ id: string; duration_seconds: number | null; writer_source: WriterSource | null }>(`
    SELECT run.id, settings.duration_seconds, writer.source AS writer_source FROM manju_domain.agent_runs run
    LEFT JOIN manju_domain.script_outline_settings settings
      ON (settings.project_id, settings.run_id) = (run.project_id, run.id)
    LEFT JOIN manju_domain.script_draft_writers writer
      ON (writer.project_id, writer.run_id) = (run.project_id, run.id)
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
    // Older workflows already wrote with local templates, including runs that still need review.
    const writerSource = existing.writer_source ?? 'local'
    if (input?.writerSource && input.writerSource !== writerSource) {
      throw new HttpError(409, '当前任务已保存写作方式，请继续原任务。')
    }
    return { ...scope, runId: existing.id, durationSeconds, writerSource, filmTiming }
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
  const durationSeconds = input.durationSeconds ?? filmTiming?.durationSeconds ?? defaultDurationSeconds
  const writerSource = input.writerSource ?? (textModelActive ? 'provider' : 'local')
  await client.query(`
    INSERT INTO manju_domain.agent_runs
      (project_id, id, episode_id, script_id, requested_by, workflow_version, idempotency_key, workflow_key)
    VALUES ($1, $2, $1, $3, $4, $5, $2, $6)
  `, [projectId, runId, scriptId, accountId, workflowVersion, workflowKey])
  await client.query(`
    INSERT INTO manju_domain.script_draft_writers (project_id, run_id, source) VALUES ($1, $2, $3)
  `, [projectId, runId, writerSource])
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
  return { ...scope, runId, durationSeconds, writerSource, filmTiming }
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
    if (run.writerSource === 'local') return { kind: 'story_plan', payload: flow.plan(source.text, run.durationSeconds) }
    const interpretation = run.filmTiming?.creativeIntent ? { intent: run.filmTiming.creativeIntent }
      : await understandCreativeIntent({ operation: '将创作材料写成可拍摄剧本', source: source.text, context: run.filmTiming })
    return { kind: 'story_plan', payload: { ...flow.plan(source.text, run.durationSeconds), interpretation } }
  }

  const planning = await tool('handoff.read', { artifactId: claim.inputs[planStep] })
  if (!('artifactId' in planning) || planning.kind !== 'story_plan' || planning.schemaVersion !== 1) {
    throw new Error('Missing story plan')
  }
  if (run.mode === 'outline' && planning.payload.durationSeconds !== run.durationSeconds) {
    throw new Error('Outline plan has the wrong duration')
  }
  const { interpretation: savedIntent, ...plan } = planning.payload
  if (claim.step === draftStep) {
    if (run.writerSource === 'provider') {
      const source = flow.readSource(plan)
      // Plans saved before intent interpretation can still be resumed.
      const interpretation = savedIntent ? intentHandoff.parse(savedIntent)
        : await understandCreativeIntent({ operation: '继续编写剧本', source, context: run.filmTiming })
      const written = await expandWithTextModel(
        run.mode, source, run.durationSeconds, run.filmTiming, plan, interpretation.intent,
      )
      checkProviderDraft(written.text, run.filmTiming)
      return { kind: 'script_proposal', payload: { planId: planning.artifactId, text: written.text,
        generation: combineTextGeneration(written.generation, interpretation.generation ? [interpretation.generation] : []),
        creativeIntent: interpretation.intent } }
    }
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
  if (Boolean(proposal.generation) !== (run.writerSource === 'provider')) throw new Error('Draft writer source mismatch')
  if (proposal.generation && flow.readSource(plan) !== source.text) throw new Error('Draft source did not match the plan')
  if (proposal.generation) {
    // A saved proposal may come from an earlier writer that did not require timing annotations.
    checkProviderDraft(proposal.text)
    const interpretation = proposal.creativeIntent ? { intent: proposal.creativeIntent, generation: undefined }
      : await understandCreativeIntent({ operation: '审阅已有编剧草稿', source: source.text, context: run.filmTiming })
    const reviewed = await reviewScriptWithTextModel(
      run.mode, source.text, plan, proposal.text, run.durationSeconds, run.filmTiming, interpretation.intent,
    )
    const review = checkProviderDraft(reviewed.text, run.filmTiming)
    const finalProposal: Proposal = {
      ...proposal,
      text: reviewed.text,
      creativeIntent: interpretation.intent,
      generation: combineTextGeneration(reviewed.generation, interpretation.generation ? [proposal.generation, interpretation.generation] : [proposal.generation]),
    }
    return {
      kind: 'review_report',
      payload: {
        ...review, planId: planning.artifactId, draftId: writing.artifactId,
        reviewModel: reviewed.generation.model,
      },
      proposal: finalProposal,
    }
  }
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
  const version = {
    ...buildScriptVersion(previous.source, proposal.generation ? 'generated' : 'template', proposal.text),
    ...(proposal.generation ? { generation: proposal.generation } : {}),
  }
  await writeProjectState(client, run.projectId, run.accountId, previous, { ...previous, versions: [version] }, false)
  if (proposal.creativeIntent && run.filmTiming?.confirmedAt) {
    await client.query(`UPDATE manju_domain.short_film_briefs SET creative_intent = $2::jsonb
      WHERE project_id = $1 AND creative_intent IS NULL AND date_trunc('milliseconds', confirmed_at) = $3::timestamptz`,
    [run.projectId, JSON.stringify(proposal.creativeIntent), run.filmTiming.confirmedAt])
  }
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
  const extendedLease = run.writerSource === 'provider' ? {
    steps: [`${run.workflowKey}.plan`, `${run.workflowKey}.draft`, `${run.workflowKey}.review`],
    seconds: (intentWorkflowTimeoutMs + scriptModelTimeoutMs) / 1000 + 30,
  } : undefined
  for (let index = 0; index < 3; index++) {
    const claim = await claimWorkflowStep(run, extendedLease)
    if (!claim) break
    let artifact: DraftArtifact
    try {
      artifact = await executeDraftStep(run, claim)
    } catch (error) {
      await finishWorkflowStep(run, claim, error instanceof TextModelError ? 'text_model_failed' : 'script_draft_failed')
      if (error instanceof TextModelError) throw error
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

function modelWriterLease(run: { workflowKey: string }) {
  // Keep the writer exclusively claimed until its HTTP deadline and the result transaction finish.
  return { step: `${run.workflowKey}.draft`, seconds: (intentWorkflowTimeoutMs + scriptModelTimeoutMs) / 1000 + 30 }
}

export async function rewriteScriptWithModel(projectId: string, accountId: string, baseVersionId: string, requestId: string) {
  const workflowKey = 'script.model_rewrite'
  const scope = { projectId, accountId, versionId: baseVersionId, workflowKey, workflowVersion }
  const prepared = await transaction(async (client) => {
    const { rows: [project] } = await client.query<{ archived_at: Date | null }>(`
      SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE
    `, [projectId, accountId])
    if (!project) throw new HttpError(404, '找不到这个项目。')
    if (project.archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
    const { rows: [previousRun] } = await client.query<{
      id: string; script_version_id: string | null; workflow_key: string; version_id: string | null
    }>(`
      SELECT run.id, run.script_version_id, run.workflow_key, result.version_id
      FROM manju_domain.agent_runs run
      LEFT JOIN manju_domain.script_model_rewrite_results result
        ON (result.project_id, result.run_id) = (run.project_id, run.id)
      WHERE run.project_id = $1 AND run.idempotency_key = $2
    `, [projectId, requestId])
    if (previousRun && (previousRun.script_version_id !== baseVersionId || previousRun.workflow_key !== workflowKey)) {
      throw new HttpError(409, '这次生成请求已用于其他剧本，请重新提交。')
    }
    if (previousRun?.version_id) return null
    if (!textModelActive) throw new TextModelError(503, '请保存文本模型设置并重新打开片场，然后用模型重写。')
    const record = await readProjectState(client, projectId)
    const { source, versions, shortFilm } = record
    const base = versions.find(version => version.id === baseVersionId)
    if (!source || base?.sourceId !== source.id) throw new HttpError(404, '找不到要重写的剧本版本。')
    if (source.mode === 'import') throw new HttpError(422, '导入的原稿可以编辑成新版本。模型重写用于创意和大纲。')
    ensureShortFilmBriefConfirmed(shortFilm)
    const runId = previousRun?.id ?? randomUUID()
    if (!previousRun) {
      await client.query(`
        INSERT INTO manju_domain.agent_runs
          (project_id, id, episode_id, script_id, script_version_id, requested_by, workflow_version, idempotency_key, workflow_key)
        VALUES ($1, $2, $1, $3, $4, $5, $6, $7, $8)
      `, [projectId, runId, source.id, baseVersionId, accountId, workflowVersion, requestId, workflowKey])
      await client.query(`
        INSERT INTO manju_domain.agent_tasks (project_id, run_id, id, role, step_key, state)
        VALUES ($1, $2, $3, 'writer', $4, 'ready')
      `, [projectId, runId, randomUUID(), `${workflowKey}.draft`])
    }
    return { run: { ...scope, runId }, source, shortFilm }
  })
  if (!prepared) return
  const { run, source, shortFilm } = prepared
  const claim = await claimWorkflowStep(run, modelWriterLease(run))
  if (!claim) {
    const written = await pool.query('SELECT 1 FROM manju_domain.script_model_rewrite_results WHERE project_id = $1 AND run_id = $2', [projectId, run.runId])
    if (written.rowCount) return
    throw new HttpError(409, '正在生成剧本，请稍后继续查看。')
  }
  let written: Awaited<ReturnType<typeof expandWithTextModel>>
  try {
    // Only idea and outline sources reach this point. The original remains linked to the new version.
    const interpretation = shortFilm?.creativeIntent ? { intent: shortFilm.creativeIntent, generation: undefined }
      : await understandCreativeIntent({ operation: '按创意或大纲重新编写剧本', source: source.text, context: shortFilm?.synopsis })
    written = await expandWithTextModel(source.mode === 'outline' ? 'outline' : 'idea', source.text, shortFilm?.durationSeconds, shortFilm, undefined, interpretation.intent)
    if (interpretation.generation) written.generation = combineTextGeneration(written.generation, [interpretation.generation])
    checkProviderDraft(written.text, shortFilm)
  } catch (error) {
    await finishWorkflowStep(run, claim, 'text_model_failed')
    throw error
  }
  await finishWorkflowStep(run, claim, { kind: 'script_proposal', payload: { baseVersionId, ...written } }, async (client) => {
    const { rowCount } = await client.query('SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE', [projectId, accountId])
    if (!rowCount) throw new HttpError(404, '找不到这个项目。')
    const previous = await readProjectState(client, projectId)
    const version = { ...buildScriptVersion(source, 'generated', written.text), baseVersionId, generation: written.generation }
    await writeProjectState(client, projectId, accountId, previous, { ...previous, versions: [...previous.versions, version] }, false)
    await client.query(`
      INSERT INTO manju_domain.script_model_rewrite_results (project_id, episode_id, run_id, version_id)
      VALUES ($1, $1, $2, $3)
    `, [projectId, run.runId, version.id])
    await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [projectId])
  })
}
