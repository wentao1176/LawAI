import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { StudioError } from '../domain/rules';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) blocked.addSubnet(address, prefix);
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(address, prefix, 'ipv6');
}
const publicIp = (address: string) => {
  const version = isIP(address);
  return version === 4 ? !blocked.check(address, 'ipv4') :
    version === 6 && publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
};
const blockedDownload = () => new StudioError('download_address', '拒绝下载：媒体必须来自允许的公网 HTTPS 地址', 422);

export function safeDownloadUrl(raw: string) {
  let url: URL;
  try { url = new URL(raw); } catch { throw blockedDownload(); }
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      (isIP(host) ? !publicIp(host) : !host.includes('.') || /\.(?:local|localhost|internal|lan|home)$/i.test(host))) {
    throw blockedDownload();
  }
  return url;
}
export function boundedBytes(limit: number, label: string) {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      callback(size > limit ? new StudioError('file_size', `${label}超过 ${Math.floor(limit / 1024 / 1024)} MB 限制`, 413) : null, chunk);
    }
  });
}
export type Download = (raw: string, destination: string, kind: 'image' | 'video', maxBytes: number, signal: AbortSignal) => Promise<void>;

export const downloadMedia: Download = async (raw, destination, kind, maxBytes, parentSignal) => {
  const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(kind === 'video' ? 180000 : 90000)]);
  async function get(url: URL, remaining: number): Promise<IncomingMessage> {
    signal.throwIfAborted();
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some(address => !publicIp(address.address))) throw blockedDownload();
    const pinned = addresses[0];
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(url, {
        signal, agent: false, family: pinned.family,
        lookup: (_host, _options, done) => done(null, pinned.address, pinned.family),
        headers: { accept: kind === 'image' ? 'image/*, application/octet-stream' : 'video/mp4, application/octet-stream' }
      }, resolve);
      req.on('error', reject);
      req.end();
    });
    const code = response.statusCode ?? 500;
    if ([301, 302, 303, 307, 308].includes(code) && response.headers.location && remaining > 0) {
      response.destroy();
      return get(safeDownloadUrl(new URL(response.headers.location, url).href), remaining - 1);
    }
    if (code !== 200) {
      response.destroy();
      const retryable = code === 429 || code >= 500;
      const retryAfter = response.headers['retry-after'];
      const delay = retryAfter ? (/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now())) : undefined;
      throw new StudioError('download_http', `媒体下载失败（HTTP ${code}），可尝试重新查询原任务链接`, 502, retryable, undefined, delay);
    }
    return response;
  }
  try {
    const response = await get(safeDownloadUrl(raw), 3);
    const mime = (response.headers['content-type'] ?? '').split(';')[0].toLowerCase();
    const accepted = kind === 'image' ? ['image/png', 'image/jpeg', 'image/webp', 'image/bmp'] : ['video/mp4', 'video/quicktime'];
    if (!accepted.includes(mime) && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') {
      response.destroy();
      throw new StudioError('download_mime', '媒体服务器返回了不受支持的内容类型', 422);
    }
    if (Number(response.headers['content-length']) > maxBytes) {
      response.destroy();
      throw new StudioError('file_size', '媒体超过下载大小限制', 413);
    }
    await pipeline(response, boundedBytes(maxBytes, '媒体'), createWriteStream(destination, { flags: 'wx' }), { signal });
  } catch (error) {
    if (parentSignal.aborted) throw parentSignal.reason;
    if (error instanceof StudioError) throw error;
    throw new StudioError('download_network', '媒体下载中断或超时，请重试原供应商任务', 502, true);
  }
};
