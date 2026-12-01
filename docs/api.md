# HTTP API 与事件协议

`pnpm server --data .qa/server` 启动独立服务，默认绑定随机回环端口。可设置 `LAWAI_SERVER_TOKEN` 传入会话令牌，或用 `--connection-file` 保存连接信息。调用使用 `Authorization: Bearer <session-token>`，JSON 体需声明 `Content-Type: application/json`。

| 功能 | 接口 |
|---|---|
| 项目、案例与素材 | `/projects`、`/projects/:id/case-sources`、`/projects/:id/artifacts`、`/imports` |
| 模型与配置 | `/adapters`、`/model-profiles`、`/agents`、`/workflows`、`/policies`、`/settings` |
| 运行授权 | `POST /projects/:id/run-plan` 返回外发内容与 `consentDigest`，真实启动需摘要和 `confirmed: true` |
| 运行 | `POST /projects/:id/runs` 返回 202 与运行 ID，`GET /runs/:id` 读取快照和真实状态 |
| 控制 | `/runs/:id/pause`、`resume`、`cancel`、`reviews`、`nodes/:nodeId/retry`、`shots/:shotId` |
| 用量与日志 | `/runs/:id/usage`、`/runs/:id/events` |
| 预览 | `POST /artifacts/:id/ticket` 签发单资源授权，`GET /artifacts/:id/content` 支持 Range |

创建运行及试生成支持 `Idempotency-Key`。同一 Key 与相同请求返回已创建的运行。分页使用 `limit` 和 `offset`，响应含 `items`、`total`、`nextOffset`。统一错误体用 `error.code`、`message`、`status`、`retryable` 和可选的供应商错误码。

事件流使用 SSE 的 `id` 与 `data`。事件包含单调递增的 `eventId`、UTC 时间、项目和运行 ID、事件类型、状态及消息。节点事件增加节点和尝试 ID，同时记录已知工件、真实进度与用量。重连传入 `Last-Event-ID` 并读取快照校正显示。

[OpenAPI 3.1](openapi.json) 由运行中的 `GET /openapi.json` 和路由 Schema 生成。用 `pnpm api:spec` 更新文件。跨端 TypeScript 客户端位于 `src/client/application-client.ts`。
