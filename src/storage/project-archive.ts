import { createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import yauzl, { type Entry, type ZipFile } from 'yauzl';
import yazl from 'yazl';
import type { Artifact, ArtifactKind, Origin } from '../contracts/entities';
import { budgetSchema, reviewSchema, scriptSchema, settingsSchema, uuid } from '../contracts/schemas';
import { redactCase, sanitize, StudioError } from '../domain/rules';
import type { Projects } from '../application/projects';
import { Artifacts, hashFile, limits, sniff, suffix } from './artifacts';
import { boundedBytes } from './network-media';

const originSchema = z.enum(['real_provider', 'mock', 'user_import', 'local_composition']);
const kindSchema = z.enum(['reference', 'keyframe', 'clip', 'final', 'subtitles', 'manifest', 'script', 'image', 'audio']);
const manifestSchema = z.object({
  schemaVersion: z.literal(1), format: z.literal('legal-drama-project'), title: z.string().min(1).max(300),
  settings: settingsSchema, budget: budgetSchema, enforceProjectBudget: z.boolean().default(false), references: z.record(z.string(), uuid).default({}),
  scripts: z.array(z.object({ id: uuid, script: scriptSchema, source: originSchema, report: reviewSchema.optional() })).max(500),
  assets: z.array(z.object({
    id: uuid, entry: z.string().max(100), mimeType: z.string(), name: z.string().max(160), kind: kindSchema, origin: originSchema,
    sha256: z.string().regex(/^[a-f0-9]{64}$/), sizeBytes: z.number().int().positive().max(limits.video),
    parents: z.array(uuid).max(200), metadata: z.record(z.string(), z.unknown()).default({})
  })).max(1500)
});
const MAX_MANIFEST = 16 * 1024 * 1024;
const zipOptions = { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true };

export class ProjectArchive {
  constructor(private readonly projects: Projects, private readonly artifacts: Artifacts) {}
  async export(projectId: string, includeAssets: boolean) {
    const project = this.projects.get(projectId);
    const scripts = this.projects.scripts(projectId).slice(0, 500).reverse().map(item => ({ id: item.id, script: item.script, source: item.source, report: item.report }));
    const sources = includeAssets ? this.artifacts.list(projectId).filter(asset => !['archive', 'script'].includes(asset.kind)) : [];
    const assets = sources.map(asset => ({
      id: asset.id, entry: 'assets/' + asset.id + suffix[asset.mimeType], mimeType: asset.mimeType, name: asset.fileName,
      kind: asset.kind as Exclude<ArtifactKind, 'archive'>, origin: asset.origin, sha256: asset.sha256,
      sizeBytes: asset.sizeBytes, parents: asset.parentArtifactIds, metadata: asset.metadata
    }));
    const manifest = manifestSchema.parse(stripPrivate({
      schemaVersion: 1, format: 'legal-drama-project', title: project.title,
      settings: { ...project.settings, creativeNotes: '' }, budget: project.budget, enforceProjectBudget: !!project.enforceProjectBudget,
      references: includeAssets ? project.references : {}, scripts, assets
    }));
    const metadata = Buffer.from(JSON.stringify(manifest, null, 2));
    if (metadata.length > MAX_MANIFEST || sources.reduce((bytes, asset) => bytes + asset.sizeBytes, metadata.length) > limits.archive) {
      throw new StudioError('archive_size', '项目超过导出包大小上限，请关闭包含素材的选项', 413);
    }
    return this.artifacts.put({ projectId, mimeType: 'application/zip', kind: 'archive', origin: 'local_composition',
      name: project.title, metadata: { format: 'legal-drama-project', includedAssets: sources.length, includedScripts: scripts.length } }, async target => {
      for (const asset of sources) if (await hashFile(this.artifacts.path(asset)) !== asset.sha256) {
        throw new StudioError('artifact_changed', '某个项目素材已变更，请重新导入或移除后导出', 409);
      }
      const zip = new yazl.ZipFile();
      zip.addBuffer(metadata, 'manifest.json');
      sources.forEach((asset, index) => zip.addFile(this.artifacts.path(asset), assets[index].entry, { compress: false }));
      zip.end();
      await pipeline(zip.outputStream, createWriteStream(target, { flags: 'wx' }));
    });
  }

  async import(path: string, label?: string, localCopy = false) {
    let zip: ZipFile;
    try {
      zip = await new Promise<ZipFile>((resolve, reject) => yauzl.open(path, zipOptions, (error, file) => {
        if (error) reject(error); else resolve(file);
      }));
    }
    catch { throw new StudioError('archive_invalid', '不能读取 ZIP 项目包', 422); }
    const unpack: Artifact[] = [];
    let projectId: string | undefined;
    try {
      const entries = await collect(zip);
      const header = entries.get('manifest.json');
      if (!header || header.uncompressedSize > MAX_MANIFEST) throw new StudioError('archive_manifest', '项目包缺少有效清单或清单超限', 422);
      const read = (entry: Entry) => new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry, (error, stream) => {
        if (error) reject(error); else resolve(stream);
      }));
      const buffers: Buffer[] = [];
      for await (const chunk of await read(header)) buffers.push(Buffer.from(chunk));
      const manifest = manifestSchema.safeParse(JSON.parse(Buffer.concat(buffers).toString('utf8')));
      if (!manifest.success) throw new StudioError('archive_version', '项目包清单版本或数据结构不受支持', 422);
      const model = manifest.data;
      if (entries.size !== model.assets.length + 1 || new Set(model.assets.map(asset => asset.id)).size !== model.assets.length ||
          new Set(model.assets.map(asset => asset.entry)).size !== model.assets.length) throw new StudioError('archive_manifest', '项目包存在未声明或重复的文件', 422);
      for (const asset of model.assets) {
        if (!suffix[asset.mimeType] || asset.mimeType === 'application/zip' ||
            asset.entry !== 'assets/' + asset.id + suffix[asset.mimeType] || entries.get(asset.entry)?.uncompressedSize !== asset.sizeBytes) {
          throw new StudioError('archive_entry', '项目包含不匹配的素材类型、路径或大小', 422);
        }
      }
      const project = this.projects.create({ title: label ?? model.title, settings: model.settings,
        budget: model.budget, enforceProjectBudget: model.enforceProjectBudget });
      projectId = project.id;
      const assetIds = new Map(model.assets.map(asset => [asset.id, randomUUID()]));
      const remap = (id: string) => assetIds.get(id);
      for (const asset of model.assets) {
        const metadata = { ...sanitize(asset.metadata), importedOrigin: asset.origin, originalSha256: asset.sha256 };
        delete (metadata as Record<string, unknown>).provenance;
        const imported = await this.artifacts.put({
          id: remap(asset.id), projectId, kind: asset.kind, origin: archiveOrigin(asset.origin, localCopy),
          mimeType: asset.mimeType, name: asset.name, parentArtifactIds: asset.parents.flatMap(id => remap(id) ?? []), metadata
        }, async target => {
          await pipeline(await read(entries.get(asset.entry)!), boundedBytes(asset.sizeBytes, '素材'), createWriteStream(target, { flags: 'wx' }));
          if (await hashFile(target) !== asset.sha256) throw new StudioError('archive_hash', '素材 SHA-256 校验失败', 422);
          if (asset.mimeType.startsWith('image/') && await sniff(target, 'image') !== asset.mimeType) throw new StudioError('media_invalid', '导入图片类型与清单不一致', 422);
          if (asset.mimeType.startsWith('audio/') && await sniff(target, 'audio') !== asset.mimeType) throw new StudioError('media_invalid', '导入音频类型与清单不一致', 422);
          if (asset.mimeType === 'video/mp4') await sniff(target, 'video');
        });
        unpack.push(imported);
      }
      for (const { script, source, report } of model.scripts) {
        const trustedApproval = localCopy && script.reviewStatus === 'approved' ? 'human' : undefined;
        await this.projects.saveScript(projectId, { ...script, characters: script.characters.map(character => ({
          ...character, referenceArtifactIds: character.referenceArtifactIds.flatMap(id => remap(id) ?? [])
        })) }, { source: archiveOrigin(source, localCopy), approved: trustedApproval, report });
      }
      for (const [characterId, fileId] of Object.entries(model.references)) {
        const id = remap(fileId);
        if (id && this.artifacts.get(id)?.mimeType.startsWith('image/')) this.projects.reference(projectId, characterId, id);
      }
      return this.projects.get(projectId);
    } catch (error) {
      for (const artifact of unpack) await this.artifacts.discard(artifact).catch(() => {});
      if (projectId) this.projects.archive(projectId);
      if (error instanceof StudioError) throw error;
      throw new StudioError('archive_invalid', '项目清单或压缩文件损坏，导入已中止', 422);
    } finally { zip.close(); }
  }
  async duplicate(projectId: string) {
    const source = this.projects.get(projectId);
    const localCase = this.projects.currentSource(source.id);
    const zip = await this.export(projectId, true);
    try {
      const result = await this.import(this.artifacts.path(zip), (source.title + ' 副本').slice(0, 300), true);
      if (localCase) this.projects.caseSource(result.id, localCase);
      return this.projects.get(result.id);
    } finally { await this.artifacts.discard(zip); }
  }
}

function archiveOrigin(origin: Origin, localCopy: boolean): Origin {
  return localCopy || origin === 'mock' ? origin : 'user_import';
}
function stripPrivate<T>(input: T): T {
  if (typeof input === 'string') return redactCase(sanitize(input)) as T;
  if (Array.isArray(input)) return input.map(item => stripPrivate(item)) as T;
  if (input && typeof input === 'object') return Object.fromEntries(Object.entries(input).filter(([key]) =>
    !/^(key|secretRef|lastFour|baseUrl|authorization)$/i.test(key)).map(([key, value]) => [key, stripPrivate(value)])) as T;
  return input;
}
function collect(zip: ZipFile) {
  return new Promise<Map<string, Entry>>((resolve, reject) => {
    const entries = new Map<string, Entry>();
    let size = 0;
    zip.on('error', reject);
    zip.once('end', () => resolve(entries));
    zip.on('entry', (entry: Entry) => {
      size += entry.uncompressedSize;
      if (size > limits.archive || entries.size > 1500 || !/^(manifest\.json|assets\/[a-f0-9-]{36}\.[a-z0-9]+)$/.test(entry.fileName)
          || entries.has(entry.fileName) || (entry.externalFileAttributes >>> 16 & 0o170000) === 0o120000 ||
          (entry.generalPurposeBitFlag & 1) !== 0) {
        reject(new StudioError('archive_entry', 'ZIP 项目包包含越界路径、链接、加密条目或超限文件', 422));
        return;
      }
      entries.set(entry.fileName, entry);
      zip.readEntry();
    });
    zip.readEntry();
  });
}
