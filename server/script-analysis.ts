import { createHash } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { AgentToolError, createAgentToolDispatcher } from './agent-tools.ts'
import { claimWorkflowStep, finishWorkflowStep, prepareVersionWorkflow } from './agent-workflow.ts'
import type { StepClaim, VersionWorkflowRun } from './agent-workflow.ts'
import { recordProjectEvent } from './audit.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { classifyScriptLine, parseSceneSegments } from './script.ts'

const extractStep = 'script.analysis.extract'
const reviewStep = 'script.analysis.review'
const segmentSchema = z.strictObject({
  kind: z.enum(['action', 'dialogue', 'narration']),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  speaker: z.string().min(1).max(64).optional(),
})
const analysisSchema = z.strictObject({
  versionId: z.uuid(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
  scenes: z.array(z.strictObject({ id: z.uuid(), segments: z.array(segmentSchema) })),
})

export type ScriptAnalysis = z.infer<typeof analysisSchema>
type Artifact =
  | { kind: 'script_analysis'; payload: ScriptAnalysis }
  | { kind: 'review_report'; payload: { versionId: string; analysisId: string; sourceHash: string; verdict: 'passed' } }

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function verifySegments(text: string, start: number, end: number, segments: ScriptAnalysis['scenes'][number]['segments']) {
  let index = 0
  let groupEnd: number | null = null
  for (const match of text.slice(start, end).matchAll(/[^\r\n]+/gu)) {
    const lineStart = start + match.index
    const lineEnd = lineStart + match[0].length
    const expected = classifyScriptLine(match[0])
    const segment = segments[index]
    if (!expected) {
      if (groupEnd !== null || (segment && segment.start < lineEnd)) throw new Error('Analysis covers structural metadata')
      continue
    }
    if (!segment || segment.kind !== expected.kind || segment.speaker !== expected.speaker
      || segment.end < lineEnd || segment.end > end
      || (groupEnd === null && segment.start !== lineStart)) {
      throw new Error('Analysis omits or mislabels a source line')
    }
    if (groupEnd !== null && (segment.kind !== 'action' || !/^(?:\r\n|\r|\n)$/u.test(text.slice(groupEnd, lineStart)))) {
      throw new Error('Analysis combines unrelated source lines')
    }
    groupEnd = segment.end === lineEnd ? null : lineEnd
    if (groupEnd === null) index++
  }
  if (groupEnd !== null || index !== segments.length) throw new Error('Analysis has extra content')
}

async function executeStep(claim: StepClaim): Promise<Artifact> {
  const tool = createAgentToolDispatcher(pool, claim.token)
  if (claim.step === extractStep) {
    const source = await tool('script.structure.source', {})
    if (!('scenes' in source)) throw new Error('Missing structured script source')
    const scenes = source.scenes.map(({ id, start, end }) => ({
      id,
      segments: parseSceneSegments(source.text.slice(start, end), start).map(({ text: _text, ...segment }) => segment),
    }))
    return { kind: 'script_analysis', payload: { versionId: source.versionId, sourceHash: hash(source.text), scenes } }
  }

  if (claim.step !== reviewStep) throw new Error('Unknown analysis step')
  const artifactId = claim.inputs[extractStep]
  const handoff = await tool('handoff.read', { artifactId })
  const source = await tool('script.structure.source', { artifactId })
  if (!('scenes' in source) || !('artifactId' in handoff) || handoff.kind !== 'script_analysis' || handoff.schemaVersion !== 1) {
    throw new Error('Missing exact script-analysis input')
  }
  const proposal = analysisSchema.parse(handoff.payload)
  if (proposal.versionId !== source.versionId || proposal.sourceHash !== hash(source.text)
    || source.scenes.length !== proposal.scenes.length) throw new Error('Script analysis refers to a different version')

  let sceneEnd = 0
  for (const [index, scene] of source.scenes.entries()) {
    const proposed = proposal.scenes[index]
    if (scene.id !== proposed.id || scene.start !== sceneEnd || scene.end <= scene.start || scene.end > source.text.length) {
      throw new Error('Script analysis has inconsistent scene coverage')
    }
    sceneEnd = scene.end
    verifySegments(source.text, scene.start, scene.end, proposed.segments)
  }
  if (sceneEnd !== source.text.length) throw new Error('Script analysis did not cover the full source')
  return {
    kind: 'review_report',
    payload: { versionId: proposal.versionId, analysisId: handoff.artifactId, sourceHash: proposal.sourceHash, verdict: 'passed' },
  }
}

async function publishAnalysis(client: PoolClient, run: VersionWorkflowRun, analysisId: string, reviewId: string) {
  await client.query(
    'INSERT INTO manju_domain.script_analyses (project_id, episode_id, script_version_id, run_id, analysis_id, review_id) VALUES ($1, $1, $2, $3, $4, $5)',
    [run.projectId, run.versionId, run.runId, analysisId, reviewId],
  )
  await client.query(
    'UPDATE public.projects SET revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1', [run.projectId],
  )
  await recordProjectEvent(client, run.projectId, run.accountId, {
    action: 'script.analysis_completed', subjectId: run.versionId, facts: { runId: run.runId },
  })
}

export async function analyzeScriptVersion(projectId: string, versionId: string, accountId: string) {
  const run = await prepareVersionWorkflow(projectId, versionId, accountId, 'script.analysis')
  for (let index = 0; index < 2; index++) {
    const claim = await claimWorkflowStep(run)
    if (!claim) break
    let artifact: Artifact
    try {
      artifact = await executeStep(claim)
    } catch (error) {
      await finishWorkflowStep(run, claim, 'script_analysis_failed')
      if (error instanceof AgentToolError && error.code === 'storage_error') {
        throw new HttpError(503, '暂时无法读取分析任务的数据，请稍后重试。')
      }
      throw new HttpError(422, '分析未通过原文核对，请检查剧本后重试。')
    }
    const publish = artifact.kind === 'review_report'
      ? (client: PoolClient, reviewId: string) => publishAnalysis(client, run, artifact.payload.analysisId, reviewId)
      : undefined
    await finishWorkflowStep(run, claim, artifact, publish)
  }
  const { rowCount } = await pool.query(`
    SELECT 1 FROM manju_domain.script_analyses WHERE (project_id, run_id, script_version_id) = ($1, $2, $3)
  `, [run.projectId, run.runId, run.versionId])
  if (!rowCount) throw new HttpError(409, '当前分析尚未完成，请稍后重试。')
}
