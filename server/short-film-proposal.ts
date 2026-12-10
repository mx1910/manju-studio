import { createHash, randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { ScriptTextGeneration, ShortFilmBrief } from '../shared/domain.ts'
import { shortFilmDuration, shortFilmStyleLimit, shortFilmSynopsisLimit } from '../shared/domain.ts'
import { recordProjectEvent } from './audit.ts'
import { understandCreativeIntent } from './creative-intent.ts'
import { pool, transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readShortFilmBrief } from './short-film.ts'
import { combineTextGeneration, requestTextCompletion, scriptModelTimeoutMs, textModelActive, TextModelError } from './text-model.ts'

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

const sectionLimit = 8_000
const summaryLimit = 800

function scriptSections(source: string) {
  const sections: string[] = []
  let start = 0
  while (source.length - start > sectionLimit) {
    let end = start + sectionLimit
    // Prefer a line break near the limit and keep supplementary characters intact.
    const lineEnd = source.lastIndexOf('\n', end - 1)
    if (lineEnd >= end - 1000) end = lineEnd + 1
    else if (/[\uD800-\uDBFF]/u.test(source[end - 1])) end--
    sections.push(source.slice(start, end))
    start = end
  }
  sections.push(source.slice(start))
  return sections
}

async function requestProposal(brief: ShortFilmBrief, title: string, instruction: string | undefined, renewLease: () => Promise<void>) {
  const sections = scriptSections(brief.sourceText)
  const summaries: string[] = []
  const generations: ScriptTextGeneration[] = []
  if (sections.length > 1) {
    for (const [index, section] of sections.entries()) {
      const summary = await requestTextCompletion([
        { role: 'system', content: '从连续剧本的当前片段提取事实，保留人物关系、关键事件及因果、原意、结局和原文明确的制作要求。若有修改要求，请保留相关线索。每个关键事实旁用引号逐字摘录该段的简短原句，尤其保留否定词、是否保持状态，以及物件由谁独立使用。后续会对照原文核查。按发生顺序写事实笔记，最多 800 个字符。' },
        { role: 'user', content: JSON.stringify({ part: index + 1, parts: sections.length, section, instruction }) },
      ])
      if (summary.text.length > summaryLimit) throw new TextModelError(502, '文本模型返回的分段笔记过长，需求卡尚未保存。')
      summaries.push(summary.text)
      generations.push(summary.generation)
      await renewLease()
    }
  }
  const current = { title, synopsis: brief.synopsis, durationSeconds: brief.durationSeconds, aspect: brief.aspect, visualStyle: brief.visualStyle }
  const { intent, generation } = await understandCreativeIntent({
    operation: '制定短片需求卡', source: summaries.length ? summaries.join('\n') : brief.sourceText,
    instruction, context: { current, previousIntent: brief.creativeIntent, sourceMode: brief.sourceMode },
  }, renewLease, brief.sourceText)
  generations.push(generation)
  await renewLease()
  const messages: Parameters<typeof requestTextCompletion>[0] = [
    {
      role: 'system',
      content: [
        '依照这次已经核对的 creativeIntent 制定需求。保留动作的真正对象、未做的动作、初态和末态；将固定设施放回场景，不为了可视化一句话或表达一种心情而凭空添置道具或人物。',
        '你是资深中文短片制片、故事编辑和视觉开发负责人。你的任务是把创作者的创意或剧本整理成可供编剧、资产设计和导演共同执行的短片需求卡。',
        '先完整理解输入中的人物、关系、因果、关键物件、情绪方向和结局。剧本输入按原稿对待，完整保留全部重要事件与结局。创意输入保留核心创意后发展出清晰、具体、有辨识度的故事方向，不套用现成套路。',
        '梗概交代作品观察谁或什么、从哪种状态开始、发生了什么变化、结束时观众看见或听见什么。人物驱动的戏写出行动、阻力与选择；纪实、无人、抒情或非线性作品沿用原稿的事实、过程和叙述次序，保持有意的静默、留白和开放结尾。',
        '检查人物行动是否有动机，冲突是否来自人物与处境，结局是否由前面的选择和线索推出。悬疑、反转或情感回收需要具体铺垫，题材不需要时不要强行添加。',
        '根据用户原文确定需求卡中的时长、画幅和视觉风格。用户明确指定的设置优先保留；缺失项才参考当前填写值。视觉风格写出具体媒介、色彩、线条或材质和光线特征，避免只写“高级”“电影感”之类空泛词。',
        instruction ? '本次包含创作者的定向修改要求。以当前需求卡和原始输入为基线，只调整要求涉及的内容，并确保其它人物、事件、结局和已确认设置一致。' : '',
        `只输出一个符合 JSON 语法的对象，包含 title（120 字以内）、synopsis（完整梗概，最多 ${shortFilmSynopsisLimit} 字）、durationSeconds（15 至 180 的整数秒，不带引号或单位）、aspect（只填 "9:16"、"16:9" 或 "1:1"）、visualStyle（具体的视觉风格，最多 ${shortFilmStyleLimit} 字）。`,
        'synopsis 字段须足以让编剧复原作品的起点、关键进程和结尾；有明确的动作、动机、线索或高潮选择时准确保留。不要在 JSON 外输出解释，不要写对白、分镜或制作建议。',
      ].filter(Boolean).join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        current, creativeIntent: intent,
        inputType: brief.sourceMode === 'idea' ? '创意' : '剧本',
        ...(summaries.length ? { orderedScriptNotes: summaries } : { input: brief.sourceText }),
        ...(instruction ? { instruction } : {}),
      }),
    },
  ]
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await requestTextCompletion(messages)
    const body = response.text.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1')
    let parsed: unknown
    try { parsed = JSON.parse(body) } catch { /* Give the provider one opportunity to return valid JSON. */ }
    const validated = proposalSchema.safeParse(parsed)
    if (validated.success) return { proposal: validated.data, creativeIntent: intent, generation: combineTextGeneration(response.generation, generations) }
    if (attempt === 0) {
      generations.push(response.generation)
      await renewLease()
      messages.push({ role: 'user', content: JSON.stringify({
        instruction: '按之前的格式修正有误字段。保留已核对的原意与其余设定；返回完整 JSON 对象。',
        previousProposal: response.text, fieldErrors: validated.error.issues.map(issue => ({ field: issue.path, reason: issue.message })),
      }) })
    }
  }
  throw new TextModelError(502, '文本模型两次未能返回有效的短片需求，当前填写的内容已保留。')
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
      VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6 * interval '1 millisecond', 'running')
      ON CONFLICT (project_id, request_id) DO UPDATE
      SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, state = 'running'
    `, [projectId, requestId, revision, instructionHash, lease, scriptModelTimeoutMs + 30_000])
    return { brief, title: project.title }
  })
  if (!prepared) return

  const scope = [projectId, requestId, lease]
  try {
    const { proposal, generation, creativeIntent } = await requestProposal(prepared.brief, prepared.title, rewrite, async () => {
      const { rowCount } = await pool.query(`
        UPDATE manju_domain.short_film_proposals AS proposal
        SET lease_until = clock_timestamp() + $4 * interval '1 millisecond'
        FROM public.projects AS project
        WHERE proposal.project_id = $1 AND proposal.request_id = $2 AND proposal.lease_token = $3
          AND proposal.state = 'running' AND proposal.lease_until > clock_timestamp()
          AND project.id = proposal.project_id AND project.revision = proposal.input_revision AND project.archived_at IS NULL
      `, [...scope, scriptModelTimeoutMs + 30_000])
      if (!rowCount) throw new HttpError(409, '本次生成已过期或需求已修改，请刷新后重试。')
    })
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
        SET synopsis = $2, duration_seconds = $3, aspect = $4, visual_style = $5, creative_intent = $6::jsonb WHERE project_id = $1
      `, [projectId, proposal.synopsis, proposal.durationSeconds, proposal.aspect, proposal.visualStyle, JSON.stringify(creativeIntent)])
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
