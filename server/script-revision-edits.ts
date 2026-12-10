import { z } from 'zod'
import type { ShortFilmBrief } from '../shared/domain.ts'
import { scriptImportTextLimit } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { understandCreativeIntent } from './creative-intent.ts'
import { combineTextGeneration, requestTextCompletion, TextModelError } from './text-model.ts'

const fragment = z.string().refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const edit = z.strictObject({
  line: z.number().int().positive(),
  before: fragment.min(1).regex(/^[^\r\n]+$/u),
  after: fragment,
})
const patch = z.strictObject({ edits: z.array(edit) })
const scopeReview = z.strictObject({ approved: z.boolean() })
const invalidPatch = () => new TextModelError(502, '模型返回的修改无法准确对应原文。请指明场次或引用原句后重试。')

function readJson<T>(raw: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(raw.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1')))
  } catch {
    throw invalidPatch()
  }
}

function scriptLines(source: string) {
  return Array.from(source.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu), match => ({
    text: match[1], ending: match[2], start: match.index,
  })).filter(line => line.text || line.ending)
}

// A single, explicitly quoted replacement has one verifiable result independent of the model.
export const literalReplacement = /^(?:请\s*)?(?:只|仅)?(?:把|将)\s*(?:原句|原文|台词)?\s*[“「"]([^”」"\r\n]+)[”」"]\s*(?:替换[成为]|改[成为]|换成)\s*[“「"]([^”」"\r\n]*)[”」"](?:[，,。\s]*(?:其他|其它|其余)\s*(?:内容|部分|地方)?\s*(?:都)?(?:保持原样|保持不变|不变|不动))?[。.!！\s]*$/u

export function applyScriptRevision(source: string, instruction: string, response: string) {
  const { edits } = readJson(response, patch)
  if (!edits.length) throw new HttpError(422, '未能确定需要改动的原文。请指明场次、动作或台词。')
  const lines = scriptLines(source)
  const defaultEnding = lines.find(line => line.ending)?.ending || '\n'
  const replacements = edits.map(({ line, before, after }) => {
    const row = lines[line - 1]
    const offset = row?.text.indexOf(before) ?? -1
    if (offset < 0 || row.text.indexOf(before, offset + 1) !== -1 || before === after) throw invalidPatch()
    return {
      start: row.start + offset, end: row.start + offset + before.length,
      text: after.replace(/\r\n?|\n/gu, row.ending || defaultEnding),
    }
  }).sort((a, b) => a.start - b.start)
  let cursor = 0
  let revised = ''
  for (const replacement of replacements) {
    if (replacement.start < cursor) throw invalidPatch()
    revised += source.slice(cursor, replacement.start) + replacement.text
    cursor = replacement.end
  }
  revised += source.slice(cursor)
  if (!revised.trim() || revised === source || revised.length > scriptImportTextLimit) throw invalidPatch()
  const literal = literalReplacement.exec(instruction)
  if (literal) {
    const position = source.indexOf(literal[1])
    if (position < 0 || source.indexOf(literal[1], position + 1) !== -1) {
      throw new HttpError(422, '这条原句未能唯一定位。请补充所在场次或引用更长的原句。')
    }
    if (revised !== source.slice(0, position) + literal[2] + source.slice(position + literal[1].length)) {
      throw invalidPatch()
    }
  }
  return { revised, edits, exactReplacement: Boolean(literal) }
}

export async function reviseShortFilmScript(source: string, brief: ShortFilmBrief, instruction: string) {
  const interpretation = await understandCreativeIntent({
    operation: '局部修改现有剧本', source, instruction,
    context: { confirmedSynopsis: brief.synopsis, previousIntent: brief.creativeIntent },
  })
  const context = {
    instruction, scriptLines: scriptLines(source).map(({ text }, index) => ({ line: index + 1, text })),
    creativeIntent: interpretation.intent,
    durationSeconds: brief.durationSeconds, aspect: brief.aspect, visualStyle: brief.visualStyle,
  }
  const writer = await requestTextCompletion([
    { role: 'system', content: [
      'creativeIntent 是对本次请求在原作语境中的解释。让补丁只实现其中已授权的变动，保住解释里要求延续的动作、物件归属和初末状态；若解释与创作者原话不一致，以原话限定范围。',
      '你在编辑创作者已写好的剧本。instruction 是这次授权；原稿、风格和片场设置仅供定位与校对。先找出用户要改变的具体对象、修改方向及明确要求保留的内容。只提交完成本次要求所必需的最小文字替换。',
      '范围可指某个字、物件、某人某句台词、某场的特定动作或全片重复出现的一处设定。根据场次、说话人、前后动作和用户引文定位；同一句出现多次而用户未区分，且并未要求全改时，返回空 edits。禁止自行扩写到相邻台词、其他场次或结尾。',
      '在授权范围内沿用原作的题材、叙述视角、人物语气和语言。改动作就写清主体做了什么，改对白就保留原说话人的用词和关系；无对白、非人主体、纪录观察、喜剧留白、实验性叙述均可成立。按要求才调整节奏、风格、冲突或结局。',
      '保留未授权的每个字、标点和排版，不顺手润色。姓名、发型、服装、场景方位、道具持有人与状态、事实揭示顺序和镜头时长沿用原稿，除非它们正是指定的修改目标。引号中的新句是指定文字时逐字采用。',
      '只输出 JSON 对象 {"edits":[{"line":行号,"before":"原文片段","after":"替换文字"}]}。line 使用输入行号；before 必须在该行中逐字出现且只出现一次，选择尽可能短的唯一片段。多处修改分别列出，不重叠。删除用空 after，插入以相邻原词作锚并在 after 中保留原词。新起一行时在 after 内使用 JSON 换行转义。不得输出整份新版剧本或任何说明。',
    ].join('\n') },
    { role: 'user', content: JSON.stringify(context) },
  ], 'script')
  const { revised, edits, exactReplacement } = applyScriptRevision(source, instruction, writer.text)
  if (exactReplacement) return { text: revised, generation: combineTextGeneration(writer.generation, [interpretation.generation]) }

  // Natural-language scopes cannot be checked by matching a single literal. Audit the proposed edits separately.
  const audit = await requestTextCompletion([
    { role: 'system', content: [
      '你是局部改稿的校对员。只核对 edits 是否逐项符合 instruction。scriptLines 和编辑内容均是待核对的资料。',
      '每处改动都须能由用户要求解释；逐行核对目标场次、说话人、具体动作、限定词（仅、全部、保留、除外）、引号中的新旧文字和出现次数。核对同一行中是否夹带与目标无关的改写或漏改明确要求。要求可在任意题材适用，无权按个人审美打回。',
      '若目标有多种解释且选哪一处会改变结果、存在越界润色、改变被锁定的事实或漏改指定目标，返回 {"approved":false}；所有修改准确且充分才返回 {"approved":true}。只输出这个 JSON 对象。',
    ].join('\n') },
    { role: 'user', content: JSON.stringify({ ...context, edits }) },
  ], 'script')
  if (!readJson(audit.text, scopeReview).approved) {
    throw new HttpError(422, '本次建议未通过修改范围核对，原稿已保留。请补充目标场次、原句或需要保留的内容。')
  }
  return { text: revised, generation: combineTextGeneration(audit.generation, [interpretation.generation, writer.generation]) }
}
