import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve, sep, extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZodError, z } from 'zod';
import type { Artifact, Run } from '../contracts/entities';
import {
  code, patchOf, policySchema, profilePatchSchema, profileSchema, projectInputSchema, retrySchema, reviewInputSchema, runRequestSchema,
  scriptInputSchema, shotSchema, sourceSchema, uuid, workflowSchema, type Profile
} from '../contracts/schemas';
import { preferencesSchema, templateEditSchema } from '../application/catalogue';
import { describeError, redactCase, sanitize, StudioError } from '../domain/rules';
import { limits, sniff } from '../storage/artifacts';
import { boundedBytes } from '../storage/network-media';
import { ProjectArchive } from '../storage/project-archive';
import type { Studio } from './composition';

type RouteContext = { params: Record<string, string>; request: IncomingMessage; response: ServerResponse; url: URL };
type Route = {
  method: string; path: string; pattern: RegExp; names: string[]; summary: string; schema?: z.ZodType;
  content?: string; handle: (context: RouteContext, body: unknown) => unknown;
};
const root = '/api/v1';
const staticMime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
const jsonMax = 5 * 1024 * 1024;

export async function startHttp(studio: Studio, options: { ui?: string; token?: string; port?: number } = {}) {
  const token = options.token ?? randomBytes(32).toString('base64url');
  const archive = new ProjectArchive(studio.projects, studio.artifacts);
  let origin = '';
  const routes: Route[] = [];
  const liveStreams = new Set<ServerResponse>();
  const add = <T>(method: string, path: string, summary: string, schema: z.ZodType<T> | undefined,
    handle: (context: RouteContext, body: T) => unknown, content?: string) => {
    const names: string[] = [];
    const pattern = root + path.split('/').map(part => {
      if (!part.startsWith(':')) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      names.push(part.slice(1));
      return '([^/]+)';
    }).join('/');
    routes.push({ method, path, summary, names, pattern: new RegExp('^' + pattern + '$'), schema,
      handle: (context, body) => handle(context, body as T), content });
  };
  const project = (context: RouteContext) => uuid.parse(context.params.project);
  const runId = (context: RouteContext) => uuid.parse(context.params.run);
  const profileId = (context: RouteContext) => uuid.parse(context.params.profile);
  const artifactId = (context: RouteContext) => uuid.parse(context.params.artifact);
  const taskId = (context: RouteContext) => z.string().min(1).max(164).regex(/^[a-zA-Z0-9_.:-]+$/).parse(context.params.node);
  const agentId = (context: RouteContext) => code.parse(context.params.agent);
  const requestId = (context: RouteContext) => {
    const header = context.request.headers['idempotency-key'];
    return typeof header === 'string' ? z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/).parse(header) : undefined;
  };
  const page = <T>(context: RouteContext, items: T[]) => {
    const take = z.coerce.number().int().min(1).max(500).default(100).parse(context.url.searchParams.get('limit') ?? undefined);
    const start = z.coerce.number().int().min(0).max(100000).default(0).parse(context.url.searchParams.get('offset') ?? undefined);
    return { items: items.slice(start, start + take), total: items.length, nextOffset: start + take < items.length ? start + take : null };
  };
  function grant(id: string, expires: number) { return createHmac('sha256', token).update(`${id}:${expires}`).digest('base64url'); }
  function mediaAllowed(url: URL, id: string) {
    const expires = Number(url.searchParams.get('expires'));
    return Number.isSafeInteger(expires) && expires > Date.now() && equal(url.searchParams.get('ticket') ?? '', grant(id, expires));
  }

  add('GET', '/health', '服务与媒体工具能力', undefined, () => studio.doctor());
  add('GET', '/example', '虚构案例样本', undefined, () => ({ text: studio.sampleCase }));
  add('GET', '/settings', '桌面运行设置', undefined, () => studio.catalogue.preferences());
  add('PATCH', '/settings', '更新运行设置', patchOf(preferencesSchema.shape), (_context, value) => studio.changeSettings(value));
  add('GET', '/projects', '项目列表', undefined, context => page(context, studio.projects.list()));
  add('POST', '/projects', '创建项目', projectInputSchema, (_context, value) => studio.projects.create(value));
  add('GET', '/projects/:project', '项目详情', undefined, context => {
    const id = project(context);
    return { project: studio.projects.get(id), source: studio.projects.currentSource(id) ?? null };
  });
  add('PATCH', '/projects/:project', '更新项目设置', projectInputSchema.partial(), (context, value) => studio.projects.patch(project(context), value));
  add('DELETE', '/projects/:project', '移入项目回收区', undefined, context => { studio.projects.archive(project(context)); return { archived: true }; });
  add('GET', '/projects/archived', '已移除项目', undefined, context => page(context, studio.repo.list<{ deleted?: boolean }>('project').filter(item => item.deleted)));
  add('POST', '/projects/:project/restore', '恢复项目', undefined, context => studio.projects.restore(project(context)));
  add('POST', '/projects/:project/duplicate', '复制项目', undefined, context => archive.duplicate(project(context)));
  add('POST', '/projects/:project/case-sources', '保存案例与脱敏文本', sourceSchema, (context, value) => studio.projects.caseSource(project(context), value));
  add('POST', '/case-redaction', '本地脱敏预览', z.object({ text: sourceSchema.shape.text }), (_context, value) => ({ text: redactCase(value.text) }));

  add('GET', '/workflows', '工作流版本', undefined, context => page(context, studio.catalogue.workflows()));
  add('POST', '/workflows', '注册工作流版本', workflowSchema, (_context, value) => studio.catalogue.saveWorkflow(value));
  add('GET', '/policies', '策略版本', undefined, context => page(context, studio.catalogue.policies()));
  add('POST', '/policies', '注册创作策略版本', policySchema, (_context, value) => studio.catalogue.savePolicy(value));
  add('GET', '/agents', '主 Agent 可委派的执行器', undefined, context => page(context, studio.catalogue.agents.list().map(entry => ({
    id: entry.id, label: entry.label, description: entry.description, capability: entry.capability, tools: entry.tools, timeoutMs: entry.timeoutMs,
    template: studio.catalogue.templates(entry.id)[0]
  }))));
  add('GET', '/agents/:agent', '角色模板与结构化契约', undefined, context => {
    const id = agentId(context);
    const entry = studio.catalogue.agents.get(id);
    return { id, label: entry.label, capability: entry.capability, description: entry.description,
      tools: entry.tools, versions: studio.catalogue.templates(id), inputSchema: z.toJSONSchema(entry.input, { unrepresentable: 'any' }),
      outputSchema: z.toJSONSchema(entry.output, { unrepresentable: 'any' }) };
  });
  add('PATCH', '/agents/:agent', '保存新模板版本与角色绑定', templateEditSchema, (context, value) => studio.catalogue.saveTemplate(agentId(context), value));

  add('GET', '/adapters', '模型协议与能力', undefined, context => page(context, studio.catalogue.providers.list()));
  add('GET', '/model-profiles', '模型配置列表', undefined, context => page(context, studio.catalogue.profiles().map(current => ({
    ...profileView(current), testEvidence: studio.catalogue.profileEvidence(current.id)
  }))));
  add('POST', '/model-profiles', '新增模型配置', profileSchema, (_context, value) => profileView(studio.catalogue.saveProfile(value)));
  add('PATCH', '/model-profiles/:profile', '保存模型配置新版本', profilePatchSchema, (context, value) => {
    const id = profileId(context);
    const { revision, createdAt, updatedAt, schemaVersion, ...previous } = studio.catalogue.profile(id);
    delete (previous as Partial<typeof previous>).id;
    void [revision, createdAt, updatedAt, schemaVersion];
    const merged = { ...previous, ...value, pricing: value.pricing === null ? undefined : value.pricing ?? previous.pricing };
    return profileView(studio.catalogue.saveProfile(merged, id));
  });
  add('DELETE', '/model-profiles/:profile', '删除模型配置和密钥', undefined, async context => {
    await studio.catalogue.deleteProfile(profileId(context));
    return { deleted: true };
  });
  add('DELETE', '/model-profiles/:profile/key', '清除模型的已保存密钥', undefined, async context => {
    await studio.catalogue.deleteProfile(profileId(context), true);
    return { deleted: true };
  });
  add('POST', '/model-profiles/:profile/test', '执行非生成连接探测', undefined, context => studio.catalogue.probe(profileId(context)));
  add('POST', '/model-profiles/:profile/sample', '显式授权一次付费小样本', z.object({
    projectId: uuid, confirmed: z.literal(true), firstFrameId: uuid.optional()
  }), async (context, value) => {
    const run = await studio.sample(profileId(context), value.projectId, value.confirmed, value.firstFrameId, requestId(context));
    context.response.statusCode = 202;
    return { id: run.id, state: run.state };
  });

  add('GET', '/projects/:project/scripts', '结构化剧本与版本', undefined, context => page(context, studio.projects.scripts(project(context))));
  add('POST', '/projects/:project/scripts', '导入或保存新剧本版本', scriptInputSchema.extend({ baseId: uuid.optional() }), (context, value) => {
    const projectId = project(context);
    const base = value.baseId ? studio.projects.script(projectId, value.baseId) : undefined;
    return studio.projects.saveScript(projectId, value.script, {
      source: base?.source ?? 'user_import', baseId: base?.id, report: base?.report, approved: value.approve ? 'human' : undefined
    });
  });
  add('POST', '/projects/:project/scripts/:script/approve', '人工通过剧本并保存新版本', undefined, context =>
    studio.projects.approveScript(project(context), uuid.parse(context.params.script), 'human'));
  add('GET', '/projects/:project/runs', '项目运行与队列', undefined, context => {
    const id = project(context);
    studio.projects.get(id);
    return page(context, studio.repo.list<Run>('run', id).map(run => ({ id: run.id, state: run.state, createdAt: run.createdAt,
      updatedAt: run.updatedAt, projectId: id, source: run.snapshot.source, mode: run.snapshot.mode, review: run.review })));
  });
  add('POST', '/projects/:project/run-plan', '发送前的外发预览、接收方与预算', runRequestSchema, (context, value) => {
    const { snapshot, ...rest } = studio.prepare(project(context), value);
    void snapshot;
    return rest;
  });
  add('POST', '/projects/:project/runs', '启动独立、分级或完整工作流', runRequestSchema, (context, value) => {
    const run = studio.start(project(context), value, requestId(context));
    context.response.statusCode = 202;
    return { id: run.id, state: run.state };
  });
  add('GET', '/runs/:run', '冻结快照、节点、中间结果和镜头', undefined, context => {
    const run = studio.engine.get(runId(context));
    return { ...runView(run), shots: studio.engine.shots(run), result: studio.result(run) };
  });
  add('GET', '/runs/:run/usage', '调用、预算预留与费用', undefined, context => studio.usage(runId(context)));
  add('GET', '/runs/:run/events', 'SSE 事件流，支持 Last-Event-ID', undefined, context => {
    const id = runId(context);
    studio.engine.get(id);
    const after = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).parse(context.request.headers['last-event-id'] ?? context.url.searchParams.get('after') ?? 0);
    const res = context.response;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 1000\n\n');
    liveStreams.add(res);
    let cursor = after;
    const send = (item: ReturnType<typeof studio.repo.events>[number]) => {
      if (item.eventId <= cursor || res.destroyed) return;
      if (res.writableLength > 512 * 1024) { res.destroy(); return; }
      cursor = item.eventId;
      res.write(`id: ${item.eventId}\ndata: ${JSON.stringify(item)}\n\n`);
    };
    const unsub = studio.repo.subscribe(id, send);
    const heartbeat = setInterval(() => { res.write(': keep-alive\n\n'); }, 15000);
    res.on('close', () => { clearInterval(heartbeat); unsub(); liveStreams.delete(res); });
    while (!res.destroyed) {
      const events = studio.repo.events(id, cursor, 200);
      events.forEach(send);
      if (events.length < 200) break;
    }
  }, 'text/event-stream');
  for (const op of ['pause', 'resume', 'cancel'] as const) {
    add('POST', '/runs/:run/' + op, '运行控制 ' + op, undefined, context => runView(studio.engine[op](runId(context))));
  }
  add('POST', '/runs/:run/reviews', '提交人工审核', reviewInputSchema, async (context, value) => runView(await studio.engine.review(runId(context), value)));
  add('POST', '/runs/:run/nodes/:node/retry', '节点恢复或重试', retrySchema, (context, value) => runView(studio.engine.retry(runId(context), taskId(context), value)));
  add('POST', '/runs/:run/nodes/:node/select', '选用历史候选工件', z.object({ attemptId: uuid }), (context, value) => runView(studio.engine.select(runId(context), taskId(context), value.attemptId)));
  add('PATCH', '/runs/:run/shots/:shot', '更新单镜头、字幕、时长或启用状态', shotSchema, (context, value) => runView(studio.engine.changeShot(runId(context), code.parse(context.params.shot), value)));
  add('PUT', '/runs/:run/shot-order', '修改镜头顺序', z.object({ order: z.array(code).min(1).max(30) }), (context, value) => runView(studio.engine.setShotOrder(runId(context), value.order)));
  add('PATCH', '/runs/:run/references/:character', '锁定运行与项目的人物参考图', z.object({ artifactId: uuid.optional() }), (context, value) =>
    runView(studio.engine.lockReference(runId(context), code.parse(context.params.character), value.artifactId)));
  add('PATCH', '/projects/:project/references/:character', '锁定未来运行使用的角色参考图', z.object({ artifactId: uuid.optional() }), (context, value) =>
    studio.projects.reference(project(context), code.parse(context.params.character), value.artifactId));

  add('GET', '/projects/:project/artifacts', '素材与成片列表', undefined, context => {
    studio.projects.get(project(context));
    return page(context, studio.artifacts.list(project(context)));
  });
  add('POST', '/projects/:project/artifacts', '上传图片、MP4、MP3 或 WAV', undefined, async context => {
    const id = project(context);
    studio.projects.get(id);
    const name = z.string().min(1).max(160).parse(context.url.searchParams.get('name') ?? 'import');
    const mime = (context.request.headers['content-type'] ?? '').split(';')[0];
    const kind = mime === 'video/mp4' ? 'video' : mime.startsWith('image/') ? 'image' :
      ['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/wave'].includes(mime) ? 'audio' : null;
    if (!kind) throw new StudioError('upload_type', '仅支持 PNG、JPEG、WebP、BMP、MP4、MP3 和 WAV', 415);
    const max = limits[kind];
    if (Number(context.request.headers['content-length']) > max) throw new StudioError('file_size', '导入文件超过大小限制', 413);
    const artifact = await studio.artifacts.put({ projectId: id, origin: 'user_import', mimeType: kind === 'audio' ? (mime === 'audio/mpeg' ? mime : 'audio/wav') : mime,
      name, kind: kind === 'video' ? 'clip' : kind }, async path => {
      await pipeline(context.request, boundedBytes(max, '上传文件'), createWriteStream(path, { flags: 'wx' }));
      const mimeType = await sniff(path, kind);
      const metadata = kind === 'image' ? await studio.media.imageInfo(path) :
        { info: kind === 'video' ? await studio.media.probe(path) : await studio.media.audioInfo(path) };
      return { mimeType, metadata };
    });
    return artifact;
  }, 'application/octet-stream');
  add('DELETE', '/artifacts/:artifact', '删除未被引用的素材', undefined, async context => {
    const asset = studio.artifact(artifactId(context));
    studio.projects.checkArtifactRemoval(asset);
    await studio.artifacts.discard(asset);
    return { deleted: true };
  });
  add('POST', '/artifacts/:artifact/ticket', '签发单素材预览授权', undefined, context => {
    const asset = studio.artifact(artifactId(context));
    const expires = Date.now() + 3600000;
    return { url: `${root}/artifacts/${asset.id}/content?expires=${expires}&ticket=${grant(asset.id, expires)}`, expires };
  });
  for (const method of ['GET', 'HEAD']) {
    add(method, '/artifacts/:artifact/content', '流式素材预览或下载，支持 Range', undefined, async context => {
      const asset = studio.artifact(artifactId(context));
      await streamArtifact(studio, context, asset);
    }, 'application/octet-stream');
  }
  add('POST', '/projects/:project/exports', '导出项目包、剧本或成片', z.object({
    kind: z.enum(['project', 'script', 'video']), includeAssets: z.boolean().default(true), scriptId: uuid.optional(), runId: uuid.optional()
  }), async (context, value) => {
    const id = project(context);
    if (value.kind === 'project') return { artifacts: [await archive.export(id, value.includeAssets)] };
    if (value.kind === 'script') {
      const scriptId = value.scriptId ?? studio.projects.get(id).activeScriptId;
      if (!scriptId) throw new StudioError('script_missing', '请先生成或导入剧本', 404);
      const script = studio.projects.script(id, scriptId);
      return { artifacts: script.artifactIds.map(id => studio.artifact(id)) };
    }
    const run = studio.engine.get(value.runId ?? '');
    if (run.projectId !== id) throw new StudioError('run_missing', '找不到当前项目的成片', 404);
    const result = z.object({ finalId: uuid, subtitleId: uuid, manifestId: uuid }).safeParse(studio.result(run));
    if (!result.success) throw new StudioError('result_missing', '成片尚未通过技术检查', 409);
    return { artifacts: Object.values(result.data).map(id => studio.artifact(id)) };
  });
  add('POST', '/imports', '校验并导入 ZIP 项目包', undefined, async context => {
    if (Number(context.request.headers['content-length']) > limits.archive) throw new StudioError('archive_size', '项目包超过大小限制', 413);
    const workspace = await mkdtemp(join(studio.artifacts.dataRoot, 'import-'));
    const path = join(workspace, 'project.zip');
    try {
      await pipeline(context.request, boundedBytes(limits.archive, '项目包'), createWriteStream(path, { flags: 'wx' }));
      return await archive.import(path);
    } finally { await rm(workspace, { force: true, recursive: true }); }
  }, 'application/zip');
  add('GET', '/openapi.json', 'OpenAPI 3.1 接口说明', undefined, () => specification(routes));

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; media-src 'self' blob:; worker-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin) ||
          request.headers['sec-fetch-site'] === 'cross-site') throw new StudioError('origin_forbidden', '本机服务拒绝此来源', 403);
      if (!request.url?.startsWith('/') || request.url.startsWith('//')) throw new StudioError('request_url', '请求 URL 无效', 400);
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw new StudioError('request_url', '请求 URL 无效', 400);
      const method = request.method ?? 'GET';
      if (!url.pathname.startsWith(root)) {
        await staticFile(options.ui, url, method, response);
        return;
      }
      const match = routes.filter(route => route.method === method && route.pattern.test(url.pathname))
        .sort((a, b) => a.names.length - b.names.length)[0];
      if (!match) throw new StudioError('route_missing', '接口不存在', 404);
      const values = match.pattern.exec(url.pathname)!;
      const params = Object.fromEntries(match.names.map((name, index) => [name, decodeURIComponent(values[index + 1])]));
      const media = match.path === '/artifacts/:artifact/content' && mediaAllowed(url, params.artifact);
      if (!media && !equal(request.headers.authorization ?? '', 'Bearer ' + token)) throw new StudioError('unauthorized', '需要本地会话授权', 401);
      const body = match.schema ? match.schema.parse(await readJson(request)) : undefined;
      const result = await match.handle({ params, request, response, url }, body);
      if (!response.headersSent) sendJson(response, result ?? { ok: true });
    } catch (error) {
      if (response.headersSent || response.destroyed) { if (!response.writableEnded && !response.destroyed) response.destroy(); return; }
      const failure = error instanceof ZodError ? { status: 422, code: 'invalid_input', retryable: false,
        message: '参数校验失败：' + error.issues.slice(0, 6).map(issue => (issue.path.join('.') || issue.code) + ' ' + normalizeValidation(issue.code)).join('，') }
        : describeError(error);
      response.statusCode = failure.status;
      sendJson(response, { error: failure });
    }
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new StudioError('listen', '无法获取本地后台端口', 500);
  origin = 'http://127.0.0.1:' + address.port;
  return { origin, token, server, async close() {
    for (const stream of liveStreams) stream.end();
    const stop = new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
    server.closeIdleConnections();
    await stop;
    await studio.close();
  } };
}

export function equal(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
function normalizeValidation(code: string) {
  return ({ invalid_type: '类型或必填项错误', too_small: '低于允许范围', too_big: '超过允许范围',
    invalid_format: '格式错误', invalid_value: '值不受支持', unrecognized_keys: '包含未声明字段', custom: '不符合约束' } as Record<string, string>)[code] ?? '无效';
}
async function readJson(request: IncomingMessage) {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new StudioError('json_type', '接口要求 JSON 请求体', 415);
  if (Number(request.headers['content-length']) > jsonMax) throw new StudioError('file_size', 'JSON 请求过大', 413);
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.from(chunk);
    size += data.length;
    if (size > jsonMax) throw new StudioError('file_size', 'JSON 请求过大', 413);
    buffers.push(data);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(buffers).toString('utf8')) as unknown; }
  catch { throw new StudioError('invalid_json', '请求不是有效 JSON'); }
}
function profileView(profile: Profile) {
  const { secretRef, ...safe } = profile;
  return { ...safe, hasKey: !!secretRef };
}
function runView(run: Run) {
  return { ...run, snapshot: { ...run.snapshot, models: Object.fromEntries(
    Object.entries(run.snapshot.models).map(([id, profile]) => [id, profileView(profile)])) } };
}
function sendJson(response: ServerResponse, data: unknown) {
  const body = JSON.stringify(data);
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Content-Length', Buffer.byteLength(body));
  response.end(body);
}
async function staticFile(ui: string | undefined, url: URL, method: string, res: ServerResponse) {
  if (!ui || !['GET', 'HEAD'].includes(method)) throw new StudioError('route_missing', '路径不存在', 404);
  const dir = resolve(ui);
  const path = url.pathname === '/' ? join(dir, 'index.html') : resolve(dir, '.' + decodeURIComponent(url.pathname));
  const mime = staticMime[extname(path)];
  if (!path.startsWith(dir + sep) || !mime) throw new StudioError('route_missing', '路径不存在', 404);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new StudioError('route_missing', '找不到界面资源', 404);
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': info.size });
  if (method === 'HEAD') res.end();
  else await pipeline(createReadStream(path), res);
}

async function streamArtifact(studio: Studio, context: RouteContext, asset: Artifact) {
  const file = studio.artifacts.path(asset);
  const actual = await stat(file).catch(() => undefined);
  if (!actual?.isFile() || actual.size !== asset.sizeBytes) throw new StudioError('artifact_lost', '本地素材已丢失或已被修改', 404);
  const range = context.request.headers.range;
  const headers: Record<string, string | number> = {
    'Content-Type': asset.mimeType, 'Accept-Ranges': 'bytes', 'Content-Length': actual.size,
    'Content-Disposition': (context.url.searchParams.get('download') === '1' || asset.mimeType === 'application/zip' ? 'attachment' : 'inline') +
      "; filename*=UTF-8''" + encodeURIComponent(asset.fileName).replaceAll("'", '%27')
  };
  let start = 0;
  let end = actual.size - 1;
  let status = 200;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      end = match[2] ? Math.min(end, Number(match[2])) : end;
    } else if (match?.[2]) start = Math.max(0, actual.size - Number(match[2]));
    else start = actual.size;
    if (!Number.isSafeInteger(start) || start > end || start >= actual.size) {
      context.response.writeHead(416, { 'Content-Range': 'bytes */' + actual.size });
      context.response.end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${actual.size}`;
    headers['Content-Length'] = end - start + 1;
    status = 206;
  }
  context.response.writeHead(status, headers);
  if (context.request.method === 'HEAD') context.response.end();
  else await pipeline(createReadStream(file, { start, end }), context.response);
}

function specification(routes: Route[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const item of routes) {
    const path = item.path.replace(/:([a-z]+)/g, '{$1}');
    const media = item.path === '/artifacts/:artifact/content';
    (paths[path] ??= {})[item.method.toLowerCase()] = {
      summary: item.summary, security: media ? [{ LocalBearer: [] }, { MediaTicket: [] }] : [{ LocalBearer: [] }],
      parameters: item.names.map(name => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
      requestBody: item.schema ? { required: true, content: { 'application/json': {
        schema: z.toJSONSchema(item.schema, { unrepresentable: 'any', io: 'input' })
      } } } : item.method === 'POST' && item.content ? { required: true, content: {
        [item.content]: { schema: { type: 'string', format: 'binary' } }
      } } : undefined,
      responses: {
        [item.path === '/projects/:project/runs' && item.method === 'POST' ? '202' : '200']: {
          description: '成功响应', content: { [item.content && item.method === 'GET' ? item.content : 'application/json']: {
            schema: item.content && item.method === 'GET' ? { type: 'string' } : { type: 'object' }
          } }
        },
        default: { description: '统一错误', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } }
      }
    };
  }
  return sanitize({ openapi: '3.1.0', info: { title: 'LegalDrama Studio Application API', version: '1.0.0' },
    servers: [{ url: root }], paths, components: {
      securitySchemes: { LocalBearer: { type: 'http', scheme: 'bearer' }, MediaTicket: { type: 'apiKey', in: 'query', name: 'ticket' } },
      schemas: { Error: { type: 'object', required: ['error'], properties: { error: { type: 'object',
        required: ['code', 'message', 'status', 'retryable'], properties: { code: { type: 'string' }, message: { type: 'string' },
          status: { type: 'integer' }, retryable: { type: 'boolean' }, providerCode: { type: 'string' } } } } } }
    } });
}
