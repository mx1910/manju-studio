import assert from 'node:assert/strict'
import { test } from 'node:test'

// The provider protocol runs locally in process. No credentials or network access are needed.
process.env.DEEPSEEK_API_KEY = 'fixture-visual-revision'
delete process.env.DEEPSEEK_API_KEY_FILE
delete process.env.MANJU_DESKTOP_CONTROL
const { applyVisualRevision, proposeVisualRevision } = await import('../server/visual-revision.ts')
const color = { field: 'description', before: '灰外套', after: '蓝外套' }
const patch = (...edits) => JSON.stringify({ edits })
const dialogue = '守夜人：先留着。'
const fields = { description: '  灰外套。\r\n' + dialogue + '\r\n', composition: '室内灯一直亮着。\n音效：风声。  ' }
const base = { fields, source: fields.description, context: { era: '民国' }, operation: '修改镜头', guidance: '保持人物身份和资产归属。', lockedDialogue: [dialogue] }

function provider(t, replies) {
  const inputs = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const [, user] = JSON.parse(init.body).messages
    const data = JSON.parse(user.content)
    inputs.push(data)
    const reply = replies.shift()
    assert(reply, 'Unexpected provider request')
    const response = typeof reply === 'function' ? reply(data) : reply
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response) } }], usage: { total_tokens: 7 } })
  })
  t.after(() => assert.equal(replies.length, 0))
  return inputs
}
const ready = input => ({
  decision: 'ready',
  intent: { goal: input.instruction, situation: '', intendedAction: input.instruction, openingState: '', closingState: '',
    characters: [], sceneFixtures: [], props: [], preserve: ['保留对白和构图'], allowedChanges: [input.instruction], evidence: [input.instruction] },
})
const accept = { verdict: 'accept', supportedProps: [] }

test('a camera or sound change leaves every other byte and lock intact', () => {
  const next = applyVisualRevision(fields, patch({ field: 'composition', before: '风声', after: '细雨声' }), [dialogue])
  assert.deepEqual(next.fields, { ...fields, composition: fields.composition.replace('风声', '细雨声') })
  assert.deepEqual(applyVisualRevision({ description: '无人空镜。', composition: '' }, patch({
    field: 'composition', before: '', after: '音效：远处一道闷雷。',
  })).fields, { description: '无人空镜。', composition: '音效：远处一道闷雷。' })
  assert.deepEqual(applyVisualRevision(fields, patch({ field: 'composition', before: fields.composition, after: '' })).fields,
    { ...fields, composition: '' })
})

test('wrong fields, ambiguous or overlapping patches, changed dialogue, and malformed full rewrites are rejected', () => {
  const descriptionOnly = { description: fields.description }
  for (const raw of [JSON.stringify({ description: '完全重写' }), patch({ ...color, field: 'composition' }),
    patch({ ...color, field: 'profile' }), patch(color, color), patch({ ...color, before: '' }),
    patch({ ...color, before: '不存在' }), patch({ ...color, after: '文'.repeat(4000) }), patch({ ...color, line: 2 }),
    patch({ ...color, before: descriptionOnly.description, after: ' ' })]) {
    assert.throws(() => applyVisualRevision(descriptionOnly, raw), /无法准确对应/u)
  }
  assert.throws(() => applyVisualRevision({ description: '门对着门。' }, patch({ ...color, before: '门' })), /无法准确对应/u)
  assert.throws(() => applyVisualRevision(fields, patch({ ...color, before: '先留着', after: '关灯' }), [dialogue]), /剧本对白/u)
  assert.throws(() => applyVisualRevision(fields, patch()), /未找到/u)
})

test('unique explicit replacements run the verified interpretation first and need no writer', async t => {
  const calls = provider(t, [ready, accept])
  const instruction = '只把“灰外套”改成“蓝外套”'
  const result = await proposeVisualRevision({ ...base, instruction, fields: { description: fields.description } })
  assert.deepEqual(result.fields, { description: fields.description.replace('灰外套', '蓝外套') })
  assert.equal(result.generation.totalTokens, 14)
  assert.equal(calls[0].instruction, instruction)
  assert.deepEqual(calls[0].context.readOnly, base.context)
  assert.equal(calls[1].candidate.goal, instruction)
})

test('semantic requests use the current interpretation; the original source and undisturbed fields are carried to review', async t => {
  const calls = provider(t, [ready, accept, { edits: [color] }, { approved: true }])
  const instruction = '换成蓝外套，保持房间里的光和声音。'
  const result = await proposeVisualRevision({ ...base, instruction })
  assert.deepEqual(result.fields, { ...fields, description: fields.description.replace('灰外套', '蓝外套') })
  assert.equal(result.generation.totalTokens, 28)
  assert.equal(calls[2].creativeIntent.goal, instruction)
  assert.deepEqual(calls[3].edits, [color])
  assert.equal(calls[3].source, fields.description)
  assert.equal(calls[3].proposedFields.composition, fields.composition)
})

test('a collateral edit does not reach preview when independent scope review rejects it', async t => {
  provider(t, [ready, accept, { edits: [color, { field: 'composition', before: '一直亮着', after: '熄灭' }] }, { approved: false }])
  await assert.rejects(proposeVisualRevision({ ...base, instruction: '只改外套颜色' }), /未通过本次修改范围/u)
})

test('clarification returns before any writing or review of candidate text', async t => {
  provider(t, [{ decision: 'clarify', question: '指的是哪件外套？' }])
  await assert.rejects(proposeVisualRevision({ ...base, instruction: '改一下那件' }), /指的是哪件外套/u)
})
