# 模型适配器与配置

下表为已实现协议。Model ID、地域、端点和可用权限以用户业务空间为准。

| 能力 | 适配器 ID | Base URL 示例 | 模型与参数 |
|---|---|---|---|
| 文本 | `chat-completions` | `https://api.openai.com/v1` 或兼容端点 | 填写账户支持的 Model ID。支持普通 JSON、JSON Object 和 JSON Schema |
| 文本 | `deepseek` | `https://api.deepseek.com` | `deepseek-flash`、`deepseek-v4-pro` 或自填 Model ID。预设使用 JSON Object，可开启深度思考 |
| 文本 | `ark-chat` | `https://ark.cn-beijing.volces.com/api/v3` | 填写在方舟业务空间开通的豆包文本 Model ID 或推理接入点 ID |
| 图像 | `dashscope-qwen-image` | `https://dashscope.aliyuncs.com/api/v1` 或同地域业务空间 | `qwen-image-3.0`。默认异步，支持同步与最多 3 张参考图 |
| 图像 | `images-generations` | `https://api.openai.com/v1` 或兼容端点 | 使用 `POST /images/generations` 的模型，解析 URL 和 Base64 |
| 图像 | `ark-seedream` | `https://ark.cn-beijing.volces.com/api/v3` | `doubao-seedream-5-5-261028` 或 `doubao-seedream-4-0-250828`。文生图和参考图生成 |
| 视频 | `dashscope-wan-i2v` | 同地域百炼 `/api/v1` | `wan2.7-i2v-2026-04-25`。首帧输入，720P 或 1080P，2–15 整秒 |
| 视频 | `dashscope-wan-t2v` | 同地域百炼 `/api/v1` | `wan2.7-t2v-2026-06-12`。文生视频，显式画幅，其余范围同上 |
| 视频 | `ark-seedance` | `https://ark.cn-beijing.volces.com/api/v3` | Seedance 2.5／2.0 及其变体，Model ID 通常以 `doubao-` 开头。可选首帧图生或文生 |
| 视频 | `byteplus-seedance` | `https://ark.ap-southeast.bytepluses.com/api/v3` | Seedance 2.5／2.0 及其变体，Model ID 通常以 `dreamina-` 开头。可选首帧图生或文生 |
| 离线 | `fixture-text`、`fixture-image`、`fixture-video` | 本地 | 无网络和费用，媒体带可见模拟标记 |

## DeepSeek、Seedream 与 Seedance

- DeepSeek 通过 `GET /models` 检查配置的 Model ID，通过 `POST /chat/completions` 生成结构化文本。可以在「调用参数与费用」中调整 JSON 模式和深度思考。[DeepSeek API 文档](https://api-docs.deepseek.com/) · [DeepSeek 模型列表](https://api-docs.deepseek.com/quick_start/pricing/)
- Seedream 使用方舟的 `POST /images/generations`。工作流可传入最多 4 张参考图，按项目画幅请求生成，解析返回的 URL 或 Base64。[Seedream 生图 API](https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh)
- Seedance 提交异步任务后保存供应商任务 ID，后续按同一 ID 查询状态，成功时下载视频。选择图生模式时，应用将首帧按项目画幅规范化，再以 `first_frame` 传入。文生模式使用项目画幅和分镜描述。项目可选择纯字幕或保留视频模型的原生音轨。[方舟创建视频任务](https://console.volcengine.com/ark/region:cn-beijing/docs/create-video-generation-task-api) · [方舟查询视频任务](https://console.volcengine.com/ark/region:cn-beijing/docs/get-video-generation-task-api) · [BytePlus 创建视频任务](https://docs.byteplus.com/en/docs/modelark/create-video-generation-task-api)

| Seedance 配置 | 单镜头时长 | 应用内可选分辨率 |
|---|---|---|
| 2.5 | 4–30 整秒 | 480P、720P、1080P |
| 2.5 Flash | 4–30 整秒 | 480P、720P |
| 2.0 | 4–15 整秒 | 480P、720P、1080P |
| 2.0 Fast／Mini | 4–15 整秒 | 480P、720P |

Model ID 可以从预设选取，也可以手填。当使用 `ep-…` 等接入点 ID 时，可指定 Seedance 版本以检查时长和分辨率。未指定时采用 4–15 秒和 480P／720P。打样前请核对账户已开通的模型、地域和素材限制。[方舟 Seedance 2.5](https://console.volcengine.com/ark/region:cn-beijing/docs/seedance-2-5) · [BytePlus Seedance 2.5](https://docs.byteplus.com/en/docs/ModelArk/seedance-2-5)

## 兼容接口与百炼

- Chat Completions 使用 Bearer、`POST /chat/completions` 和 `choices[].message.content`。免费探测为 `GET /models`，具体生成能力以逐模型试调用为准。[OpenAI Chat API](https://platform.openai.com/docs/api-reference/chat/create) · [OpenAI Images API](https://platform.openai.com/docs/api-reference/images)
- 千问原生同步接口为 `/services/aigc/multimodal-generation/generation`。异步接口为 `/services/aigc/image-generation/generation`，含 `X-DashScope-Async: enable`。任务从 `output.task_id` 取得，成功响应图像位于 `output.choices[].message.content[].image`。[百炼千问图像协议](https://www.alibabacloud.com/help/zh/model-studio/qwen-image-generation-and-editing-api-reference)
- 万相 2.7 使用 `/services/aigc/video-generation/video-synthesis` 和 `/tasks/{task_id}`。图生视频把首帧放在 `input.media`，由适配器编码为 `data:image/png;base64,`。成功结果以 `output.video_url` 为主，同时解析文档中的另一种结果包络。百炼任务与临时 URL 有效期为 24 小时，成功后立即下载。[万相图生视频](https://www.alibabacloud.com/help/zh/model-studio/image-to-video-general-api-reference) · [万相文生视频](https://www.alibabacloud.com/help/zh/model-studio/text-to-video-api-reference)

百炼默认每 15 秒查询异步任务。网络及下载异常按退避或 Retry-After 等候。缺少幂等保证且未能确认的 POST 不自动重发。可信媒体下载使用独立 HTTPS 请求，不携带模型鉴权头，逐跳验证公网地址。

用户填写的单价用于预算预留和估算。供应商返回的 token、图像数和时长作为用量记录，实际收费以所在业务空间账单为准。未知价格不会被当作零。
