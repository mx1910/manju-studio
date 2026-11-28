import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const mode = process.argv[2]
if (!mode) {
  for (const test of ['desktop', 'server', 'native-desktop', 'disabled']) {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), test], { stdio: 'inherit' })
    assert.equal(result.status, 0, test)
  }
  console.log('Independent model generation slots, native fallbacks, and output boundaries passed.')
  process.exit(0)
}
assert(['desktop', 'server', 'native-desktop', 'disabled'].includes(mode))
for (const name of Object.keys(process.env)) {
  if (/^(?:MANJU_|DEEPSEEK_)/iu.test(name)) delete process.env[name]
}
// Imports construct a lazy pool. No database or external model calls are made.
process.env.MANJU_DATABASE_URL = 'postgresql://localhost:5432/model-runtime-fixture'
const native = mode === 'server' || mode === 'native-desktop'
const desktop = mode !== 'server'
if (desktop) Object.assign(process.env, {
  MANJU_DESKTOP_CONTROL: '1',
  MANJU_DESKTOP_SETTINGS_DIR: tmpdir(),
  MANJU_HOST: '127.0.0.1',
})
Object.assign(process.env, {
  MANJU_TEXT_BASE_URL: mode === 'native-desktop' ? 'https://api.deepseek.com' : 'http://127.0.0.1:9021/text/v1',
  MANJU_TEXT_KEY: mode === 'disabled' ? '' : 'fixture-text',
  MANJU_TEXT_MODEL: mode === 'native-desktop' ? 'deepseek-flash' : 'fixture-chat',
  MANJU_IMAGE_BASE_URL: mode === 'native-desktop' ? 'https://apihub.agnes-ai.com' : 'http://127.0.0.1:9022/image/v1',
  MANJU_IMAGE_KEY: mode === 'disabled' ? '' : 'fixture-image',
  MANJU_IMAGE_MODEL: mode === 'native-desktop' ? 'agnes-image-2.5-flash' : 'fixture-image',
  MANJU_VIDEO_BASE_URL: mode === 'native-desktop' ? 'https://apihub.agnes-ai.com/v1' : 'http://127.0.0.1:9023/video/v1',
  MANJU_VIDEO_KEY: mode === 'disabled' ? '' : 'fixture-video',
  MANJU_VIDEO_MODEL: mode === 'native-desktop' ? 'agnes-video-2.5-flash' : 'fixture-video',
  MANJU_AGNES_IMAGE_UNITS: '3',
  MANJU_AGNES_VIDEO_FLASH_UNITS_PER_SECOND: '2',
})
if (mode === 'server' || mode === 'disabled') Object.assign(process.env, {
  DEEPSEEK_API_KEY: 'fixture-legacy-text',
  MANJU_AGNES_API_KEY: 'fixture-legacy-media',
})

const { expandWithDeepSeek, textModelActive } = await import('../server/text-model.ts')
const { AgnesOutputError, imageModelConfig, videoModelConfigs, isAgnesSubmissionRefused } = await import('../server/agnes.ts')
const { generateAgnesAssetImage } = await import('../server/agnes-image-provider.ts')
const { imageModelOptions } = await import('../server/image-provider.ts')
const { agnesVideoModelOptions, downloadAgnesVideo, readAgnesVideoStatus, submitAgnesVideo } = await import('../server/agnes-video-provider.ts')
if (mode === 'disabled') {
  assert.equal(textModelActive, false, 'Cleared slots must suppress the old shared key')
  assert.equal(imageModelConfig, undefined)
  assert.deepEqual(videoModelConfigs, [])
  assert.equal(await expandWithDeepSeek('idea', '本地草稿'), null)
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

expected.push({
  url: native ? 'https://api.deepseek.com/chat/completions' : 'http://127.0.0.1:9021/text/v1/chat/completions',
  key: mode === 'server' ? 'fixture-legacy-text' : 'fixture-text',
  body: body => assert.equal(body.model, native ? 'deepseek-flash' : 'fixture-chat'),
  response: { choices: [{ finish_reason: 'stop', message: { content: '第1场：场景' } }] },
})
assert.equal(await expandWithDeepSeek('idea', '一段脚本'), '第1场：场景')
const [video] = videoModelConfigs
assert.equal(videoModelConfigs.length, 1)
assert.equal(imageModelConfig.modelId, native ? 'agnes-image-2.5-flash' : 'fixture-image')
assert.equal(video.modelId, native ? 'agnes-video-2.5-flash' : 'fixture-video')
assert.equal(imageModelConfig.units, native ? 3 : 1)
assert.equal(video.units, native ? 2 : 1)
if (!native) {
  const hash = createHash('sha256').update(imageModelConfig.baseUrl).digest('hex').slice(0, 24)
  assert.equal(imageModelConfig.providerId, `desktop-image-${hash}`)
  assert.notEqual(video.providerId, imageModelConfig.providerId)
}
assert(imageModelOptions({ aspect: '16:9', references: [] }).some(option => option.modelId === imageModelConfig.modelId))

const signal = AbortSignal.timeout(5000)
const imageInput = { modelId: imageModelConfig.modelId, prompt: '做一张参考图', aspect: '1:1' }
const imageUrl = native ? 'https://apihub.agnes-ai.com/v1/images/generations' : 'http://127.0.0.1:9022/image/v1/images/generations'
const imageKey = mode === 'server' ? 'fixture-legacy-media' : 'fixture-image'
expected.push({
  url: imageUrl, key: imageKey,
  body: body => {
    assert.equal(body.model, imageInput.modelId)
    assert.equal(body.size, native ? '1K' : '1024x1024')
  },
  response: { data: [{ b64_json: png.toString('base64') }] },
})
assert.deepEqual((await generateAgnesAssetImage(imageInput, signal)).bytes, png)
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
