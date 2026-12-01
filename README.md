# 片场漫剧工作台

第一阶段开发版，提供注册、登录和独立项目，并连接智能编剧、资产工作室和导演工作室。数据保存在 PostgreSQL 中。

## Windows 试用版

在 64 位 Windows 上双击 `ManjuStudio-0.5.0-Windows-x64-Setup.exe`。安装后会打开片场工作台，后续可从开始菜单搜索「片场漫剧工作台」。默认只打开创作工作台，优先使用独立的 Edge 窗口。片场图标会出现在任务栏的通知区域，后台服务随之启动。关闭工作台页面后，可从托盘菜单重新打开。需要停止本地服务时，右键单击片场托盘图标，选择「退出片场」。

安装包内置运行环境、本地数据库和短片编码工具。注册账号、创建作品以及图片和视频的本地预览可直接使用。数据库和作品保存在 `%LOCALAPPDATA%\ManjuStudio\data`，重新安装保留这份数据。发布到公网的 SaaS 需要独立部署。

左侧依次是「灵感」「Skill」「短剧」「画布」「作品」「资产」和「3D-BOX」。在「作品」中打开、搜索和恢复项目。也可以从「画布」或「资产」选择作品并进入对应工作区。3D-BOX 提供临时站位和机位预演。

「短剧」支持从故事创意、粘贴剧本或 TXT／DOCX 创建 2–20 集。先确认「剧本大纲」，再进入「资产库」和「分集视频」。剧本的分集文本按原文顺序保留。可逐集选用已批准的共享资产版本，制作分镜并预览或下载本集 MP4。已有单集短片可从短剧页继续打开。

在「灵感」写下创作指令，再选择剧情短片、Agent、图片生成或视频生成。切换模式时已写的内容会保留。短片进入单集需求确认。Agent 生成可编辑的剧本，可以从最近制作继续。图片和视频打开生成工作区，确认模型和用量后才提交任务。当前首页媒体默认竖屏，视频时长 4 秒。可以在同一作品中查看任务状态和下载结果。

登录后点击左下角账号名，打开「模型设置」。文本、图片和视频各填一组 API 基础 URL 和 API Key，点击「识别模型」后每组选一个。服务没有提供模型列表时可手动填写模型 ID。保存后选择「退出片场」，再从开始菜单打开。需要试用图片和视频时，可为当前账号补充本机额度。模型供应商的实际费用以其账单为准。密钥保存在本机数据目录的 `studio.env` 文件中，设置页只显示配置状态。

Agent 和剧情短片的一句话创作会显示当前使用的编剧方式。启用文本模型后，首次生成剧本会分别请求编剧和审稿，保存审稿后的正文。粘贴导入剧本会保留原稿。对超过 8,000 字的输入，AI 整理需求卡会先分段提取线索，再合并生成需求卡，长稿会增加模型调用次数。文本用量以供应商返回和账单为准，片场的本机试用额度用于图片与视频任务。

编剧工作室的一句话创作和大纲扩写也使用当前启用的文本模型。资产工作室参考图和导演工作室分镜使用选定的图片模型，视频生成使用选定的视频模型。现有 DeepSeek 和 Agnes 配置会自动带入。其它地址需提供兼容的 Chat Completions、Images 或 Videos 接口。Agnes 视频首帧和参考图仍需公开 HTTPS 素材链接。[Agnes 配置](#agnes-分镜图与短片) · [DeepSeek 模型列表](https://api-docs.deepseek.com/zh-cn/api/list-models/)

从源代码重新打包时，先运行 `npm.cmd ci`。构建机需要 Windows x64 版 Node.js、PostgreSQL、FFmpeg 和 Visual C++ 运行库文件，构建脚本可从现有工具安装位置取用。生成的安装包在 `outputs/windows`。

```powershell
& .\scripts\windows\Build-ManjuWindows.ps1
```

试用入口可随正式打包一起关闭。给构建脚本加 `-WithoutModelTestSettings` 会生成单独命名的正式安装包。正式包不显示试用入口、不启用设置接口，也不加载试用期间保存的密钥。既有试用配置文件由用户保管。

## 在本机启动

Windows 需要 Node.js 22.18+、npm 和 PostgreSQL 命令行工具。运行以下命令后访问 [片场工作台](http://127.0.0.1:5173/)。

```powershell
& .\scripts\start-local.ps1
```

脚本在项目的 `.local` 目录初始化独立 PostgreSQL 数据库，数据库监听 `127.0.0.1:55439`。随后安装锁定的依赖、构建前端并启动服务。界面发布地址和应用数据都在本机。

使用自己的 PostgreSQL 时，可复制 `.env.example` 为 `.env`，填写 `MANJU_DATABASE_URL`，然后执行以下命令。

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

如果反向代理负责 HTTPS，设置 `MANJU_PUBLIC_ORIGIN` 为实际站点的 HTTPS 源地址。它用于浏览器写入来源校验和安全会话 Cookie。

数据库、DeepSeek、Agnes 和 S3 的服务端凭据支持环境变量或同名加 `_FILE` 的挂载文件。每项选择一种配置。凭据文件放在部署的私有挂载目录或本机 `.local` 下，Vite 开发服务仅绑定回环地址。

Agent 工具由服务端代码登记，当前开放剧本、交接产物和已批准资产的限定读取。服务端根据任务租约和当前工作区角色校验每次调用。共享服务没有第三方插件加载入口。[Agent 交接与工具权限](server/model/README.md#多-agent-交接)

## 私有参考图存储

本地默认使用 PostgreSQL。在已有私有 S3 兼容桶时，可在服务端设置 `MANJU_MEDIA_STORAGE=s3`，并填入 `.env.example` 中的 S3 端点、桶、区域和服务凭据。存储端需要支持按路径访问桶，以及带 `If-None-Match: *` 的条件写入。非本机回环端点使用 HTTPS。将凭据限制在片场使用的对象前缀，并在存储端关闭匿名访问。[S3 条件写入](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) · [S3 阻止公开访问](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html)

上传成功后，待传输记录和原图已一起保存到数据库。后台向 S3 上传并按存储目标记录结果，失败会重试。图片仍从片场的项目授权接口读取。已传输的图片优先读取 S3 并校验哈希，存储暂不可用时读取数据库副本。镜头占位图继续保存在数据库中。

## 审计与备份恢复

认证和越权写入的记录保存在 `public.security_audit_events`。项目创建、正式版本选择和生成任务提交及结算保存在 `manju_domain.audit_events`。日志使用事件名、必要的记录 ID 和时间等结构化字段。成功操作与项目变更在同一事务提交。密码、令牌和私有创作正文均不写入审计表。[OWASP 日志数据建议](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)

在已安装匹配 PostgreSQL 命令行工具的 Windows 上，通过服务端的 `MANJU_DATABASE_URL` 或 `MANJU_DATABASE_URL_FILE` 指定连接。在私有目录创建备份文件及对应的 `.sha256`，并预先在目标 PostgreSQL 上创建独立空库。恢复演练期间保持目标库空闲，完成后将应用的连接切换到目标库。

```powershell
& .\scripts\backup-database.ps1 -ArchivePath 'D:\ManjuBackups\studio.dump'
& .\scripts\restore-database.ps1 -ArchivePath 'D:\ManjuBackups\studio.dump' -TargetDatabase studio_recovery
```

备份包含账号、作品版本、审计、数据库内留存的原稿附件、参考图和镜头预览，登录会话需要重新建立。归档含私人作品与密码哈希，应存放在受限的备份目录。归档使用 PostgreSQL 的逻辑备份，恢复账号和数据库级权限由部署方配置。在恢复实例首次启动时，可将 `MANJU_MEDIA_STORAGE` 设为 `postgres`，先通过片场接口核对媒体字节。重新接入对象存储时可使用新的私有桶，由后台重新传输原图。恢复生成 Worker 前应核对备份时间点以后的模型外部任务及额度记录。[PostgreSQL 逻辑备份](https://www.postgresql.org/docs/18/app-pgdump.html) · [PostgreSQL 事务化恢复](https://www.postgresql.org/docs/18/app-pgrestore.html)

## 创作流程

在创作台选「剧情短片」，输入一句话或粘贴一集剧本，可同时上传创作参考图。启用文本模型时，一句话创意会先生成需求卡。粘贴的剧本可按需点击「用 AI 整理需求」。在确认前，可以直接修改标题、梗概、时长、画幅、画风和拆分镜方式，也可以用一句话让文本模型修改当前需求。需求卡显示模型以及供应商返回的用量。

批准剧本后，准备资产草案会把创作参考图加入资产库。批准对应画风后，项目可以用它作为分镜的默认视觉参考。新分镜也会按场次绑定已批准的角色和场景版本。「每场一镜」按场次分配总时长，每镜 4–12 秒。如果场次和总时长不匹配，可调整总时长或使用「自动拆分」。粘贴的剧本会保存原文，自动拆分可沿用已标注的镜头时间。

在「资产设计」点「一键准备全部资产草案」。进入「资产参考图」后，先看待生成数量和预计点数，再点「批量完成资产参考图」。片场复用已有图片，接着处理在途任务，为缺图资产排队出图并自动设为正式版本。全部就绪后点「确认并继续」进入分镜；对某张图不满意时，仍可单独调整。

从「Agent」开始也可进入单集流程。确认正式剧本后，在生成分镜前点击「继续制作成片」，同一作品会打开创作需求，沿用已经批准的剧本。资产工作室的「AI 修改」根据指令提出描述建议，确认文字和参考图后保存为新版本。导演工作室可对选中的分镜提出画面、运镜和音效建议，保留剧本台词、镜头时长和资产绑定。核对建议后可填入编辑区，再保存当前镜头。

1. 注册后在创作台选择一句话、故事大纲、完整剧本或空白项目。完整剧本支持直接粘贴和上传文件。项目列表可搜索、查看归档，或打开《末班车与纸鹤》范例。
2. 粘贴完整剧本或导入 TXT、DOCX，也可以用创意或大纲建立草稿。新上传的剧本保留原文件和提取文本。项目所有者可在编剧工作台下载原文件。早期导入的剧本保留当时保存的文本和文件名。
3. 一句话创作和大纲扩写经本地策划、编写和审阅保存为草稿。大纲扩写可指定 15–300 秒的目标时长，并查看每场对应的原文和标出的扩写内容。导演可继续编辑或选择正式版本。编剧页也可以分析场次，对照原文查看动作、对白和说话人。
4. 在资产工作室上传私有参考图，创建角色、外观、场景、道具或画风，为具体版本配置描述和参考图。
5. 在导演工作室编辑镜头，绑定已批准的资产版本，填写构图说明，并保存镜头生产清单。历史清单保留生成时的场次、绑定版本和参考图。
6. 为当前剧本的镜头分别批准正式视频。在剧情短片的「成片导出」或项目概览中确认顺序，下载并预览 MP4。单次导出支持最多 20 镜、合计 180 秒。成片使用首镜画幅，保留各镜头已有音轨。

## 三镜头本地验证

1. 从首页分别创建「完整剧本范例」和「一句话范例」。一句话范例固定使用本地模板。
2. 在两个项目里分别批准剧本、生成初始分镜，然后打开导演工作室。完整剧本项目可在编剧页和镜头来源中查看原台词。
3. 为三个镜头各生成一张本地占位图。选中第 2 镜，点击「重做本镜占位图」。镜头列表应显示版本 1、2、1。第 2 镜的两个版本都可查看。

占位图由服务端在本机绘制并保存。可在专用本机验证实例运行以下脚本。脚本会创建验证账号和两个项目，并比较重做前后的镜头数据和图片字节。

```powershell
node .\scripts\check-three-shots.mjs http://127.0.0.1:5173
```

应用的接口与浏览器验证均得到 1、2、1 的镜头版本。完整剧本原文和台词逐字保留，第 1、3 镜图片的 SHA-256 保持一致。

另在隔离环境运行了固定版本 Toonflow 的原始生成路由、状态路由、任务执行与节点生成逻辑。测试夹具负责提供本地图片和保存画布，重做只更新了第 2 镜节点。其余节点、连线、视口和原有图片保持一致。这次验证覆盖上述源码模块，完整 Toonflow 应用联调待后续进行。[Toonflow 节点生成逻辑](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/packages/nodeShared/src/useNodeGeneration.ts#L89-L151)

## Agnes 分镜图与短片

在服务端设置 `MANJU_AGNES_API_KEY` 或 `MANJU_AGNES_API_KEY_FILE`，并按 `.env.example` 给想开放的模型填写正整数生成额度。重启后可在导演工作室的图片或视频预检选择对应模型。图片按张预留，视频按秒预留。系统按确认时的内部额度结算可用候选，已报告失败的任务释放预留。Agnes 的试用和实际供应商费用独立计算，以 Agnes 账户账单为准。[Agnes 控制台](https://platform.agnes-ai.com/) · [Agnes 定价和账单规则](https://wiki.agnes-ai.com/en/docs/pricing)

运营人员可在服务端给已注册的账户发放生成额度，以便分批开放使用。命令中的邮箱和额度替换为实际值。

```powershell
npm.cmd run grant:generation-units -- creator@example.com 100
```

Windows 试用版的图片模型可选 Agnes Image 2.1 Flash 或 2.5 Flash，用于资产概念图与分镜关键帧。目前出图为 1K，可带最多三张锁定参考图，合计 5 MiB。短片模式可用 Video 2.5 Flash 或 Video 2.5，当前开放 720P、4 至 12 秒，支持文字、一个固定首帧或最多五张参考图。[2.1 Flash](https://agnes-ai.com/en/docs/agnes-image-21-flash) · [2.5 Flash](https://wiki.agnes-ai.com/en/docs/agnes-image-25-flash) · [视频模型](https://wiki.agnes-ai.com/en/docs/agnes-video-25) · [Flash 视频模型](https://wiki.agnes-ai.com/en/docs/agnes-video-25-flash)

资产工作室的「生成参考图」使用已配置的图片模型，根据所选版的资产描述和已配置画风出图。确认预计用量后开始生成，图片随新草稿保存。批准该版本后，新分镜可引用它。若显示「等待核对」，管理员可先在供应商账单和任务记录核实，再用现有关闭命令加 `--asset-image` 标记处理预留额度。

使用视频首帧或参考图时，设置 `MANJU_AGNES_MEDIA_ORIGIN` 为和 `MANJU_PUBLIC_ORIGIN` 一致的公开 HTTPS 地址，让 Agnes 能访问 `/api/provider-media/agnes/` 下的限时签名图。反向代理的访问日志应省略这条路径的查询参数。签名绑定已确认的任务及图片内容。首次部署可先使用文生视频，或在提供 HTTPS 地址后开放视频参考素材。

视频收到任务编号后会在查询窗口内恢复查询。提交超时且供应商任务状态不明时，工作台保留预留额度。视频已有回执时，可点击「重新取回视频」，沿用原模型查询已有结果。片场支持 Agnes 中国区和国际区的视频输出地址。

运营人员在 Agnes 侧确认任务已结束且没有可取回的结果后，可凭项目及任务编号，在服务端关闭待核对任务并释放该账户的预留额度。

```powershell
npm.cmd run close:agnes-job -- PROJECT_UUID JOB_UUID --vendor-checked
```

## DeepSeek 文本联调配置

一句话创作、大纲扩写和完整剧本分析提供本地流程。配置 `DEEPSEEK_API_KEY` 后，可在编剧工作室主动选择 DeepSeek 生成草稿，支持 `deepseek-flash` 和 `deepseek-v4-pro`。旧大纲接口省略 `durationSeconds` 且未指定 `localOnly: true` 时也可走 DeepSeek。[DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)

## 当前开发范围

当前交付覆盖本机账号、项目、剧本、私有参考图、资产版本、分镜、剧情快照、生产清单和导演画布。导演工作室可切换到「专业画布」，整理镜头、便签、资产节点和连线。画布布局按正式剧本版本保存，打开镜头后可在简易导演台编辑同一记录。

自动排列移植自 Toonflow v2.0.11，使用该版本的 Vue Flow 和 Dagre 依赖。生产构建随附第三方许可文件。[Toonflow 排列源码](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/web/src/pages/workspace/panels/canvas/arrangeCanvas.ts) · [Toonflow MIT 许可证](public/licenses/Toonflow-MIT.txt)

导演台支持确认本地占位图或演示短片任务、查看进度、比较候选、记录问题以及批准和回退正式版本。这两种本地生成选项用量为零。演示短片和成片导出需要支持 H.264 编码的 FFmpeg，可用 PATH 或 `MANJU_FFMPEG_PATH` 提供。Agnes 真实生成、会员方案和公网发布需要各自的配置和验收。

## 本机功能验收

构建后，在 `MANJU_ACCEPTANCE_DATABASE_URL` 配置独立测试用 PostgreSQL 数据库连接。地址使用 `127.0.0.1` 和明确的端口与数据库名，账号需要创建专用验收数据库的权限。运行 `npm run check:acceptance` 可检查本机功能。每项检查独立启动应用，结束时清理该项自行创建的数据库。可用 `npm run check:acceptance -- --list` 查看检查名称，或把名称作为参数运行指定检查。视频用例随本机 FFmpeg 能力启用。
