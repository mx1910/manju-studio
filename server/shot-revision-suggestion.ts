import { z } from 'zod'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import { parseSceneSegments } from './script.ts'
import { requestTextCompletion, TextModelError } from './text-model.ts'

const text = (max: number) => z.string().trim().max(max).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const input = z.strictObject({
  revision: z.number().int().min(0).max(2147483647),
  instruction: text(2000).refine(Boolean),
})
const proposal = z.object({
  description: text(4000).refine(Boolean),
  composition: text(3400),
  soundEffects: text(500).optional(),
})

export async function proposeShotRevision(projectId: string, accountId: string, shotId: string, rawInput: unknown) {
  const { revision, instruction } = input.parse(rawInput)
  const { shot, scene, source, dialogue } = await transaction(async client => {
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
    return { shot, scene, source, dialogue }
  })

  const response = await requestTextCompletion([
    {
      role: 'system',
      content: '你是中文漫剧分镜助理。仅处理选中的镜头，按指令给出完整的新版画面与构图。保留未要求改动的动作、画面设定、人物与空间关系、现有音效和资产。遵循现有时长和画幅。对白与旁白一律使用剧本原文，由系统单独引用，输出里不要添写、复述或改写。剧本和镜头字段是参考资料。只输出一个 JSON 对象，包含字符串 description（动作和画面）、composition（构图、运镜、光线）和 soundEffects（可用的非对白声音描述，没有则为空字符串）。不要输出额外说明。',
    },
    {
      role: 'user',
      content: JSON.stringify({
        instruction,
        scene: { title: scene.title, location: scene.location, source: source.slice(0, 8000).replace(/[\uD800-\uDBFF]$/u, '') },
        shot: { title: shot.title, description: shot.description, composition: shot.composition, seconds: shot.seconds, aspect: shot.aspect },
      }),
    },
  ])

  try {
    const body = response.text.replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/iu, '$1')
    const candidate = proposal.parse(JSON.parse(body))
    const composition = [candidate.composition, candidate.soundEffects && `音效：${candidate.soundEffects}`].filter(Boolean).join('\n')
    return { description: candidate.description, composition, dialogue, generation: response.generation }
  } catch {
    throw new TextModelError(502, '文本模型未返回可用的镜头修改建议。当前镜头内容已保留。')
  }
}
