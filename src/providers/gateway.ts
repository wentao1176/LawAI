import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import type { ArtifactKind, CallRecord, NodeRun, Run } from '../contracts/entities';
import type { Budget, Capability, Profile } from '../contracts/schemas';
import { amountMicros, describeError, now, sanitize, StudioError } from '../domain/rules';
import type { RepositoryPort, SecretStore } from '../engine/ports';
import { Slots } from '../engine/concurrency';
import type { MediaTools } from '../media/ffmpeg';
import { Artifacts, limits, sniff } from '../storage/artifacts';
import { downloadMedia, type Download } from '../storage/network-media';
import type { ModelContext, ModelRequest, ModelResult, ProviderAdapter, ProviderRegistry, RemoteOutput } from './protocol';

export interface GatewayContext {
  run: Run; task: NodeRun; profile: Profile; slot: string; signal: AbortSignal;
  kind?: ArtifactKind; parents?: string[]; projectBudget?: Budget;
  update(message: string, record?: CallRecord, progress?: number): void;
}
export interface CallValue { text?: string; artifactIds: string[] }

export class Gateway {
  private readonly slots: Record<Capability, Slots> = { text: new Slots(3), image: new Slots(2), video: new Slots(2) };
  constructor(private readonly repo: RepositoryPort, readonly registry: ProviderRegistry, private readonly keys: SecretStore,
    private readonly artifacts: Artifacts, private readonly media: MediaTools, private readonly download: Download = downloadMedia,
    private readonly pollIntervalOverride?: number) {}

  async call(request: ModelRequest, context: GatewayContext): Promise<CallValue> {
    const { run, task, profile, signal, slot } = context;
    const adapter = this.registry.get(profile.adapterId);
    const origin = run.snapshot.source === 'mock' ? 'mock' : 'real_provider';
    if (adapter.descriptor.origin !== origin || adapter.descriptor.capability !== request.type || profile.capability !== request.type) {
      throw new StudioError('provider_boundary', '运行模式与适配器来源或能力不匹配', 409);
    }
    const account = profile.accountGroup || [profile.adapterId, new URL(profile.baseUrl || 'https://mock.invalid').origin, profile.secretRef ?? 'mock'].join('/');
    const release = await this.slots[request.type].take(account, profile.limits.concurrency, signal);
    try {
      const key = origin === 'real_provider' && profile.secretRef ? await this.keys.get(profile.secretRef) : undefined;
      if (origin === 'real_provider' && !key) throw new StudioError('missing_key', '此运行冻结的 API Key 已缺失，请恢复该密钥或以新配置启动运行', 409);
      for (let retry = 0; ; retry++) {
        const id = stableId(`${run.id}/${task.id}/${task.generation}/${slot}/${retry}`);
        const existing = this.repo.get<CallRecord>('call', id);
        if (existing?.state === 'rejected' && existing.error?.code === 'provider_rate_limit' && retry < profile.limits.retries) continue;
        try { return await this.attempt(request, context, adapter, id, key, existing); }
        catch (error) {
          if (!(error instanceof StudioError) || error.details.code !== 'provider_rate_limit' ||
              this.repo.get<CallRecord>('call', id)?.state !== 'rejected' || retry >= profile.limits.retries) throw error;
          await wait(backoff(retry, error.retryAfterMs), undefined, { signal });
        }
      }
    } finally { release(); }
  }

  private async attempt(request: ModelRequest, context: GatewayContext, adapter: ProviderAdapter, id: string, key?: string, existing?: CallRecord) {
    const { run, task, profile, signal } = context;
    const origin = adapter.descriptor.origin;
    const save = (record: CallRecord) => this.repo.save('call', { ...record, updatedAt: now() }, run.projectId, run.id);
    if (existing?.state === 'succeeded') return existing.output as CallValue;
    if (existing?.state === 'unknown_submission' || (existing && !existing.job && origin === 'real_provider' &&
        ['submitting', 'downloading', 'validating', 'failed'].includes(existing.state))) {
      const error = uncertain();
      if (existing) save({ ...existing, state: 'unknown_submission', error: error.details });
      throw error;
    }
    if (existing && (existing.terminalJob || existing.state === 'rejected')) {
      const failure = existing.error;
      throw new StudioError(failure?.code ?? 'provider_finished', failure?.message ?? '该任务已结束，请显式重试', failure?.status ?? 409, failure?.retryable);
    }
    if (run.paused && !existing?.job) throw new StudioError('run_paused', '运行已暂停', 409, true);
    signal.throwIfAborted();
    const seconds = request.type === 'video' ? request.durationMs / 1000 : 0;
    const cost = profile.pricing;
    const units = cost?.unit === 'second' ? seconds : cost?.unit === 'image' && request.type === 'image' ? request.count ?? 1 : 1;
    let record = existing ?? this.repo.reserve({
      id, schemaVersion: 1, projectId: run.projectId, runId: run.id, nodeId: task.id, attemptId: task.attemptId ?? '',
      profileId: profile.id, profileRevision: profile.revision, capability: request.type, origin, state: 'reserved', generation: task.generation,
      createdAt: now(), updatedAt: now(), requestedSeconds: seconds, currency: cost?.currency ?? run.snapshot.budget.currency,
      estimateMicros: origin === 'real_provider' && cost ? Math.ceil(amountMicros(cost.amount) * units) : undefined
    }, run.snapshot.budget, context.projectBudget);
    const modelContext: ModelContext = { profile, key, signal, requestId: id };
    const persist = (change: Partial<CallRecord>, message?: string, progress?: number) => {
      record = save({ ...record, ...change });
      if (message) context.update(message, record, progress);
    };
    try {
      let result: ModelResult | undefined;
      if (!record.job) {
        persist({ state: 'submitting' }, origin === 'mock' ? '正在生成模拟工件' : '已预留预算，正在提交供应商请求');
        const submitted = await adapter.submit(request, modelContext);
        if ('job' in submitted) {
          persist({ state: 'submitted', job: submitted.job, providerRequestId: submitted.requestId }, '已保存供应商任务 ID，等待结果');
        } else {
          result = submitted.result;
          persist({ state: 'downloading', usage: result.usage, providerRequestId: result.requestId });
        }
      }
      if (record.job && !result) {
        const job = record.job;
        if (!adapter.poll) throw new StudioError('provider_protocol', '适配器缺少查询方法', 500);
        let delay = existing ? 0 : this.pollIntervalOverride ?? job.pollAfterMs ?? 10000;
        for (;;) {
          signal.throwIfAborted();
          if (job.expiresAt && Date.parse(job.expiresAt) <= Date.now()) {
            persist({ terminalJob: true });
            throw new StudioError('job_expired', '供应商任务已过期，请核对计费后显式重新生成', 409);
          }
          if (delay) await wait(delay, undefined, { signal });
          const poll = await withBackoff(() => adapter.poll!(job, modelContext), profile.limits.retries, signal);
          if (poll.state === 'succeeded' && poll.result) { result = poll.result; break; }
          if (poll.state === 'failed' || poll.state === 'cancelled' || poll.state === 'unknown') {
            persist({ terminalJob: true });
            throw poll.error ?? new StudioError('job_' + poll.state,
              poll.state === 'unknown' ? '供应商无法查询此任务，可能已过期' : '供应商任务已结束且未返回媒体', 422);
          }
          delay = this.pollIntervalOverride ?? poll.nextPollAfterMs ?? job.pollAfterMs ?? 10000;
          const message = poll.state === 'queued' ? '供应商排队中' : '供应商生成中';
          persist({ state: 'polling' }, message + (poll.progress === undefined ? ' · 进度未知' : ''), poll.progress);
        }
      }
      if (!result) throw new StudioError('provider_payload', '供应商未返回结果', 502);
      if (result.usage || result.requestId) persist({ usage: result.usage ?? record.usage, providerRequestId: result.requestId ?? record.providerRequestId });
      const ids: string[] = [];
      if (request.type !== 'text') {
        if (!result.outputs?.length) throw new StudioError('media_missing', '供应商未返回可验证的媒体文件', 422);
        persist({ state: 'downloading' }, '正在下载并校验媒体');
        for (const [index, output] of result.outputs.entries()) {
          if (output.kind !== request.type) throw new StudioError('media_kind', '供应商媒体类型与请求能力不符', 422);
          const item = await this.store(output, context, stableId(`${id}/artifact/${index}`), record);
          ids.push(item.id);
        }
        persist({ state: 'validating' });
      }
      const value = { text: result.text === undefined ? undefined : sanitize(result.text, key), artifactIds: ids };
      persist({ state: 'succeeded', output: value, error: undefined }, '调用完成，结果已保存');
      return value;
    } catch (error) {
      if (signal.aborted && run.cancelled) {
        if (record.job && adapter.cancel) {
          await adapter.cancel(record.job, { ...modelContext, signal: AbortSignal.timeout(8000) }).catch(() => {});
        }
        persist({ state: 'cancelled' }, record.job ? '已停止本地等待，供应商任务仍可能计费' : '已停止本地调用，提交可能已发生');
        throw signal.reason;
      }
      const failure = describeError(error);
      const ambiguous = record.state === 'submitting' && origin === 'real_provider' &&
        (signal.aborted || ['provider_network', 'provider_unavailable', 'provider_payload', 'internal', 'interrupted'].includes(failure.code));
      if (ambiguous) {
        const reason = uncertain();
        persist({ state: 'unknown_submission', error: reason.details }, reason.message);
        throw reason;
      }
      if (signal.aborted) throw signal.reason;
      const rejected = record.state === 'submitting' && ['provider_rate_limit', 'provider_auth', 'provider_request',
        'provider_moderation', 'provider_redirect', 'provider_quota', 'video_parameters', 'frame_required'].includes(failure.code);
      persist({ state: rejected ? 'rejected' : 'failed', error: failure });
      throw error;
    }
  }

  private store(output: RemoteOutput, context: GatewayContext, id: string, record: CallRecord) {
    const { run, task, signal, profile } = context;
    if (output.type === 'fixture' && run.snapshot.source !== 'mock') throw new StudioError('mock_forbidden', '真实运行拒绝模拟素材', 422);
    if (output.type !== 'fixture' && run.snapshot.source === 'mock') throw new StudioError('mock_isolation', '模拟运行拒绝调用网络或读取外部生成素材', 422);
    const max = limits[output.kind];
    const initialMime = output.kind === 'video' ? 'video/mp4' : 'image/png';
    return this.artifacts.put({
      id, projectId: run.projectId, runId: run.id, nodeId: task.id, attemptId: task.attemptId, origin: record.origin,
      kind: context.kind ?? (output.kind === 'video' ? 'clip' : 'image'), mimeType: initialMime,
      name: (record.origin === 'mock' ? 'MOCK-' : '') + task.id,
      parentArtifactIds: context.parents, metadata: { profileId: profile.id, modelId: profile.modelId,
        profileRevision: profile.revision, adapterId: profile.adapterId, providerJobId: record.job?.providerJobId }
    }, async path => {
      if (output.type === 'fixture') await this.media.fixture(path, output.kind, output.durationMs ?? 1000, signal);
      if (output.type === 'url') {
        await withBackoff(() => this.download(output.url, path, output.kind, max, signal), profile.limits.retries, signal,
          async () => { const fs = await import('node:fs/promises'); await fs.rm(path, { force: true }); });
      }
      if (output.type === 'base64') {
        const data = output.data.replace(/^data:[\w/+.-]+;base64,/i, '');
        if (data.length > Math.ceil(max / 3) * 4 + 4 || !/^[\w+/]+={0,2}$/.test(data)) throw new StudioError('media_invalid', 'Base64 素材超限或格式无效', 422);
        await writeFile(path, Buffer.from(data, 'base64'), { flag: 'wx' });
      }
      const mimeType = await sniff(path, output.kind);
      const metadata = output.kind === 'video' ? { info: await this.media.probe(path, signal) } : await this.media.imageInfo(path, signal);
      return { mimeType, metadata };
    });
  }
}

function uncertain() {
  return new StudioError('unknown_submission', '无法确认供应商是否受理，可能已计费。请先核对账单或供应商任务，再确认重试。', 409);
}
function backoff(attempt: number, retryAfterMs?: number) {
  return Math.max(Math.min(30000, 750 * 2 ** attempt) + Math.floor(Math.random() * 350), retryAfterMs ?? 0);
}
async function withBackoff<T>(work: () => Promise<T>, retries: number, signal: AbortSignal, clear?: () => Promise<void>): Promise<T> {
  for (let count = 0; ; count++) {
    signal.throwIfAborted();
    try { return await work(); } catch (error) {
      if (!(error instanceof StudioError) || !error.details.retryable || count >= retries) throw error;
      await clear?.();
      await wait(backoff(count, error.retryAfterMs), undefined, { signal });
    }
  }
}
export function stableId(value: string) {
  const digest = createHash('sha256').update(value).digest('hex');
  const variant = ((Number.parseInt(digest[16], 16) & 3) | 8).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
