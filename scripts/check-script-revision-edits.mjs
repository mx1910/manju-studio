import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyScriptRevision } from '../server/script-revision-edits.ts'

const source = '  第1场：修表台\r\n林岚：慢一点。\r\n\r\n第2场：玻璃门\n林岚：还差一步。\r\n动作：墨绿表盒仍在左手。  \n'
const patch = (...edits) => JSON.stringify({ edits })
const dialogue = { line: 5, before: '还差一步。', after: '听，咔哒。' }
const prop = { line: 6, before: '左手', after: '右手' }
const exact = '把“还差一步。”改成“听，咔哒。”，其他内容保持原样'

test('an explicit literal edit preserves all other bytes, including mixed line endings and spaces', () => {
  const result = applyScriptRevision(source, exact, patch(dialogue))
  assert.equal(result.revised, source.replace('还差一步。', '听，咔哒。'))
  assert.equal(result.exactReplacement, true)
})

test('a quoted replacement rejects a wrong new line and collateral changes on the same or another line', () => {
  for (const edits of [[{ ...dialogue, after: '等一等。' }], [dialogue, prop],
    [{ ...dialogue, before: '林岚：还差一步。', after: '阿岚：听，咔哒。' }]]) {
    assert.throws(() => applyScriptRevision(source, exact, patch(...edits)), /无法准确对应原文/u)
  }
})

test('invalid, ambiguous, overlapping or missing anchors cannot mutate a script', () => {
  for (const response of [source, JSON.stringify({ text: source }), patch({ ...dialogue, line: 2 }),
    patch({ ...dialogue, line: 999 }), patch(dialogue, dialogue), patch({ ...dialogue, before: '' }),
    patch({ ...dialogue, after: dialogue.before })]) {
    assert.throws(() => applyScriptRevision(source, '调整第二场台词', response), /无法准确对应原文/u)
  }
  assert.throws(() => applyScriptRevision('走，走。', '调整台词', patch({ line: 1, before: '走', after: '停' })), /无法准确对应原文/u)
  assert.throws(() => applyScriptRevision(source + '还差一步。', exact, patch(dialogue)), /未能唯一定位/u)
})

test('multiple targeted changes use original offsets and insert lines in the surrounding newline style', () => {
  const extra = { line: 2, before: '慢一点。', after: '慢一点。\n动作：雨停。' }
  const result = applyScriptRevision(source, '增加雨停的动作，并把表盒换到右手', patch(prop, extra))
  assert.equal(result.revised, source.replace('慢一点。', '慢一点。\r\n动作：雨停。').replace('左手', '右手'))
  assert.equal(result.exactReplacement, false)
})
