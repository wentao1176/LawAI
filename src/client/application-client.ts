import type { Artifact, CallRecord, CaseSource, Failure, Project, Run, RunEvent, ScriptVersion } from '../contracts/entities';
import type { Budget, Policy, Profile, ProfileInput, RunRequest, Shot, Workflow } from '../contracts/schemas';
import type { AdapterDescriptor } from '../providers/protocol';

export type PublicProfile = Omit<Profile, 'secretRef'> & { hasKey: boolean; testEvidence?: { state: string; profileRevision: number; modelListed?: boolean } };
export interface Connection { origin: string; token: string }
export interface Page<T> { items: T[]; total: number; nextOffset: number | null }
export type RunListItem = Pick<Run, 'id' | 'state' | 'createdAt' | 'updatedAt' | 'projectId' | 'review'> &
  Pick<Run['snapshot'], 'mode' | 'source'>;
export type RunView = Omit<Run, 'snapshot'> & { snapshot: Omit<Run['snapshot'], 'models'> & { models: Record<string, PublicProfile> };
  shots: Shot[]; result?: { finalId: string; subtitleId: string; vttId: string; manifestId: string; actualAudioMode: string;
    incomplete: boolean; clipCount: number; info: { width: number; height: number; durationMs: number; audio: boolean; codec: string } } };
export interface UsageView {
  budget: Budget; amounts: Record<string, { actualMicros: number; estimatedMicros: number; unknownCalls: number }>;
  calls: CallRecord[]; origin: 'mock' | 'live';
}
export interface RunPlan {
  consentDigest: string; requiredUnknownConfirmation: boolean; preview?: string; budget: Budget;
  textContext?: unknown;
  profiles: { id: string; revision: number; name: string; modelId: string; capability: string; adapterId: string;
    destination: string; pricing?: ProfileInput['pricing']; inputType: string; descriptor: AdapterDescriptor }[];
  references: { characterId: string; artifactId: string; name?: string }[];
  workflow: { id: string; version: number }; policy: { id: string; version: number };
}
export class ApiError extends Error {
  constructor(readonly failure: Failure) { super(failure.message); }
}
export class ApplicationClient {
  constructor(readonly connection: Connection, private readonly transport: typeof fetch = globalThis.fetch.bind(globalThis)) {}
  private url(path: string) { return this.connection.origin + '/api/v1' + path; }
  async request<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>, signal?: AbortSignal): Promise<T> {
    const binary = body instanceof Blob;
    const response = await this.transport(this.url(path), {
      method, signal,
      headers: { Authorization: 'Bearer ' + this.connection.token, Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': binary ? body.type || 'application/octet-stream' : 'application/json' } : {}), ...extraHeaders },
      body: body === undefined ? undefined : binary ? body : JSON.stringify(body)
    });
    if (!response.ok) throw await this.error(response);
    return await response.json() as T;
  }
  private async error(response: Response) {
    const data = await response.json().catch(() => null) as { error?: Failure } | null;
    return new ApiError(data?.error ?? { code: 'http', status: response.status, retryable: response.status >= 500,
      message: '后台请求失败（HTTP ' + response.status + '）' });
  }
  get<T>(path: string) { return this.request<T>('GET', path); }
  post<T>(path: string, value?: unknown) { return this.request<T>('POST', path, value); }
  patch<T>(path: string, value: unknown) { return this.request<T>('PATCH', path, value); }
  remove<T>(path: string) { return this.request<T>('DELETE', path); }
  async page<T>(path: string) {
    const items: T[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const result: Page<T> = await this.get<Page<T>>(`${path}${path.includes('?') ? '&' : '?'}limit=500&offset=${offset}`);
      items.push(...result.items);
      offset = result.nextOffset;
    }
    return items;
  }
  projects() { return this.page<Project>('/projects'); }
  project(id: string) { return this.get<{ project: Project; source: CaseSource | null }>(`/projects/${id}`); }
  scripts(projectId: string) { return this.page<ScriptVersion>(`/projects/${projectId}/scripts`); }
  artifacts(projectId: string) { return this.page<Artifact>(`/projects/${projectId}/artifacts`); }
  runs(projectId: string) { return this.page<RunListItem>(`/projects/${projectId}/runs`); }
  models() { return this.page<PublicProfile>('/model-profiles'); }
  adapters() { return this.page<AdapterDescriptor>('/adapters'); }
  workflows() { return this.page<Workflow>('/workflows'); }
  policies() { return this.page<Policy>('/policies'); }
  run(id: string, signal?: AbortSignal) { return this.request<RunView>('GET', `/runs/${id}`, undefined, undefined, signal); }
  usage(id: string) { return this.get<UsageView>(`/runs/${id}/usage`); }
  plan(projectId: string, input: RunRequest) { return this.post<RunPlan>(`/projects/${projectId}/run-plan`, input); }
  start(projectId: string, input: RunRequest, requestId: string) {
    return this.request<{ id: string; state: Run['state'] }>('POST', `/projects/${projectId}/runs`, input, { 'Idempotency-Key': requestId });
  }
  async mediaUrl(artifactId: string, download = false) {
    const { url } = await this.post<{ url: string }>(`/artifacts/${artifactId}/ticket`);
    return this.connection.origin + url + (download ? '&download=1' : '');
  }
  upload(projectId: string, file: File) {
    return this.request<Artifact>('POST', `/projects/${projectId}/artifacts?name=${encodeURIComponent(file.name)}`, file);
  }
  importProject(file: File) { return this.request<Project>('POST', '/imports', new Blob([file], { type: 'application/zip' })); }
  control(runId: string, action: 'pause' | 'resume' | 'cancel') { return this.post<RunView>(`/runs/${runId}/${action}`); }

  async events(id: string, config: {
    after?: number; signal: AbortSignal; onEvent: (event: RunEvent) => void; onConnection?: (connected: boolean) => void
  }) {
    let cursor = config.after ?? 0;
    let backoff = 250;
    const { signal } = config;
    while (!signal.aborted) {
      try {
        const response = await this.transport(this.url(`/runs/${id}/events`), {
          signal, headers: { Authorization: 'Bearer ' + this.connection.token, 'Last-Event-ID': String(cursor),
            Accept: 'text/event-stream' }, cache: 'no-store'
        });
        if (!response.ok) throw await this.error(response);
        if (!response.body) throw new Error('事件流缺少内容');
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        config.onConnection?.(true);
        backoff = 250;
        let buffer = '';
        try {
          while (!signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer = (buffer + chunk.value).replaceAll('\r\n', '\n');
            let separator: number;
            while ((separator = buffer.indexOf('\n\n')) !== -1) {
              const frame = buffer.slice(0, separator);
              buffer = buffer.slice(separator + 2);
              const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
              if (!data) continue;
              const event = JSON.parse(data) as RunEvent;
              if (Number.isSafeInteger(event.eventId) && event.eventId > cursor) {
                cursor = event.eventId;
                config.onEvent(event);
              }
            }
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && [401, 403, 404].includes(error.failure.status)) throw error;
      }
      if (signal.aborted) return;
      config.onConnection?.(false);
      await timer(backoff, signal);
      backoff = Math.min(5000, backoff * 2);
    }
  }
}
function timer(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timeout); signal.removeEventListener('abort', done); resolve(); };
    const timeout = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
