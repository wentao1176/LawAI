import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import type { CallRecord } from '../src/contracts/entities';
import { profileSchema } from '../src/contracts/schemas';
import { MediaTools } from '../src/media/ffmpeg';
import { makeStudio } from '../src/server/composition';
import { StudioError } from '../src/domain/rules';

async function until(check: () => boolean, label: string) {
  const expires = Date.now() + 12000;
  while (!check()) { if (Date.now() > expires) assert.fail(label); await sleep(40); }
}
test('recovers a persisted Wan task across service restart and never resubmits an ambiguous POST', async () => {
  const data = await mkdtemp(join(tmpdir(), 'LawAI 恢复 '));
  const video = join(data, 'synthetic-http-fixture.mp4');
  let posts = 0;
  let gets = 0;
  let ready = false;
  let unknown = false;
  let staleLink = false;
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    assert.equal(req.headers.authorization, 'Bearer ephemeral-contract-key');
    if (req.method === 'POST') {
      posts++;
      for await (const chunk of req) void chunk;
      if (unknown) { req.socket.destroy(); return; }
      res.end(JSON.stringify({ output: { task_id: 'provider-fixture-task', task_status: 'PENDING' } }));
    } else {
      gets++;
      assert.equal(req.url, '/api/v1/tasks/provider-fixture-task');
      res.end(JSON.stringify({ output: { task_id: 'provider-fixture-task', task_status: ready ? 'SUCCEEDED' : 'RUNNING',
        video_url: ready ? 'https://example.com/contract.mp4?Signature=fixture-only' : undefined }, usage: { duration: 2 } }));
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const start = () => makeStudio({ data, resources: resolve('resources'), pollIntervalMs: 30,
    secrets: { async get() { return 'ephemeral-contract-key'; }, async delete() {} },
    async download(_url, path) {
      if (staleLink) throw new StudioError('download_http', '测试临时链接失效', 502);
      await copyFile(video, path);
    }
  });
  let studio = await start();
  try {
    await new MediaTools().fixture(video, 'video', 2000, new AbortController().signal);
    studio.catalogue.savePreferences({ allowLocalHttp: true });
    const project = studio.projects.create({ title: 'HTTP 合同测试' });
    const profile = studio.catalogue.saveProfile(profileSchema.parse({ name: 'Fixture test', capability: 'video',
      adapterId: 'dashscope-wan-t2v', modelId: 'wan2.7-t2v-2026-06-12', baseUrl: 'http://127.0.0.1:' + address.port,
      secretRef: randomUUID()
    }));
    await assert.rejects(studio.sample(profile.id, project.id, false), /授权/);
    const run = await studio.sample(profile.id, project.id, true);
    await until(() => studio.repo.list<CallRecord>('call', project.id, run.id)[0]?.job?.providerJobId === 'provider-fixture-task', '任务 ID 应在轮询前落库');
    assert.equal(studio.engine.pause(run.id).state, 'paused');
    await studio.close();
    studio = await start();
    const priorPolls = gets;
    await until(() => gets > priorPolls, '暂停期间应继续查询已有供应商任务');
    assert.equal(studio.engine.resume(run.id).state, 'queued');
    staleLink = true;
    ready = true;
    await until(() => studio.engine.get(run.id).state === 'failed', '应暴露已过期的临时链接');
    staleLink = false;
    studio.engine.retry(run.id, 'sample', { acknowledgeUnknown: false, regenerate: false });
    await until(() => studio.engine.get(run.id).state === 'succeeded', '重启后应完成原任务');
    assert.equal(posts, 1);
    assert.ok(gets > 0);
    const downloads = studio.artifacts.list(project.id).filter(item => item.runId === run.id);
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].metadata.providerJobId, 'provider-fixture-task');
    const usage = studio.usage(run.id);
    assert.equal(usage.amounts.CNY.unknownCalls, 1);
    assert.doesNotMatch(JSON.stringify(usage), /Signature|ephemeral-contract-key/);

    unknown = true;
    const ambiguous = await studio.sample(profile.id, project.id, true);
    await until(() => studio.engine.get(ambiguous.id).tasks.sample?.state === 'unknown_submission', '断线提交应标记为受理状态未知');
    assert.throws(() => studio.engine.retry(ambiguous.id, 'sample', { acknowledgeUnknown: false, regenerate: false }), /重复计费/);
    assert.equal(posts, 2);

    unknown = false;
    ready = false;
    const cancelled = await studio.sample(profile.id, project.id, true);
    await until(() => !!studio.usage(cancelled.id).calls[0]?.job, '取消前应存在已提交的供应商任务');
    assert.equal(studio.engine.cancel(cancelled.id).state, 'cancelled');
    await until(() => studio.usage(cancelled.id).calls[0]?.state === 'cancelled', '取消应保存本地停止结果');
    assert.equal(posts, 3);
  } finally {
    await studio.close();
    server.close();
    await once(server, 'close');
    await rm(data, { recursive: true, force: true });
  }
});
