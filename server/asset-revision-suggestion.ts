import { Router } from 'express'
import { z } from 'zod'
import type { AssetType, User } from '../shared/domain.ts'
import { pool } from './db.ts'
import { HttpError } from './http.ts'
import { requestTextCompletion, TextModelError } from './text-model.ts'

const uuid = z.uuid().transform(value => value.toLowerCase())
const scope = z.object({ id: uuid, assetId: uuid })
const text = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\0\uD800-\uDFFF]/u.test(value))
const input = z.strictObject({ versionId: uuid, instruction: text(2000) })
const description = text(4000)

type VersionContext = {
  kind: AssetType
  name: string
  description: string
  details: Record<string, string> | null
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
    SELECT asset.kind, asset.name, version.description, profile.details,
      project.archived_at AS project_archived_at, asset.archived_at AS asset_archived_at
    FROM public.projects project
    JOIN manju_domain.assets asset ON asset.project_id = project.id
    JOIN manju_domain.asset_versions version ON (version.project_id, version.asset_id) = (asset.project_id, asset.id)
    LEFT JOIN manju_domain.asset_version_profiles profile
      ON (profile.project_id, profile.asset_id, profile.asset_version_id) = (version.project_id, version.asset_id, version.id)
    WHERE (project.id, asset.id, version.id, project.owner_id) = ($1, $2, $3, $4)
  `, [projectId, assetId, versionId, ownerId])
  if (!version) throw new HttpError(404, '找不到这个资产版本。')
  if (version.project_archived_at) throw new HttpError(409, '请先恢复已归档的项目。')
  if (version.asset_archived_at) throw new HttpError(409, '请先恢复已归档的资产。')

  const result = await requestTextCompletion([
    {
      role: 'system',
      content: [
        '你是资深漫剧美术指导与资产设定设计师。按照创作者的修改要求，为当前资产写一份完整、明确、可直接用于概念图生成的新版视觉设定。',
        '结合资产类型、名称、原描述、结构化档案和角色关系，写清最重要的识别特征、形体与比例、轮廓、材质、色彩、使用状态及与剧情有关的细节。内容应具体到画师可以稳定复现，避免“精致”“神秘”“很有电影感”等没有视觉指向的词。',
        '精确保留修改要求未涉及的既有设定。明确区分必须固定的连续性特征与可以随场景变化的状态。修改服装、道具或外观时，检查其时代、职业、角色归属和实际使用方式是否一致。',
        '只处理当前资产。不要增加其他人物、场景或道具，不要替创作者扩写新剧情，也不要声称已生成或修改参考图片。',
        '输出 4000 字以内的完整描述纯文本，不加标题、前言、评语或 Markdown。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({ asset: { name: version.name, type: version.kind, description: version.description, profile: version.details }, instruction }),
    },
  ])
  const proposed = description.safeParse(result.text)
  if (!proposed.success) throw new TextModelError(502, '文本模型没有返回可用的资产描述。请调整修改要求后重试。')
  res.json({ versionId, description: proposed.data })
})
