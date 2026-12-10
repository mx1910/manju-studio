import { z } from 'zod'
import type { CreativeIntent } from '../shared/creative-intent.ts'
import type { ScriptTextGeneration, ShortFilmBrief } from '../shared/domain.ts'
import { outlineDuration } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { isOfficialAgnesBaseUrl, modelApiEndpoint } from './model-endpoint.ts'
import { readRuntimeModelSlot } from './runtime-model-slots.ts'
import { shortFilmShotLimits } from './script-shot-planning.ts'
import { readServerSecret } from './secrets.ts'

const desktopSlot = readRuntimeModelSlot('TEXT')
const legacyKey = desktopSlot === undefined ? readServerSecret('DEEPSEEK_API_KEY') : undefined
const textConfig = desktopSlot ?? (legacyKey ? {
  baseUrl: 'https://api.deepseek.com',
  apiKey: legacyKey,
  modelId: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
} : undefined)
export const textModelActive = Boolean(textConfig)
export const textProvider = textConfig ? 'deepseek' : 'local-template'
export const textModelId = textConfig?.modelId

export class TextModelError extends HttpError {}

const completion = z.object({ choices: z.array(z.unknown()).min(1), usage: z.unknown().optional() })
const choice = z.object({ finish_reason: z.string().nullish(), message: z.unknown() })
const textPart = z.object({ type: z.literal('text'), text: z.string() })
const answer = z.object({ content: z.union([z.string(), z.array(textPart).transform(parts => parts.map(part => part.text).join(''))]) })
const outputText = z.string().trim().min(1).max(60_000).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))

export const scriptModelTimeoutMs = 90_000

type TextModelDraft = { text: string; generation: ScriptTextGeneration }
type TextModelMessage = { role: 'system' | 'user'; content: string }

export function combineTextGeneration(final: ScriptTextGeneration, preceding: ScriptTextGeneration[]): ScriptTextGeneration {
  const calls = [...preceding, final]
  const totalTokens = calls.reduce<number | undefined>((sum, call) =>
    sum !== undefined && call.totalTokens !== undefined ? sum + call.totalTokens : undefined, 0)
  return { source: 'provider', model: final.model, ...(totalTokens !== undefined ? { totalTokens } : {}) }
}

function rejectedDraft(status: number): TextModelError {
  if (status === 401 || status === 403) return new TextModelError(502, '文本服务拒绝了 API Key 或模型权限。请检查模型设置后继续。')
  if (status === 402) return new TextModelError(502, '文本服务返回余额不足。请检查供应商账户后继续。')
  if (status === 404 || status === 405) return new TextModelError(502, '文本服务没有找到接口或所选模型。请检查 URL 和模型名。')
  if (status === 429) return new TextModelError(503, '文本服务限流或额度不足。请检查供应商用量后继续。')
  return new TextModelError(502, `文本服务未能生成内容（HTTP ${status}）。请检查模型配置或稍后继续。`)
}

export async function requestTextCompletion(messages: TextModelMessage[], task?: 'script'): Promise<TextModelDraft> {
  if (!textConfig) throw new TextModelError(503, '此任务需要文本模型。请保存模型设置并重新打开片场，然后继续生成。')
  const origin = new URL(textConfig.baseUrl).origin
  const nativeDeepSeek = origin === 'https://api.deepseek.com'
  const modernOpenAiBudget = !nativeDeepSeek && (origin === 'https://api.openai.com'
    || /(?:^|\/)(?:gpt-5|o[1-9])(?:$|[.-])/iu.test(textConfig.modelId))
  const agnesProScript = task === 'script' && textConfig.modelId === 'agnes-3.0-pro' && isOfficialAgnesBaseUrl(textConfig.baseUrl)

  const standardBudget = modernOpenAiBudget ? 4096 : 3000
  // A thinking model can use its completion allowance before it starts writing the script.
  const budget = task === 'script' && (isOfficialAgnesBaseUrl(textConfig.baseUrl) || nativeDeepSeek || modernOpenAiBudget)
    ? 8192 : standardBudget
  const signal = AbortSignal.timeout(task === 'script' ? scriptModelTimeoutMs : 23_000)
  try {
    const response = await fetch(modelApiEndpoint(textConfig.baseUrl, 'chat/completions'), {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${textConfig.apiKey}`, 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        model: textConfig.modelId,
        stream: false,
        ...(nativeDeepSeek ? { thinking: { type: 'disabled' } } : {}),
        ...(agnesProScript ? { chat_template_kwargs: { enable_thinking: false } } : {}),
        ...(modernOpenAiBudget ? { max_completion_tokens: budget } : { max_tokens: budget }),
        messages,
      }),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw rejectedDraft(response.status)
    }
    if (!response.body) throw new TextModelError(502, '文本服务返回了空响应，请查看供应商的请求记录。')
    const chunks: Uint8Array[] = []
    const reader = response.body.getReader()
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 1024 * 1024) throw new TextModelError(502, '文本服务的响应超过 1 MiB，请缩短输出后重新生成。')
        chunks.push(value)
      }
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const result = completion.parse(JSON.parse(Buffer.concat(chunks, size).toString('utf8')))
    const first = choice.parse(result.choices[0])
    if (first.finish_reason === 'length') {
      throw new TextModelError(502, '文本模型达到输出上限，正文可能被截断。请核对供应商用量后缩短创作要求，或选用支持更长输出的模型。')
    }
    if (first.finish_reason === 'content_filter') throw new TextModelError(502, '文本供应商已过滤本次输出，请调整创作内容后继续。')
    if (first.finish_reason != null && first.finish_reason !== 'stop') {
      throw new TextModelError(502, '文本模型未正常结束文本输出，请查看供应商的请求记录。')
    }
    const message = answer.safeParse(first.message)
    const text = outputText.safeParse(message.success ? message.data.content : null)
    if (!text.success) throw new TextModelError(502, '文本服务没有返回可用的正文，请检查所选模型是否支持文本对话。')
    const usage = z.object({ total_tokens: z.number().int().nonnegative() }).safeParse(result.usage)
    return {
      text: text.data,
      generation: { source: 'provider', model: textConfig.modelId, ...(usage.success ? { totalTokens: usage.data.total_tokens } : {}) },
    }
  } catch (cause) {
    if (cause instanceof HttpError) throw cause
    if (signal.aborted) throw new TextModelError(504, '文本服务返回超时。原始内容已保留，请核对供应商记录后继续。')
    if (cause instanceof TypeError) throw new TextModelError(502, '无法连接文本服务，请检查 URL 和网络后继续。')
    throw new TextModelError(502, '文本服务响应格式与 Chat Completions 不兼容，请检查 URL 和模型设置。')
  }
}

export type ShortFilmScriptTiming = Pick<ShortFilmBrief, 'durationSeconds' | 'shotMode'>
  & Partial<Pick<ShortFilmBrief, 'aspect' | 'visualStyle' | 'creativeIntent' | 'confirmedAt'>>

type ScriptDraftMode = 'idea' | 'outline'

function storyCraftGuidance(mode: ScriptDraftMode) {
  const sourceGuidance = mode === 'idea'
    ? [
      '创意模式：从创意中的主体、观察角度、时空、媒介和观众应感受到的变化出发，先辨认作品追求的效果。保留无人、无对白、开放结尾、事实记录等明确设定。缺失细节按原作的叙述规则补足，纪实内容不编造人物经历或引语。',
      '让每个关键转折由人物的行动、已出现的物件或前文信息触发。不要为了反转临时增加秘密身份、巧合或未铺垫的新规则。',
    ]
    : [
      '大纲模式：把原大纲写成完整可拍的剧本。逐项保留原稿中的人物、关系、事件、关键物件、信息揭示顺序和结局，不得删掉重要情节或用新剧情替换。',
      '策划方案用于拆分时长和辨认场次。原大纲的事件顺序优先，扩写只补足动作衔接、人物反应、空间关系和自然对白，不擅自添加会改变含义的新事实。',
    ]
  return [
    '先在内部建立清楚的戏剧因果，再直接交付完整剧本。不要输出构思过程、提纲、评价或写作说明。',
    ...sourceGuidance,
    '开场给出观众能感知的起点。人物驱动的戏可用欲望与阻力；观察、抒情或非人主体可以用过程、环境或物件的具体变化。节奏、关系变化和信息揭示服从原作，不强加谜题、反转、危险或圆满结局。',
    '每场选择值得留下的动作、观察或信息。写清变化前的状态、可拍到的经过、离开这场时的状态。跨场可用因果、时间推进、空间对应或原稿设计的并置连接；有意跳跃时给观众足够线索。',
    '人物要有可辨认的欲望、顾虑和选择。重要情绪通过停顿、视线、动作、物件处理和说话方式呈现，不用“他很悲伤”“气氛紧张”等抽象判断代替表演。',
    '对白要像具体的人在当下对另一个人说话。区分人物的用词、节奏和回避方式，使用潜台词与未说完的信息推进关系；避免对白复述画面、解释观众已知信息、齐声说教或连续口号。',
    '动作必须能拍、能演、能剪辑。交代人物在空间中的位置、动作对象、动作前后状态和必要的反应镜头。使用少量准确的感官细节建立场景，不堆砌形容词，不写无法呈现的内心独白。',
    '让声音、环境变化、静默或节奏停顿承担具体叙事作用。每个段落都应推动目标、冲突、信息或情绪，删除重复的确认动作、空泛旁白和只为凑长度的对白。',
    '追求具体、原创、可信的场景与人物关系。避免模板化的误会、巧合救场、突然告白、坏人自白和无铺垫反转；题材需要时也要提前给足线索并让结局由前文必然推出。',
    '落在一个可见、可听或可核对的末态。人物选择、物件变化、沉默、开放的观察都可以成立；保留原作指定的结局和未解问题。连续场次沿用人物特征、服装、空间方位及道具状态，换装、移交、损坏或时间跳跃要给后续分镜能识别的依据。',
    '内容可以充分展开，不要为了省字把人物动机、关键动作、因果关系和情绪变化压缩成几句梗概；同时不重复表达已经明确的信息。',
  ]
}

export function shortFilmScriptGuidance({ durationSeconds, shotMode }: ShortFilmScriptTiming) {
  const { minSeconds, maxSeconds, maxCount } = shortFilmShotLimits
  const minimumScenes = shotMode === 'scene' ? Math.ceil(durationSeconds / maxSeconds) : 1
  const maximumScenes = Math.min(maxCount, Math.floor(durationSeconds / minSeconds))
  const sceneCount = minimumScenes === maximumScenes ? `${minimumScenes} 场` : `${minimumScenes} 至 ${maximumScenes} 场`
  const sceneSeconds = shotMode === 'scene' ? `${minSeconds} 至 ${maxSeconds} 秒` : `至少 ${minSeconds} 秒`
  const suggestedCount = shotMode === 'scene' ? Math.ceil(durationSeconds / maxSeconds) : Math.ceil(durationSeconds / 24)
  const suggestedTimes = Array.from({ length: suggestedCount }, (_, index) =>
    Math.floor(durationSeconds / suggestedCount) + Number(index < durationSeconds % suggestedCount))
  const clipLimit = shotMode === 'scene' ? ''
    : `自动拆分时，每场按不超过 ${maxSeconds} 秒的镜头计算，全片最多 ${maxCount} 个镜头。\n`
  return [
    `写 ${sceneCount}，每场 ${sceneSeconds}，所有场次相加必须正好是 ${durationSeconds} 秒。剧本要像真实表演和剪辑后的成片，不要把整段时长当成一句梗概。`,
    `可直接采用已核算的时间安排：共 ${suggestedCount} 场，各场依次 ${suggestedTimes.join('、')} 秒。若大纲明确要求其他场次安排，则优先保留大纲。`,
    `${clipLimit}每场用“第N场：具体地点”开头，N 从 1 开始连续编号。紧接着写一行“时间：预计 N 秒”，每场只出现一行时长。`,
    '每场至少有明确的画面起点、推动变化和收束状态。让前一场制造的问题、线索或决定在后续场次产生可见影响。',
    '按镜头可执行的表演速度安排秒数，给观众看清关键动作、反应和线索的时间。不能为了满足时长删掉情节因果，也不能用重复走路、重复对视填满时长。',
    '对白用“角色名：对白”，动作和环境声各自独占一行。人物发言要留出对方听见、反应和作出选择的时间，不把长篇说明塞进短镜头。',
    '片长较短时优先保留原作最重要的动作、观察或变化。场景数量服从题材、素材和镜头时长限制，不为了凑场数拆碎连续动作。',
  ].join('\n')
}

export function expandWithTextModel(
  mode: ScriptDraftMode, text: string, durationSeconds: number = outlineDuration.default,
  shortFilm?: ShortFilmScriptTiming, storyPlan?: unknown, creativeIntent?: CreativeIntent,
) {
  const seconds = shortFilm?.durationSeconds ?? durationSeconds
  const instructions = [
    `你是中文编剧，依据创作者的意图交付一份可直接拍摄的 ${seconds} 秒剧本。用动作、视线和环境的起止状态，让观众不依赖说明就能理解原意。`,
    '依据 creativeIntent 还原行为意图与指代关系。场景中的固定设施跟随地点；动作若表达维持原状，动作前后应保留该状态。仅将实际要持握、交接、跟拍或独立复现的物件作为道具。不得为已有的设施另造一件便携物，或把情绪、画外声、比喻画成实物。',
    '有跨镜持续出现的角色时可用独占一行“人物：名称、名称”列出，包括没有台词的角色。有明确的独立关键道具时用独占一行“道具：名称、名称”并在实际使用处写清动作；没有则省略。固定设施和环境现象写进场景描述。',
    '同一实际地点重复出场时保持场头的地点名称逐字一致。不同机位、空镜、有无人、光线变化写入动作行。场地或实质空间发生变化时再使用另一个地点名称。摄影说明写成完整动作句，避免把机位或灯光写成说话人。',
    ...storyCraftGuidance(mode),
    shortFilm ? shortFilmScriptGuidance(shortFilm)
      : [
        `每场以独占一行的“第N场：具体地点”开头，N 从 1 连续编号。下一行写“时间：预计 N 秒”，所有场次秒数相加必须正好等于 ${seconds}。`,
        '动作、人物对白和必要的声音提示分别独占一行。使用清楚、统一、可供片场拆镜的纯文本格式。',
      ].join('\n'),
    '只输出完成后的剧本文本，不加标题解释、Markdown 代码围栏、人物分析或镜头清单。',
  ].join('\n')
  return requestTextCompletion([
    { role: 'system', content: instructions },
    { role: 'user', content: JSON.stringify({
      inputType: mode === 'idea' ? '创意' : '剧本大纲',
      source: text,
      creativeIntent, visualStyle: shortFilm?.visualStyle, aspect: shortFilm?.aspect,
      ...(mode === 'outline' && storyPlan ? { storyPlan } : {}),
      targetDurationSeconds: seconds,
    }) },
  ], 'script')
}

export async function reviewScriptWithTextModel(
  mode: ScriptDraftMode,
  source: string,
  storyPlan: unknown,
  draft: string,
  durationSeconds: number,
  shortFilm?: ShortFilmScriptTiming,
  creativeIntent?: CreativeIntent,
) {
  const seconds = shortFilm?.durationSeconds ?? durationSeconds
  const instructions = [
    '你是独立的资深中文剧本审稿人和剧本医生。你收到编剧草稿后必须亲自完成质量审查与必要的实质性修订，不是只做格式检查，也不是只给修改意见。',
    '先用 creativeIntent 和创作者的原话核对草稿：人物希望谁得到什么，是否改变或保持了正确对象的状态？空间设施是否被误写成另一个可携带物件？删掉没有依据的替代动作、角色或道具，确保开场与收束能够传达人的真正用意。',
    '按原作类型和作者意图判断哪些维度适用：人物弧线、冲突与潜台词只用于确实需要它们的戏；观察性、纪实、无对白或非线性作品则检查事实、变化过程、节奏与留白。逐场检查动作可拍性、空间连续性、因果或有意的并置；核对同一人物服装、道具持有人与物件状态的变化是否有依据。',
    '删去套话、空泛形容、重复解释、无效动作、机械对白和只为凑时长的段落。把抽象情绪改成演员可表演、摄影可捕捉、剪辑可确认的细节。对白要贴合说话者身份和当下关系，不能用说明书式台词补叙事漏洞。',
    mode === 'outline'
      ? '输入大纲中的人物、事件、关键物件、信息揭示顺序和结局均为事实基线。修订时必须逐项保留并保持顺序，不得省略、调换或改写其含义，不得补入会改变原意的新人物、新背景或新结局。'
      : '把用户原始创意及其限制作为审稿基线。移除草稿中与原文冲突的角色、对白、事件或结局。无人故事通过环境、物件和状态变化推进，有明确结局时必须保留。',
    '尽可能保留草稿中已经成立的内容，只改会提升成片质量的部分。不得把剧本缩写成梗概。不得在最终稿前后附上审稿意见、评分、修改清单或“修订稿”等说明。',
    shortFilm ? shortFilmScriptGuidance(shortFilm)
      : `成片总时长必须保持 ${seconds} 秒，各场格式与时长标注必须保留。`,
    '最终只输出修订后的完整剧本文本。',
  ].join('\n')
  return requestTextCompletion([
    { role: 'system', content: instructions },
    { role: 'user', content: JSON.stringify({
      inputType: mode === 'idea' ? '创意' : '剧本大纲', source, draft, creativeIntent,
      ...(mode === 'outline' && storyPlan ? { storyPlan } : {}),
      targetDurationSeconds: seconds,
    }) },
  ], 'script')
}
