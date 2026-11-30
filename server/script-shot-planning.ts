import type { ScriptScene, ScriptVersion } from '../shared/domain.ts'
import { shortFilmDuration } from '../shared/domain.ts'
import { HttpError } from './http.ts'
import { classifyScriptLine, inlineShotHeader } from './script.ts'

type SourceRange = { start: number; end: number }
type ShotPlan = { sceneId: string; sourceRange: SourceRange; title: string; description: string; seconds: number }
type ScriptLine = { start: number; end: number; text: string; reference: boolean }
type ShotMarker = { number: number; seconds: number; start: number; end: number }
type ScenePlan = { scene: ScriptScene; lines: ScriptLine[]; shots: ShotMarker[]; times: number[] }

const maxShotSeconds = 120
export const shortFilmShotLimits = { minSeconds: 4, maxSeconds: 12, maxCount: 20 } as const
const shotPrefix = /^镜头[ \t]*(?:[：:]|[0-9]+[ \t]*[（(])/u
const shotMarker = /^镜头：[ \t]*(\d{1,3})｜[ \t]*(\d{1,3})秒$/u
const timePrefix = /^时间[ \t]*[：:][ \t]*预计/u
export const shortFilmSceneTimeMarker = /^时间：[ \t]*预计[ \t]*(\d{1,3})[ \t]*秒$/u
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
      const inline = inlineShotHeader.exec(line.text)
      const match = inline ?? shotMarker.exec(line.text)
      const number = Number(match?.[1])
      const seconds = Number(match?.[2])
      markerNumber++
      // Inline directions may restart numbering at each scene. Keep the numbering consistent within a scene.
      const expectedNumber = inline && current.shots.length ? current.shots.at(-1)!.number + 1 : markerNumber
      if (!match || (number !== expectedNumber && !(inline && !current.shots.length && number === 1))
        || seconds < 1 || seconds > maxShotSeconds) markersValid = false
      else {
        const end = inline ? version.text.indexOf(line.text, line.start) + inline[0].length : line.end
        current.shots.push({ number, seconds, start: line.start, end })
      }
    }
    if (timePrefix.test(line.text)) {
      const seconds = Number(shortFilmSceneTimeMarker.exec(line.text)?.[1])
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

function planSceneShots(plan: ScenePlan, text: string, seconds: number, count: number): ShotPlan[] {
  const { scene } = plan
  const ranges = count === 1 ? [{ start: scene.start, end: scene.end }] : splitRanges(plan, text, count)
  return ranges.map((range, index) => makeShot(
    scene, text, range, Math.floor(seconds / count) + (index < seconds % count ? 1 : 0),
    count === 1 ? undefined : index + 1,
  ))
}

function matchingSceneTimes(plans: ScenePlan[], targetSeconds: number, oneShotPerScene: boolean | undefined) {
  const { minSeconds, maxSeconds } = shortFilmShotLimits
  const times = plans.map(plan => plan.times.length === 1 ? plan.times[0] : 0)
  if (times.every(seconds => seconds >= minSeconds && (!oneShotPerScene || seconds <= maxSeconds))
    && times.reduce((total, seconds) => total + seconds, 0) === targetSeconds) return times
}

function planShortFilmShots(plans: ScenePlan[], text: string, targetSeconds?: number, sceneTimes?: number[]): ShotPlan[] {
  const { minSeconds, maxSeconds, maxCount } = shortFilmShotLimits
  if (targetSeconds !== undefined && plans.length * minSeconds > targetSeconds) {
    throw new HttpError(422, '场次数超过本集时长能容纳的范围，请合并部分场次或延长目标时长。')
  }
  const allocations = plans.map((plan, index) => {
    if (targetSeconds !== undefined) {
      const seconds = sceneTimes?.[index] ?? Math.floor(targetSeconds / plans.length) + Number(index < targetSeconds % plans.length)
      return { plan, seconds, count: Math.ceil(seconds / maxSeconds) }
    }
    const { shots, times } = plan
    if (shots.length || times.length !== 1 || times[0] < minSeconds) {
      throw new HttpError(422, '短片的每个场次都需要有效的预计时长。')
    }
    return { plan, seconds: times[0], count: Math.ceil(times[0] / maxSeconds) }
  })
  const total = allocations.reduce((sum, scene) => sum + scene.seconds, 0)
  if (total < shortFilmDuration.min || total > shortFilmDuration.max || plans.length > maxCount) {
    throw new HttpError(422, `短片需控制在 ${shortFilmDuration.min} 至 ${shortFilmDuration.max} 秒及 ${maxCount} 个镜头内。`)
  }

  // Keep scene timings whenever they fit. If scene boundaries push the clip count
  // over the export limit, trim the least duration needed and shift it to spare capacity.
  let count = allocations.reduce((sum, scene) => sum + scene.count, 0)
  let remaining = 0
  while (count > maxCount) {
    const removable = allocations.filter((scene) => scene.count > 1)
    const loss = (scene: typeof allocations[number]) => scene.seconds - (scene.count - 1) * maxSeconds
    const selected = removable.reduce((best, scene) => loss(scene) < loss(best) ? scene : best)
    const removed = loss(selected)
    selected.seconds -= removed
    selected.count--
    remaining += removed
    count--
  }
  for (const scene of allocations) {
    if (!remaining) break
    const added = Math.min(remaining, scene.count * maxSeconds - scene.seconds)
    scene.seconds += added
    remaining -= added
  }
  return allocations.flatMap(({ plan, seconds, count }) => planSceneShots(plan, text, seconds, count))
}

export function planScriptShots(version: ScriptVersion, options?: {
  mode: 'short-film'; targetSeconds?: number; oneShotPerScene?: boolean; preferSceneTimings?: boolean
}): ShotPlan[] {
  const { plans, markersValid } = planAnnotatedScenes(version)
  const sceneTimes = options?.preferSceneTimings && options.targetSeconds !== undefined
    ? matchingSceneTimes(plans, options.targetSeconds, options.oneShotPerScene)
    : undefined
  if (options?.oneShotPerScene && options.targetSeconds !== undefined) {
    const { minSeconds, maxSeconds, maxCount } = shortFilmShotLimits
    const total = options.targetSeconds
    const count = plans.length
    if (!count || count > maxCount || total < count * minSeconds || total > count * maxSeconds) {
      throw new HttpError(422, `每场一镜需要每镜 ${minSeconds} 至 ${maxSeconds} 秒，最多 ${maxCount} 场。请调整场次、总时长，或选择自动拆分。`)
    }
    return plans.flatMap((plan, index) => planSceneShots(
      plan, version.text, sceneTimes?.[index] ?? Math.floor(total / count) + Number(index < total % count), 1,
    ))
  }
  if (options?.mode === 'short-film') {
    const { minSeconds, maxSeconds, maxCount } = shortFilmShotLimits
    const completeAnnotations = markersValid && sceneTimes && plans.every(({ shots }, index) =>
      shots.every(shot => shot.seconds >= minSeconds && shot.seconds <= maxSeconds)
      && shots.reduce((total, shot) => total + shot.seconds, 0) === sceneTimes[index])
    if (completeAnnotations && plans.reduce((count, plan) => count + plan.shots.length, 0) <= maxCount) {
      return plans.flatMap(plan => annotatedShots(plan, version.text))
    }
    return planShortFilmShots(plans, version.text, options.targetSeconds, sceneTimes)
  }
  const fallback = Math.max(1, Math.round(60 / plans.length))
  return plans.flatMap((plan) => {
    const { scene, shots, times } = plan
    if (markersValid && shots.length) {
      return annotatedShots(plan, version.text)
    }

    // Invalid or ambiguous annotations retain the existing one-shot-per-scene behavior.
    const seconds = times.length === 1 && times[0] > 0 ? times[0] : fallback
    return planSceneShots(plan, version.text, seconds, Math.ceil(seconds / maxShotSeconds))
  })
}

function annotatedShots({ shots, scene }: ScenePlan, text: string) {
  return shots.map((marker, index) => makeShot(
    scene, text, { start: marker.start, end: shots[index + 1]?.start ?? scene.end },
    marker.seconds, marker.number, marker.end,
  ))
}
