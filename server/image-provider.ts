import type { ProjectMedia, ShotGenerationReference, ShotImagePlan, ShotManifest } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { imageModelConfig } from './agnes.ts'
import { configuredImageModel } from './agnes-image-provider.ts'
import { localImageProvider } from './local-image-provider.ts'

type Reference = ShotGenerationReference
type Requirements = Pick<ShotImagePlan, 'aspect' | 'seed'> & { references: readonly Reference[] }

interface ImageModel {
  id: string
  name: string
  aspects: readonly ShotImagePlan['aspect'][]
  supportsSeed: boolean
  referenceMimeTypes: readonly ProjectMedia['mime'][]
  maxReferences: number
  maxReferenceBytes: number
  estimateUnits: (input: Requirements) => number | null
}

type ImageTask =
  | { state: 'pending' }
  | { state: 'succeeded'; resultId: string; actualUnits: number }
  | { state: 'failed'; actualUnits: number }

export interface ImageProvider {
  id: string
  name: string
  models: readonly ImageModel[]
  submit(input: {
    requestId: string
    modelId: string
    manifest: ShotManifest
    references: readonly (Reference & { bytes: Uint8Array })[]
  }, signal: AbortSignal): Promise<{ taskId: string }>
  status(taskId: string, signal: AbortSignal): Promise<ImageTask>
  result(taskId: string, resultId: string, signal: AbortSignal): Promise<{ mime: ProjectMedia['mime']; bytes: Uint8Array }>
  cancel?(taskId: string, signal: AbortSignal): Promise<void>
}

type ImageCatalog = Pick<ImageProvider, 'id' | 'name' | 'models'>
const imageProviders: ImageCatalog[] = [localImageProvider]
if (imageModelConfig) {
  imageProviders.push({
    id: imageModelConfig.providerId,
    name: imageModelConfig.protocol === 'agnes' ? 'Agnes' : '已配置图片服务',
    models: [configuredImageModel],
  })
}

export function imageModelOptions(input: Requirements, providers: readonly ImageCatalog[] = imageProviders): ShotImagePlan['models'] {
  const totalBytes = input.references.reduce((sum, reference) => sum + reference.size, 0)
  return providers.flatMap((provider) => provider.models.map((model) => {
    const incompatibilities: string[] = []
    if (!model.aspects.includes(input.aspect)) incompatibilities.push('该模型不支持此画幅。')
    if (input.seed !== undefined && !model.supportsSeed) incompatibilities.push('该模型不支持指定种子。')
    if (input.references.length > model.maxReferences) incompatibilities.push(`该模型最多接受 ${model.maxReferences} 张参考图。`)
    if (totalBytes > model.maxReferenceBytes) incompatibilities.push('参考图总大小超过该模型的限制。')
    if (input.references.some(({ mime }) => !model.referenceMimeTypes.includes(mime))) {
      incompatibilities.push('有参考图的格式不受该模型支持。')
    }
    const estimate = incompatibilities.length ? null : model.estimateUnits(input)
    return {
      providerId: provider.id, providerName: provider.name, modelId: model.id, modelName: model.name, incompatibilities,
      estimatedUnits: estimate !== null && Number.isSafeInteger(estimate) && estimate >= 0 && estimate <= maxGenerationUnits ? estimate : null,
    }
  }))
}
