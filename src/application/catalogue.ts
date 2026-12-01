import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Template } from '../contracts/entities';
import { code, policySchema, profileSchema, uuid, workflowSchema, type Policy, type Profile, type ProfileInput, type Workflow } from '../contracts/schemas';
import { now, sortWorkflow, StudioError } from '../domain/rules';
import type { RepositoryPort, SecretStore } from '../engine/ports';
import type { AgentRegistry } from '../engine/registry';
import { endpoint } from '../providers/http-adapters';
import type { ProviderRegistry } from '../providers/protocol';
import { newRecord } from '../storage/repository';

export const preferencesSchema = z.object({
  allowLocalHttp: z.boolean().default(false), assetDirectory: z.string().max(1000).optional(),
  ffmpegDirectory: z.string().max(1000).optional(), theme: z.enum(['light', 'dark', 'system']).default('light'),
  workflowId: code.default('legal-drama-default'), policyId: code.default('default-policy')
});
export type Preferences = z.infer<typeof preferencesSchema>;
export const templateEditSchema = z.object({ system: z.string().trim().min(1).max(20000).optional(), enabled: z.boolean().optional(), modelProfileId: uuid.nullable().optional() });
const versionKey = (id: string, version: number) => id + '@' + version;

export class Catalogue {
  private readonly bundledWorkflows: Workflow[] = [];
  private readonly bundledPolicies: Policy[] = [];
  private readonly bundledTemplates: Template[] = [];
  constructor(private readonly repo: RepositoryPort, readonly agents: AgentRegistry, readonly providers: ProviderRegistry,
    private readonly keys: SecretStore, private readonly allowEnvironment: boolean) {}

  async load(resources: string) {
    const groups = await Promise.all(['workflows', 'policies', 'prompts'].map(async directory =>
      Promise.all((await readdir(join(resources, directory))).filter(file => file.endsWith('.json'))
        .map(async file => ({ file, value: JSON.parse(await readFile(join(resources, directory, file), 'utf8')) as unknown })))));
    for (const input of groups[0]) {
      const workflow = workflowSchema.parse(input.value);
      this.validateWorkflow(workflow);
      this.bundledWorkflows.push(workflow);
    }
    for (const input of groups[1]) this.bundledPolicies.push(policySchema.parse(input.value));
    for (const input of groups[2]) {
      const version = Number(/\.v(\d+)\.json$/.exec(input.file)?.[1] ?? 1);
      for (const [id, system] of Object.entries(z.record(code, z.string().min(1).max(20000)).parse(input.value))) {
        this.agents.get(id);
        this.bundledTemplates.push({ id, version, system, enabled: true });
      }
    }
  }
  preferences() { return preferencesSchema.parse(this.repo.get('config', 'preferences') ?? {}); }
  savePreferences(change: Partial<Preferences>) {
    const next = preferencesSchema.parse({ ...this.preferences(), ...change });
    this.workflow(next.workflowId);
    this.policy(next.policyId);
    this.repo.save('config', { id: 'preferences', ...next });
    return next;
  }
  workflows() { return [...this.bundledWorkflows, ...this.records<Workflow>('workflow')].sort((a, b) => b.version - a.version); }
  workflow(id: string, version?: number) {
    const workflow = this.workflows().find(entry => entry.id === id && (version === undefined || entry.version === version));
    if (!workflow) throw new StudioError('workflow_missing', '找不到此工作流版本', 404);
    return workflow;
  }
  saveWorkflow(input: Workflow) {
    const value = workflowSchema.parse(input);
    this.validateWorkflow(value);
    if (this.workflows().some(entry => entry.id === value.id && entry.version === value.version)) {
      throw new StudioError('workflow_exists', '工作流版本已存在，请提高版本号', 409);
    }
    this.repo.save('workflow', { id: versionKey(value.id, value.version), value });
    return value;
  }
  policies() { return [...this.bundledPolicies, ...this.records<Policy>('policy')].sort((a, b) => b.version - a.version); }
  policy(id: string, version?: number) {
    const result = this.policies().find(entry => entry.id === id && (version === undefined || entry.version === version));
    if (!result) throw new StudioError('policy_missing', '找不到此创作策略版本', 404);
    return result;
  }
  savePolicy(input: Policy) {
    const value = policySchema.parse(input);
    if (this.policies().some(entry => entry.id === value.id && entry.version === value.version)) throw new StudioError('policy_exists', '此策略版本已存在', 409);
    this.repo.save('policy', { id: versionKey(value.id, value.version), value });
    return value;
  }
  templates(id: string): Template[] {
    const executor = this.agents.get(id);
    const fallback: Template = { id, version: 1, system: '', enabled: true };
    const versions = this.bundledTemplates.filter(template => template.id === id);
    return [...(versions.length ? versions : [fallback]), ...this.records<Template>('template').filter(template => template.id === executor.id)]
      .sort((first, second) => second.version - first.version);
  }
  saveTemplate(id: string, input: z.infer<typeof templateEditSchema>) {
    const before = this.templates(id)[0];
    const value = { ...before, ...input, version: before.version + 1, modelProfileId: input.modelProfileId === null ? undefined : input.modelProfileId ?? before.modelProfileId };
    if (value.modelProfileId) {
      const profile = this.profile(value.modelProfileId);
      if (profile.capability !== this.agents.get(id).capability) throw new StudioError('profile_capability', '模型能力与角色不匹配', 422);
    }
    this.repo.save('template', { id: versionKey(id, value.version), value });
    return value;
  }
  profiles() { return this.repo.list<Profile>('profile'); }
  profile(id: string) {
    const result = this.repo.get<Profile>('profile', id);
    if (!result) throw new StudioError('profile_missing', '找不到模型配置', 404);
    return result;
  }
  saveProfile(input: ProfileInput, id: string = randomUUID(), removeKey = false) {
    const before = this.repo.get<Profile>('profile', id);
    const config = profileSchema.parse({ ...input, secretRef: removeKey ? undefined : input.secretRef ?? before?.secretRef,
      lastFour: removeKey ? undefined : input.lastFour ?? before?.lastFour });
    const adapter = this.providers.get(config.adapterId).descriptor;
    if (adapter.capability !== config.capability || adapter.origin !== 'real_provider') {
      throw new StudioError('profile_capability', '真实模型配置的适配器能力不匹配');
    }
    endpoint(config.baseUrl, this.preferences().allowLocalHttp);
    if (!this.allowEnvironment && config.secretRef?.startsWith('env:')) throw new StudioError('secret_ref', '桌面凭据应通过系统密钥入口写入');
    if (config.pricing && ((config.pricing.unit === 'second' && config.capability !== 'video') ||
        (config.pricing.unit === 'image' && config.capability !== 'image'))) {
      throw new StudioError('pricing_unit', '计费单位与模型能力不匹配');
    }
    const record = { ...newRecord(id), ...config, revision: (before?.revision ?? 0) + 1, createdAt: before?.createdAt ?? now() };
    return this.repo.transaction(() => {
      if (record.isDefault) {
        for (const profile of this.profiles()) {
          if (profile.capability === record.capability && profile.id !== id && profile.isDefault) this.storeProfile({ ...profile, isDefault: false, revision: profile.revision + 1, updatedAt: now() });
        }
      }
      this.storeProfile(record);
      if (removeKey) this.repo.remove('profile-test', id);
      return record;
    });
  }
  async deleteProfile(id: string, onlyKey = false) {
    const existing = this.profile(id);
    const own = this.repo.list<{ id: string; value: Profile }>('profile-revision').filter(row => row.value.id === id);
    const otherKeys = new Set(this.repo.list<{ value: Profile }>('profile-revision').filter(row => row.value.id !== id).map(row => row.value.secretRef));
    const refs = new Set(own.map(record => record.value.secretRef).filter((ref): ref is string => !!ref && !otherKeys.has(ref)));
    for (const ref of refs) await this.keys.delete(ref);
    for (const record of own) this.repo.save('profile-revision', { ...record, value: { ...record.value, secretRef: undefined, lastFour: undefined } });
    if (onlyKey) {
      const { id: profileId, revision, schemaVersion, createdAt, updatedAt, ...config } = existing;
      void [revision, schemaVersion, createdAt, updatedAt];
      return this.saveProfile(config, profileId, true);
    }
    this.repo.remove('profile', id);
    this.repo.remove('profile-test', id);
  }
  async probe(id: string) {
    const profile = this.profile(id);
    const adapter = this.providers.get(profile.adapterId);
    const key = profile.secretRef && await this.keys.get(profile.secretRef);
    if (!key) throw new StudioError('missing_key', '请先保存此配置的 API Key', 409);
    if (!adapter.probe) return { state: 'requires_generation' as const, message: '此协议未提供免费探测。可显式授权小样本生成。' };
    const result = await adapter.probe({ profile, key, requestId: randomUUID(), signal: AbortSignal.timeout(profile.limits.timeoutMs) });
    const evidence = { id, profileRevision: profile.revision, at: now(), state: 'reachable' as const, ...result };
    this.repo.save('profile-test', evidence);
    return evidence;
  }
  profileEvidence(id: string) { return this.repo.get('profile-test', id); }

  private records<T>(kind: string) { return this.repo.list<{ value: T }>(kind).map(entry => entry.value); }
  private storeProfile(profile: Profile) {
    this.repo.save('profile', profile);
    this.repo.save('profile-revision', { id: versionKey(profile.id, profile.revision), value: profile });
  }
  private validateWorkflow(workflow: Workflow) {
    const nodes = sortWorkflow(workflow);
    for (const node of nodes) {
      const executor = this.agents.get(node.executor);
      const schema = z.toJSONSchema(executor.input, { io: 'input', unrepresentable: 'any' });
      const record = schema as { properties?: Record<string, unknown>; required?: string[] };
      if (record.required?.some(key => !Object.hasOwn(node.inputs, key))) {
        throw new StudioError('workflow_mapping', `工作流节点 ${node.id} 没有映射必需输入：${record.required.filter(key => !Object.hasOwn(node.inputs, key)).join('、')}`);
      }
      for (const ref of Object.values(node.inputs)) {
        const segments = ref.split('.');
        if (segments[0] !== '$nodes' || segments.length < 3) continue;
        const parent = nodes.find(item => item.id === segments[1])!;
        const type = z.toJSONSchema(this.agents.get(parent.executor).output, { io: 'output', unrepresentable: 'any' }) as { properties?: Record<string, unknown>; additionalProperties?: unknown };
        if (type.properties && type.additionalProperties === false && !Object.hasOwn(type.properties, segments[2])) {
          throw new StudioError('workflow_mapping', `节点 ${node.id} 引用了不存在的输出端口 ${ref}`);
        }
      }
    }
  }
}
