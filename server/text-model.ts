import { z } from 'zod'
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
    `写 ${sceneCount}，每场 ${sceneSeconds}，所有场次相加必须正好是 ${durationSeconds} 秒。`,
    `可直接采用已核算的时间安排：共 ${suggestedCount} 场，各场依次 ${suggestedTimes.join('、')} 秒。若大纲明确要求其他场次安排，则优先保留大纲。`,
    `${clipLimit}每场用“第N场：具体地点”开头，N 从 1 开始连续编号。紧接着写一行“时间：预计 N 秒”，每场只出现一行时长。`,
    '每场写明镜头能拍到的动作或变化。让观众有时间看清线索和反应，给结尾的回收留出一个清楚的动作和停顿。',
    '短时长优先使用少量场景和短句，给动作、停顿和对白都留出时间。对白用“角色名：对白”，动作单独一行。',
  ].join('\n')
}

export function expandWithTextModel(
  mode: 'idea' | 'outline', text: string, durationSeconds: number = outlineDuration.default, shortFilm?: ShortFilmScriptTiming,
) {
  const seconds = shortFilm?.durationSeconds ?? durationSeconds
  const instructions = [
    `你是中文短片编剧，交付 ${seconds} 秒可拍摄的剧本。`,
    '开场尽早让观众看到或听到一个能引出问题的具体细节。通过主角的行动写清他想做什么、哪里受阻、最后作出什么选择。',
    '悬疑或反转要在开场埋下可见或可听的线索，结尾用观众看得到的动作或确切的信息回收线索，说明开头细节为什么会出现。避免只写“悬念揭晓”或“观众恍然”。',
    '用可拍的动作、表情、声音和简短对白表达。保留输入已有的对白、人物关系和结局。只输出剧本纯文本。',
    shortFilm ? shortFilmScriptGuidance(shortFilm)
      : `每场以独占一行的“第N场：地点”开头，N 为阿拉伯数字。下一行写“时间：预计 N 秒”，各场秒数相加等于 ${seconds}。动作独占一行，对白用“角色名：对白”。`,
  ].join('\n')
  return requestTextCompletion([
    { role: 'system', content: instructions },
    { role: 'user', content: `${mode === 'idea' ? '创意' : '大纲'}\n${text}` },
  ], 'script')
}
