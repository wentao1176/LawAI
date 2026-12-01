import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import type { Artifact, ArtifactKind, Origin } from '../contracts/entities';
import { uuid } from '../contracts/schemas';
import { StudioError } from '../domain/rules';
import type { ArtifactPort, RepositoryPort } from '../engine/ports';
import { newRecord } from './repository';

export const suffix: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/bmp': '.bmp',
  'video/mp4': '.mp4', 'audio/mpeg': '.mp3', 'audio/wav': '.wav',
  'text/plain': '.txt', 'text/markdown': '.md', 'text/vtt': '.vtt', 'application/x-subrip': '.srt',
  'application/json': '.json', 'application/zip': '.zip'
};
export const limits = { image: 20 * 1024 * 1024, video: 512 * 1024 * 1024, audio: 80 * 1024 * 1024, archive: 2 * 1024 ** 3 };
export async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
export async function sniff(path: string, type: 'image' | 'video' | 'audio') {
  const handle = await open(path, 'r');
  const head = Buffer.alloc(16);
  let count: number;
  try { count = (await handle.read(head, 0, head.length, 0)).bytesRead; } finally { await handle.close(); }
  if (type === 'video' && count >= 12 && head.subarray(4, 8).toString() === 'ftyp') return 'video/mp4';
  if (type === 'audio' && count >= 12) {
    if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WAVE') return 'audio/wav';
    if (head.subarray(0, 3).toString() === 'ID3' || (head[0] === 255 && (head[1] & 224) === 224)) return 'audio/mpeg';
  }
  if (type === 'image' && count >= 12) {
    if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
    if (head[0] === 255 && head[1] === 216 && head[2] === 255) return 'image/jpeg';
    if (head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
    if (head.subarray(0, 2).toString() === 'BM') return 'image/bmp';
  }
  throw new StudioError('media_invalid', `文件缺少有效${({ video: ' MP4 ', image: '图像', audio: '音频' })[type]}文件头`, 422);
}

export interface PutArtifact {
  id?: string; projectId: string; runId?: string; nodeId?: string; attemptId?: string;
  kind: ArtifactKind; origin: Origin; mimeType: string; name: string;
  parentArtifactIds?: string[]; metadata?: Record<string, unknown>;
}
export class Artifacts implements ArtifactPort {
  constructor(private readonly repo: RepositoryPort, readonly dataRoot: string) {}
  root(projectId: string) {
    uuid.parse(projectId);
    const binding = this.repo.get<{ directory: string }>('storage', projectId);
    return resolve(binding?.directory ?? join(this.dataRoot, 'projects'), projectId);
  }
  bindRoot(projectId: string, directory?: string) {
    if (directory && !isAbsolute(directory)) throw new StudioError('storage_path', '素材根目录需要是绝对路径');
    if (directory) this.repo.save('storage', { id: projectId, directory: resolve(directory) }, projectId);
  }
  get(id: string) { return this.repo.get<Artifact>('artifact', id); }
  path(artifact: Artifact) {
    const extension = suffix[artifact.mimeType];
    if (!extension) throw new StudioError('media_type', '素材文件类型不受支持');
    return join(this.root(artifact.projectId), 'assets', uuid.parse(artifact.id) + extension);
  }
  list(projectId: string) { return this.repo.list<Artifact>('artifact', projectId); }
  async workspace(projectId: string) {
    const parent = join(this.root(projectId), 'temp');
    await mkdir(parent, { recursive: true });
    return mkdtemp(join(parent, 'job-'));
  }
  async put(input: PutArtifact, produce: (path: string) => Promise<{ mimeType?: string; metadata?: Record<string, unknown> } | void>) {
    const id = input.id ?? randomUUID();
    const previous = this.get(id);
    if (previous) return previous;
    const workspace = await this.workspace(input.projectId);
    const staging = join(workspace, 'output' + (suffix[input.mimeType] ?? '.tmp'));
    try {
      const result = await produce(staging);
      const mimeType = result?.mimeType ?? input.mimeType;
      const info = await stat(staging);
      if (!info.isFile() || info.size < 1 || info.size > limits.archive || !suffix[mimeType]) throw new StudioError('file_invalid', '输出为空、过大或类型无效', 422);
      const stem = input.name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '').slice(0, 100) || input.kind;
      const fileName = (extname(stem) === suffix[mimeType] ? stem : stem + suffix[mimeType]);
      const artifact: Artifact = {
        ...newRecord(id), projectId: input.projectId, runId: input.runId, nodeId: input.nodeId, attemptId: input.attemptId,
        kind: input.kind, origin: input.origin, fileName, mimeType, sizeBytes: info.size,
        sha256: await hashFile(staging), parentArtifactIds: input.parentArtifactIds ?? [],
        metadata: { ...input.metadata, ...result?.metadata }
      };
      const target = this.path(artifact);
      await mkdir(join(this.root(input.projectId), 'assets'), { recursive: true });
      await rename(staging, target);
      try { return this.repo.save('artifact', artifact, artifact.projectId, artifact.runId); }
      catch (error) { await rm(target, { force: true }); throw error; }
    } finally { await rm(workspace, { recursive: true, force: true }); }
  }
  putText(input: PutArtifact, body: string) {
    return this.put(input, async path => { await writeFile(path, body, 'utf8'); });
  }
  async dataUri(id: string, projectId: string, live: boolean, maxBytes: number) {
    const artifact = this.get(id);
    if (!artifact || artifact.projectId !== projectId || !artifact.mimeType.startsWith('image/') || artifact.sizeBytes > maxBytes ||
        (live && (artifact.origin === 'mock' || artifact.metadata.mixedMock === true))) {
      throw new StudioError('reference_invalid', '参考图无效、过大、来自其他项目或属于模拟素材', 422);
    }
    const buffer = await readFile(this.path(artifact));
    if (buffer.length !== artifact.sizeBytes || createHash('sha256').update(buffer).digest('hex') !== artifact.sha256) {
      throw new StudioError('artifact_changed', '参考图文件已变更，请重新导入', 409);
    }
    return `data:${artifact.mimeType};base64,${buffer.toString('base64')}`;
  }
  async discard(artifact: Artifact) {
    await rm(this.path(artifact), { force: true });
    this.repo.remove('artifact', artifact.id);
  }
  async sweep(projectId: string) {
    const root = this.root(projectId);
    const temp = join(root, 'temp');
    const assets = join(root, 'assets');
    const oldEnough = async (path: string) => Date.now() - (await stat(path)).mtimeMs > 86_400_000;
    for (const item of await readdir(temp, { withFileTypes: true }).catch(() => [])) {
      const path = join(temp, item.name);
      if (item.isDirectory() && /^job-[a-zA-Z0-9]+$/.test(item.name) && await oldEnough(path)) await rm(path, { recursive: true, force: true });
    }
    const registered = new Set(this.list(projectId).map(artifact => artifact.id));
    for (const item of await readdir(assets, { withFileTypes: true }).catch(() => [])) {
      const part = item.name.slice(0, item.name.lastIndexOf('.'));
      const path = join(assets, item.name);
      if (item.isFile() && uuid.safeParse(part).success && !registered.has(part) && await oldEnough(path)) await rm(path, { force: true });
    }
  }
}
