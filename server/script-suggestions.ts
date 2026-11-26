import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { AgentToolError, createAgentToolDispatcher } from './agent-tools.ts'
import { claimWorkflowStep, finishWorkflowStep, prepareVersionWorkflow } from './agent-workflow.ts'
import type { StepClaim, VersionWorkflowRun } from './agent-workflow.ts'
import { recordProjectEvent } from './audit.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import { writeProjectState } from './model/write-project.ts'
import { buildScriptVersion } from './script.ts'
import { proposeScriptSuggestions, reviewScriptSuggestions } from './script-suggestion-roles.ts'

const workflowKey = 'script.suggestions'
const writerStep = `${workflowKey}.extract`
type Proposal = ReturnType<typeof reviewScriptSuggestions>
type Decision = 'accepted' | 'rejected'
type SuggestionArtifact =
  | { kind: 'script_suggestions'; payload: Proposal }
  | { kind: 'review_report'; payload: { versionId: string; proposalId: string; count: number; verdict: 'pass' }; proposal: Proposal }

async function executeStep(run: VersionWorkflowRun, claim: StepClaim): Promise<SuggestionArtifact> {
  const tool = createAgentToolDispatcher(pool, claim.token)
  if (claim.step === writerStep) {
    const source = await tool('script.structure.source', {})
    if (!('scenes' in source) || source.versionId !== run.versionId) throw new Error('Missing suggestion source')
    return { kind: 'script_suggestions', payload: proposeScriptSuggestions(run.versionId, source.text) }
  }

  if (claim.step !== `${workflowKey}.review`) throw new Error('Unknown suggestion step')
  const artifactId = claim.inputs[writerStep]
  const handoff = await tool('handoff.read', { artifactId })
  const source = await tool('script.structure.source', { artifactId })
  if (!('scenes' in source) || source.versionId !== run.versionId || !('artifactId' in handoff)
    || handoff.kind !== 'script_suggestions' || handoff.schemaVersion !== 1) {
    throw new Error('Missing scoped suggestion handoff')
  }
  const proposal = reviewScriptSuggestions(run.versionId, source.text, handoff.payload)
  return {
    kind: 'review_report',
    payload: { versionId: run.versionId, proposalId: handoff.artifactId, count: proposal.items.length, verdict: 'pass' },
    proposal,
  }
}

async function publishSuggestions(
  client: PoolClient,
  run: VersionWorkflowRun,
  report: Extract<SuggestionArtifact, { kind: 'review_report' }>,
  reviewId: string,
) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE', [run.projectId, run.accountId],
  )
  if (!rowCount) throw new HttpError(404, '找不到这个项目。')
  await client.query(`
    INSERT INTO manju_domain.script_suggestion_sets (project_id, episode_id, script_version_id, run_id, proposal_id, review_id)
    VALUES ($1, $1, $2, $3, $4, $5)
  `, [run.projectId, run.versionId, run.runId, report.payload.proposalId, reviewId])
  const items = report.proposal.items.map((item, index) => ({
    ...item, id: randomUUID(), ordinal: index + 1, source_start: item.start, source_end: item.end,
  }))
  await client.query(`
    INSERT INTO manju_domain.script_suggestions
      (project_id, episode_id, script_version_id, id, ordinal, type, source_start, source_end, excerpt, replacement, reason, impact)
    SELECT $1, $1, $2, id, ordinal, type, source_start, source_end, excerpt, replacement, reason, impact
    FROM jsonb_to_recordset($3::jsonb) AS item(
      id uuid, ordinal integer, type text, source_start integer, source_end integer,
      excerpt text, replacement text, reason text, impact text
    )
  `, [run.projectId, run.versionId, JSON.stringify(items)])
  await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [run.projectId])
  await recordProjectEvent(client, run.projectId, run.accountId, {
    action: 'script.suggestions_ready', subjectId: run.versionId, facts: { runId: run.runId },
  })
}

export async function generateScriptSuggestions(projectId: string, versionId: string, accountId: string) {
  const run = await prepareVersionWorkflow(projectId, versionId, accountId, workflowKey)
  for (let index = 0; index < 2; index++) {
    const claim = await claimWorkflowStep(run)
    if (!claim) break
    let artifact: SuggestionArtifact
    try {
      artifact = await executeStep(run, claim)
    } catch (error) {
      await finishWorkflowStep(run, claim, 'script_suggestions_failed')
      if (error instanceof AgentToolError && error.code === 'storage_error') {
        throw new HttpError(503, '暂时无法读取剧本，请稍后重试。')
      }
      throw new HttpError(422, '优化建议未通过原文核对，请稍后重试。')
    }
    const publish = artifact.kind === 'review_report'
      ? (client: PoolClient, reviewId: string) => publishSuggestions(client, run, artifact, reviewId)
      : undefined
    await finishWorkflowStep(run, claim, artifact, publish)
  }
  const { rowCount } = await pool.query(`
    SELECT 1 FROM manju_domain.script_suggestion_sets WHERE (project_id, script_version_id, run_id) = ($1, $2, $3)
  `, [projectId, versionId, run.runId])
  if (!rowCount) throw new HttpError(409, '优化建议仍在处理中，请稍后重试。')
}

function splitsCharacter(text: string, offset: number) {
  const previous = text.charCodeAt(offset - 1)
  const next = text.charCodeAt(offset)
  return (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) || (previous === 13 && next === 10)
}

export async function decideScriptSuggestion(
  projectId: string, versionId: string, suggestionId: string, accountId: string, decision: Decision,
) {
  await transaction(async (client) => {
    const { rowCount } = await client.query(
      'SELECT 1 FROM public.projects WHERE id = $1 AND owner_id = $2 FOR UPDATE', [projectId, accountId],
    )
    if (!rowCount) throw new HttpError(404, '找不到这条优化建议。')
    const scope = [projectId, versionId, suggestionId]
    const { rows: [suggestion] } = await client.query<{
      script_id: string; source_start: number; source_end: number; excerpt: string; replacement: string; decision: Decision | null
    }>(`
      SELECT version.script_id, s.source_start, s.source_end, s.excerpt, s.replacement, decision.decision
      FROM manju_domain.script_suggestions s
      JOIN manju_domain.script_versions version
        ON (version.project_id, version.episode_id, version.id) = (s.project_id, s.episode_id, s.script_version_id)
      LEFT JOIN manju_domain.script_suggestion_decisions decision
        ON (decision.project_id, decision.episode_id, decision.script_version_id, decision.suggestion_id)
          = (s.project_id, s.episode_id, s.script_version_id, s.id)
      WHERE (s.project_id, s.episode_id, s.script_version_id, s.id) = ($1, $1, $2, $3)
    `, scope)
    if (!suggestion) throw new HttpError(404, '找不到这条优化建议。')
    if (suggestion.decision) {
      if (suggestion.decision !== decision) throw new HttpError(409, '这条建议已经处理。')
      return
    }

    let draftId: string | null = null
    if (decision === 'accepted') {
      const previous = await readProjectState(client, projectId)
      const base = previous.versions.find((version) => version.id === versionId)
      if (!base || !previous.source || previous.source.id !== suggestion.script_id) throw new HttpError(404, '找不到建议对应的剧本版本。')
      const { source_start: start, source_end: end, excerpt, replacement } = suggestion
      if (start < 0 || end <= start || end > base.text.length || base.text.slice(start, end) !== excerpt
        || splitsCharacter(base.text, start) || splitsCharacter(base.text, end)) {
        throw new HttpError(409, '建议引用的原文位置无效。')
      }
      const text = base.text.slice(0, start) + replacement + base.text.slice(end)
      const draft = { ...buildScriptVersion(previous.source, 'edited', text), baseVersionId: base.id }
      await writeProjectState(client, projectId, accountId, previous, { ...previous, versions: [...previous.versions, draft] }, false)
      draftId = draft.id
    }

    await client.query(`
      INSERT INTO manju_domain.script_suggestion_decisions
        (project_id, episode_id, script_version_id, suggestion_id, decision, script_id, draft_version_id, decided_by)
      VALUES ($1, $1, $2, $3, $4, $5, $6, $7)
    `, [...scope, decision, suggestion.script_id, draftId, accountId])
    await client.query('UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [projectId])
    await recordProjectEvent(client, projectId, accountId, {
      action: 'script.suggestion_decided', subjectId: suggestionId, facts: { versionId, decision },
    })
  })
}
