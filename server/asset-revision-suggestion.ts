import { Router } from 'express'
import { z } from 'zod'
import type { AssetType, ShortFilmBrief, User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { proposeVisualRevision } from './visual-revision.ts'

const uuid = z.uuid().transform(value => value.toLowerCase())
const scope = z.object({ id: uuid, assetId: uuid })
const text = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const input = z.strictObject({ versionId: uuid, instruction: text(2000) })

type VersionContext = {
  kind: AssetType
  name: string
  description: string
  details: Record<string, string> | null
  creative_intent: ShortFilmBrief['creativeIntent'] | null
  visual_style: string | null
  project_archived_at: Date | null
  asset_archived_at: Date | null
}

export const assetRevisionSuggestionRouter = Router({ mergeParams: true })

assetRevisionSuggestionRouter.post('/', async (req, res) => {
  const params = scope.safeParse(req.params)
  if (!params.success) throw new HttpError(404, '找不到这个项目资产。')
  const { id: projectId, assetId } = params.data
  const { id: ownerId } = res.locals.user as User
  const { versionId, instruction } = input.parse(req.body)
  const { rows: [version] } = await pool.query<VersionContext>(`
    SELECT asset.kind, asset.name, version.description, profile.details, brief.creative_intent, brief.visual_style,
      project.archived_at AS project_archived_at, asset.archived_at AS asset_archived_at
    FROM public.projects project
    JOIN manju_domain.assets asset ON asset.project_id = project.id
    JOIN manju_domain.asset_versions version ON (version.project_id, version.asset_id) = (asset.project_id, asset.id)
    LEFT JOIN manju_domain.asset_version_profiles profile
      ON (profile.project_id, profile.asset_id, profile.asset_version_id) = (version.project_id, version.asset_id, version.id)
    LEFT JOIN manju_domain.short_film_briefs brief ON brief.project_id = project.id AND brief.confirmed_at IS NOT NULL
    WHERE (project.id, asset.id, version.id, project.owner_id) = ($1, $2, $3, $4)
  `, [projectId, assetId, versionId, ownerId])
  if (!version) throw new HttpError(404, '找不到这个资产版本。')
  if (version.project_archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
  if (version.asset_archived_at) throw new HttpError(409, '请先恢复已归档的资产。')

  const { fields } = await proposeVisualRevision({
    operation: '理解并修改选中资产版本的视觉描述', instruction,
    source: version.description, fields: { description: version.description },
    context: { name: version.name, type: version.kind, profile: version.details, authorIntent: version.creative_intent, visualStyle: version.visual_style },
    guidance: '只编辑这项资产的 description。听清用户指的是人物身份、衣着的某一层、场所内固定设施及其状态、独立道具的某个特征，还是作品的风格。区分改变物体本身与改变它当时的状态。名称、资产类别和档案是定位线索，保留未点名的结构、衣着、材质、空间方位和归属。明确纠正某个旧特征时只改相关文字。不得借改描述新建资产、写入其他版本或声称生成了图片。',
  })
  res.json({ versionId, description: fields.description })
})
