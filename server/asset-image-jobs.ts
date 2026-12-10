import { createHash, randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import type { AssetImageJob, AssetImageJobsView, AssetImageQuote, AssetType, User } from '../shared/domain.ts'
import { maxGenerationUnits } from '../shared/domain.ts'
import { agnesProviderId, imageModelConfig } from './agnes.ts'
import { recordProjectEvent } from './audit.ts'
import { canonicalJson } from './canonical-json.ts'
import { transaction } from './db.ts'
import { lockGenerationBudget, reserveGenerationUnits } from './generation-jobs.ts'
import { releaseGenerationReservation } from './generation-worker.ts'
import { HttpError } from './http.ts'
import { imageModelOptions } from './image-provider.ts'
import { MAX_ASSET_REFERENCES } from './media.ts'
import { assetProfileLines, assetTypeLabels } from './shot-visual-continuity.ts'

const uuid = z.uuid().transform((value) => value.toLowerCase())
const routeScope = z.object({ id: uuid, assetId: uuid })
const quoteQuery = z.strictObject({ versionId: uuid })
const submit = z.strictObject({
  versionId: uuid,
  planHash: z.string().regex(/^[a-f0-9]{64}$/u),
  expectedUnits: z.number().int().positive().max(maxGenerationUnits),
  requestId: uuid,
})
export const assetImageSnapshotSchema = z.strictObject({
  prompt: z.string().min(1).max(12_000).refine(value => Boolean(value.trim()) && !/[\0\uD800-\uDFFF]/u.test(value)),
  aspect: z.enum(['1:1', '16:9']),
  modelId: z.string().min(1).max(128),
})
type AssetImageSnapshot = z.infer<typeof assetImageSnapshotSchema>
type Scope = { projectId: string; assetId: string; accountId: string }
type QuoteContext = {
  kind: AssetType
  name: string
  description: string
  details: Record<string, string> | null
  archived_at: Date | null
  visual_style: string | null
  reference_count: number
}
type JobRow = {
  id: string
  project_id: string
  asset_id: string
  base_version_id: string
  requested_by: string
  snapshot_sha256: string
  state: AssetImageJob['state']
  reserved_units: number
  actual_units: number | null
  created_at: Date
  failure_code: AssetImageJob['failureCode'] | null
  result_version_id: string | null
}

const jobColumns = `id, project_id, asset_id, base_version_id, requested_by, snapshot_sha256, state, reserved_units,
  actual_units, created_at, failure_code, result_version_id`
// Keep the 0.5.0 wording byte-for-byte for outstanding single-job quotes adopted by a batch.
const priorAssetInstructions: Record<AssetType, string[]> = {
  character: [
    '将画面制作成角色定妆设定图。只出现这一个角色，从头到脚完整入画，面部、双手、鞋履和关键服装细节均清晰可辨。',
    '角色自然站立或采用描述中有明确依据的姿势，身体正面或轻微四分之三朝向镜头。头部比例、肩胯关系、四肢长度、手指和脚部结构正确，体态符合年龄与职业。',
    '清楚呈现五官轮廓、肤色、年龄感、发际线、发型、眉眼、标志性表情和可辨认的识别特征。脸部有真实层次，避免过度磨皮、夸张妆容或不符合设定的表情。',
    '完整表达服装的外轮廓、穿着层次、领口与袖口结构、闭合方式、鞋履、材质、主要颜色和使用痕迹。配饰的位置与佩戴方式合理，不遮住脸部和关键服装。',
    '保留角色描述与档案中的身形、发型、肤色、服装、饰品、伤痕和身份线索。没有资料支持的内容保持克制，不擅自增加制服、武器、文字、徽记或显著装饰。',
    '使用简洁、低干扰的背景和均匀柔和的设定图光线，让面部、角色轮廓、布料和材质清楚。光线有柔和的体积和自然阴影，背景不遮挡人物，不添加其他人物或叙事场景。',
    '把最重要的识别特征放在视觉焦点，保留头顶、手部、衣摆和鞋底的完整边界。保持角色能被后续分镜稳定复现。',
  ],
  location: [
    '将画面制作成可供多场戏复用的环境概念图，以完整广角空间为主体，明确呈现前景、中景、背景和可通行区域。',
    '按照场景描述安排建筑结构、出入口、窗户、通道、家具和固定物件的位置。空间关系必须清晰，主要地标易于辨认，透视和尺度可信。',
    '让空间具备可拍摄的行动路径和明确的视线方向。交代可供人物进入、停留、躲避或交换物件的区域，前后景层次支持镜头调度，避免无用途的杂物堵塞通道。',
    '按设定表现时间、天气、主光方向、光源、明暗层次和空气质感。让光线能够说明主要空间的深度与焦点，氛围服务故事地点，细节丰富但不拥挤。',
    '建筑材料、地面状态、墙面痕迹、固定陈设和环境使用痕迹应符合地点年代与功能。场景中必须保持可辨认的固定参照物，便于同一地点跨镜头维持空间连续性。',
    '除描述明确要求外不出现人物、文字、招牌、标识或水印。避免把多个地点拼成拼贴画，也不要裁掉用于辨认空间的关键结构。',
  ],
  look: [
    '将画面制作成可用于造型连续性的全身服装设定图。清楚展示从发型到鞋履的完整造型、服装层次、配饰和装备。',
    '主体完整入画，服装正面结构与轮廓一眼可读。布料、皮革、金属等材质按描述呈现，褶皱、扣件、缝线和使用痕迹真实且尺度合理。',
    '严格保留对应角色、时代、职业和场景要求。各件单品穿戴关系合理，不重复、不悬浮，不以姿势或道具遮住关键设计。',
    '清楚表现肩线、腰线、衣长、袖长、裤型或裙型、鞋履轮廓、缝线、扣件、口袋和面料厚度。让服装结构符合动作与重力，材质纹理和磨损程度服从描述。',
    '使用自然站姿呈现版型与比例，头、手、衣摆和脚部留在画面内。配饰数量与位置准确，互相不遮挡，必要时让小型配件靠近身体保持可读。',
    '采用简洁的中性设定图背景和柔和光线。除造型说明明确要求外，不加入其他人物、替换服装、文字、品牌标志或水印。',
  ],
  prop: [
    '将画面制作成单件道具设定图，只呈现一个主要物件，采用能同时看清轮廓与关键结构的三分之四视角。',
    '准确表现物件的形状、尺寸比例、构造、材质、颜色、磨损、污渍、开合状态和独特识别细节。物件边缘清晰，重要部分不被手、包装或其他物品遮挡。',
    '展示结构如何组合、使用部位在哪里、各部分如何连接。金属、木材、布料、玻璃、纸张等材质要有各自可信的反光、粗糙度、透明度、厚度和边缘处理。',
    '物件尺寸和镜头透视保持可信。若描述涉及破损、污迹、折痕、刻痕或旧化，清楚定位并控制程度，确保识别轮廓不被这些效果淹没。',
    '遵守描述中的时代、用途和角色关系。没有资料支持时不添加标记、铭文、品牌、配件或第二件相同物品。',
    '使用简洁、低干扰的背景和清晰的设定图光线，确保材质与表面状态可辨。不要制作商品海报、包装广告、拼贴或带文字的信息图。',
  ],
  style: [
    '将画面制作成一张统一的视觉风格样片，用一个完整连贯的画面表现本项目的材质、色彩、线条、光影和细节密度。',
    '所有视觉特征都服从指定画风。构图有明确主体和空间层次，配色有主色、辅助色与明暗关系，笔触和材质细节保持一致。',
    '让主体、背景、阴影和高光使用同一套艺术语言。说明重点由边缘硬度、色彩对比、局部细节和留白共同建立，不让背景喧宾夺主。',
    '材质呈现应服务题材和情绪。保留清楚的空间深度和可复用的构图特征，同时避免多个不同媒介或相互冲突的渲染方式。',
    '避免风格拼盘、多个画格、样式对比表、边框和排版文字。画面要能作为后续角色、场景和道具的统一风格基准。',
    '不生成标题、字幕、标签、签名、品牌标志或水印。',
  ],
}
type AssetImagePromptContext = Pick<QuoteContext, 'kind' | 'name' | 'description' | 'details' | 'visual_style'>

function priorAssetImagePrompt(version: AssetImagePromptContext): string {
  const style = version.visual_style?.trim()
  const styleGuidance = style
    ? `${style}。准确执行媒介质感、线条处理、色彩关系、光线和细节密度。资产内容优先服从资产设定，视觉风格用于统一呈现方式。`
    : '采用与题材相符、细节完整且易于后续制作保持一致的影视概念设计风格。'
  const formatGuidance = version.kind === 'location'
    ? '画幅 16:9 横向构图，保留足够环境空间。'
    : '画幅 1:1 方形构图，主体完整并留有安全边距。'
  return [
    '任务：为已确认的漫剧项目生成一张正式资产参考设定图，供后续分镜和画面生成重复引用。输出高质量、单一、完整的静态图像。',
    '这张图是连续性资产基准。名称和描述中的固定特征必须清楚、稳定、可重复识别，设计完整度优先于装饰数量。',
    `资产类型：${version.kind === 'look' ? '外观造型' : assetTypeLabels[version.kind]}`,
    `资产名称：${version.name.trim()}`,
    `资产设定：${version.description.trim()}`,
    ...assetProfileLines(version.details),
    `项目统一视觉风格：${styleGuidance}`,
    `构图要求：${formatGuidance}`,
    ...priorAssetInstructions[version.kind],
    '全图保持一个清晰主体、稳定透视、正确解剖与可信材质。重要识别特征需清楚呈现，画面内没有互相矛盾的版本、重复主体或意外裁切。',
    '细节层次要能支持后续镜头复现。保持轮廓、颜色分区、材质反应和关键标记一致，避免以无关背景效果降低资产辨识度。',
    '画面中不出现任何可读文字、字幕、字母、数字、签名、标志、水印、边框、界面元素或分格排版。',
  ].join('\n\n')
}

const designDirection: Record<AssetType, string> = {
  character: '角色定妆设定图。一个角色、一种造型、一个清楚的姿势，完整保留其轮廓。真人、动物、机械与其他设定分别按其自身结构表现。优先清楚交代几项跨景别也能认出的标记，例如轮廓比例、面部或头部形态、发型或表面纹理、体表色块及其所在一侧。服装与配饰按文字保留层次、闭合方式、磨损位置和佩戴关系。不要为了套用站姿给非人角色加上人类四肢、鞋、制服或道具；同一角色的其他年龄或装扮不同时入画。',
  look: '单套造型定版图。采用档案描述的穿戴者和体态，清楚交代每层服装从哪里覆盖到哪里、领口和袖口如何收束、扣合和配饰在哪一侧；留出可以辨认鞋履、发型和装备的空间。色块、面料反光和磨损要能在另一个机位下复现。服装不改变既定角色的脸、身形或物种；档案没有指定人物身份时，让造型本身承担视觉重点。不要同时展示多套搭配或多个视图。',
  location: '场景环境概念图。在同一个机位建立可重复使用的空间：从已有设定选择最能辨认地点的地形或固定物，画清它与人物可能活动的位置、可通行方向和另一个地标的前后左右关系。保留尺度参照、主光来向、设定时段及材质。建筑、自然环境、抽象或非现实空间均遵循各自设定；场景是空旷地带就保留空旷，不凭空添加门窗、家具或人群。人物、短暂路过的物件只在设定明确要求时出现。',
  prop: '单件道具设定图。按设定数量和组合关系完整呈现，选择最能同时读清外轮廓、关键部件和操作部位的一个角度。固定物件比例、材质和颜色；有卡扣、裂纹、刻度、标签、缺口或使用痕迹时，画清它位于哪一面以及相对尺寸。只表现一种明确的开合、完损或装载状态，把变化留给具体镜头。仅在说明要求时出现持有人；不要补出一件同类作对照，或把零部件拆成另一排展示。',
  style: '项目画风样片。选一个符合设定的简单画面，让前后景、主体和背景同处一套视觉语言中，能辨认出线条或边缘、色块关系、光影过渡、表面纹理和细节密度。以明暗和留白体现主次；写实、平面、偶动画、绘画或混合媒介按项目要求执行。不要排出多个画格比较画风，不把样片中的人物、服装或陈设当作项目其他资产的固定内容。',
}

export function buildAssetImagePrompt(version: AssetImagePromptContext, characterLayout: 'four-view' | 'single-view' = 'four-view'): string {
  const { kind, name, description, details, visual_style: style } = version
  const fourViews = kind === 'character' && characterLayout === 'four-view'
  const framing = fourViews ? '16:9 横向全身四视图，沿水平方向等宽四栏，共用一条地面基线和同一视平线。四栏等比例，主体头顶、身体末端、脚底或接地面完整可见。各栏之间留白，无框线。'
    : kind === 'location' ? '16:9 横向画面，交代空间和行动区域。'
    : '1:1 方形画面，主体有安全边距，关键结构不被边缘或背景遮挡。'
  return [
    '为影片制作一张可反复引用的资产定版图。下列档案定义这一项资产，以后不同景别、不同光照和不同镜头中的同一对象都要能从这张图辨认出来。',
    `资产类型：${assetTypeLabels[kind]}\n资产名称：${name.trim()}\n资产设定：${description.trim()}`,
    ...assetProfileLines(details),
    `项目统一视觉风格：${style?.trim() || '按资产本身的设定选择与题材相容的表现方式。'}`,
    `构图要求：${framing}`,
    fourViews ? '角色定妆设定图。同一个角色和同一套服装，从左至右依次为正面、四分之三、正侧面、背面。第一栏正对观察者；第二栏朝画面右方转约四十五度，同时可见正面和侧面；第三栏继续转到九十度，只见侧面轮廓；第四栏背向观察者，清楚呈现后侧结构。整个身体一起转动，保持相同自然静姿、比例、姿势高度和中性打光，同侧标记在转身后应自然遮挡或显露，禁止镜像复制。面部和体表结构、发型、领型、衣料颜色分区、扣合、配饰和磨损必须一一对应。立领、翻领等明确指定的剪裁特征照实绘制。真人、动物、机械及其他非人角色均按原有身体结构与转向绘制四面，不添加人形手脚或衣饰。'
      : designDirection[kind],
    fourViews && '先辨明人物是谁。将原始创意及正式剧本中指向同一主体的姓名、代称、身份与已写明的外观对应起来；职业或衣着不能代替这些证据。四栏旋转角度从左到右为 0°、45°、90°、180°。对人脸，45°能看见远侧眼及部分远侧面颊；90°呈单侧鼻唇轮廓，远侧眼被遮挡。非人角色用自身前部和侧部结构同样区分两个朝向。不要把角度或文字标在图上。',
    '设定优先级：先保留档案明确给出的身份、形态、年代、尺寸关系、材质和标记，再用指定媒介表现这些特征。风格决定如何画，不替换资产内容。文中为交代剧情而提及的其他角色、场所、前后动作，不自动成为画中第二主体。未写明的细节只补足画面成立所需的部分，无依据不增添抢眼的标志、配件或类型片符号。',
    fourViews ? '只交付一张四视图定版图。单一简洁背景，每栏只出现该角色一次，共四个角度；不添加第五张脸部特写、不展示更衣或连续动作。无标题、视角标注、字母编号、尺寸线、签名和水印。若档案明确写出服装或角色身上的字样、数字或图案，只在对应位置按原文呈现。'
      : '交付一张清晰的满幅图像，同一物件或角色只按设定数量出现。用可读的轮廓、色块、接触关系和材质呈现事实，不用标注解释。若设定明确规定物体本身的字样、数字或图案，只在对应位置按原文呈现；不附标题、字幕、尺寸线、色卡、说明框、签名或水印。避免多视图拼版、前后状态对照、分步演示或故事分格。',
  ].filter(Boolean).join('\n\n')
}

const legacyAssetInstructions: Record<AssetType, string> = {
  character: '角色设定图。完整展示角色的外观、体型与识别特征，背景简洁。',
  location: '场景参考图。以全景展示空间布局、主要物件与光线。',
  look: '造型设定图。清楚展示全套服装、发型、配饰和装备，背景简洁。',
  prop: '道具设定图。清楚展示道具轮廓、材质和关键细节，背景简洁。',
  style: '视觉风格参考图。突出材质、色彩、线条和光影。',
}

type AssetImagePlan = { quote: AssetImageQuote; snapshot: AssetImageSnapshot }

export function matchesPendingAssetImagePlan(scope: Scope, version: QuoteContext, plan: AssetImagePlan, hash: string): boolean {
  if (hash === plan.quote.planHash) return true
  // Older character jobs were approved at 1:1. Validate the exact original prompt, aspect, model and units.
  const priorAspect = version.kind === 'location' ? '16:9' : '1:1'
  const matchesPriorPrompt = (prompt: string) => hash === hashAssetImagePlan(scope.projectId, scope.assetId, plan.quote.versionId,
    { ...plan.snapshot, aspect: priorAspect, prompt }, plan.quote.estimatedUnits)
  if (version.kind === 'character' && matchesPriorPrompt(buildAssetImagePrompt(version, 'single-view'))) return true
  if (matchesPriorPrompt(priorAssetImagePrompt(version))) return true
  // Jobs created before 0.5.0 store this exact prompt.
  const prompt = [
    `生成一张独立的影视制作参考图。无水印、无文字。 ${legacyAssetInstructions[version.kind]}`,
    `名称：${version.name}`,
    `资产描述：${version.description.trim()}`,
    ...assetProfileLines(version.details),
    version.visual_style && `视觉风格：${version.visual_style}`,
  ].filter(Boolean).join('\n')
  return matchesPriorPrompt(prompt)
}

export function hashAssetImagePlan(
  projectId: string, assetId: string, versionId: string, snapshot: AssetImageSnapshot, reservedUnits: number,
): string {
  const provider = imageModelConfig && imageModelConfig.providerId !== agnesProviderId
    ? { providerId: imageModelConfig.providerId } : {}
  return createHash('sha256').update(canonicalJson({ projectId, assetId, versionId, snapshot, reservedUnits, ...provider })).digest('hex')
}

function toJob(row: JobRow): AssetImageJob {
  return {
    id: row.id, projectId: row.project_id, assetId: row.asset_id, baseVersionId: row.base_version_id,
    state: row.state, reservedUnits: row.reserved_units, actualUnits: row.actual_units,
    createdAt: row.created_at.toISOString(), canCancel: row.state === 'queued',
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.result_version_id ? { resultVersionId: row.result_version_id } : {}),
  }
}

function requestScope(params: unknown, user: User): Scope {
  const parsed = routeScope.safeParse(params)
  if (!parsed.success) throw new HttpError(404, '找不到这个项目资产。')
  return { projectId: parsed.data.id, assetId: parsed.data.assetId, accountId: user.id }
}

async function archivedProject(client: PoolClient, { projectId, accountId }: Scope): Promise<boolean> {
  const { rows: [project] } = await client.query<{ archived_at: Date | null }>(`
    SELECT archived_at FROM public.projects WHERE id = $1 AND owner_id = $2 FOR SHARE
  `, [projectId, accountId])
  if (!project) throw new HttpError(404, '找不到这个项目。')
  return Boolean(project.archived_at)
}

export async function assetVersion(client: PoolClient, scope: Scope, versionId: string): Promise<QuoteContext> {
  const { rows: [version] } = await client.query<QuoteContext>(`
    SELECT asset.kind, asset.name, asset.archived_at, version.description, profile.details, brief.visual_style,
      (SELECT count(*)::integer FROM manju_domain.asset_media_links link
       WHERE (link.project_id, link.asset_id, link.asset_version_id) = (version.project_id, version.asset_id, version.id))
      AS reference_count
    FROM manju_domain.assets asset
    JOIN manju_domain.asset_versions version ON (version.project_id, version.asset_id) = (asset.project_id, asset.id)
    LEFT JOIN manju_domain.asset_version_profiles profile
      ON (profile.project_id, profile.asset_id, profile.asset_version_id) = (version.project_id, version.asset_id, version.id)
    LEFT JOIN manju_domain.short_film_briefs brief ON brief.project_id = asset.project_id AND brief.confirmed_at IS NOT NULL
    WHERE (asset.project_id, asset.id, version.id) = ($1, $2, $3)
  `, [scope.projectId, scope.assetId, versionId])
  if (!version) throw new HttpError(404, '找不到这个资产版本。')
  return version
}

export function makeQuote(scope: Scope, versionId: string, version: QuoteContext): AssetImagePlan | null {
  if (version.archived_at || version.reference_count >= MAX_ASSET_REFERENCES || !version.description.trim()) return null
  const aspect = version.kind === 'location' || version.kind === 'character' ? '16:9' : '1:1'
  const config = imageModelConfig
  if (!config) return null
  const model = imageModelOptions({ aspect, references: [] })
    .find(({ providerId, modelId }) => providerId === config.providerId && modelId === config.modelId)
  if (!model?.estimatedUnits) return null
  const prompt = buildAssetImagePrompt(version)
  const parsed = assetImageSnapshotSchema.safeParse({ prompt, aspect, modelId: model.modelId })
  if (!parsed.success) return null
  const snapshot = parsed.data
  const planHash = hashAssetImagePlan(scope.projectId, scope.assetId, versionId, snapshot, model.estimatedUnits)
  return { quote: { planHash, versionId, modelId: model.modelId, modelName: model.modelName, estimatedUnits: model.estimatedUnits }, snapshot }
}

export const assetImageJobsRouter = Router({ mergeParams: true })

export async function insertAssetImageJob(
  client: PoolClient, scope: Scope, versionId: string, requestId: string, plan: NonNullable<ReturnType<typeof makeQuote>>,
) {
  const { projectId, accountId, assetId } = scope
  const { rows: [job] } = await client.query<JobRow>(`
    INSERT INTO manju_domain.asset_image_jobs
      (project_id, id, asset_id, base_version_id, idempotency_key, requested_by, state, snapshot, snapshot_sha256, reserved_units)
    VALUES ($1, $2, $3, $4, $5, $6, 'queued', $7, $8, $9) RETURNING ${jobColumns}
  `, [projectId, randomUUID(), assetId, versionId, requestId, accountId, plan.snapshot, plan.quote.planHash, plan.quote.estimatedUnits])
  await recordProjectEvent(client, projectId, accountId, {
    action: 'asset.image_submitted', subjectId: job.id, facts: { assetId, baseVersionId: versionId },
  })
  return toJob(job)
}

assetImageJobsRouter.get('/', async (req, res) => {
  const scope = requestScope(req.params, res.locals.user as User)
  const { versionId } = quoteQuery.parse(req.query)
  const status = await transaction(async (client): Promise<AssetImageJobsView> => {
    const archived = await archivedProject(client, scope)
    const version = await assetVersion(client, scope, versionId)
    const { rows: jobs } = await client.query<JobRow>(`
      SELECT ${jobColumns} FROM manju_domain.asset_image_jobs
      WHERE (project_id, asset_id, requested_by) = ($1, $2, $3)
      ORDER BY state IN ('queued', 'running', 'uncertain') DESC, created_at DESC, id DESC LIMIT 50
    `, [scope.projectId, scope.assetId, scope.accountId])
    return { quote: archived ? null : makeQuote(scope, versionId, version)?.quote ?? null, jobs: jobs.map(toJob) }
  })
  res.json(status)
})

assetImageJobsRouter.post('/', async (req, res) => {
  const scope = requestScope(req.params, res.locals.user as User)
  const { versionId, planHash, expectedUnits, requestId } = submit.parse(req.body)
  const { projectId, assetId, accountId } = scope
  const result = await transaction(async (client) => {
    if (await archivedProject(client, scope)) throw new HttpError(409, '请先恢复已归档的项目。')
    await lockGenerationBudget(client, accountId)
    const { rows: [existing] } = await client.query<JobRow>(`
      SELECT ${jobColumns} FROM manju_domain.asset_image_jobs WHERE (project_id, idempotency_key) = ($1, $2)
    `, [projectId, requestId])
    if (existing) {
      if (existing.asset_id !== assetId || existing.base_version_id !== versionId || existing.requested_by !== accountId
        || existing.snapshot_sha256 !== planHash || existing.reserved_units !== expectedUnits) {
        throw new HttpError(409, '任务标识已用于另一份资产图请求。')
      }
      return toJob(existing)
    }
    const version = await assetVersion(client, scope, versionId)
    if (version.archived_at) throw new HttpError(409, '请先恢复已归档的资产。')
    if (version.reference_count >= MAX_ASSET_REFERENCES) throw new HttpError(409, '此资产版本的参考图片已达到上限。')
    const plan = makeQuote(scope, versionId, version)
    if (!plan) throw new HttpError(409, '无法生成参考图，请检查资产描述和图片模型设置。')
    if (plan.quote.planHash !== planHash || plan.quote.estimatedUnits !== expectedUnits) {
      throw new HttpError(409, '图片设置或额度报价已变化，请刷新后重新确认。')
    }
    // A batch confirmation authorizes one image per design, including requests waiting for an execution slot.
    const pending = await client.query(`
      SELECT 1 FROM manju_domain.asset_image_batch_jobs plan
      JOIN manju_domain.asset_image_jobs job ON (job.project_id, job.id) = (plan.project_id, plan.job_id)
      WHERE job.project_id = $1 AND job.asset_id = $2 AND job.base_version_id = $3
        AND job.state IN ('queued', 'running', 'uncertain')
    `, [projectId, assetId, versionId])
    if (pending.rowCount) throw new HttpError(409, '此版本的批量参考图任务仍在处理中，请查看现有任务。')
    await reserveGenerationUnits(client, accountId, expectedUnits)
    return insertAssetImageJob(client, scope, versionId, requestId, plan)
  })
  res.status(202).json(result)
})

assetImageJobsRouter.post('/:jobId/cancel', async (req, res) => {
  const scope = requestScope(req.params, res.locals.user as User)
  const parsed = z.object({ jobId: uuid }).safeParse(req.params)
  if (!parsed.success) throw new HttpError(404, '找不到这个资产图任务。')
  z.strictObject({}).parse(req.body ?? {})
  const { jobId } = parsed.data
  const { projectId, assetId, accountId } = scope
  const result = await transaction(async (client) => {
    await archivedProject(client, scope)
    const { rows: [job] } = await client.query<JobRow>(`
      SELECT ${jobColumns} FROM manju_domain.asset_image_jobs
      WHERE (project_id, asset_id, id, requested_by) = ($1, $2, $3, $4) FOR UPDATE
    `, [projectId, assetId, jobId, accountId])
    if (!job) throw new HttpError(404, '找不到这个资产图任务。')
    if (job.state === 'cancelled') return toJob(job)
    if (job.state !== 'queued') throw new HttpError(409, '只能取消尚未开始执行的资产图任务。')

    await client.query(`UPDATE manju_domain.asset_image_jobs SET state = 'cancelled' WHERE (project_id, id) = ($1, $2)`, [projectId, jobId])
    await releaseGenerationReservation(client, accountId, job.reserved_units, 0)
    await recordProjectEvent(client, projectId, accountId, {
      action: 'asset.image_cancelled', subjectId: job.id, facts: { assetId, baseVersionId: job.base_version_id },
    })
    return toJob({ ...job, state: 'cancelled' })
  })
  res.json(result)
})
