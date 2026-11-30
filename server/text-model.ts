import { z } from 'zod'
import type { ScriptTextGeneration } from '../shared/domain.ts'
import { outlineDuration } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { modelApiEndpoint } from './model-endpoint.ts'
import { readRuntimeModelSlot } from './runtime-model-slots.ts'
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

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.literal('stop').nullish(),
    message: z.object({ content: z.string().trim().min(1).max(60_000).refine(value => !/[\0\uD800-\uDFFF]/u.test(value)) }),
  })).min(1),
  usage: z.unknown().optional(),
})

type TextModelDraft = { text: string; generation: ScriptTextGeneration }
type TextModelMessage = { role: 'system' | 'user'; content: string }

function rejectedDraft(status: number): TextModelError {
  if (status === 401 || status === 403) return new TextModelError(502, '文本服务拒绝了 API Key 或模型权限。请检查模型设置后继续。')
  if (status === 402) return new TextModelError(502, '文本服务返回余额不足。请检查供应商账户后继续。')
  if (status === 404 || status === 405) return new TextModelError(502, '文本服务没有找到接口或所选模型。请检查 URL 和模型名。')
  if (status === 429) return new TextModelError(503, '文本服务限流或额度不足。请检查供应商用量后继续。')
  return new TextModelError(502, `文本服务未能生成内容（HTTP ${status}）。请检查模型配置或稍后继续。`)
}

export async function requestTextCompletion(messages: TextModelMessage[]): Promise<TextModelDraft> {
  if (!textConfig) throw new TextModelError(503, '此任务需要文本模型。请保存模型设置并重新打开片场，然后继续生成。')
  const origin = new URL(textConfig.baseUrl).origin
  const nativeDeepSeek = origin === 'https://api.deepseek.com'
  const modernOpenAiBudget = !nativeDeepSeek && (origin === 'https://api.openai.com'
    || /(?:^|\/)(?:gpt-5|o[1-9])(?:$|[.-])/iu.test(textConfig.modelId))

  const signal = AbortSignal.timeout(23_000)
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
        ...(modernOpenAiBudget ? { max_completion_tokens: 4096 } : { max_tokens: 3000 }),
        messages,
      }),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw rejectedDraft(response.status)
    }
    if (!response.body) throw new Error('Text model returned an empty response.')
    const chunks: Uint8Array[] = []
    const reader = response.body.getReader()
    let size = 0
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 1024 * 1024) throw new Error('Text model response exceeded its limit.')
        chunks.push(value)
      }
    } finally {
      void reader.cancel().catch(() => undefined)
      reader.releaseLock()
    }
    const result = completion.parse(JSON.parse(Buffer.concat(chunks, size).toString('utf8')))
    const usage = z.object({ total_tokens: z.number().int().nonnegative() }).safeParse(result.usage)
    return {
      text: result.choices[0].message.content,
      generation: { source: 'provider', model: textConfig.modelId, ...(usage.success ? { totalTokens: usage.data.total_tokens } : {}) },
    }
  } catch (cause) {
    if (cause instanceof HttpError) throw cause
    if (signal.aborted) throw new TextModelError(504, '文本服务返回超时。原始内容已保留，请核对供应商记录后继续。')
    if (cause instanceof TypeError) throw new TextModelError(502, '无法连接文本服务，请检查 URL 和网络后继续。')
    throw new TextModelError(502, '文本模型没有返回完整内容。请检查所选模型或稍后继续。')
  }
}

export function expandWithTextModel(mode: 'idea' | 'outline', text: string, durationSeconds: number = outlineDuration.default) {
  return requestTextCompletion([
    { role: 'system', content: `你是中文漫剧编剧。输出约 ${durationSeconds} 秒可拍摄的剧本草稿，有开端、转折和结局。仅输出剧本纯文本。每场以独占一行的“第N场：地点”开头，其中 N 为阿拉伯数字。动作独占一行，角色对白用“角色名：对白”。保留输入已有的对白、人物关系和结局。` },
    { role: 'user', content: `${mode === 'idea' ? '创意' : '大纲'}\n${text}` },
  ])
}
