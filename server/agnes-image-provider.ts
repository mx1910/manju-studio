import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ProjectMedia, Shot } from '../shared/domain.ts'
import { agnesImageCatalog, AgnesOutputError, downloadCompatibleImage, imageModelConfig, mediaProviderJson } from './agnes.ts'
import type { MediaModelConfig } from './agnes.ts'
import type { ImageProvider } from './image-provider.ts'
import { MAX_MEDIA_SIZE, prepareImage } from './media.ts'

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
const assetLabels = { character: '角色', look: '造型', location: '场景', prop: '道具', style: '画风' }
const viewLabels = { front: '正面', side: '侧面', 'three-quarter': '四分之三侧面', back: '背面', overview: '全景', detail: '细节', other: '其他视角' }
const positionLabels = { left: '左侧', center: '中央', right: '右侧' }
const depthLabels = { foreground: '前景', midground: '中景', background: '背景' }
const facingLabels = { camera: '面向镜头', left: '面向左侧', right: '面向右侧', away: '背向镜头' }
const sizeLabels = { small: '小', medium: '中', large: '大' }

function imagePrompt({ manifest, references }: ImageRequest): string {
  const { shot, source, assets, generation, stateSnapshot } = manifest
  if (generation?.purpose === 'standalone') return source.text
  const names = new Map(assets.map(({ id, name }) => [id, name]))
  const locked = new Set(generation?.scope.lockedAssetIds)
  const world = stateSnapshot?.state
  const directions = assets.map(({ id, type, name, version, direction, characterId, constraints }) => {
    const profile = version.profile
    const details = [version.description, direction]
    if (profile?.type === 'character') details.push(profile.appearance, profile.physique, profile.identifyingFeatures)
    if (profile?.type === 'look') details.push(profile.clothing, profile.makeup, profile.hair, profile.accessories, profile.equipment)
    if (profile?.type === 'location') details.push(profile.layout, profile.fixedObjects, profile.lighting)
    if (profile?.type === 'prop') details.push(profile.shape, profile.scale, profile.state)
    if (profile?.type === 'style') details.push(profile.palette, profile.linework, profile.lighting, profile.realism, profile.conventions)

    const characterName = characterId && names.get(characterId)
    if (characterName) details.push(`所属角色 ${characterName}`)
    const costume = world?.costumes[id]
    const costumeName = costume && names.get(costume.lookAssetId)
    if (costumeName) details.push(`当前造型 ${costumeName}`)
    let holderId: string | null | undefined = profile?.type === 'prop' ? profile.holderCharacterId : undefined
    if (world && Object.hasOwn(world.propHolders, id)) holderId = world.propHolders[id]
    if (constraints?.kind === 'prop' && constraints.holderCharacterId !== undefined) holderId = constraints.holderCharacterId
    const holderName = holderId && names.get(holderId)
    if (holderName) details.push(`由 ${holderName} 持有`)
    if (holderId === null) details.push('当前无持有人')

    const position = constraints?.position ?? world?.positions[id]?.position
    if (position) details.push(`画面位置 ${positionLabels[position]}`)
    if (world?.positions[id]?.detail) details.push(world.positions[id].detail)
    if (constraints?.kind === 'character') {
      if (constraints.depth) details.push(depthLabels[constraints.depth])
      if (constraints.facing) details.push(facingLabels[constraints.facing])
      if (constraints.size) details.push(`相对大小 ${sizeLabels[constraints.size]}`)
      if (constraints.action) details.push(`动作 ${constraints.action}`)
    }
    if (constraints?.kind === 'prop' && constraints.state) details.push(`道具状态 ${constraints.state}`)
    if (world?.environments[id]) details.push(`场景当前状态 ${world.environments[id]}`)
    for (const note of world?.notes ?? []) {
      if (note.assetId === id && note.text) details.push(note.text)
    }
    return `${assetLabels[type]} ${name}${locked.has(id) ? '（锁定）' : ''}：${details.filter(Boolean).join('；')}`
  })
  const descriptions = references.map(({ uses }, index) => {
    const roles = uses.map(({ assetType, assetName, view }) => `${assetLabels[assetType]} ${assetName}${view ? `的${viewLabels[view]}` : ''}`)
    return `参考图 ${index + 1}：${roles.join('、')}`
  })
  return [
    '生成一张漫剧分镜图，按镜头构图和锁定资产制作，保持角色外观与场景细节一致。',
    `镜头：${shot.title}`,
    `画面：${shot.description}`,
    shot.composition && `构图：${shot.composition}`,
    source.text && `剧本原文（用于理解剧情和表演）：\n${source.text}`,
    directions.length && `资产与场记：\n${directions.join('\n')}`,
    descriptions.length && descriptions.join('\n'),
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
type AgnesImageOutput = { mime: ProjectMedia['mime']; bytes: Buffer }

async function requestAgnesImage(
  config: MediaModelConfig, { modelId, prompt, aspect }: AgnesImagePrompt, image: readonly string[], signal: AbortSignal,
): Promise<AgnesImageOutput> {
  const native = config.protocol === 'agnes'
  const payload = native ? {
    model: modelId,
    prompt,
    size: '1K',
    ratio: aspect,
    ...(image.length ? { extra_body: { image, response_format: 'b64_json' } } : { return_base64: true }),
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
  if (encoded) {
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
  return { mime: prepared.metadata.mime, bytes }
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
    verifiedReferenceUris(input), signal)
}

export async function generateAgnesAssetImage(input: AgnesImagePrompt, signal: AbortSignal): Promise<AgnesImageOutput> {
  const config = imageModelConfig
  if (!config || input.modelId !== configuredImageModel.id
    || (input.aspect !== '1:1' && input.aspect !== '16:9') || !input.prompt.trim() || input.prompt.length > 12_000) {
    throw new Error('Invalid Agnes asset image input.')
  }
  return requestAgnesImage(config, input, [], signal)
}
