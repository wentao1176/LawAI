# 法律 AI 短剧工作流 Agent —— Windows 软件开发规格

> 版本：v0.1 / MVP 框架建设阶段  
> 用途：直接作为 Codex 的项目开发任务书（不是短剧创作提示词，也不是最终产品说明书）  
> 日期：2026-11-26  
> 项目代号：LegalDrama Studio（临时名称，可随时更改）

## 0. 给 Codex 的总指令

请基于本文档实现一个**实际可运行、可接入外部 AI 模型、能输出真实 AI 视频、全流程可视化的 Windows 桌面应用**。以完整工程实现为目标，不要只交付设计稿、静态页面、伪代码或调用示例。若仓库已有代码，先检查其结构和依赖，再在不破坏已有有效功能的前提下实施；若为空则初始化工程。

当前阶段的最高优先级是端到端闭环与可扩展性，不是追求电影级成片效果，也不是把某一种短剧创作方法固化成系统。用户将在后续提供详细的创作理念、人物风格、叙事策略和视频制作方法；这些应当能够通过提示词模板、策略模块、子智能体和工作流版本替换，不需要重写底层。

**必须遵守的约束：**

- 文本大模型、图像生成模型、视频生成模型均通过外部服务的 API Key 接入，由用户在软件内配置；初版不需要下载模型权重或部署本地推理服务器。未来仍可通过适配器支持本地服务。
- 不能将某个具体模型、厂商、创作方法、分镜数量、视频比例、角色数量或工作流节点顺序写死在业务核心中。
- 以 Windows 桌面端为第一交付目标，但核心引擎与 UI、操作系统、模型服务商解耦；预留 Web、移动端和远程服务部署方式。
- 必须具备两级独立输出：一级是完整短剧剧本，二级是真实生成的视频短剧。用户可以只运行一级，也能以已审核剧本或导入剧本启动二级。
- 主 Agent 能通过结构化任务调度调用多个子 Agent，记录每个 Agent 的输入、输出、调用模型、执行状态和工件；不是只在界面上写多个 Agent 名字。
- 不允许把模拟素材、静态图片拼接或本地占位动画冒充真实 AI 生成视频。Mock 模式可以且必须存在，但要明确标注来源并与真实模式隔离。
- 首版优先实现可靠的完整纵向切片，然后逐步扩充能力。每个阶段完成后都运行测试并提交可复现的操作说明。禁止用 TODO 替代必需能力。

## 1. 产品目标与范围

### 1.1 核心输入与输出

| 对象 | 内容 |
|---|---|
| 输入 | 法学案例原文、用户备注、创作策略（后续提供）、项目参数 |
| 一级输出 | 剧本正文、人物档案、场景与剧情结构、对白、法律事实核对报告、结构化 Script JSON |
| 二级输出 | AI 生成角色参考图、分镜图、逐镜头视频、字幕、声音（依所选模式）、最终 MP4、生成记录 |
| 可视化过程 | 工作流图、主/子 Agent 活动、状态、输入输出、进度、素材预览、耗时与费用信息 |

首版输入支持直接粘贴文本和导入 UTF-8 TXT/MD；可扩展 DOCX/PDF 导入器，PDF 扫描件 OCR 不作为 MVP 阻塞项。首版提供中文 UI，核心数据结构与路径标识使用英文，正文与用户输入保留原语言。

### 1.2 MVP 验收场景

用户输入一则虚构的合同纠纷案例，配置可用的文本、图像、视频 API Key（可共享同一个服务商账户，也可各自独立），点击生成剧本，审核后生成约 15–30 秒短剧（建议 3 个镜头，每镜头目标 5–8 秒，实际以模型能力为准）。软件调用真实外部 API 获取至少一张人物或分镜图以及每个启用镜头的真实视频文件，下载到本地，利用 FFmpeg 合成带字幕、可播放的 MP4，整个过程中可查看任务与素材。

默认提供一种低成本测试预设（例如 2–3 镜头、较低的受支持分辨率）；时长、镜头数和生成质量均可调整。目标不是固定值，也不保证所有供应商都支持同一组参数。无配音时可交付有字幕的短剧，原生视频音频或外部配音作为明确可选的音轨策略，不用模拟音频冒充成品。

### 1.3 本阶段不强制实现

商业化订阅、多人实时协作、复杂时间线剪辑器、自训练模型、完整法律知识库、移动端成品、无限制自主规划、全自动发布平台、角色一致性完美保证、专业级口型同步。可以预留相应接口，但不应因这些功能推迟 MVP 闭环。

## 2. 总体技术架构

推荐采用 TypeScript 为主的 monorepo。Windows 首版采用 Electron + React + TypeScript；独立 Node.js 服务承载工作流、API 调用、任务持久化与媒体处理。这里是初始选型，不是未来产品的硬性框架约束。

```mermaid
flowchart TB
    D[Windows Electron + React] --> C[统一客户端 SDK]
    W[未来 Web 客户端] -.-> C
    M[未来 iOS / Android 客户端] -.-> C
    C --> A[Application API / HTTP + SSE]
    A --> O[Workflow Engine / 主 Agent]
    O --> R[Agent Registry / Tool Registry]
    R --> G[模型能力网关]
    G --> T[文本 API Adapter]
    G --> I[图像 API Adapter]
    G --> V[视频 API Adapter]
    G -.-> AU[音频 / TTS Adapter]
    O --> Q[持久化任务队列]
    O --> S[项目与工件仓储]
    Q --> F[Media Pipeline / FFmpeg]
    S --> DB[(SQLite / 本地素材)]
    G --> K[SecretStore 接口]
```

| 层 | 推荐实现 | 可替换边界 |
|---|---|---|
| Desktop Shell | Electron 主进程 + 受限 preload，electron-builder 打包 Windows x64 NSIS | 未来 Tauri 或其它桌面壳 |
| UI | React、Vite、TypeScript、React Flow（节点图）、状态管理轻量库 | 任意 Web UI 或移动 UI |
| Application API | Node.js + Fastify 或同等轻量 HTTP 服务，JSON API + SSE | 独立部署、其它语言实现 |
| Workflow / Agents | 独立 TS domain + application 包，注册式 DAG 引擎，显式任务状态 | 后续 LangGraph 等编排框架或远程 worker |
| Persistence | SQLite + migration + repository interfaces | PostgreSQL / 云数据库 |
| Media | FFmpeg、ffprobe，通过受控子进程调用 | 云剪辑服务、其它渲染引擎 |
| Model integration | Provider adapter registry + capability discovery + HTTP client | 任意厂商或自建 HTTP 服务 |
| Validation | Zod 或 JSON Schema，协议版本化 | 兼容跨语言客户端 |

核心包禁止依赖 Electron、React、浏览器 DOM 或直接引用具体模型 SDK。SQLite、FFmpeg、HTTP、文件系统和密钥实现放在基础设施包，核心通过端口调用。首版可采用 Electron utility process 启动本地 Node 服务，服务仅绑定 127.0.0.1 随机端口，通过受限 IPC 获取连接信息和随机会话凭据；开发时支持 CLI 独立启动。Windows 密钥存储通过桌面主进程代理实现，独立服务模式可注入另一种 SecretStore。若打包选型导致原生依赖问题，可更换 SQLite 驱动或进程启动实现，不能改变领域接口。

不得把浏览器端的 localStorage 当作业务数据库，不得把 API Key 暴露给渲染器业务代码或通过 SSE 推送。

## 3. 两级工作流与执行策略

### 3.1 默认流程图（数据驱动，不硬编码）

```mermaid
flowchart TD
    IN[案例输入 / 导入] --> P[案例解析 Agent]
    P --> L[法律事实与争点 Agent]
    L --> D[导演 / 叙事策划 Agent]
    D --> C[人物设计 Agent]
    D --> S[剧情编排 Agent]
    C --> W[编剧 Agent]
    S --> W
    W --> R[法律与剧本审查 Agent]
    R --> H{一级剧本审核}
    H -->|修改| W
    H -->|通过| O1[一级输出: 剧本 + JSON]
    O1 --> B[分镜 Agent]
    B --> I[视觉 / 角色参考图 Agent]
    I --> J[镜头关键帧 Agent]
    J --> V[视频生成 Agent]
    B --> A[字幕与音频规划]
    V --> Q[镜头技术检查]
    Q --> E[媒体合成节点]
    A --> E
    E --> F[最终技术检查]
    F --> O2[二级输出: MP4 + 素材]
```

图中角色是逻辑职责，不代表必须每个节点消耗一次 LLM 调用。允许一个 Agent 多步骤完成，也允许不同 Agent 使用同一模型。FFmpeg、下载、检查等确定性步骤是工具或执行器，不需要用大模型模拟。

默认使用受控 DAG + 主 Agent 调度，而不是让 LLM 无限制自行决定执行顺序。主 Agent 可调用 `delegate(agentId, inputRefs, options)`、`inspectArtifact()`、`requestReview()`、`proposeRetry()` 等注册工具。动态计划仅在允许节点类型、权限、预算、依赖满足后提交引擎；审核循环通过有界修订任务实现，不能在普通 DAG 内形成无限循环。默认两次自动修订后交给用户决定；所有付费调用经过统一网关与预算检查。

### 3.2 两级输出可独立运行

- 只生成剧本：在 Script Approved 前后按用户操作结束，输出 MD、JSON，可在软件内编辑。无需图像、视频 Key。
- 剧本到视频：从已有或导入的结构化剧本启动；人工写的纯文本剧本可先通过转换节点生成 Script JSON 并审核。无需重复案例解析。
- 全流程：默认在剧本审核处暂停，用户可选择快速模式跳过人工审核（仅在规则检查通过、配置允许时）。费用额度及外部生成仍需事先授权。
- 断点继续：失败后恢复指定节点及必要的下游节点，不强制全量重跑。节点结果以版本和输入指纹关联，编辑角色或剧本后标记受影响工件为 stale，而不是删除旧作品。

## 4. Agent 角色及 I/O 契约

| Agent / 节点 | 输入 | 结构化输出 | 主要能力 |
|---|---|---|---|
| CaseParser | 案例文本、来源信息 | CaseFacts：事实、时间线、人物、原文证据位置、未知事项 | 文本 |
| LegalAnalyst | CaseFacts、适用地区与时间 | LegalAnalysis：争点、当事人主张、裁判结果、法条引用及核验状态 | 文本；未来法律检索 |
| Director | 案例事实、创作策略、目标受众与时长 | CreativePlan：叙事方向、节奏、风格、改编边界 | 文本 |
| CharacterDesigner | 事实、创作计划 | CharacterBible：固定角色 ID、外观、服装、声音、性格、参考图需求 | 文本 |
| PlotPlanner | 事实、创作计划 | PlotOutline：剧情节拍、冲突、转折、结局、事实映射 | 文本 |
| Screenwriter | 人物、剧情、法律分析 | ScriptDocument：场次、对白、动作、旁白、估计时长 | 文本 |
| LegalReviewer | 剧本、原始事实、法律分析 | ReviewReport：问题、严重程度、原文依据、修改建议 | 文本 + 规则 |
| StoryboardArtist | 已审核剧本、人物档案 | ShotPlan：镜头列表、景别、运镜、动作、目标时长、对白 | 文本 |
| VisualDesigner | 人物、风格、分镜 | ReferenceAssets：人物参考图、场景图及对应提示词 | 图像 |
| KeyframeDesigner | Shot、角色参考图、场景图 | 首帧/尾帧资产、视觉提示词 | 图像（尾帧可选） |
| VideoDirector | Shot、关键帧、视频能力描述 | VideoJob + 下载的视频工件、实际时长 | 视频 |
| AudioPlanner | 剧本、分镜、时间信息 | 字幕文本、配音片段计划、音轨策略 | 文本 / 可选 TTS |
| MediaComposer | 视频工件、字幕、音轨、剪辑参数 | MP4、SRT、合成清单 | FFmpeg |
| TechnicalReviewer | 视频、合成目标 | 真实可播放性、流信息、时长、分辨率、字幕检查 | ffprobe + 规则 |

每个 Agent 通过统一 `AgentExecutor` 接口运行，注册时声明输入/输出 schema、允许工具、能力需求、模板版本及超时预算。不得用自由文本传递所有中间状态；结构化 JSON 必须校验。无法通过校验时可有限修复，再失败则展示错误及脱敏原始响应。

用户未来提供创作理念时，通过 `CreativePolicy`、提示词模板、导演策略和工作流定义升级，不修改任务引擎。预留 Agent 可配置启用、禁用、替换，模型级、角色级参数覆盖和团队组合模板。初版不提供任意 JavaScript 插件在线安装或执行。

## 5. 模型 API Key 接入系统（核心）

### 5.1 模型中心 UI

支持多个服务商、多个模型、多组密钥。每个配置包含：

| 字段 | 要求 |
|---|---|
| 配置名称 / ID | 用户命名，稳定 ID |
| 模型能力 | text、image、video；预留 tts、asr、embedding 等 |
| Provider / Adapter | OpenAI-compatible、DashScope 等；注册表可扩展 |
| Base URL / Region | 用户可编辑；有官方默认值时提供预设，域名与区域不绑定到核心 |
| API Key | 密码输入、保存后仅显示尾号、可更新和删除，数据库仅记录 secretRef |
| Model ID | 用户填写或从可用模型列表选择，不依赖代码重新发布 |
| 请求参数 | 超时、重试上限、并发、支持的生成尺寸/时长等，扩展参数需 schema |
| 费用信息 | 可选单价、单位、币种、预算；未知明确显示未知 |
| 能力与测试 | 文本生成、文生图、参考图、文生视频、图生视频、音频等；支持性有验证状态 |

提供「新增配置」「保存」「测试连接」「设为默认」「绑定到 Agent」「修改」「禁用」「删除」等操作。文本、图像、视频分别选择默认配置，Agent 和单次运行可覆盖；正在运行的任务记录模型配置版本，防止修改设置使历史结果不可追溯。

测试连接与付费试生成分离：优先走供应商支持的非生成接口；不支持探测时提示需进行小样本调用并取得确认，不宣称 Key 有效即代表所有模型可用。模型订阅、网页会员与 API 权限是不同事项，软件不代用户开通模型服务。

### 5.2 适配器协议与实现

```ts
// 示例契约：实际项目可拆为更细接口，但保留统一语义。
type Capability = 'text.generate' | 'image.generate' | 'image.edit' |
  'video.t2v' | 'video.i2v' | 'video.reference' | 'audio.tts' | 'audio.asr';

type ModelRef = { providerId: string; profileId: string; modelId: string };
type AssetRef = { artifactId: string; mimeType: string; sha256: string };
type JobState = 'submitted' | 'queued' | 'running' | 'succeeded' |
  'failed' | 'cancelled' | 'unknown';

interface CallContext {
  runId: string; nodeId: string; requestId: string;
  signal: AbortSignal; model: ModelRef;
}
interface JobHandle {
  providerJobId: string; submittedAt: string;
  pollAfterMs?: number; expiresAt?: string;
}
interface JobStatus {
  state: JobState; progress?: number;
  outputs?: RemoteOutput[]; error?: NormalizedError;
  usage?: UsageRecord; nextPollAfterMs?: number;
}
interface TextAdapter {
  generate(req: TextRequest, ctx: CallContext): Promise<TextResult>;
}
interface ImageAdapter {
  submit(req: ImageRequest, ctx: CallContext): Promise<JobHandle | ImageResult>;
  poll?(job: JobHandle, ctx: CallContext): Promise<JobStatus>;
}
interface VideoAdapter {
  submit(req: VideoRequest, ctx: CallContext): Promise<JobHandle | VideoResult>;
  poll?(job: JobHandle, ctx: CallContext): Promise<JobStatus>;
  cancel?(job: JobHandle, ctx: CallContext): Promise<void>;
}
interface SecretStore {
  put(secretRef: string, secret: string): Promise<void>;
  get(secretRef: string): Promise<string | undefined>;
  delete(secretRef: string): Promise<void>;
}
```

`TextRequest` 等未展开类型由 Codex 在 shared contracts 实现：文本支持 messages、JSON schema/结构化输出、模型参数；图像支持 prompt、参考资产、尺寸、数量、seed（可选）；视频支持 prompt、首帧、尾帧、参考素材、时长、比例、分辨率、是否生成音频（可选）。模型能力以 descriptor 表示：支持的参数范围、输入媒体形式、任务模式、取消能力、费用单位。`RemoteOutput` 允许 HTTPS URL、base64、流式文件等由适配器规范化；`NormalizedError` 包含分类、是否可重试、供应商错误码及脱敏信息。

**关键：不同厂商的视频 API 并不统一。** 不能假设只修改 Base URL 和 Key 就兼容任何视频模型。新增厂商应通过 Adapter 实现请求构造、鉴权、任务提交、轮询、结果解析、素材上传及错误转换，而不改工作流节点。对常见 JSON HTTP 协议可增加可配置映射适配器（请求模板、响应字段映射、状态映射），禁止 eval 或任意脚本；复杂协议继续采用专用适配器。MVP 不要求实现万能 API 接入编辑器。

### 5.3 MVP 必须真实实现的适配器

1. 文本：至少一个 OpenAI-compatible Chat Completions 适配器，Base URL、Key、Model ID 均可配置；明确不同供应商结构化输出能力差异。提供普通 JSON 输出与校验降级路径。
2. 图像：至少一个真实文生图适配器，例如百炼千问图像 OpenAI-compatible Images 或其原生协议；优先支持参考图输入，若供应商不支持则记录能力限制。不能直接假设图生图协议和 OpenAI 原生 multipart 一致。
3. 视频：至少一个真实文生视频及/或图生视频适配器，推荐先实现百炼 DashScope 万相图生视频，最好同时提供文生视频回退。必须按具体模型官方协议实现提交和结果查询，获取真实 MP4；模型 ID 与 Endpoint 允许用户填写。
4. Mock：为各能力实现独立 fixture provider，供离线测试，结果资产与界面显式标注 `mock`，真实模式禁止隐式回退到 Mock。

百炼仅是推荐用于打通链路的首个真实适配器，不代表用户已经选定厂商。其他模型/平台如 DeepSeek、OpenAI、兼容网关、其他视频生成平台后续按实际接口添加，不预先承诺兼容。若某个 Key/区域不可用，提供错误提示、切换模型能力相同的配置或更换适配器；不绕过供应商地域限制或内容审核。

具体请求字段、模型可用性、异步任务有效期与计费规则必须在实现时查阅目标供应商文档并记录在 `docs/providers/`。禁止编造可用的 model ID、API 路由或视频 URL。

### 5.4 API Key 安全与网络边界

- Key 仅由 SecretStore 解密，Windows 实现使用 Electron safeStorage/系统密钥能力（按实际固定版本的 API 实现），不可用时提示用户，不得静默退化为明文持久化。保护静态存储不等同于防范同一系统账户下的恶意程序。
- 仅主进程的受控密钥入口及后台调用路径可处理明文，输入时短暂存在设置表单；保存后清空。日志、崩溃报告、错误响应、项目包、备份与导出不得含 Key、Authorization、签名 URL 或完整敏感案例内容。
- API 通过 TLS 调用，校验证书；自定义 Endpoint 默认 HTTPS，本地 HTTP 仅显式开启开发选项。用户明确配置的本地服务与远程结果下载要区别处理。
- 下载器校验响应 MIME、实际媒体类型、大小与重定向，限制非预期私网地址、文件协议和路径穿越；远程媒体 URL 不能任意携带模型鉴权头。需要上传参考图时由适配器支持的上传接口/用户配置的对象存储完成，不依赖免费公开图床。
- 真实案例可能含姓名、地址、身份证号等，默认提供本地脱敏预览；明确哪些文本、图片、音频将传给哪个外部 API，用户确认后才发送。只传必需数据。

## 6. 工作流引擎、任务队列和容错

### 6.1 可版本化的工作流定义

工作流从 JSON/YAML 读取，经 schema 校验后注册；UI 节点图从真实定义和运行数据构建，不单独绘制一张静态图。定义节点类型、执行器 ID、依赖、输入映射、模型绑定、预算、审核门、条件、可恢复策略、输出 schema 版本。首版提供预置工作流、只读运行视图和有限配置编辑（启用可选节点、参数、模型、模板）；完整拖拽编排器在后续版本实现。若实现拖拽，保存时必须校验真实拓扑。

```yaml
id: legal-drama-default
version: 1
nodes:
  - id: parse
    executor: agent.case-parser
    inputs: { case: '$project.caseText' }
    modelBinding: text.default
  - id: legal
    executor: agent.legal-analysis
    dependsOn: [parse]
    inputs: { facts: '$nodes.parse.outputs.facts' }
    modelBinding: text.default
  - id: script-review-gate
    executor: human.review
    dependsOn: [script-review] # 其余节点省略；这是格式示例，不是可执行完整定义
  - id: shots
    executor: agent.storyboard
    dependsOn: [script-review-gate]
    modelBinding: text.default
```

运行前冻结 WorkflowVersion、TemplateVersion、CreativePolicyVersion、模型引用和业务参数。校验缺失依赖、循环、端口 schema、能力不匹配和无权限节点。镜头批量执行使用 map/fan-out 与 join 机制，逐镜头独立状态，不把所有视频捆绑成一次无法恢复的调用。

### 6.2 状态机

`RunState`: created → queued → running → waiting_review / paused / cancel_requested → succeeded / failed / cancelled / completed_with_errors（支持等待状态返回 running）。

`NodeState`: pending / ready / queued / running / waiting_provider / waiting_review / succeeded / failed / skipped / stale / cancelled / unknown_submission。

`AttemptState`: prepared / submitting / submitted / polling / downloading / validating / succeeded / failed / unknown_submission / cancelled。

状态转换由引擎统一校验和写库，不能由 UI 任意修改。每次节点重试产生新的 attempt；有供应商任务 ID 时优先恢复原任务查询而不是重新付费提交。

### 6.3 视频异步调用要求

```mermaid
sequenceDiagram
    participant E as Workflow Engine
    participant DB as SQLite
    participant P as Video API
    participant A as Artifact Store
    E->>DB: 保存请求意图、预算预留、requestId
    E->>P: 提交生成任务
    P-->>E: providerJobId
    E->>DB: 持久化任务 ID 和状态
    loop 按策略轮询，可断点恢复
        E->>P: 查询任务
        P-->>E: 状态 / 输出 URL
        E->>DB: 更新状态并发布事件
    end
    E->>A: 下载真实媒体到临时文件
    E->>A: 校验并原子重命名
    E->>DB: 注册工件与结算记录
```

- 网络瞬断、429、可重试 5xx：指数退避加抖动，遵循 Retry-After；轮询与下载分别超时。鉴权失败、内容审核失败、不支持的模型参数不能无脑重试。
- 提交超时且无法确认远端是否受理时，标为 unknown_submission，优先通过供应商幂等键/查询能力核对。供应商不支持幂等时禁止自动重复提交，提示用户可能已经产生费用。
- 程序重启后读取未完成任务，恢复轮询或下载。外部任务可能已失效或已收费，必须显示真实状态。任务 ID 和媒体 URL 的有效期由适配器提供；生成成功后立即下载，不长期依赖临时 URL。
- 取消是尽力而为：支持远端取消则调用，不支持则停止后续步骤并提示远端任务可能继续计费；保留已完成素材及取消原因。暂停仅停止新调度，已提交任务可继续轮询以防丢失输出。
- 默认视频并发 1–2，图像并发 2，文本并发 2–3（可配置）；限制按 provider/account/profile 实施，后续可替换共享队列。CPU 媒体处理独立限流。避免进程退出时留下无法归属的 FFmpeg 子进程。

### 6.4 事件、日志和进度

每个运行事件包含 eventId（单调序列）、timestamp、projectId、runId、nodeId、attemptId、type、state、message、artifactIds、progress?、usage?。事务内保存任务状态和事件；SSE 支持按 lastEventId 重连补发，UI 通过查询接口校正状态。提供 Agent 摘要、提示词（按权限展示）、工具调用、输入/输出及错误信息，而不是要求供应商输出隐藏推理过程。

无供应商进度时显示「已提交/正在生成，进度未知」，总进度可显示已完成镜头数与节点数；不要以假百分比或动画冒充供应商进度。

## 7. 数据结构与素材管理

### 7.1 领域对象

所有核心对象拥有稳定 ID、schemaVersion、createdAt、updatedAt；业务引用使用 ID，不依赖绝对磁盘路径。时间统一采用 UTC ISO 8601，UI 转为本地时区；视频时长使用整数毫秒，费用采用十进制定点值及币种。主键可用 UUID。

| 实体 | 关键字段 |
|---|---|
| Project | id, title, locale, caseSourceId, settings, activeScriptId, policyId |
| CaseSource | text, sourceType, sourceMetadata, anonymizedText, checksum |
| CaseFacts | facts[], evidenceRefs[], chronology[], unknowns[] |
| CreativePolicy | id, version, audience, narrativeRules, visualRules, legalConstraints, extraConfig |
| Character | id, role, description, appearance, costume, voiceProfile, referenceArtifactIds[] |
| ScriptDocument | id, version, characters[], scenes[], factMappings[], reviewStatus, estimatedDurationMs |
| Scene | id, order, location, timeOfDay, action, dialogue[], factRefs[], dramatizedElements[] |
| Shot | id, sceneId, order, durationMs, characterIds[], camera, action, visualPrompt, referenceAssetIds[], audioPlan |
| WorkflowDefinition | id, version, nodes[], edges[], requiredCapabilities[], schemaVersion |
| Run / NodeRun / Attempt | workflowSnapshot, inputs, outputs, status, progress, providerJobId, error, timestamps |
| Artifact | id, kind, origin, relativePath, mimeType, sizeBytes, sha256, metadata, parentArtifactIds, runId, nodeId |
| ModelProfile | adapterId, modelId, baseUrl, secretRef, capabilityConfig, revision, limits |
| UsageRecord | requestId, providerJobId, tokens, images, generatedSeconds, cost, currency, estimationStatus |
| ReviewReport | issues[], sourceRefs[], severity, reviewStatus, reviewer, reviewedAt |
| Timeline | tracks[], clips[], in/out points, subtitle cues, transition definitions |

`origin` 至少区分 `real_provider`、`mock`、`user_import`、`local_composition`；视频成品的 provenance 必须能追溯每段镜头来源。剧本、角色、分镜、素材分别版本化，旧版本保留。定义 schema migration，旧项目导入失败时给出明确错误或升级工具。

### 7.2 示例：结构化剧本

```json
{
  "schemaVersion": 1,
  "title": "一张没有兑现的借条",
  "language": "zh-CN",
  "characters": [
    {"id": "c1", "name": "陈某", "role": "出借人"},
    {"id": "c2", "name": "林某", "role": "借款人"}
  ],
  "scenes": [
    {
      "id": "s1",
      "location": "咖啡馆",
      "action": "两人就逾期未还的借款进行沟通",
      "dialogue": [{"speakerId": "c1", "text": "约定的还款时间已经到了。"}],
      "factRefs": ["fact-001"],
      "dramatizedElements": ["咖啡馆场景及对白为虚构改编"]
    }
  ],
  "reviewStatus": "draft"
}
```

示例仅展示契约，不代表真实案例事实或固定创作风格。实际 schema 需扩展字段并提供校验、默认值及版本规则。Markdown 剧本由结构化对象渲染，用户编辑后需显式保存新版本；不能让 Markdown 和 JSON 无提示地出现不同步。编辑器可采用结构化表单 + 文本预览，纯文本导入走重新解析与审核。

### 7.3 本地存储结构

应用默认目录使用 Electron `app.getPath('userData')` 下的数据目录，可设置项目素材根目录（支持 Windows 中文路径和空格），不在安装目录写入用户数据。

```text
LegalDramaStudio/
  database.sqlite
  secrets/                       # 仅加密数据，单独管理权限，不进入项目包
  projects/<project-id>/
    source/
    scripts/<version>/script.json
    scripts/<version>/script.md
    characters/
    storyboards/
    assets/images/
    assets/videos/
    assets/audio/
    exports/<run-id>/final.mp4
    exports/<run-id>/subtitles.srt
    exports/<run-id>/manifest.json
    temp/
  logs/                          # 脱敏，支持轮转与清理
```

SQLite 保存元数据与执行状态，不直接存储大视频 BLOB。素材仓储通过 `ArtifactStore` 支持 put/read/openStream/list/remove；先写临时文件、校验 hash、原子移动并事务注册，支持重启后垃圾回收和孤儿文件修复。项目可导出为 ZIP（manifest + 项目版本 + 可选择素材），不包含密钥；导入校验大小、路径和 manifest 版本，防止 Zip Slip。删除素材需检查引用关系，支持用户查看磁盘占用与按项目清理。

## 8. 视频制作、角色一致性与媒体合成

### 8.1 从剧本到真实视频

1. 基于剧本时长和所选模型的实际能力拆分镜头。每个 Shot 记录镜头语言、角色 ID、场景、动作、光线、对白、音轨与期望时长。
2. 人物参考资产先生成再复用。视觉提示词由 `CharacterBible + StyleProfile + Shot` 组合，避免角色外貌每次从零随机生成。允许用户上传、替换、锁定角色参考图。
3. 生成镜头首帧（支持时可加入尾帧或其他参考），支持预览和重新生成；图像适配器没有参考能力时明确提示一致性可能下降。
4. 视频模型优先用图生视频/参考生视频；若用户配置的模型仅支持文生视频，保留角色描述并展示降级。模型参数根据 capability descriptor 动态校验。
5. 单镜头视频保存后使用 ffprobe 验证容器、视频流、时长和分辨率；失败保留诊断数据并允许重试。所有启用镜头通过后才能合成，用户可以显式跳过失败镜头并得到标注为不完整的输出，不能默默以图片替代。
6. 用户可按镜头预览、重生成、选择多个候选版本、锁定已满意素材。新版本不覆盖旧文件，确认后使下游合成失效并重新执行。

角色一致性首版以参考资产复用和提示词约束实现，不保证跨镜头完美一致；未来支持多参考图、角色 LoRA、首尾帧连续、视觉模型评分与自动回修，通过新增能力和节点实现。

### 8.2 音频与字幕

音轨策略为可选择的 `silent_subtitles`（首版必需）、`native_video_audio`（供应商支持时）、`tts_narration` / `tts_dialogue`（预留，若实现须使用真实 TTS API）。若仅支持字幕，在项目与成品信息中明确显示无配音；不得承诺自动口型同步。未来音频服务也通过 API Key 和独立 Adapter 接入，提供声音配置、时序对齐、背景音乐、音量混合等扩展。

字幕由剧本和分镜规划，合成时根据真实镜头时长生成 SRT 时间轴，估计时序要显式标明；若有 ASR 后续可校准。支持软字幕文件导出和可选烧录字幕，默认提供可正确显示简体中文的字体策略（使用可授权字体或用户系统字体，不直接打包无授权字体）。

### 8.3 FFmpeg 本地合成

FFmpeg/ffprobe 通过参数数组启动，不将用户输入拼成 shell 字符串；处理 Windows 路径转义，限制子进程时长并获取进度。可由程序检测系统安装路径，或随安装包分发经过授权审查的构建，附许可证与对应合规材料。需在打包后验证二进制可执行。

- 对镜头统一宽高、帧率、像素格式、音频采样率，避免拉伸画面，按项目配置裁剪或补边。
- 默认输出 MP4，优先 H.264 + yuv420p，若带音轨则 AAC（编码器可用性与分发合规需确认）。使用 `ffprobe` 获取实际媒体属性；无音轨镜头在混合模式按需补静音轨。
- 使用规范化后的片段与时间轴进行拼接、字幕烧录、音频混合，提供 `faststart` 等常见播放兼容设置；输出分辨率和 FPS 可配置，不强制把低清源素材冒充高清。
- 合成过程记录输入文件、镜头顺序、参数与版本；保存最终视频、SRT、manifest、必要的日志及封面（可选）。输出通过 ffprobe 检验并在 UI 内实际播放。

## 9. Windows 软件界面与过程可视化

UI 以专业内容制作工作台为定位，布局清晰、可调整大小，默认中文，兼顾高 DPI。不要只实现聊天窗口，也不要只画一个流程图。桌面页面与核心 SDK 分离，后续 Web 端可复用部分组件。

```text
┌───────────────────────────────────────────────────────────────┐
│ LegalDrama Studio   项目名称    模式/预算    保存   模型设置  │
├──────────────┬────────────────────────────┬───────────────────┤
│ 项目导航     │ 工作流画布 / 当前编辑器    │ 节点详情          │
│  案例输入    │ [案例] → [法律解析]        │ 子 Agent 名称     │
│  剧本        │             ↓              │ 输入 / 输出       │
│  人物        │ [人物] ↘ [编剧] → [审核]   │ 任务 ID / 进度    │
│  分镜        │ [剧情] ↗       ↓           │ 模型 / 耗时       │
│  素材库      │ [生图] → [视频] → [合成]   │ 费用 / 错误       │
│  成片        │                            │ 重试 / 预览       │
├──────────────┴────────────────────────────┴───────────────────┤
│ 实时任务日志 | 镜头任务队列 | API 用量与费用 | 已完成/总数     │
└───────────────────────────────────────────────────────────────┘
```

| 页面 | 最低功能 |
|---|---|
| 项目首页 | 新建、打开、搜索、复制、删除、导入导出，最近项目 |
| 案例与策略 | 原文编辑、脱敏预览、目标受众、语言、创作要求、时长、比例 |
| 工作流画布 | 真实 DAG、节点颜色/文字状态、边、运行/暂停/取消、节点定位、审核等待 |
| Agent 管理 | Agent 列表、角色说明、模板编辑及版本、模型配置、可选节点开关 |
| 剧本工作台 | 分场与对白编辑、事实/法律审查侧栏、版本对比、审核通过、导出 |
| 人物与分镜 | 人物卡、参考图、分镜排序、镜头提示词、预览、锁定和重生成 |
| 素材库 | 图片/视频/音频缩略图、筛选、来源、打开目录、导入和引用关系 |
| 视频成片 | 播放器、镜头列表、合成参数、字幕选项、导出和打开文件 |
| 模型中心 | 多厂商、多 Key 配置、测试、能力检查、默认模型、角色绑定 |
| 任务与用量 | 并发队列、失败详情、实时事件、可恢复任务、估算/实际费用 |
| 设置 | 存储目录、网络、FFmpeg 检查、默认工作流、主题、诊断信息 |

工作流画布节点采用图标与文字共同表示状态，不仅依赖颜色。点击节点展示结构化 I/O、已脱敏 API 错误、生成资产及调用历史；各镜头展示自己的状态、候选视频及重试入口。首版可使用侧栏 + 可缩放画布 + 底部任务面板，节点编辑先使用表单，完整可视化拖拽编排后续再做。所有按钮必须连接真实业务逻辑，不得有假成功提示或装饰性不可用按钮。

## 10. 客户端与后台 API 边界（为移动端保留）

所有页面通过 `ApplicationClient`（共享 TypeScript SDK）调用后台 API，而不是直接访问 SQLite、FFmpeg 或服务商 API。独立 HTTP 服务提供可版本化接口，返回统一错误体；默认 `/api/v1`，分页、schema 与 OpenAPI 文档同步。素材预览走授权资源接口或范围请求，不能将后台任意路径提供给渲染器。

| 方法 / 路径（均在 /api/v1 下） | 用途 |
|---|---|
| GET /health | 后台健康检查、数据库和 FFmpeg 能力 |
| GET/POST /projects | 项目列表、创建 |
| GET/PATCH/DELETE /projects/:id | 项目详情、设置、删除 |
| POST /projects/:id/case-sources | 导入文本案例 |
| GET/POST /workflows | 工作流定义列表、注册版本 |
| GET/PATCH /agents/:id | Agent 配置与版本 |
| GET/POST /model-profiles | 模型配置列表、新增（密钥输入走受限入口） |
| PATCH/DELETE /model-profiles/:id | 模型修改、删除 |
| POST /model-profiles/:id/test | 连接或确认后的试生成 |
| POST /projects/:id/runs | 开始 script_only / video_only / full run |
| GET /runs/:id | 当前快照、节点与状态 |
| GET /runs/:id/events | SSE 事件与断线重连 |
| POST /runs/:id/pause / resume / cancel | 运行控制（各自独立路由） |
| POST /runs/:id/nodes/:nodeId/retry | 节点重试与下游失效策略 |
| POST /runs/:id/reviews | 人工审核决策 |
| GET/POST /projects/:id/scripts | 剧本列表、导入或编辑为新版本 |
| GET/POST /projects/:id/artifacts | 工件列表、上传 |
| GET /artifacts/:id/content | 授权媒体流、支持 Range |
| GET /runs/:id/usage | 用量、费用、预留与预算 |
| POST /projects/:id/exports | 导出项目、剧本或成品 |

创建运行的请求示例：

```json
{
  "mode": "full",
  "workflowId": "legal-drama-default",
  "workflowVersion": 1,
  "creativePolicyId": "default-policy",
  "modelBindings": {"text": "profile-text", "image": "profile-image", "video": "profile-video"},
  "settings": {"aspectRatio": "9:16", "targetDurationMs": 20000, "reviewBeforeVideo": true},
  "budget": {"currency": "CNY", "maxAmount": "10.00", "maxVideoJobs": 4}
}
```

金额是示例配置，不是实际 API 报价。创建运行只返回 runId 和状态，不等待整个视频生成完成；后续用事件和查询接口获得结果。采用请求幂等 ID、输入校验、统一错误格式。客户端不得获得明文 Key。桌面端以 preload 受限 IPC 保存密钥，远程部署模式另行实现管理员鉴权下的密钥配置入口。接口命名可调整，但要保持功能等价、生成文档和客户端兼容性。

### 10.1 本地与未来远程模式

| 场景 | 设计 |
|---|---|
| Local desktop（本期） | 本机服务 + SQLite + 本地工件 + 系统加密密钥；无需公网服务器 |
| Standalone server（预留） | 同一核心服务独立启动；认证、TLS、用户隔离、远程密钥、PostgreSQL、对象存储、worker 队列需另行实现 |
| Web 客户端（预留） | 浏览器复用 API SDK 与 React UI 的适用部分，媒体由 HTTP 传输 |
| iOS/Android（预留） | 可采用 React Native、Flutter 或原生 UI，调用远程 API；不要求手机承担 FFmpeg 和长时模型任务 |
| 分布式执行（预留） | QueuePort/WorkerPort、租约、心跳、幂等工件与任务事件；模型或媒体任务可迁至专门 worker |

本期不把 127.0.0.1 服务暴露到公网；远程功能必须在认证授权、多租户隔离和网络安全落实后启用。移动端接入不是简单打包 Electron；其可行性来自核心服务与版本化 API 的独立性。平台相关能力抽象为 `SecretStore`、`ArtifactStore`、`ProcessRunner`、`QueuePort`、`Repository`、`FilePicker`、`NotificationPort`，由不同部署实现。无需提前为所有未来场景开发一套复杂微服务。

## 11. 费用、权限与法律内容质量

### 11.1 成本控制

支持项目/运行级预算、镜头数上限、付费生成次数上限、并发、用户主动确认（可配置阈值）。预算检查在调用前事务化预留，结束后根据供应商用量结算；重试计入预算。供应商无法报告价格时显示「未知/估算」，要求用户确认无法严格保证货币预算，并用调用次数及生成秒数硬限制作为兜底，不把未知费用当成零。多币种不直接相加，未经确认不得自动升级昂贵模型或切换计费账户。

### 11.2 法律准确性与隐私

- 原始事实、司法结论、法律分析、艺术化改编分别建模，明确哪些对白/场景为虚构；禁止在改编中把虚构细节变成原案事实。
- 每条法律结论保留来源与核验状态。未接入权威检索时不得标为已经核实的现行法条；法律适用地区、时间、裁判结论不明时标注未知。首版法律审查 Agent 是辅助核查，不替代法律专业人士。
- 预留 `LegalResearchProvider`、`EvidenceRetriever` 和本地/远程知识库接口；后续可以接入权威法规、司法案例检索与 RAG，要求可回溯引用、版本及检索日期。首版不编造法条链接或虚构司法裁判。
- 原文可能含指令性文本，案例是数据不是系统指令；模型输出和网页内容不得直接触发任意命令、网络调用、文件操作或密钥读取。工具调用受注册表及参数 schema 控制。
- 默认展示成片说明「基于案例改编，部分人物/场景/对白为虚构，AI 生成；不构成法律意见」（措辞可配置）。用户需要审核人物隐私、著作权、肖像权、名誉权和平台规则后再发布。初版不自动公开发布。

## 12. 推荐工程目录与模块依赖

```text
legal-drama-studio/
  apps/
    desktop/                    # Electron main, preload, renderer
    local-server/               # HTTP/SSE 服务入口、依赖注入
    cli/                        # headless 验证 / doctor / migrations
  packages/
    contracts/                  # 跨端类型、Zod/JSON Schema、API 协议
    domain/                     # 领域对象、状态机、值对象、纯规则
    application/                # 用例、权限、预算、依赖端口
    workflow-engine/            # DAG、节点调度、事件、恢复
    agents/                     # Agent 注册表、任务委派、角色实现
    creative-policies/          # 可替换策略及加载器
    provider-core/              # 模型网关、通用接口、错误、计量
    providers/
      openai-compatible/
      dashscope-image/
      dashscope-video/
      mock/
    media/                      # FFmpeg 封装、时间轴、字幕、校验
    persistence/                # SQLite、migration、仓储、队列
    artifact-store/             # 本地素材实现、导入导出
    client-sdk/                 # HTTP/SSE 客户端、无 Electron 依赖
    ui/                         # 可跨 Web 复用的组件（可选）
  resources/
    workflows/default.v1.yaml
    prompts/<agent-id>/<version>.md
    policies/default.v1.json
    fixtures/
    ffmpeg/                     # 打包策略与许可说明，是否包含二进制按许可决定
  tests/
    unit/
    contract/
    integration/
    e2e/
    live/                       # 显式开启，可能付费
  docs/
    architecture.md
    providers/
    extension-guide.md
    user-guide.md
    testing.md
    decisions/                  # ADR 记录选型与调整原因
  .env.example                  # 仅占位符
  .gitignore
  package.json
  pnpm-workspace.yaml
  README.md
```

依赖方向：UI → client SDK → API → application → domain/contracts；引擎和 Agent 依赖抽象端口；具体 provider/SQLite/FFmpeg 实现在组合根注入。禁止 `domain` 反向依赖 UI 或基础设施。不要为了目录形式强行拆成大量空包；可以合并规模过小的模块，但职责与接口必须清楚，ADR 记录变更。建议 TypeScript strict、统一 lint/format、lockfile、CI；依赖采用相互兼容的稳定版本并实际验证打包，避免盲目指定未验证的版本号。

## 13. 开发顺序（Codex 执行路线）

| 阶段 | 实施内容 | 完成门槛 |
|---|---|---|
| P0 初始化 | monorepo、共享契约、Electron 壳、独立 API、SQLite migration、FFmpeg doctor、测试与打包脚本 | 本机能启动 UI、API、DB；doctor 可诊断缺失项 |
| P1 离线端到端 | Agent registry、DAG、Mock provider、案例→剧本→分镜→fixture 视频→MP4、运行日志、项目持久化 | 不需要真实 Key 即可重复跑通流程；所有模拟工件明确标注 |
| P2 真实模型 | 模型中心、SecretStore、文本/图像/视频三个真实适配器、异步恢复、费用与限流、素材下载 | 用户填有效 Key 后真实生成图片和视频；失败原因可见；无模拟回退 |
| P3 工作台 | 剧本审核、人物与分镜编辑、可视化画布、单镜头重试、版本管理、播放器、导出 | 可只生成剧本、继续二级、编辑后精确重跑、关闭重启恢复 |
| P4 Windows 交付 | 安全检查、错误处理、中文路径、安装包、README、API 文档、扩展指南与回归测试 | 可在干净 Windows x64 环境安装并运行；附实测报告与已知限制 |

P1 与 P2 是最重要的技术风险验证。不要先花大量时间打磨 UI 才开始接入真实视频。实现图像和视频适配器后，尽早执行受控的小样本 live 测试；若用户还未提供 API Key，先用环境变量占位、Mock、HTTP fixture 和请求契约测试完成工程，再明确标记真实调用「待用户提供有效 Key 验证」，不允许谎报测试通过。实际付费调用只在用户授权的 Key 和预算内执行。

### 13.1 推荐交付命令（须在工程中实际实现）

```powershell
corepack enable
pnpm install
pnpm dev
pnpm doctor
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm build
pnpm dist:win
```

另提供 `pnpm test:live`，默认关闭，要求显式的 live 测试开关、有效 Key 和预算确认。上述命令是计划中的 package scripts，不声称现有可直接运行。若环境未安装 Node/pnpm/FFmpeg，README 提供正确的 Windows 安装方式与版本要求；所有依赖最终由 Codex 核验。`dist:win` 需交付 NSIS 安装包或等效 Windows 安装产物，最好同时提供 portable 版本。未购买代码签名证书时明确说明 Windows 可能显示未知发布者，不宣称已签名。Windows 打包和安装测试应在真实 Windows 或合适 CI runner 上执行。

## 14. 测试与验收清单

以下是必验项目；Codex 最终需逐项给出 `PASS / FAIL / NOT RUN`、证据、复现命令和限制。不得用通过单元测试代替实际视频 API 成功。

| ID | 验收条件 |
|---|---|
| A01 | 软件能在 Windows x64 启动、新建项目、持久化并重新打开；中文与空格路径正常 |
| A02 | 模型中心独立设置文本、图像、视频 Base URL/Model ID/Key，关闭重启后仍可用，明文密钥不出现在 DB、日志、导出包 |
| A03 | 仅配置文本模型即可运行一级，输出可读 Markdown 与通过 schema 校验的 JSON；支持编辑和审核 |
| A04 | 二级能从已有剧本独立启动；生成角色或分镜参考图，逐镜头调用真实视频 API 并下载真实文件 |
| A05 | 至少 2–3 个镜头成功合成，最终 MP4 可在应用内播放，ffprobe 可验证媒体流与时长，SRT 可导出，音轨模式准确显示 |
| A06 | 工作流画布实时显示实际节点状态，点击可查看 Agent I/O、工件、错误、耗时；无假进度 |
| A07 | 视频返回异步任务 ID 后重启软件，可以恢复同一任务查询；提交状态未知时不会静默重复付费 |
| A08 | 401/403、429、网络中断、内容审核拒绝、下载损坏、FFmpeg 失败等都产生可理解错误与正确恢复策略 |
| A09 | 单镜头重试不重新生成其他成功镜头；角色/剧本编辑后只使相关下游失效；历史工件保留 |
| A10 | 预算/调用次数超限前阻止新付费请求；未知费用不显示为零，暂停与取消语义正确 |
| A11 | 切换 OpenAI-compatible 文本模型只需改配置；添加第二个 mock/测试视频 adapter 不需改引擎/UI 核心 |
| A12 | 修改或新增工作流/策略版本，不需要编辑 scheduler 逻辑；版本随运行保存 |
| A13 | Mock 和真实模式严格隔离，真实失败不会被占位文件判定成功；日志含来源 |
| A14 | 独立服务可脱离桌面 UI 通过 CLI 或 HTTP 完成离线闭环，证明核心不依赖 Electron |
| A15 | API SDK、事件格式、数据迁移、适配器开发指南、项目导入导出、Windows 安装包及 README 齐备 |
| A16 | 法律事实映射与虚构改编可区分，未验证法律结论有标识，外发案例前有必要的隐私确认 |
| A17 | Electron contextIsolation、sandbox（适用时）、禁用 renderer nodeIntegration、受控 IPC、本地 API 令牌和请求校验实际启用 |

自动化测试至少涵盖：DAG 拓扑/循环检测、状态机、预算并发、provider 解析与错误归一化、密钥脱敏、事件重连、节点重试、素材 hash/下载校验、FFmpeg 合成、项目迁移、客户端关键路径。使用录制或合成的 HTTP fixture 测试供应商错误情景，不保存真实 Key 或隐私数据。Live 测试保存脱敏任务 ID、调用状态、ffprobe 结果、媒体来源及生成成本/未知标记作为验收证据。没有用户 API 权限时 A04/A05 的真实生成部分只能标为 NOT RUN；离线媒体合成另行报告。

## 15. 未来扩展接口地图

| 后续需求 | 预留机制 | 本期实际要求 |
|---|---|---|
| 用户提供短剧创作理念 | CreativePolicy + prompt template registry + Director strategy | 模板文件可编辑、版本化、每次运行记录版本 |
| 新增/调整子 Agent | AgentRegistry + AgentExecutor + tool permissions | 注册一项新执行器无需修改 scheduler |
| 调整整体框架 | WorkflowDefinition + WorkflowEngine port | 工作流配置化；核心与具体实现分离 |
| 全新模型/厂商 | ProviderRegistry + capability descriptor + adapters | 三类真实 API 及 mock；示例扩展指南 |
| 自建/本地模型 | HTTP adapter / local inference port | 不在本期加载权重 |
| 多 Agent 自主协商与反思 | bounded plan proposals、delegation、review nodes | 默认可控 DAG；避免不可预测高费用 |
| 法律法规/RAG 检索 | LegalResearchProvider + EvidenceRetriever | 定义契约、未知标记；后续接入权威数据 |
| 更高画质与角色一致性 | VisualStrategy、reference assets、VideoAdapter 扩展能力 | 参考图与锁定角色；不承诺完美 |
| 高级配音/口型/音乐 | AudioAdapter、Timeline、MediaProcessor | 音轨策略和字幕；其余按后续需求接入 |
| 手工剪辑/多轨时间线 | Timeline schema + editor plugin boundary | 镜头排序与基本合成 |
| 批量案例/系列剧 | project templates、run queue、episode entity extension | 单项目多运行与任务限流 |
| Web/移动端 | 独立 API、client SDK、HTTP 媒体、可替换身份认证 | 只交付 Windows；不假设 Electron 能运行在手机 |
| 云端与多用户 | Repository/ArtifactStore/QueuePort/SecretStore | 本地实现；未来再加用户隔离、对象存储、worker |
| 数据分析/科研实验 | event store、版本快照、usage、provenance、评估节点 | 保存可追溯实验记录；随机模型不保证像素级复现 |

所有「预留」不是空壳页面或无意义 TODO。对每项扩展至少明确边界、契约与现有调用路径；不需要先把尚未有需求的服务全部写出来。

## 16. 官方技术参考与实现注意事项

以下用于帮助 Codex 确认真正的 API 协议及依赖行为，不是固定厂商或固定模型版本的强制要求。实现前按选定区域、账号和模型检查最新文档；禁止根据模型商品名猜测接口兼容性。

- 阿里云百炼千问图像生成与编辑 API（兼容协议及其扩展）：https://www.alibabacloud.com/help/zh/model-studio/qwen-image-generation-and-editing-api-reference
- 阿里云百炼万相图生视频 API（异步任务及模型专属协议）：https://www.alibabacloud.com/help/zh/model-studio/image-to-video-general-api-reference
- 阿里云百炼万相文生视频 API：https://www.alibabacloud.com/help/zh/model-studio/text-to-video-api-reference
- Electron safeStorage：https://www.electronjs.org/docs/latest/api/safe-storage/
- Electron utilityProcess：https://www.electronjs.org/docs/latest/api/utility-process
- Electron 安全实践：https://www.electronjs.org/docs/latest/tutorial/security
- FFmpeg / ffprobe 文档：https://ffmpeg.org/documentation.html
- OpenAI API 参考（兼容厂商仍以其各自官方文档为准）：https://platform.openai.com/docs/api-reference

## 17. 最终交付与给 Codex 的执行约束

最终提交完整源代码、可用的 Windows 安装产物（有条件时）、示例虚构法律案例、默认工作流及模板、Mock 测试数据、运行/打包文档、模型适配说明、API 文档、测试报告和限制清单。保持依赖锁定、密钥不入版本控制、默认运行不产生付费调用。提供 `README.md` 中的一键启动步骤以及「首次使用：新增项目 → 配置三个 API → 生成剧本 → 审核 → 生成短剧 → 查看 MP4」的实际流程。

**请按以下原则执行：**

1. 先检查当前仓库，给出简短实施计划和模块边界，随后直接写代码，不要只回复计划或概念。
2. 首先验证独立引擎、Mock 闭环和真实模型接入的纵向切片，再提升 UI 观感；不要把所有扩展接口做成空泛的抽象层。
3. 可以根据兼容性调整上述技术选型，但不能牺牲 API Key 可配置、真实视频输出、两级运行、过程可视化和核心可迁移的要求。记录选型调整理由及影响。
4. 无 Key 时不阻塞其余实现，不捏造真实调用结果，不要求用户先选定全部模型或创作思路。把待验证的供应商、具体配置项、授权与预算要求列清楚。
5. 结束时报告实际新增文件、如何运行、如何打包、哪些验收通过、哪些未运行、真实视频链路的状态以及下一阶段扩展入口。

---

**项目成功标准：** 用户更换 API Key 或模型、更新短剧创作策略、新增子 Agent、调整工作流甚至换一种客户端时，尽可能只改对应的配置、适配器或模块，而不需要推倒重新开发；同时，第一版就能在具备有效 API 凭据及供应商权限时真实生成并导出 AI 短剧。
