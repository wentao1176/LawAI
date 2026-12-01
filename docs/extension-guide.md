# 扩展手册

## 提示词与创作策略

默认提示词位于 `resources/prompts/default.v1.json`，键名为执行器 ID。桌面的「Agent 与工作流」可改提示词、新增版本并绑定模型。工作流内指定 `templateVersion` 时固定到对应版本，否则选当前的最新模板。历史运行的模板和策略来源在运行快照中可查。

创作策略的 `id` 和 `version` 唯一。`resources/policies/default.v1.json` 给出了叙事规则、视觉规则、法律限制和自由配置字段。可通过桌面或 `POST /policies` 注册新版。导演、分镜和图像节点通过输入映射接收策略。

## 注册工作流或 Agent

复制 `resources/workflows/default.v1.json` 并提升版本号。节点声明执行器、阶段、`dependsOn`、`inputs`、可选模型绑定与输出版本。输入可引用 `$project.caseText`、`$policy`、`$run.settings`、`$nodes.storyboard.shots` 和 `$item`。`forEach` 指向具有唯一 `id` 的数组。使用相同 `forEach` 路径的下游按元素 ID 配对依赖，其余下游接收成功分支数组。注册时校验环、依赖、执行器和必需端口。

在 `src/engine/registry.ts` 的 `AgentRegistry.add()` 注册新角色。提供输入与输出 Zod schema、已授权的工具名、可选模型能力、执行超时与 `execute()`。默认执行器是 `src/agents/standard.ts` 中的现有样板。调用 `context.call()` 时使用稳定的步骤名，使同一节点代次能恢复已有调用。真正副作用需要由注入端口完成，模型输出只作为结构化数据使用。

## 新增协议

实现 `src/providers/protocol.ts` 的 `ProviderAdapter`，提供能力描述和 `submit()`，按协议选择 `poll()`、`cancel()` 与无副作用的 `probe()`。从 `src/providers/http-adapters.ts` 或组合根注入注册表。适配器实现 URL、鉴权、传输格式、结果和错误映射。已知的异步任务应返回 `JobHandle`，媒体以 `RemoteOutput` 描述，由网关统一下载和落库。

文字使用 `text` 结果，图像和视频使用 `outputs`。编写固定 HTTP 契约测试，覆盖异步状态、输出提取、401/403、429、内容审核及模糊提交。测试适配器可声明 `origin: mock` 并通过运行的 `mockBindings` 选择。主调度器与可视化从注册表、工作流和运行事件读取状态。

## 迁移到其他客户端和部署

客户端先通过 HTTP 编写一条完整的项目、授权、运行、SSE、预览流程。将文件选择和通知替换为客户端平台实现，保留版本化 API。远程后台建议按该顺序替换本地实现。

1. 注入可做租户鉴权与审计的 `SecretStore` 和文件授权策略。
2. 将 `RepositoryPort` 和素材仓储迁移为共享数据库及对象存储。
3. 给队列增加持久化租约、心跳、worker 恢复与并发上限。
4. 按运行部署区绑定 FFmpeg 或云端媒体处理器。

`LegalResearchProvider`、`EvidenceRetriever` 位于 `src/engine/ports.ts`。正式法规或案例检索接入后，应保留出处、适用法域、版本和检索时间。首版审查将未经验证的法律引文保留为待核验。
