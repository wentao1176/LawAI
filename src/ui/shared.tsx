import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ApplicationClient } from '../client/application-client';
import type { Origin, RunState, TaskState } from '../contracts/entities';

export const status: Record<RunState | TaskState, string> = {
  created: '已创建', queued: '排队', pending: '待执行', running: '运行中', waiting_provider: '等待模型',
  waiting_review: '待审核', paused: '已暂停', succeeded: '已完成', failed: '失败',
  cancelled: '已取消', skipped: '已跳过', stale: '待更新', unknown_submission: '受理状态未知', completed_with_errors: '不完整成片'
};
export const symbols: Partial<Record<RunState | TaskState, string>> = {
  succeeded: '✓', failed: '×', waiting_review: '◇', running: '▶', waiting_provider: '◔',
  paused: 'Ⅱ', skipped: '−', cancelled: '×', stale: '↺', unknown_submission: '?', completed_with_errors: '!'
};
export const originNames: Record<Origin, string> = { mock: '模拟测试', real_provider: '真实模型', user_import: '本地导入', local_composition: '本地合成' };
export const modes = { script_only: '只生成剧本', video_only: '从剧本生成视频', full: '案例到成片' };
export type Perform = <T>(work: () => Promise<T>, success?: string) => Promise<T | undefined>;
export const formatTime = (time?: string) => time ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : '—';
export const duration = (ms?: number) => ms === undefined ? '—' : (ms / 1000).toFixed(ms % 1000 ? 1 : 0) + ' 秒';
export const bytes = (size: number) => size >= 1024 ** 2 ? (size / (1024 ** 2)).toFixed(1) + ' MB' : Math.max(1, Math.round(size / 1024)) + ' KB';

export function Status({ value }: { value: RunState | TaskState }) {
  return <span className={'status ' + value}><span aria-hidden="true">{symbols[value] ?? '○'}</span> {status[value]}</span>;
}
export function OriginLabel({ origin }: { origin: Origin }) {
  return <span className={'origin ' + origin}>{originNames[origin]}</span>;
}
export function Header({ title, detail, children }: { title: string; detail?: string; children?: ReactNode }) {
  return <header className="page-title"><div><h1>{title}</h1>{detail && <p>{detail}</p>}</div><div className="actions">{children}</div></header>;
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><strong>{title}</strong>{children && <div>{children}</div>}</div>;
}
export function Json({ value }: { value: unknown }) {
  return <pre className="json">{value === undefined || value === null ? '暂无记录' : typeof value === 'string' ? value : JSON.stringify(value, null, 2)}</pre>;
}
export function Modal({ title, children, close }: { title: string; children: ReactNode; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); return () => { ref.current?.close(); }; }, []);
  return <dialog ref={ref} className="modal" onCancel={event => { event.preventDefault(); close(); }}>
    <header><h2>{title}</h2><button aria-label="关闭" className="icon-button" onClick={close}>×</button></header>
    <div className="modal-body">{children}</div>
  </dialog>;
}
export function useMedia(client: ApplicationClient, id?: string, download = false) {
  const [response, setResponse] = useState<{ id?: string; url?: string; error?: string }>({});
  useEffect(() => {
    let active = true;
    if (id) void client.mediaUrl(id, download).then(url => {
      if (active) setResponse({ id, url });
    }, error => { if (active) setResponse({ id, error: error instanceof Error ? error.message : '无法读取素材' }); });
    return () => { active = false; };
  }, [client, id, download]);
  return response.id === id ? response : {};
}
export function Download({ client, id, label }: { client: ApplicationClient; id: string; label: string }) {
  const media = useMedia(client, id, true);
  return media.url ? <a className="button" href={media.url} download>{label}</a> : <span className="subtle">{media.error ?? '正在准备下载'}</span>;
}
export function ImagePreview({ client, id, name }: { client: ApplicationClient; id: string; name: string }) {
  const media = useMedia(client, id);
  return media.url ? <img loading="lazy" src={media.url} alt={name} /> : <span className="subtle">{media.error ?? '正在读取图片'}</span>;
}
export function VideoPlayer({ client, id, captionId, soft = false }: { client: ApplicationClient; id: string; captionId?: string; soft?: boolean }) {
  const media = useMedia(client, id);
  const subtitles = useMedia(client, captionId);
  return media.url ? <video key={media.url} src={media.url} controls preload="auto" playsInline>
    {subtitles.url && <track src={subtitles.url} kind="subtitles" srcLang="zh-CN" label="字幕（估计时序）" default={soft} />}
  </video> : <Empty title={media.error ?? '正在读取视频'} />;
}
export function textFile(file: File) { return file.arrayBuffer().then(data => new TextDecoder('utf-8', { fatal: true }).decode(data)); }
export function saveJson(value: unknown, filename: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}
