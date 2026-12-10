import { createHash } from 'node:crypto'
import type { Project, ShotAssetBinding, ShotManifest } from '../shared/domain.ts'
import { deriveSceneWorldState } from '../shared/world-state.ts'
import { canonicalJson } from './canonical-json.ts'
import { understandCreativeIntent } from './creative-intent.ts'
import { HttpError } from './http.ts'
import { shotAssetContinuity } from './shot-visual-continuity.ts'

type Direction = NonNullable<ShotManifest['shotDirection']>
type DirectionProject = Pick<Project, 'shortFilm' | 'shots' | 'versions' | 'storyEvents' | 'assets' | 'manifests' | 'defaultStyle'>

/** Hash only inputs that affect this shot. Generating another shot must not invalidate it. */
export function shotDirectionInput(project: DirectionProject, shotId: string) {
  const brief = project.shortFilm
  if (!brief?.confirmedAt) return
  const shot = project.shots.find(item => item.id === shotId && !item.archivedAt)
  const version = shot && project.versions.find(v => v.id === shot.scriptVersionId)
  const scene = version?.scenes.find(s => s.id === shot?.sceneId)
  if (!shot || !version || !scene) throw new HttpError(409, '镜头或剧本版本已变化，请重新打开分镜。')
  const range = shot.sourceRange ?? scene
  const source = version.text.slice(range.start, range.end)
  const hasShotStyle = shot.bindings.some(b => project.assets.some(a => a.id === b.assetId && a.type === 'style'))
  const bindings: ShotAssetBinding[] = project.defaultStyle && !hasShotStyle
    ? [...shot.bindings, { ...project.defaultStyle, direction: '', localChange: 'locked' }] : shot.bindings
  const assets = bindings.flatMap(binding => {
    const asset = project.assets.find(a => a.id === binding.assetId)
    const pinned = asset?.versions.find(v => v.id === binding.versionId)
    return asset && pinned ? [{ ...binding, id: asset.id, type: asset.type, name: asset.name, characterId: asset.characterId, version: pinned }] : []
  })
  const stateSnapshot = deriveSceneWorldState(version, scene.id, project.storyEvents ?? [])
  const context = {
    authorIntent: brief.creativeIntent, synopsis: brief.synopsis, visualStyle: brief.visualStyle,
    approvedScriptIntent: brief.assetIntent?.scriptVersionId === version.id ? brief.assetIntent.intent : undefined,
    shot: { title: shot.title, description: shot.description, composition: shot.composition, seconds: shot.seconds, aspect: shot.aspect },
    continuity: shotAssetContinuity({ assets, stateSnapshot }).map(asset => asset.text),
  }
  const sourceHash = createHash('sha256').update(canonicalJson({ version: 1, shotId, source, context })).digest('hex')
  return { sourceHash, source, context }
}

const pending = new Map<string, Promise<Direction>>()

export async function prepareShotDirection(project: DirectionProject, shotId: string) {
  const input = shotDirectionInput(project, shotId)
  if (!input) return
  const cached = project.manifests.findLast(m => m.shot.id === shotId && m.shotDirection?.sourceHash === input.sourceHash)
  if (cached?.shotDirection) return cached.shotDirection
  const existing = pending.get(input.sourceHash)
  if (existing) return existing
  const result = understandCreativeIntent({
    operation: '拍摄当前分镜。以本镜最新分镜为准，剧本和全片意图用于解释指代。openingState 定格开拍瞬间，只写此时可见的状态、空间、人物和手与物的接触关系。intendedAction 写本镜内实际发生的动作顺序。closingState 写最后一帧；未做的动作不要提前画成结果，维持的状态从头至尾保留。空镜允许没有人物或独立道具。',
    source: input.source,
    context: input.context,
    instruction: [input.context.shot.description, input.context.shot.composition].filter(Boolean).join('\n'),
  }).then(({ intent }): Direction => {
    if (!intent.openingState || !intent.closingState) {
      throw new HttpError(422, '本镜的起始画面或结束状态还不清楚，请在分镜里补充后再准备生成。')
    }
    return { sourceHash: input.sourceHash, openingFrame: intent.openingState, action: intent.intendedAction, closingFrame: intent.closingState }
  }).finally(() => pending.delete(input.sourceHash))
  pending.set(input.sourceHash, result)
  return result
}
