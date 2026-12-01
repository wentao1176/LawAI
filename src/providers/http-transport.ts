import { StudioError } from '../domain/rules';
import type { ModelContext } from './protocol';

type Obj = Record<string, unknown>;
export const obj = (value: unknown): Obj => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
export const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const str = (value: unknown) => typeof value === 'string' ? value : undefined;
export const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const identifier = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,150}$/.test(value) ? value : undefined;
export const providerRequestId = (value: unknown, key?: string) => value === key ? undefined : identifier(value);

export function endpoint(raw: string, allowLocal: boolean) {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new StudioError('invalid_endpoint', '模型 Base URL 无效'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(allowLocal && local && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new StudioError('invalid_endpoint', '模型端点应使用 HTTPS。仅在启用本地开发选项时允许本机 HTTP，且端点不能含密钥或查询参数。');
  }
  return url;
}
export function route(raw: string, resource: string, scope: string, allowLocal: boolean) {
  const url = endpoint(raw, allowLocal);
  const root = url.pathname.replace(/\/+$/, '');
  url.pathname = `${root || scope}/${resource}`;
  return url;
}
function getRetryAfter(value: string | null) {
  if (!value) return undefined;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}
export function providerError(status: number, payload: unknown, retryAfterMs?: number) {
  const root = obj(payload);
  const err = obj(root.error);
  const code = identifier(err.code ?? root.code);
  const classification = [code, err.type, err.message, root.message].filter(value => typeof value === 'string').join(' ').slice(0, 1200);
  if (/moderation|content.?policy|inspection|inappropriate|data.?security|sensitivecontent|realhumanface/i.test(classification)) {
    return new StudioError('provider_moderation', '供应商内容审核拒绝了输入或结果，请检查内容和提示词', 422, false, code);
  }
  if (status === 401 || status === 403 || /invalid.?api.?key|accessdenied|unauthorized/i.test(classification)) {
    return new StudioError('provider_auth', '供应商拒绝鉴权，请检查 API Key、地域和模型权限', 403, false, code);
  }
  if (status === 429 || /rate.?limit|throttl|too.?many/i.test(classification)) {
    return new StudioError('provider_rate_limit', '达到供应商频率或配额限制', 429, true, code, retryAfterMs);
  }
  if (status >= 500) return new StudioError('provider_unavailable', '供应商服务暂时不可用', 502, true, code, retryAfterMs);
  if (/quota|balance|arrears|payment/i.test(classification)) {
    return new StudioError('provider_quota', '供应商账户余额或模型使用额度不足', 422, false, code);
  }
  return new StudioError('provider_request', '供应商拒绝请求，请核对 Model ID、地域、参数与素材限制', 422, false, code);
}

export async function json(
  url: URL, context: ModelContext, body?: unknown, headers: Record<string, string> = {},
  options: { allowErrorInPayload?: boolean } = {}
): Promise<{ value: Obj; requestId?: string }> {
  if (!context.key) throw new StudioError('missing_key', '此配置缺少 API Key，请在模型中心保存或更新密钥', 409);
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(context.profile.limits.timeoutMs)]);
  let response: Response;
  const chunks: Uint8Array[] = [];
  try {
    response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual', signal,
      headers: { authorization: `Bearer ${context.key}`, accept: 'application/json', ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const reader = response.body?.getReader();
    let size = 0;
    if (reader) {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 32 * 1024 * 1024) {
          void reader.cancel().catch(() => {});
          throw new StudioError('provider_payload', '供应商响应超过安全大小限制', 502);
        }
        chunks.push(chunk.value);
      }
    }
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason;
    if (error instanceof StudioError) throw error;
    throw new StudioError('provider_network', '连接供应商超时或中断，请检查网络、证书和端点', 502, true);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new StudioError('provider_redirect', '模型端点返回重定向，请填写最终 HTTPS Base URL', 422);
  }
  let value: Obj;
  try { value = obj(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
  catch {
    if (!response.ok) throw providerError(response.status, {}, getRetryAfter(response.headers.get('retry-after')));
    throw new StudioError('provider_payload', '供应商响应不是约定的 JSON', 502);
  }
  const rawCode = value.code;
  const hasError = value.error || (typeof rawCode === 'string' && rawCode !== '' && rawCode !== 'Success');
  if (!response.ok || (hasError && !options.allowErrorInPayload)) {
    throw providerError(response.status, value, getRetryAfter(response.headers.get('retry-after')));
  }
  return { value, requestId: providerRequestId(
    response.headers.get('x-request-id') ?? response.headers.get('x-tt-logid') ?? value.request_id, context.key) };
}

