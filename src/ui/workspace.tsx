import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApplicationClient, PublicProfile, RunListItem, RunView } from '../client/application-client';
import type { DesktopBridge } from '../client/desktop-bridge';
import type { Artifact, CaseSource, Project, RunEvent, ScriptVersion } from '../contracts/entities';
import type { Workflow } from '../contracts/schemas';
import type { AdapterDescriptor } from '../providers/protocol';
import type { Preferences } from '../application/catalogue';
import { ProjectLibrary, CasePage, ScriptPage } from './project-pages';
import { AgentsPage, SettingsPage } from './config-pages';
import { ModelsPage } from './models-page';
import { FinalPage, MediaPage, PeopleAndShots, TasksPage } from './video-pages';
import { RunLaunch, WorkflowPage, type LaunchOptions } from './workflow-page';
import { Empty, type Perform } from './shared';
import { appVersion } from '../contracts/version';

type Page = 'projects' | 'case' | 'workflow' | 'script' | 'shots' | 'assets' | 'final' | 'agents' | 'models' | 'tasks' | 'settings';
interface ProjectData {
  project: Project; source: CaseSource | null; runs: RunListItem[]; scripts: ScriptVersion[]; artifacts: Artifact[];
}
const production: [Page, string][] = [
  ['case', '案例与策略'], ['workflow', '工作流'], ['script', '剧本工作台'], ['shots', '人物与分镜'],
  ['assets', '素材库'], ['final', '视频成片'], ['tasks', '任务与用量']
];
const configuration: [Page, string][] = [
  ['agents', 'Agent 与工作流'], ['models', '模型中心'], ['settings', '设置']
];

export function App({ client, desktop }: { client: ApplicationClient; desktop: DesktopBridge }) {
  const [page, setPage] = useState<Page>('projects');
  const [projects, setProjects] = useState<Project[]>([]);
  const [data, setData] = useState<ProjectData>();
  const [runId, setRunId] = useState('');
  const [run, setRun] = useState<RunView>();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [profiles, setProfiles] = useState<PublicProfile[]>([]);
  const [adapters, setAdapters] = useState<AdapterDescriptor[]>([]);
  const [preferences, setPreferences] = useState<Preferences>();
  const [toast, setToast] = useState<{ message: string; error: boolean }>();
  const [showLaunch, setShowLaunch] = useState<LaunchOptions>();
  const [loading, setLoading] = useState(0);
  const latestProject = useRef('');
  const selectedRun = useRef('');
  const runState = useRef('');
  const toastTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const perform: Perform = useCallback(async (work, success) => {
    setLoading(current => current + 1);
    try {
      const result = await work();
      if (success) {
        clearTimeout(toastTimeout.current);
        setToast({ message: success, error: false });
        toastTimeout.current = setTimeout(() => setToast(undefined), 4500);
      }
      return result;
    } catch (error) {
      clearTimeout(toastTimeout.current);
      setToast({ message: error instanceof Error ? error.message : '后台操作失败', error: true });
      return undefined;
    } finally { setLoading(current => Math.max(0, current - 1)); }
  }, []);
  const refreshProjects = useCallback(async () => { setProjects(await client.projects()); }, [client]);
  const configurationReload = useCallback(async () => {
    const [definitions, models, capabilities, prefs] = await Promise.all([
      client.workflows(), client.models(), client.adapters(), client.get<Preferences>('/settings')
    ]);
    setWorkflows(definitions); setProfiles(models); setAdapters(capabilities); setPreferences(prefs);
  }, [client]);
  const loadProject = useCallback(async (id: string) => {
    const [detail, runs, scripts, artifacts] = await Promise.all([client.project(id), client.runs(id), client.scripts(id), client.artifacts(id)]);
    if (latestProject.current !== id) return;
    setData({ ...detail, runs, scripts, artifacts });
  }, [client]);
  const selectRun = useCallback((id: string) => {
    if (selectedRun.current === id) return;
    selectedRun.current = id;
    runState.current = '';
    setRunId(id);
    setRun(undefined);
    setEvents([]);
    setConnected(false);
  }, []);
  const refresh = useCallback(async () => {
    const project = latestProject.current;
    const currentRun = selectedRun.current;
    await Promise.all([
      project ? loadProject(project) : Promise.resolve(),
      currentRun ? client.run(currentRun).then(item => { if (selectedRun.current === currentRun) setRun(item); }) : Promise.resolve()
    ]);
  }, [client, loadProject]);

  function openProject(id: string) {
    latestProject.current = id;
    setData(undefined);
    selectRun('');
    setPage('case');
    void perform(async () => {
      await loadProject(id);
      if (latestProject.current === id) {
        const items = await client.runs(id);
        if (latestProject.current === id && !selectedRun.current) selectRun(items[0]?.id ?? '');
      }
    });
  }
  const newRun = (id: string) => {
    setShowLaunch(undefined);
    selectRun(id);
    setPage('workflow');
    void perform(refresh);
  };
  useEffect(() => { void perform(async () => { await Promise.all([refreshProjects(), configurationReload()]); }); }, [perform, refreshProjects, configurationReload]);
  useEffect(() => {
    const theme = preferences?.theme ?? 'light';
    const query = matchMedia('(prefers-color-scheme: dark)');
    const update = () => { document.documentElement.dataset.theme = theme === 'system' ? (query.matches ? 'dark' : 'light') : theme; };
    query.addEventListener('change', update);
    update();
    return () => query.removeEventListener('change', update);
  }, [preferences?.theme]);
  useEffect(() => {
    if (!runId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fetching = false;
    const get = async () => {
      if (fetching || controller.signal.aborted || selectedRun.current !== runId) return;
      fetching = true;
      try {
        const item = await client.run(runId, controller.signal);
        if (controller.signal.aborted || selectedRun.current !== runId) return;
        setRun(item);
        if (runState.current !== item.state && ['waiting_review', 'succeeded', 'failed', 'completed_with_errors', 'cancelled'].includes(item.state)) {
          void loadProject(item.projectId).catch(() => {});
        }
        runState.current = item.state;
      } catch { /* SSE reconnect and the explicit refresh action recover intermittent requests. */ }
      finally { fetching = false; }
    };
    const queue = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; void get(); }, 100);
    };
    void get();
    void client.events(runId, {
      signal: controller.signal,
      onEvent: event => {
        setEvents(items => [...items.slice(-299), event]);
        queue();
      },
      onConnection: value => { setConnected(value); queue(); }
    }).catch(() => { if (!controller.signal.aborted) setConnected(false); });
    const poll = setInterval(() => { void get(); }, 3000);
    return () => { controller.abort(); clearTimeout(timer); clearInterval(poll); };
  }, [client, runId, loadProject]);
  const active = data?.project;
  const defaultWorkflow = workflows.find(item => item.id === preferences?.workflowId) ?? workflows[0];
  const button = ([id, name]: [Page, string]) => <button className={page === id ? 'nav-item active' : 'nav-item'}
    aria-current={page === id ? 'page' : undefined} key={id} onClick={() => {
      setPage(id);
      if (id === 'projects') void perform(refreshProjects);
    }}>{name}</button>;
  const mediaProps = active && data ? { client, desktop, project: active, artifacts: data.artifacts, run, reload: refresh, perform } : undefined;
  let content;
  if (page === 'projects') content = <ProjectLibrary client={client} projects={projects} perform={perform} refresh={refreshProjects} open={openProject} />;
  else if (page === 'models') content = <ModelsPage client={client} desktop={desktop} profiles={profiles} adapters={adapters}
    perform={perform} refresh={configurationReload} project={active} showRun={newRun} />;
  else if (page === 'agents') content = <AgentsPage client={client} profiles={profiles} workflows={workflows} perform={perform} reload={configurationReload} />;
  else if (page === 'settings') content = preferences ? <SettingsPage client={client} desktop={desktop} prefs={preferences}
    workflows={workflows} refresh={configurationReload} perform={perform} /> : <Empty title="正在读取设置" />;
  else if (active && data && mediaProps) {
    if (page === 'case') content = <CasePage key={active.id + (data.source?.id ?? '')} client={client} project={active} source={data.source}
      perform={perform} reload={refresh} launch={() => setShowLaunch({})} />;
    if (page === 'workflow') content = <WorkflowPage key={active.id} client={client} workflow={defaultWorkflow} run={run} runs={data.runs}
      artifacts={data.artifacts} scripts={data.scripts} logs={events} connected={connected} selectRun={selectRun}
      launch={() => setShowLaunch({})} refresh={refresh} perform={perform} openResult={() => setPage('final')} />;
    if (page === 'script') content = <ScriptPage key={active.id} client={client} project={active} scripts={data.scripts} run={run}
      perform={perform} reload={refresh} startVideo={scriptId => setShowLaunch({ mode: 'video_only', scriptId })}
      convert={() => setShowLaunch({ mode: 'script_only', convert: true })} />;
    if (page === 'shots') content = <PeopleAndShots {...mediaProps} scripts={data.scripts} />;
    if (page === 'assets') content = <MediaPage {...mediaProps} />;
    if (page === 'final') content = <FinalPage {...mediaProps} showShots={() => setPage('shots')} />;
    if (page === 'tasks') content = <TasksPage client={client} run={run} runs={data.runs} logs={events} select={selectRun} perform={perform} />;
  }
  return <div className="workbench">
    <header className="topbar">
      <div className="brand"><strong>LegalDrama Studio</strong></div>
      {active && <div className="top-context"><span>当前项目</span><strong title={active.title}>{active.title}</strong></div>}
      <div className="app-state">{loading > 0 ? <span role="status">正在处理</span> : <span><i /> 本地服务</span>}</div>
    </header>
    <aside className="sidebar" aria-label="工作台导航">
      <nav>{button(['projects', '项目库'])}
        {latestProject.current && <div className="nav-group"><small>制作</small>{production.map(button)}</div>}
        <div className="nav-group"><small>配置</small>{configuration.map(button)}</div>
      </nav>
      <div className="sidebar-foot"><small>v{appVersion}</small></div>
    </aside>
    <main className="workspace">{content ?? <Empty title="正在读取项目" />}</main>
    {toast && <div className={'toast' + (toast.error ? ' error' : '')} role={toast.error ? 'alert' : 'status'}>
      <span>{toast.message}</span><button aria-label="关闭提示" className="icon-button" onClick={() => setToast(undefined)}>×</button>
    </div>}
    {showLaunch && active && data && <RunLaunch project={active} client={client} workflows={workflows} scripts={data.scripts} profiles={profiles}
      perform={perform} initial={showLaunch} close={() => setShowLaunch(undefined)} started={newRun} />}
  </div>;
}
