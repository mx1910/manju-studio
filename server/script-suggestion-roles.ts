import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HttpError } from './http.ts'
import { classifyScriptLine, MAX_SCRIPT_LENGTH } from './script.ts'

const maxItems = 15
const sourcePosition = z.number().int().nonnegative().max(MAX_SCRIPT_LENGTH)
const proposalItemSchema = z.strictObject({
  type: z.enum(['action', 'dialogue', 'format']),
  start: sourcePosition,
  end: sourcePosition,
  excerpt: z.string().min(1).max(MAX_SCRIPT_LENGTH),
  replacement: z.string().min(1).max(MAX_SCRIPT_LENGTH),
  reason: z.string().min(1).max(240),
  impact: z.string().min(1).max(240),
})

export const suggestionProposalSchema = z.strictObject({
  versionId: z.uuid(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
  items: z.array(proposalItemSchema).max(maxItems),
})
export type ProposalItem = z.infer<typeof proposalItemSchema>
type Proposal = z.infer<typeof suggestionProposalSchema>
type Change = Omit<ProposalItem, 'start' | 'end' | 'excerpt'>

const actionLabels = /^(?:动作|行动|场景动作|场景描述|画面|舞台指示|action|description|stage directions?)$/iu
const protectedLabels = /^(?:创意|原文|原稿|片名|剧名|标题|副标题|作者|大纲|故事梗概|情节|背景|设定|主题|人物|角色|出场人物|出场角色|主要人物|主要角色|地点|拍摄地点|场景地点|时间|时长|场景|场次|分场|镜头|镜号|开场|开端|起因|发展|转折|高潮|结尾|结局|尾声|字幕|音效|备注|说明|提示|导演备注|导演提示|分镜备注|制片备注|风格|参考|premise|outline|summary|title|subtitle|cast|characters|location|time|duration|theme|ending|note|notes|shot)$/iu
const decoration = /^(?:#{1,6}(?:\s|$)|[-_=*—─━]{3,}[ \t]*$|【[^】]+】[ \t]*$|\[[^\]]+\][ \t]*$|(?:场[０-９0-9零〇一二三四五六七八九十百]+|第[０-９0-9零〇一二三四五六七八九十百]+(?:章|节|段)|第[０-９0-9一二三四五六七八九十]+镜)(?:\s|[：:]|$))/u
const quotedOrDirected = /[“”「」『』"（）()【】\[\]《》]/u
const sourceCharacters = /[\0\uD800-\uDFFF]/u

function checkedSource(versionId: string, text: string) {
  if (!z.uuid().safeParse(versionId).success || !text.trim() || text.length > MAX_SCRIPT_LENGTH || sourceCharacters.test(text)) {
    throw new HttpError(422, '请提供有效的剧本版本和正文。')
  }
  return createHash('sha256').update(text).digest('hex')
}

function labelParts(line: string) {
  const content = line.trimStart()
  const match = /^([^：:(（]{1,80}(?:[（(][^）)]{0,80}[）)][ \t]{0,24})?)([：:])([ \t]*)(.*)$/u.exec(content)
  if (!match) return null
  return {
    indent: line.slice(0, line.length - content.length),
    originalLabel: match[1],
    label: match[1].trimEnd(),
    colon: match[2],
    padding: match[3],
    body: match[4],
  }
}

function centralBreak(body: string, punctuation: RegExp) {
  const midpoint = body.length / 2
  let best: number | null = null
  for (const match of body.matchAll(punctuation)) {
    const end = match.index + match[0].length
    if (end < 12 || body.length - end < 12) continue
    if (best === null || Math.abs(end - midpoint) < Math.abs(best - midpoint)) best = end
  }
  return best
}

function pacingChange(line: string, newline: string, kind: 'action' | 'dialogue', tagged: ReturnType<typeof labelParts>): Change | null {
  const indent = line.slice(0, line.length - line.trimStart().length)
  const body = (tagged?.body ?? line.slice(indent.length)).replace(/[ \t]+$/u, '')
  const minimumLength = kind === 'dialogue' ? 48 : 40
  if (body.length < minimumLength || quotedOrDirected.test(body)) return null
  if (kind === 'dialogue' && (!tagged || quotedOrDirected.test(tagged.label))) return null
  const breakAt = centralBreak(body, kind === 'dialogue' ? /[。！？!?]+/gu : /[。！？!?；;]+/gu)
  if (breakAt === null) return null

  const prefix = tagged ? `${tagged.indent}${tagged.originalLabel}${tagged.colon}${tagged.padding}` : indent
  const first = prefix + body.slice(0, breakAt)
  const second = prefix + body.slice(breakAt).replace(/^[ \t]+/u, '')
  const afterSplit = classifyScriptLine(second)
  if (afterSplit?.kind !== kind || (kind === 'dialogue' && afterSplit.speaker !== tagged?.label)) return null
  const replacement = [first, second].join(newline)
  return kind === 'dialogue'
    ? {
      type: 'dialogue', replacement,
      reason: '这一行对白包含多句完整的话，一次读完容易挤在同一口气里。',
      impact: '在原有句号、问号或感叹号处分行，给同一说话人留出停顿，保留原词和语序。',
    }
    : {
      type: 'action', replacement,
      reason: '这一行把多段动作写在一起，现场读稿时较难看清具体的动作顺序。',
      impact: '沿原有标点拆成两行，保留每段动作、人物和发生顺序。',
    }
}

function proposeLine(line: string, newline: string): Change | null {
  const content = line.trimStart()
  const classified = classifyScriptLine(line)
  if ((classified?.kind !== 'action' && classified?.kind !== 'dialogue') || decoration.test(content)) return null
  const parts = labelParts(line)
  if (parts && protectedLabels.test(parts.label)) return null
  const tagged = classified.kind === 'dialogue' || (parts && actionLabels.test(parts.label)) ? parts : null
  const editorial = pacingChange(line, newline, classified.kind, tagged)
  if (editorial) return editorial

  if (tagged && /\p{Script=Han}/u.test(tagged.label) && tagged.body.trim()) {
    const replacement = `${tagged.indent}${tagged.label}：${tagged.body.replace(/[ \t]+$/u, '')}`
    if (replacement !== line) return {
      type: 'format', replacement,
      reason: '中文说话人或动作标签与正文之间的冒号或空格不统一。',
      impact: '统一标签和分隔符，正文及说话人保持原样。',
    }
  }

  const withoutTrailing = line.replace(/[ \t]+$/u, '')
  if (withoutTrailing !== line) return {
    type: 'format', replacement: withoutTrailing,
    reason: '本行末尾有可删去的空格。',
    impact: '清理行末排版，正文、标点和换行保持原样。',
  }
  return null
}

export function proposeScriptSuggestions(versionId: string, text: string): Proposal {
  const sourceHash = checkedSource(versionId, text)
  const preferredNewline = /\r\n|\n|\r/u.exec(text)?.[0] ?? '\n'
  const items: ProposalItem[] = []
  let remainingGrowth = MAX_SCRIPT_LENGTH - text.length
  for (const row of text.matchAll(/([^\r\n\u2028\u2029]+)(\r\n|[\r\n]|(?=[\u2028\u2029]|$))/gu)) {
    const excerpt = row[1]
    const change = proposeLine(excerpt, row[2] || preferredNewline)
    if (!change || change.replacement === excerpt) continue
    const growth = Math.max(0, change.replacement.length - excerpt.length)
    if (growth > remainingGrowth) continue
    remainingGrowth -= growth
    items.push({ ...change, start: row.index, end: row.index + excerpt.length, excerpt })
    if (items.length === maxItems) break
  }
  return { versionId, sourceHash, items }
}

export function reviewScriptSuggestions(versionId: string, text: string, proposal: unknown): Proposal {
  const allowed = proposeScriptSuggestions(versionId, text)
  const checked = suggestionProposalSchema.safeParse(proposal)
  if (!checked.success || checked.data.versionId !== versionId || checked.data.sourceHash !== allowed.sourceHash) {
    throw new HttpError(422, '优化建议与当前剧本版本不一致。')
  }

  const byStart = new Map(allowed.items.map((item) => [item.start, item]))
  let previousEnd = 0
  for (const item of checked.data.items) {
    const match = byStart.get(item.start)
    if (item.start < previousEnd || item.end <= item.start || item.excerpt !== text.slice(item.start, item.end)
      || item.replacement === item.excerpt || !match || match.type !== item.type || match.end !== item.end
      || match.replacement !== item.replacement || match.reason !== item.reason || match.impact !== item.impact) {
      throw new HttpError(422, '优化建议包含重叠范围、已变动的原文或未经核对的改写。')
    }
    previousEnd = item.end
  }
  return checked.data
}
