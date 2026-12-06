import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { classifyScriptLine, parseScenes, parseSceneSegments, readSceneSegments, reconcileSceneCharacters } from '../server/script.ts'
import { extractAssetRequirements, reconcileCharacterRequirements, reviewAssetRequirements } from '../server/asset-requirement-roles.ts'

const first = [
  '第1场：仓库', '红灯亮起。', '环境声：窗外有雨声。', '屏幕文字：请稍候。',
  '门牌文字：内部试音。', '00:04 镜头推近。', '值班员：我到了。',
].join('\n')
const second = '第2场：走廊\n人物：屏幕文字\n００：０４ 镜头推近。\n00：请通报。\n00:04 值班员（画外音）：到了。'
const script = first + '\n灯亮了💡。\r\n' + second
const scenes = parseScenes(script)
assert.deepEqual(scenes.map(s => s.characters), [['值班员'], ['屏幕文字', '00', '值班员']])
for (const cue of ['环境声：窗外有雨声。', '屏幕文字：请稍候。', '门牌文字：内部试音。', '00:04 镜头推近。']) {
  assert.deepEqual(classifyScriptLine(cue), { kind: 'action' })
  assert(parseSceneSegments(first, 0).some(segment => segment.kind === 'action' && segment.text.includes(cue)))
}
assert.equal(classifyScriptLine('00:04'), null)
assert.deepEqual(classifyScriptLine('00：请通报。'), { kind: 'dialogue', speaker: '00' })
assert.deepEqual(classifyScriptLine('00:04 值班员（画外音）：到了。'), { kind: 'narration', speaker: '值班员' })

const source = { versionId: randomUUID(), scenes }
const plan = extractAssetRequirements(source)
assert.deepEqual(reviewAssetRequirements(source, plan), plan)
assert.deepEqual(plan.items.filter(item => item.type === 'character').map(({ name, sceneIds }) => [name, sceneIds]), [
  ['值班员', scenes.map(s => s.id)], ['屏幕文字', [scenes[1].id]], ['00', [scenes[1].id]],
])

// Prior releases saved the timecode as a speaker and lost the name following it.
const legacyNames = ['屏幕文字', '００', '00']
assert.deepEqual(reconcileSceneCharacters(legacyNames, second), scenes[1].characters)
const legacyPlan = [{ type: 'character', name: '００', sceneIds: [scenes[1].id] }]
assert.deepEqual(reconcileCharacterRequirements(legacyPlan, source), plan.items)

const oldCue = '００：０４ 镜头推近。'
const start = script.indexOf(oldCue)
const oldAnalysis = [{ start, end: start + oldCue.length, kind: 'dialogue', speaker: '００' }]
const restored = readSceneSegments(script, scenes[1].start, scenes[1].end, oldAnalysis)
assert.deepEqual(restored.map(({ kind, speaker }) => [kind, speaker]), [
  ['action', undefined], ['dialogue', '00'], ['narration', '值班员'],
])
assert.equal(restored[0].text, oldCue)
for (const segment of restored) assert.equal(segment.text, script.slice(segment.start, segment.end))
