import type { ProfileInput } from '../contracts/schemas';
import { now, StudioError } from '../domain/rules';
import { json, list, num, obj, providerError, providerRequestId, route, str } from './http-transport';
import type { AdapterDescriptor, ProviderAdapter, RemoteOutput } from './protocol';

const videoPath = 'contents/generations/tasks';
const apiRoot = '/api/v3';
const modelIds = ['2-5-260628', '2-5-flash-261115', '2-0-260128', '2-0-fast-260128', '2-0-mini-260615'];
const arkUrl = 'https://ark.cn-beijing.volces.com/api/v3';
const bytePlusUrl = 'https://ark.ap-southeast.bytepluses.com/api/v3';
const versionOptions = ['2.5', '2.5-flash', '2.0', '2.0-fast', '2.0-mini'] as const;

function inferVersion(profile: ProfileInput) {
  const match = /^(?:doubao|dreamina)-seedance-(2-[05](?:-flash|-fast|-mini)?)-\d{6}$/.exec(profile.modelId);
  const name = match?.[1].replace('2-', '2.');
  return versionOptions.find(item => item === name) ?? profile.parameters.seedanceVersion;
}
function seedance(allowLocal: () => boolean, international = false): ProviderAdapter {
  const prefix = international ? 'dreamina' : 'doubao';
  const exampleModels = modelIds.map(version => prefix + '-seedance-' + version);
  const base: AdapterDescriptor = {
    id: international ? 'byteplus-seedance' : 'ark-seedance', title: international ? 'Seedance（BytePlus）' : 'Seedance（火山方舟）',
    service: international ? 'BytePlus ModelArk' : '火山方舟', capability: 'video', origin: 'real_provider',
    exampleModel: exampleModels[0], exampleModels, exampleRegion: international ? 'ap-southeast' : 'cn-beijing',
    exampleUrl: international ? bytePlusUrl : arkUrl, probe: false, async: true, cancellation: false,
    videoInput: 'first-frame', videoInputs: ['first-frame', 'text'], tailFrame: true, nativeAudio: true,
    resolutions: ['480P', '720P', '1080P'], seconds: [4, 30], seedanceVersions: [...versionOptions]
  };
  function describe(profile: ProfileInput): AdapterDescriptor {
    const version = inferVersion(profile);
    const fullResolution = version === '2.0' || version === '2.5';
    const videoInput = profile.parameters.videoInput ?? 'first-frame';
    return { ...base, videoInput, tailFrame: videoInput === 'first-frame',
      resolutions: fullResolution ? ['480P', '720P', '1080P'] : ['480P', '720P'],
      seconds: [4, version?.startsWith('2.5') ? 30 : 15] };
  }
  return {
    descriptor: base, describe,
    async submit(request, context) {
      if (request.type !== 'video') throw new StudioError('capability', 'Seedance 适配器只支持视频');
      const limits = describe(context.profile);
      const [min, max] = limits.seconds!;
      const duration = request.durationMs / 1000;
      if (!Number.isInteger(duration) || duration < min || duration > max || !limits.resolutions?.includes(request.resolution)) {
        throw new StudioError('video_parameters', `此 Seedance 配置支持 ${limits.resolutions?.join('、')} 分辨率及 ${min}–${max} 整秒`);
      }
      const firstFrame = limits.videoInput === 'first-frame';
      if (firstFrame && !request.firstFrame) throw new StudioError('frame_required', 'Seedance 首帧模式需要图片');
      const content: object[] = [{ type: 'text', text: request.prompt }];
      if (firstFrame) {
        content.push({ type: 'image_url', image_url: { url: request.firstFrame }, role: 'first_frame' });
        if (request.lastFrame) content.push({ type: 'image_url', image_url: { url: request.lastFrame }, role: 'last_frame' });
      }
      const { value, requestId } = await json(route(context.profile.baseUrl, videoPath, apiRoot, allowLocal()), context, {
        model: context.profile.modelId, content, resolution: request.resolution.toLowerCase(),
        ratio: firstFrame ? 'adaptive' : request.aspectRatio, duration,
        generate_audio: request.audioMode === 'native_video_audio', watermark: context.profile.parameters.watermark ?? true,
        seed: context.profile.parameters.seed
      });
      const providerJobId = providerRequestId(value.id, context.key);
      if (!providerJobId) throw new StudioError('provider_payload', '方舟响应缺少视频任务 ID', 502);
      const expiry = new Date(Date.now() + 7 * 86_400_000).toISOString();
      return { job: { providerJobId, submittedAt: now(), expiresAt: expiry, pollAfterMs: 10000 }, requestId };
    },
    async poll(job, context) {
      const path = videoPath + '/' + encodeURIComponent(job.providerJobId);
      const target = route(context.profile.baseUrl, path, apiRoot, allowLocal());
      const { value, requestId } = await json(target, context, undefined, {}, { allowErrorInPayload: true });
      switch (value.status) {
        case 'queued': return { state: 'queued' };
        case 'running': return { state: 'running' };
        case 'cancelled': return { state: 'cancelled' };
        case 'expired': return { state: 'failed', error: new StudioError('job_expired', '方舟视频生成任务已超时', 409) };
        case 'failed': return { state: 'failed', error: providerError(400, value) };
        case 'succeeded': {
          const url = str(obj(value.content).video_url);
          if (!url) throw new StudioError('provider_payload', '方舟任务成功但未返回视频下载地址', 502, true);
          const tokens = obj(value.usage);
          return { state: 'succeeded', result: { requestId,
            outputs: [{ type: 'url', url, kind: 'video' }],
            usage: { generatedSeconds: num(value.duration), outputTokens: num(tokens.completion_tokens ?? tokens.total_tokens) }
          } };
        }
        default: throw new StudioError('provider_payload', '方舟返回了未识别的任务状态', 502, true);
      }
    }
  };
}

function seedream(allowLocal: () => boolean): ProviderAdapter {
  return {
    descriptor: { id: 'ark-seedream', title: 'Seedream（火山方舟）', service: '火山方舟', capability: 'image', origin: 'real_provider',
      exampleUrl: arkUrl, exampleRegion: 'cn-beijing', exampleModel: 'doubao-seedream-5-5-261028',
      exampleModels: ['doubao-seedream-5-5-261028', 'doubao-seedream-4-0-250828'],
      probe: false, async: false, cancellation: false, referenceImages: 4 },
    async submit(request, context) {
      if (request.type !== 'image') throw new StudioError('capability', 'Seedream 适配器只支持图像');
      const references = request.referenceImages.slice(0, 4);
      const ratio = frameRatio(request.width, request.height);
      const { value, requestId } = await json(route(context.profile.baseUrl, 'images/generations', apiRoot, allowLocal()), context, {
        model: context.profile.modelId, prompt: request.prompt + '\n画幅 ' + ratio,
        size: '2K', image: references.length > 1 ? references : references[0],
        response_format: 'url', watermark: context.profile.parameters.watermark ?? true
      });
      const outputs = list(value.data).flatMap((entry): RemoteOutput[] => {
        const item = obj(entry);
        const url = str(item.url);
        const data = str(item.b64_json);
        if (url) return [{ type: 'url', url, kind: 'image' }];
        return data ? [{ type: 'base64', data, kind: 'image' }] : [];
      });
      if (!outputs.length) throw new StudioError('provider_payload', 'Seedream 响应缺少图像结果', 502);
      const usage = obj(value.usage);
      return { result: { outputs, requestId, usage: {
        images: num(usage.generated_images) ?? outputs.length, outputTokens: num(usage.output_tokens)
      } } };
    }
  };
}

function frameRatio(width: number, height: number) {
  const common = ['1:1', '9:16', '16:9', '3:4', '4:3'];
  const difference = (ratio: string) => {
    const [wide, high] = ratio.split(':').map(Number);
    return Math.abs(Math.log((wide * height) / (high * width)));
  };
  return common.reduce((best, item) => difference(item) < difference(best) ? item : best);
}

export const createArkAdapters = (allowLocal: () => boolean) =>
  [seedance(allowLocal), seedance(allowLocal, true), seedream(allowLocal)];
