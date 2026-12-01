import { useEffect, useRef, useState } from 'react';
import type { ApplicationClient, RunListItem, RunView, UsageView } from '../client/application-client';
import type { DesktopBridge } from '../client/desktop-bridge';
import type { Artifact, Origin, Project, RunEvent, ScriptVersion } from '../contracts/entities';
import type { Shot } from '../contracts/schemas';
import { ProjectLibrary, ExportProject } from './project-pages';
import { bytes, Download, duration, Empty, formatTime, Header, ImagePreview, Json, Modal, modes, OriginLabel, Status, useMedia, VideoPlayer, type Perform } from './shared';
import { EventLog } from './workflow-page';

export { ProjectLibrary };
export interface MediaPageProps {
  project: Project; client: ApplicationClient; desktop: DesktopBridge; artifacts: Artifact[]; run?: RunView;
  reload(): Promise<void>; perform: Perform;
}
export function PeopleAndShots(props: MediaPageProps & { scripts: ScriptVersion[] }) {
  const { client, project, artifacts, run, scripts, perform, reload } = props;
  const script = scripts.find(item => item.id === run?.approvedScriptId || item.id === run?.snapshot.script?.id) ??
    scripts.find(item => item.id === project.activeScriptId) ?? scripts[0];
  const characters = script?.script.characters ?? [];
  const images = artifacts.filter(item => item.mimeType.startsWith('image/') && (!run || run.snapshot.source !== 'live' || item.origin !== 'mock'));
  const [tab, setTab] = useState<'characters' | 'shots'>('characters');
  return <section className="page">
    <Header title="人物与分镜" detail={script ? `${script.script.title} / 剧本 v${script.version}` : '先生成或导入剧本。'} />
    <div className="tabs line-tabs"><button className={tab === 'characters' ? 'selected' : ''} onClick={() => setTab('characters')}>人物</button>
      <button className={tab === 'shots' ? 'selected' : ''} onClick={() => setTab('shots')}>分镜</button></div>
    {tab === 'characters' ? <div className="card-grid">
      {characters.length ? characters.map(character => {
        const generated = run && Object.values(run.tasks).find(task => task.itemId === character.id &&
          run.snapshot.workflow.nodes.find(node => node.id === task.nodeId)?.executor === 'agent.visual')?.artifactIds[0];
        const locked = project.references[character.id] ?? character.referenceArtifactIds[0];
        return <article className="panel character" key={character.id}>
          <div className="character-image">{locked || generated ? <ImagePreview client={client} id={(locked ?? generated)!} name={character.name + '参考图'} />
            : <span className="character-placeholder" aria-hidden="true">{character.name.slice(0, 1)}</span>}</div>
          <div className="padded form"><h2>{character.name}</h2><small className="subtle">{character.role}</small><p>{[character.appearance, character.costume, character.description].filter(Boolean).join(' · ')}</p>
            <label>锁定参考图<select value={locked ?? ''} onChange={e => {
              const artifactId = e.target.value || undefined;
              const live = run?.snapshot.source === 'live';
              if (live && !window.confirm('锁定后会按当前运行预算更新受影响的镜头。确认继续？')) return;
              void perform(async () => {
                const base = run ? `/runs/${run.id}` : `/projects/${project.id}`;
                await client.patch(`${base}/references/${encodeURIComponent(character.id)}`, { artifactId }); await reload();
              }, '已保存角色引用');
            }}>
              <option value="">自动生成参考图</option>{images.map(image => <option key={image.id} value={image.id}>{image.fileName}</option>)}
            </select></label>
          </div>
        </article>;
      }) : <Empty title="剧本暂无人物档案" />}
    </div> : <div className="shot-list">{run?.shots?.length ? run.shots.map((shot, index) =>
      <ShotCard key={shot.id + run.id} {...props} shot={shot} run={run} index={index} images={images} />) : <Empty title="当前运行暂无分镜" />}
    </div>}
  </section>;
}
function ShotCard({ shot, index, run, client, perform, reload, artifacts, images }: MediaPageProps & { shot: Shot; index: number; run: RunView; images: Artifact[] }) {
  const [edit, setEdit] = useState<Shot>();
  const [preview, setPreview] = useState<string>();
  const video = Object.values(run.tasks).find(task => task.itemId === shot.id && run.snapshot.workflow.nodes.find(node => node.id === task.nodeId)?.executor === 'agent.video');
  const frame = Object.values(run.tasks).find(task => task.itemId === shot.id && run.snapshot.workflow.nodes.find(node => node.id === task.nodeId)?.executor === 'agent.keyframe')?.artifactIds[0];
  const live = run.snapshot.source === 'live';
  const authorize = () => !live || window.confirm('此操作可能产生真实模型调用。确认使用当前运行的模型和预算？');
  function retry(regenerate: boolean) {
    if (!video || !authorize()) return;
    const unknown = video.state === 'unknown_submission';
    if (unknown && !window.confirm('已核对供应商账单并接受可能重复计费？')) return;
    void perform(async () => {
      await client.post(`/runs/${run.id}/nodes/${encodeURIComponent(video.id)}/retry`, { regenerate, acknowledgeUnknown: unknown }); await reload();
    });
  }
  function reorder(delta: number) {
    const ids = run.shots.map(item => item.id);
    [ids[index + delta], ids[index]] = [ids[index], ids[index + delta]];
    void perform(async () => { await client.request('PUT', `/runs/${run.id}/shot-order`, { order: ids }); await reload(); });
  }
  return <article className="panel shot-row">
    <div className="shot-visual">
      {frame ? <ImagePreview client={client} id={frame} name={'镜头 ' + (index + 1) + ' 首帧'} /> : <div className="frame-empty">首帧待生成</div>}
      {video?.artifactIds[0] && <button onClick={() => setPreview(video.artifactIds[0])}>播放镜头</button>}
    </div>
    <div className="shot-text">
      <div className="actions"><span className="shot-index">#{String(index + 1).padStart(2, '0')}</span><h2>{shot.camera}</h2>
        <Status value={!shot.enabled ? 'skipped' : video?.state ?? 'pending'} /></div>
      <p>{shot.action}</p><small className="subtle">{shot.id} / 目标 {duration(shot.durationMs)}</small>
      {video?.error && <p role="alert" className="warning-box">{video.error.message}</p>}
      {video?.candidates.length ? <details><summary>生成候选（{video.candidates.length}）</summary>{video.candidates.map((candidate, index) => {
        const id = candidate.artifactIds[0];
        const asset = artifacts.find(item => item.id === id);
        return id && <div className="inline-row" key={candidate.attemptId}><span>候选 {index + 1} {asset?.stale ? '· 历史版本' : ''}</span>
          <div className="actions"><button onClick={() => setPreview(id)}>预览</button>
            <button onClick={() => void perform(async () => {
              await client.post(`/runs/${run.id}/nodes/${encodeURIComponent(video.id)}/select`, { attemptId: candidate.attemptId }); await reload();
            })}>使用此版本</button></div></div>;
      })}</details> : null}
    </div>
    <div className="shot-actions">
      <div className="actions"><button aria-label="前移镜头" disabled={!index} onClick={() => reorder(-1)}>↑</button>
        <button aria-label="后移镜头" disabled={index === run.shots.length - 1} onClick={() => reorder(1)}>↓</button></div>
      <button onClick={() => setEdit(structuredClone(shot))}>编辑镜头</button>
      {video && ['succeeded', 'failed', 'unknown_submission'].includes(video.state) && <button onClick={() => retry(video.state === 'succeeded')}>
        {video.state === 'succeeded' ? '重新生成' : '恢复或重试'}</button>}
      {shot.enabled && <button className="quiet danger" onClick={() => {
        if (window.confirm('跳过此镜头？成片会标记为不完整。')) void perform(async () => {
          await client.patch(`/runs/${run.id}/shots/${shot.id}`, { ...shot, enabled: false }); await reload();
        });
      }}>跳过镜头</button>}
    </div>
    {preview && <Modal title="镜头预览" close={() => setPreview(undefined)}><div className="modal-video"><VideoPlayer client={client} id={preview} /></div></Modal>}
    {edit && <Modal title="编辑镜头" close={() => setEdit(undefined)}>
      <form className="form" onSubmit={e => { e.preventDefault(); if (authorize()) void perform(async () => {
        await client.patch(`/runs/${run.id}/shots/${shot.id}`, { ...edit, subtitles: edit.subtitles.filter(line => line.trim()) });
        setEdit(undefined); await reload();
      }, '分镜已更新'); }}>
        <label>镜头语言<input value={edit.camera} onChange={e => setEdit({ ...edit, camera: e.target.value })} /></label>
        <label>生成提示词<textarea rows={4} value={edit.visualPrompt} onChange={e => setEdit({ ...edit, visualPrompt: e.target.value })} /></label>
        <label>动作描述<textarea rows={2} value={edit.action} onChange={e => setEdit({ ...edit, action: e.target.value })} /></label>
        <label>字幕（每行一句）<textarea rows={3} value={edit.subtitles.join('\n')} onChange={e => setEdit({ ...edit, subtitles: e.target.value.split('\n') })} /></label>
        <label>目标秒数<input type="number" min={1} max={60} value={edit.durationMs / 1000} onChange={e => setEdit({ ...edit, durationMs: Number(e.target.value) * 1000 })} /></label>
        <label>附加参考图<select value={edit.referenceAssetIds[0] ?? ''} onChange={e => setEdit({ ...edit, referenceAssetIds: e.target.value ? [e.target.value] : [] })}>
          <option value="">按角色参考图生成</option>{images.map(image => <option key={image.id} value={image.id}>{image.fileName}</option>)}</select></label>
        <label className="check"><input type="checkbox" checked={edit.enabled} onChange={e => setEdit({ ...edit, enabled: e.target.checked })} />启用镜头</label>
        <button className="primary">保存分镜</button>
      </form>
    </Modal>}
  </article>;
}

export function MediaPage({ project, artifacts, client, desktop, reload, perform }: MediaPageProps) {
  const [kind, setKind] = useState('');
  const [origin, setOrigin] = useState<Origin | ''>('');
  const [shown, setShown] = useState(36);
  const [preview, setPreview] = useState<Artifact>();
  const audio = useMedia(client, preview?.mimeType.startsWith('audio/') ? preview.id : undefined);
  const uploader = useRef<HTMLInputElement>(null);
  const filtered = artifacts.filter(item => !origin || item.origin === origin).filter(item => !kind || item.mimeType.startsWith(kind));
  return <section className="page">
    <Header title="素材库" detail={`${artifacts.length} 份工件，占用 ${bytes(artifacts.reduce((size, item) => size + item.sizeBytes, 0))}`}>
      <button onClick={() => void perform(() => desktop.revealProject(project.id))}>打开项目目录</button>
      <button className="primary" onClick={() => uploader.current?.click()}>导入素材</button>
    </Header>
    <input type="file" accept="image/png,image/jpeg,image/webp,image/bmp,video/mp4,.mp3,.wav" ref={uploader} hidden onChange={e => {
      const file = e.currentTarget.files?.[0]; e.currentTarget.value = '';
      if (file) void perform(async () => { await client.upload(project.id, file); await reload(); }, '已导入素材');
    }} />
    <div className="inline-toolbar"><label>类型<select value={kind} onChange={e => setKind(e.target.value)}>
      <option value="">全部类型</option><option value="image/">图片</option><option value="video/">视频</option><option value="audio/">音频</option><option value="application/">文件</option>
    </select></label><label>来源<select value={origin} onChange={e => setOrigin(e.target.value as Origin | '')}><option value="">全部来源</option>
      <option value="mock">模拟测试</option><option value="real_provider">真实模型</option><option value="user_import">本地导入</option><option value="local_composition">本地合成</option>
    </select></label></div>
    <div className="card-grid material-grid">{filtered.slice(0, shown).map(asset => <article className="panel material" key={asset.id}>
      <button className="material-preview" onClick={() => setPreview(asset)}>
        {asset.mimeType.startsWith('image/') ? <ImagePreview client={client} id={asset.id} name={asset.fileName} /> :
          <span aria-hidden="true">{asset.mimeType.startsWith('video/') ? '▶' : '▤'}</span>}
      </button>
      <div className="padded"><h3>{asset.fileName}</h3><div className="actions"><OriginLabel origin={asset.origin} />
        <small className="subtle">{bytes(asset.sizeBytes)}{asset.stale ? ' · 历史版本' : ''}</small></div>
        <button className="quiet" onClick={() => setPreview(asset)}>素材详情</button>
      </div></article>)}</div>
    {!filtered.length && <Empty title="没有符合条件的素材" />}
    {shown < filtered.length && <div className="footer-actions"><button onClick={() => setShown(value => value + 36)}>查看更多</button></div>}
    <section className="panel padded export-section"><h2>项目导出</h2><ExportProject client={client} project={project} perform={perform} /></section>
    {preview && <Modal title={preview.fileName} close={() => setPreview(undefined)}><div className="form">
      <div className="modal-video">{preview.mimeType === 'video/mp4' && <VideoPlayer client={client} id={preview.id} />}
        {preview.mimeType.startsWith('image/') && <ImagePreview client={client} id={preview.id} name={preview.fileName} />}
        {audio.url && <audio controls src={audio.url} />}</div>
      <div className="actions"><OriginLabel origin={preview.origin} /><Download client={client} id={preview.id} label="下载素材" />
        {preview.mimeType !== 'application/zip' && <button onClick={() => void perform(() => desktop.openArtifact(preview.id))}>在 Windows 中打开</button>}
        <button className="quiet danger" onClick={() => {
          if (window.confirm('永久删除此素材？仍被引用的文件会受到保护。')) void perform(async () => {
            await client.remove(`/artifacts/${preview.id}`); setPreview(undefined); await reload();
          }, '已删除素材');
        }}>删除素材</button></div>
      <details><summary>校验和及引用关系</summary><Json value={{ sha256: preview.sha256, parents: preview.parentArtifactIds, metadata: preview.metadata }} /></details>
    </div></Modal>}
  </section>;
}
export function FinalPage({ client, run, desktop, perform, showShots }: MediaPageProps & { showShots(): void }) {
  const result = run?.result;
  return <section className="page">
    <Header title="视频成片" detail={result ? `H.264 / ${result.info.width} × ${result.info.height} / ${duration(result.info.durationMs)}` : '成片通过技术检查后可在此播放和导出。'}>
      {result && <button onClick={() => void perform(() => desktop.openArtifact(result.finalId))}>在 Windows 中打开</button>}
    </Header>
    {result && run ? <div className="final-layout">
      <section className="final-monitor panel"><VideoPlayer client={client} id={result.finalId} captionId={result.vttId} soft={!run.snapshot.settings.burnSubtitles} /></section>
      <aside className="panel final-spec">
        <div className="panel-title"><h2>成片信息</h2></div><div className="padded form">
          <div className={'source-label ' + (run.snapshot.source === 'mock' ? 'mock' : 'real_provider')}>
            {run.snapshot.source === 'mock' ? '模拟测试成片' : '真实模型成片'}{result.incomplete ? ' · 不完整' : ''}</div>
          <dl className="kv"><dt>镜头</dt><dd>{result.clipCount}</dd><dt>音轨</dt><dd>{result.actualAudioMode === 'native_video_audio' ? '模型原生音频' : '无配音，纯字幕'}</dd>
            <dt>字幕</dt><dd>{run.snapshot.settings.burnSubtitles ? '已烧录，SRT 可独立导出' : '可选择播放字幕'}，估计时序</dd><dt>画幅</dt><dd>{run.snapshot.settings.aspectRatio}</dd></dl>
          <p className="subtle">{run.snapshot.settings.notice}</p>
          <div className="actions"><Download client={client} id={result.finalId} label="下载 MP4" /><Download client={client} id={result.subtitleId} label="下载 SRT" />
            <Download client={client} id={result.manifestId} label="下载生成清单" /></div>
          <button onClick={showShots}>查看镜头与候选</button>
        </div>
      </aside>
    </div> : <Empty title="当前运行还没有成片" />}
  </section>;
}

export function TasksPage({ client, run, runs, logs, select, perform }: {
  client: ApplicationClient; run?: RunView; runs: RunListItem[]; logs: RunEvent[]; select(id: string): void; perform: Perform;
}) {
  const [usage, setUsage] = useState<UsageView>();
  const id = run?.id;
  const [loadedId, setLoadedId] = useState<string>();
  const view = loadedId === id ? usage : undefined;
  const refresh = () => { if (id) void perform(async () => { setUsage(await client.usage(id)); setLoadedId(id); }); };
  useEffect(() => {
    if (!id) return;
    let active = true;
    void client.usage(id).then(value => { if (active) { setUsage(value); setLoadedId(id); } }).catch(() => {});
    return () => { active = false; };
  }, [client, id, run?.state]);
  return <section className="page">
    <Header title="任务与用量" detail="保留真实调用、恢复状态和预算预留记录。">{id && <button onClick={refresh}>刷新用量</button>}</Header>
    <div className="two-region tasks-layout"><section className="panel"><div className="panel-title"><h2>运行记录</h2></div>
      {runs.length ? <div className="menu-list">{runs.map(item => <button key={item.id} onClick={() => select(item.id)} className={item.id === id ? 'selected' : ''}>
        <strong>{modes[item.mode]} · {item.source === 'mock' ? '模拟' : '真实'}</strong><small>{formatTime(item.createdAt)}</small><Status value={item.state} />
      </button>)}</div> : <Empty title="项目暂无运行" />}
    </section>
    <section className="panel padded">{view ? <>
      <h2>预算与费用</h2>
      <dl className="kv"><dt>调用计数</dt><dd>{view.calls.length} / {view.budget.maxCalls}</dd><dt>视频请求</dt>
        <dd>{view.calls.filter(call => call.capability === 'video').length} / {view.budget.maxVideoJobs} · {view.budget.maxVideoSeconds} 秒上限</dd>
        <dt>货币上限</dt><dd>{view.budget.maxAmount === undefined ? '未设置' : view.budget.maxAmount + ' ' + view.budget.currency}</dd></dl>
      {view.origin === 'mock' ? <p className="subtle">模拟运行没有供应商费用。</p> : Object.entries(view.amounts).map(([currency, amount]) => <p key={currency}>
        {currency} · {amount.actualMicros ? (amount.actualMicros / 1e6).toFixed(2) + ' 实际费用' : '无已报告的实际费用'} · {amount.estimatedMicros ? (amount.estimatedMicros / 1e6).toFixed(2) + ' 估算/预留' : '无定价估算'}
        {amount.unknownCalls ? ` · ${amount.unknownCalls} 项费用未知` : ''}</p>)}
      <details><summary>供应商调用明细</summary><Json value={view.calls.map(call => ({
        id: call.id, node: call.nodeId, phase: call.state, seconds: call.usage?.generatedSeconds, tokens: call.usage?.inputTokens,
        estimate: call.estimateMicros === undefined ? '未知' : call.estimateMicros / 1e6, actual: call.usage?.amountMicros,
        job: call.job?.providerJobId, error: call.error
      }))} /></details>
    </> : <Empty title="选择运行查看预算与调用记录" />}</section></div>
    <EventLog logs={logs} />
  </section>;
}
