import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Run, ScriptVersion } from '../src/contracts/entities';
import { runRequestSchema } from '../src/contracts/schemas';
import { makeStudio } from '../src/server/composition';

async function until(read: () => Run, predicate: (run: Run) => boolean) {
  const limit = Date.now() + 45000;
  for (;;) {
    const run = read();
    if (predicate(run)) return run;
    if (run.state === 'failed' || Date.now() > limit) assert.fail(JSON.stringify(Object.values(run.tasks).map(task => [task.id, task.state, task.error])));
    await delay(80);
  }
}
test('runs script and video separately, preserves other clips on targeted retries and archives results', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'LawAI 项目 '));
  const studio = await makeStudio({ data: directory, resources: resolve('resources') });
  try {
    const project = studio.projects.create({ title: '虚构合同案例', settings: { shotCount: 2, resolution: '480P', targetDurationMs: 4000 } });
    studio.projects.caseSource(project.id, { sourceType: 'paste', text: '甲方支付定金两千元。乙方没有按约交付。' });
    const start = studio.start(project.id, runRequestSchema.parse({ mode: 'script_only' }), 'script-example');
    assert.equal(studio.start(project.id, runRequestSchema.parse({ mode: 'script_only' }), 'script-example').id, start.id);
    assert.equal((await until(() => studio.engine.get(start.id), run => run.state === 'waiting_review')).review?.scriptId?.length, 36);
    await studio.engine.review(start.id, { decision: 'approve', notes: '' });
    const approved = await until(() => studio.engine.get(start.id), run => run.state === 'succeeded');
    const scripts = studio.projects.scripts(project.id);
    assert.equal(scripts[0].id, approved.approvedScriptId);
    assert.equal(scripts[0].script.reviewStatus, 'approved');
    assert.match(scripts[0].markdown, /## 人物/);

    const preset = studio.catalogue.workflow('legal-drama-default');
    studio.catalogue.saveWorkflow({ ...preset, id: 'verified-video-workflow', version: 2, title: '验证版工作流' });
    const policy = studio.catalogue.policy('default-policy');
    studio.catalogue.savePolicy({ ...policy, id: 'verified-policy', version: 2, visualRules: ['保留人物参考'] });
    const fixture = studio.catalogue.providers.get('fixture-video');
    const alternate = 'fixture-verify-video';
    studio.catalogue.providers.add({ ...fixture, descriptor: { ...fixture.descriptor, id: alternate } });
    const video = studio.start(project.id, runRequestSchema.parse({ mode: 'video_only', scriptId: scripts[0].id,
      workflowId: 'verified-video-workflow', workflowVersion: 2, creativePolicyId: 'verified-policy', policyVersion: 2,
      mockBindings: { video: alternate } }), 'video-example');
    const rendering = await until(() => studio.engine.get(video.id), run => run.state === 'succeeded');
    const videoTasks = Object.values(rendering.tasks).filter(task => task.nodeId === 'video');
    assert.equal(videoTasks.length, 2);
    assert.equal(rendering.snapshot.workflow.version, 2);
    assert.equal(rendering.snapshot.policy.id, 'verified-policy');
    assert.equal(rendering.snapshot.models.video.adapterId, alternate);
    assert.ok(studio.artifacts.list(project.id).some(artifact => artifact.kind === 'final' && artifact.origin === 'mock'));
    const other = videoTasks[1].artifactIds[0];
    studio.engine.retry(rendering.id, videoTasks[0].id, { regenerate: true, acknowledgeUnknown: false });
    const reassembled = await until(() => studio.engine.get(video.id), run => run.state === 'succeeded');
    assert.equal(reassembled.tasks[videoTasks[1].id].artifactIds[0], other);
    assert.equal(reassembled.tasks[videoTasks[0].id].candidates.length, 2);
    assert.equal(studio.artifacts.get(videoTasks[0].artifactIds[0])?.origin, 'mock');
    assert.ok(studio.artifacts.list(project.id).filter(artifact => artifact.kind === 'final').length > 1);
    const reopened = studio.repo.get<ScriptVersion>('script', scripts[0].id);
    assert.ok(reopened?.artifactIds.length);
    const blocked = reassembled.tasks[videoTasks[0].id];
    blocked.state = 'unknown_submission';
    studio.repo.save('run', { ...reassembled, state: 'failed' }, project.id);
    const keyframe = Object.values(reassembled.tasks).find(task => task.nodeId === 'keyframe' && task.itemId === blocked.itemId)!;
    assert.throws(() => studio.engine.retry(reassembled.id, keyframe.id, { regenerate: true, acknowledgeUnknown: false }), /避免重复扣费/);
    assert.equal(studio.engine.get(video.id).tasks[blocked.id].state, 'unknown_submission');
  } finally { await studio.close(); await rm(directory, { recursive: true, force: true }); }
});

test('recovers an incompletely expanded fan-out instead of silently omitting a shot', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'LawAI 分镜恢复 '));
  const create = () => makeStudio({ data: directory, resources: resolve('resources') });
  let studio = await create();
  try {
    const project = studio.projects.create({ title: '恢复分镜', settings: { shotCount: 2, targetDurationMs: 4000, reviewStoryboard: true } });
    const version = await studio.projects.saveScript(project.id, {
      schemaVersion: 1, title: '分镜恢复', language: 'zh-CN', reviewStatus: 'draft', estimatedDurationMs: 4000,
      characters: [], factMappings: [], scenes: [{ id: 's1', location: '工作室', timeOfDay: '白天', action: '核对收据', dialogue: [], factRefs: [], dramatizedElements: [] }]
    }, { source: 'user_import', approved: 'human' });
    const run = studio.start(project.id, runRequestSchema.parse({ mode: 'video_only', scriptId: version.id }));
    const waiting = await until(() => studio.engine.get(run.id), candidate => candidate.state === 'waiting_review');
    const damaged = structuredClone(waiting);
    delete damaged.tasks['keyframe:shot-2'];
    delete damaged.tasks['video:shot-2'];
    delete damaged.tasks['clip-check:shot-2'];
    studio.repo.save('run', damaged, project.id);
    await studio.close();
    studio = await create();
    await studio.engine.review(run.id, { decision: 'approve', notes: '' });
    const complete = await until(() => studio.engine.get(run.id), candidate => candidate.state === 'succeeded');
    assert.equal(complete.tasks['video:shot-2'].state, 'succeeded');
    assert.equal((studio.result(complete) as { clipCount: number }).clipCount, 2);
  } finally { await studio.close(); await rm(directory, { recursive: true, force: true }); }
});
