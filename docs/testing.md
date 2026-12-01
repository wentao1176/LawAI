# 构建、测试与发布

## 本地回归

```powershell
pnpm install --frozen-lockfile
pnpm doctor
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm demo --data .qa/demo
pnpm api:spec
pnpm dist:win
```

`pnpm test` 覆盖共享 schema、DAG、预算与 SQLite 迁移、协议夹具、节点与供应商恢复、断点分支、SSE、授权媒体 Range、ZIP、服务独立闭环和 FFmpeg。模型用例检查 DeepSeek 结构化输出、Seedream 图片、火山方舟与 BytePlus Seedance 提交及状态解析，并使用本地 HTTP 完成一次 DeepSeek → Seedream → Seedance → FFmpeg 的两镜头流程。HTTP 响应、任务 ID、下载素材与测试 API Key 均由测试夹具提供。

`pnpm test:e2e` 用 Playwright 驱动 Electron 窗口，创建项目、保存三类系统加密模型凭据、切换节点列表、审核、播放 MP4 并重启确认持久化。可将 `LAWAI_E2E_EXE` 设置为已安装或打包解开的 Windows 应用路径，直接运行 `pnpm exec tsx --test tests/e2e/desktop.test.ts`。可选 `LAWAI_E2E_MODELS_SCREENSHOT`、`LAWAI_E2E_WORKFLOW_SCREENSHOT` 与 `LAWAI_E2E_SCREENSHOT` 保存实际界面截图。

FFmpeg 缺失时先用运行媒体诊断定位。Windows 字库使用微软简体中文字体，模拟图像的测试标志使用系统 Arial。

## 真实验收

运行 `pnpm test:live` 默认记录 `NOT RUN`。有合法可用的 API Key、预算和外发批准后，可从桌面正常路径验收，也可经环境变量开启 CLI。

1. 提供 `LAWAI_TEXT_URL`、`LAWAI_TEXT_MODEL`、`LAWAI_TEXT_API_KEY`，对应图像和视频项分别使用 `LAWAI_IMAGE_*`、`LAWAI_VIDEO_*`。默认适配器为 Chat Completions、DashScope 千问图像及万相图生视频。可分别用 `LAWAI_TEXT_ADAPTER=deepseek`、`LAWAI_IMAGE_ADAPTER=ark-seedream`、`LAWAI_VIDEO_ADAPTER=ark-seedance` 或 `LAWAI_VIDEO_ADAPTER=byteplus-seedance` 切换。真实 CLI 验收的 Seedance 使用首帧图生模式。[适配器 ID 与服务地址](providers/README.md)
2. 显式设置 `LAWAI_LIVE=1`、`LAWAI_CONFIRM_BILLING=YES`、`LAWAI_ALLOW_UNKNOWN_COST=YES`。默认只使用虚构案例，尝试 2 个镜头、每镜头目标 5 秒，视频调用和累计秒数均限制在该预设内。
3. 运行 `pnpm test:live`。有阻断性审查事项时，保留待审核版本。成功后在隔离的 `.qa/live` 目录保存 `live-report.json`，包含任务 ID 尾码、模型版本、用量、媒体来源、ffprobe 与 SHA-256。账户密钥由当前环境提供。

## 打包

`pnpm dist:win` 产出 x64 NSIS 安装包与便携程序。Windows 产物没有代码签名证书。如发布环境要求受信发布者，可在打包服务中由维护者配置签名证书并重新打包。FFmpeg 独立安装及诊断步骤见根目录 README。
