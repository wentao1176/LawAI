import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Artifact, CaseSource, Origin, Project, Run, ScriptVersion } from '../contracts/entities';
import { budgetSchema, projectInputSchema, scriptSchema, settingsSchema, type ReviewReport, type Script, type Shot, type sourceSchema } from '../contracts/schemas';
import { now, redactCase, sanitize, scriptMarkdown, StudioError } from '../domain/rules';
import type { RepositoryPort } from '../engine/ports';
import { Artifacts } from '../storage/artifacts';
import { newRecord } from '../storage/repository';

type ProjectInput = z.infer<typeof projectInputSchema>;
export class Projects {
  constructor(private readonly repo: RepositoryPort, private readonly artifacts: Artifacts, private readonly defaultRoot: () => string | undefined) {}

  list() { return this.repo.list<Project>('project').filter(project => !project.deleted).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  get(id: string) {
    const project = this.repo.get<Project>('project', id);
    if (!project || project.deleted) throw new StudioError('project_missing', '项目不存在', 404);
    return project;
  }
  create(input: ProjectInput) {
    const values = projectInputSchema.parse(input);
    const project: Project = { ...newRecord(randomUUID()), title: values.title, locale: 'zh-CN',
      settings: settingsSchema.parse(values.settings ?? {}), budget: budgetSchema.parse(values.budget ?? {}),
      references: {}, enforceProjectBudget: values.enforceProjectBudget ?? !!values.budget };
    return this.repo.transaction(() => {
      this.artifacts.bindRoot(project.id, this.defaultRoot());
      return this.repo.save('project', project);
    });
  }
  patch(id: string, patch: Partial<ProjectInput>) {
    const prev = this.get(id);
    return this.repo.save('project', { ...prev, title: patch.title ?? prev.title,
      settings: settingsSchema.parse({ ...prev.settings, ...patch.settings }), budget: budgetSchema.parse({ ...prev.budget, ...patch.budget }),
      enforceProjectBudget: patch.enforceProjectBudget ?? (patch.budget ? true : prev.enforceProjectBudget), updatedAt: now() });
  }
  archive(id: string) {
    const project = this.get(id);
    if (this.repo.list<Run>('run', id).some(run => !['failed', 'cancelled', 'succeeded', 'completed_with_errors'].includes(run.state))) {
      throw new StudioError('project_busy', '请先结束项目中运行、暂停或等待审核的任务', 409);
    }
    this.repo.save('project', { ...project, deleted: true, updatedAt: now() });
  }
  restore(id: string) {
    const project = this.repo.get<Project>('project', id);
    if (!project) throw new StudioError('project_missing', '项目不存在', 404);
    return this.repo.save('project', { ...project, deleted: false, updatedAt: now() });
  }
  caseSource(id: string, input: z.infer<typeof sourceSchema>) {
    const project = this.get(id);
    const source: CaseSource = {
      ...newRecord(randomUUID()), sourceType: input.sourceType, filename: input.filename, text: input.text,
      anonymized: input.anonymized ?? redactCase(input.text), checksum: createHash('sha256').update(input.text).digest('hex')
    };
    return this.repo.transaction(() => {
      this.repo.save('source', source, id);
      this.repo.save('project', { ...project, caseSourceId: source.id, updatedAt: now() });
      return source;
    });
  }
  currentSource(id: string) {
    const source = this.get(id).caseSourceId;
    return source ? this.repo.get<CaseSource>('source', source) : undefined;
  }
  scripts(projectId: string) { this.get(projectId); return this.repo.list<ScriptVersion>('script', projectId); }
  script(projectId: string, id: string) {
    const script = this.repo.get<ScriptVersion>('script', id);
    if (!script || script.projectId !== projectId) throw new StudioError('script_missing', '此项目找不到该剧本版本', 404);
    return script;
  }
  async saveScript(projectId: string, input: Script, options: {
    source: Origin; runId?: string; report?: ReviewReport; approved?: 'human' | 'rules'; id?: string; baseId?: string
  }) {
    this.get(projectId);
    const id = options.id ?? randomUUID();
    const existing = this.repo.get<ScriptVersion>('script', id);
    if (existing) return existing;
    const script = scriptSchema.parse({ ...input, reviewStatus: options.approved ? 'approved' : 'draft' });
    const markdown = scriptMarkdown(script);
    const origin = options.source;
    const baseArtifact = { projectId, runId: options.runId, kind: 'script' as const, origin, metadata: { scriptId: id } };
    const files = await Promise.all([
      this.artifacts.putText({ ...baseArtifact, mimeType: 'text/markdown', name: script.title + '.md' }, markdown),
      this.artifacts.putText({ ...baseArtifact, mimeType: 'application/json', name: script.title + '.json' }, JSON.stringify(script, null, 2))
    ]);
    return this.repo.transaction(() => {
      const project = this.get(projectId);
      const versions = this.scripts(projectId);
      const item: ScriptVersion = {
        ...newRecord(id), projectId, runId: options.runId, version: Math.max(0, ...versions.map(version => version.version)) + 1,
        script, markdown, source: origin, report: options.report,
        reviewedAt: options.approved ? now() : undefined, reviewer: options.approved, artifactIds: files.map(artifact => artifact.id)
      };
      this.repo.save('script', item, projectId, options.runId);
      this.repo.save('project', { ...project, activeScriptId: id, updatedAt: now() });
      if (options.baseId) this.markChangedHistory(projectId, options.baseId, script);
      return item;
    });
  }
  approveScript(projectId: string, scriptId: string, approved: 'human' | 'rules', runId?: string) {
    const previous = this.script(projectId, scriptId);
    if (previous.script.reviewStatus === 'approved') return Promise.resolve(previous);
    return this.saveScript(projectId, previous.script, { source: previous.source, report: previous.report, approved, runId });
  }
  reference(projectId: string, characterId: string, artifactId?: string) {
    const project = this.get(projectId);
    const references = { ...project.references };
    if (artifactId) {
      const artifact = this.artifacts.get(artifactId);
      if (!artifact?.mimeType.startsWith('image/') || artifact.projectId !== projectId) throw new StudioError('reference_invalid', '引用必须是当前项目中的图片');
      references[characterId] = artifactId;
    } else delete references[characterId];
    return this.repo.save('project', { ...project, references, updatedAt: now() });
  }
  checkArtifactRemoval(artifact: Artifact) {
    const project = this.get(artifact.projectId);
    const referenced = Object.values(project.references).includes(artifact.id) ||
      this.artifacts.list(project.id).some(item => item.parentArtifactIds.includes(artifact.id)) ||
      this.scripts(project.id).some(version => version.artifactIds.includes(artifact.id) || version.script.characters.some(character => character.referenceArtifactIds.includes(artifact.id))) ||
      this.repo.list<Run>('run', project.id).some(run => Object.values(run.tasks).some(task =>
        task.artifactIds.includes(artifact.id) || task.candidates.some(candidate => candidate.artifactIds.includes(artifact.id))));
    if (referenced) throw new StudioError('artifact_referenced', '此素材仍被人物、剧本、镜头或成片引用', 409);
  }
  private markChangedHistory(projectId: string, baseId: string, script: Script) {
    const before = this.script(projectId, baseId).script;
    const changed = <T extends { id: string }>(old: T[], next: T[]) => new Set(old.filter(item =>
      JSON.stringify(item) !== JSON.stringify(next.find(candidate => candidate.id === item.id))).map(item => item.id));
    const scenes = changed(before.scenes, script.scenes);
    const characters = changed(before.characters, script.characters);
    const all = before.title !== script.title || JSON.stringify(before.factMappings) !== JSON.stringify(script.factMappings);
    const orderChanged = before.scenes.map(scene => scene.id).join('/') !== script.scenes.map(scene => scene.id).join('/');
    const ids = new Set<string>();
    for (const run of this.repo.list<Run>('run', projectId)) {
      if (run.snapshot.script?.id !== baseId && run.approvedScriptId !== baseId) continue;
      for (const task of Object.values(run.tasks)) {
        const input = task.input as { shot?: Shot; character?: { id: string } } | undefined;
        const composition = run.snapshot.workflow.nodes.some(node => node.id === task.nodeId && node.executor === 'media.compose');
        if ((input?.character && characters.has(input.character.id)) || (input?.shot &&
            (all || scenes.has(input.shot.sceneId) || input.shot.characterIds.some(id => characters.has(id)))) || (composition && orderChanged)) {
          for (const id of task.artifactIds) ids.add(id);
        }
      }
    }
    for (const artifact of this.artifacts.list(projectId).reverse()) {
      if (ids.has(artifact.id) || artifact.parentArtifactIds.some(id => ids.has(id))) {
        ids.add(artifact.id);
        this.repo.save('artifact', { ...artifact, stale: true, metadata: sanitize(artifact.metadata) }, projectId, artifact.runId);
      }
    }
  }
}
