import type { CanvasProductionItem, FinalVideoPlan, Project } from '../shared/domain'

export interface ShortFilmStage {
  key: 'brief' | 'script' | 'asset-design' | 'asset-images' | 'storyboard' | 'keyframes' | 'videos' | 'export'
  label: string
  destination: 'overview' | 'script' | 'assets' | 'director'
  status: 'complete' | 'current' | 'pending' | 'optional'
  description: string
  actionLabel: string
}

interface ProgressEvidence {
  briefConfirmed: boolean
  production?: CanvasProductionItem[]
  finalVideoPlan?: FinalVideoPlan
  exportedPlanHash?: string
}

interface StageDefinition extends Omit<ShortFilmStage, 'status'> {
  complete: boolean
  optional?: boolean
}

export function deriveShortFilmProgress(project: Project, evidence: ProgressEvidence) {
  const script = project.versions.find(version => version.id === project.approvedScriptId)
  const requirements = script && project.assetRequirements?.scriptVersionId === script.id
    ? project.assetRequirements.items
    : undefined
  const activeAssets = new Map(project.assets.filter(asset => !asset.archivedAt).map(asset => [asset.id, asset]))
  const requiredAssets = requirements?.map(requirement => activeAssets.get(requirement.existingAssetId ?? ''))
  const designedAssets = requiredAssets?.filter(asset => asset?.versions.length).length ?? 0
  const designComplete = requiredAssets !== undefined && designedAssets === requiredAssets.length
  const projectMedia = new Set(project.media.map(media => media.id))
  const approvedAssetImages = requiredAssets?.filter(asset => {
    const selected = asset?.versions.find(version => version.id === asset.approvedVersionId)
    return selected?.mediaIds?.some(id => projectMedia.has(id))
  }).length ?? 0
  const assetImagesComplete = requiredAssets !== undefined && approvedAssetImages === requiredAssets.length

  const shots = project.shots.filter(shot => !shot.archivedAt && shot.scriptVersionId === script?.id)
  const shotIds = new Set(shots.map(shot => shot.id))
  const officialResults = evidence.production?.filter(item => item.official && item.mediaId && shotIds.has(item.shotId)) ?? []
  const imageCount = new Set(officialResults.filter(item => item.kind === 'image').map(item => item.shotId)).size
  const plan = evidence.finalVideoPlan
  const currentPlan = plan?.shots.length === shots.length && plan.aspect === (shots[0]?.aspect ?? null)
    && plan.shots.every((shot, index) => shot.shotId === shots[index]?.id && shot.seconds === shots[index]?.seconds)
    ? plan
    : undefined
  const videoCount = currentPlan
    ? currentPlan.shots.filter(shot => shot.approved).length
    : new Set(officialResults.filter(item => item.kind === 'video').map(item => item.shotId)).size

  const definitions: StageDefinition[] = [
    {
      key: 'brief', label: '需求确认', destination: 'overview', actionLabel: '编辑创作需求',
      description: '确认故事、时长、画幅、视觉风格和拆分镜方式。', complete: evidence.briefConfirmed,
    },
    {
      key: 'script', label: '大纲与剧本', destination: 'script',
      actionLabel: project.versions.length ? '打开编剧台' : project.shortFilm?.sourceMode === 'import' ? '继续导入剧本' : '继续生成草稿',
      description: script ? `正式剧本包含 ${script.scenes.length} 场。` : '编辑并批准这集的剧本。', complete: Boolean(script),
    },
    {
      key: 'asset-design', label: '资产设计', destination: 'assets', actionLabel: '准备资产草案',
      description: requiredAssets ? `已建档 ${designedAssets} / ${requiredAssets.length} 项剧本资产。` : '从正式剧本提取角色和场景需求。',
      complete: designComplete,
    },
    {
      key: 'asset-images', label: '资产图', destination: 'assets', actionLabel: '准备资产参考图',
      description: requiredAssets ? `${approvedAssetImages} / ${requiredAssets.length} 项资产的正式版本已含参考图。` : '为角色、场景和道具准备一致的视觉参考。',
      complete: assetImagesComplete,
    },
    {
      key: 'storyboard', label: '分镜', destination: 'director', actionLabel: '生成初始分镜',
      description: shots.length ? `当前剧本有 ${shots.length} 个制作镜头。` : '创建分镜并调整镜头内容与顺序。', complete: shots.length > 0,
    },
    {
      key: 'keyframes', label: '关键帧', destination: 'director', actionLabel: '制作关键帧',
      description: shots.length ? `已批准 ${imageCount} / ${shots.length} 张关键帧。批准后可用作对应视频的首帧。` : '先用关键帧确定镜头画面。',
      complete: shots.length > 0 && imageCount === shots.length,
      optional: shots.length > 0 && videoCount === shots.length,
    },
    {
      key: 'videos', label: '分镜视频', destination: 'director', actionLabel: '制作分镜视频',
      description: shots.length ? `已批准 ${videoCount} / ${shots.length} 段分镜视频。` : '为每个镜头制作并批准视频。',
      complete: shots.length > 0 && videoCount === shots.length,
    },
    {
      key: 'export', label: '成片导出', destination: 'overview', actionLabel: '查看成片导出',
      description: currentPlan?.blockingMessage ?? '按镜头顺序合成并下载 MP4。',
      complete: Boolean(currentPlan?.exportedAt || (currentPlan && currentPlan.hash === evidence.exportedPlanHash)),
    },
  ]
  const next = definitions.findIndex(stage => !stage.complete && !stage.optional)
  const stages = definitions.map(({ complete, optional, ...stage }, index): ShortFilmStage => ({
    ...stage,
    status: complete ? 'complete' : index === next ? 'current' : optional && shots.length ? 'optional' : 'pending',
  }))
  return { stages, current: next < 0 ? undefined : stages[next] }
}
