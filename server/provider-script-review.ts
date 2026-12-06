import { isPlaceholderLocation } from './asset-requirement-roles.ts'
import { HttpError } from './http.ts'
import { inlineShotHeader, parseScenes, parseSceneSegments, scriptActionCue, stripScriptTimecode } from './script.ts'
import { shortFilmSceneTimeMarker, shortFilmShotLimits } from './script-shot-planning.ts'
import { TextModelError, type ShortFilmScriptTiming } from './text-model.ts'

const numberedScene = /^第[ \t]*([1-9]\d*)[ \t]*场[ \t]*[：:][ \t]*\S/u
const timingLine = /^时间[ \t]*[：:][ \t]*预计/u
const emptyActionLine = /^(?:[^：:\r\n]+[：:])?[\p{P}\p{S}\s]*$/u
const placeholderAction = /^(?:待定|TODO|TBD|(?:待补充?|待填写)(?:动作|镜头|画面)?(?:内容|描述)?|(?:动作|镜头|画面)(?:内容|描述)?(?:待定|待补充?))$/iu

function isConcreteActionLine(line: string) {
  const content = stripScriptTimecode(line.trim()).replace(inlineShotHeader, '').trim()
  if (emptyActionLine.test(content)) return false
  const cue = scriptActionCue(content)
  const body = (cue?.body ?? content).trim()
  if (cue?.productionText && /^(?:待定|TBD)$/iu.test(body)) return true
  // Only a whole editorial note is a placeholder. An action can quote the same words on screen.
  const note = body.replace(/^[（(【\[\s]+|[）)】\]。.!！…\s]+$/gu, '')
  return !placeholderAction.test(note)
}

export function checkProviderDraft(text: string, shortFilm?: ShortFilmScriptTiming) {
  let scenes: ReturnType<typeof parseScenes>
  try {
    scenes = parseScenes(text)
  } catch (error) {
    if (error instanceof HttpError) throw new TextModelError(502, '文本模型返回了过多场次，暂未保存草稿。可以继续生成。')
    throw error
  }

  const sceneActionCounts = scenes.map(scene => parseSceneSegments(scene.text, scene.start)
    .filter(segment => segment.kind === 'action' && segment.text.split(/\r\n?|\n/u).some(isConcreteActionLine)).length)
  const actionCount = sceneActionCounts.reduce((total, count) => total + count, 0)
  const metrics = { sceneCount: scenes.length, actionCount }
  if (!shortFilm) {
    if (!actionCount || scenes.some(scene => isPlaceholderLocation(scene.location))) {
      throw new TextModelError(502, '文本模型返回的内容缺少场次地点或动作，暂未保存草稿。可以继续生成。')
    }
    return { verdict: 'pass', metrics }
  }

  const { minSeconds, maxSeconds, maxCount } = shortFilmShotLimits
  if (scenes.length > maxCount) throw new TextModelError(502, `文本模型返回的短片超过 ${maxCount} 场，暂未保存草稿。可以继续生成。`)
  const sceneSeconds = scenes.map((scene, index) => {
    const lines = scene.text.split(/\r\n?|\n/u).map(line => line.trim()).filter(Boolean)
    const sceneNumber = Number(numberedScene.exec(lines[0] ?? '')?.[1])
    if (sceneNumber !== index + 1 || isPlaceholderLocation(scene.location) || !sceneActionCounts[index]) {
      throw new TextModelError(502, `短片第 ${index + 1} 场需要连续编号、具体地点和可拍的动作，暂未保存草稿。可以继续生成。`)
    }

    const seconds = Number(shortFilmSceneTimeMarker.exec(lines[1] ?? '')?.[1])
    if (!Number.isInteger(seconds) || seconds < minSeconds || (shortFilm.shotMode === 'scene' && seconds > maxSeconds)
      || lines.filter(line => timingLine.test(line)).length !== 1) {
      throw new TextModelError(502, `短片第 ${index + 1} 场缺少有效的预计时长，暂未保存草稿。可以继续生成。`)
    }
    return seconds
  })
  const durationSeconds = sceneSeconds.reduce((total, seconds) => total + seconds, 0)
  if (durationSeconds !== shortFilm.durationSeconds) {
    throw new TextModelError(502, `各场预计时长合计 ${durationSeconds} 秒，与目标 ${shortFilm.durationSeconds} 秒不一致，暂未保存草稿。可以继续生成。`)
  }
  const shotCount = sceneSeconds.reduce((total, seconds) => total + Math.ceil(seconds / maxSeconds), 0)
  if (shotCount > maxCount) {
    throw new TextModelError(502, `各场预计时长需要超过 ${maxCount} 个镜头，暂未保存草稿。可以继续生成。`)
  }
  return { verdict: 'pass', metrics: { ...metrics, durationSeconds } }
}
