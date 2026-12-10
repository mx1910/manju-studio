import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { classifyScriptLine, parseScenes, parseSceneSegments, readSceneSegments, reconcileSceneCharacters } from '../server/script.ts'
import { extractAssetRequirements, reconcileCharacterRequirements, reconcileScriptRequirements, reviewAssetRequirements } from '../server/asset-requirement-roles.ts'
import { shortFilmAssetDescription } from '../server/short-film.ts'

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

const filmScenes = parseScenes('第1场：工作间\n道具：铜钥匙（旧、系绳）、工具盒\n动作：无声的阿青把铜钥匙放进工具盒。顶灯一直亮着。\n第2场：站台\n动作：阿青拿出铜钥匙，走进人群。\n甲：我听说你带了相册。\n环境声：工具盒掉落的声音。')
const filmSource = { versionId: randomUUID(), scenes: filmScenes }
const requirements = reconcileScriptRequirements([], filmSource, new Map(filmScenes.map(s => [s.id, s.text])),
  ['顶灯', '相册', '工具盒'], ['顶灯'], ['阿青'])
assert.deepEqual(filmScenes.map(s => s.characters), [[], ['甲']])
assert.deepEqual(requirements.filter(item => item.type === 'prop').map(({ name, sceneIds }) => [name, sceneIds]), [
  ['铜钥匙', filmScenes.map(s => s.id)], ['工具盒', [filmScenes[0].id]],
])
assert.deepEqual(requirements.find(item => item.name === '阿青')?.sceneIds, filmScenes.map(s => s.id))
const emptyScene = parseScenes('第1场：天台\n道具：无独立道具。\n动作：顶灯照着台阶。')
const noPortableItem = reconcileScriptRequirements([], { versionId: randomUUID(), scenes: emptyScene },
  new Map(emptyScene.map(s => [s.id, s.text])), ['灯'], ['顶灯'])
assert(!noPortableItem.some(item => item.type === 'prop'))

const stationScenes = parseScenes('第1场：渡口值班室\n室内固定镜头：桌边只有阿禾。\n第2场：渡口值班室内部\n摄影机：停在桌面上。\n第3场：渡口值班室门外\n外景全景：大门关上。')
assert.deepEqual(stationScenes.map(s => s.characters), [[], [], []])
assert.deepEqual(extractAssetRequirements({ versionId: randomUUID(), scenes: stationScenes }).items.map(item => [item.name, item.sceneIds]), [
  ['渡口值班室', stationScenes.slice(0, 2).map(s => s.id)], ['渡口值班室门外', [stationScenes[2].id]],
])
assert.deepEqual(reconcileSceneCharacters(['室内固定镜头'], stationScenes[0].text), [])

const casting = parseScenes('第1场：值班室\n阿禾站在门口。\n她把袖口拉平。')
const castingNotes = shortFilmAssetDescription({ type: 'character', name: '阿禾', sceneIds: [casting[0].id] }, casting, {
  sourceMode: 'idea', sourceText: '阿禾下班，她给同事留灯。', visualStyle: '实景',
})
assert(castingNotes.includes('阿禾下班，她给同事留灯。'))
assert(castingNotes.includes('她把袖口拉平。'))
