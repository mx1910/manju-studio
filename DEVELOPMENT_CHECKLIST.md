# AI 漫剧 SaaS 开发清单

按用户提供的《AI 漫剧 SaaS 平台完整开发蓝图 V2.0》第十八章推进。到达对应模块时，逐条核对第十三章的编号和第十四章的验收用例。每次推进一项，记录验收结果，再开始下一项。已有本地原型和隔离实验作为验收材料。

第七章的 Agent Harness 是产品运行时的一部分。到达相应条目时，要验证角色间的结构化交接、审批暂停、失败恢复以及对剧本和资产版本的引用。

| 顺序 | 蓝图条目 | 状态 |
|---|---|---|
| 01 | Toonflow 源码审计 | 已验收 |
| 02 | 统一领域数据模型 | 已验收 |
| 03 | SaaS 安全底座 | 已验收 |
| 04 | Script Studio | 已验收（本地流程） |
| 05 | Asset Studio | 已验收 |
| 06 | 导演台与无限画布 | 已实现，待整体验收 |
| 07 | Agnes 接入 | 待开始 |
| 08 | 候选审核与局部修改 | 待开始 |
| 09 | 综合压力测试 | 待开始 |
| 10 | Alpha 内测 | 待开始 |

## 01 Toonflow 源码审计

审计基线固定为 Toonflow `v2.0.11`，提交 `0f6ecd9675e199f763c38fa6f2d638f5c40ef278`。完整源码的 2,411 个 Git 文件与该提交校验一致，运行时使用上游指定的 Bun 1.4.3。根仓库及主要复用候选 Vue Flow 1.48.2、Pi Agent 0.85.1 的包声明为 MIT。复用时保留许可和版权声明，按实际引入范围核对其他组件与依赖。[上游版本](https://github.com/HBAI-Ltd/Toonflow-app/releases/tag/v2.0.11) · [根许可](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/LICENSE) · [开发指南](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/CONTRIBUTING.md)

| 核查项 | 已确认的范围 |
|---|---|
| 画布及素材 | 前端通过工作区文件 API 读写画布，后端根据请求身份解析目录。上游素材库另外使用应用数据目录下的素材文件和内容哈希。片场可复用画布和节点，以项目 ID、角色及场景身份和资产版本衔接业务数据。[前端文件入口](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/web/src/lib/workspaceFiles.ts) · [后端工作区解析](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/utils/workspace/index.ts) · [全局素材管理](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/utils/assets/index.ts) |
| 节点生成任务 | 生成入口接收任务 ID、节点 ID 和画布路径。已有隔离实验实际跑通上游生成、状态查询与节点生成逻辑，重做第 2 镜后第 1、3 镜保持原样。实验使用本地图片和测试画布。[生成入口](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/routes/ai/media/generate.ts#L7-L23) · [节点结果处理](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/packages/nodeShared/src/useNodeGeneration.ts#L89-L151) |
| 多 Agent | 上游已有导演、编写、审阅的分镜团队示例，以及子 Agent 委派、会话状态和取消机制。示例成员使用读取工具，产出文字分镜。已单独构建团队包，当前上游启动入口默认跳过团队安装。片场的剧本到资产、分镜的交接和人工审批仍需结合业务版本建模。[分镜团队配置](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/packages/teams/storyboardTeam/team.json) · [委派流程](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/agent/runtime/delegation.ts) · [启动入口](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/index.ts#L12-L23) |
| Provider 与工具 | 上游 Provider 接口支持媒体类型、任务恢复数据和宿主能力注入。服务端工具插件在宿主进程动态导入，部署到共享环境时需要控制可加载的插件和工具。[Provider 契约](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/packages/providers/types.d.ts) · [工具加载](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/utils/plugins/tools.ts#L81-L92) |
| SaaS 边界 | 上游有账号、数据源、模型路由和计费等独立包，工作区仍涉及宿主磁盘路径，Agent 会话记录落到工作区。片场部署前按实际复用范围验证租户授权、任务和私有媒体的归属。[上游多租户说明](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/.agent/multiTenant.md) · [Agent 会话树](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/server/src/agent/runtime/agentTeam.ts#L32-L69) |
| 原版构建与启动 | Windows 上冻结锁文件安装成功，节点和插件、Web 和服务端、分镜团队包分别构建成功。原版服务启动后，浏览器进入工作区并创建测试画布，添加的文本节点保存到画布 JSON，刷新后仍可打开。 |

构建检查使用 `bun install --frozen-lockfile`、`bun run dev:plugins`、`bun run --filter '@toonflow/web' --filter '@toonflow/server' build` 和 `bun run build:teams`。浏览器检查使用独立数据目录和回环监听的审计入口，未配置模型。首次启动记录到连接探测和空项目素材目录的 404，进入画布、保存和重新打开文本节点均成功。

## 02 统一领域数据模型

完成统一模型、原型数据迁移方案和多 Agent 交接约束。PostgreSQL 18.4 独立数据库建表通过。验收脚本核对了原稿和版本不可覆盖、跨项目引用被拒绝、镜头候选回退保留其他媒体、未获批准的交接被拦截，以及 Agent 重试避免同时领取。测试数据在结束时回滚。生产迁移在第 03 项的 PostgreSQL 条目实施。[模型说明](server/model/README.md) · [SQL 验收脚本](server/model/verify.sql)

## 03 SaaS 安全底座

| 顺序 | 蓝图条目 | 状态 |
|---|---|---|
| SAAS-01 | 用户认证与项目归属校验 | 已验收 |
| SAAS-02 | PostgreSQL 核心数据模型 | 已验收 |
| SAAS-03 | 私有媒体存储 | 已验收 |
| SAAS-04 | 任务隔离与费用限制 | 已验收 |
| SAAS-05 | API Key 安全和服务端权限 | 已验收 |
| SAAS-06 | 上游插件与工具执行权限隔离 | 已验收 |
| SAAS-07 | 基础安全测试、日志、备份与恢复 | 已验收 |

### SAAS-01 用户认证与项目归属校验

独立数据库的双账号 API 验收通过。注册、登录、退出和会话撤销正常。每个项目只对持有权限的账号开放，素材与镜头预览按同一归属校验。验证了被拒绝的写入不改变项目数据，以及异源写入被拒绝。旧账号登录成功后提升密码哈希参数，再次登录通过。配置 HTTPS 源地址时按该地址校验浏览器写入，并启用 Cookie 的 Secure 属性。实际代理部署在内测阶段验收。[双账号验收脚本](scripts/check-account-boundaries.mjs) · [OWASP 密码存储建议](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) · [OWASP 会话管理建议](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)

### SAAS-02 PostgreSQL 核心数据模型

现有项目 API 读写已切换到关系表。旧项目在单一事务中迁移，原 JSON 保留为只读快照。独立实例验证了空库初始化、并发迁移幂等、旧空项目及复杂项目迁移。旧项目的原文、版本 ID、镜头清单及媒体字节逐项一致，迁移后仍能继续编辑并保留历史。三镜头和双账号回归均通过。[迁移验收脚本](scripts/check-model-migration.mjs)

### SAAS-03 私有媒体存储

参考图支持 PostgreSQL 和私有 S3 兼容桶。独立 Windows MinIO 实例验证了上传、实际从 S3 读取、按哈希核对原图、同键重试、阻止同键覆盖和匿名读取拒绝。片场接口继续校验账号及项目归属。独立 PostgreSQL 测试验证了传输失败后重启续传和对象端不可用时读取原图副本。[本地 S3 验收脚本](scripts/check-private-storage.mjs) · [测试用 MinIO 发布](https://github.com/minio/minio/releases/tag/RELEASE.2025-09-07T16-13-09Z)

### SAAS-04 任务隔离与费用限制

生成任务的提交服务按账号与项目校验归属。任务绑定具体生产清单，幂等提交只预留一次额度。数据库事务约束预留和结算，并发 Worker 独占领取。租约过期的任务进入待核对状态，保留预留额度，等待明确结果再结算。双账号、并发重复提交、余额竞争、重复结算和过期恢复已在独立数据库验证。测试用量是本地额度单位，模型调用与会员定价留在后续条目。[生成任务验收脚本](scripts/check-generation-jobs.mjs)

### SAAS-05 API Key 安全和服务端权限

数据库、模型和对象存储凭据由服务端环境变量或挂载文件读取。冲突配置和不可读的文件产生不带凭据及文件路径的错误。生产构建与独立 API 验收通过。进程内的模拟模型验证了请求只向配置的 HTTPS 接口提交凭据、禁止跟随重定向、响应正文及响应头不暴露凭据。模拟模型拒绝后项目数据保持原样。服务端任务提交入口无公开路由。本项未向真实模型发送请求。[凭据边界验收脚本](scripts/check-secret-boundaries.mjs)

### SAAS-06 上游插件与工具执行权限隔离

共享服务只登记固定的服务端工具，第三方插件无法在服务中动态加载。工具按任务租约、当前工作区角色和数据范围授权。独立 PostgreSQL 验证通过，包括读取锁定的历史剧本、指定交接、已批准资产，以及拒绝未批准版本、未交接产物、跨项目读取和无效租约。工作区成员降为只读角色后，下一次工具调用即失去执行权限。编排器和角色执行器在后续工作室条目接入。[Agent 工具入口](server/agent-tools.ts) · [工具隔离验收脚本](scripts/check-agent-tools.mjs)

### SAAS-07 基础安全测试、日志、备份与恢复

审计覆盖注册、登录结果、退出和拒绝的项目写入，以及项目创建、剧本和资产审批、生成任务提交与结算。成功事件与业务变更原子提交，重复批准当前版本不追加事件。独立验收验证了记录归属和私密内容排除，以及双账号、三镜头和生成任务回归。PostgreSQL 18.4 归档恢复到独立空库后，账号重新登录、原稿、版本、镜头清单、私有原图和两个预览版本均通过对比，恢复后仍能新增草稿。备份保留审计及额度任务记录，并排除旧会话。脚本拒绝覆盖已有归档、校验失败的归档和非空目标。恢复演练从 PostgreSQL 读取媒体。[备份恢复说明](README.md#审计与备份恢复) · [审计验收脚本](scripts/check-audit-events.mjs) · [恢复验收脚本](scripts/check-backup-recovery.mjs)

## 04 Script Studio

| 顺序 | 蓝图条目 | 状态 |
|---|---|---|
| SCRIPT-01 | 完整剧本导入与原稿保存 | 已验收 |
| SCRIPT-02 | 剧本结构化解析 | 已验收（本地流程） |
| SCRIPT-03 | 一句话短剧生成 | 已验收（本地流程） |
| SCRIPT-04 | 大纲扩写 | 已验收（本地流程） |
| SCRIPT-05 | AI 优化建议与版本对比 | 已验收（本地流程） |
| SCRIPT-06 | 导演确认与分镜关联 | 已验收 |

### SCRIPT-01 完整剧本导入与原稿保存

粘贴原文、TXT 和 DOCX 使用同一套剧本来源与版本关系。新上传文件的字节、体积和哈希与原稿和初始版本一起提交。下载只向项目所有者开放。DOCX 在受限 Worker 中提取纯文本，限制解压后的大小和并发。独立实例验证了 UTF-8 BOM、CRLF、中文及表情文件名、Word 文件字节的无损往返。重复导入和后续编辑、审批都未改变原稿，越权读取被拒绝。恢复早期项目后，旧剧本的文本、版本和文件名保持一致，只有存有原始附件的项目显示下载入口。[原稿验收脚本](scripts/check-script-original.mjs) · [历史迁移验收](scripts/check-model-migration.mjs)

### SCRIPT-02 剧本结构化解析

可对具体版本运行编剧解析和审阅复核。不同角色分别领取持久化任务，交接中保存场次和原文位置。片段按动作、对白、旁白和说话人展示，场次携带已识别的人物及地点。分析不会替导演批准剧本。独立 API 与 PostgreSQL 验证覆盖包含 CRLF 和表情的原文位置、越权拒绝、版本区分、并发提交去重和审核阶段中断。过期后只重试审阅，使用原有编剧产物并发布一次。当前识别使用本地规则，模型服务配置按用户决定留在后续。[剧本分析验收脚本](scripts/check-script-analysis.mjs) · [Agent 交接与工具权限](server/model/README.md#多-agent-交接)

### SCRIPT-03 一句话短剧生成

工作台保存原创意后，策划产出开端、发展、高潮和结局，编剧按策划写出可编辑剧本，审阅核对原创意引用、动作、对白和镜头时长后才发布草稿。默认草稿含三个场次和九段镜头标注，合计约 60 秒。实际分镜转换在导演确认条目处理。本阶段使用本地规则和题材模板，题材外使用通用流程，语义和新增情节由导演审阅。独立实例验证了三角色的精确产物交接、并发去重、越权拒绝、发布中断后复用原策划和编写结果，以及未自动选择正式剧本。三镜头范例仍通过原有逐镜回归。[一句话工作流验收](scripts/check-idea-workflow.mjs)

### SCRIPT-04 大纲扩写

工作台可填写 15–300 秒目标时长，默认 60 秒。策划按大纲分配场次时长，编剧保留顺序和逐场原文，并标出根据大纲转写的动作、对白和新增拍摄指示。审阅检查原文、人物、结尾和总时长后发布独立草稿，导演仍需决定正式版本。独立实例验证了 15 秒和 75 秒样例、原稿与结局保留、三角色产物和交接、重复提交、时长冲突、越权拒绝与按原设置继续。工作台走本地流程，旧 DeepSeek 接口行为由进程内模拟响应继续覆盖。[大纲扩写验收](scripts/check-outline-workflow.mjs)

### SCRIPT-05 AI 优化建议与版本对比

编剧和审阅按指定版本给出本地提案。建议包含原文、替换内容、原因和影响。可对照原始输入或任一其他版本。每次采用从建议的基准版本另存独立草稿，拒绝只记录决定。独立实例验证了 CRLF 和表情后的精确片段、同段对白在不同场次的隔离、重复和并发决定、越权拦截、空结果、交接记录和审计。原稿及已批准版本保持原样。本阶段使用本地规则核对动作、对白和格式。[优化建议验收](scripts/check-script-suggestions.mjs)

### SCRIPT-06 导演确认与分镜关联

分镜从当前获批版本生成。带镜头标注的剧本按指定顺序和时长创建镜头，其他剧本按场次生成。镜头和清单保存关联版本、场次及准确的原文范围，编辑镜头不会改变来源。独立实例验证了一句话九镜头共 60 秒、300 秒单场大纲拆分、并发提交去重、未审批及过期选版拒绝。切换正式版后，旧镜头和清单保持原样。旧项目的原清单、素材与预览哈希也通过迁移验证。[分镜关联验收](scripts/check-script-storyboard.mjs)

## 05 Asset Studio

| 顺序 | 蓝图条目 | 状态 |
|---|---|---|
| ASSET-01 | 角色与场景资产管理 | 已验收 |
| ASSET-02 | 外观、道具和风格基础模型 | 已验收 |
| ASSET-03 | 资产版本锁定 | 已验收 |
| ASSET-04 | 资产引用与影响范围 | 已验收 |

### ASSET-01 角色与场景资产管理

角色版本可记录外形、体型和识别特征，场景版本可记录布局、固定物体和光照。参考图能按版本标注角度。资产和审阅角色按当前正式剧本的场次提取需求并核对来源，需求清单会标识项目内已存在的同类资产。独立实例验证了去重、当前正式版校验、角色交接、越权拒绝和参考图归属。新版本保留已有资料和审批。生成需求不自动创建或批准资产。[资产需求与资料验收](scripts/check-asset-requirements.mjs)

### ASSET-02 外观、道具和风格基础模型

外观记录指定角色的服装、妆容、发型、配饰和装备。道具记录外形、比例、状态和初始持有人，画风记录色彩、线条、光照、写实程度和规范。资料和参考图角度随版本保存。独立实例验证了三类资料读写、持有人更换和清除、旧版本和既有审批保留，以及跨项目持有人、外观角色和参考图拒绝。[三类资产档案验收](scripts/check-asset-profiles.mjs)

### ASSET-03 资产版本锁定

资产页区分草稿、正式锁定和历史锁定版本。导演可以显式选回历史获批版本。回退不追加新审批，也不更改旧审批时间和参考图。数据库阻止对获批版本追加或移除资料与附件。独立实例验证了并发回退、重复提交、旧镜头精确绑定、旧清单和预览字节保留，以及历史审批的锁定。[资产版本锁定验收](scripts/check-asset-version-locks.mjs)

### ASSET-04 资产引用与影响范围

资产页显示当前和历史版本的镜头引用，导演可勾选具体镜头更新到当前正式资产版本。复合请求按目标版本和每个镜头的原绑定校验。归档隐藏资产并限制新增引用，既有版本、绑定、清单和预览仍可查看。独立实例验证了选中镜头以外的绑定不变、整批冲突回滚、并发重放去重、归档恢复和旧预览字节保留。导演工作室会提示镜头绑定变化后需要新清单。[引用、归档及恢复验收](scripts/check-asset-impacts.mjs)

## 06 导演台与无限画布

| 顺序 | 蓝图条目 | 状态 |
|---|---|---|
| SHOT-01 | 场次与镜头管理 | 已验收 |
| SHOT-02 | 一镜多资产绑定 | 已验收 |
| SHOT-03 | 人物站位和道具关系 | 已验收 |
| SHOT-04 | 基础剧情事件与状态快照 | 已验收 |
| SHOT-05 | Shot Manifest 编译 | 已验收 |
| SHOT-06 | 简易导演台与画布数据同步 | 已验收 |
| SHOT-07 | 规则检查与人工一致性审核 | 已实现，待整体验收 |

### SHOT-01 场次与镜头管理

导演台支持按版本和场次查找镜头，从当前正式剧本手动补镜，调整相同版本内的顺序，归档或恢复镜头。手动补镜和自动分镜各自保留原文来源。独立实例验证了顺序并发和过期校验、跨项目限制、归档后停止新增操作、恢复原有历史，以及原三镜头逐镜回归。[镜头管理验收](scripts/check-shot-management.mjs)

### SHOT-02 一镜多资产绑定

一个镜头可固定多角色及各自外观、一个主场景、多个道具及画风版本。导演可配置每条绑定的局部修改权限。项目默认画风固定到已批准版本，镜头指定画风后采用其自身绑定。独立实例验证了双角色及外观、引用冲突、默认继承及覆盖、画风切换和清除、镜头归档、持久化及旧清单保留。局部修改任务将在对应生成条目消费权限设置。[多资产绑定验收](scripts/check-shot-asset-bindings.mjs)

### SHOT-03 人物站位和道具关系

角色绑定可填写位置、景深层次、朝向、相对大小和动作。道具绑定可填写位置、状态和本镜持有角色。服务端与数据库共同校验持有人属于同一镜头修订。独立实例验证了双人站位、道具交接、越权和缺失持有人拒绝，以及修订前的清单和预览保持不变。[站位和道具关系验收](scripts/check-shot-blocking.mjs)

### SHOT-04 基础剧情事件与状态快照

导演可从当前正式剧本确认换装、道具持有人、人物位置、场景变化与备注。事件从所在场次起生效。同场按确认顺序，跨场按剧本顺序计算。快照绑定剧本版本、场次、参与的事件和校验值。独立实例验证了五类事件、在早期场次补录、并发重试、历史版本隔离、越权及未审批拒绝，以及旧快照不可覆盖。[剧情状态验收](scripts/check-world-state.mjs)

### SHOT-05 Shot Manifest 编译

新版清单固定镜头修订、原文范围、资产及约束、剧情快照、参考媒体哈希、图片或视频产出目标和局部修改权限。确定性序列化使相同输入复用清单。独立实例验证了参考原图字节、快照及修订外键、并发去重、参数和状态变化产生新清单，以及历史原样保留。旧数据迁移及生成任务额度回归通过。清单暂不绑定具体模型供应商。[生产清单验收](scripts/check-shot-manifest.mjs)

### SHOT-06 简易导演台与画布数据同步

专业画布正式接入 Toonflow v2.0.11 的 Dagre 自动排列实现，使用其对应版本的 Vue Flow 核心、背景和小地图组件。画布按正式剧本版本在 PostgreSQL 保存节点、连线和视口，镜头节点与简易导演台共用同一镜头 ID。独立实例验证了跨项目、跨版本访问隔离、乐观并发保护、历史归档、引用约束及原镜头和画布布局彼此独立。Edge 浏览器验证了拖拽、连线、便签、自动排列、重加载恢复、从节点打开同一镜头及未保存提示。生产构建保留许可文件。[画布验收脚本](scripts/check-director-canvas.mjs) · [上游排列源码](https://github.com/HBAI-Ltd/Toonflow-app/blob/0f6ecd9675e199f763c38fa6f2d638f5c40ef278/apps/web/src/pages/workspace/panels/canvas/arrangeCanvas.ts) · [MIT 许可证](public/licenses/Toonflow-MIT.txt)

### SHOT-07 规则检查与人工一致性审核

复核针对所选生产清单，核对原文和剧本版本、已审批的资产版本、锁定参考图、角色外观与剧情快照中的服装和道具归属。导演可记录人脸、造型、构图、动作连续性等人工问题。问题与对应清单关联，状态通过追加修订记录，过期页面提交冲突时需要重新加载。归档镜头保留历史复核并提供只读访问。类型检查和生产构建通过，运行联调按整体验收计划进行。[连续性验收脚本](scripts/check-shot-continuity.mjs)
