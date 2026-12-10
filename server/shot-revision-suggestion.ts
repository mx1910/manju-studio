import { z } from 'zod'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import { parseSceneSegments } from './script.ts'
import { shotDirectionInput } from './shot-direction.ts'
import { proposeVisualRevision } from './visual-revision.ts'

const text = (max: number) => z.string().trim().max(max).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const input = z.strictObject({
  revision: z.number().int().min(0).max(2147483647),
  instruction: text(2000).refine(Boolean),
})

export async function proposeShotRevision(projectId: string, accountId: string, shotId: string, rawInput: unknown) {
  const { revision, instruction } = input.parse(rawInput)
  const { shot, scene, source, dialogue, direction } = await transaction(async client => {
    const { rows: [project] } = await client.query<{ revision: number; archived_at: Date | null }>(`
      SELECT revision, archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE
    `, [projectId, accountId])
    if (!project) throw new HttpError(404, '找不到这个镜头。')
    if (project.archived_at || project.revision !== revision) {
      throw new HttpError(409, '项目状态已变化，请刷新后重新生成修改建议。')
    }

    const state = await readProjectState(client, projectId)
    const shot = state.shots.find(entry => entry.id === shotId)
    if (!shot) throw new HttpError(404, '找不到这个镜头。')
    if (shot.archivedAt) throw new HttpError(409, '请先恢复已归档的镜头。')

    const version = state.versions.find(entry => entry.id === shot.scriptVersionId)
    const scene = version?.scenes.find(entry => entry.id === shot.sceneId)
    if (!version || !scene) throw new HttpError(409, '当前镜头缺少剧本来源。')
    const range = shot.sourceRange ?? scene
    const source = version.text.slice(range.start, range.end)
    const dialogue = parseSceneSegments(scene.text, scene.start)
      .filter(segment => (segment.kind === 'dialogue' || segment.kind === 'narration')
        && segment.start < range.end && segment.end > range.start)
      .map(segment => segment.text)
    return { shot, scene, source, dialogue, direction: shotDirectionInput(state, shotId)?.context }
  })

  const { fields, generation } = await proposeVisualRevision({
    operation: '理解并调整当前分镜的画面、构图或声音', instruction,
    fields: { description: shot.description, composition: shot.composition }, source, lockedDialogue: dialogue,
    context: {
      authorIntent: direction?.authorIntent, visualStyle: direction?.visualStyle, continuity: direction?.continuity,
      title: shot.title, seconds: shot.seconds, aspect: shot.aspect, dialogue, scene: { title: scene.title, location: scene.location },
    },
    guidance: 'description 记录本镜剧情可见的动作和画面，composition 记录构图、运镜、光线和音效。现有分工优先，在原字段原位修改。只改机位时维持人物身份、衣着、空间、道具持有及动作起止；只改非对白声音时只替换原声音文字，或按要求在 composition 追加一条音效。已有音效不可重复。保留空镜、静默、未做的动作或作品的特殊规则。剧本对白、旁白、镜头时长、画幅和资产绑定为只读，不能借其他字段间接修改。',
  })
  return { description: fields.description, composition: fields.composition ?? shot.composition, dialogue, generation }
}
