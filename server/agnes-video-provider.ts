import { z } from 'zod'
import type { ShotManifest, ShotVideoPlan } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { AgnesOutputError, agnesMediaOrigin, agnesVideoFlashModelId, downloadAgnesOutput, mediaProviderJson,
  readMediaProvider, videoModelConfigs } from './agnes.ts'
import type { MediaModelConfig } from './agnes.ts'
import { maxGeneratedVideoBytes } from './generated-video.ts'
import { modelApiEndpoint } from './model-endpoint.ts'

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
}): T[] {
  return references.filter(({ mediaId, sha256, mime, size }) => !sourceImage || sourceImage.mediaId !== mediaId
    || sourceImage.sha256 !== sha256 || sourceImage.mime !== mime || sourceImage.size !== size)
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
  if (sourceImage && references.length) reasons.push('Agnes 视频需在指定首帧和使用独立参考图之间选择一种模式。')
  if ((sourceImage || references.length) && !mediaOrigin) reasons.push('使用 Agnes 视频参考素材需要先配置素材临时链接。')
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

function videoPrompt(manifest: ShotManifest, referenceUrls: readonly ReferenceUrl[], hasFirstFrame: boolean): string {
  const { shot, assets, source, stateSnapshot } = manifest
  if (manifest.generation?.purpose === 'standalone') return source.text
  const referenceNumbers = new Map(referenceUrls.map(({ mediaId }, index) => [mediaId, index + 1]))
  const assetNames = new Map(assets.map(({ id, name }) => [id, name]))
  const assetNotes = assets.map(({ id, type, name, version, direction, localChange, constraints, media }) => {
    const pictures = (media ?? []).flatMap(({ id: mediaId }) => {
      const number = referenceNumbers.get(mediaId)
      const view = version.profile?.referenceViews.find((entry) => entry.mediaId === mediaId)?.view
      return number === undefined ? [] : [`<Picture ${number}>${view ? `（${view}）` : ''}`]
    })
    const profile = Object.entries(version.profile ?? {}).flatMap(([key, value]) =>
      key !== 'type' && key !== 'holderCharacterId' && typeof value === 'string' && value.trim() ? [`${key}=${value}`] : [],
    )
    const constraintDetails = Object.entries(constraints ?? {}).flatMap(([key, value]) => {
      if (key === 'kind' || typeof value !== 'string' || !value.trim()) return []
      const detail = key === 'holderCharacterId' ? assetNames.get(value) : value
      return detail ? [`${key}=${detail}`] : []
    })
    const state = stateSnapshot?.state
    const costume = state?.costumes[id]
    const costumeName = costume && assetNames.get(costume.lookAssetId)
    const holder = state?.propHolders[id]
    const holderName = holder ? assetNames.get(holder) : undefined
    const position = state?.positions[id]
    const continuity = [
      costumeName && `当前造型 ${costumeName}`,
      holder === null ? '当前无人持有' : holderName && `当前由 ${holderName} 持有`,
      position && `当前位置 ${position.position}${position.detail ? `（${position.detail}）` : ''}`,
      state?.environments[id],
      ...(state?.notes.filter(({ assetId }) => assetId === id).map(({ text }) => text) ?? []),
    ].filter(Boolean)
    return [
      `${type}「${name}」${localChange === 'allowed' ? '' : '，保持既定外观与状态'}`,
      version.description, direction, ...profile, ...constraintDetails, ...continuity,
      pictures.length ? `参考 ${pictures.join('、')}` : '',
    ].filter(Boolean).join('；')
  })
  return [
    '生成一个连续的漫剧镜头，遵循给定的镜头构图和动作，仅呈现此镜头的剧情。',
    hasFirstFrame ? '从指定首帧接续动作，并维持首帧中的人物身份、造型和场景。' : '',
    `${shot.title}\n${shot.description}`,
    shot.composition ? `镜头构图和运镜\n${shot.composition}` : '',
    source.text.trim() ? `剧本原文（保留此处有声对白的原词和语言）\n${source.text}` : '',
    assetNotes.length ? `资产和连续性要求\n${assetNotes.join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
}

export async function submitAgnesVideo({ modelId, manifest, firstFrameUrl, firstFrameBytes, references = [] }: {
  modelId: string
  manifest: ShotManifest
  firstFrameUrl?: string
  firstFrameBytes?: Buffer
  references?: readonly ReferenceUrl[]
}, signal: AbortSignal): Promise<{ taskId: string }> {
  const config = requiredVideoModel(modelId)
  const generation = manifest.generation
  if (generation?.kind !== 'video' || !Array.isArray(manifest.referenceMedia)) {
    throw new Error('Agnes video requires a locked video manifest.')
  }
  const requirements = { ...generation.parameters, sourceImage: generation.sourceImage, references: manifest.referenceMedia }
  const option = agnesVideoModelOptions(requirements).find((model) => model.modelId === modelId)
  if (!option || option.estimatedUnits === null) {
    throw new Error('Agnes video cannot use the locked generation parameters.')
  }
  const { durationSeconds, aspect, seed } = generation.parameters
  if (config.protocol === 'compatible') {
    if (aspect === '1:1' || Boolean(generation.sourceImage) !== Boolean(firstFrameBytes) || references.length || firstFrameUrl) {
      throw new Error('Compatible video request differs from the locked manifest.')
    }
    const response = await mediaProviderJson(config, 'videos', {
      method: 'POST', signal, body: JSON.stringify({
        model: modelId, prompt: videoPrompt(manifest, [], Boolean(firstFrameBytes)),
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
  if (Boolean(generation.sourceImage) !== Boolean(firstFrameUrl) || firstFrameBytes) {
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
  const media = firstFrameUrl && generation.sourceImage
    ? { mode: 'keyframe', first_frame: checkedMediaUrl(firstFrameUrl, manifest.projectId, generation.sourceImage) }
    : ordered.length ? { mode: 'reference', images: ordered.map(({ url }) => url) } : { mode: 'text' }

  const response = await mediaProviderJson(config, 'videos', {
    method: 'POST', signal, body: JSON.stringify({
      model: modelId, prompt: videoPrompt(manifest, ordered, Boolean(firstFrameUrl)),
      size: '720P', aspect_ratio: aspect, seconds: String(durationSeconds), n: 1,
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
