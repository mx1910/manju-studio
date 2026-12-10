import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const mode = process.argv[2]
const modes = ['desktop', 'server', 'native-desktop', 'native-hosted-frame', 'native-image-21', 'agnes-text-cn', 'agnes-pro-cn', 'disabled']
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
const hosted = mode === 'native-hosted-frame'
const nativeDesktop = mode === 'native-desktop' || nativeImage21 || hosted
const native = mode === 'server' || nativeDesktop
const desktop = mode !== 'server'
const mediaOrigin = 'https://manju-media.example'
if (native && !hosted) Object.assign(process.env, { MANJU_PUBLIC_ORIGIN: mediaOrigin, MANJU_AGNES_MEDIA_ORIGIN: mediaOrigin })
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

if (hosted) {
  const { agnesHostedImageUrl } = await import('../server/agnes.ts')
  const { AgnesFrameUnavailable } = await import('../server/agnes-video-provider.ts')
  const { readPinnedVideoSource } = await import('../server/video-source.ts')
  const outputUrl = 'https://storage.googleapis.com/agnes-aigc/fixture.png?signature=fixture'
  assert(agnesHostedImageUrl(outputUrl))
  for (const rejected of [
    'http://storage.googleapis.com/agnes-aigc/img.png', 'https://storage.googleapis.com/unrelated/img.png',
    'https://storage.googleapis.com/agnes-aigc/../unrelated/img.png', 'https://storage.googleapis.com/agnes-aigc-other/img.png',
    'https://cos-platform-outputs.agnes-ai.cn.evil.invalid/img.png', 'https://user@api.agnes-ai.cn/img.png',
    'https://api.agnes-ai.cn/img.png#fragment',
  ]) assert.equal(agnesHostedImageUrl(rejected), undefined, rejected)
  const providerUrl = imageModelConfig.baseUrl
  const modelId = imageModelConfig.modelId
  const signal = AbortSignal.timeout(5000)
  const sourceImage = {
    candidateId: 'official', mediaId: 'frame', mime: 'image/png', size: png.length,
    sha256: createHash('sha256').update(png).digest('hex'),
  }
  const shot = { id: 'shot', title: '值班室', description: '空镜', composition: '固定镜头' }
  const parameters = { aspect: '16:9', durationSeconds: 8 }
  const manifest = { schemaVersion: 1, projectId: 'project', source: { text: '空镜' }, referenceMedia: [], assets: [], shot,
    generation: { kind: 'image', parameters, scope: { mode: 'full_shot', shotId: shot.id } } }
  expected.push({ url: providerUrl + '/images/generations', key: 'fixture-image',
    body: body => assert.deepEqual(body.extra_body, { response_format: 'url' }), response: { data: [{ url: outputUrl }] } },
  { url: outputUrl, response: new Response(png) })
  const result = await generateAgnesImage({ requestId: 'still', modelId, references: [], manifest }, signal)
  assert.deepEqual(result, { bytes: png, mime: 'image/png', hostedUrl: outputUrl })
  const stored = { sha256: sourceImage.sha256, size_bytes: png.length, mime_type: sourceImage.mime,
    content: null, agnes_image_url: outputUrl, agnes_image_base_url: providerUrl }
  const pin = row => readPinnedVideoSource({ query: async () => ({ rows: [row] }) }, manifest, sourceImage, false)
  assert.equal((await pin(stored)).hostedUrl, outputUrl)
  assert.equal((await pin({ ...stored, agnes_image_base_url: 'https://api.agnes-ai.cn/v1' })).hostedUrl, undefined)
  assert.equal((await pin({ ...stored, agnes_image_url: null })).hostedUrl, undefined)
  const framed = { ...manifest, generation: { ...manifest.generation, kind: 'video', sourceImage } }
  const input = { modelId: videoModelConfigs[0].modelId, manifest: framed, hostedFrameUrl: outputUrl }
  const quote = hasHostedFrame => agnesVideoModelOptions({ ...parameters, sourceImage, references: [], hasHostedFrame })[0]
  assert.equal(quote(false).estimatedUnits, null)
  assert.equal(quote(true).estimatedUnits, 16)
  assert.equal(agnesVideoModelOptions({ ...parameters, references: [sourceImage] })[0].estimatedUnits, null)
  for (const response of [new Response(Buffer.alloc(png.length, 0)), new Response(null, { status: 403 })]) {
    expected.push({ url: outputUrl, response })
    await assert.rejects(submitAgnesVideo(input, signal), AgnesFrameUnavailable)
    assert.equal(expected.length, 0)
  }
  expected.push({ url: outputUrl, response: new Response(png) }, {
    url: providerUrl + '/videos', key: 'fixture-video', response: { video_id: 'hosted_frame_task' },
    body: body => {
      assert.equal(body.mode, 'keyframe')
      assert.equal(body.first_frame, outputUrl)
      assert(!Object.hasOwn(body, 'aspect_ratio'))
      assert.equal(body.images, undefined)
    },
  })
  assert.deepEqual(await submitAgnesVideo(input, signal), { taskId: 'hosted_frame_task' })
  assert.equal(expected.length, 0)
  console.log('Verified native hosted keyframe handoff, output allowlist, integrity and expiry before video submission.')
  process.exit(0)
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
  const detail = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/ksAAAAASUVORK5CYII=', 'base64')
  const references = [
    { mediaId: 'object', bytes: detail, uses: [{ assetType: 'prop', assetName: '信筒', view: 'detail' }] },
    { mediaId: 'actor', bytes: png, uses: [
      { assetType: 'character', assetName: '纸鸟', view: 'front' }, { assetType: 'look', assetName: '靛蓝围巾' },
    ] },
  ].map(ref => ({ ...ref, mime: 'image/png', size: ref.bytes.length, sha256: createHash('sha256').update(ref.bytes).digest('hex') }))
  const scene = '纸鸟抬起扣着铜盖的信筒，随后把它打开。'
  const manifest = {
    schemaVersion: 1, shot: { id: 'shot', title: '第一镜', description: scene, composition: '剪纸，近景' },
    source: { text: scene }, referenceMedia: references.map(({ bytes, uses, ...pin }) => pin),
    assets: [
      { id: 'bird', name: '纸鸟', type: 'character', version: { description: '左翼缺角' }, constraints: { kind: 'character', position: 'left' } },
      { id: 'scarf', name: '靛蓝围巾', type: 'look', characterId: 'bird', version: { description: '两圈，末端垂左' } },
      { id: 'tube', name: '信筒', type: 'prop', version: { description: '细窄纸筒', profile: { type: 'prop', state: '散开' } },
        constraints: { kind: 'prop', state: '扣紧' } },
      { id: 'station', name: '邮站', type: 'location', version: { description: '窗口左侧有刻痕' } },
    ],
    stateSnapshot: { state: { costumes: { bird: { lookAssetId: 'scarf' } }, propHolders: { tube: 'bird' },
      positions: { bird: { position: 'right', detail: '旧的右侧标记' } }, environments: { station: '窗口半开' }, notes: [] } },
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
        image: references.map(ref => 'data:image/png;base64,' + ref.bytes.toString('base64')), response_format: 'b64_json',
      })
      assert.equal(body.prompt.split(scene).length - 1, 1)
      assert.match(body.prompt, /一个机位、同一个时刻/u)
      assert.match(body.prompt, /参考图 1 → 道具「信筒」（细节）/u)
      assert.match(body.prompt, /参考图 2 → 角色「纸鸟」（正面）、造型「靛蓝围巾」/u)
      assert.match(body.prompt, /四个角度是同一个角色/u)
      for (const cue of ['剪纸，近景', '左翼缺角', '当前造型：靛蓝围巾', '穿戴者：纸鸟', '当前持有人：纸鸟', '画面位置：左侧', '使用状态：扣紧', '场景当前状态：窗口半开']) {
        assert(body.prompt.includes(cue), cue)
      }
      assert.doesNotMatch(body.prompt, /散开|旧的右侧标记/u)
    },
    response: { data: [{ b64_json: png.toString('base64') }] },
  })
  const { bytes } = await generateAgnesImage({ requestId: 'keyframe', modelId: imageInput.modelId, manifest, references }, signal)
  assert.deepEqual(bytes, png)
  const standalone = { ...manifest, referenceMedia: [], assets: [], generation: { ...manifest.generation, purpose: 'standalone' } }
  expected.push({ url: imageUrl, key: imageKey, body: body => assert.equal(body.prompt, scene), response: { data: [{ b64_json: png.toString('base64') }] } })
  await generateAgnesImage({ requestId: 'standalone', modelId: imageInput.modelId, manifest: standalone, references: [] }, signal)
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
  projectId: 'project', shot: { title: '暗房交接', description: '阿弦将蓝色片盒放上木桌。', composition: '定格动画，固定侧面机位' },
  assets: [
    { id: 'actor', type: 'character', name: '阿弦', version: { description: '棕色卷发', profile: { referenceViews: [{ mediaId: 'portrait', view: 'side' }] } }, media: [{ id: 'portrait' }] },
    { id: 'coat', type: 'look', name: '灰布外套', characterId: 'actor', version: { description: '右袖一枚铜扣' } },
    { id: 'case', type: 'prop', name: '蓝色片盒', version: { description: '扁平圆盒' }, media: [{ id: 'case-photo' }] },
  ],
  source: { text: '音效：片盒触桌。' }, referenceMedia: [],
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
    if (native) assert.equal(body.aspect_ratio, '16:9')
    assert.equal(body.seconds, '8')
    assert.match(body.prompt, /8 秒，画幅 16:9/u)
    for (const text of [manifest.shot.description, manifest.shot.composition, manifest.source.text, '没有图像附件', '右袖一枚铜扣', '穿戴者：阿弦']) {
      assert(body.prompt.includes(text))
    }
    assert.doesNotMatch(body.prompt, /<Picture|随附的已批准首帧|漫剧/u)
  },
  response: native ? { video_id: 'fixture_task' } : { id: 'fixture_task' },
})
assert.deepEqual(await submitAgnesVideo({ modelId: video.modelId, manifest }, signal), { taskId: 'fixture_task' })
const pin = mediaId => ({ mediaId, sha256: createHash('sha256').update(mediaId).digest('hex'), mime: 'image/png', size: png.length })
const pins = [pin('case-photo'), pin('portrait')]
const firstFrame = { ...pin('approved-frame'), candidateId: 'approved' }
const mediaLink = ({ mediaId, sha256 }) => `${mediaOrigin}/api/provider-media/agnes/project/job/${mediaId}?sha256=${sha256}`
const videoResponse = native ? { video_id: 'fixture_task' } : { id: 'fixture_task' }
const framed = { ...manifest, referenceMedia: pins, generation: { ...manifest.generation, sourceImage: firstFrame } }
expected.push({
  url: videoUrl, key: videoKey, response: videoResponse,
  body: body => {
    assert.match(body.prompt, /以随附的已批准首帧作为视频的第一帧/u)
    assert.match(body.prompt, /右袖一枚铜扣/u)
    assert.doesNotMatch(body.prompt, /<Picture|没有图像附件/u)
    assert.equal(body.images, undefined)
    if (native) {
      assert.equal(body.mode, 'keyframe')
      assert.equal(body.first_frame, mediaLink(firstFrame))
      assert(!Object.hasOwn(body, 'aspect_ratio'))
    } else {
      assert.deepEqual(body.input_reference, { image_url: `data:image/png;base64,${png.toString('base64')}` })
    }
  },
})
await submitAgnesVideo({ modelId: video.modelId, manifest: framed,
  ...(native ? { firstFrameUrl: mediaLink(firstFrame) } : { firstFrameBytes: png }) }, signal)
if (native) {
  expected.push({
    url: videoUrl, key: videoKey, response: videoResponse,
    body: body => {
      assert.equal(body.mode, 'reference')
      assert.equal(body.aspect_ratio, '16:9')
      assert.deepEqual(body.images, pins.map(mediaLink))
      assert.match(body.prompt, /<Picture 1> 蓝色片盒\n<Picture 2> 阿弦（侧面）/u)
      assert.doesNotMatch(body.prompt, /随附的已批准首帧|没有图像附件/u)
      assert.equal(body.first_frame, undefined)
    },
  })
  // Ordering is pinned in the manifest, independent of the worker's URL resolution order.
  await submitAgnesVideo({ modelId: video.modelId, manifest: { ...manifest, referenceMedia: pins },
    references: pins.toReversed().map(item => ({ mediaId: item.mediaId, url: mediaLink(item) })) }, signal)
} else {
  assert.equal(agnesVideoModelOptions({ ...manifest.generation.parameters, references: pins })[0].estimatedUnits, null)
}
expected.push({ url: videoUrl, key: videoKey, response: videoResponse, body: body => assert.equal(body.prompt, manifest.source.text) })
await submitAgnesVideo({ modelId: video.modelId,
  manifest: { ...manifest, generation: { ...manifest.generation, purpose: 'standalone' } } }, signal)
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
