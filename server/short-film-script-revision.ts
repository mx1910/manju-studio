import { Router } from 'express'
import { z } from 'zod'
import type { User } from '../shared/domain.ts'
import { transaction } from './db.ts'
import { HttpError } from './http.ts'
import { readProjectState } from './model/read-project.ts'
import { checkProviderDraft } from './provider-script-review.ts'
import { parseScenes } from './script.ts'
import { reviseShortFilmScript } from './script-revision-edits.ts'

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

  const response = await reviseShortFilmScript(version.text, brief, instruction)
  // Imported scripts keep the author's format, including scripts with no generated time markers.
  if (brief.sourceMode === 'import') parseScenes(response.text)
  else checkProviderDraft(response.text, brief)
  res.json({ baseVersionId, text: response.text, generation: response.generation })
})
