import { useEffect, useState } from 'react';
import type { ApplicationClient, PublicProfile } from '../client/application-client';
import type { DesktopBridge } from '../client/desktop-bridge';
import type { Template } from '../contracts/entities';
import { policySchema, workflowSchema, type Capability, type Policy, type Workflow } from '../contracts/schemas';
import type { Preferences } from '../application/catalogue';
import { Empty, Header, Json, saveJson, type Perform } from './shared';

type AgentSummary = { id: string; label: string; description: string; capability?: Capability; tools: string[]; template: Template };
export function AgentsPage({ client, profiles, workflows, perform, reload }: {
  client: ApplicationClient; profiles: PublicProfile[]; workflows: Workflow[]; perform: Perform; reload(): Promise<void>;
}) {
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  const [active, setActive] = useState<AgentSummary>();
  const [policyList, setPolicyList] = useState<Policy[]>([]);
  const [tab, setTab] = useState<'agent' | 'workflow' | 'policy'>('agent');
  const [document, setDocument] = useState('');
  const [details, setDetails] = useState<unknown>();
  const fetch = () => Promise.all([client.page<AgentSummary>('/agents'), client.policies()]).then(([agents, policies]) => { setAgents(agents); setPolicyList(policies); });
  useEffect(() => { void perform(fetch); }, [client, perform]);
  const fill = (item: AgentSummary) => {
    setActive(item); setDetails(undefined);
    void perform(async () => setDetails(await client.get(`/agents/${encodeURIComponent(item.id)}`)));
  };
  return <section className="page">
    <Header title="Agent 与工作流" detail="角色模板、编排图和创作规则按版本保存。"/>
    <div className="tabs line-tabs">
      <button className={tab === 'agent' ? 'selected' : ''} onClick={() => setTab('agent')}>子智能体</button>
      <button className={tab === 'workflow' ? 'selected' : ''} onClick={() => { setTab('workflow'); setDocument(''); }}>工作流版本</button>
      <button className={tab === 'policy' ? 'selected' : ''} onClick={() => { setTab('policy'); setDocument(''); }}>创作策略</button>
    </div>
    {tab === 'agent' ? <div className="two-region">
      <div className="panel menu-list">{agents.map(item => <button key={item.id} className={active?.id === item.id ? 'selected' : ''} onClick={() => fill(item)}>
        <strong>{item.label}</strong><small>{item.id} · v{item.template.version}</small></button>)}</div>
      <div className="panel padded">{active ? <div className="form">
        <h2>{active.label}</h2><p>{active.description}</p>
        <label>系统提示词<textarea rows={9} maxLength={20000} value={active.template.system} onChange={e => setActive({ ...active, template: { ...active.template, system: e.target.value } })} /></label>
        {active.capability && <label>角色指定模型<select value={active.template.modelProfileId ?? ''} onChange={e => setActive({ ...active, template: { ...active.template, modelProfileId: e.target.value || undefined } })}>
          <option value="">采用能力默认</option>{profiles.filter(profile => profile.capability === active.capability).map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
        </select></label>}
        <label className="check"><input type="checkbox" checked={active.template.enabled} onChange={e => setActive({ ...active, template: { ...active.template, enabled: e.target.checked } })} />在声明可选的工作流节点中启用</label>
        <button className="primary" onClick={() => void perform(async () => {
          const template = await client.patch<Template>(`/agents/${active.id}`, { system: active.template.system || undefined, enabled: active.template.enabled,
            modelProfileId: active.template.modelProfileId ?? null });
          setActive({ ...active, template }); await fetch();
        }, '已保存新模板版本')}>保存模板版本</button>
        <details><summary>结构化契约与历史版本</summary><Json value={details} /></details>
      </div> : <Empty title="选择角色编辑模板和模型绑定" />}</div>
    </div> : <div className="two-region">
      <div className="panel menu-list">{(tab === 'workflow' ? workflows : policyList).map(item => <button key={item.id + item.version}
        onClick={() => setDocument(JSON.stringify({ ...item, version: item.version + 1 }, null, 2))}><strong>{item.title}</strong><small>{item.id} · v{item.version}</small></button>)}</div>
      <div className="panel padded form"><label>{tab === 'workflow' ? '工作流 JSON' : '创作策略 JSON'}
        <textarea className="code-editor" rows={22} value={document} onChange={e => setDocument(e.target.value)} placeholder="从左侧版本建立副本，或粘贴新的 JSON 定义。" /></label>
        <button className="primary" onClick={() => void perform(async () => {
          const json = JSON.parse(document);
          if (tab === 'workflow') await client.post('/workflows', workflowSchema.parse(json));
          else await client.post('/policies', policySchema.parse(json));
          await fetch(); await reload(); setDocument('');
        }, '已注册新版本')}>验证并注册</button></div>
    </div>}
  </section>;
}

export function SettingsPage({ client, desktop, prefs, workflows, perform, refresh }: {
  client: ApplicationClient; desktop: DesktopBridge; prefs: Preferences; workflows: Workflow[]; perform: Perform; refresh(): Promise<void>;
}) {
  const [current, setCurrent] = useState(prefs);
  const [health, setHealth] = useState<unknown>();
  const [policies, setPolicies] = useState<Policy[]>([]);
  useEffect(() => { void perform(async () => setPolicies(await client.policies())); }, [client, perform]);
  const folder = (key: 'assetDirectory' | 'ffmpegDirectory') => void perform(async () => {
    const directory = await desktop.chooseDirectory();
    if (directory) setCurrent(value => ({ ...value, [key]: directory }));
  });
  return <section className="page">
    <Header title="设置" detail="存储、媒体工具、连接方式和工作台外观。"><button onClick={() => void perform(async () => saveJson(await client.get('/openapi.json'), 'legal-drama-openapi.json'))}>导出 OpenAPI</button></Header>
    <div className="two-region">
      <div className="panel padded form">
        <label>新项目素材根目录<div className="inline-input"><input placeholder="使用系统应用数据目录" value={current.assetDirectory ?? ''} onChange={e => setCurrent({ ...current, assetDirectory: e.target.value })} />
          <button onClick={() => folder('assetDirectory')}>选择</button></div></label>
        <label>FFmpeg 与 ffprobe 目录<div className="inline-input"><input placeholder="从系统 PATH 查找" value={current.ffmpegDirectory ?? ''} onChange={e => setCurrent({ ...current, ffmpegDirectory: e.target.value })} />
          <button onClick={() => folder('ffmpegDirectory')}>选择</button></div></label>
        <label>默认工作流<select value={current.workflowId} onChange={e => setCurrent({ ...current, workflowId: e.target.value })}>
          {[...new Map(workflows.map(item => [item.id, item])).values()].map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        <label>默认策略<select value={current.policyId} onChange={e => setCurrent({ ...current, policyId: e.target.value })}>
          {[...new Map(policies.map(item => [item.id, item])).values()].map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
        </select></label>
        <label>主题<select value={current.theme} onChange={e => setCurrent({ ...current, theme: e.target.value as Preferences['theme'] })}>
          <option value="dark">深色</option><option value="light">浅色</option><option value="system">跟随系统</option>
        </select></label>
        <label className="check"><input type="checkbox" checked={current.allowLocalHttp} onChange={e => setCurrent({ ...current, allowLocalHttp: e.target.checked })} />开发选项：允许本机 HTTP 模型端点</label>
        <div className="actions"><button className="primary" onClick={() => void perform(async () => {
          await client.patch('/settings', current); await refresh();
        }, '已保存设置')}>保存设置</button><button onClick={() => void perform(async () => setHealth(await client.get('/health')))}>运行媒体诊断</button></div>
      </div>
      <div className="panel padded"><h2>本地后台</h2><p>项目数据保存在 SQLite 与本地文件中。该服务只接受当前桌面的本机连接。</p>
        {health ? <Json value={health} /> : <p className="subtle">运行媒体诊断可检查 H.264、AAC、字幕和 ffprobe。</p>}</div>
    </div>
  </section>;
}
