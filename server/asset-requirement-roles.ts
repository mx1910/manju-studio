import { z } from 'zod'
import { HttpError } from './http.ts'
import { classifyScriptLine, explicitScriptProps, mayBeLegacyCharacterCue, scriptActionCue } from './script.ts'

export interface AssetScriptSource {
  versionId: string
  scenes: Array<{ id: string; title: string; location: string; characters: string[]; props?: string[] }>
}

const uuid = z.uuid()
const itemSchema = z.strictObject({
  type: z.enum(['character', 'location', 'prop']),
  name: z.string().refine((name) => Boolean(name.trim()) && !/[\0\uD800-\uDFFF]/u.test(name)),
  sceneIds: z.array(uuid).min(1),
})

export const assetRequirementProposalSchema = z.strictObject({
  scriptVersionId: uuid,
  items: z.array(itemSchema),
})
export type AssetRequirementProposal = z.infer<typeof assetRequirementProposalSchema>
type Requirement = z.infer<typeof itemSchema>

const unresolved = /^(?:待定|待确定|待确认|待补充|待填写|待命名|尚未确定|未定|未指定|未填写|未设定|未命名|未提供|未注明|未说明|未知|不详|无|暂无|不适用|todo|tbd|tba|unknown|unspecified|unnamed|none|null|n\/a)$/u
const ordinalScene = /^(?:第[０-９0-9零〇一二三四五六七八九十百]+(?:场次|场|幕)|(?:场次|场景|scene)[０-９0-9零〇一二三四五六七八九十百]+)$/u

export function assetRequirementNameKey(name: string) {
  return name.normalize('NFKC').trim().toLowerCase()
}

// Naming a room's interior in a later scene does not introduce another set.
// Keep exterior shots and named subspaces (e.g. 控制室门外 or 控制室储藏间) distinct.
export function assetRequirementKey(type: string, name: string) {
  const key = assetRequirementNameKey(name)
  return type === 'location' ? key.replace(/(室|厅|间|舱|厢)(?:内部|内景|内)$/u, '$1') : key
}

// Only names identified by the creator or the intent pass can become inferred props.
// Restrict that match to visible action. Dialogue, captions and sound cues may merely mention an object.
function visibleAction(text: string) {
  return text.split(/\r\n?|\n/u).filter(line => {
    const content = line.trim()
    return classifyScriptLine(content)?.kind === 'action' && !scriptActionCue(content)?.productionText
      && !/^(?:环境声|环境音|音效|sfx)[ \t]*[:：]/iu.test(content)
  }).map(assetRequirementNameKey)
}

// Reconcile legacy inferred labels without changing the approved source or deleting its assets.
export function reconcileCharacterRequirements(items: Requirement[], source: AssetScriptSource): Requirement[] {
  return items.some(item => item.type === 'character' && mayBeLegacyCharacterCue(item.name))
    ? extractAssetRequirements(source).items : items
}

export function reconcileScriptRequirements(
  items: Requirement[], source: AssetScriptSource, sceneTexts: Map<string, string>,
  knownProps: readonly string[], fixtures: readonly string[], knownCharacters: readonly string[] = [],
): Requirement[] {
  // Older published plans have no prop entries. Only add concrete props grounded in this version.
  const named = new Set([...knownProps, ...[...sceneTexts.values()].flatMap(explicitScriptProps)])
  const fixed = new Set(fixtures.map(assetRequirementNameKey).filter(Boolean))
  const fixedNames = [...fixed].sort((left, right) => right.length - left.length)
  const scenes = source.scenes.map(scene => {
    const text = sceneTexts.get(scene.id) ?? ''
    const action = visibleAction(text)
    // A short prop name can also occur inside the name of a fixed installation.
    const propAction = action.map(line => fixedNames.reduce((rest, name) => rest.replaceAll(name, ' '), line))
    const inAction = (name: string, lines: string[]) => lines.some(line => line.includes(assetRequirementNameKey(name)))
    const props = [...new Set([...explicitScriptProps(text), ...[...named].filter(name => inAction(name, propAction))])]
      .filter(name => !fixed.has(assetRequirementNameKey(name)))
    return { ...scene, props, characters: [...new Set([...scene.characters, ...knownCharacters.filter(name => inAction(name, action))])] }
  })
  if (!knownCharacters.length && !named.size && !items.some(item => item.type === 'prop')) {
    return reconcileCharacterRequirements(items, source)
  }
  return extractAssetRequirements({ ...source, scenes }).items
}

function unresolvedName(type: Requirement['type'], key: string) {
  const compact = key.replace(/[\s:_()[\]【】—–-]+/gu, '').replace(/[.!?。…]+$/u, '')
  if (!compact || /^[.?。…·]+$/u.test(compact) || unresolved.test(compact)) return true
  if (type === 'prop' && /^(?:无|没有|暂无|无需|不需|不涉及|不单列)(?:任何)?(?:独立|关键|特殊)?(?:道具|物件)?$/u.test(compact)) return true
  const labels = type === 'location'
    ? /^(?:拍摄地点|场景地点|场景|地点|location|place|scene)|(?:拍摄地点|场景地点|场景|地点|location|place|scene)$/gu
    : type === 'prop' ? /^(?:关键道具|道具|props?)|(?:关键道具|道具|props?)$/gu
    : /^(?:出场人物|出场角色|人物|角色|姓名|character|cast|name)|(?:出场人物|出场角色|人物|角色|姓名|character|cast|name)$/gu
  const detail = compact.replace(labels, '')
  return !detail || unresolved.test(detail) || (type === 'location' && ordinalScene.test(compact))
}

export function isPlaceholderLocation(location: string) {
  return unresolvedName('location', assetRequirementNameKey(location))
}

export function extractAssetRequirements(source: AssetScriptSource): AssetRequirementProposal {
  if (!uuid.safeParse(source.versionId).success) throw new HttpError(422, '资产需求缺少有效的剧本版本。')
  const items = new Map<string, Requirement>()
  const sceneIds = new Set<string>()

  function add(type: Requirement['type'], rawName: string, sceneId: string) {
    const name = rawName.trim()
    const key = assetRequirementKey(type, name)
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
    for (const prop of scene.props ?? []) add('prop', prop, scene.id)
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
