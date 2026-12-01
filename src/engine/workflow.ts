import { createHash, randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import type { Artifact, CallRecord, FrozenRun, NodeRun, Run, RunEvent } from '../contracts/entities';
import { shotSchema, type Budget, type Shot, type WorkflowNode, type reviewInputSchema, type retrySchema } from '../contracts/schemas';
import type { z } from 'zod';
import type { Projects } from '../application/projects';
import { assertTransition, describeError, now, sanitize, sortWorkflow, StudioError } from '../domain/rules';
import type { RepositoryPort, QueuePort } from './ports';
import type { AgentRegistry, NodeContext, NodeOutput } from './registry';
import type { Gateway } from '../providers/gateway';

const settled = new Set(['succeeded', 'failed', 'cancelled', 'completed_with_errors']);
const good = new Set(['succeeded', 'skipped']);
const failed = new Set(['failed', 'unknown_submission']);
const sameBatch = (first: WorkflowNode, second: WorkflowNode) => first.forEach !== undefined && first.forEach === second.forEach;
const row = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : {};
const invalidMutation = () => new StudioError('run_busy', '请先暂停运行并等待正在执行的任务结束', 409);

export class WorkflowEngine implements QueuePort {
  private readonly loaded = new Map<string, Run>();
  private readonly running = new Map<string, Map<string, { abort: AbortController; promise: Promise<void> }>>();
  private readonly scheduled = new Set<string>();
  private readonly reviews = new Set<string>();
  private closing = false;
  constructor(private readonly repo: RepositoryPort, private readonly agents: AgentRegistry, private readonly gateway: Gateway,
    private readonly projects: Projects, private readonly projectBudget: (id: string) => Budget | undefined) {}

  start(projectId: string, snapshot: FrozenRun, storeRequest?: (id: string) => void) {
    const timestamp = now();
    const run: Run = { id: randomUUID(), schemaVersion: 1, createdAt: timestamp, updatedAt: timestamp, projectId, snapshot, state: 'queued',
      tasks: {}, paused: false, cancelled: false, shotEdits: {} };
    this.repo.transaction(() => {
      this.event(run, 'run', snapshot.source === 'mock' ? '模拟运行已排队' : '真实模型运行已排队');
      storeRequest?.(run.id);
    });
    this.loaded.set(run.id, run);
    this.enqueue(run.id);
    return run;
  }
  get(id: string) {
    const run = this.loaded.get(id) ?? this.repo.get<Run>('run', id);
    if (!run) throw new StudioError('run_missing', '运行记录不存在', 404);
    this.projects.get(run.projectId);
    return run;
  }
  private mutable(id: string) {
    const run = this.get(id);
    this.loaded.set(id, run);
    return run;
  }
  enqueue(id: string) {
    if (this.closing || this.scheduled.has(id)) return;
    this.scheduled.add(id);
    queueMicrotask(() => {
      this.scheduled.delete(id);
      if (this.closing) return;
      const run = this.loaded.get(id);
      if (!run) return;
      try { this.tick(run); }
      catch (error) {
        run.error = describeError(error);
        this.state(run, 'failed', run.error.message);
      }
    });
  }
  recover() {
    for (const run of this.repo.list<Run>('run')) {
      if (settled.has(run.state)) continue;
      this.loaded.set(run.id, run);
      for (const task of Object.values(run.tasks)) {
        if (task.state === 'running' || task.state === 'waiting_provider') this.move(run, task, 'pending', '后台已恢复，正在核对已保存的调用');
      }
      this.enqueue(run.id);
    }
  }
  async close() {
    this.closing = true;
    const active = [...this.running.values()].flatMap(group => [...group.values()]);
    for (const entry of active) entry.abort.abort(new StudioError('shutdown', '后台正在关闭', 409, true));
    await Promise.allSettled(active.map(entry => entry.promise));
  }

  pause(id: string) {
    const run = this.mutable(id);
    if (settled.has(run.state)) throw new StudioError('run_finished', '运行已结束', 409);
    run.paused = true;
    this.state(run, 'paused', '已暂停新调度，已提交的任务可继续下载');
    return run;
  }
  resume(id: string) {
    const run = this.mutable(id);
    if (run.state !== 'paused') throw new StudioError('run_state', '只有已暂停的运行可以继续', 409);
    run.paused = false;
    this.state(run, 'queued', '已恢复调度');
    this.enqueue(id);
    return run;
  }
  cancel(id: string) {
    const run = this.mutable(id);
    if (settled.has(run.state)) throw new StudioError('run_finished', '运行已结束', 409);
    run.cancelled = true;
    run.review = undefined;
    for (const task of Object.values(run.tasks)) {
      if (['pending', 'stale', 'waiting_review'].includes(task.state)) this.move(run, task, 'cancelled', '取消后停止调度');
    }
    for (const entry of this.running.get(id)?.values() ?? []) entry.abort.abort(new StudioError('cancelled', '用户已取消', 409));
    this.state(run, 'cancelled', '已取消本地后续任务，已提交的外部任务仍可能计费');
    return run;
  }

  async review(id: string, request: z.infer<typeof reviewInputSchema>) {
    const run = this.mutable(id);
    const prior = run.review;
    if (!prior || run.cancelled || this.reviews.has(id)) throw new StudioError('review_missing', '当前运行没有待处理的审核', 409);
    const task = this.task(run, prior.nodeId);
    if (request.decision === 'reject') {
      run.review = undefined;
      task.error = { code: 'review_rejected', message: '审核被拒绝', status: 422, retryable: false };
      this.move(run, task, 'failed', task.error.message);
      this.enqueue(id);
      return run;
    }
    if (request.decision === 'revise') {
      if (!prior.scriptId || prior.revisions >= 2) throw new StudioError('review_revision', '最多请求两次重新编写。可保存编辑后的剧本版本并选择通过。', 409);
      const predecessor = task.dependencies[0] ? this.task(run, task.dependencies[0]) : undefined;
      const parent = predecessor?.dependencies.find(dependency => {
        const def = run.snapshot.workflow.nodes.find(node => node.id === this.task(run, dependency).nodeId);
        return def?.executor === 'agent.writer';
      });
      run.revisionNotes = request.notes || '按法律审查和案例事实重新整理剧本';
      run.review = { nodeId: task.id, revisions: prior.revisions + 1 };
      this.invalidate(run, parent ? [parent] : predecessor ? [predecessor.id] : [task.id]);
      this.state(run, 'queued', '已提交有界修订');
      this.enqueue(id);
      return run;
    }
    this.reviews.add(id);
    try {
      if (prior.scriptId) {
        const selected = this.projects.script(run.projectId, request.scriptId ?? prior.scriptId);
        if (run.snapshot.source === 'live' && selected.source === 'mock') throw new StudioError('mock_forbidden', '真实运行不能使用模拟剧本', 422);
        if (run.snapshot.source === 'live' && request.scriptId && request.scriptId !== prior.scriptId && !request.notes.trim()) {
          throw new StudioError('review_consent', '选用编辑后的剧本时，请填写已审核并同意发送修订内容的说明', 422);
        }
        const version = await this.projects.approveScript(run.projectId, selected.id, 'human', run.id);
        if (run.cancelled) throw new StudioError('run_cancelled', '运行已取消', 409);
        run.approvedScriptId = version.id;
        task.output = version;
        task.artifactIds = version.artifactIds;
      } else task.output = { approved: true };
      task.endedAt = now();
      run.review = undefined;
      this.move(run, task, 'succeeded', request.notes.trim() ? '审核通过，已记录审核备注' : '审核通过');
      if (request.notes.trim()) {
        this.repo.save('review-note', { id: randomUUID(), schemaVersion: 1, runId: id, nodeId: task.id, notes: request.notes, createdAt: now() }, run.projectId, id);
      }
      this.enqueue(id);
      return run;
    } finally { this.reviews.delete(id); }
  }

  retry(id: string, taskId: string, options: z.infer<typeof retrySchema>) {
    const run = this.editable(id);
    const task = this.task(run, taskId);
    const node = this.def(run, task.nodeId);
    if (!node.recoverable || (!failed.has(task.state) && task.state !== 'succeeded' && task.state !== 'skipped')) {
      throw new StudioError('retry_state', '该节点当前不允许重试', 409);
    }
    if (task.state === 'unknown_submission' && !options.acknowledgeUnknown) {
      throw new StudioError('unknown_submission', '请先核对供应商账单并确认可能重复计费', 409);
    }
    const recover = task.state !== 'succeeded' && !options.regenerate && task.state !== 'unknown_submission' &&
      this.pendingProvider(run, task);
    this.invalidate(run, [task.id], recover ? task.id : undefined, undefined,
      options.acknowledgeUnknown ? new Set([task.id]) : undefined);
    this.afterEdit(run, recover ? '将继续查询原供应商任务' : '已安排节点和受影响的后续步骤重跑');
    return run;
  }
  select(id: string, taskId: string, attemptId: string) {
    const run = this.editable(id);
    const task = this.task(run, taskId);
    const selected = task.candidates.find(candidate => candidate.attemptId === attemptId);
    if (!selected) throw new StudioError('candidate_missing', '找不到该镜头候选', 404);
    const children = Object.values(run.tasks).filter(next => next.dependencies.includes(taskId));
    this.invalidate(run, children.map(child => child.id));
    this.markArtifacts(run, task, true, task.artifactIds.filter(artifactId => !selected.artifactIds.includes(artifactId)));
    task.output = selected.output;
    task.artifactIds = selected.artifactIds;
    this.markArtifacts(run, task, false);
    if (task.state !== 'succeeded') {
      this.move(run, task, 'pending', '正在切换已保存的候选');
      this.move(run, task, 'running', '正在恢复素材引用');
    }
    this.move(run, task, 'succeeded', '已选择已保存的媒体版本');
    this.afterEdit(run, '已切换素材，下游任务会使用该版本');
    return run;
  }
  changeShot(id: string, shotId: string, next: Shot) {
    const run = this.editable(id);
    const existing = this.shots(run).find(shot => shot.id === shotId);
    if (!existing || next.id !== shotId || existing.sceneId !== next.sceneId) throw new StudioError('shot_missing', '只能修改已存在镜头的内容', 404);
    const range = this.videoDescriptor(run)?.seconds ?? [1, 60];
    if (next.durationMs % 1000 || next.durationMs < range[0] * 1000 || next.durationMs > range[1] * 1000) {
      throw new StudioError('shot_duration', `当前模型的镜头时长须为 ${range.join('–')} 整秒`);
    }
    for (const id of next.referenceAssetIds) {
      const asset = this.repo.get<Artifact>('artifact', id);
      if (!asset?.mimeType.startsWith('image/') || asset.projectId !== run.projectId || (run.snapshot.source === 'live' && asset.origin === 'mock')) {
        throw new StudioError('reference_invalid', '镜头引用必须是当前项目中同来源模式允许的图片', 422);
      }
    }
    const entry = Object.values(run.tasks).filter(task => !task.retired && task.itemId === shotId && !task.dependencies.some(dependency => run.tasks[dependency]?.itemId === shotId));
    const overlayOnly = JSON.stringify({ ...existing, subtitles: [], audioPlan: '' }) === JSON.stringify({ ...next, subtitles: [], audioPlan: '' });
    const roots = overlayOnly ? Object.values(run.tasks).filter(task => task.itemId === shotId && this.def(run, task.nodeId).executor === 'media.clip-check') : entry;
    const disabled = next.enabled ? undefined : new Set(Object.values(run.tasks).filter(task => task.itemId === shotId).map(task => task.id));
    this.invalidate(run, roots.map(task => task.id), undefined, undefined, disabled);
    run.shotEdits[shotId] = next;
    run.incomplete = this.shots(run).some(item => !item.enabled);
    this.afterEdit(run, next.enabled ? '已保存分镜修改' : '已停用镜头，输出将标注为不完整');
    return run;
  }
  setShotOrder(id: string, order: string[]) {
    const run = this.editable(id);
    const current = this.shots(run);
    if (current.length !== order.length || new Set(order).size !== current.length || current.some(shot => !order.includes(shot.id))) {
      throw new StudioError('shot_order', '顺序必须包含全部镜头且各出现一次');
    }
    this.invalidate(run, Object.values(run.tasks).filter(task => this.def(run, task.nodeId).executor === 'media.compose').map(task => task.id));
    run.shotOrder = order;
    this.afterEdit(run, '已保存成片镜头顺序');
    return run;
  }
  lockReference(id: string, characterId: string, artifactId?: string) {
    const run = this.editable(id);
    const target = Object.values(run.tasks).find(task => task.itemId === characterId && this.def(run, task.nodeId).executor === 'agent.visual');
    if (artifactId) {
      const artifact = this.repo.get<Artifact>('artifact', artifactId);
      if (!artifact?.mimeType.startsWith('image/') || artifact.projectId !== run.projectId ||
          (run.snapshot.source === 'live' && artifact.origin === 'mock')) throw new StudioError('reference_invalid', '无法锁定这张参考图', 422);
    }
    if (target) {
      const impacted = [target.id];
      for (const task of Object.values(run.tasks)) {
        if (!task.itemId || !task.dependencies.includes(target.id)) continue;
        const shot = this.shots(run).find(item => item.id === task.itemId);
        if (shot?.characterIds.includes(characterId)) impacted.push(task.id);
      }
      this.invalidate(run, impacted, undefined, new Set([target.id]));
    }
    if (artifactId) run.snapshot.references[characterId] = artifactId;
    else delete run.snapshot.references[characterId];
    this.projects.reference(run.projectId, characterId, artifactId);
    this.afterEdit(run, '已保存人物参考图引用');
    return run;
  }
  shots(run: Run) {
    const planned = Object.values(run.tasks).flatMap(task => {
      const raw = row(task.output).shots;
      if (!Array.isArray(raw) || this.def(run, task.nodeId).executor !== 'agent.storyboard') return [];
      return raw.map(value => shotSchema.parse(value));
    });
    return planned.map(shot => run.shotEdits[shot.id] ?? shot).sort((a, b) => {
      if (!run.shotOrder) return a.order - b.order;
      return run.shotOrder.indexOf(a.id) - run.shotOrder.indexOf(b.id);
    });
  }

  private tick(run: Run) {
    if (run.cancelled || (settled.has(run.state) && !this.active(run.id))) return;
    const definitions = sortWorkflow(run.snapshot.workflow);
    for (const def of definitions) {
      const deps = def.dependsOn.filter(id => definitions.some(node => node.id === id));
      if (deps.some(id => !this.tasksFor(run, id).length)) continue;
      if (def.forEach) {
        const owner = refOwner(def.forEach);
        if (owner && !this.tasksFor(run, owner).every(task => good.has(task.state))) continue;
        const items = this.read(run, def, undefined, def.forEach);
        if (!Array.isArray(items)) throw new StudioError('fanout', `节点 ${def.id} 的分支输入必须为列表`, 422);
        if (items.length > 60) throw new StudioError('fanout_limit', '批处理节点超过本地任务上限', 422);
        const expected = new Set<string>();
        for (const item of items) {
          const itemId = row(item).id;
          if (typeof itemId !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(itemId) || expected.has(itemId)) {
            throw new StudioError('fanout_id', '分支元素的 ID 缺失或重复', 422);
          }
          expected.add(itemId);
        }
        for (const task of this.tasksFor(run, def.id)) {
          if (task.itemId === undefined ? expected.size > 0 : !expected.has(task.itemId)) this.retire(run, task);
        }
        if (!expected.size) {
          const empty = this.ensureTask(run, def, deps);
          if (empty.state === 'pending') this.move(run, empty, 'skipped', '没有需要执行的分支');
        } else for (const itemId of expected) this.ensureTask(run, def, deps, itemId);
      } else this.ensureTask(run, def, deps);
    }
    const active = this.running.get(run.id);
    for (const task of Object.values(run.tasks)) {
      if (task.retired || !['pending', 'stale'].includes(task.state) || active?.has(task.id) ||
          (run.paused && !this.pendingProvider(run, task))) continue;
      const def = this.def(run, task.nodeId);
      if (def.executor.startsWith('human.') && Object.values(run.tasks).some(other => other.id !== task.id &&
          ['running', 'waiting_review'].includes(other.state) && this.def(run, other.nodeId).executor.startsWith('human.'))) continue;
      if (def.forEach && def.dependsOn.some(id => !this.tasksFor(run, id).length)) continue;
      if (def.forEach && refOwner(def.forEach) && !this.tasksFor(run, refOwner(def.forEach)!).every(parent => good.has(parent.state))) continue;
      const skip = (def.optional && run.snapshot.templates[def.id]?.enabled === false) ||
        (def.condition === 'storyboard_review' && !run.snapshot.settings.reviewStoryboard);
      const item = def.forEach && task.itemId ? this.item(run, def, task.itemId) : undefined;
      if ((skip || row(item).enabled === false) && task.dependencies.every(id => good.has(run.tasks[id].state))) {
        this.move(run, task, 'skipped', skip ? '按运行配置跳过' : '用户停用了此镜头');
      } else if (task.dependencies.every(id => good.has(run.tasks[id].state))) {
        this.dispatch(run, def, task, item);
      }
    }
    if (run.paused) return;
    const tasks = Object.values(run.tasks).filter(task => !task.retired);
    if (this.active(run.id)) {
      this.state(run, 'running', '工作流正在执行');
    } else if (tasks.some(task => failed.has(task.state))) {
      this.state(run, 'failed', '部分步骤失败，已保留可用工件和可恢复任务');
    } else if (tasks.some(task => task.state === 'waiting_review')) {
      this.state(run, 'waiting_review', '等待审核决定');
    } else if (definitions.every(definition => this.tasksFor(run, definition.id).length) && tasks.every(task => good.has(task.state))) {
      this.state(run, run.incomplete ? 'completed_with_errors' : 'succeeded', run.incomplete ? '已输出不完整成片' : '工作流已完成');
    } else if (!this.scheduled.has(run.id)) {
      this.state(run, 'failed', '工作流存在未满足的依赖或缺少上游输出');
    }
    if (settled.has(run.state) && !this.active(run.id)) this.loaded.delete(run.id);
  }

  private dispatch(run: Run, def: WorkflowNode, task: NodeRun, item: unknown) {
    const executor = this.agents.get(def.executor);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(def.timeoutMs ?? executor.timeoutMs)]);
    const input = Object.fromEntries(Object.entries(def.inputs).map(([name, ref]) => [name, this.read(run, def, task.itemId, ref, item)]));
    task.attemptId = randomUUID();
    task.attempt++;
    task.startedAt = now();
    task.endedAt = undefined;
    task.input = structuredClone(input);
    task.inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    task.error = undefined;
    this.move(run, task, 'running', '已由主 Agent 委派：' + def.label);
    const profile = run.snapshot.models[def.id];
    const context: NodeContext = {
      run, node: def, task, signal, template: run.snapshot.templates[def.id],
      adapter: profile ? this.gateway.registry.describe(profile) : undefined,
      videoAdapter: this.videoDescriptor(run),
      info: message => this.event(run, 'node', message, task),
      call: (request, slot, options) => {
        if (!profile || !executor.tools.includes('model.' + request.type)) throw new StudioError('tool_forbidden', '执行器没有此模型调用权限', 403);
        return this.gateway.call(request, {
          ...options, run, task, profile, signal, slot, projectBudget: this.projectBudget(run.projectId),
          update: (message, record, progress) => {
            if (record?.job) {
              task.providerJobId = record.job.providerJobId;
              task.progress = progress;
              if (['submitted', 'polling', 'downloading'].includes(record.state)) this.move(run, task, 'waiting_provider', message);
              else this.event(run, 'provider', message, task, record.usage);
            } else this.event(run, 'provider', message, task, record?.usage);
          }
        });
      }
    };
    const active = this.running.get(run.id) ?? new Map();
    this.running.set(run.id, active);
    const promise = Promise.resolve().then(() => executor.execute(input, context)).then(result => {
      signal.throwIfAborted();
      this.finish(run, def, task, result);
    }).catch(error => {
      if (run.cancelled) {
        this.move(run, task, 'cancelled', '本地执行已取消');
        return;
      }
      const reason = error instanceof ZodError
        ? { code: 'node_contract', status: 422, retryable: true, message: '节点输入或输出契约不匹配：' + error.issues.slice(0, 5).map(issue => issue.path.join('.') || issue.code).join('、') }
        : describeError(error);
      task.error = reason;
      task.endedAt = now();
      if (reason.code === 'unknown_submission') this.move(run, task, 'unknown_submission', reason.message);
      else if (this.closing || reason.code === 'run_paused') this.move(run, task, 'pending', this.closing ? '已保存恢复检查点' : '暂停后未提交新请求');
      else this.move(run, task, 'failed', reason.message);
    }).finally(() => {
      active.delete(task.id);
      if (!active.size) this.running.delete(run.id);
      this.enqueue(run.id);
    });
    active.set(task.id, { abort: controller, promise });
  }
  private finish(run: Run, node: WorkflowNode, task: NodeRun, result: NodeOutput) {
    if (result.review) {
      run.review = { nodeId: task.id, scriptId: result.review.scriptId, revisions: run.review?.revisions ?? 0 };
      this.move(run, task, 'waiting_review', '需要人工审核');
      return;
    }
    if (result.skipped) { this.move(run, task, 'skipped', result.skipped); return; }
    const parsed = this.agents.get(node.executor).output.parse(result.output);
    task.output = parsed;
    task.artifactIds = result.artifactIds ?? [];
    task.endedAt = now();
    if (node.executor === 'human.script') run.approvedScriptId = String(row(task.output).id);
    if (task.artifactIds.length && task.attemptId) task.candidates.push({ output: parsed, artifactIds: task.artifactIds, attemptId: task.attemptId });
    this.move(run, task, 'succeeded', '执行完成');
  }
  private read(run: Run, node: WorkflowNode, itemId: string | undefined, ref: string, item?: unknown): unknown {
    const segments = ref.slice(1).split('.');
    const scope = segments.shift();
    let value: unknown;
    if (scope === 'project') value = { caseText: run.snapshot.caseText, freeTextScript: run.snapshot.freeTextScript, references: run.snapshot.references, id: run.projectId };
    if (scope === 'run') value = { settings: run.snapshot.settings, script: run.snapshot.script, revisionNotes: run.revisionNotes, id: run.id };
    if (scope === 'policy') value = run.snapshot.policy;
    if (scope === 'item') value = item;
    if (scope === 'nodes') {
      const parentId = segments.shift();
      const parent = run.snapshot.workflow.nodes.find(def => def.id === parentId);
      if (!parent) return undefined;
      const tasks = this.tasksFor(run, parent.id);
      if (parent.forEach && (!itemId || !sameBatch(node, parent))) {
        return tasks.filter(task => task.state === 'succeeded').map(task => pick(task.output, segments));
      }
      value = (parent.forEach ? tasks.find(task => task.itemId === itemId) : tasks[0])?.output;
      if (segments[0] === 'shots' && Array.isArray(row(value).shots)) {
        value = { ...row(value), shots: (row(value).shots as Shot[]).map(shot => run.shotEdits[shot.id] ?? shot) };
      }
    }
    return pick(value, segments);
  }
  private item(run: Run, def: WorkflowNode, id: string) {
    const value = this.read(run, def, undefined, def.forEach!);
    return Array.isArray(value) ? value.find(item => row(item).id === id) : undefined;
  }
  private ensureTask(run: Run, definition: WorkflowNode, depIds: string[], itemId?: string) {
    const id = itemId ? definition.id + ':' + itemId : definition.id;
    const dependencies = depIds.flatMap(dep => {
      const other = this.def(run, dep);
      return this.tasksFor(run, dep).filter(task => !itemId || !sameBatch(definition, other) || !task.itemId || task.itemId === itemId).map(task => task.id);
    });
    const existing = run.tasks[id];
    if (existing) {
      const changed = existing.dependencies.join('/') !== dependencies.join('/');
      existing.dependencies = dependencies;
      if (existing.retired) {
        existing.retired = false;
        existing.generation++;
        this.move(run, existing, 'pending', '已恢复分支执行');
      } else if (changed) this.event(run, 'node', '已同步上游分支依赖', existing);
      return existing;
    }
    const task: NodeRun = { id, nodeId: definition.id, itemId, dependencies, state: 'pending', attempt: 0, generation: 1, candidates: [], artifactIds: [] };
    run.tasks[id] = task;
    this.event(run, 'node', '节点已进入队列', task);
    return task;
  }
  private retire(run: Run, task: NodeRun) {
    task.retired = true;
    this.markArtifacts(run, task, true);
    if (task.state === 'succeeded') this.move(run, task, 'stale', '此分支不在新版本中');
    task.output = undefined;
    task.artifactIds = [];
    this.move(run, task, 'skipped', '已归档旧版分支');
  }
  private pendingProvider(run: Run, task: NodeRun) {
    const calls = this.repo.list<CallRecord>('call', run.projectId, run.id);
    const attempts = new Set(task.candidates.map(candidate => candidate.attemptId));
    return calls.some(call => call.nodeId === task.id && (call.generation ?? 1) === task.generation && call.job && !call.terminalJob && !attempts.has(call.attemptId) &&
      ['submitted', 'polling', 'downloading', 'validating', 'failed'].includes(call.state));
  }
  private markArtifacts(run: Run, task: NodeRun, stale: boolean, ids = task.artifactIds) {
    for (const id of ids) {
      const artifact = this.repo.get<Artifact>('artifact', id);
      if (artifact?.runId === run.id && artifact.nodeId === task.id) this.repo.save('artifact', { ...artifact, stale, updatedAt: now() }, run.projectId, run.id);
    }
  }
  private invalidate(run: Run, ids: string[], preserveGeneration?: string, stopEdgesFrom = new Set<string>(), acknowledged = new Set<string>()) {
    const invalid = new Set(ids);
    let added = true;
    while (added) {
      added = false;
      for (const task of Object.values(run.tasks)) {
        if (!task.retired && !invalid.has(task.id) && task.dependencies.some(id => invalid.has(id) && !stopEdgesFrom.has(id))) { invalid.add(task.id); added = true; }
      }
    }
    for (const id of invalid) {
      const task = this.task(run, id);
      if (task.state === 'unknown_submission' && !acknowledged.has(id)) {
        throw new StudioError('unknown_submission', '受影响的步骤含受理状态未知的任务，请先显式处理该节点以避免重复扣费', 409);
      }
    }
    for (const id of invalid) {
      const task = this.task(run, id);
      if (run.review?.nodeId === id && task.state === 'waiting_review') run.review.scriptId = undefined;
      this.markArtifacts(run, task, true);
      task.input = undefined;
      task.output = undefined;
      task.artifactIds = [];
      task.progress = undefined;
      task.error = undefined;
      if (preserveGeneration !== id) { task.generation++; task.providerJobId = undefined; }
      if (task.state === 'succeeded' || task.state === 'waiting_review') this.move(run, task, 'stale', '上游版本已变更');
      this.move(run, task, 'pending', '已安排重新执行');
    }
  }
  private afterEdit(run: Run, message: string) {
    run.error = undefined;
    this.state(run, run.paused ? 'paused' : 'queued', message, true);
    this.enqueue(run.id);
  }
  private state(run: Run, state: Run['state'], message: string, force = false) {
    if (force || run.state !== state) {
      run.state = state;
      this.event(run, 'run', message);
    }
  }
  private move(run: Run, task: NodeRun, state: NodeRun['state'], message: string) {
    assertTransition(task.state, state);
    task.state = state;
    const eventType = state === 'waiting_provider' ? 'provider' : state === 'waiting_review' ? 'review' : 'node';
    this.event(run, eventType, message, task);
  }
  private event(run: Run, type: RunEvent['type'], message: string, task?: NodeRun, usage?: CallRecord['usage']) {
    run.updatedAt = now();
    if (task) task.message = message;
    const state = task?.state ?? run.state;
    this.repo.commitRun(run, { type, state, message: sanitize(message), nodeId: task?.id, attemptId: task?.attemptId,
      artifactIds: task?.artifactIds, progress: task?.progress, usage });
  }
  private tasksFor(run: Run, nodeId: string) { return Object.values(run.tasks).filter(task => task.nodeId === nodeId && !task.retired); }
  private active(id: string) { return this.running.get(id)?.size ?? 0; }
  private editable(id: string) {
    const run = this.mutable(id);
    if (run.cancelled) throw new StudioError('run_cancelled', '无法修改已取消的运行', 409);
    if (this.active(id) || this.reviews.has(id)) throw invalidMutation();
    return run;
  }
  private task(run: Run, id: string) {
    const task = Object.hasOwn(run.tasks, id) ? run.tasks[id] : undefined;
    if (!task) throw new StudioError('task_missing', '运行中找不到该节点', 404);
    return task;
  }
  private def(run: Run, id: string) {
    const node = run.snapshot.workflow.nodes.find(definition => definition.id === id);
    if (!node) throw new StudioError('node_missing', '运行定义中缺少该节点', 404);
    return node;
  }
  private videoDescriptor(run: Run) {
    const video = Object.values(run.snapshot.models).find(model => model.capability === 'video');
    return video ? this.gateway.registry.describe(video) : undefined;
  }
}
function refOwner(ref: string) { return ref.startsWith('$nodes.') ? ref.slice(7).split('.')[0] : undefined; }
function pick(value: unknown, parts: string[]) {
  return parts.reduce<unknown>((current, part) => {
    const object = row(current);
    return Object.hasOwn(object, part) ? object[part] : undefined;
  }, value);
}
