import { copyFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Artifact, MediaInfo, Run } from '../contracts/entities';
import {
  caseFactsSchema, charactersSchema, characterSchema, creativeSchema, legalSchema, plotSchema, reviewSchema,
  scriptSchema, shotSchema, shotsSchema, uuid, type Script, type Shot
} from '../contracts/schemas';
import { sanitize, StudioError } from '../domain/rules';
import { AgentRegistry, type NodeContext } from '../engine/registry';
import { Slots } from '../engine/concurrency';
import type { Projects } from '../application/projects';
import { Artifacts, sniff } from '../storage/artifacts';
import { captions, dimensions, type MediaTools } from '../media/ffmpeg';
import { stableId } from '../providers/gateway';

const data = z.record(z.string(), z.unknown());
const loose = z.object({}).passthrough();
const scriptRef = z.object({ id: uuid, script: scriptSchema }).passthrough();
const shotWithFrame = z.object({ shot: shotSchema, frame: z.unknown().optional(), characters: z.array(characterSchema) });
const artRef = z.object({ artifactId: uuid, characterId: z.string().optional() });
const clipRef = z.object({ artifactId: uuid, shot: shotSchema });
const storyboard = shotsSchema.safeExtend({ scriptId: uuid, characters: z.array(characterSchema) });
const finalRef = z.object({ finalId: uuid, subtitleId: uuid, vttId: uuid, manifestId: uuid, incomplete: z.boolean(), actualAudioMode: z.string() }).passthrough();
const origin = (run: Run) => run.snapshot.source === 'mock' ? 'mock' as const : 'real_provider' as const;

async function structure<T>(schema: z.ZodType<T>, input: unknown, context: NodeContext, fixture: string, slot = 'text', system?: string) {
  const base = system ?? context.template?.system;
  if (!base) throw new StudioError('missing_template', '此子智能体缺少已冻结的提示词版本', 422);
  const outputSchema = z.toJSONSchema(schema, { io: 'input' });
  const errors: string[] = [];
  let diagnostic = '';
  for (let repair = 0; repair <= 1; repair++) {
    const result = await context.call({ type: 'text', fixture, outputSchema, input: repair ? { input, validation: errors } : input,
      jsonMode: repair ? 'plain' : undefined, system: repair ? base + '\n按校验信息重新生成符合结构的 JSON。' : base }, slot + '-' + repair)
      .catch(error => {
        if (repair === 0 && error instanceof StudioError && error.details.code === 'provider_request' &&
            context.run.snapshot.models[context.node.id]?.parameters.jsonMode && context.run.snapshot.models[context.node.id].parameters.jsonMode !== 'plain') {
          errors.push('供应商拒绝结构化请求参数，改用普通 JSON 文本。');
          return undefined;
        }
        throw error;
      });
    if (!result) continue;
    try {
      diagnostic = sanitize(result.text ?? '').slice(0, 600);
      const cleaned = (result.text ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
      const parsed = schema.safeParse(JSON.parse(cleaned));
      if (parsed.success) return parsed.data;
      errors.push(...parsed.error.issues.slice(0, 8).map(issue => `${issue.path.join('.')} ${issue.code}`));
    } catch { errors.push('响应不是合法 JSON'); }
  }
  // If validation fails, diagnostics can identify formatting without duplicating case text or model content in event logs.
  throw new StudioError('agent_output', `子智能体输出无法通过校验（${errors.join('、')}）。响应摘要长度 ${diagnostic.length} 字符，详情见该节点调用记录。`, 422, true);
}
function createTextStep<I, O>(registry: AgentRegistry, options: {
  id: string; label: string; input: z.ZodType<I>; output: z.ZodType<O>;
  finish?: (value: O, input: I, context: NodeContext) => O;
}) {
  registry.add({
    ...options, description: options.label + '，输出经结构化契约核验。', capability: 'text', tools: ['model.text'], timeoutMs: 300000,
    async execute(input, context) {
      const result = await structure(options.output, input, context, options.id.slice(6));
      return { output: options.finish ? options.finish(result, input, context) : result };
    }
  });
}
function contentText(context: NodeContext, extra: unknown) {
  return [context.template?.system, JSON.stringify(extra)].filter(Boolean).join('\n');
}
function canUse(artifact: Artifact | undefined, context: NodeContext) {
  if (!artifact || artifact.projectId !== context.run.projectId || !artifact.mimeType.startsWith('image/')) return false;
  return context.run.snapshot.source === 'mock' || artifact.origin !== 'mock';
}

export function standardAgents(projects: Projects, artifacts: Artifacts, media: MediaTools) {
  const registry = new AgentRegistry();
  const mediaQueue = new Slots(1);
  createTextStep(registry, {
    id: 'agent.case-parser', label: '案例解析', input: z.object({ caseText: z.string().min(1) }), output: caseFactsSchema,
    finish(value, input) {
      return { ...value, facts: value.facts.map(fact => {
        const index = fact.quote ? input.caseText.indexOf(fact.quote) : -1;
        return { id: fact.id, statement: fact.statement, quote: index === -1 ? '' : fact.quote,
          sourceStart: index === -1 ? undefined : index, sourceEnd: index === -1 ? undefined : index + fact.quote.length };
      }) };
    }
  });
  createTextStep(registry, {
    id: 'agent.legal', label: '法律争点分析', input: z.object({ facts: caseFactsSchema, settings: data }), output: legalSchema,
    finish(value, input) {
      const ids = new Set(input.facts.facts.filter(fact => fact.quote).map(fact => fact.id));
      return { ...value, jurisdiction: typeof input.settings.jurisdiction === 'string' && input.settings.jurisdiction ? input.settings.jurisdiction : '未知',
        applicableDate: typeof input.settings.applicableDate === 'string' && input.settings.applicableDate ? input.settings.applicableDate : '未知',
        judgment: value.judgment === '未知' || input.facts.facts.some(fact => fact.quote.includes(value.judgment)) ? value.judgment : '未知',
        issues: value.issues.map(issue => ({ ...issue, factRefs: issue.factRefs.filter(id => ids.has(id)) })),
        citations: value.citations.map(item => ({ ...item, source: '', verification: 'unverified' as const })) };
    }
  });
  createTextStep(registry, { id: 'agent.director', label: '导演策划', input: z.object({ facts: caseFactsSchema, legal: legalSchema, settings: data, policy: data }), output: creativeSchema });
  createTextStep(registry, { id: 'agent.characters', label: '人物设计', input: z.object({ facts: caseFactsSchema, plan: creativeSchema }), output: charactersSchema });
  createTextStep(registry, { id: 'agent.plot', label: '剧情编排', input: z.object({ facts: caseFactsSchema, legal: legalSchema, plan: creativeSchema }), output: plotSchema });
  createTextStep(registry, { id: 'agent.writer', label: '分场编剧',
    input: z.object({ facts: caseFactsSchema, legal: legalSchema, characters: charactersSchema, plot: plotSchema, plan: creativeSchema,
      settings: data, notes: z.string().optional() }), output: scriptSchema,
    finish(value) { return modelScript(value); }
  });
  registry.add({
    id: 'agent.reviewer', label: '法律与剧本审查', description: '对照案例证据并执行有界修订。', capability: 'text',
    tools: ['model.text', 'script.save'], timeoutMs: 900000,
    input: z.object({ draft: scriptSchema, facts: caseFactsSchema, legal: legalSchema }), output: scriptRef,
    async execute(input, context) {
      const ids = new Set(input.facts.facts.filter(fact => fact.sourceStart !== undefined).map(fact => fact.id));
      let draft = modelScript(input.draft);
      const writer = Object.values(context.run.snapshot.templates).find(template => template.id === 'agent.writer');
      for (let iteration = 0; ; iteration++) {
        const report = await structure(reviewSchema, { ...input, draft }, context, 'reviewer', 'review-' + iteration);
        const refs = [...draft.scenes.flatMap(scene => scene.factRefs), ...draft.factMappings.filter(mapping => !mapping.fictional).map(mapping => mapping.factId)];
        const invalid = [...new Set(refs.filter(id => !ids.has(id)))];
        if (invalid.length) report.issues.push({ severity: 'blocking', description: '部分事实引用缺少可定位的原文证据',
          factRefs: invalid, suggestion: '删除软推断，或标为虚构改编并使用已核对的事实 ID。' });
        const blocking = report.issues.some(issue => issue.severity === 'blocking');
        if (!blocking || !writer || iteration >= context.run.snapshot.settings.autoRevisions) {
          const record = await saveDraft(projects, context, draft, report);
          return { output: record, artifactIds: record.artifactIds };
        }
        context.info(`发现阻断性事项，正在执行第 ${iteration + 1} 次自动修订`);
        draft = modelScript(await structure(scriptSchema, { ...input, draft, report, settings: context.run.snapshot.settings },
          context, 'writer', 'revision-' + iteration, writer.system));
      }
    }
  });
  registry.add({
    id: 'agent.convert', label: '纯文本剧本转换', description: '将用户的纯文本剧本转换为可人工审核的版本。',
    capability: 'text', tools: ['model.text', 'script.save'], timeoutMs: 300000,
    input: z.object({ text: z.string().min(1), settings: data }), output: scriptRef,
    async execute(input, context) {
      const script = await structure(scriptSchema, input, context, 'convert');
      const saved = await saveDraft(projects, context, modelScript(script));
      return { output: saved, artifactIds: saved.artifactIds };
    }
  });
  registry.add({
    id: 'human.script', label: '剧本审核', description: '保存人工审核版本，或按显式启用的快速模式通过。',
    tools: ['review.request', 'script.approve'], timeoutMs: 30000, input: z.object({ draft: scriptRef }), output: scriptRef,
    async execute({ draft }, context) {
      const record = projects.script(context.run.projectId, draft.id);
      if (context.node.scope === 'script' && !context.run.snapshot.settings.reviewBeforeVideo &&
          record.report && !record.report.issues.some(item => item.severity === 'blocking')) {
        const approved = await projects.approveScript(context.run.projectId, draft.id, 'rules', context.run.id);
        return { output: approved, artifactIds: approved.artifactIds };
      }
      return { review: { scriptId: draft.id } };
    }
  });
  registry.add({
    id: 'agent.storyboard', label: '分镜设计', description: '读取审核版剧本，输出可编辑、独立执行的镜头计划。',
    capability: 'text', tools: ['model.text'], timeoutMs: 300000,
    input: z.object({ newScript: scriptRef.optional(), convertedScript: scriptRef.optional(), script: scriptRef.optional(), settings: data, policy: data }),
    output: storyboard,
    async execute(input, context) {
      const version = input.newScript ?? input.convertedScript ?? input.script;
      if (!version || version.script.reviewStatus !== 'approved') throw new StudioError('script_review', '需要已审核的结构化剧本才能制作视频', 409);
      const { shotCount, targetDurationMs } = context.run.snapshot.settings;
      const range = context.videoAdapter?.seconds ?? [1, 60];
      const raw = await structure(shotsSchema, { script: version.script, settings: input.settings, policy: input.policy,
        shotCount, targetDurationMs, allowedSeconds: range }, context, 'storyboard');
      if (raw.shots.length !== shotCount) throw new StudioError('shot_count', `分镜模型返回 ${raw.shots.length} 个镜头，项目要求 ${shotCount} 个，请重试或调整预设`, 422, true);
      const characters = version.script.characters;
      const characterIds = new Set(characters.map(character => character.id));
      const scenes = new Set(version.script.scenes.map(scene => scene.id));
      if (raw.shots.some(shot => !scenes.has(shot.sceneId) || shot.characterIds.some(id => !characterIds.has(id)))) {
        throw new StudioError('shot_references', '分镜包含未定义的场次或人物 ID', 422, true);
      }
      const shots = [...raw.shots].sort((first, second) => first.order - second.order).map((shot, index) => ({
        ...shot, order: index + 1, enabled: true, referenceAssetIds: [], durationMs: 1000 * Math.min(range[1], Math.max(range[0], Math.round(shot.durationMs / 1000)))
      }));
      return { output: { scriptId: version.id, shots, characters } };
    }
  });
  registry.add({
    id: 'human.storyboard', label: '分镜确认', description: '供人工调整分镜后授权后续生成任务。',
    tools: ['review.request'], timeoutMs: 30000, input: shotsSchema, output: z.object({ approved: z.boolean() }),
    async execute() { return { review: {} }; }
  });
  registry.add({
    id: 'agent.visual', label: '角色参考图', description: '按人物档案生成参考图，存在已锁定引用时复用。',
    capability: 'image', tools: ['model.image', 'artifact.read'], timeoutMs: 1800000,
    input: z.object({ character: characterSchema, policy: data }), output: artRef,
    async execute({ character, policy }, context) {
      const locked = context.run.snapshot.references[character.id];
      if (locked) {
        if (!canUse(artifacts.get(locked), context)) throw new StudioError('reference_invalid', '锁定的参考图已不可用或来自模拟运行', 422);
        return { output: { characterId: character.id, artifactId: locked }, artifactIds: [locked] };
      }
      const result = await context.call({ type: 'image', prompt: contentText(context, { character, style: policy.visualRules }),
        width: 720, height: 960, referenceImages: [] }, 'image', { kind: 'reference' });
      return { output: { characterId: character.id, artifactId: result.artifactIds[0] }, artifactIds: result.artifactIds };
    }
  });
  registry.add({
    id: 'agent.keyframe', label: '镜头首帧', description: '以分镜和匹配的角色参考图生成可独立复用的首帧。',
    capability: 'image', tools: ['model.image', 'artifact.read'], timeoutMs: 1800000,
    input: z.object({ shot: shotSchema, references: z.array(artRef).default([]), characters: z.array(characterSchema), policy: data }),
    output: artRef,
    async execute({ shot, references, characters, policy }, context) {
      const max = context.adapter?.referenceImages ?? 0;
      const ids = [...new Set([...shot.referenceAssetIds, ...references.filter(ref => ref.characterId && shot.characterIds.includes(ref.characterId)).map(ref => ref.artifactId)])].slice(0, max);
      if (!max && references.length) context.info('图像适配器不支持参考图，本镜头采用固定人物描述');
      const [width, height] = dimensions(context.run.snapshot.settings.aspectRatio, 720);
      const images = await Promise.all(ids.map(id => artifacts.dataUri(id, context.run.projectId, context.run.snapshot.source === 'live', 10 * 1024 * 1024)));
      const result = await context.call({ type: 'image', prompt: contentText(context, { shot, characters: cast(shot, characters), style: policy.visualRules }),
        width, height, referenceImages: images }, 'keyframe', { kind: 'keyframe', parents: ids });
      return { output: { artifactId: result.artifactIds[0] }, artifactIds: result.artifactIds };
    }
  });
  registry.add({
    id: 'agent.video', label: '逐镜头视频', description: '实际调用当前视频模型、保存任务 ID、下载并校验镜头。',
    capability: 'video', tools: ['model.video', 'artifact.read', 'media.probe'], timeoutMs: 3600000, input: shotWithFrame, output: artRef,
    async execute(input, context) {
      const { shot, characters } = input;
      const frame = artRef.safeParse(input.frame).data;
      const settings = context.run.snapshot.settings;
      const i2v = context.adapter?.videoInput === 'first-frame';
      if (i2v && !frame) throw new StudioError('frame_required', '此图生视频模型需要经过校验的镜头首帧', 409);
      const workspace = i2v && context.run.snapshot.source === 'live' ? await artifacts.workspace(context.run.projectId) : undefined;
      try {
        let firstFrame: string | undefined;
        if (frame && i2v && workspace) {
          const artifact = artifacts.get(frame.artifactId);
          if (!canUse(artifact, context) || !artifact) throw new StudioError('reference_invalid', '镜头首帧无效');
          const temp = join(workspace, 'frame.png');
          await media.providerFrame(artifacts.path(artifact), temp, settings.aspectRatio, context.signal);
          firstFrame = 'data:image/png;base64,' + (await readFile(temp)).toString('base64');
        }
        if (!i2v) context.info('当前选择文生视频，使用分镜描述和角色档案');
        const result = await context.call({
          type: 'video', prompt: contentText(context, { framing: shot.camera, action: shot.action, lighting: shot.lighting,
            prompt: shot.visualPrompt, characters: cast(shot, characters) }), firstFrame, durationMs: shot.durationMs,
          resolution: settings.resolution, aspectRatio: settings.aspectRatio, audioMode: settings.audioMode
        }, 'video', { kind: 'clip', parents: i2v && frame ? [frame.artifactId] : [] });
        return { output: { artifactId: result.artifactIds[0] }, artifactIds: result.artifactIds };
      } finally { if (workspace) await rm(workspace, { recursive: true, force: true }); }
    }
  });
  registry.add({
    id: 'media.clip-check', label: '镜头技术检查', description: '探测镜头可解码的视频流、实际时长、分辨率与音轨。',
    tools: ['media.probe'], timeoutMs: 60000, input: z.object({ shot: shotSchema, clip: artRef }), output: clipRef.passthrough(),
    async execute({ shot, clip }, context) {
      const artifact = requiredArtifact(artifacts, clip.artifactId, context);
      const info = await media.probe(artifacts.path(artifact), context.signal);
      return { output: { ...clip, shot, info } };
    }
  });
  registry.add({
    id: 'agent.audio', label: '字幕与音轨规划', description: '用镜头对白安排字幕，成片合成时按实际时长校正。',
    tools: ['timeline.plan'], timeoutMs: 30000, input: shotsSchema.passthrough(), output: loose,
    async execute(input, context) {
      return { output: { requestedAudioMode: context.run.snapshot.settings.audioMode, estimation: 'by_measured_clip',
        subtitles: input.shots.map(shot => ({ id: shot.id, lines: shot.subtitles })) } };
    }
  });
  registry.add({
    id: 'media.compose', label: '媒体合成', description: '统一画幅与帧率，生成来源清单、定时字幕和最终 MP4。',
    tools: ['media.ffmpeg', 'artifact.write'], timeoutMs: 1800000, input: z.object({ clips: z.array(clipRef), audio: loose }), output: finalRef,
    async execute({ clips }, context) {
      const { run, signal, task } = context;
      const completed = clips.filter(item => item.shot.enabled).sort((a, b) =>
        order(run, a.shot) - order(run, b.shot));
      const entries = completed.map(clip => ({ shot: clip.shot, artifact: requiredArtifact(artifacts, clip.artifactId, context) }));
      const release = await mediaQueue.take('compose', 1, signal);
      let workspace: string | undefined;
      try {
        workspace = await artifacts.workspace(run.projectId);
        const out = join(workspace, 'final.mp4');
        const mock = run.snapshot.source === 'mock';
        const rendered = await media.compose(workspace, entries.map(entry => ({ shot: entry.shot, path: artifacts.path(entry.artifact) })), out,
          run.snapshot.settings, mock, signal, context.info);
        const provenance = entries.map(({ shot, artifact }) => ({
          shotId: shot.id, id: artifact.id, origin: artifact.origin, hash: artifact.sha256, modelId: artifact.metadata.modelId,
          providerJobId: artifact.metadata.providerJobId, parentArtifactIds: artifact.parentArtifactIds, measured: artifact.metadata.info
        }));
        const base = { projectId: run.projectId, runId: run.id, nodeId: task.id, attemptId: task.attemptId,
          origin: mock ? 'mock' as const : 'local_composition' as const, parentArtifactIds: provenance.map(item => item.id) };
        const name = (mock ? 'MOCK-' : '') + (run.incomplete ? 'incomplete-' : '');
        const id = (part: string) => stableId(`${run.id}/${task.id}/${task.generation}/${part}`);
        const [final, srt, vtt, manifest] = await Promise.all([
          artifacts.put({ ...base, id: id('mp4'), kind: 'final', mimeType: 'video/mp4', name: name + 'final',
            metadata: { info: rendered.info, incomplete: !!run.incomplete, actualAudioMode: rendered.actualAudioMode, subtitlesEstimated: true,
              requestedAudioMode: run.snapshot.settings.audioMode, provenance } }, async path => { await copyFile(out, path); }),
          artifacts.putText({ ...base, id: id('srt'), kind: 'subtitles', mimeType: 'application/x-subrip', name: name + 'subtitles' }, captions(rendered.timeline) || '\n'),
          artifacts.putText({ ...base, id: id('vtt'), kind: 'subtitles', mimeType: 'text/vtt', name: name + 'subtitles' }, captions(rendered.timeline, true)),
          artifacts.putText({ ...base, id: id('manifest'), kind: 'manifest', mimeType: 'application/json', name: name + 'manifest' }, JSON.stringify({
            schemaVersion: 1, runId: run.id, workflow: [run.snapshot.workflow.id, run.snapshot.workflow.version],
            policy: [run.snapshot.policy.id, run.snapshot.policy.version], origin: base.origin, settings: run.snapshot.settings,
            incomplete: !!run.incomplete, orderedClips: provenance, timeline: rendered.timeline,
            actualAudioMode: rendered.actualAudioMode, video: rendered.info
          }, null, 2))
        ]);
        return { output: { finalId: final.id, subtitleId: srt.id, vttId: vtt.id, manifestId: manifest.id,
          info: rendered.info, incomplete: !!run.incomplete, actualAudioMode: rendered.actualAudioMode, clipCount: entries.length },
        artifactIds: [final.id, srt.id, vtt.id, manifest.id] };
      } finally {
        release();
        if (workspace) await rm(workspace, { recursive: true, force: true });
      }
    }
  });
  registry.add({
    id: 'media.final-check', label: '成片技术检查', description: '检查成片文件格式、真实流和字幕时序。',
    tools: ['media.probe', 'artifact.inspect'], timeoutMs: 60000, input: z.object({ composition: finalRef }), output: finalRef,
    async execute({ composition }, context) {
      const artifact = requiredArtifact(artifacts, composition.finalId, context, true);
      const srt = artifacts.get(composition.subtitleId);
      if (!srt || srt.projectId !== context.run.projectId || srt.sizeBytes < 1) throw new StudioError('subtitles_missing', '成片缺少可导出的 SRT 文件', 422);
      await sniff(artifacts.path(artifact), 'video');
      const info = await media.probe(artifacts.path(artifact), context.signal);
      const expected = artifact.metadata.info as MediaInfo | undefined;
      if (!expected || info.width !== expected.width || info.height !== expected.height) throw new StudioError('composition_check', '成片与技术清单不一致', 422);
      return { output: { ...composition, info, verified: true }, artifactIds: [composition.finalId, composition.subtitleId, composition.vttId, composition.manifestId] };
    }
  });
  for (const capability of ['text', 'image', 'video'] as const) {
    registry.add({
      id: 'diagnostic.sample-' + capability, label: '模型小样本试生成', description: '独立执行一次生成请求，保存用量、状态和工件。',
      capability, tools: ['model.' + capability], timeoutMs: 1800000,
      input: z.object({ references: z.record(z.string(), uuid), settings: data }), output: data,
      async execute({ references }, context) {
        const prompt = '虚构样本：午后自然光下，一张没有文字的收据摆在木质桌面上。';
        if (capability === 'text') {
          const result = await context.call({ type: 'text', system: '请用一句中文描述输入，输出包含 summary 字段的 JSON 对象。',
            input: { example: prompt }, outputSchema: z.toJSONSchema(z.object({ summary: z.string() })) }, 'sample');
          return { output: { response: result.text } };
        }
        if (capability === 'image') {
          const result = await context.call({ type: 'image', prompt, width: 720, height: 720, referenceImages: [] }, 'sample');
          return { output: { artifactIds: result.artifactIds }, artifactIds: result.artifactIds };
        }
        const frame = references.sample;
        const workspace = frame ? await artifacts.workspace(context.run.projectId) : undefined;
        try {
          let firstFrame: string | undefined;
          if (workspace) {
            const asset = artifacts.get(frame);
            if (!canUse(asset, context) || !asset) throw new StudioError('reference_invalid', '试生成需要当前项目的非模拟图片');
            const temp = join(workspace, 'first.png');
            await media.providerFrame(artifacts.path(asset), temp, context.run.snapshot.settings.aspectRatio, context.signal);
            firstFrame = 'data:image/png;base64,' + (await readFile(temp)).toString('base64');
          }
          const settings = context.run.snapshot.settings;
          const result = await context.call({ type: 'video', prompt, firstFrame, durationMs: settings.targetDurationMs,
            aspectRatio: settings.aspectRatio, resolution: settings.resolution, audioMode: 'silent_subtitles' }, 'sample', { parents: frame ? [frame] : [] });
          return { output: { artifactIds: result.artifactIds }, artifactIds: result.artifactIds };
        } finally { if (workspace) await rm(workspace, { recursive: true, force: true }); }
      }
    });
  }
  return registry;
}

function modelScript(script: Script): Script {
  return { ...script, reviewStatus: 'draft', characters: script.characters.map(character => ({ ...character, referenceArtifactIds: [] })) };
}
function saveDraft(projects: Projects, context: NodeContext, script: Script, report?: z.infer<typeof reviewSchema>) {
  return projects.saveScript(context.run.projectId, script, { source: origin(context.run), runId: context.run.id,
    id: stableId(`${context.run.id}/${context.task.id}/${context.task.generation}/script`), report });
}
function cast<T extends { id: string }>(shot: Shot, characters: T[]) {
  return characters.filter(character => shot.characterIds.includes(character.id));
}
function requiredArtifact(artifacts: Artifacts, id: string, context: NodeContext, composition = false) {
  const artifact = artifacts.get(id);
  const expectedOrigin = context.run.snapshot.source === 'mock' ? 'mock' : composition ? 'local_composition' : 'real_provider';
  if (!artifact || artifact.projectId !== context.run.projectId || artifact.origin !== expectedOrigin || artifact.mimeType !== 'video/mp4') {
    throw new StudioError('media_origin', '视频缺失或来源与运行模式不一致', 422);
  }
  return artifact;
}
function order(run: Run, shot: Shot) {
  const index = run.shotOrder?.indexOf(shot.id) ?? -1;
  return index === -1 ? shot.order : index + 1;
}
