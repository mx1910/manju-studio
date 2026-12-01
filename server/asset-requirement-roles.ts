import { z } from 'zod'
import { HttpError } from './http.ts'
import { characterFromCue } from './script.ts'

export interface AssetScriptSource {
  versionId: string
  scenes: Array<{ id: string; title: string; location: string; characters: string[] }>
}

const uuid = z.uuid()
const itemSchema = z.strictObject({
  type: z.enum(['character', 'location']),
  name: z.string().refine((name) => Boolean(name.trim()) && !/[\0\uD800-\uDFFF]/u.test(name)),
  sceneIds: z.array(uuid).min(1),
})

export const assetRequirementProposalSchema = z.strictObject({
  scriptVersionId: uuid,
  items: z.array(itemSchema),
})
export type AssetRequirementProposal = z.infer<typeof assetRequirementProposalSchema>
type Requirement = z.infer<typeof itemSchema>

const unresolved = /^(?:待定|待确定|待确认|待补充|待填写|待命名|尚未确定|未定|未指定|未填写|未设定|未命名|未提供|未注明|未说明|未知|不详|无|暂无|不适用|tbd|tba|unknown|unspecified|unnamed|none|null|n\/a)$/u
const ordinalScene = /^(?:第[０-９0-9零〇一二三四五六七八九十百]+(?:场次|场|幕)|(?:场次|场景|scene)[０-９0-9零〇一二三四五六七八九十百]+)$/u

export function assetRequirementNameKey(name: string) {
  return name.normalize('NFKC').trim().toLowerCase()
}

// Reconcile legacy inferred labels without changing the approved source or deleting its assets.
export function reconcileCharacterRequirements(items: Requirement[], declaredByScene: Map<string, Set<string>>): Requirement[] {
  if (!items.some(item => item.type === 'character' && characterFromCue(item.name) !== item.name)) return items
  const corrected = new Map<string, Requirement>()
  for (const item of items) {
    for (const sceneId of item.sceneIds) {
      const name = item.type === 'character' && !declaredByScene.get(sceneId)?.has(item.name)
        ? characterFromCue(item.name) : item.name
      if (!name) continue
      const key = item.type + '/' + assetRequirementNameKey(name)
      const prior = corrected.get(key)
      if (!prior) corrected.set(key, { type: item.type, name, sceneIds: [sceneId] })
      else if (!prior.sceneIds.includes(sceneId)) prior.sceneIds.push(sceneId)
    }
  }
  return [...corrected.values()]
}

function unresolvedName(type: Requirement['type'], key: string) {
  const compact = key.replace(/[\s:_()[\]【】—–-]+/gu, '')
  if (!compact || /^[.?。…·]+$/u.test(compact) || unresolved.test(compact)) return true
  const labels = type === 'location'
    ? /^(?:拍摄地点|场景地点|场景|地点|location|place|scene)|(?:拍摄地点|场景地点|场景|地点|location|place|scene)$/gu
    : /^(?:出场人物|出场角色|人物|角色|姓名|character|cast|name)|(?:出场人物|出场角色|人物|角色|姓名|character|cast|name)$/gu
  const detail = compact.replace(labels, '')
  return !detail || unresolved.test(detail) || (type === 'location' && ordinalScene.test(compact))
}

export function extractAssetRequirements(source: AssetScriptSource): AssetRequirementProposal {
  if (!uuid.safeParse(source.versionId).success) throw new HttpError(422, '资产需求缺少有效的剧本版本。')
  const items = new Map<string, Requirement>()
  const sceneIds = new Set<string>()

  function add(type: Requirement['type'], rawName: string, sceneId: string) {
    const name = rawName.trim()
    const key = assetRequirementNameKey(name)
    if (unresolvedName(type, key)) return
    const identity = `${type}:${key}`
    const prior = items.get(identity)
    if (prior) {
      if (prior.sceneIds.at(-1) !== sceneId) prior.sceneIds.push(sceneId)
    } else {
      items.set(identity, { type, name, sceneIds: [sceneId] })
    }
  }

  for (const scene of source.scenes) {
    const identity = scene.id.toLowerCase()
    if (!uuid.safeParse(scene.id).success || sceneIds.has(identity)) {
      throw new HttpError(422, '资产需求的场次引用无效或重复。')
    }
    sceneIds.add(identity)
    for (const character of scene.characters) add('character', character, scene.id)
    add('location', scene.location, scene.id)
  }

  return assetRequirementProposalSchema.parse({
    scriptVersionId: source.versionId,
    items: [...items.values()],
  })
}

export function reviewAssetRequirements(source: AssetScriptSource, proposal: unknown): AssetRequirementProposal {
  const expected = extractAssetRequirements(source)
  const checked = assetRequirementProposalSchema.safeParse(proposal)
  if (!checked.success) throw new HttpError(422, '资产需求格式无效。')
  if (checked.data.scriptVersionId !== expected.scriptVersionId) {
    throw new HttpError(422, '资产需求与当前剧本版本不一致。')
  }

  const { items } = checked.data
  if (items.length !== expected.items.length || items.some((item, index) => {
    const reference = expected.items[index]
    return item.type !== reference.type || item.name !== reference.name || item.sceneIds.length !== reference.sceneIds.length
      || item.sceneIds.some((sceneId, sceneIndex) => sceneId !== reference.sceneIds[sceneIndex])
  })) {
    throw new HttpError(422, '资产需求包含遗漏、未经核对的名称、顺序或场次。')
  }
  return checked.data
}
