# Windows MVP 实施计划

依据为根目录《法律AI短剧Agent_Windows开发方案》。在 Windows x64 与中文路径上执行，付费能力默认关闭。

| 阶段 | 代码边界 | 通过条件 |
|---|---|---|
| 1. 运行基础与模型协议 | `src/contracts`、`src/domain`、`src/storage`、`src/providers` | 校验拓扑、剧本与模型参数。用 HTTP 夹具复现文本、图片、异步视频协议和失败返回。SQLite 记录调用意图和任务 ID。 |
| 2. 两级执行与成片 | `src/engine`、`src/agents`、`src/media`、`resources` | 在独立后台跑完审核前后链路，保留版本、镜头候选和事件。重启后查询原任务；编排输出可验证的 MP4、SRT 与来源清单。 |
| 3. 接口与工作台 | `src/server`、`src/client`、`src/desktop`、`src/ui` | 同一份 HTTP/SSE 契约支持桌面和 CLI。DPAPI 加密密钥，节点图读取真实状态，能够设置模型、编辑、审核、重试、播放及导出。 |
| 4. Windows 交付 | `scripts`、`tests`、`docs`、`README.md` | 构建、打包、运行 Windows 产物，记录 A01–A17 证据。真实 API 只在有授权、有效凭据与预算时付费验证。 |

核心代码采用可独立测试的 TypeScript 模块，桌面、CLI 和独立 API 共用组合根。版本化配置使用 JSON。首个真实协议是 Chat Completions、百炼千问原生图像协议、万相 2.7 图生/文生视频。默认使用用户系统的 FFmpeg 与中文字体。

回归重点包括提交无响应、持久化任务恢复、失效链接、下载损坏、并行预算预留、审核快照变更、外部数据预览、镜头局部失效、中文目录及 ZIP 路径校验。
