import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkProviderDraft } from '../server/provider-script-review.ts'

const timing = { durationSeconds: 16, shotMode: 'auto' }
const scene = (place, action) => `第1场：${place}\n时间：预计 16 秒\n${action}`

test('a short film needs a specific location, even when the field is labelled', () => {
  for (const place of ['地点待定', '地点待定。', '场景地点：待确定', '待定', 'TODO', 'TBD…']) {
    assert.throws(() => checkProviderDraft(scene(place, '红灯亮起。'), timing), /短片第 1 场需要/u, place)
  }
})

test('an editorial placeholder cannot be the only action in a scene', () => {
  for (const action of [
    '（待补镜头内容）', '动作：（待补充）。', '镜头1（8秒）：【待补画面】', '00:04 （待补镜头内容）',
    '镜头特写：（待补镜头内容）', '环境声：（待补内容）', '环境声：待定', '屏幕文字：（待填写）', '动作：',
  ]) {
    assert.throws(() => checkProviderDraft(scene('展厅', action), timing), /短片第 1 场需要/u, action)
  }
})

test('each scene needs its own concrete action', () => {
  const text = ['第1场：展厅', '时间：预计 8 秒', '红灯亮起。', '第2场：走廊', '时间：预计 8 秒',
    '（待补镜头内容）', '值班员：灯亮了。'].join('\r\n')
  assert.throws(() => checkProviderDraft(text, timing), /短片第 2 场需要/u)
})

test('real actions and place names may contain the same words', () => {
  assert.equal(checkProviderDraft(scene('待定书店。', '红灯亮起。'), timing).verdict, 'pass')
  for (const action of ['（红灯亮起。）', '动作：她把写着“待补镜头内容”的纸贴上墙。',
    '屏幕文字：待定', '（待补镜头内容）\n红灯亮起。']) {
    assert.equal(checkProviderDraft(scene('待定书店', action), timing).verdict, 'pass', action)
  }
})

test('ordinary model drafts need concrete places and at least one real action across the script', () => {
  assert.throws(() => checkProviderDraft('第1场：地点待定\n红灯亮起。'), /缺少场次地点或动作/u)
  assert.throws(() => checkProviderDraft('第1场：展厅\n（待补镜头内容）'), /缺少场次地点或动作/u)
  assert.equal(checkProviderDraft('第1场：展厅\n红灯亮起。\n第2场：走廊\n值班员：有人吗？').verdict, 'pass')
})
