import { Router } from 'express'
import { z } from 'zod'
import type { User } from '../shared/domain.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import { checkProviderDraft } from './provider-script-review.ts'
import { requestTextCompletion, shortFilmScriptGuidance } from './text-model.ts'

const params = z.object({ id: z.uuid() })
const input = z.strictObject({
  baseVersionId: z.uuid(),
  revision: z.number().int().nonnegative(),
  instruction: z.string().trim().min(1).max(2000).refine(value => !/[\0\uD800-\uDFFF]/u.test(value)),
})

export const shortFilmScriptRevisionRouter = Router({ mergeParams: true })

shortFilmScriptRevisionRouter.post('/', async (req, res) => {
  const scope = params.safeParse(req.params)
  if (!scope.success) throw new HttpError(404, '找不到这个剧情短片。')
  const { id: projectId } = scope.data
  const { id: ownerId } = res.locals.user as User
  const { baseVersionId, revision, instruction } = input.parse(req.body)
  const { brief, version } = await transaction(async client => {
    const { rows: [entry] } = await client.query<{ revision: number; archived_at: Date | null }>(
      'SELECT revision, archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE',
      [projectId, ownerId],
    )
    if (!entry) throw new HttpError(404, '找不到这个剧情短片。')
    if (entry.archived_at || entry.revision !== revision) throw new HttpError(409, '作品状态已变更，请刷新后重试。')
    const project = await readProjectState(client, projectId)
    const brief = project.shortFilm
    const version = project.versions.at(-1)
    if (!brief?.confirmedAt || version?.id !== baseVersionId) throw new HttpError(409, '请先确认需求，并打开最新剧本版本。')
    if (version.text.length > 18_000) throw new HttpError(422, '当前剧本过长，请直接编辑要调整的部分。')
    return { brief, version }
  })

  const response = await requestTextCompletion([
    { role: 'system', content: [
      '你是资深中文短片编剧和剧本医生。按创作者的修改要求，交付一份完整、成熟、可拍摄的新版剧本。',
      '逐场检查目标、阻碍、行动、转折和后果。让场景之间存在因果，人物选择能改变局面，开头建立具体的问题或线索，结尾通过可见动作或确切信息完成回收。',
      '优化人物动机、关系变化和区分度。对白应贴合说话者与当下关系，使用潜台词和可辨认的语言节奏推进冲突，不用解释性长台词复述画面。',
      '让动作可表演、空间关系清楚、镜头能拍到情绪变化。使用准确的场景细节、停顿和有叙事作用的声音。删掉空泛形容、机械转折、重复确认和填充对白，不把剧本压缩成梗概。',
      '严格保留修改要求未涉及的场次、人物关系、事件顺序、关键线索、对白和结局。大纲及原剧本中的事实是基线，不新增会改变故事含义的人物或背景。',
      '内容充分表达戏剧动作和情绪因果，不为节省输出长度而省略必要的动作、反应、潜台词和线索铺垫。只输出新版完整剧本，不加分析或修改说明。',
      shortFilmScriptGuidance(brief),
    ].join('\n') },
    { role: 'user', content: JSON.stringify({
      durationSeconds: brief.durationSeconds, aspect: brief.aspect, visualStyle: brief.visualStyle, script: version.text, instruction,
    }) },
  ], 'script')
  checkProviderDraft(response.text, brief)
  res.json({ baseVersionId, text: response.text, generation: response.generation })
})
