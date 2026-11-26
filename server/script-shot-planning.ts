import type { ScriptScene, ScriptVersion } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { classifyScriptLine } from './script.ts'

type SourceRange = { start: number; end: number }
type ShotPlan = { sceneId: string; sourceRange: SourceRange; title: string; description: string; seconds: number }
type ScriptLine = { start: number; end: number; text: string; reference: boolean }
type ShotMarker = { number: number; seconds: number; start: number; end: number }
type ScenePlan = { scene: ScriptScene; lines: ScriptLine[]; shots: ShotMarker[]; times: number[] }

const maxShotSeconds = 120
const shotPrefix = /^镜头[ \t]*[：:]/u
const shotMarker = /^镜头：[ \t]*(\d{1,3})｜[ \t]*(\d{1,3})秒$/u
const timePrefix = /^时间[ \t]*[：:][ \t]*预计/u
const timeMarker = /^时间：[ \t]*预计[ \t]*(\d{1,3})[ \t]*秒$/u
const referenceStart = /^(?:原文|原稿|创意|大纲|引用)[ \t]*[：:][ \t]*(["“「『])/u
const quoteEnd: Record<string, string> = { '"': '"', '“': '”', '「': '」', '『': '』' }

function containsEndQuote(text: string, end: string) {
  let escaping = false
  for (const character of text) {
    if (escaping) escaping = false
    else if (character === '\\') escaping = true
    else if (character === end) return true
  }
  return false
}

function* scriptLines(text: string): Iterable<ScriptLine> {
  let closing: string | undefined
  let fence: string | undefined
  for (const row of text.matchAll(/[^\r\n]+/gu)) {
    const start = row.index
    const line = row[0].trim()
    if (!line) continue
    const end = start + row[0].length
    const fenced = /^(`{3,}|~{3,})/u.exec(line)?.[1]
    let reference = Boolean(closing || fence || fenced)
    if (fence) {
      if (fenced?.startsWith(fence) && fenced === line) fence = undefined
    } else if (closing) {
      if (containsEndQuote(line, closing)) closing = undefined
    } else if (fenced) {
      fence = fenced
    } else {
      const opening = referenceStart.exec(line)
      if (opening) {
        reference = true
        const expected = quoteEnd[opening[1]]
        if (!containsEndQuote(line.slice(opening[0].length), expected)) closing = expected
      }
    }
    yield { start, end, text: line, reference }
  }
}

function splitsSourceCharacter(text: string, offset: number) {
  const before = text.charCodeAt(offset - 1)
  const after = text.charCodeAt(offset)
  return (before === 13 && after === 10)
    || (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff)
}

function boundedText(text: string, length: number) {
  return text.trim().slice(0, length).replace(/[\uD800-\uDBFF]$/u, '')
}

function planAnnotatedScenes(version: ScriptVersion) {
  const plans: ScenePlan[] = version.scenes.map((scene) => {
    if (!Number.isInteger(scene.start) || !Number.isInteger(scene.end) || scene.start < 0
      || scene.end <= scene.start || scene.end > version.text.length
      || splitsSourceCharacter(version.text, scene.start) || splitsSourceCharacter(version.text, scene.end)) {
      throw new HttpError(422, '剧本场次缺少有效的原文范围。')
    }
    return { scene, lines: [], shots: [], times: [] }
  })

  let sceneIndex = 0
  let markerNumber = 0
  let markersValid = true
  for (const line of scriptLines(version.text)) {
    while (plans[sceneIndex] && plans[sceneIndex].scene.end <= line.start) sceneIndex++
    const current = plans[sceneIndex]
    if (!current) break
    if (line.start < current.scene.start || line.end > current.scene.end) continue
    current.lines.push(line)
    if (line.reference) continue

    if (shotPrefix.test(line.text)) {
      const match = shotMarker.exec(line.text)
      const number = Number(match?.[1])
      const seconds = Number(match?.[2])
      markerNumber++
      if (!match || number !== markerNumber || seconds < 1 || seconds > maxShotSeconds) markersValid = false
      else current.shots.push({ number, seconds, start: line.start, end: line.end })
    }
    if (timePrefix.test(line.text)) {
      const seconds = Number(timeMarker.exec(line.text)?.[1])
      current.times.push(Number.isInteger(seconds) && seconds >= 1 && seconds <= 300 ? seconds : 0)
    }
  }

  for (const { lines, shots } of plans) {
    let index = 0
    let hasContent = false
    for (const line of lines) {
      while (shots[index] && shots[index].start <= line.start) {
        if (index > 0 && !hasContent) markersValid = false
        index++
        hasContent = false
      }
      if (index > 0 && !line.reference && classifyScriptLine(line.text)) hasContent = true
    }
    if (shots.length && !hasContent) markersValid = false
  }
  return { plans, markersValid }
}

function splitRanges(plan: ScenePlan, text: string, count: number): SourceRange[] {
  const { scene, lines } = plan
  const candidates = lines.filter((line) => line.start > scene.start && !line.reference)
  const preferred = candidates.filter((line) => classifyScriptLine(line.text))
  const boundaries = preferred.length >= count - 1 ? preferred : candidates
  const cuts = [scene.start]
  if (boundaries.length >= count - 1) {
    let cursor = 0
    for (let index = 1; index < count; index++) {
      const target = scene.start + Math.round((scene.end - scene.start) * index / count)
      const lastCandidate = boundaries.length - (count - index)
      while (cursor < lastCandidate && Math.abs(boundaries[cursor + 1].start - target)
        < Math.abs(boundaries[cursor].start - target)) cursor++
      cuts.push(boundaries[cursor++].start)
    }
  } else {
    cuts.push(...boundaries.map(({ start }) => start))
  }
  cuts.push(scene.end)

  // Preserve any available line starts. If they are too sparse, bisect the
  // longest ranges at complete UTF-16 characters without splitting CRLF.
  while (cuts.length < count + 1) {
    let best: { index: number; offset: number; width: number } | undefined
    for (let index = 0; index < cuts.length - 1; index++) {
      const start = cuts[index]
      const end = cuts[index + 1]
      const width = end - start
      if (width < 2 || (best && width <= best.width)) continue
      let offset = start + Math.floor(width / 2)
      if (splitsSourceCharacter(text, offset)) offset += offset + 1 < end ? 1 : -1
      if (offset > start && offset < end) best = { index, offset, width }
    }
    if (!best) throw new HttpError(422, '场次原文太短，无法拆分为多个镜头。')
    cuts.splice(best.index + 1, 0, best.offset)
  }

  return cuts.slice(0, -1).map((start, index) => ({ start, end: cuts[index + 1] }))
}

function makeShot(scene: ScriptScene, text: string, sourceRange: SourceRange, seconds: number, number?: number, contentStart?: number): ShotPlan {
  const suffix = number === undefined ? '' : ` · 镜头${String(number).padStart(2, '0')}`
  const sceneTitle = boundedText(scene.title, 120 - suffix.length) || '初始分镜'
  const description = boundedText(text.slice(contentStart ?? sourceRange.start, sourceRange.end), 4000) || sceneTitle
  return { sceneId: scene.id, sourceRange, title: sceneTitle + suffix, description, seconds }
}

export function planScriptShots(version: ScriptVersion): ShotPlan[] {
  const { plans, markersValid } = planAnnotatedScenes(version)
  const fallback = Math.max(1, Math.round(60 / plans.length))
  return plans.flatMap((plan) => {
    const { scene, shots, times } = plan
    if (markersValid && shots.length) {
      return shots.map((marker, index) => makeShot(
        scene, version.text, { start: marker.start, end: shots[index + 1]?.start ?? scene.end },
        marker.seconds, marker.number, marker.end,
      ))
    }

    // Invalid or ambiguous annotations retain the existing one-shot-per-scene behavior.
    const seconds = times.length === 1 && times[0] > 0 ? times[0] : fallback
    const count = Math.ceil(seconds / maxShotSeconds)
    const ranges = count === 1 ? [{ start: scene.start, end: scene.end }] : splitRanges(plan, version.text, count)
    return ranges.map((range, index) => makeShot(
      scene, version.text, range, Math.floor(seconds / count) + (index < seconds % count ? 1 : 0),
      count === 1 ? undefined : index + 1,
    ))
  })
}
