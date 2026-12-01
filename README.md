# LegalDrama Studio

法律案例到剧本、分镜和视频的 Windows 制作工作台。包含独立 Node.js 后台、SQLite 项目库、可替换的 Agent 与模型适配器、FFmpeg 合成及工作流可视化。验收依据为[原始开发方案](法律AI短剧Agent_Windows开发方案.md)。

## Windows 使用

1. 从 [GitHub Releases](https://github.com/wentao1176/LawAI/releases/latest) 下载 Windows x64 安装包或免安装版。两个程序均为未签名构建，发布页附有 SHA-256 校验文件。
2. 安装 FFmpeg 和 ffprobe。可在 PowerShell 执行 `winget install --id Gyan.FFmpeg --exact`。重新打开应用，在「设置 → 运行媒体诊断」确认 H.264、AAC 和字幕支持。也可选择两款工具所在的目录。
3. 从「项目库 → 创建示例项目 → 工作流 → 创建运行 → 启动模拟运行」体验全流程。审核通过后打开「视频成片」播放并下载 MP4、SRT 或生成清单。模拟素材带有可见的 `MOCK` 标记。
4. 真实使用时，在模型中心为文本、图像和视频各选择一个默认模型并保存 API Key。可以组合 DeepSeek（文本）、Seedream（图像）及 Seedance（视频），也可以使用原有兼容接口或百炼适配器。保存案例与脱敏预览，选择「只生成剧本」，人工审核后在剧本工作台点击「生成视频」。也可在一次「案例到成片」运行中完成两级。启动真实运行前需确认外发内容和费用限制。

[用户手册](docs/user-guide.md) · [模型接入](docs/providers/README.md) · [验收报告](docs/acceptance.md)

## 从源码运行

需要 Windows x64、Node.js 24、pnpm 11.7 和 FFmpeg 6 或以上。开发环境使用 Node.js 24.15.0 与 FFmpeg 8.1.2。

```powershell
git clone https://github.com/wentao1176/LawAI.git
cd LawAI
corepack enable
pnpm install --frozen-lockfile
pnpm doctor
pnpm dev
```

未使用 Corepack 时，可执行 `npm install -g pnpm@11.7.0`。安装后的桌面软件内含 Electron 运行时，单独安装 FFmpeg 即可进行媒体处理。

| 命令 | 用途 |
|---|---|
| `pnpm demo --data .qa/demo` | 独立核心离线示例，输出成片和验收 JSON |
| `pnpm server --data .qa/server` | 启动独立 HTTP/SSE 服务 |
| `pnpm lint` / `pnpm typecheck` | 源码及类型检查 |
| `pnpm test` / `pnpm test:e2e` | 自动化测试与真实 Electron 窗口端到端测试 |
| `pnpm test:live` | 付费验收入口，默认跳过 |
| `pnpm api:spec` | 从路由和 Zod 契约生成 OpenAPI 3.1 |
| `pnpm build` / `pnpm dist:win` | 构建应用与 Windows x64 安装产物 |

## 开发文档

- [实施计划](docs/implementation-plan.md)与[架构及取舍](docs/architecture.md)
- [HTTP API 与 SSE](docs/api.md)及[OpenAPI 3.1](docs/openapi.json)
- [数据迁移、备份及项目包](docs/data.md)
- [扩展工作流、Agent、策略与供应商](docs/extension-guide.md)
- [构建和测试](docs/testing.md)与[逐项验收](docs/acceptance.md)

真实 API 结果取决于账户权限、模型和地域。本次本地验收的模拟视频与真实协议 HTTP 夹具分开记录，真实付费生成的状态见验收报告。
