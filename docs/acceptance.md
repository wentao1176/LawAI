# Windows MVP 验收记录

## v0.2.0 工作台与模型接入

2026-11-27 在 Windows x64、Node.js 24.15.0、FFmpeg 8.1.2 上复验。

| 项目 | 结果 | 证据 |
|---|---|---|
| 静态检查及回归 | PASS | lint、类型检查、21 项自动化测试。OpenAPI 重新生成。 |
| 模型协议与组合 | PASS（HTTP 夹具） | DeepSeek、Seedream、火山方舟与 BytePlus Seedance 的请求及状态处理通过。由已审核剧本生成两段测试镜头，FFmpeg 合成 8 秒 H.264。 |
| 桌面工作台 | PASS | Playwright 驱动打包程序，检查新模型预设、分类列表、系统密钥、重启后的配置以及流程图和节点列表。离线成片可播放，保留模拟标记。 |
| Windows 发布产物 | PASS | NSIS 内嵌归档通过校验，程序文件与桌面测试所用文件的 SHA-256 相同。免安装版在含中文和空格的隔离目录初始化数据库。保留机器上的既有安装。 |
| 真实供应商验收 | NOT RUN | 所有新增适配器通过本地 HTTP 测试。真实付费生成需要有权限的 API Key 与预算授权。 |

安装包与免安装版均未签名。FFmpeg 与 ffprobe 由系统提供。[v0.2.0 SHA-256](https://github.com/wentao1176/LawAI/releases/download/v0.2.0/SHA256SUMS-0.2.0.txt)

## v0.1.0 原规格验收

日期为 2026-11-27。使用 Windows x64、Node.js 24.15.0、FFmpeg/ffprobe 8.1.2。验收以原规格 A01–A17 为准。HTTP 夹具、模拟媒体和真实供应商调用分别记录。

| ID | 结果 | 证据与边界 |
|---|---|---|
| A01 | PASS | NSIS 安装在 Windows x64 的中文及空格目录。运行安装后的应用，验证项目新建、重启打开和中文数据目录。便携版可初始化本地数据库。 |
| A02 | PASS | 文本、图像、视频配置独立保存，重启后测试文本密钥通过本地 HTTP 鉴权。验证 DPAPI 密文、SQLite 无测试明文，项目 ZIP 无原案例。 |
| A03 | PASS | `tests/studio.test.ts` 单独运行一级，审核前后保留版本，验证 Markdown 与 Script JSON。真实文本端到端由用户账户验收。 |
| A04 | NOT RUN | 实现独立视频流程和真实适配器。断点恢复及万相、千问协议用本地 HTTP 夹具通过。未提供有效真实 Key，未获得供应商生成文件。 |
| A05 | PASS（离线）／NOT RUN（真实） | Windows 应用播放 3 段模拟镜头合成的 H.264、360 × 640、6 秒 MP4。验证 SRT 与无音轨状态。实际付费成片待验收。 |
| A06 | PASS | Electron 工作流读真实节点快照与 SSE。验收分阶段画布、节点详情、事件、审核与成片。 |
| A07 | PASS（HTTP 夹具） | 恢复同一任务 ID、临时链接失效后查询原任务、模糊 POST 拒绝自动再提交。重启补齐未展开分支。 |
| A08 | PASS（自动化覆盖项） | 401、403、429、内容审核、提交断连、临时链接失效和损坏文件用夹具与真实 FFmpeg 探测检查。供应商实际限流与审核待真实账户复测。 |
| A09 | PASS | 单镜头重生成保留另一镜头及原候选。锁定人物或修改分镜会定向更新下游，剧本另存后按角色和场次标记受影响历史工件。 |
| A10 | PASS | SQLite 预算预留阻止超额请求，夹具用量标注未知费用。验证暂停后的原任务继续轮询及取消后的本地终止记录。 |
| A11 | PASS（协议与扩展） | Chat Completions 读取配置的 Model ID。注册第二个模拟视频适配器后通过 `mockBindings` 生成视频，无需修改调度器或 UI。 |
| A12 | PASS | 验证 JSON 工作流拓扑和端口，使用新注册的工作流、策略版本生成成片，版本随运行落库。 |
| A13 | PASS | 模拟与真实运行的模型来源强校验，成片夹具显式标注 `MOCK TEST`。真实失败保留诊断和恢复状态。 |
| A14 | PASS | `pnpm demo`、本地 HTTP 项目和 SSE 测试独立于 Electron。 |
| A15 | PASS | Windows 安装包、便携版、OpenAPI、客户端 SDK、开发文档、迁移及项目 ZIP 往返。其他 Windows 版本与干净虚拟机未单独测试。 |
| A16 | PASS | 原文与脱敏外发文本可分别预览，法条引用保持未核验，模型调用需要当前数据与预算授权。 |
| A17 | PASS | 端到端测试验证 context isolation、sandbox 与 renderer 无 Node。HTTP 测试验证 token、跨源拒绝、输入与 Range 校验。 |

### v0.1.0 复现

`pnpm test` 运行 16 项自动化回归。`pnpm test:e2e` 运行 Electron UI。以 `LAWAI_E2E_EXE` 指向安装后的程序可复现打包版测试。`pnpm demo --data .qa/demo` 写入本地媒体报告。`pnpm test:live` 未显式启用时返回 `NOT RUN`，接入步骤见[测试文档](testing.md)。

v0.1.0 本地构建的校验值记录在 `release/SHA256SUMS.txt`。本机测试临时安装在核验后已卸载。安装包和便携版为未签名的 Windows x64 应用，FFmpeg 与 ffprobe 由系统提供。

当前范围为单机作品库和队列、默认中文界面、基础字幕与原生音轨。权威法律检索、TTS、多用户远程部署、移动客户端和复杂剪辑器属于后续扩展。本地模型列表探测、协议夹具和模拟成片均有明确证据边界。
