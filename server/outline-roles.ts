import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HttpError } from './http.ts'
import { classifyScriptLine, MAX_SCRIPT_LENGTH, parseScenes } from './script.ts'

const maxSourceLength = 8_000
const maxScenes = 12
const minSceneSeconds = 5
const validText = (text: string) => Boolean(text.trim()) && !/[\0\uD800-\uDFFF]/u.test(text)
const oneLine = z.string().min(1).max(80).refine((text) => validText(text) && !/[\r\n\u2028\u2029]/u.test(text))
const duration = z.number().int().min(15).max(300)
const position = z.number().int().nonnegative()
const positive = z.number().int().positive()
const outlineMarker = /^(?:第[\s０-９0-9零〇一二三四五六七八九十百]+(?:场次|场|幕|段|节)|(?:场景|场次|阶段|情节|分段|段落)\s*[０-９0-9]+|[（(][０-９0-9一二三四五六七八九十]+[）)]|[０-９0-9一二三四五六七八九十]+[、.．)）]|(?:开端|开场|起因|发展|转折|高潮|结尾|结局|尾声|第一幕|第二幕|第三幕)\s*[：:]|(?:INT|EXT|INT\/EXT|EXT\/INT)\.?\s+)/iu
const listPrefix = /^(?:[（(][０-９0-9一二三四五六七八九十]+[）)]|[０-９0-9一二三四五六七八九十]+[、.．)）])\s*/u
const eventPrefix = /^(?:开端|开场|起因|发展|转折|高潮|结尾|结局|尾声|情节|事件|动作|行动)\s*[：:]\s*/u
const explicitLocation = /^(?:本场地点|场景地点|拍摄地点|地点|Location)\s*[：:]\s*(.+)$/iu
const explicitCast = /^(?:本场人物|主要人物|主要角色|出场人物|出场角色|人物|角色|Characters|Cast)\s*[：:]\s*(.+)$/iu
const nonSpeaker = /^(?:大纲|提要|梗概|故事|剧情|概述|情节|事件|开端|起因|发展|转折|高潮|结尾|尾声|阶段|冲突|伏笔|主题|动机|前情|背景|设定|结论|时长|本场地点|主要人物|主要角色|本场人物|扩写|要求)$/iu
const characterName = /^[\p{L}][\p{L}\p{N}·・.'’ \-]{0,23}$/u
const directSpeech = /^(.{1,27}?)(?:轻声|低声|高声)?(?:问道|说道|回答|喊道|说|问|喊)\s*[：:]?\s*[“「『"]([^”」』"\r\n\u2028\u2029]+)[”」』"]/u

const beatSchema = z.strictObject({
  start: position,
  end: positive,
  startLine: positive,
  endLine: positive,
  seconds: z.number().int().min(minSceneSeconds).max(300),
  location: oneLine,
  characters: z.array(oneLine),
})

export const outlinePlanSchema = z.strictObject({
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
  source: z.string().max(maxSourceLength).refine(validText),
  durationSeconds: duration,
  beats: z.array(beatSchema).min(1).max(maxScenes),
})
export type OutlinePlan = z.infer<typeof outlinePlanSchema>

type OutlineLine = { text: string; start: number; end: number; number: number }
type Addition = { kind: 'action'; text: string } | { kind: 'dialogue'; speaker: string; text: string }

function sourceLines(source: string): OutlineLine[] {
  const lines: OutlineLine[] = []
  for (const line of source.matchAll(/([^\r\n\u2028\u2029]*)(?:\r\n|[\r\n\u2028\u2029]|$)/gu)) {
    if (!line[0]) continue
    lines.push({ text: line[1], start: line.index, end: line.index + line[0].length, number: lines.length + 1 })
  }
  return lines
}

function usableSpeaker(name: string) {
  if (!characterName.test(name) || nonSpeaker.test(name)) return false
  const parsed = classifyScriptLine(`${name}：一句对白。`)
  return parsed?.kind === 'dialogue' && parsed.speaker === name
}

function readDialogue(text: string): { speaker: string; text: string } | null {
  const line = text.trimStart()
  if (outlineMarker.test(line)) return null
  const spoken = directSpeech.exec(line)
  if (spoken) {
    const speaker = spoken[1].trim()
    if (usableSpeaker(speaker)) return { speaker, text: spoken[2] }
  }
  const classified = classifyScriptLine(line)
  if (classified?.speaker && usableSpeaker(classified.speaker)) {
    const words = /^[^：:(（]+(?:[（(][^）)]*[）)]\s*)?[：:]\s*(.*)$/u.exec(line)?.[1]?.trim()
    if (words) return { speaker: classified.speaker, text: words }
  }
  return null
}

function beatDetails(lines: OutlineLine[]) {
  let location = ''
  const characters = new Set<string>()
  for (const { text } of lines) {
    const line = text.trim()
    if (!line) continue
    if (!location) {
      const candidate = explicitLocation.exec(line)?.[1]?.trim()
        ?? (outlineMarker.test(line) ? parseScenes(line)[0].location : '')
      if (oneLine.safeParse(candidate).success) location = candidate
    }
    const cast = explicitCast.exec(line)?.[1]
    if (cast) {
      for (const entry of cast.split(/[、，,；;／/]|\s+和\s+/u)) {
        const name = entry.replace(/[（(].*$/u, '').trim()
        if (usableSpeaker(name)) characters.add(name)
      }
    }
    const dialogue = readDialogue(line)
    if (dialogue) characters.add(dialogue.speaker)
  }
  return { location: location || '地点待定', characters: [...characters] }
}

function divideLines(lines: OutlineLine[], limit: number) {
  const boundaries = [0]
  let hasContent = false
  let afterBlank = false
  for (const [index, { text }] of lines.entries()) {
    const line = text.trim().replace(/^#{1,6}[ \t]+/u, '')
    if (!line) {
      afterBlank = hasContent
      continue
    }
    if (hasContent && (afterBlank || outlineMarker.test(line))) boundaries.push(index)
    hasContent = true
    afterBlank = false
  }
  const count = Math.min(boundaries.length, limit)
  return Array.from({ length: count }, (_, index) => {
    const start = boundaries[Math.floor(index * boundaries.length / count)]
    const next = boundaries[Math.floor((index + 1) * boundaries.length / count)] ?? lines.length
    return lines.slice(start, next)
  })
}

function allocateDuration(seconds: number, weights: number[]) {
  const extraSeconds = seconds - weights.length * minSceneSeconds
  const totalWeight = weights.reduce((total, weight) => total + weight, 0)
  const shares = weights.map((weight) => (extraSeconds * weight) / totalWeight)
  const result = shares.map((share) => minSceneSeconds + Math.floor(share))
  const remainder = seconds - result.reduce((total, share) => total + share, 0)
  const order = shares.map((share, index) => ({ index, fraction: share % 1 }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index)
  for (const { index } of order.slice(0, remainder)) result[index]++
  return result
}

export function planOutline(source: string, durationSeconds: number): OutlinePlan {
  if (source.length > maxSourceLength || !validText(source) || !duration.safeParse(durationSeconds).success) {
    throw new HttpError(422, '请提供有效的大纲和 15 至 300 秒的目标时长。')
  }
  const groups = divideLines(sourceLines(source), Math.min(maxScenes, Math.floor(durationSeconds / minSceneSeconds)))
  const seconds = allocateDuration(durationSeconds, groups.map((lines) => lines.reduce((length, line) => length + line.text.trim().length, 0)))
  return outlinePlanSchema.parse({
    sourceHash: createHash('sha256').update(source).digest('hex'),
    source,
    durationSeconds,
    beats: groups.map((lines, index) => {
      const first = lines[0]
      const last = lines[lines.length - 1]
      return {
        start: first.start, end: last.end, startLine: first.number, endLine: last.number,
        seconds: seconds[index], ...beatDetails(lines),
      }
    }),
  })
}

function checkedPlan(plan: OutlinePlan) {
  const checked = outlinePlanSchema.safeParse(plan)
  if (!checked.success) throw new HttpError(422, '大纲策划的格式无效。')
  const input = checked.data
  const expected = planOutline(input.source, input.durationSeconds)
  if (input.sourceHash !== expected.sourceHash || JSON.stringify(input.beats) !== JSON.stringify(expected.beats)) {
    throw new HttpError(422, '大纲策划的原文范围或场次时长不一致。')
  }
  return input
}

function citeSource(source: string) {
  return `原文：${JSON.stringify(source).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')}`
}

function actionDirection(source: string) {
  if (/(?:发现|看见|看到|注意到|认出)/u.test(source)) return '先交代原文中的视线，再切到被发现的对象，保留发现发生的顺序。'
  if (/(?:递给|拿起|放下|交给|接过|打开|关上|收起)/u.test(source)) return '用近景拍清原文已写明的动作，保留动作完成前后的状态。'
  if (/(?:走进|来到|离开|进入|回到|赶到)/u.test(source)) return '拍清原文中的移动过程，在切换位置时交代去向。'
  return '按原文顺序呈现本场事件，用能看清现有动作的景别完成过渡。'
}

function screenplayEvent(raw: string) {
  const text = raw.trim().replace(/^#{1,6}[ \t]+/u, '').replace(listPrefix, '').replace(eventPrefix, '')
  return classifyScriptLine(text)?.kind === 'action' ? text : undefined
}

function sceneAdditions(source: string, last: boolean): Addition[] {
  const action = last ? '把本场原文给出的结果留在画面中，按原文结局收束。' : actionDirection(source)
  const adapted: Addition[] = []
  for (const { text } of sourceLines(source)) {
    const dialogue = readDialogue(text)
    if (dialogue) {
      adapted.push({ kind: 'dialogue', ...dialogue })
      continue
    }
    const event = screenplayEvent(text)
    if (event) adapted.push({ kind: 'action', text: event })
  }
  const actions = adapted.filter(({ kind }) => kind === 'action')
  const focus = new Set(last ? actions.slice(-3) : actions.slice(0, 3))
  return [{ kind: 'action', text: action }, ...adapted.filter((entry) => entry.kind === 'dialogue' || focus.has(entry))]
}

function additionLine(addition: Addition) {
  return `${addition.kind === 'action' ? '动作' : addition.speaker}：【扩写】${addition.text}`
}

export function draftOutline(plan: OutlinePlan): string {
  const input = checkedPlan(plan)
  const draft = input.beats.map((beat, index) => {
    const excerpt = input.source.slice(beat.start, beat.end)
    return [
      `第${index + 1}场：${beat.location}`,
      `时间：预计 ${beat.seconds} 秒`,
      ...(beat.characters.length ? [`人物：${beat.characters.join('、')}`] : []),
      citeSource(excerpt),
      ...sceneAdditions(excerpt, index + 1 === input.beats.length).map(additionLine),
    ].join('\n')
  }).join('\n\n')
  if (draft.length > MAX_SCRIPT_LENGTH) throw new HttpError(422, '扩写草稿超出长度限制，请拆分大纲。')
  return draft
}

export function reviewOutline(source: string, plan: OutlinePlan, text: string) {
  const input = checkedPlan(plan)
  if (source !== input.source || !validText(text) || text.length > MAX_SCRIPT_LENGTH) {
    throw new HttpError(422, '扩写草稿与原始大纲不一致。')
  }

  const scenes = parseScenes(text)
  if (scenes.length !== input.beats.length) throw new HttpError(422, '扩写草稿与策划场次不一致。')
  const additions: Array<Addition & { sceneNumber: number; line: string }> = []
  for (const [index, scene] of scenes.entries()) {
    const beat = input.beats[index]
    const excerpt = source.slice(beat.start, beat.end)
    const sceneNumber = index + 1
    const [heading, timing, ...lines] = scene.text.split('\n').filter(Boolean)
    const listedCast = beat.characters.length ? lines.shift() : undefined
    const original = lines.shift()
    if (heading !== `第${sceneNumber}场：${beat.location}` || timing !== `时间：预计 ${beat.seconds} 秒`
      || (beat.characters.length && listedCast !== `人物：${beat.characters.join('、')}`) || original !== citeSource(excerpt)) {
      throw new HttpError(422, '扩写草稿改变了原文事件、人物或场次时长。')
    }
    const plannedAdditions = sceneAdditions(excerpt, sceneNumber === scenes.length)
    if (lines.length !== plannedAdditions.length || plannedAdditions.some((entry, line) => additionLine(entry) !== lines[line])) {
      throw new HttpError(422, '扩写草稿含有未标记或无法从原文核对的内容。')
    }
    additions.push(...plannedAdditions.map((entry, line) => ({ ...entry, sceneNumber, line: lines[line] })))
  }
  const addedDialogueCount = additions.filter(({ kind }) => kind === 'dialogue').length
  return {
    verdict: 'pass' as const,
    metrics: {
      durationSeconds: input.durationSeconds, sceneCount: scenes.length,
      characterCount: new Set(input.beats.flatMap(({ characters }) => characters)).size,
      addedActionCount: additions.length - addedDialogueCount, addedDialogueCount,
    },
    additions,
    suggestions: addedDialogueCount ? [] : ['原文没有可直接转成对白的明确说话内容，可在导演确认后补充。'],
  }
}
