# 架构与实施取舍

```mermaid
flowchart LR
  UI[React 工作台] --> SDK[ApplicationClient]
  SDK --> HTTP[回环 HTTP 与 SSE]
  CLI[独立 CLI] --> App[用例与组合根]
  HTTP --> App
  App --> Engine[持久化 DAG]
  Engine --> Agents[AgentRegistry]
  Agents --> Gateway[模型网关]
  Gateway --> Providers[供应商适配器]
  Gateway --> Secret[SecretStore]
  Engine --> Store[SQLite 与工件]
  Agents --> Media[FFmpeg 与 ffprobe]
```

| 模块 | 职责 |
|---|---|
| `src/contracts`、`src/domain` | 跨端契约、状态转换、拓扑、金额与脱敏规则 |
| `src/engine` | 任务分支、依赖汇合、人工审核、恢复与事件 |
| `src/agents`、`resources` | 角色实现、默认工作流、版本化提示词、创作策略及模拟样本 |
| `src/providers` | 供应商协议、预算、限流、提交、轮询及结果归一 |
| `src/media`、`src/storage` | 子进程、视频校验、字幕时间轴、SQLite 和 ZIP |
| `src/application`、`src/server` | 项目、模型目录、运行快照、授权与 HTTP/CLI 入口 |
| `src/client`、`src/ui`、`src/desktop` | 跨端 SDK、工作台、Electron 主进程、受限 preload 与 utility 后台 |

实现采用单一 pnpm 工作区，依靠模块和端口隔离。使用 Node HTTP 和内置 `node:sqlite`，减少 Windows 原生插件构建。流程、模板和策略用 JSON 注册。系统 FFmpeg 和字体单独提供，源码及应用不分发 FFmpeg 二进制。

创建运行时冻结流程、策略、模板、模型配置和输入。调用先持久化预算预留，拿到任务 ID 后再轮询。已知任务重启时重新查询临时链接，签名 URL 仅用于即时下载。无法确认 POST 受理时，由用户明确核对并授权重试。运行与幂等映射同事务写入，分支在恢复时按上游版本与稳定 ID 校验。

素材先写临时文件，校验大小、容器、媒体流和 SHA-256，再原子移动并登记元数据。FFmpeg 统一画幅、像素格式、帧率和音轨，实际镜头时长产生 SRT，音轨可使用供应商原生音频或纯字幕。模拟素材全程携带来源和可见标记。

桌面密钥经 Windows DPAPI 加密，由主进程和私有后台 IPC 处理。渲染器仅使用本机 HTTP 会话凭据。独立模式允许命名空间为 `LAWAI_*_API_KEY` 的环境变量，媒体进程用受限环境启动。

Web 和移动端可复用 HTTP/SSE 与跨端契约。当前 SQLite 只运行一个后台所有者。要在远程部署，需在应用端口外实现鉴权、租户隔离、TLS、共享队列租约和对象存储，然后切换具体实现。
