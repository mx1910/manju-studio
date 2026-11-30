import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const mode = process.argv[2]
const modes = ['desktop', 'server', 'native-desktop', 'native-image-21', 'agnes-text-cn', 'agnes-pro-cn', 'disabled']
if (!mode) {
  for (const test of modes) {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), test], { stdio: 'inherit' })
    assert.equal(result.status, 0, test)
  }
  console.log('Independent model generation slots, native fallbacks, and output boundaries passed.')
  process.exit(0)
}
assert(modes.includes(mode))
for (const name of Object.keys(process.env)) {
  if (/^(?:MANJU_|DEEPSEEK_)/iu.test(name)) delete process.env[name]
}
// Imports construct a lazy pool. No database or external model calls are made.
process.env.MANJU_DATABASE_URL = 'postgresql://localhost:5432/model-runtime-fixture'
const nativeImage21 = mode === 'native-image-21'
const agnesPro = mode === 'agnes-pro-cn'
const agnesText = mode === 'agnes-text-cn' || agnesPro
const agnesTextModel = agnesPro ? 'agnes-3.0-pro' : 'agnes-2.5-flash'
const nativeDesktop = mode === 'native-desktop' || nativeImage21
const native = mode === 'server' || nativeDesktop
const desktop = mode !== 'server'
const nativeImageId = nativeImage21 ? 'agnes-image-2.1-flash' : 'agnes-image-2.5-flash'
const nativeImageOrigin = nativeImage21 ? 'https://apihub.agnes-ai.cn' : 'https://apihub.agnes-ai.com'
if (desktop) Object.assign(process.env, {
  MANJU_DESKTOP_CONTROL: '1',
  MANJU_DESKTOP_SETTINGS_DIR: tmpdir(),
  MANJU_HOST: '127.0.0.1',
})
Object.assign(process.env, {
  MANJU_TEXT_BASE_URL: agnesText ? 'https://apihub.agnes-ai.cn/v1' : nativeDesktop ? 'https://api.deepseek.com' : 'http://127.0.0.1:9021/text/v1',
  MANJU_TEXT_KEY: mode === 'disabled' ? '' : 'fixture-text',
  MANJU_TEXT_MODEL: agnesText ? agnesTextModel : nativeDesktop ? 'deepseek-flash' : 'fixture-chat',
  MANJU_IMAGE_BASE_URL: nativeDesktop ? nativeImageOrigin : 'http://127.0.0.1:9022/image/v1',
  MANJU_IMAGE_KEY: mode === 'disabled' ? '' : 'fixture-image',
  MANJU_IMAGE_MODEL: nativeDesktop ? nativeImageId : 'fixture-image',
  MANJU_VIDEO_BASE_URL: nativeDesktop ? 'https://apihub.agnes-ai.com/v1' : 'http://127.0.0.1:9023/video/v1',
  MANJU_VIDEO_KEY: mode === 'disabled' ? '' : 'fixture-video',
  MANJU_VIDEO_MODEL: nativeDesktop ? 'agnes-video-2.5-flash' : 'fixture-video',
  MANJU_AGNES_IMAGE_UNITS: '3',
  MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND: '2',
})
if (mode === 'server' || mode === 'disabled') Object.assign(process.env, {
  DEEPSEEK_API_KEY: 'fixture-legacy-text',
  MANJU_AGNES_API_KEY: 'fixture-legacy-media',
})

const { expandWithTextModel, requestTextCompletion, TextModelError, textModelActive } = await import('../server/text-model.ts')
const { agnesImageCatalog, AgnesOutputError, imageModelConfig, videoModelConfigs, isAgnesSubmissionRefused } = await import('../server/agnes.ts')
const { generateAgnesAssetImage, generateAgnesImage } = await import('../server/agnes-image-provider.ts')
const { imageModelOptions } = await import('../server/image-provider.ts')
const { agnesVideoModelOptions, downloadAgnesVideo, readAgnesVideoStatus, submitAgnesVideo } = await import('../server/agnes-video-provider.ts')
if (mode === 'disabled') {
  assert.equal(textModelActive, false, 'Cleared slots must suppress the old shared key')
  assert.equal(imageModelConfig, undefined)
  assert.deepEqual(videoModelConfigs, [])
  await assert.rejects(expandWithTextModel('idea', '本地草稿'), TextModelError)
  process.exit(0)
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XJObUwAAAABJRU5ErkJggg==', 'base64')
const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftyp01234567')])
const expected = []
globalThis.fetch = async (value, init) => {
  const item = expected.shift()
  assert(item, 'No unexpected outgoing calls')
  assert.equal(String(value), item.url)
  assert.equal(init.redirect, 'error')
  const key = new Headers(init.headers).get('authorization')
  assert.equal(key, item.key ? `Bearer ${item.key}` : null)
  if (item.body) item.body(JSON.parse(init.body))
  return item.response instanceof Response ? item.response : Response.json(item.response)
}

const textUrl = agnesText ? 'https://apihub.agnes-ai.cn/v1/chat/completions'
  : native ? 'https://api.deepseek.com/chat/completions' : 'http://127.0.0.1:9021/text/v1/chat/completions'
const textModel = agnesText ? agnesTextModel : native ? 'deepseek-flash' : 'fixture-chat'
const textKey = mode === 'server' ? 'fixture-legacy-text' : 'fixture-text'
const normalText = { choices: [{ finish_reason: 'stop', message: { content: '第1场：场景' } }] }
expected.push({
  url: textUrl, key: textKey, response: normalText,
  body: body => {
    assert.equal(body.model, textModel)
    assert.equal(body.max_tokens, native || agnesText ? 8192 : 3000)
    assert.equal(body.max_completion_tokens, undefined)
    assert.deepEqual(body.chat_template_kwargs, agnesPro ? { enable_thinking: false } : undefined)
  },
})
assert.deepEqual(await expandWithTextModel('idea', '一段脚本'), {
  text: '第1场：场景', generation: { source: 'provider', model: textModel },
})
expected.push({ url: textUrl, key: textKey, response: normalText, body: body => {
  assert.equal(body.max_tokens, 3000)
  assert.equal(body.chat_template_kwargs, undefined)
} })
await requestTextCompletion([{ role: 'user', content: '整理需求卡' }])
expected.push({
  url: textUrl, key: textKey,
  response: { choices: [{ finish_reason: 'stop', message: { content: '', reasoning_content: 'private fixture thought' } }] },
})
await assert.rejects(expandWithTextModel('idea', '一段脚本'), error => error instanceof TextModelError
  && error.status === 502 && /正文/u.test(error.message) && !error.message.includes('private fixture thought'))
if (agnesPro) {
  expected.push({
    url: textUrl, key: textKey, response: {
      choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: 'private fixture thought' } }],
      usage: { completion_tokens: 8192, total_tokens: 8450 },
    },
  })
  await assert.rejects(expandWithTextModel('outline', '36 秒短片'), error => error instanceof TextModelError
    && error.status === 502 && /输出上限/u.test(error.message))
}
const [video] = videoModelConfigs
assert.equal(videoModelConfigs.length, 1)
assert.deepEqual(agnesImageCatalog.map(({ id }) => id), ['agnes-image-2.5-flash', 'agnes-image-2.1-flash'])
assert.equal(imageModelConfig.modelId, native ? nativeImageId : 'fixture-image')
assert.equal(video.modelId, native ? 'agnes-video-2.5-flash' : 'fixture-video')
assert.equal(imageModelConfig.units, native ? 3 : 1)
assert.equal(video.units, native ? 2 : 1)
if (!native) {
  const hash = createHash('sha256').update(imageModelConfig.baseUrl).digest('hex').slice(0, 24)
  assert.equal(imageModelConfig.providerId, `desktop-image-${hash}`)
  assert.notEqual(video.providerId, imageModelConfig.providerId)
}
const imageOption = imageModelOptions({ aspect: '16:9', references: [] }).find(({ modelId }) => modelId === imageModelConfig.modelId)
assert.equal(imageOption?.modelName, native ? `Agnes Image ${nativeImage21 ? '2.1' : '2.5'} Flash · 1K` : 'fixture-image')

const signal = AbortSignal.timeout(5000)
const imageInput = { modelId: imageModelConfig.modelId, prompt: '做一张参考图', aspect: '1:1' }
const imageUrl = native ? `${nativeImageOrigin}/v1/images/generations` : 'http://127.0.0.1:9022/image/v1/images/generations'
const imageKey = mode === 'server' ? 'fixture-legacy-media' : 'fixture-image'
expected.push({
  url: imageUrl, key: imageKey,
  body: body => {
    assert.equal(body.model, imageInput.modelId)
    assert.equal(body.size, native ? '1K' : '1024x1024')
    if (native) {
      assert.equal(body.ratio, '1:1')
      assert.equal(body.return_base64, true)
      assert.equal(body.extra_body, undefined)
    }
  },
  response: { data: [{ b64_json: png.toString('base64') }] },
})
assert.deepEqual((await generateAgnesAssetImage(imageInput, signal)).bytes, png)
if (nativeImage21) {
  const sha256 = createHash('sha256').update(png).digest('hex')
  const reference = { mediaId: 'reference', size: png.byteLength, sha256, mime: 'image/png' }
  const manifest = {
    schemaVersion: 1, shot: { id: 'shot', title: '第一镜', description: '主角进入车站' },
    source: { text: '' }, assets: [], referenceMedia: [reference],
    generation: { kind: 'image', parameters: { aspect: '9:16' }, scope: { mode: 'full_shot', shotId: 'shot' } },
  }
  expected.push({
    url: imageUrl, key: imageKey,
    body: body => {
      assert.equal(body.model, 'agnes-image-2.1-flash')
      assert.equal(body.size, '1K')
      assert.equal(body.ratio, '9:16')
      assert.equal(body.return_base64, undefined)
      assert.deepEqual(body.extra_body, {
        image: [`data:image/png;base64,${png.toString('base64')}`], response_format: 'b64_json',
      })
    },
    response: { data: [{ b64_json: png.toString('base64') }] },
  })
  const references = [{ ...reference, bytes: png, uses: [{ assetType: 'character', assetName: '主角', view: 'front' }] }]
  const { bytes } = await generateAgnesImage({ requestId: 'keyframe', modelId: imageInput.modelId, manifest, references }, signal)
  assert.deepEqual(bytes, png)
}
if (!native) {
  expected.push({
    url: imageUrl, key: imageKey, response: { data: [{ url: 'https://outside.invalid/output.png' }] },
  })
  await assert.rejects(generateAgnesAssetImage(imageInput, signal), AgnesOutputError)
  expected.push(
    { url: imageUrl, key: imageKey, response: { data: [{ url: '/output.png' }] } },
    { url: 'http://127.0.0.1:9022/output.png', response: new Response('denied', { status: 403 }) },
  )
  await assert.rejects(generateAgnesAssetImage(imageInput, signal),
    error => error instanceof AgnesOutputError && !isAgnesSubmissionRefused(error))
}

const manifest = {
  projectId: 'project', shot: { title: '第一镜', description: '镜头动作', composition: '' },
  assets: [], source: { text: '' }, referenceMedia: [],
  generation: { kind: 'video', parameters: { aspect: '16:9', durationSeconds: 8 } },
}
const videoKey = mode === 'server' ? 'fixture-legacy-media' : 'fixture-video'
const videoUrl = native ? 'https://apihub.agnes-ai.com/v1/videos' : 'http://127.0.0.1:9023/video/v1/videos'
const taskUrl = `${videoUrl}/fixture_task`
assert.equal(agnesVideoModelOptions({ ...manifest.generation.parameters, references: [] })[0].estimatedUnits, native ? 16 : 8)
expected.push({
  url: videoUrl, key: videoKey,
  body: body => {
    assert.equal(body.model, video.modelId)
    assert.equal(body.size, native ? '720P' : '1280x720')
    assert.equal(body.seconds, '8')
  },
  response: native ? { video_id: 'fixture_task' } : { id: 'fixture_task' },
})
assert.deepEqual(await submitAgnesVideo({ modelId: video.modelId, manifest }, signal), { taskId: 'fixture_task' })
const nativeOutput = 'https://platform-outputs.agnes-ai.space/fixture.mp4'
expected.push(
  {
    url: native ? `https://apihub.agnes-ai.com/agnesapi?video_id=fixture_task&model_name=${video.modelId}` : taskUrl,
    key: videoKey,
    response: native ? { status: 'completed', url: nativeOutput } : { status: 'completed', id: 'fixture_task' },
  },
  { url: native ? nativeOutput : `${taskUrl}/content`, key: native ? undefined : videoKey, response: new Response(mp4) },
)
const result = await readAgnesVideoStatus(video.modelId, 'fixture_task', signal)
assert.equal(result.state, 'succeeded')
assert.deepEqual(await downloadAgnesVideo(video.modelId, 'fixture_task', result.url, signal), mp4)
assert.deepEqual(expected, [])
