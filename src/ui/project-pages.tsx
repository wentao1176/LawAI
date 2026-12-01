import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ApplicationClient, RunView } from '../client/application-client';
import type { Artifact, CaseSource, Project, ScriptVersion } from '../contracts/entities';
import type { Character, Script, Settings } from '../contracts/schemas';
import { scriptSchema } from '../contracts/schemas';
import { scriptMarkdown } from '../domain/rules';
import { Download, Empty, formatTime, Header, Json, Modal, OriginLabel, textFile, type Perform } from './shared';

export function ProjectLibrary({ client, projects, perform, refresh, open }: {
  client: ApplicationClient; projects: Project[]; perform: Perform; refresh(): Promise<void>; open(id: string): void;
}) {
  const [search, setSearch] = useState('');
  const [newProject, setNewProject] = useState(false);
  const [archive, setArchive] = useState<Project[] | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const create = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('title') ?? '').trim();
    void perform(async () => {
      const item = await client.post<Project>('/projects', { title: name });
      await refresh();
      open(item.id);
    }, '已新建项目');
  };
  const sample = () => void perform(async () => {
    const example = await client.get<{ text: string }>('/example');
    const project = await client.post<Project>('/projects', {
      title: '虚构合同纠纷示例', settings: { shotCount: 3, targetDurationMs: 6000, resolution: '480P' }
    });
    await client.post(`/projects/${project.id}/case-sources`, { text: example.text, sourceType: 'md', filename: 'example-case.md' });
    await refresh();
    open(project.id);
  }, '已创建示例项目');
  const filtered = projects.filter(item => item.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()));
  return <section className="page">
    <Header title="项目库">
      <button onClick={() => upload.current?.click()}>导入项目包</button>
      <button className="primary" onClick={() => setNewProject(true)}>新建项目</button>
    </Header>
    <input ref={upload} type="file" hidden accept=".zip,application/zip" onChange={event => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (file) void perform(async () => { const item = await client.importProject(file); await refresh(); open(item.id); }, '已导入项目');
    }} />
    <div className="library-tools"><label className="search"><input type="search" aria-label="搜索项目" placeholder="搜索项目名称" value={search} onChange={e => setSearch(e.target.value)} /></label>
      <button className="quiet" onClick={() => void perform(async () => setArchive(await client.page<Project>('/projects/archived')))}>已移除项目</button></div>
    {filtered.length ? <div className="table project-table"><div className="table-head"><span>项目</span><span>画幅与时长</span><span>最近更新</span><span>操作</span></div>
      {filtered.map(item => <div className="table-row" key={item.id}>
        <button className="link-button project-name" onClick={() => open(item.id)}>{item.title}</button>
        <span>{item.settings.aspectRatio} · {item.settings.targetDurationMs / 1000} 秒</span><span>{formatTime(item.updatedAt)}</span>
        <div className="actions"><button className="quiet" onClick={() => open(item.id)}>打开</button>
          <button className="quiet" onClick={() => void perform(async () => { const copy = await client.post<Project>(`/projects/${item.id}/duplicate`); await refresh(); open(copy.id); }, '已复制项目')}>复制</button>
          <button className="quiet danger" onClick={() => {
            if (window.confirm('将此项目移入已移除列表？可从项目库恢复。')) void perform(async () => { await client.remove(`/projects/${item.id}`); await refresh(); }, '项目已移除');
          }}>移除</button></div>
      </div>)}</div> : <div className="library-empty">
      <h2>{search ? '没有匹配的项目' : '暂无项目'}</h2>
      {!search && <><p>可用一则虚构合同纠纷试跑剧本和成片流程。</p>
        <button onClick={sample}>创建示例项目</button></>}
    </div>}
    {!!filtered.length && <div className="footer-actions"><button onClick={sample}>创建示例项目</button></div>}
    {newProject && <Modal title="新建项目" close={() => setNewProject(false)}><form className="form" onSubmit={create}>
      <label>项目名称<input name="title" required maxLength={300} autoFocus /></label><button className="primary">创建项目</button>
    </form></Modal>}
    {archive && <Modal title="已移除项目" close={() => setArchive(null)}>
      {archive.length ? archive.map(item => <div className="inline-row" key={item.id}><strong>{item.title}</strong>
        <button onClick={() => void perform(async () => {
          await client.post(`/projects/${item.id}/restore`);
          setArchive(prev => prev?.filter(entry => entry.id !== item.id) ?? null);
          await refresh();
        }, '已恢复项目')}>恢复</button></div>) : <Empty title="没有已移除的项目" />}
    </Modal>}
  </section>;
}

export function CasePage({ project, source, client, perform, reload, launch }: {
  project: Project; source: CaseSource | null; client: ApplicationClient; perform: Perform; reload(): Promise<void>; launch(): void;
}) {
  const [text, setText] = useState(source?.text ?? '');
  const [preview, setPreview] = useState(source?.anonymized ?? '');
  const [title, setTitle] = useState(project.title);
  const [settings, setSettings] = useState(project.settings);
  const [projectBudget, setProjectBudget] = useState(project.budget);
  const [enforceBudget, setEnforceBudget] = useState(project.enforceProjectBudget ?? false);
  const [filename, setFilename] = useState(source?.filename);
  const [sourceType, setSourceType] = useState<CaseSource['sourceType']>(source?.sourceType ?? 'paste');
  const file = useRef<HTMLInputElement>(null);
  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => setSettings(current => ({ ...current, [key]: value }));
  const calculate = async (input: string) => {
    if (!input.trim()) { setPreview(''); return ''; }
    const result = await client.post<{ text: string }>('/case-redaction', { text: input });
    setPreview(result.text);
    return result.text;
  };
  const save = () => perform(async () => {
    const redacted = preview.trim() || await calculate(text);
    if (text.trim()) await client.post(`/projects/${project.id}/case-sources`, { text, anonymized: redacted, sourceType, filename });
    await client.patch(`/projects/${project.id}`, { title, settings, budget: enforceBudget ? projectBudget : undefined, enforceProjectBudget: enforceBudget });
    await reload();
    return true;
  }, '已保存案例与制作参数');
  return <section className="page">
    <Header title="案例与策略" detail="案例原文保存在本机。真实运行使用下方脱敏版本。">
      <button onClick={() => file.current?.click()}>导入 TXT / MD</button>
      <button className="primary" onClick={() => void save()}>保存案例</button>
    </Header>
    <input type="file" ref={file} hidden accept=".txt,.md,text/plain,text/markdown" onChange={event => {
      const selected = event.currentTarget.files?.[0];
      event.currentTarget.value = '';
      if (selected) void perform(async () => {
        const data = await textFile(selected);
        setText(data); setFilename(selected.name); setSourceType(selected.name.toLowerCase().endsWith('.md') ? 'md' : 'txt'); await calculate(data);
      });
    }} />
    <div className="case-panels">
      <section className="editor"><div className="panel-title"><h2>案例原文</h2><small>{filename ?? (text ? text.length + ' 字符' : '')}</small></div>
        <textarea aria-label="案例原文" maxLength={300000} value={text} placeholder="粘贴案例文本…" onChange={event => { setText(event.target.value); setPreview(''); }} />
        <div className="lined-actions"><button onClick={() => void perform(async () => { const sample = await client.get<{ text: string }>('/example'); setText(sample.text); setSourceType('paste'); setFilename(undefined); await calculate(sample.text); })}>载入虚构案例</button></div>
      </section>
      <section className="editor"><div className="panel-title"><h2>外发文本预览</h2><button onClick={() => void perform(() => calculate(text))}>自动脱敏</button></div>
        <textarea aria-label="外发文本预览" maxLength={300000} value={preview} placeholder="生成预览后，可手动替换姓名、地址等可识别内容。" onChange={event => setPreview(event.target.value)} />
        <div className="lined-actions subtle">请在发送之前核对自动脱敏结果。</div>
      </section>
    </div>
    <section className="panel form-panel"><div className="panel-title"><h2>制作参数</h2><button onClick={() => {
      setSettings(current => ({ ...current, shotCount: 2, targetDurationMs: 10000, resolution: '720P' }));
    }}>低用量预设</button></div>
      <div className="form grid columns-4">
        <label>项目名称<input value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label>画幅<select value={settings.aspectRatio} onChange={e => update('aspectRatio', e.target.value as Settings['aspectRatio'])}>{['9:16', '16:9', '1:1', '4:3', '3:4'].map(item => <option key={item}>{item}</option>)}</select></label>
        <label>目标时长（秒）<input type="number" min={2} max={600} value={settings.targetDurationMs / 1000} onChange={e => update('targetDurationMs', Number(e.target.value) * 1000)} /></label>
        <label>镜头数<input type="number" min={1} max={30} value={settings.shotCount} onChange={e => update('shotCount', Number(e.target.value))} /></label>
        <label>分辨率<select value={settings.resolution} onChange={e => update('resolution', e.target.value as Settings['resolution'])}>
          <option>480P</option><option>720P</option><option>1080P</option></select></label>
        <label>帧率<input type="number" min={15} max={60} value={settings.fps} onChange={e => update('fps', Number(e.target.value))} /></label>
        <label>画面适配<select value={settings.fit} onChange={e => update('fit', e.target.value as Settings['fit'])}><option value="pad">补边</option><option value="crop">裁剪</option></select></label>
        <label>音轨<select value={settings.audioMode} onChange={e => update('audioMode', e.target.value as Settings['audioMode'])}>
          <option value="silent_subtitles">纯字幕（无配音）</option><option value="native_video_audio">使用视频模型原生音频</option></select></label>
        <label>目标受众<input value={settings.audience} onChange={e => update('audience', e.target.value)} /></label>
        <label>输出语言<input value={settings.language} onChange={e => update('language', e.target.value)} /></label>
        <label>法域<input placeholder="未知" value={settings.jurisdiction} onChange={e => update('jurisdiction', e.target.value)} /></label>
        <label>适用日期<input placeholder="未知" value={settings.applicableDate} onChange={e => update('applicableDate', e.target.value)} /></label>
        <label className="check"><input type="checkbox" checked={settings.burnSubtitles} onChange={e => update('burnSubtitles', e.target.checked)} />将字幕烧录到成片</label>
        <label className="span-all">创作备注<textarea rows={2} value={settings.creativeNotes} onChange={e => update('creativeNotes', e.target.value)} /></label>
        <label className="span-all">成片说明<input value={settings.notice} maxLength={200} onChange={e => update('notice', e.target.value)} /></label>
      </div>
      <details className="padded"><summary>项目累计预算</summary>
        <div className="form">
          <label className="check"><input type="checkbox" checked={enforceBudget} onChange={e => setEnforceBudget(e.target.checked)} />同时限制项目内全部运行的调用与费用</label>
          {enforceBudget && <div className="grid columns-4">
            <label>调用次数<input type="number" min={1} max={400} value={projectBudget.maxCalls} onChange={e => setProjectBudget({ ...projectBudget, maxCalls: Number(e.target.value) })} /></label>
            <label>视频次数<input type="number" min={1} max={60} value={projectBudget.maxVideoJobs} onChange={e => setProjectBudget({ ...projectBudget, maxVideoJobs: Number(e.target.value) })} /></label>
            <label>视频秒数<input type="number" min={2} max={3600} value={projectBudget.maxVideoSeconds} onChange={e => setProjectBudget({ ...projectBudget, maxVideoSeconds: Number(e.target.value) })} /></label>
            <label>金额上限（{projectBudget.currency}）<input inputMode="decimal" value={projectBudget.maxAmount ?? ''} onChange={e => setProjectBudget({ ...projectBudget, maxAmount: e.target.value || undefined })} /></label>
            <label className="check"><input type="checkbox" checked={projectBudget.acceptUnknown} onChange={e => setProjectBudget({ ...projectBudget, acceptUnknown: e.target.checked })} />允许费用未知的调用</label>
          </div>}
        </div>
      </details>
      <div className="footer-actions"><button onClick={() => void save().then(done => { if (done) launch(); })}>保存并打开运行设置</button></div>
    </section>
  </section>;
}

export function ScriptPage({ project, scripts, run, client, reload, perform, startVideo, convert }: {
  project: Project; scripts: ScriptVersion[]; run?: RunView; client: ApplicationClient;
  reload(): Promise<void>; perform: Perform; startVideo(scriptId: string): void; convert(): void;
}) {
  const [selected, setSelected] = useState('');
  const version = scripts.find(item => item.id === selected) ?? scripts.find(item => item.id === project.activeScriptId) ?? scripts[0];
  const [edit, setEdit] = useState<Script | null>(null);
  const [compare, setCompare] = useState('');
  const [tab, setTab] = useState<'edit' | 'markdown' | 'json'>('edit');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (version) setEdit(structuredClone(version.script)); }, [version?.id]); // A saved version is immutable.
  const prior = scripts.find(item => item.id === compare);
  const patchCharacter = (index: number, values: Partial<Character>) => setEdit(current => current && {
    ...current, characters: current.characters.map((item, i) => i === index ? { ...item, ...values } : item)
  });
  const patchScene = (index: number, values: Partial<Script['scenes'][number]>) => setEdit(current => current && {
    ...current, scenes: current.scenes.map((item, i) => i === index ? { ...item, ...values } : item)
  });
  const save = (approve = false, fresh?: Script) => void perform(async () => {
    if (!edit && !fresh) return;
    const script = scriptSchema.parse(fresh ?? edit);
    const newVersion = await client.post<ScriptVersion>(`/projects/${project.id}/scripts`, { script, approve, baseId: fresh ? undefined : version?.id });
    setSelected(newVersion.id);
    await reload();
  }, approve ? '已保存人工审核版' : '已保存新剧本版本');
  return <section className="page">
    <Header title="剧本工作台" detail="在同一份结构化剧本上编辑、审核并导出。">
      <button onClick={() => input.current?.click()}>导入 Script JSON</button>
      <button onClick={convert}>转换纯文本剧本</button>
      {version?.script.reviewStatus === 'approved' && <button className="primary" onClick={() => startVideo(version.id)}>生成视频</button>}
    </Header>
    <input ref={input} type="file" hidden accept=".json,application/json" onChange={event => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = '';
      if (file) void perform(async () => save(false, scriptSchema.parse(JSON.parse(await textFile(file)))));
    }} />
    {!version || !edit ? <Empty title="项目还没有剧本"><button onClick={convert}>导入纯文本剧本</button></Empty> : <>
      <div className="inline-toolbar">
        <label>剧本版本<select value={version.id} onChange={event => { setSelected(event.target.value); setEdit(structuredClone(scripts.find(item => item.id === event.target.value)!.script)); }}>
          {scripts.map(item => <option key={item.id} value={item.id}>v{item.version} {item.script.title} · {item.script.reviewStatus === 'approved' ? '已审核' : '草稿'}</option>)}</select></label>
        <OriginLabel origin={version.source} />
        <button onClick={() => save()}>另存新版本</button>
        {version.id !== run?.review?.scriptId && <button onClick={() => { if (window.confirm('确认已检查案例事实、改编标记和隐私？')) save(true); }}>保存审核版</button>}
        {version.artifactIds[0] && <Download client={client} id={version.artifactIds[0]} label="导出 Markdown" />}
        {version.artifactIds[1] && <Download client={client} id={version.artifactIds[1]} label="导出 JSON" />}
      </div>
      <div className="two-region script-layout">
        <section className="panel">
          <div className="tabs"><button className={tab === 'edit' ? 'selected' : ''} onClick={() => setTab('edit')}>编辑</button>
            <button className={tab === 'markdown' ? 'selected' : ''} onClick={() => setTab('markdown')}>剧本预览</button>
            <button className={tab === 'json' ? 'selected' : ''} onClick={() => setTab('json')}>结构化数据</button></div>
          {tab === 'markdown' ? <Json value={scriptMarkdown(edit)} /> : tab === 'json' ? <Json value={edit} /> :
            <div className="form padded stacked">
              <label>剧名<input value={edit.title} onChange={e => setEdit({ ...edit, title: e.target.value })} /></label>
              <details open><summary>人物档案（{edit.characters.length}）</summary>
                {edit.characters.map((character, i) => <fieldset className="form grid columns-2" key={character.id}>
                  <legend>{character.id}</legend>
                  <label>人物姓名<input value={character.name} onChange={e => patchCharacter(i, { name: e.target.value })} /></label>
                  <label>人物角色<input value={character.role} onChange={e => patchCharacter(i, { role: e.target.value })} /></label>
                  <label>外观<input value={character.appearance} onChange={e => patchCharacter(i, { appearance: e.target.value })} /></label>
                  <label>服装<input value={character.costume} onChange={e => patchCharacter(i, { costume: e.target.value })} /></label>
                  <label>人物描述<textarea rows={2} value={character.description} onChange={e => patchCharacter(i, { description: e.target.value })} /></label>
                  <label>声音描述<textarea rows={2} value={character.voiceProfile} onChange={e => patchCharacter(i, { voiceProfile: e.target.value })} /></label>
                </fieldset>)}
                <button onClick={() => setEdit({ ...edit, characters: [...edit.characters, {
                  id: 'c-' + crypto.randomUUID().slice(0, 8), name: '新人物', role: '待编辑', description: '', appearance: '', costume: '', voiceProfile: '', referenceArtifactIds: []
                }] })}>＋ 新增人物</button>
              </details>
              {edit.scenes.map((scene, index) => <details open={index === 0} key={scene.id}>
                <summary>{index + 1}. {scene.location}</summary>
                <div className="form grid columns-2">
                  <label>场所<input value={scene.location} onChange={e => patchScene(index, { location: e.target.value })} /></label>
                  <label>时间<input value={scene.timeOfDay} onChange={e => patchScene(index, { timeOfDay: e.target.value })} /></label>
                  <label className="span-all">动作<textarea rows={2} value={scene.action} onChange={e => patchScene(index, { action: e.target.value })} /></label>
                  <label>事实引用（每行一个 ID）<textarea rows={2} value={scene.factRefs.join('\n')} onChange={e => patchScene(index, { factRefs: e.target.value.split('\n') })} /></label>
                  <label>虚构改编（每行一项）<textarea rows={2} value={scene.dramatizedElements.join('\n')} onChange={e => patchScene(index, { dramatizedElements: e.target.value.split('\n') })} /></label>
                </div>
                {scene.dialogue.map((line, lineIndex) => <div className="dialogue-row" key={lineIndex}>
                  <select aria-label="说话人" value={line.speakerId} onChange={e => patchScene(index, { dialogue: scene.dialogue.map((item, i) => i === lineIndex ? { ...item, speakerId: e.target.value } : item) })}>
                    <option value="narrator">旁白</option>{edit.characters.map(character => <option key={character.id} value={character.id}>{character.name}</option>)}
                  </select>
                  <input aria-label="对白" value={line.text} onChange={e => patchScene(index, { dialogue: scene.dialogue.map((item, i) => i === lineIndex ? { ...item, text: e.target.value } : item) })} />
                  <button aria-label="移除这句对白" onClick={() => patchScene(index, { dialogue: scene.dialogue.filter((_, i) => i !== lineIndex) })}>×</button>
                </div>)}
                <button onClick={() => patchScene(index, { dialogue: [...scene.dialogue, { speakerId: 'narrator', text: '待编辑' }] })}>＋ 添加对白</button>
                {edit.scenes.length > 1 && <button className="quiet danger" onClick={() => setEdit({ ...edit, scenes: edit.scenes.filter(item => item.id !== scene.id) })}>移除此场</button>}
              </details>)}
              <button onClick={() => setEdit({ ...edit, scenes: [...edit.scenes, {
                id: 's-' + crypto.randomUUID().slice(0, 8), location: '新场景', timeOfDay: '', action: '待编辑', dialogue: [], factRefs: [], dramatizedElements: []
              }] })}>＋ 新增场次</button>
            </div>}
        </section>
        <aside className="panel review-side">
          <div className="panel-title"><h2>法律与事实审查</h2></div>
          {version.report ? <div className="padded"><p>{version.report.summary}</p>
            {version.report.issues.map((issue, index) => <div className="issue" key={index}>
              <strong>{({ note: '说明', warning: '提醒', blocking: '需人工处理' })[issue.severity]}</strong><p>{issue.description}</p>
              <small>{issue.suggestion} {issue.factRefs.join('、')}</small>
            </div>)}</div> : <div className="padded subtle">当前版本待核对事实依据与改编边界。</div>}
          <div className="padded"><details><summary>事实与虚构映射</summary><Json value={edit.factMappings} /></details>
            <details><summary>案例证据与法律分析</summary><Json value={run && Object.values(run.tasks).filter(task => ['parse', 'legal'].includes(task.nodeId)).map(task => task.output)} /></details>
            <label>对比剧本版本<select value={compare} onChange={e => setCompare(e.target.value)}>
              <option value="">选择历史版本</option>{scripts.filter(item => item.id !== version.id).map(item => <option key={item.id} value={item.id}>v{item.version}</option>)}
            </select></label>
            {prior && <><p>变化场次：{edit.scenes.filter(scene => JSON.stringify(scene) !== JSON.stringify(prior.script.scenes.find(item => item.id === scene.id))).map(scene => scene.location).join('、') || '—'}</p>
              <details open><summary>v{prior.version} 剧本文本</summary><Json value={prior.markdown} /></details></>}
          </div>
        </aside>
      </div>
    </>}
  </section>;
}

export function ExportProject({ client, project, perform }: { client: ApplicationClient; project: Project; perform: Perform }) {
  const [assets, setAssets] = useState(true);
  const [file, setFile] = useState<Artifact>();
  return <div className="inline-toolbar">
    <label className="check"><input type="checkbox" checked={assets} onChange={e => setAssets(e.target.checked)} />在项目包中包含素材</label>
    <button onClick={() => void perform(async () => {
      const outcome = await client.post<{ artifacts: Artifact[] }>(`/projects/${project.id}/exports`, { kind: 'project', includeAssets: assets });
      setFile(outcome.artifacts[0]);
    }, '项目包已准备好')}>准备 ZIP 项目包</button>
    {file && <Download client={client} id={file.id} label="下载项目包" />}
  </div>;
}
