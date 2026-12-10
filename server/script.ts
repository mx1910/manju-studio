import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { ScriptMode, ScriptScene, ScriptSegment, ScriptVersion, SourceScript } from '../shared/domain.ts'
import { scriptImportTextLimit } from '../shared/domain.ts'
import { HttpError } from './http.ts'

export const MAX_SCRIPT_LENGTH = scriptImportTextLimit
const MAX_DOCX_WORKERS = 2
const DOCX_TIMEOUT_MS = 8000
let activeDocxWorkers = 0

const chineseNumber = '[0-9０-９零〇一二三四五六七八九十百]+'
const numberedHeading = new RegExp(
  `^(?:第\\s*${chineseNumber}\\s*(?:场次|场|幕)|(?:场次|场景|场|镜场)\\s*${chineseNumber})(?=$|[^0-9０-９零〇一二三四五六七八九十百])`,
  'u',
)
const englishHeading = /^(?:scene\s+\d+\b|(?:INT|EXT|INT\/EXT|EXT\/INT)\.?\s+)/iu
const screenplayHeading = /^\d{1,3}[-–－]\d{1,3}\s+.+(?:\s[内外日夜]|[·・][内外日夜]|[（(][内外日夜])/u
const genericHeading = /^(?:场景|场次)\s*[：:]\s*\S/u
const locationMetadata = /^[ \t]*(?:场景地点|拍摄地点|地点|Location)[ \t]*[：:][ \t]*(.+)$/imu
const characterMetadata = /^[ \t]*(?:出场人物|出场角色|人物|角色|Characters|Cast)[ \t]*[：:][ \t]*(.+)$/gimu
const propLabel = /^(?:关键道具|道具|props?)$/iu
const metadataLabels = /^(?:地点|场景地点|拍摄地点|场景|场次|时间|人物|角色|出场人物|出场角色|镜头|动作|提示|开场|结局|创意|原文|旁白|画外音|音效|字幕|说明|备注|location|characters|cast|time|voiceover|sfx)$/iu
const segmentLabel = /^([\p{L}\p{N}·・_][\p{L}\p{N}·・_.'’ \-]{0,23})[ \t]*(?:[（(]([^）)\r\n]*)[）)][ \t]*)?[：:]/u
const narrationLabels = /^(?:旁白|画外音|解说|叙述|narrator|narration|voice[ -]?over|v\.?[ \t]*o\.?)$/iu
const actionLabels = /^(?:动作|行动|场景动作|场景描述|画面|舞台指示|action|description|stage directions?)$/iu
const productionCue = /^(?:环境声|环境音|屏幕文字|画面文字|门牌文字)$/u
const timecode = /^[0-9０-９]{1,2}[:：][0-5０-５][0-9０-９](?:[:：][0-5０-５][0-9０-９])?(?:[.,][0-9０-９]{1,3})?(?=\s|$)\s*/u
const cameraCue = /^(?:室内|室外|内景|外景)?(?:摄影机|摄像机|镜头(?:特写|切换|切至|转向|拉远|拉近|推进|平移|跟拍|定格|摇移|俯拍|仰拍|闪回)|(?:固定|运动|跟拍|主观|俯拍|仰拍)镜头|特写|大特写|近景|中景|远景|全景|空镜|切至|画面切换)$/u
const writingCue = /^(?<author>[\p{Script=Han}]{2,4}?)(?:在[^\s：:]{1,12})?(?:写下|写道|留言道)$/u
const nonPersonSubject = /^(?:她|他|他们|她们|有人|上面|纸上|书上|日记|信上|纸条|镜头|画面)$/u

// Older drafts can have a camera cue or an entire writing direction saved as a speaker.
export function characterFromCue(label: string): string | undefined {
  if (cameraCue.test(label)) return
  const author = writingCue.exec(label)?.groups?.author
  return author ? (nonPersonSubject.test(author) ? undefined : author) : label
}

export function stripScriptTimecode(line: string) {
  return line.replace(timecode, '')
}

export function scriptActionCue(line: string, label = segmentLabel.exec(line)) {
  if (!label) return
  const name = label[1].trim()
  if (productionCue.test(name) || actionLabels.test(name) || cameraCue.test(name)) {
    return { body: line.slice(label[0].length).trim(), productionText: name.endsWith('文字') }
  }
}

export function mayBeLegacyCharacterCue(name: string) {
  return propLabel.test(name) || productionCue.test(name) || /^[0-9０-９]{1,2}$/u.test(name) || characterFromCue(name) !== name
}

// Old versions stored inferred speakers. Check the original scene so declared or speaking names survive.
export function reconcileSceneCharacters(characters: string[], text: string): string[] {
  return characters.some(mayBeLegacyCharacterCue) ? sceneCharacters(text) : characters
}

export function explicitCharacters(text: string): Set<string> {
  const names = new Set<string>()
  for (const row of text.matchAll(characterMetadata)) {
    for (const name of row[1].split(/[、，,；;／/]|\s+和\s+/u)) {
      const character = name.replace(/[（(].*$/u, '').trim()
      if (character) names.add(character)
    }
  }
  return names
}

export function explicitScriptProps(text: string): string[] {
  const names = new Set<string>()
  for (const row of text.matchAll(/^[ \t]*(?:关键道具|道具|props?)[ \t]*[：:][ \t]*([^\r\n]+)$/gimu)) {
    const labels = row[1].replace(/[（(][^()（）]*[）)]/gu, '')
    for (const item of labels.split(/[、，,；;]/u)) {
      const name = item.trim().replace(/[。.]$/u, '')
      if (name) names.add(name)
    }
  }
  return [...names]
}
const additionalMetadataLabels = /^(?:剧名|片名|标题|作者|天气|title|author|weather|notes?)$/iu
export const inlineShotHeader = /^镜头[ \t]*([0-9]{1,3})[ \t]*[（(][ \t]*([0-9]{1,3})[ \t]*秒[ \t]*[）)][ \t]*[：:][ \t]*/u

function sceneHeading(line: string) {
  const title = line.trim().replace(/^#{1,6}[ \t]+/u, '')
  const condensed = title.replace(/^[【[]/u, '')
  const prefix = numberedHeading.exec(condensed) ?? englishHeading.exec(condensed)
  if (!prefix && !screenplayHeading.test(condensed) && !genericHeading.test(condensed)) return null

  const location = (prefix ? condensed.slice(prefix[0].length) : condensed)
    .replace(/^\d+-\d+\s+|^(?:场景|场次)\s*[：:]/u, '')
    .replace(/^[\s【】\[\]：:、.．|｜·・\-—]+/u, '')
    .replace(/[】\]]\s*$/u, '')
    .replace(/(?:\s+[-—|｜]\s*(?:day|night)|\s*[（(](?:内|外|室内|室外|日|夜)[^）)]*[）)]|\s+[内外日夜](?:\s+[内外日夜]){0,2})\s*$/iu, '')
    .trim()
  return { title, location }
}

function sceneCharacters(text: string): string[] {
  const characters = explicitCharacters(text)
  for (const row of text.matchAll(/[^\r\n]+/gu)) {
    const content = stripScriptTimecode(row[0].trimStart())
    const direction = segmentLabel.exec(content)?.[1].trim()
    const speaker = direction && writingCue.test(direction)
      ? characterFromCue(direction) : classifyScriptLine(content)?.speaker
    if (speaker) characters.add(speaker)
  }
  return [...characters]
}

export function parseScenes(text: string): ScriptScene[] {
  const boundaries: Array<{ start: number; title: string; location: string }> = []
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    const heading = sceneHeading(match[0])
    if (heading) boundaries.push({ start: boundaries.length ? match.index : 0, ...heading })
    if (boundaries.length > 200) throw new HttpError(422, '识别到超过 200 个场次，请拆分剧本后重试。')
  }
  if (!boundaries.length) boundaries.push({ start: 0, title: '第 1 场', location: '' })

  return boundaries.map((boundary, index) => {
    const end = boundaries[index + 1]?.start ?? text.length
    const sceneText = text.slice(boundary.start, end)
    return {
      id: randomUUID(),
      title: boundary.title,
      location: locationMetadata.exec(sceneText)?.[1].trim() || boundary.location,
      text: sceneText,
      characters: sceneCharacters(sceneText),
      start: boundary.start,
      end,
    }
  })
}

export function classifyScriptLine(line: string): Pick<ScriptSegment, 'kind' | 'speaker'> | null {
  const content = stripScriptTimecode(line.trimStart())
  if (!content || sceneHeading(content)) return null

  const shot = inlineShotHeader.exec(content)
  if (shot) return /[\p{L}\p{N}]/u.test(content.slice(shot[0].length)) ? { kind: 'action' } : null

  const label = segmentLabel.exec(content)
  if (!label) return { kind: 'action' }

  const name = label[1].trim()
  if (narrationLabels.test(name)) return { kind: 'narration' }
  if (scriptActionCue(content, label) || writingCue.test(name)) return { kind: 'action' }
  if (propLabel.test(name) || metadataLabels.test(name) || additionalMetadataLabels.test(name)) return null
  if (label[2]?.split(/[、，,；;]/u).some((qualifier) => narrationLabels.test(qualifier.trim()))) {
    return { kind: 'narration', speaker: name }
  }
  return { kind: 'dialogue', speaker: name }
}

export function parseSceneSegments(sceneText: string, sceneStart: number): ScriptSegment[] {
  const segments: ScriptSegment[] = []
  let pending: Omit<ScriptSegment, 'text'> | undefined

  function flush() {
    if (!pending) return
    const { start, end } = pending
    segments.push({ ...pending, start: sceneStart + start, end: sceneStart + end, text: sceneText.slice(start, end) })
    pending = undefined
  }

  for (const match of sceneText.matchAll(/[^\r\n]+/gu)) {
    const line = classifyScriptLine(match[0])
    if (!line) {
      flush()
      continue
    }
    const start = match.index
    const end = start + match[0].length
    // A single line terminator joins adjacent action lines without normalizing the source.
    if (line.kind === 'action' && pending?.kind === 'action' && /^(?:\r\n|\r|\n)$/u.test(sceneText.slice(pending.end, start))) {
      pending.end = end
    } else {
      flush()
      pending = { ...line, start, end }
    }
  }
  flush()
  return segments
}

export function readSceneSegments(text: string, start: number, end: number, segments: Omit<ScriptSegment, 'text'>[]): ScriptSegment[] {
  if (segments.some(segment => segment.speaker && mayBeLegacyCharacterCue(segment.speaker))) {
    return parseSceneSegments(text.slice(start, end), start)
  }
  return segments.map(segment => ({ ...segment, text: text.slice(segment.start, segment.end) }))
}

function templateScript(mode: Exclude<ScriptMode, 'import'>, text: string): string {
  const beats = text.trim().split(/\r?\n|(?<=[。！？!?])/u).map((beat) => beat.trim()).filter(Boolean)
  const premise = mode === 'idea' ? beats.join(' ') : beats[0]
  const turn = mode === 'outline' && beats.length > 1 ? beats.slice(1, -1).join('\n') : ''
  const ending = mode === 'outline' && beats.length > 1 ? beats.at(-1) : ''
  return [
    '第 1 场｜初遇（外/日）',
    '人物：主角、同伴',
    `动作：开场设定——${premise}`,
    '主角：等一下，我想弄清楚刚才发生的事。',
    '同伴：我和你一起去，先看看能确认什么。',
    '',
    '第 2 场｜寻找线索（内/日）',
    '人物：主角、同伴',
    `动作：${turn || '两人对照线索，发现原先的判断有一处说不通。'}`,
    '同伴：先别急着下结论。你刚才看见的，和我们找到的线索对不上。',
    '主角：那就从我们最先看到的地方重新查。',
    '',
    '第 3 场｜作出选择（外/夜）',
    '人物：主角、同伴',
    `动作：${ending || '主角回到事情发生的地方，确认真相，并把发现告诉同伴。'}`,
    '主角：我知道接下来该怎么办了。',
    '同伴：走吧，这次我们一起做。',
  ].join('\n')
}

export function buildScriptVersion(
  source: SourceScript,
  kind: ScriptVersion['kind'],
  draft?: string,
): ScriptVersion {
  const text = draft ?? (kind === 'template' && source.mode !== 'import' ? templateScript(source.mode, source.text) : source.text)
  if (!text.trim() || text.length > MAX_SCRIPT_LENGTH || /[\0\uD800-\uDFFF]/u.test(text)) {
    throw new HttpError(422, '剧本内容为空、过长或包含无效字符。')
  }
  return { id: randomUUID(), sourceId: source.id, kind, text, scenes: parseScenes(text), createdAt: new Date().toISOString() }
}

async function extractDocxText(contents: Buffer) {
  if (activeDocxWorkers >= MAX_DOCX_WORKERS) throw new HttpError(429, '正在解析其他 DOCX，请稍后重试。')
  activeDocxWorkers += 1
  try {
    const worker = new Worker(new URL('./docx-worker.ts', import.meta.url), {
      workerData: contents,
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 },
    })
    let timeout: ReturnType<typeof setTimeout> | undefined
    const invalid = () => new HttpError(422, '无法读取 DOCX 文件，请检查文件是否完整、未加密且内容大小符合要求。')
    try {
      return await new Promise<string>((resolve, reject) => {
        timeout = setTimeout(() => reject(invalid()), DOCX_TIMEOUT_MS)
        worker.once('message', (value: unknown) => {
          if (typeof value === 'string') resolve(value)
          else reject(invalid())
        })
        worker.once('error', () => reject(invalid()))
        worker.once('exit', () => reject(invalid()))
      })
    } finally {
      clearTimeout(timeout)
      await worker.terminate()
    }
  } finally {
    activeDocxWorkers -= 1
  }
}

export async function readScriptFile(filename: string, contents: Buffer) {
  if (!contents.length) throw new HttpError(422, '导入文件为空。')
  switch (extname(filename).toLowerCase()) {
    case '.txt': {
      const encoding = contents[0] === 0xff && contents[1] === 0xfe ? 'utf-16le'
        : contents[0] === 0xfe && contents[1] === 0xff ? 'utf-16be' : 'utf-8'
      try {
        return new TextDecoder(encoding, { fatal: true }).decode(contents)
      } catch {
        throw new HttpError(422, '请将 TXT 文件保存为 UTF-8 或带 BOM 的 UTF-16 后重新导入。')
      }
    }
    case '.docx':
      return extractDocxText(contents)
    default:
      throw new HttpError(415, '请导入 TXT 或 DOCX 格式的剧本。')
  }
}
