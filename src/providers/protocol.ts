import type { JobHandle, Usage } from '../contracts/entities';
import type { Capability, ProfileInput, Settings } from '../contracts/schemas';
import { StudioError } from '../domain/rules';

export interface AdapterDescriptor {
  id: string; title: string; capability: Capability; origin: 'mock' | 'real_provider';
  exampleUrl?: string; exampleModel?: string; probe: boolean; async: boolean; cancellation: boolean;
  service?: string; exampleRegion?: string; exampleModels?: string[];
  jsonModes?: NonNullable<ProfileInput['parameters']['jsonMode']>[]; thinking?: boolean;
  referenceImages?: number; videoInput?: 'text' | 'first-frame'; tailFrame?: boolean; nativeAudio?: boolean;
  videoInputs?: ('text' | 'first-frame')[];
  seedanceVersions?: NonNullable<ProfileInput['parameters']['seedanceVersion']>[];
  resolutions?: Settings['resolution'][]; seconds?: [number, number];
}
export type ModelRequest =
  | { type: 'text'; system: string; input: unknown; outputSchema: Record<string, unknown>; fixture?: string; jsonMode?: 'plain' }
  | { type: 'image'; prompt: string; width: number; height: number; referenceImages: string[]; count?: number }
  | { type: 'video'; prompt: string; durationMs: number; resolution: Settings['resolution']; aspectRatio: Settings['aspectRatio'];
      audioMode: Settings['audioMode']; firstFrame?: string; lastFrame?: string; references?: string[] };
export interface ModelContext { profile: ProfileInput; key?: string; signal: AbortSignal; requestId: string }
export type RemoteOutput =
  | { type: 'url'; url: string; kind: 'video' | 'image' }
  | { type: 'base64'; data: string; kind: 'video' | 'image' }
  | { type: 'fixture'; kind: 'video' | 'image'; durationMs?: number };
export interface ModelResult { text?: string; outputs?: RemoteOutput[]; usage?: Usage; requestId?: string }
export type Submission = { result: ModelResult } | { job: JobHandle; requestId?: string };
export interface PollResult {
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown'; message?: string;
  progress?: number; result?: ModelResult; error?: StudioError; nextPollAfterMs?: number;
}
export interface ProviderAdapter {
  descriptor: AdapterDescriptor;
  describe?(profile: ProfileInput): AdapterDescriptor;
  submit(request: ModelRequest, context: ModelContext): Promise<Submission>;
  probe?(context: ModelContext): Promise<{ models: string[]; modelListed: boolean }>;
  poll?(job: JobHandle, context: ModelContext): Promise<PollResult>;
  cancel?(job: JobHandle, context: ModelContext): Promise<void>;
}

export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();
  add(adapter: ProviderAdapter) {
    if (this.adapters.has(adapter.descriptor.id)) throw new StudioError('adapter_exists', '适配器 ID 已注册');
    this.adapters.set(adapter.descriptor.id, adapter);
  }
  get(id: string) {
    const adapter = this.adapters.get(id);
    if (!adapter) throw new StudioError('adapter_missing', '未注册的模型适配器：' + id);
    return adapter;
  }
  describe(profile: ProfileInput) {
    const adapter = this.get(profile.adapterId);
    return adapter.describe?.(profile) ?? adapter.descriptor;
  }
  list() { return Array.from(this.adapters.values(), adapter => adapter.descriptor); }
}
