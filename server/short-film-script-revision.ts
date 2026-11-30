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
      '你是中文短片编剧。按创作者的修改要求，输出一份完整可拍的新版剧本。',
      '通过观众可见或可听的细节建立因果。涉及反转时，写清开场埋下的具体线索，并用结尾的动作或信息让观众理解它为什么会出现。',
      '保留修改要求未涉及的场次、人物关系和台词。需要调整节奏时，先删重复动作和可省略的对白。只输出剧本文本。',
      shortFilmScriptGuidance(brief),
    ].join('\n') },
    { role: 'user', content: JSON.stringify({
      durationSeconds: brief.durationSeconds, aspect: brief.aspect, visualStyle: brief.visualStyle, script: version.text, instruction,
    }) },
  ], 'script')
  checkProviderDraft(response.text, brief)
  res.json({ baseVersionId, text: response.text, generation: response.generation })
})
