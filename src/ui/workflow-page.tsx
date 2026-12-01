import { useMemo, useRef, useState, type FormEvent } from 'react';
import { Background, BackgroundVariant, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { ApplicationClient, PublicProfile, RunListItem, RunPlan, RunView, UsageView } from '../client/application-client';
import type { Artifact, NodeRun, Project, RunEvent, ScriptVersion, TaskState } from '../contracts/entities';
import { budgetSchema, runRequestSchema, type RunRequest, type Workflow } from '../contracts/schemas';
import { duration, Empty, formatTime, Header, ImagePreview, Json, Modal, modes, Status, symbols, VideoPlayer, type Perform } from './shared';

export interface LaunchOptions { mode?: RunRequest['mode']; scriptId?: string; convert?: boolean }
export function RunLaunch({ project, client, perform, workflows, scripts, profiles, initial, close, started }: {
  project: Project; client: ApplicationClient; perform: Perform; workflows: Workflow[]; scripts: ScriptVersion[];
  profiles: PublicProfile[]; initial: LaunchOptions; close(): void; started(id: string): void;
}) {
  const [mode, setMode] = useState<RunRequest['mode']>(initial.mode ?? 'full');
  const [source, setSource] = useState<RunRequest['source']>('mock');
  const [scriptId, setScriptId] = useState(initial.scriptId ?? scripts.find(script => script.script.reviewStatus === 'approved')?.id ?? '');
  const [convert, setConvert] = useState(initial.convert ?? false);
  const [freeText, setFreeText] = useState('');
  const [workflow, setWorkflow] = useState('');
  const [policy, setPolicy] = useState('');
  const [policies, setPolicies] = useState<{ id: string; version: number; title: string }[]>();
  const [budget, setBudget] = useState(project.budget);
  const [review, setReview] = useState(project.settings.reviewBeforeVideo);
  const [shotReview, setShotReview] = useState(project.settings.reviewStoryboard);
  const [bindings, setBindings] = useState<Record<string, string>>({});
  const [plan, setPlan] = useState<{ snapshot: RunPlan; input: RunRequest }>();
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [requestId] = useState(() => crypto.randomUUID());
  const approved = scripts.filter(script => script.script.reviewStatus === 'approved' && (source === 'mock' || script.source !== 'mock'));
  const selectedScript = approved.find(script => script.id === scriptId) ?? approved[0];
  const launch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    void perform(async () => {
      const [workflowId, workflowVersion] = workflow.split('@');
      const [creativePolicyId, policyVersion] = policy.split('@');
      const input = runRequestSchema.parse({
        mode, source, workflowId: workflowId || undefined, workflowVersion: workflowVersion ? Number(workflowVersion) : undefined,
        creativePolicyId: creativePolicyId || undefined, policyVersion: policyVersion ? Number(policyVersion) : undefined,
        scriptId: mode === 'video_only' && !convert ? selectedScript?.id : undefined,
        freeTextScript: mode !== 'full' && convert ? freeText : undefined,
        budget: budgetSchema.parse(budget), modelBindings: bindings, settings: { reviewBeforeVideo: review, reviewStoryboard: shotReview }
      });
      if (source === 'mock') {
        const run = await client.start(project.id, input, requestId);
        started(run.id);
      } else {
        setPlan({ input, snapshot: await client.plan(project.id, input) });
        setConfirmed(false);
      }
    }).finally(() => setSubmitting(false));
  };
  return <Modal title={plan ? '确认真实调用' : '创建运行'} close={close}>
    {plan ? <div className="form">
      <div className="warning-box">将把下列内容和生产所需数据发送给各模型服务。请先核对脱敏内容、接收方与预算。</div>
      <div className="padded panel">{plan.snapshot.profiles.map(profile => <div className="consent-provider" key={profile.id}>
        <strong>{profile.name}</strong><span>{profile.modelId} · v{profile.revision}</span>
        <small>{profile.destination}</small><small>{profile.inputType} · {profile.pricing ? `${profile.pricing.amount} ${profile.pricing.currency} / ${profile.pricing.unit}` : '费用未知'}</small>
      </div>)}</div>
      <details open><summary>外发文本</summary><Json value={plan.snapshot.preview} /></details>
      <details><summary>随任务发送的制作参数与策略</summary><Json value={plan.snapshot.textContext} /></details>
      {!!plan.snapshot.references.length && <details><summary>项目锁定的参考图</summary><Json value={plan.snapshot.references} /></details>}
      <p>最多 {plan.input.budget.maxCalls} 次调用，{plan.input.budget.maxVideoJobs} 次视频任务，{plan.input.budget.maxVideoSeconds} 秒视频生成。</p>
      {plan.snapshot.requiredUnknownConfirmation && !plan.input.budget.acceptUnknown && <div className="warning-box">存在未定价模型。返回运行设置并明确接受未知费用后，可按次数和生成秒数上限运行。</div>}
      <label className="check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />已核对外发数据，授权按上方预算调用真实服务</label>
      <div className="actions"><button onClick={() => setPlan(undefined)}>返回设置</button><button className="primary"
        disabled={!confirmed || submitting || (plan.snapshot.requiredUnknownConfirmation && !plan.input.budget.acceptUnknown)}
        onClick={() => { setSubmitting(true); void perform(async () => {
          const run = await client.start(project.id, { ...plan.input, confirmed: true, consentDigest: plan.snapshot.consentDigest }, requestId);
          started(run.id);
        }).finally(() => setSubmitting(false)); }}>授权并启动真实运行</button></div>
    </div> : <form className="form" onSubmit={launch}>
      <div className="grid columns-2">
        <label>运行范围<select value={mode} onChange={e => setMode(e.target.value as RunRequest['mode'])}>{Object.entries(modes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
        <label>模型模式<select value={source} onChange={e => setSource(e.target.value as RunRequest['source'])}>
          <option value="mock">模拟测试</option><option value="live">真实模型</option></select></label>
        <label>工作流版本<select value={workflow} onChange={e => setWorkflow(e.target.value)}><option value="">使用设置中的默认工作流</option>
          {workflows.map(item => <option key={item.id + item.version} value={item.id + '@' + item.version}>{item.title} v{item.version}</option>)}</select></label>
        <label>创作策略<select value={policy} onFocus={() => { if (!policies) void perform(async () => setPolicies(await client.policies())); }} onChange={e => setPolicy(e.target.value)}>
          <option value="">使用设置中的默认策略</option>{policies?.map(item => <option key={item.id + item.version} value={item.id + '@' + item.version}>{item.title} v{item.version}</option>)}</select></label>
      </div>
      {mode !== 'full' && <><label className="check"><input type="checkbox" checked={convert} onChange={e => setConvert(e.target.checked)} />转换并审核纯文本剧本</label>
        {convert ? <label>纯文本剧本<textarea required rows={5} maxLength={30000} value={freeText} onChange={event => setFreeText(event.target.value)} /></label>
          : mode === 'video_only' && <label>审核版剧本<select required value={selectedScript?.id ?? ''} onChange={e => setScriptId(e.target.value)}>
            {!approved.length && <option value="">没有可用的审核版剧本</option>}{approved.map(item => <option value={item.id} key={item.id}>{item.script.title} v{item.version}</option>)}
          </select></label>}</>}
      {mode !== 'video_only' && <label className="check"><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} />暂停等待人工剧本审核</label>}
      {mode !== 'script_only' && <label className="check"><input type="checkbox" checked={shotReview} onChange={e => setShotReview(e.target.checked)} />视频生成前审核分镜</label>}
      <details>
        <summary>预算与模型覆盖</summary>
        <div className="form grid columns-3">
          <label>最多调用次数<input type="number" min={1} max={400} value={budget.maxCalls} onChange={e => setBudget({ ...budget, maxCalls: +e.target.value })} /></label>
          <label>最多视频任务<input type="number" min={1} max={60} value={budget.maxVideoJobs} onChange={e => setBudget({ ...budget, maxVideoJobs: +e.target.value })} /></label>
          <label>最多生成秒数<input type="number" min={2} max={3600} value={budget.maxVideoSeconds} onChange={e => setBudget({ ...budget, maxVideoSeconds: +e.target.value })} /></label>
          <label>币种<input maxLength={3} value={budget.currency} onChange={e => setBudget({ ...budget, currency: e.target.value.toUpperCase() })} /></label>
          <label>已知费用上限<input inputMode="decimal" placeholder="未设置" value={budget.maxAmount ?? ''} onChange={e => setBudget({ ...budget, maxAmount: e.target.value || undefined })} /></label>
          <label className="check"><input type="checkbox" checked={budget.acceptUnknown} onChange={e => setBudget({ ...budget, acceptUnknown: e.target.checked })} />接受未知费用</label>
          {source === 'live' && (['text', 'image', 'video'] as const).map(key => <label key={key}>{({ text: '文本模型', image: '图像模型', video: '视频模型' })[key]}
            <select value={bindings[key] ?? ''} onChange={e => setBindings(current => {
              const next = { ...current }; if (e.target.value) next[key] = e.target.value; else delete next[key]; return next;
            })}>
              <option value="">采用默认或角色绑定</option>
              {profiles.filter(profile => profile.capability === key && profile.enabled).map(profile => <option value={profile.id} key={profile.id}>{profile.name}</option>)}
            </select></label>)}
        </div>
      </details>
      <button className="primary" disabled={submitting}>{source === 'mock' ? '启动模拟运行' : '预览外发数据'}</button>
    </form>}
  </Modal>;
}

type CardData = { title: string; state: TaskState; count: string; group: string };
type CardNode = Node<CardData, 'stage'>;
function StageCard({ data, selected }: NodeProps<CardNode>) {
  return <div className={`stage-card ${data.state}${selected ? ' selected' : ''}`}>
    <Handle type="target" position={Position.Left} />
    <div><strong>{data.title}</strong><small>{data.group}</small></div>
    <span className="stage-symbol" aria-hidden="true">{symbols[data.state] ?? '○'}</span>
    <Status value={data.state} />{data.count && <small className="stage-count">{data.count}</small>}
    <Handle type="source" position={Position.Right} />
  </div>;
}
const nodeTypes = { stage: StageCard };
function graph(workflow: Workflow, run?: RunView) {
  const depths = new Map<string, number>();
  const counts = new Map<number, number>();
  const definitions = workflow.nodes;
  const positions = new Map<string, number>();
  function calculate(id: string): number {
    if (depths.has(id)) return depths.get(id)!;
    const node = definitions.find(item => item.id === id);
    if (!node) return 0;
    const level = node.dependsOn.length ? 1 + Math.max(...node.dependsOn.map(calculate)) : 0;
    depths.set(id, level);
    return level;
  }
  definitions.forEach(node => {
    const depth = calculate(node.id);
    positions.set(node.id, counts.get(depth) ?? 0);
    counts.set(depth, (counts.get(depth) ?? 0) + 1);
  });
  const nodes: CardNode[] = definitions.map(def => {
    const group = Object.values(run?.tasks ?? {}).filter(task => task.nodeId === def.id && !task.retired);
    const state = group.find(task => task.state === 'unknown_submission')?.state ?? group.find(task => task.state === 'failed')?.state ??
      group.find(task => task.state === 'waiting_review')?.state ?? group.find(task => task.state === 'waiting_provider')?.state ??
      group.find(task => task.state === 'running')?.state ??
      (group.length && group.every(task => task.state === 'skipped') ? 'skipped' : group.length && group.every(task => ['succeeded', 'skipped'].includes(task.state)) ? 'succeeded' : 'pending');
    const depth = depths.get(def.id) ?? 0;
    const y = (positions.get(def.id) ?? 0) * 145 - ((counts.get(depth) ?? 1) - 1) * 72.5;
    const phase = def.scope === 'video' ? '视频' : def.scope === 'both' ? '通用' : '剧本';
    return { id: def.id, type: 'stage', position: { x: depth * 228, y }, data: {
      title: def.label, state, group: phase,
      count: group.length > 1 ? `${group.filter(item => ['succeeded', 'skipped'].includes(item.state)).length}/${group.length}` : ''
    } };
  });
  const edges: Edge[] = definitions.flatMap(node => node.dependsOn.filter(id => depths.has(id)).map(parent => ({
    id: parent + '/' + node.id, source: parent, target: node.id, type: 'smoothstep', style: { strokeWidth: 2 }
  })));
  return { nodes, edges };
}

export function WorkflowPage({ client, workflow, run, runs, artifacts, logs, connected, selectRun, launch, refresh, openResult, scripts, perform }: {
  client: ApplicationClient; workflow?: Workflow; run?: RunView; runs: RunListItem[]; artifacts: Artifact[]; logs: RunEvent[];
  connected: boolean; selectRun(id: string): void; launch(): void; refresh(): Promise<void>; openResult(): void; scripts: ScriptVersion[]; perform: Perform;
}) {
  const [selection, setSelection] = useState('');
  const [subtask, setSubtask] = useState('');
  const [notes, setNotes] = useState('');
  const [reviewScript, setReviewScript] = useState('');
  const [phase, setPhase] = useState<'all' | 'script' | 'video'>('all');
  const [viewMode, setViewMode] = useState<'map' | 'list'>('map');
  const canvas = useRef<ReactFlowInstance<CardNode, Edge> | null>(null);
  const activeWorkflow = run?.snapshot.workflow ?? workflow;
  const phases = (['all', 'script', 'video'] as const).filter(value => value === 'all' ||
    activeWorkflow?.nodes.some(definition => value === 'video' ? definition.scope === 'video' : ['script', 'convert'].includes(definition.scope)));
  const activePhase = phases.includes(phase) ? phase : 'all';
  const displayed = useMemo(() => {
    if (!activeWorkflow || activePhase === 'all') return activeWorkflow;
    const nodes = activeWorkflow.nodes.filter(definition => activePhase === 'video' ? definition.scope === 'video' :
      definition.scope === 'script' || definition.scope === 'convert');
    if (!nodes.length) return activeWorkflow;
    const ids = new Set(nodes.map(definition => definition.id));
    return { ...activeWorkflow, nodes: nodes.map(definition => ({ ...definition, dependsOn: definition.dependsOn.filter(id => ids.has(id)) })) };
  }, [activeWorkflow, activePhase]);
  const data = useMemo(() => displayed ? graph(displayed, run) : { nodes: [], edges: [] }, [displayed, run]);
  const node = displayed?.nodes.find(node => node.id === selection) ?? displayed?.nodes[0];
  const tasks = Object.values(run?.tasks ?? {}).filter(task => task.nodeId === node?.id);
  const task = tasks.find(item => item.id === subtask) ?? tasks[0];
  const draft = scripts.find(item => item.id === (reviewScript || run?.review?.scriptId));
  const control = (action: 'pause' | 'resume' | 'cancel') => {
    if (run && (action !== 'cancel' || window.confirm('结束本地运行？已提交的供应商任务仍可能计费。'))) {
      void perform(async () => { await client.control(run.id, action); await refresh(); });
    }
  };
  const review = (decision: 'approve' | 'revise' | 'reject') => {
    if (!run || (decision === 'reject' && !window.confirm('拒绝此审核并停止后续节点？'))) return;
    if (run.snapshot.source === 'live' && decision === 'approve' && !window.confirm('确认已审核待发送的剧本或分镜，授权后续节点在原预算内调用已选模型？')) return;
    void perform(async () => {
      await client.post(`/runs/${run.id}/reviews`, { decision, scriptId: reviewScript || undefined, notes });
      setNotes(''); setReviewScript(''); await refresh();
    });
  };
  const running = run && ['queued', 'running', 'waiting_review', 'paused'].includes(run.state);
  return <section className="page flow-page">
    <Header title="工作流" detail={activeWorkflow ? `${activeWorkflow.title} / v${activeWorkflow.version}` : undefined}>
      {runs.length > 0 && <select aria-label="选择运行" value={run?.id ?? ''} onChange={event => { setReviewScript(''); setNotes(''); selectRun(event.target.value); }}>
        <option value="" disabled>选择运行</option>
        {runs.map(item => <option value={item.id} key={item.id}>{item.source === 'mock' ? '模拟' : '真实'} · {modes[item.mode]} · {formatTime(item.createdAt)}</option>)}</select>}
      <button className="primary" onClick={launch}>创建运行</button>
    </Header>
    {run && <div className="run-strip">
      <div><span className={'origin ' + (run.snapshot.source === 'mock' ? 'mock' : 'real_provider')}>{run.snapshot.source === 'mock' ? '模拟测试' : '真实运行'}</span>
        <Status value={run.state} /><span>{countFinished(run)} / {Object.values(run.tasks).filter(task => !task.retired).length} 节点任务已完成</span>
        <span className={connected ? 'connection connected' : 'connection'}>{connected ? '事件流已连接' : '正在连接事件流'}</span></div>
      <div className="actions">{running && <><button onClick={() => control(run.paused ? 'resume' : 'pause')}>{run.paused ? '继续' : '暂停'}</button>
        <button className="quiet danger" onClick={() => control('cancel')}>取消运行</button></>}{run.result && <button onClick={openResult}>查看成片</button>}</div>
    </div>}
    {run?.review && run.tasks[run.review.nodeId]?.state === 'waiting_review' && <section className="review-banner">
      <div><h2>{run.review.scriptId ? '剧本待审核' : '分镜待审核'}</h2>
        <p>{draft?.script.title ?? (run.review.scriptId ? '查看当前剧本并决定是否继续' : '核对人物、镜头描述与生成费用')}</p>
        {draft && <details><summary>查看剧本与核查报告</summary><Json value={draft.markdown} /><Json value={draft.report} /></details>}</div>
      <div className="form">
        {!!run.review.scriptId && <label>审核版本<select value={reviewScript} onChange={e => setReviewScript(e.target.value)}>
          <option value="">本次生成的草稿</option>{scripts.filter(s => s.id !== run.review?.scriptId).map(item => <option value={item.id} key={item.id}>{item.script.title} v{item.version}</option>)}
        </select></label>}
        <input aria-label="审核备注" placeholder="审核或修订备注（可选）" value={notes} onChange={e => setNotes(e.target.value)} />
        <div className="actions"><button className="primary" onClick={() => review('approve')}>通过审核</button>
          {!!run.review.scriptId && <button onClick={() => review('revise')}>请求修订</button>}<button className="quiet danger" onClick={() => review('reject')}>拒绝</button></div>
      </div>
    </section>}
    {run?.result && <div className="result-bar"><strong>成片已通过技术检查</strong><span>{run.result.clipCount} 个镜头 · {duration(run.result.info.durationMs)}</span></div>}
    <div className="flow-body">
      <section className="canvas panel" aria-label="工作流画布">
        {activeWorkflow ? <><div className="canvas-tools">
          <div className="canvas-phases" aria-label="画布范围">
            {phases.map(value => <button key={value} aria-pressed={activePhase === value} onClick={() => {
                setPhase(value); setSelection(''); setSubtask('');
              }}>{({ all: '全流程', script: '剧本阶段', video: '视频阶段' })[value]}</button>)}
          </div>
          <div className="actions">
            {viewMode === 'map' && <><button aria-label="放大画布" onClick={() => void canvas.current?.zoomIn()}>＋</button>
              <button aria-label="缩小画布" onClick={() => void canvas.current?.zoomOut()}>－</button>
              <button onClick={() => void canvas.current?.fitView({ padding: .13 })}>适合画布</button></>}
            <button className="view-toggle" onClick={() => setViewMode(viewMode === 'map' ? 'list' : 'map')}>
              {viewMode === 'map' ? '节点列表' : '流程图'}
            </button>
          </div>
        </div>{viewMode === 'map' ? <ReactFlow<CardNode, Edge> key={(run?.id ?? 'definitions') + activeWorkflow.id + activePhase} nodes={data.nodes.map(item => ({ ...item, selected: item.id === node?.id }))}
          edges={data.edges} nodeTypes={nodeTypes} nodesDraggable={false} nodesConnectable={false}
          fitView fitViewOptions={{ padding: 0.13, maxZoom: 1.15 }} minZoom={0.2} maxZoom={1.8} onInit={view => { canvas.current = view; }}
          onNodeClick={(_event, item) => { setSelection(item.id); setSubtask(''); }} onNodeDoubleClick={(_event, item) => setSelection(item.id)}
          proOptions={{ hideAttribution: true }}><Background variant={BackgroundVariant.Dots} gap={19} size={1.2} /></ReactFlow> :
          <div className="node-list" aria-label="节点列表">
            <div className="node-list-head"><span>节点</span><span>阶段</span><span>状态</span><span>分支</span></div>
            {data.nodes.map(item => <button key={item.id} aria-pressed={item.id === node?.id} onClick={() => {
              setSelection(item.id); setSubtask('');
            }}><strong>{item.data.title}</strong><span>{item.data.group}</span><Status value={item.data.state} /><span>{item.data.count || '—'}</span></button>)}
          </div>}</>
          : <Empty title="正在加载工作流定义" />}
      </section>
      <aside className="panel inspector">
        <div className="panel-title"><h2>节点详情</h2></div>
        {node ? <div className="padded">
          <h3>{node.label}</h3><p className="subtle">{node.executor}</p>
          {!!tasks.length && <label>任务分支<select value={task?.id ?? ''} onChange={e => setSubtask(e.target.value)}>{tasks.map(item => <option key={item.id} value={item.id}>{item.itemId ?? node.label}</option>)}</select></label>}
          <NodeDetails task={task} run={run} client={client} perform={perform} refresh={refresh} artifacts={artifacts} />
          {run?.snapshot.templates[node.id]?.system && <details><summary>冻结提示词 v{run.snapshot.templates[node.id].version}</summary><Json value={run.snapshot.templates[node.id].system} /></details>}
          {!task && <details open><summary>输入映射</summary><Json value={node.inputs} /></details>}
        </div> : <Empty title="选择节点查看详情" />}
      </aside>
    </div>
    <EventLog logs={logs} />
  </section>;
}
function countFinished(run: RunView) { return Object.values(run.tasks).filter(task => !task.retired && ['succeeded', 'skipped'].includes(task.state)).length; }
export function NodeDetails({ task, run, client, perform, refresh, artifacts }: {
  task?: NodeRun; run?: RunView; client: ApplicationClient; perform: Perform; refresh(): Promise<void>; artifacts: Artifact[];
}) {
  const [used, setUsed] = useState<UsageView>();
  if (!run || !task) return <p className="subtle">创建运行后显示节点状态。</p>;
  const model = run.snapshot.models[task.nodeId];
  const retry = (regenerate: boolean) => {
    const acknowledgeUnknown = task.state === 'unknown_submission';
    if ((acknowledgeUnknown || run.snapshot.source === 'live') &&
       !window.confirm(acknowledgeUnknown ? '我已核对供应商任务和账单，并接受可能重复计费。' : '确认使用原有模型与预算执行节点？')) return;
    void perform(async () => { await client.post(`/runs/${run.id}/nodes/${encodeURIComponent(task.id)}/retry`, { acknowledgeUnknown, regenerate }); await refresh(); });
  };
  return <div className="node-details">
    <Status value={task.state} />
    <dl className="kv"><dt>模型</dt><dd>{model ? `${model.modelId} / v${model.revision}` : '本地节点'}</dd>
      <dt>执行轮次</dt><dd>{task.attempt || '—'}</dd><dt>耗时</dt><dd>{task.startedAt && task.endedAt ? duration(Date.parse(task.endedAt) - Date.parse(task.startedAt)) : '—'}</dd>
      {task.providerJobId && <><dt>任务 ID</dt><dd>{task.providerJobId}</dd></>}</dl>
    {task.message && <p>{task.message}{task.progress !== undefined ? ` ${Math.round(task.progress * 100)}%` : ''}</p>}
    {task.error && <div role="alert" className="warning-box">{task.error.message}<small>{task.error.providerCode ?? task.error.code}</small></div>}
    <div className="actions">
      {['failed', 'unknown_submission'].includes(task.state) && <button onClick={() => retry(false)}>恢复或重试</button>}
      {(task.state === 'succeeded' || task.state === 'failed') && model?.capability !== 'text' && <button onClick={() => retry(true)}>重新执行</button>}
    </div>
    <details><summary>输入</summary><Json value={task.input} /></details>
    <details><summary>输出</summary><Json value={task.output} /></details>
    <details onToggle={event => { if (event.currentTarget.open) void perform(async () => setUsed(await client.usage(run.id))); }}>
      <summary>模型调用记录</summary><Json value={used?.calls.filter(call => call.nodeId === task.id).map(call => ({
        id: call.id, state: call.state, usage: call.usage, estimate: call.estimateMicros, job: call.job, error: call.error,
        rawExcerpt: call.capability === 'text' && task.state === 'failed' && call.output && (call.output as { text?: string }).text?.slice(0, 600)
      }))} />
    </details>
    {!!task.artifactIds.length && <details><summary>工件（{task.artifactIds.length}）</summary>
      {task.artifactIds.map(id => {
        const asset = artifacts.find(item => item.id === id);
        return asset ? <div className="inspector-preview" key={id}>
          {asset.mimeType.startsWith('image/') ? <ImagePreview client={client} id={id} name={asset.fileName} /> :
            asset.mimeType === 'video/mp4' ? <VideoPlayer client={client} id={id} /> : <span>{asset.fileName}</span>}
        </div> : null;
      })}
    </details>}
  </div>;
}

export function EventLog({ logs }: { logs: RunEvent[] }) {
  return <section className="panel events"><div className="panel-title"><h2>执行事件</h2><small>{logs.length} 条近期记录</small></div>
    {logs.length ? <ol>{logs.slice(-120).reverse().map(event => <li key={event.eventId}><time dateTime={event.timestamp}>{new Date(event.timestamp).toLocaleTimeString('zh-CN', { hour12: false })}</time>
      <Status value={event.state} /><code>{event.nodeId ?? '主 Agent'}</code><span>{event.message}</span></li>)}</ol> :
      <p className="subtle padded">运行启动后显示真实节点和供应商事件。</p>}
  </section>;
}
