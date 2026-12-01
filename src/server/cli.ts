import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { Run } from '../contracts/entities';
import { runRequestSchema } from '../contracts/schemas';
import { describeError, StudioError } from '../domain/rules';
import { MediaTools } from '../media/ffmpeg';
import { makeStudio, type Studio } from './composition';
import { startHttp } from './http';

export async function waitForRun(studio: Studio, id: string, action?: (run: Run) => Promise<void>, maxMs = 40 * 60 * 1000) {
  const expires = Date.now() + maxMs;
  for (;;) {
    const run = studio.engine.get(id);
    if (run.state === 'succeeded' || run.state === 'completed_with_errors') return run;
    if (run.state === 'waiting_review' && action) await action(run);
    if (run.state === 'failed' || run.state === 'cancelled') {
      const errors = Object.values(run.tasks).filter(task => task.error).map(task => ({ id: task.id, error: task.error }));
      throw new StudioError('run_failed', '运行结束：' + (errors.map(item => item.id + ' ' + item.error?.message).join('；') || run.error?.message || run.state), 422);
    }
    if (Date.now() > expires) throw new StudioError('run_timeout', '等待运行完成超时；可用同一数据目录重新启动以查询已保存任务。', 504);
    await wait(200);
  }
}
export function report(studio: Studio, run: Run) {
  return {
    run: run.id, project: run.projectId, mode: run.snapshot.mode, origin: run.snapshot.source, state: run.state,
    result: studio.result(run), artifacts: studio.artifacts.list(run.projectId).filter(artifact => artifact.runId === run.id).map(artifact => ({
      id: artifact.id, kind: artifact.kind, origin: artifact.origin, name: artifact.fileName, sha256: artifact.sha256, bytes: artifact.sizeBytes,
      info: artifact.metadata.info, path: studio.artifacts.path(artifact)
    })),
    usage: studio.usage(run.id).calls.map(call => ({
      call: call.id, type: call.capability, profileRevision: call.profileRevision, state: call.state, usage: call.usage, estimateMicros: call.estimateMicros,
      providerJobIdSuffix: call.job?.providerJobId.slice(-8)
    }))
  };
}

export async function cli(args = process.argv.slice(2)) {
  const [command = 'doctor'] = args;
  const flag = (key: string) => { const index = args.indexOf(key); return index < 0 ? undefined : args[index + 1]; };
  const data = resolve(flag('--data') ?? process.env.LAWAI_DATA_DIR ?? '.lawai');
  if (command === 'doctor') {
    const media = await new MediaTools().doctor();
    console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, data, media }, null, 2));
    if (!media.available || !media.subtitles) process.exitCode = 1;
    return;
  }
  if (!['serve', 'demo'].includes(command)) throw new StudioError('cli_option', '命令支持 doctor、serve、demo');
  const studio = await makeStudio({ data, resources: resolve(flag('--resources') ?? 'resources'), allowEnvironment: command === 'serve' });
  if (command === 'serve') {
    try {
      const port = Number(flag('--port') ?? 0);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new StudioError('cli_port', '端口输入错误');
      const ui = flag('--ui');
      const http = await startHttp(studio, { port, ui: ui ? resolve(ui) : undefined, token: process.env.LAWAI_SERVER_TOKEN });
      const connection = { origin: http.origin, api: http.origin + '/api/v1', token: http.token };
      const connectionFile = flag('--connection-file');
      if (connectionFile) await writeFile(resolve(connectionFile), JSON.stringify(connection), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify(connectionFile || process.env.LAWAI_SERVER_TOKEN ? { origin: http.origin, api: connection.api } : connection));
      let stopped = false;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        void http.close().catch(() => { process.exitCode = 1; });
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    } catch (error) { await studio.close(); throw error; }
    return;
  }
  try {
    const project = studio.projects.create({ title: '离线短剧示例', settings: { shotCount: 3, targetDurationMs: 6000, resolution: '480P' } });
    studio.projects.caseSource(project.id, { text: studio.sampleCase, sourceType: 'md' });
    const run = studio.start(project.id, runRequestSchema.parse({ mode: 'full', source: 'mock' }));
    const done = await waitForRun(studio, run.id, async active => {
      await studio.engine.review(active.id, { decision: 'approve', notes: '自动化离线示例审核' });
    });
    const result = report(studio, done);
    const out = join(studio.artifacts.root(project.id), 'demo-report.json');
    await mkdir(studio.artifacts.root(project.id), { recursive: true });
    await writeFile(out, JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ ...result, report: out }, null, 2));
  } finally { await studio.close(); }
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/src/server/cli.ts')) {
  void cli().catch(error => { console.error(describeError(error).message); process.exitCode = 1; });
}
