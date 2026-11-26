import type { AssetProfile } from '../shared/domain'

type ProfileType = AssetProfile['type']
type TextFields<T extends ProfileType> = Exclude<
  keyof Extract<AssetProfile, { type: T }>, 'type' | 'referenceViews' | 'holderCharacterId'
>

const textFieldLabels = {
  character: { appearance: '外貌', physique: '体态', identifyingFeatures: '识别特征' },
  location: { layout: '空间布局', fixedObjects: '固定物件', lighting: '光线' },
  look: { clothing: '服装', makeup: '妆容', hair: '发型', accessories: '饰品', equipment: '装备' },
  prop: { shape: '形态', scale: '尺寸', state: '状态' },
  style: { palette: '配色', linework: '线条', lighting: '光影', realism: '写实程度', conventions: '风格规范' },
} satisfies { [T in ProfileType]: Record<TextFields<T>, string> }

export function emptyAssetProfile(type: ProfileType): AssetProfile {
  switch (type) {
    case 'character':
      return { type, appearance: '', physique: '', identifyingFeatures: '', referenceViews: [] }
    case 'location':
      return { type, layout: '', fixedObjects: '', lighting: '', referenceViews: [] }
    case 'look':
      return { type, clothing: '', makeup: '', hair: '', accessories: '', equipment: '', referenceViews: [] }
    case 'prop':
      return { type, shape: '', scale: '', state: '', referenceViews: [] }
    case 'style':
      return { type, palette: '', linework: '', lighting: '', realism: '', conventions: '', referenceViews: [] }
  }
}

export function assetProfileFields(profile: AssetProfile) {
  const values = new Map<string, unknown>(Object.entries(profile))
  return Object.entries(textFieldLabels[profile.type]).map(([key, label]) => {
    const value = values.get(key)
    return { key, label, value: typeof value === 'string' ? value : '' }
  })
}
