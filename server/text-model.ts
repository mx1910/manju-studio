import { z } from 'zod'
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

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.literal('stop'),
    message: z.object({ content: z.string().trim().min(1).max(60_000) }),
  })).min(1),
})

export async function expandWithDeepSeek(
  mode: 'idea' | 'outline', text: string, durationSeconds: number = outlineDuration.default,
): Promise<string | null> {
  if (!textConfig) return null
  const origin = new URL(textConfig.baseUrl).origin
  const nativeDeepSeek = origin === 'https://api.deepseek.com'
  const modernOpenAiBudget = !nativeDeepSeek && (origin === 'https://api.openai.com'
    || /(?:^|\/)(?:gpt-5|o[1-9])(?:$|[.-])/iu.test(textConfig.modelId))

  try {
    const response = await fetch(modelApiEndpoint(textConfig.baseUrl, 'chat/completions'), {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${textConfig.apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({
        model: textConfig.modelId,
        stream: false,
        ...(nativeDeepSeek ? { thinking: { type: 'disabled' } } : {}),
        ...(modernOpenAiBudget ? { max_completion_tokens: 4096 } : { max_tokens: 3000 }),
        messages: [
          { role: 'system', content: `你是中文漫剧编剧。输出约 ${durationSeconds} 秒可拍摄的剧本草稿，有开端、转折和结局。仅输出剧本纯文本。每场以独占一行的“第N场：地点”开头，其中 N 为阿拉伯数字。动作独占一行，角色对白用“角色名：对白”。避免改动输入中已经确定的人物关系或结局。` },
          { role: 'user', content: `${mode === 'idea' ? '创意' : '大纲'}\n${text}` },
        ],
      }),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new Error('Text model rejected the request.')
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
    return completion.parse(JSON.parse(Buffer.concat(chunks, size).toString('utf8'))).choices[0].message.content
  } catch {
    throw new HttpError(502, nativeDeepSeek
      ? 'DeepSeek 没有返回完整草稿。请检查配置或稍后重试。'
      : '文本模型没有返回完整草稿。请检查配置或稍后重试。')
  }
}
