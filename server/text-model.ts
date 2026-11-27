import { z } from 'zod'
import { outlineDuration } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { readServerSecret } from './secrets.ts'

const key = readServerSecret('DEEPSEEK_API_KEY')
export const textProvider = key ? 'deepseek' : 'local-template'

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.literal('stop'),
    message: z.object({ content: z.string().trim().min(1).max(60_000) }),
  })).min(1),
})

export async function expandWithDeepSeek(
  mode: 'idea' | 'outline', text: string, durationSeconds: number = outlineDuration.default,
): Promise<string | null> {
  if (!key) return null

  try {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(25_000),
      body: JSON.stringify({
        model: process.env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash',
        stream: false,
        thinking: { type: 'disabled' },
        max_tokens: 3000,
        messages: [
          { role: 'system', content: `你是中文漫剧编剧。输出约 ${durationSeconds} 秒可拍摄的剧本草稿，有开端、转折和结局。仅输出剧本纯文本。每场以独占一行的“第N场：地点”开头，其中 N 为阿拉伯数字。动作独占一行，角色对白用“角色名：对白”。避免改动输入中已经确定的人物关系或结局。` },
          { role: 'user', content: `${mode === 'idea' ? '创意' : '大纲'}\n${text}` },
        ],
      }),
    })
    if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`)
    return completion.parse(await response.json()).choices[0].message.content
  } catch {
    throw new HttpError(502, 'DeepSeek 没有返回完整草稿。请检查配置或稍后重试。')
  }
}
