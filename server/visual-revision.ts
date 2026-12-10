import { z } from 'zod'
import { understandCreativeIntent } from './creative-intent.ts'
import { HttpError } from './http.ts'
import { literalReplacement } from './script-revision-edits.ts'
import { combineTextGeneration, requestTextCompletion, TextModelError } from './text-model.ts'

const fragment = z.string().max(4000).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const patch = z.strictObject({ edits: z.array(z.strictObject({
  field: z.enum(['description', 'composition']), before: fragment, after: fragment,
})).max(100) })
const audit = z.strictObject({ approved: z.boolean() })
type Fields = { description: string; composition?: string }
type Revision = {
  operation: string
  instruction: string
  fields: Fields
  source: string
  context: unknown
  guidance: string
  lockedDialogue?: string[]
}

function invalidPatch() {
  return new TextModelError(502, '模型建议无法准确对应当前版本的文字，请引用待修改的片段后重试。')
}

function parse<T>(raw: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(raw.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1')))
  } catch {
    throw invalidPatch()
  }
}

export function applyVisualRevision(fields: Fields, raw: string, lockedDialogue: string[] = []) {
  const { edits } = parse(raw, patch)
  if (!edits.length) throw new HttpError(422, '未找到可以按本次要求修改的文字。请说明要调整的资产特征、镜头画面或声音。')
  const result = { ...fields }
  const changes = edits.map(({ field, before, after }) => {
    const original = fields[field]
    if (original === undefined || before === after || (!before && original)) throw invalidPatch()
    const start = original.indexOf(before)
    if (start < 0 || (before && original.indexOf(before, start + 1) !== -1)) throw invalidPatch()
    return { field, start, end: start + before.length, after }
  })
  for (const field of ['description', 'composition'] as const) {
    const original = fields[field]
    if (original === undefined) continue
    const spans = changes.filter(change => change.field === field).sort((a, b) => a.start - b.start)
    if (!spans.length) continue
    if (!original && spans.length !== 1) throw invalidPatch()
    let revised = ''
    let cursor = 0
    for (const span of spans) {
      if (span.start < cursor) throw invalidPatch()
      revised += original.slice(cursor, span.start) + span.after
      cursor = span.end
    }
    revised += original.slice(cursor)
    if (revised === original || revised.length > 4000 || (field === 'description' && !revised.trim())) throw invalidPatch()
    if (lockedDialogue.some(quote => quote && original.split(quote).length !== revised.split(quote).length)) {
      throw new HttpError(422, '这项镜头建议改动了剧本对白或旁白。请在剧本阶段修改原句。')
    }
    result[field] = revised
  }
  return { fields: result, edits }
}

export async function proposeVisualRevision(request: Revision) {
  const { operation, source, instruction, fields, context, guidance, lockedDialogue } = request
  const interpretation = await understandCreativeIntent({
    operation, source, instruction, context: { existingFields: fields, readOnly: context, editingRules: guidance },
  })
  const literal = literalReplacement.exec(instruction)
  if (literal) {
    const [, before, after] = literal
    const matches = Object.entries(fields).filter(([, value]) => value.includes(before))
    if (matches.length !== 1 || matches[0][1].split(before).length !== 2) {
      throw new HttpError(422, '引文未能唯一定位，请补充所在字段或引用更长的原句。')
    }
    const { fields: revised } = applyVisualRevision(fields, JSON.stringify({ edits: [{ field: matches[0][0], before, after }] }), lockedDialogue)
    return { fields: revised, generation: interpretation.generation }
  }
  const material = { instruction, existingFields: fields, source, readOnly: context, creativeIntent: interpretation.intent }
  const writer = await requestTextCompletion([
    { role: 'system', content: [
      '你是当前作品的局部修订编辑。先按 creativeIntent 理解这句话在具体情境中的对象、目的和范围。instruction 是本次授权，source 和 readOnly 供校对，不能凭惯例补充创作者没说的修改。沿用当前作品的题材、语言、媒介和自定世界规则。',
      guidance,
      '只修改 existingFields 里需要改动的字段。保留其余字词、标点、空格、换行及描述顺序。每个 edits 项只给一个必要替换，before 要在该字段原文中逐字唯一出现，多处替换不能重叠。删除用空 after；追加以原字段最后一小段为锚，在 after 里保留锚。只有空字段允许用空 before。找不到可编辑的目标时返回空 edits。',
      '只输出 JSON {"edits":[{"field":"description 或 composition，选一个实际字段名","before":"原文的唯一片段","after":"替换文字"}]}。不要回传重写的整份设定，不改只读材料。',
    ].join('\n') },
    { role: 'user', content: JSON.stringify(material) },
  ], 'script')
  const proposal = applyVisualRevision(fields, writer.text, lockedDialogue)
  const review = await requestTextCompletion([
    { role: 'system', content: [
      '对照 instruction 和原稿独立核对局部修订。每一处替换的对象、方向、出现次数和事实变化都必须来自本次要求，并且完整实现它。逐字检查用户指定的新旧引文。检查是否夹带了顺手润色、补剧情、改身份或道具归属、改时间空间、重复声音或对白。只读资料用于解释语境；用户点名纠正的旧设定以最新澄清为准。',
      guidance,
      '只输出 {"approved":true} 或 {"approved":false}。若某个改动没有依据，遗漏明确要求，或把生活中的含义理解为另一件具象物品，返回 false。',
    ].join('\n') },
    { role: 'user', content: JSON.stringify({ ...material, edits: proposal.edits, proposedFields: proposal.fields }) },
  ], 'script')
  if (!parse(review.text, audit).approved) throw new HttpError(422, '建议未通过本次修改范围的核对，当前版本已保留。')
  return { fields: proposal.fields, generation: combineTextGeneration(review.generation, [interpretation.generation, writer.generation]) }
}
