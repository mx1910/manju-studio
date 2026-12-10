import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ShotManifest, ShotVideoPlan } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { AgnesOutputError, agnesMediaOrigin, agnesVideoFlashModelId, downloadAgnesImage, downloadAgnesOutput, hostedKeyframeBaseUrl, mediaProviderJson,
  readMediaProvider, videoModelConfigs } from './agnes.ts'
import type { MediaModelConfig } from './agnes.ts'
import { maxGeneratedVideoBytes } from './generated-video.ts'
import { modelApiEndpoint } from './model-endpoint.ts'
import { referenceViewLabels, shotAssetContinuity } from './shot-visual-continuity.ts'

const aspects: readonly ShotVideoPlan['aspect'][] = ['9:16', '16:9', '1:1']
const compatibleVideoSizes = { '9:16': '720x1280', '16:9': '1280x720' } as const
const compatibleVideoSeconds = [4, 8, 12]
const maxReferences = 5
const maxResponseBytes = 64 * 1024
const videoId = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_.-]+$/u).refine(id => id !== '.' && id !== '..')
const createResponse = z.object({ video_id: videoId })
const compatibleTask = z.object({ id: videoId })
const pollResponse = z.object({
  status: z.enum(['queued', 'in_progress', 'completed', 'failed']),
  url: z.unknown().optional(),
})

type VideoRequirements = Pick<ShotVideoPlan, 'aspect' | 'seed' | 'durationSeconds' | 'sourceImage'> & {
  hasHostedFrame?: boolean
  references: readonly Pick<ShotVideoPlan['references'][number], 'mediaId' | 'mime' | 'size' | 'sha256'>[]
}
type ReferenceUrl = { mediaId: string; url: string }
type VideoStatus = { state: 'pending' } | { state: 'failed' } | { state: 'succeeded'; url?: string }

function requiredVideoModel(modelId: string): MediaModelConfig {
  const config = videoModelConfigs.find(model => model.modelId === modelId)
  if (!config) throw new Error('Video model is not configured.')
  return config
}

export function agnesVideoReferences<T extends VideoRequirements['references'][number]>({ sourceImage, references }: {
  sourceImage?: ShotVideoPlan['sourceImage']; references: readonly T[]
}): readonly T[] {
  return sourceImage ? [] : references
}

function incompatibilities(input: VideoRequirements, mediaOrigin: string | undefined): string[] {
  const { aspect, durationSeconds, seed, sourceImage } = input
  const references = agnesVideoReferences(input)
  const reasons: string[] = []
  if (!aspects.includes(aspect)) reasons.push('Agnes 视频不支持此画幅。')
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 4 || durationSeconds > 12) {
    reasons.push('Agnes 视频支持 4 至 12 秒的整秒时长。')
  }
  if (seed !== undefined && (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff)) {
    reasons.push('Agnes 视频种子应使用 0 至 4294967295 的整数。')
  }
  if (!mediaOrigin && (references.length || (sourceImage && !(input.hasHostedFrame && hostedKeyframeBaseUrl)))) {
    reasons.push('使用 Agnes 视频参考素材需要可读取的供应商首帧或已配置的素材临时链接。')
  }
  if (references.length > maxReferences) reasons.push(`当前 Agnes 视频接入最多接受 ${maxReferences} 张参考图。`)
  if (references.some(({ size }) => size >= 15_000_000) || references.reduce((sum, { size }) => sum + size, 0) >= 50_000_000) {
    reasons.push('Agnes 视频参考图需单张小于 15 MB、合计小于 50 MB。')
  }
  return reasons
}

function compatibleIncompatibilities(input: VideoRequirements): string[] {
  const reasons: string[] = []
  if (input.aspect !== '9:16' && input.aspect !== '16:9') reasons.push('兼容视频接口支持横屏或竖屏。')
  if (!compatibleVideoSeconds.includes(input.durationSeconds)) reasons.push('兼容视频接口支持 4、8 或 12 秒。')
  if (input.seed !== undefined) reasons.push('兼容视频接口不支持指定种子。')
  if (agnesVideoReferences(input).length) reasons.push('此兼容视频接口只支持一张已批准的首帧。')
  return reasons
}

export function agnesVideoModelOptions(input: VideoRequirements): ShotVideoPlan['models'] {
  return videoModelConfigs.map(config => {
    const native = config.protocol === 'agnes'
    const reasons = native ? incompatibilities(input, agnesMediaOrigin) : compatibleIncompatibilities(input)
    const estimate = config.units * input.durationSeconds
    return {
      providerId: config.providerId, providerName: native ? 'Agnes' : '已配置视频服务', modelId: config.modelId,
      modelName: native ? config.modelId === agnesVideoFlashModelId ? 'Agnes Video 2.5 Flash' : 'Agnes Video 2.5' : config.modelId,
      incompatibilities: reasons,
      estimatedUnits: reasons.length === 0 && Number.isSafeInteger(estimate) && estimate >= 0 && estimate <= maxGenerationUnits
        ? estimate : null,
    }
  })
}

function checkedMediaUrl(value: string, projectId: string, { mediaId, sha256 }: { mediaId: string; sha256: string }): string {
  const url = URL.parse(value)
  const segments = url?.pathname.split('/')
  if (!url || !segments || url.origin !== agnesMediaOrigin || url.protocol !== 'https:'
    || url.username || url.password || url.hash || url.searchParams.get('sha256') !== sha256 || segments.length !== 7
    || segments.slice(0, 4).join('/') !== '/api/provider-media/agnes' || segments[4] !== projectId || segments[6] !== mediaId) {
    throw new Error('Agnes video requires a signed URL for the locked media.')
  }
  return url.href
}

function videoPrompt(manifest: ShotManifest, generation: NonNullable<ShotManifest['generation']>, references: readonly ReferenceUrl[] = []): string {
  const { shot, assets, source } = manifest
  if (generation.purpose === 'standalone') return source.text
  const { aspect, durationSeconds } = generation.parameters
  const pictures = references.map(({ mediaId }, index) => {
    const subjects = assets.flatMap(({ name, media, version }) => {
      if (!media?.some(item => item.id === mediaId)) return []
      const view = version.profile?.referenceViews?.find(item => item.mediaId === mediaId)?.view
      return [view ? `${name}（${referenceViewLabels[view]}）` : name]
    })
    return `<Picture ${index + 1}> ${subjects.join('、')}`.trimEnd()
  })
  const assetNotes = shotAssetContinuity(manifest).map(entry => entry.text)
  let opening = '依照本镜分镜与场记建立开场画面。没有图像附件，按文字中可辨认的特征建立主体，在整段视频中保持一致。'
  if (generation.sourceImage) {
    opening = '以随附的已批准首帧作为视频的第一帧。沿用它的构图、人物姿势、衣物细节、物件位置和光向，让已有动作从这个瞬间向前发展；首帧中已经完成的动作不重演。'
  } else if (pictures.length) {
    opening = '以下图片提供各自标注的主体、造型、道具、空间或风格依据。把所需特征落实到同一场景；开场的景别和动作起点服从分镜。多视角描绘的是同一对象，不要把参考图依次当成素材播放。\n' + pictures.join('\n')
  }
  return [
    `拍摄《${shot.title}》这一个镜头，成片 ${durationSeconds} 秒，画幅 ${aspect}。沿用本项目指定的题材、表现媒介和视觉风格。`,
    `【本镜分镜】\n${shot.description}`,
    manifest.shotDirection && `【本镜动作的含义与顺序】\n起始画面：${manifest.shotDirection.openingFrame}\n实际动作：${manifest.shotDirection.action}\n结束画面：${manifest.shotDirection.closingFrame}\n仅演出实际发生的动作。若意图是让某种状态持续，从第一帧到最后一帧都呈现这个状态，包括主体经过或离开画面的瞬间。仅在原作要求变化时才改变环境的照明、亮度、物件位置或持有关系。不要用先改变、再恢复的过程来表达维持原状。`,
    shot.composition && `【导演指定的构图、风格与运镜】\n${shot.composition}`,
    source.text.trim() && source.text.trim() !== shot.description.trim() && `【对应剧本片段】\n${source.text}`,
    `【开场依据】\n${opening}`,
    assetNotes.length && `【本镜资产与当前场记】\n${assetNotes.join('\n')}`,
    '【运动与剪辑】\n在给定时长内，按分镜顺序演出本镜的动作。先让观众认清主体及其与环境的关系；有接触、交接或变化时，给出动作经过和看得清的结果，收在本镜指定的状态。静止、空镜、留白和悬而未决的结尾按原意保留。未指定切镜时持续同一镜头；机位、景别和焦点的变化服务于本镜已写明的事件。',
    '【连续性】\n同一主体转身、移动或经过遮挡后仍保留其轮廓、身份标记、发型和服饰层次。保持场景中固定物体、出入口与主光方向的空间关系；追踪每件关键道具的形状、数量、持有者和放置位置。只有分镜明确给出的换装、递交、位移、变形或时空变化才改变对应要素，其余沿用已有状态。',
    '【声音与画内文字】\n有声部分依照原文标明的说话者、语言、台词和声源；画外音保持在画外。无对白的镜头保留原定声景或静默。标题、场号、时长和调度标注是制作信息；仅在剧本明确要求时显示画内文字或字幕。',
  ].filter(Boolean).join('\n\n')
}

export class AgnesFrameUnavailable extends Error {}

export async function submitAgnesVideo({ modelId, manifest, firstFrameUrl, hostedFrameUrl, firstFrameBytes, references = [] }: {
  modelId: string
  manifest: ShotManifest
  firstFrameUrl?: string
  hostedFrameUrl?: string
  firstFrameBytes?: Buffer
  references?: readonly ReferenceUrl[]
}, signal: AbortSignal): Promise<{ taskId: string }> {
  const config = requiredVideoModel(modelId)
  const generation = manifest.generation
  if (generation?.kind !== 'video' || !Array.isArray(manifest.referenceMedia)) {
    throw new Error('Agnes video requires a locked video manifest.')
  }
  const requirements = { ...generation.parameters, sourceImage: generation.sourceImage, references: manifest.referenceMedia, hasHostedFrame: Boolean(hostedFrameUrl) }
  const option = agnesVideoModelOptions(requirements).find((model) => model.modelId === modelId)
  if (!option || option.estimatedUnits === null) {
    throw new Error('Agnes video cannot use the locked generation parameters.')
  }
  const { durationSeconds, aspect, seed } = generation.parameters
  if (config.protocol === 'compatible') {
    if (aspect === '1:1' || Boolean(generation.sourceImage) !== Boolean(firstFrameBytes) || references.length || firstFrameUrl || hostedFrameUrl) {
      throw new Error('Compatible video request differs from the locked manifest.')
    }
    const response = await mediaProviderJson(config, 'videos', {
      method: 'POST', signal, body: JSON.stringify({
        model: modelId, prompt: videoPrompt(manifest, generation),
        size: compatibleVideoSizes[aspect], seconds: String(durationSeconds),
        ...(firstFrameBytes && generation.sourceImage ? {
          input_reference: { image_url: `data:${generation.sourceImage.mime};base64,${firstFrameBytes.toString('base64')}` },
        } : {}),
      }),
    }, maxResponseBytes)
    const receipt = compatibleTask.safeParse(response)
    if (!receipt.success) throw new Error('Video model did not return a receipt.')
    return { taskId: receipt.data.id }
  }
  if (Boolean(generation.sourceImage) !== Boolean(firstFrameUrl || hostedFrameUrl) || firstFrameBytes || (firstFrameUrl && hostedFrameUrl)) {
    throw new Error('Agnes video source image differs from the locked manifest.')
  }
  const pins = agnesVideoReferences(requirements)
  const byId = new Map(references.map((reference) => [reference.mediaId, reference]))
  if (byId.size !== references.length || references.length !== pins.length) {
    throw new Error('Agnes video reference list differs from the locked manifest.')
  }
  const ordered = pins.map((pin) => {
    const reference = byId.get(pin.mediaId)
    if (!reference) throw new Error('Agnes video reference list differs from the locked manifest.')
    return { mediaId: pin.mediaId, url: checkedMediaUrl(reference.url, manifest.projectId, pin) }
  })
  let firstFrame = firstFrameUrl && generation.sourceImage ? checkedMediaUrl(firstFrameUrl, manifest.projectId, generation.sourceImage) : undefined
  if (hostedFrameUrl && generation.sourceImage) {
    const pin = generation.sourceImage
    if (config.baseUrl !== hostedKeyframeBaseUrl) throw new AgnesFrameUnavailable('首帧来源与视频服务不一致。')
    try {
      const bytes = await downloadAgnesImage(hostedFrameUrl, pin.size, signal)
      if (bytes.length !== pin.size || createHash('sha256').update(bytes).digest('hex') !== pin.sha256) {
        throw new AgnesFrameUnavailable('供应商托管的图片与已批准的首帧不一致。')
      }
    } catch {
      throw new AgnesFrameUnavailable('无法核实供应商托管的首帧，请重新生成并批准首帧。')
    }
    firstFrame = hostedFrameUrl
  }
  const media = firstFrame
    ? { mode: 'keyframe', first_frame: firstFrame }
    : ordered.length ? { mode: 'reference', images: ordered.map(({ url }) => url) } : { mode: 'text' }

  const response = await mediaProviderJson(config, 'videos', {
    method: 'POST', signal, body: JSON.stringify({
      model: modelId, prompt: videoPrompt(manifest, generation, ordered),
      // In keyframe mode Agnes derives the aspect from the approved input image.
      size: '720P', ...(firstFrame ? {} : { aspect_ratio: aspect }), seconds: String(durationSeconds), n: 1,
      ...(seed === undefined ? {} : { seed }), ...media,
    }),
  }, maxResponseBytes)
  const receipt = createResponse.safeParse(response)
  if (!receipt.success) throw new Error('Agnes did not return a video receipt.')
  return { taskId: receipt.data.video_id }
}

export async function readAgnesVideoStatus(modelId: string, taskId: string, signal: AbortSignal): Promise<VideoStatus> {
  const config = requiredVideoModel(modelId)
  if (!videoId.safeParse(taskId).success) throw new Error('Invalid video receipt.')
  const url = config.protocol === 'agnes'
    ? new URL('/agnesapi', config.baseUrl)
    : modelApiEndpoint(config.baseUrl, `videos/${encodeURIComponent(taskId)}`)
  if (config.protocol === 'agnes') url.search = new URLSearchParams({ video_id: taskId, model_name: modelId }).toString()
  const response = await mediaProviderJson(config, url, { method: 'GET', signal }, maxResponseBytes)
  if (config.protocol === 'compatible' && compatibleTask.safeParse(response).data?.id !== taskId) {
    throw new Error('Video model response does not match the saved video receipt.')
  }
  const task = pollResponse.safeParse(response)
  if (!task.success) throw new Error('Agnes did not return a valid video task state.')
  if (task.data.status === 'failed') return { state: 'failed' }
  if (task.data.status !== 'completed') return { state: 'pending' }
  if (config.protocol === 'compatible') return { state: 'succeeded' }
  const outputUrl = task.data.url
  if (typeof outputUrl !== 'string' || !outputUrl || outputUrl.length > 8192) {
    throw new AgnesOutputError('Agnes completed a video task without a valid output URL.')
  }
  return { state: 'succeeded', url: outputUrl }
}

export async function downloadAgnesVideo(modelId: string, taskId: string, url: string | undefined, signal: AbortSignal): Promise<Buffer> {
  const config = requiredVideoModel(modelId)
  if (!videoId.safeParse(taskId).success) throw new AgnesOutputError('Invalid video receipt.')
  const bytes = config.protocol === 'agnes'
    ? await downloadAgnesOutput(url ?? '', maxGeneratedVideoBytes, signal)
    : await readMediaProvider(config, modelApiEndpoint(config.baseUrl, `videos/${encodeURIComponent(taskId)}/content`),
      { signal }, maxGeneratedVideoBytes, 'video/mp4')
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp' || bytes.readUInt32BE(0) < 16 || bytes.readUInt32BE(0) > bytes.length) {
    throw new AgnesOutputError('Agnes did not return a valid MP4 video.')
  }
  return bytes
}
