import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Artifact, CallRecord, FrozenRun, Run } from '../contracts/entities';
import { appVersion } from '../contracts/version';
import { budgetSchema, environmentSecretRef, profileSchema, settingsSchema, workflowSchema, type Capability, type Profile, type RunRequest } from '../contracts/schemas';
import { Catalogue, type Preferences } from '../application/catalogue';
import { Projects } from '../application/projects';
import { standardAgents } from '../agents/standard';
import { redactCase, sanitize, sortWorkflow, StudioError } from '../domain/rules';
import type { SecretStore } from '../engine/ports';
import { WorkflowEngine } from '../engine/workflow';
import { checkMediaDirectory, MediaTools } from '../media/ffmpeg';
import { Artifacts } from '../storage/artifacts';
import { Repository, newRecord } from '../storage/repository';
import { createProviderRegistry, endpoint } from '../providers/http-adapters';
import { mockProfileId, registerFixtures } from '../providers/mock';
import { Gateway, stableId } from '../providers/gateway';
import type { ProviderAdapter } from '../providers/protocol';
import type { Download } from '../storage/network-media';

export interface StudioOptions {
  data: string; resources: string; secrets?: SecretStore;
  allowEnvironment?: boolean; adapters?: ProviderAdapter[]; download?: Download; pollIntervalMs?: number;
}
export const environmentKeys: SecretStore = {
  async get(ref) { return environmentSecretRef.test(ref) ? process.env[ref.slice(4)]?.trim() : undefined; },
  async delete() { /* Environment variables are owned by the caller. */ }
};
const emptyKeys: SecretStore = { async get() { return undefined; }, async delete() {} };

export async function makeStudio(options: StudioOptions) {
  await mkdir(options.data, { recursive: true });
  const repo = new Repository(join(options.data, 'database.sqlite'));
  try {
    repo.claimOwner();
    const keys = options.secrets ?? (options.allowEnvironment ? environmentKeys : emptyKeys);
    const artifacts = new Artifacts(repo, options.data);
    const getPrefs = () => repo.get<Preferences>('config', 'preferences');
    const findTools = async () => {
      const directory = getPrefs()?.ffmpegDirectory;
      return directory ? checkMediaDirectory(directory).catch(() => undefined) : undefined;
    };
    const toolPaths = await findTools();
    const media = new MediaTools(toolPaths?.ffmpeg, toolPaths?.ffprobe);
    const projects = new Projects(repo, artifacts, () => getPrefs()?.assetDirectory);
    const providers = createProviderRegistry(() => getPrefs()?.allowLocalHttp === true);
    const fixtures = JSON.parse(await readFile(join(options.resources, 'fixtures', 'responses.json'), 'utf8')) as Record<string, unknown>;
    registerFixtures(providers, fixtures);
    options.adapters?.forEach(adapter => providers.add(adapter));
    const agents = standardAgents(projects, artifacts, media);
    const catalogue = new Catalogue(repo, agents, providers, keys, options.allowEnvironment === true);
    await catalogue.load(options.resources);
    const gateway = new Gateway(repo, providers, keys, artifacts, media, options.download, options.pollIntervalMs);
    const engine = new WorkflowEngine(repo, agents, gateway, projects, projectId => {
      const project = projects.get(projectId);
      return project.enforceProjectBudget ? project.budget : undefined;
    });
    const sampleCase = await readFile(join(options.resources, 'fixtures', 'example-case.md'), 'utf8');
    const studio = new Studio(repo, projects, catalogue, engine, artifacts, media, gateway, keys, sampleCase);
    await Promise.all(projects.list().map(project => artifacts.sweep(project.id).catch(() => {})));
    engine.recover();
    return studio;
  } catch (error) { repo.close(); throw error; }
}

export class Studio {
  constructor(readonly repo: Repository, readonly projects: Projects, readonly catalogue: Catalogue,
    readonly engine: WorkflowEngine, readonly artifacts: Artifacts, readonly media: MediaTools, readonly gateway: Gateway,
    private readonly keys: SecretStore, readonly sampleCase: string) {}

  prepare(projectId: string, input: RunRequest) {
    const project = this.projects.get(projectId);
    const preferences = this.catalogue.preferences();
    const workflow = this.catalogue.workflow(input.workflowId ?? preferences.workflowId, input.workflowVersion);
    const policy = this.catalogue.policy(input.creativePolicyId ?? preferences.policyId, input.policyVersion);
    const settings = sanitize(settingsSchema.parse({ ...project.settings, ...input.settings }));
    if (input.source === 'live' && settings.creativeNotes) settings.creativeNotes = redactCase(settings.creativeNotes);
    const budget = budgetSchema.parse(input.budget);
    const live = input.source === 'live';
    const convert = input.mode !== 'full' && !!input.freeTextScript;
    const caseText = input.mode === 'video_only' || convert ? undefined : this.projects.currentSource(projectId)?.anonymized;
    if (input.mode !== 'video_only' && !convert && !caseText?.trim()) throw new StudioError('case_missing', '请先保存案例正文和脱敏版本', 422);
    const scriptId = input.scriptId ?? project.activeScriptId;
    const script = input.mode === 'video_only' && !convert && scriptId ? this.projects.script(projectId, scriptId) : undefined;
    if (input.mode === 'video_only' && !convert && script?.script.reviewStatus !== 'approved') {
      throw new StudioError('script_required', '视频任务需要审核通过的剧本，或需要转换审核的纯文本剧本', 422);
    }
    if (live && script?.source === 'mock') throw new StudioError('mock_forbidden', '真实运行不能以模拟剧本或模拟媒体作为输入', 422);
    const freeTextScript = convert ? redactCase(input.freeTextScript!) : undefined;
    const selected = sortWorkflow(workflow).filter(node => node.scope === 'both' || (node.scope === 'script' && input.mode !== 'video_only' && !convert) ||
      (node.scope === 'video' && input.mode !== 'script_only') || (node.scope === 'convert' && convert));
    if (!selected.length) throw new StudioError('workflow_scope', '所选工作流不含此运行模式的节点', 422);
    const available = new Set(selected.map(node => node.id));
    const allowedRef = (ref: string) => !ref.startsWith('$nodes.') || available.has(ref.slice(7).split('.')[0]);
    const nodes = selected.filter(node => !node.forEach || allowedRef(node.forEach)).map(node => ({
      ...node, dependsOn: node.dependsOn.filter(id => available.has(id)),
      inputs: Object.fromEntries(Object.entries(node.inputs).filter(([, ref]) => allowedRef(ref)))
    }));
    const templates: FrozenRun['templates'] = {};
    const models: FrozenRun['models'] = {};
    for (const node of nodes) {
      const executor = this.catalogue.agents.get(node.executor);
      const template = this.catalogue.templates(node.executor).find(item => node.templateVersion === undefined || item.version === node.templateVersion);
      if (!template) throw new StudioError('missing_template', `找不到 ${node.label} 的提示词版本`, 422);
      if (executor.capability === 'text' && !template.system) throw new StudioError('missing_template', `请为 ${node.label} 保存提示词模板`, 422);
      templates[node.id] = template;
      if (!executor.capability || (node.optional && !template.enabled)) continue;
      const capability = executor.capability;
      const specified = input.modelBindings[node.id] ?? input.modelBindings[node.executor] ??
        (node.modelBinding ? input.modelBindings[node.modelBinding] : undefined) ?? input.modelBindings[capability] ?? template.modelProfileId;
      if (!live) {
        const adapterId = input.mockBindings[capability] ?? mockProfileId(capability);
        const descriptor = this.catalogue.providers.get(adapterId).descriptor;
        if (descriptor.origin !== 'mock' || descriptor.capability !== capability) {
          throw new StudioError('provider_boundary', '模拟运行只允许同能力的 fixture 适配器');
        }
        models[node.id] = fixtureProfile(capability, adapterId);
        continue;
      }
      const profile = specified ? this.catalogue.profile(specified) : this.catalogue.profiles().find(item => item.capability === capability && item.isDefault && item.enabled);
      if (!profile || !profile.enabled || profile.capability !== capability || !profile.secretRef) {
        throw new StudioError('model_binding', `请为「${node.label}」选择已启用且保存 API Key 的 ${capability} 模型`, 422);
      }
      endpoint(profile.baseUrl, preferences.allowLocalHttp);
      const desc = this.catalogue.providers.describe(profile);
      if (desc.capability !== capability || desc.origin !== 'real_provider') throw new StudioError('provider_boundary', '真实运行的适配器能力不匹配', 422);
      if (capability === 'video' && desc.resolutions && !desc.resolutions.includes(settings.resolution)) {
        throw new StudioError('video_resolution', `「${profile.name}」支持 ${desc.resolutions.join('、')}，请修改项目分辨率`, 422);
      }
      if (capability === 'video' && settings.audioMode === 'native_video_audio' && !desc.nativeAudio) {
        throw new StudioError('video_audio', `「${profile.name}」未声明原生音轨能力，请选择纯字幕模式`, 422);
      }
      if (profile.pricing && profile.pricing.currency !== budget.currency) throw new StudioError('budget_currency', `「${profile.name}」的计价币种与运行预算不符`, 422);
      models[node.id] = profile;
    }
    const distinct = [...new Map(Object.values(models).map(profile => [profile.id, profile])).values()];
    const profiles = distinct.map(profile => ({
      id: profile.id, revision: profile.revision, name: profile.name, adapterId: profile.adapterId, modelId: profile.modelId,
      capability: profile.capability, destination: profile.baseUrl, pricing: profile.pricing,
      inputType: profile.capability === 'text' ? '脱敏案例、剧本及中间文本' :
        profile.capability === 'image' ? '分镜描述与已选参考图' : '分镜描述及适配器支持的首帧',
      descriptor: this.catalogue.providers.describe(profile)
    }));
    const declared = Object.fromEntries(script?.script.characters.flatMap(character => {
      const ref = character.referenceArtifactIds[0];
      return ref ? [[character.id, ref]] : [];
    }) ?? []);
    const references = { ...declared, ...project.references };
    for (const id of Object.values(references)) {
      const artifact = this.artifacts.get(id);
      if (!artifact?.mimeType.startsWith('image/') || artifact.projectId !== projectId) {
        throw new StudioError('reference_invalid', '剧本或项目含无法读取的参考图，请修正其素材引用', 422);
      }
    }
    if (live && Object.values(references).some(id => this.artifacts.get(id)?.origin === 'mock')) {
      throw new StudioError('mock_forbidden', '项目锁定了模拟参考图，请先解除锁定或更换图片', 422);
    }
    const snapshot: FrozenRun = { mode: input.mode, source: input.source, settings, budget, workflow: { ...workflow, nodes }, policy, templates, models,
      caseText: caseText ? sanitize(caseText) : undefined, script, freeTextScript: freeTextScript ? sanitize(freeTextScript) : undefined, references };
    const consentDigest = digest(snapshot);
    return {
      snapshot, consentDigest, profiles, requiredUnknownConfirmation: distinct.some(profile => !profile.pricing),
      preview: caseText ? sanitize(caseText) : freeTextScript ? sanitize(freeTextScript) : script?.markdown,
      textContext: { settings, policy },
      references: Object.entries(references).map(([characterId, artifactId]) => ({ characterId, artifactId, name: this.artifacts.get(artifactId)?.fileName })),
      workflow: { id: workflow.id, version: workflow.version }, policy: { id: policy.id, version: policy.version }, budget
    };
  }
  start(projectId: string, input: RunRequest, requestId?: string) {
    const idemId = requestId ? stableId(`request/${projectId}/${requestId}`) : undefined;
    const fingerprint = digest(input);
    const queued = idemId ? this.repo.get<{ runId: string; fingerprint: string }>('idempotency', idemId) : undefined;
    if (queued) {
      if (queued.fingerprint !== fingerprint) throw new StudioError('idempotency_conflict', '请求 ID 已用于另一份参数', 409);
      return this.engine.get(queued.runId);
    }
    const prepared = this.prepare(projectId, input);
    if (input.source === 'live') {
      if (!input.confirmed || input.consentDigest !== prepared.consentDigest) {
        throw new StudioError('consent_required', '需先核对外发数据、接收方和预算，再确认当前快照', 409);
      }
      if (prepared.requiredUnknownConfirmation && !input.budget.acceptUnknown) {
        throw new StudioError('budget_unknown', '模型费用有未知项，请确认未知费用和次数/时长限制', 409);
      }
    }
    return this.engine.start(projectId, prepared.snapshot, idemId ? runId => {
      this.repo.save('idempotency', { id: idemId, runId, fingerprint }, projectId, runId);
    } : undefined);
  }
  usage(runId: string) {
    const run = this.engine.get(runId);
    const calls = this.repo.list<CallRecord>('call', run.projectId, runId).reverse();
    const amounts: Record<string, { estimatedMicros: number; actualMicros: number; unknownCalls: number }> = {};
    for (const call of calls.filter(item => item.origin === 'real_provider' && item.state !== 'rejected')) {
      const group = amounts[call.currency] ??= { estimatedMicros: 0, actualMicros: 0, unknownCalls: 0 };
      if (call.usage?.amountMicros !== undefined && call.usage.currency === call.currency) group.actualMicros += call.usage.amountMicros;
      else if (call.estimateMicros !== undefined) group.estimatedMicros += call.estimateMicros;
      else group.unknownCalls++;
    }
    return { budget: run.snapshot.budget, amounts, calls, origin: run.snapshot.source };
  }
  async sample(profileId: string, projectId: string, confirmed: boolean, firstFrameId?: string, requestId?: string) {
    if (!confirmed) throw new StudioError('consent_required', '付费小样本需要显式授权', 409);
    const profile = this.catalogue.profile(profileId);
    const project = this.projects.get(projectId);
    if (!profile.enabled || !await this.checkSecret(profileId)) throw new StudioError('missing_key', '试生成需要启用模型并保存有效密钥', 422);
    const descriptor = this.catalogue.providers.describe(profile);
    if (descriptor.videoInput === 'first-frame' && !firstFrameId) throw new StudioError('frame_required', '请先从当前项目选择非模拟首帧', 422);
    if (firstFrameId) {
      const asset = this.artifact(firstFrameId);
      if (asset.projectId !== projectId || asset.origin === 'mock' || !asset.mimeType.startsWith('image/')) {
        throw new StudioError('reference_invalid', '试生成必须使用当前项目的非模拟图片', 422);
      }
    }
    const seconds = Math.max(2, descriptor.seconds?.[0] ?? 2);
    const settings = settingsSchema.parse({ ...project.settings, shotCount: 1, targetDurationMs: seconds * 1000,
      resolution: descriptor.resolutions?.[0] ?? project.settings.resolution });
    const budget = budgetSchema.parse({ acceptUnknown: true, currency: profile.pricing?.currency ?? 'CNY',
      maxCalls: 1, maxVideoJobs: 1, maxVideoSeconds: seconds });
    const workflow = workflowSchema.parse({ id: 'model-sample', title: '模型接入试生成', version: 1, nodes: [
      { id: 'sample', label: '一次小样本生成', executor: 'diagnostic.sample-' + profile.capability,
        inputs: { references: '$project.references', settings: '$run.settings' } }
    ] });
    const idemId = requestId ? stableId(`sample/${projectId}/${profileId}/${requestId}`) : undefined;
    const fingerprint = digest({ firstFrameId });
    const prior = idemId && this.repo.get<{ runId: string; fingerprint: string }>('idempotency', idemId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new StudioError('idempotency_conflict', '请求 ID 已用于另一张首帧', 409);
      return this.engine.get(prior.runId);
    }
    return this.engine.start(projectId, { mode: 'script_only', source: 'live', workflow, policy: this.catalogue.policy('default-policy'),
      budget, settings, templates: {}, models: { sample: { ...profile, limits: { ...profile.limits, retries: 0 } } },
      references: firstFrameId ? { sample: firstFrameId } : {} }, idemId ? runId => {
      this.repo.save('idempotency', { id: idemId, runId, fingerprint }, projectId, runId);
    } : undefined);
  }
  async checkSecret(profileId: string) {
    const profile = this.catalogue.profile(profileId);
    return profile.secretRef ? !!(await this.keys.get(profile.secretRef)) : false;
  }
  async changeSettings(input: Partial<Preferences>) {
    if (input.assetDirectory !== undefined && input.assetDirectory !== '') {
      if (!isAbsolute(input.assetDirectory)) throw new StudioError('storage_path', '素材根目录应为绝对路径');
      await mkdir(input.assetDirectory, { recursive: true });
    }
    const mediaPaths = input.ffmpegDirectory ? await checkMediaDirectory(input.ffmpegDirectory) : undefined;
    const result = this.catalogue.savePreferences({ ...input, assetDirectory: input.assetDirectory === '' ? undefined : input.assetDirectory ?? this.catalogue.preferences().assetDirectory,
      ffmpegDirectory: input.ffmpegDirectory === '' ? undefined : input.ffmpegDirectory ?? this.catalogue.preferences().ffmpegDirectory });
    if (input.ffmpegDirectory !== undefined) this.media.configure(mediaPaths);
    return result;
  }
  async doctor() {
    const prefs = this.catalogue.preferences();
    let media = this.media;
    if (prefs.ffmpegDirectory) {
      const tools = await checkMediaDirectory(prefs.ffmpegDirectory).catch(() => undefined);
      if (tools) media = new MediaTools(tools.ffmpeg, tools.ffprobe);
    }
    return { service: 'legal-drama-studio', version: appVersion, backend: 'node', database: 'sqlite', platform: process.platform,
      architecture: process.arch, media: await media.doctor(), prefs };
  }
  result(run: Run) {
    const selected = Object.values(run.tasks).find(task => task.state === 'succeeded' &&
      run.snapshot.workflow.nodes.some(node => node.id === task.nodeId && node.executor === 'media.final-check'));
    return selected?.output;
  }
  artifact(id: string): Artifact {
    const artifact = this.artifacts.get(id);
    if (!artifact) throw new StudioError('artifact_missing', '素材不存在', 404);
    this.projects.get(artifact.projectId);
    return artifact;
  }
  async close() { await this.engine.close(); this.repo.close(); }
}
function fixtureProfile(capability: Capability, id: string): Profile {
  return { ...newRecord(id), ...profileSchema.parse({
    name: '模拟测试', capability, adapterId: id, modelId: 'fixture-v1', baseUrl: '',
    limits: { timeoutMs: 90000, concurrency: capability === 'video' ? 1 : 2, retries: 0 }
  }), revision: 1 };
}
function digest(value: unknown) {
  const data = JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([first], [second]) => first.localeCompare(second)));
  });
  return createHash('sha256').update(data).digest('hex');
}
