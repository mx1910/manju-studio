import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ProjectMedia, Shot } from '../shared/domain.ts'
import {
  agnesImageCatalog, AgnesOutputError, downloadAgnesImage, downloadCompatibleImage, hostedKeyframeBaseUrl, imageModelConfig, mediaProviderJson,
} from './agnes.ts'
import type { MediaModelConfig } from './agnes.ts'
import type { ImageProvider } from './image-provider.ts'
import { MAX_MEDIA_SIZE, prepareImage } from './media.ts'
import { assetTypeLabels, referenceViewLabels, shotAssetContinuity } from './shot-visual-continuity.ts'

type ImageRequest = Parameters<ImageProvider['submit']>[0]

const compatibleModel = imageModelConfig?.protocol === 'compatible'
const compatibleReferences = compatibleModel && /(?:^|\/)gpt-image-|(?:^|\/)chatgpt-image-latest$/iu.test(imageModelConfig.modelId)
const compatibleSizes = { '1:1': '1024x1024', '9:16': '1024x1536', '16:9': '1536x1024' } as const
const imageModelId = imageModelConfig?.modelId ?? agnesImageCatalog[0].id
const nativeImage = compatibleModel ? undefined : agnesImageCatalog.find(model => model.id === imageModelId)

export const configuredImageModel: ImageProvider['models'][number] = {
  id: imageModelId,
  name: nativeImage ? `${nativeImage.label} · 1K` : imageModelId,
  aspects: ['9:16', '16:9', '1:1'],
  supportsSeed: false,
  referenceMimeTypes: compatibleReferences ? ['image/png', 'image/jpeg', 'image/webp'] : ['image/png', 'image/jpeg'],
  maxReferences: compatibleModel && !compatibleReferences ? 0 : 3,
  maxReferenceBytes: MAX_MEDIA_SIZE,
  estimateUnits: () => imageModelConfig?.units ?? null,
}

const maxBase64Bytes = 4 * Math.ceil(MAX_MEDIA_SIZE / 3)
const imageResponse = z.object({ data: z.tuple([z.object({
  b64_json: z.string().max(maxBase64Bytes).nullish(),
  url: z.string().max(8192).nullish(),
})]) })
function imagePrompt({ manifest, references }: ImageRequest): string {
  const { shot, source, generation } = manifest
  if (generation?.purpose === 'standalone') return source.text
  const directions = shotAssetContinuity(manifest).map(({ text }) => text)
  // Reference numbers follow the exact order of the attached bytes, including a single image used by several assets.
  const referenceMap = references.map(({ uses }, index) => {
    const roles = uses.map(({ assetType, assetName, view }) =>
      `${assetTypeLabels[assetType]}「${assetName}」${view ? `（${referenceViewLabels[view]}）` : ''}`)
    return `参考图 ${index + 1} → ${roles.join('、')}`
  })
  const sourceText = source.text.trim()
  return [
    `为镜头「${shot.title}」制作 ${generation?.parameters.aspect ?? shot.aspect} 的视频起始关键帧。一张图、一个机位、同一个时刻，整幅画面可直接用作影片首帧。`,
    manifest.shotDirection
      ? `本镜开拍瞬间，仅画这一帧\n${manifest.shotDirection.openingFrame}`
      : `镜头画面与动作\n${shot.description}`,
    shot.composition && `已确认的构图、机位与视觉风格\n${shot.composition}`,
    !manifest.shotDirection && sourceText && sourceText !== shot.description.trim() && `相关剧本文字（交代前因后果）\n${sourceText}`,
    '取景时刻：优先画本镜明确指定的首帧或静态姿态。遇到连续动作，选择开拍一刻已经能看见的事实：谁或什么在何处，与什么有接触、将朝何处运动，此时物件是什么状态。为随后动作留出画面空间。尚未发生的揭示、交接、形变或位移留给视频，不把起点与结果同时画在画面两边。',
    '只呈现镜头可见的主体和环境。对白、旁白、声音与回忆只帮助理解表演；画外声源、被提及的人和其他场次不会因此入画。依照指定景别和视角取舍细节，近景允许裁切，空镜保留空镜，不为展示所有资产而拉远或排队。',
    directions.length && `已绑定的设计和场记（只有本镜可见的部分入画）\n${directions.join('\n')}`,
    referenceMap.length && `随请求实际附带的图片，按附件顺序对应\n${referenceMap.join('\n')}\n角色四视图的四个角度是同一个角色：从中选用与本镜机位对应的外观，同一角色在现场只出现剧本要求的数量。造型图确定穿戴，场景图确定空间、固定设施和光源，道具图确定独立物件的结构，风格图确定呈现方式。根据场景内设施产生的效果保留其来源和位置。不要把设定图的分栏、姿势、衬底或边框搬进分镜。`,
    '镜头之间要能接得上：同一角色保留物种、轮廓、相对身量和可辨认的面部或身体标记；同一套衣装保留颜色分区、层次、扣合、配饰所在的一侧；固定地标之间的方位与距离保持一致；道具保留尺寸、结构、数量、持有人和当前状态。动作或场记明确指定的变化只落在对应项目上。本镜设定优先于通用描述，未说明的特征遵循已有设计。',
    '沿用项目指定的媒介、材质和色彩语言。视角改变可以遮住标记，不可镜像标记本身；让接触或视线关系清晰可读。直接交付满幅画面，避免把剧本渲染成字幕、画格、分镜板、蒙太奇、角色立绘表或带说明的海报。故事中明确指定的字样只按原文出现在对应物体上。',
  ].filter(Boolean).join('\n\n')
}

function verifiedReferenceUris({ manifest, references }: ImageRequest): string[] {
  const pins = manifest.referenceMedia
  if (!Array.isArray(pins) || pins.length !== references.length || references.length > configuredImageModel.maxReferences
    || references.reduce((total, reference) => total + reference.bytes.byteLength, 0) > configuredImageModel.maxReferenceBytes) {
    throw new Error('Agnes image reference limits or locked media count do not match.')
  }
  return references.map(({ mediaId, bytes, mime, size, sha256 }, index) => {
    const pin = pins[index]
    if (mediaId !== pin.mediaId || size !== pin.size || mime !== pin.mime || sha256 !== pin.sha256
      || !configuredImageModel.referenceMimeTypes.includes(mime) || !size || size !== bytes.byteLength
      || createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new Error('Agnes image reference no longer matches the locked media.')
    }
    return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
  })
}

type AgnesImagePrompt = { modelId: string; prompt: string; aspect: Shot['aspect'] }
type AgnesImageOutput = { mime: ProjectMedia['mime']; bytes: Buffer; hostedUrl?: string }

async function requestAgnesImage(
  config: MediaModelConfig, { modelId, prompt, aspect }: AgnesImagePrompt, image: readonly string[], signal: AbortSignal, hosted = false,
): Promise<AgnesImageOutput> {
  const native = config.protocol === 'agnes'
  const payload = native ? {
    model: modelId,
    prompt,
    size: '1K',
    ratio: aspect,
    ...(hosted ? { extra_body: { ...(image.length ? { image } : {}), response_format: 'url' } }
      : image.length ? { extra_body: { image, response_format: 'b64_json' } } : { return_base64: true }),
  } : {
    model: modelId,
    prompt,
    size: compatibleSizes[aspect],
    n: 1,
    ...(image.length ? { images: image.map(image_url => ({ image_url })) } : {}),
  }
  const endpoint = !native && image.length ? 'images/edits' : 'images/generations'
  const raw = await mediaProviderJson(config, endpoint, {
    method: 'POST', body: JSON.stringify(payload), signal,
  }, maxBase64Bytes + 65_536)
  const parsed = imageResponse.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new AgnesOutputError(`Unexpected image response format at ${issue.path.join('.') || 'root'} (${issue.code}).`)
  }

  const { b64_json: encoded, url } = parsed.data.data[0]
  let bytes: Buffer
  if (hosted && url) {
    bytes = await downloadAgnesImage(url, MAX_MEDIA_SIZE, signal)
  } else if (encoded) {
    bytes = Buffer.from(encoded, 'base64')
    const canonical = bytes.toString('base64')
    if (encoded !== canonical && encoded !== canonical.replace(/=+$/, '')) {
      throw new AgnesOutputError('Image data used unexpected Base64 encoding.')
    }
  } else if (!native && url) {
    bytes = await downloadCompatibleImage(config.baseUrl, url, MAX_MEDIA_SIZE, signal)
  } else {
    throw new AgnesOutputError(url ? 'Agnes returned an image URL instead of Base64.' : 'Image response had no media.')
  }
  const prepared = prepareImage('model-image', bytes)
  return { mime: prepared.metadata.mime, bytes, ...(hosted && url ? { hostedUrl: url } : {}) }
}

export async function generateAgnesImage(input: ImageRequest, signal: AbortSignal): Promise<AgnesImageOutput> {
  const generation = input.manifest.generation
  const config = imageModelConfig
  if (!config || input.modelId !== configuredImageModel.id
    || input.manifest.schemaVersion !== 1 || generation?.kind !== 'image'
    || generation.scope.mode !== 'full_shot' || generation.scope.shotId !== input.manifest.shot.id
    || !configuredImageModel.aspects.includes(generation.parameters.aspect) || generation.parameters.seed !== undefined) {
    throw new Error('Invalid Agnes image input.')
  }
  return requestAgnesImage(config, { modelId: input.modelId, prompt: imagePrompt(input), aspect: generation.parameters.aspect },
    verifiedReferenceUris(input), signal, config.protocol === 'agnes' && config.baseUrl === hostedKeyframeBaseUrl && generation.purpose !== 'standalone')
}

export async function generateAgnesAssetImage(input: AgnesImagePrompt, signal: AbortSignal): Promise<AgnesImageOutput> {
  const config = imageModelConfig
  if (!config || input.modelId !== configuredImageModel.id
    || (input.aspect !== '1:1' && input.aspect !== '16:9') || !input.prompt.trim() || input.prompt.length > 12_000) {
    throw new Error('Invalid Agnes asset image input.')
  }
  return requestAgnesImage(config, input, [], signal)
}
