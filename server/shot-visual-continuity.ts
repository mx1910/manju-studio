import type { ShotManifest } from '../shared/domain.ts'

export const assetTypeLabels = { character: '角色', look: '造型', location: '场景', prop: '道具', style: '画风' }
export const referenceViewLabels = { front: '正面', side: '侧面', 'three-quarter': '四分之三侧面', back: '背面', overview: '全景', detail: '细节', other: '其他视角' }
const profileLabels = {
  appearance: '外观', physique: '体型', identifyingFeatures: '识别特征',
  layout: '场景布局', fixedObjects: '固定物品', lighting: '光线',
  clothing: '服装', makeup: '妆容', hair: '发型', accessories: '配饰', equipment: '装备',
  shape: '外形', scale: '尺寸比例', state: '使用状态',
  palette: '色彩', linework: '线条', realism: '写实程度', conventions: '风格规范',
}
const positionLabels = { left: '左侧', center: '中央', right: '右侧' }
const depthLabels = { foreground: '前景', midground: '中景', background: '背景' }
const facingLabels = { camera: '面向镜头', left: '面向左侧', right: '面向右侧', away: '背向镜头' }
const sizeLabels = { small: '小', medium: '中', large: '大' }

export function assetProfileLines(profile?: Record<string, unknown> | null): string[] {
  return Object.entries(profileLabels).flatMap(([field, label]) => {
    const value = profile?.[field]
    return typeof value === 'string' && value.trim() ? [`${label}：${value.trim()}`] : []
  })
}

/** Describe only the visual assets pinned to this shot, with shot direction taking precedence over scene state. */
export function shotAssetContinuity(manifest: Pick<ShotManifest, 'assets'> & {
  stateSnapshot?: Pick<NonNullable<ShotManifest['stateSnapshot']>, 'state'>
}): Array<{ id: string; text: string }> {
  const { assets } = manifest
  const names = new Map(assets.map(({ id, name }) => [id, name]))
  const world = manifest.stateSnapshot?.state
  return assets.map(({ id, type, name, version, direction, localChange, characterId, constraints }) => {
    const profile = version.profile
    const currentPropState = constraints?.kind === 'prop' && constraints.state
    const details = [version.description, ...assetProfileLines(currentPropState && profile?.type === 'prop'
      ? { ...profile, state: currentPropState } : profile)]
    if (currentPropState && profile?.type !== 'prop') details.push(`使用状态：${currentPropState}`)
    if (characterId && names.has(characterId)) details.push(`穿戴者：${names.get(characterId)}`)
    const costume = world?.costumes[id]
    if (costume && names.has(costume.lookAssetId)) details.push(`当前造型：${names.get(costume.lookAssetId)}`)

    const holder = constraints?.kind === 'prop' && constraints.holderCharacterId !== undefined
      ? constraints.holderCharacterId
      : world && Object.hasOwn(world.propHolders, id) ? world.propHolders[id]
        : profile?.type === 'prop' ? profile.holderCharacterId : undefined
    if (holder === null) details.push('当前无人持有')
    if (holder && names.has(holder)) details.push(`当前持有人：${names.get(holder)}`)
    const savedPosition = world?.positions[id]
    const position = constraints?.position ?? savedPosition?.position
    if (position) details.push(`画面位置：${positionLabels[position]}`)
    if (savedPosition?.detail && savedPosition.position === position) details.push(savedPosition.detail)
    if (constraints?.kind === 'character') {
      if (constraints.depth) details.push(depthLabels[constraints.depth])
      if (constraints.facing) details.push(facingLabels[constraints.facing])
      if (constraints.size) details.push(`相对大小：${sizeLabels[constraints.size]}`)
      if (constraints.action) details.push(`本镜动作：${constraints.action}`)
    }
    if (world?.environments[id]) details.push(`场景当前状态：${world.environments[id]}`)
    for (const note of world?.notes ?? []) {
      if (note.assetId === id && note.text) details.push(`场记：${note.text}`)
    }
    if (direction) details.push(`本镜调度：${direction}`)
    const policy = localChange === 'allowed' ? '仅按本镜指示作局部变化' : '锁定设计'
    return { id, text: `${assetTypeLabels[type]}「${name}」（${policy}） ${details.filter(Boolean).join('；')}` }
  })
}
