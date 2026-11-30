import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ScriptTextGeneration, ShortFilmBrief } from '../shared/domain.ts'
import { shortFilmDuration, shortFilmStyleLimit, shortFilmSynopsisLimit } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readShortFilmBrief } from './short-film.ts'
import { requestTextCompletion, textModelActive, TextModelError } from './text-model.ts'

const text = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const proposalSchema = z.object({
  title: text(120),
  synopsis: text(shortFilmSynopsisLimit),
  durationSeconds: z.number().int().min(shortFilmDuration.min).max(shortFilmDuration.max),
  aspect: z.enum(['9:16', '16:9', '1:1']),
  visualStyle: text(shortFilmStyleLimit),
})

async function ownedBrief(client: PoolClient, projectId: string, accountId: string) {
  const { rows: [project] } = await client.query<{ title: string; revision: number; archived_at: Date | null }>(`
    SELECT p.title, p.revision, p.archived_at
    FROM public.projects p
    WHERE p.id = $1 AND p.owner_id = $2 AND NOT EXISTS (
      SELECT 1 FROM manju_domain.drama_series_episodes episode WHERE episode.project_id = p.id
    )
    FOR UPDATE OF p
  `, [projectId, accountId])
  const brief = project ? await readShortFilmBrief(client, projectId) : undefined
  if (!project || !brief) throw new HttpError(404, '找不到这个剧情短片。')
  return { project, brief }
}

function sourceForProposal(brief: ShortFilmBrief) {
  const { sourceText } = brief
  if (sourceText.length <= 12_000) return sourceText
  const beginning = sourceText.slice(0, 10_000).replace(/[\uD800-\uDBFF]$/u, '')
  const ending = sourceText.slice(-2_000).replace(/^[\uDC00-\uDFFF]/u, '')
  return beginning + '\n\n〔剧本中段省略〕\n\n' + ending
}

async function requestProposal(brief: ShortFilmBrief, title: string, instruction?: string) {
  const response = await requestTextCompletion([
    {
      role: 'system',
      content: '你是中文剧情短片制片。根据创意或剧本拟定一张可修改的创作需求卡，保留已有情节、人物和结局。有修改要求时在现有需求卡上处理。尊重用户明确写出的时长、画幅和画风，缺少偏好时参考当前设置。只输出 JSON 对象：title（短标题）、synopsis（完整梗概）、durationSeconds（15–180 的整数秒）、aspect（9:16、16:9 或 1:1）、visualStyle（简洁的中文画风）。不要写对白或分镜。',
    },
    {
      role: 'user',
      content: JSON.stringify({
        current: { title, synopsis: brief.synopsis, durationSeconds: brief.durationSeconds, aspect: brief.aspect, visualStyle: brief.visualStyle },
        inputType: brief.sourceMode === 'idea' ? '创意' : '剧本',
        input: sourceForProposal(brief),
        ...(instruction ? { instruction } : {}),
      }),
    },
  ])
  try {
    const body = response.text.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1')
    return { proposal: proposalSchema.parse(JSON.parse(body)), generation: response.generation }
  } catch {
    throw new TextModelError(502, '文本模型没有返回有效的短片需求。当前填写的内容已保留，可以重新生成。')
  }
}

export async function readShortFilmProposal(client: PoolClient, projectId: string) {
  const { rows: [row] } = await client.query<{ generation: ScriptTextGeneration }>(`
    SELECT jsonb_strip_nulls(jsonb_build_object(
      'source', 'provider', 'model', model_id, 'totalTokens', total_tokens
    )) AS generation
    FROM manju_domain.short_film_proposals
    WHERE project_id = $1 AND state = 'succeeded'
    ORDER BY completed_at DESC, request_id LIMIT 1
  `, [projectId])
  return row?.generation
}

export async function proposeShortFilm(projectId: string, accountId: string, revision: number, requestId: string, instruction?: string) {
  const rewrite = instruction === undefined ? undefined : text(2000).parse(instruction)
  const instructionHash = createHash('sha256').update(rewrite ?? '').digest('hex')
  const lease = randomUUID()
  const prepared = await transaction(async client => {
    const { project, brief } = await ownedBrief(client, projectId, accountId)
    const { rows: [existing] } = await client.query<{ input_revision: number; instruction_hash: string; state: string }>(`
      SELECT input_revision, instruction_hash, state FROM manju_domain.short_film_proposals
      WHERE project_id = $1 AND request_id = $2
    `, [projectId, requestId])
    if (existing && (existing.input_revision !== revision || existing.instruction_hash !== instructionHash)) {
      throw new HttpError(409, '这次请求对应另一版创作需求，请刷新后重试。')
    }
    if (existing?.state === 'succeeded') return null
    if (project.archived_at || brief.confirmedAt || project.revision !== revision) {
      throw new HttpError(409, '短片需求的状态已变化，请刷新后再生成。')
    }
    if (!textModelActive) throw new TextModelError(503, '请先配置文本模型，保存后重新打开片场。')
    const pending = await client.query(`
      SELECT 1 FROM manju_domain.short_film_proposals
      WHERE project_id = $1 AND state = 'running' AND lease_until > clock_timestamp()
    `, [projectId])
    if (pending.rowCount) throw new HttpError(409, '正在生成短片需求，请稍后继续。')
    await client.query(`
      INSERT INTO manju_domain.short_film_proposals
        (project_id, request_id, input_revision, instruction_hash, lease_token, lease_until, state)
      VALUES ($1, $2, $3, $4, $5, clock_timestamp() + interval '35 seconds', 'running')
      ON CONFLICT (project_id, request_id) DO UPDATE
      SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, state = 'running'
    `, [projectId, requestId, revision, instructionHash, lease])
    return { brief, title: project.title }
  })
  if (!prepared) return

  const scope = [projectId, requestId, lease]
  try {
    const { proposal, generation } = await requestProposal(prepared.brief, prepared.title, rewrite)
    await transaction(async client => {
      const { project, brief } = await ownedBrief(client, projectId, accountId)
      if (project.archived_at || brief.confirmedAt || project.revision !== revision) {
        throw new HttpError(409, '生成期间短片需求已修改。已有修改已保留。')
      }
      const completed = await client.query(`
        UPDATE manju_domain.short_film_proposals
        SET state = 'succeeded', model_id = $4, total_tokens = $5, completed_at = clock_timestamp()
        WHERE project_id = $1 AND request_id = $2 AND lease_token = $3
          AND state = 'running' AND lease_until > clock_timestamp()
      `, [...scope, generation.model, generation.totalTokens ?? null])
      if (!completed.rowCount) throw new HttpError(409, '本次生成已超时，请查看供应商记录后重试。')
      await client.query(`
        UPDATE manju_domain.short_film_briefs
        SET synopsis = $2, duration_seconds = $3, aspect = $4, visual_style = $5 WHERE project_id = $1
      `, [projectId, proposal.synopsis, proposal.durationSeconds, proposal.aspect, proposal.visualStyle])
      await client.query(`
        UPDATE public.projects SET title = $2, revision = revision + 1, updated_at = clock_timestamp() WHERE id = $1
      `, [projectId, proposal.title])
      if (proposal.title !== project.title) {
        await client.query('UPDATE manju_domain.projects SET title = $2 WHERE id = $1', [projectId, proposal.title])
      }
      await recordProjectEvent(client, projectId, accountId, {
        action: 'project.short_film_brief_saved', subjectId: projectId, facts: { confirmed: false },
      })
    })
  } catch (error) {
    await transaction(async client => {
      await client.query(`
        UPDATE manju_domain.short_film_proposals SET state = 'failed'
        WHERE project_id = $1 AND request_id = $2 AND lease_token = $3 AND state = 'running'
      `, scope)
    })
    throw error
  }
}
