import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ApplicationClient } from '../src/client/application-client';
import { runRequestSchema } from '../src/contracts/schemas';
import { makeStudio } from '../src/server/composition';
import { startHttp } from '../src/server/http';
import { ProjectArchive } from '../src/storage/project-archive';

test('authorizes HTTP, replays SSE after a cursor, and transfers a versioned project without the case source', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'LawAI HTTP '));
  const studio = await makeStudio({ data: directory, resources: resolve('resources') });
  const api = await startHttp(studio);
  const client = new ApplicationClient(api);
  try {
    assert.equal((await fetch(api.origin + '/api/v1/health')).status, 401);
    assert.equal((await fetch(api.origin + '/api/v1/health', { headers: { Origin: 'https://example.com', Authorization: 'Bearer ' + api.token } })).status, 403);
    const project = await client.post<{ id: string }>('/projects', { title: '验收案例', budget: { maxVideoJobs: 2, maxAmount: '4.20' }, enforceProjectBudget: true });
    await client.post(`/projects/${project.id}/case-sources`, {
      text: '整篇私有案例文本 PRIVACY-SOURCE-SENTINEL', anonymized: '脱敏后完成测试。', sourceType: 'paste'
    });
    const script = await client.post<{ id: string; artifactIds: string[] }>(`/projects/${project.id}/scripts`, {
      script: { title: '协议验收', scenes: [{ id: 's1', location: '会客室', action: '核对付款凭证' }] }, approve: true
    });
    const body = runRequestSchema.parse({ mode: 'script_only' });
    const { id } = await client.start(project.id, body, 'http-script');
    assert.equal((await client.start(project.id, body, 'http-script')).id, id);
    const first = studio.repo.events(id, 0, 1)[0].eventId;
    const events: number[] = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      await client.events(id, { after: first, signal: controller.signal, onEvent: event => {
        events.push(event.eventId);
        if (event.state === 'waiting_review') controller.abort();
      } });
    } finally { clearTimeout(timer); }
    assert.ok(events.length > 1 && events.every(event => event > first));
    assert.equal(new Set(events).size, events.length);
    const resource = await client.mediaUrl(script.artifactIds[1]);
    assert.equal((await fetch(resource.split('?')[0])).status, 401);
    const bytes = await fetch(resource, { headers: { Range: 'bytes=0-6' } });
    assert.equal(bytes.status, 206);
    assert.equal((await bytes.arrayBuffer()).byteLength, 7);
    assert.equal((await fetch(resource, { headers: { Range: 'bytes=5000000-' } })).status, 416);
    const exported = await client.post<{ artifacts: { id: string }[] }>(`/projects/${project.id}/exports`, { kind: 'project', includeAssets: false });
    const zip = await fetch(await client.mediaUrl(exported.artifacts[0].id)).then(result => result.arrayBuffer());
    const imported = await client.importProject(new File([zip], '项目.zip', { type: 'application/zip' }));
    const detail = await client.project(imported.id);
    assert.equal(detail.source, null);
    assert.equal(detail.project.enforceProjectBudget, true);
    assert.equal(detail.project.budget.maxVideoJobs, 2);
    assert.equal(detail.project.budget.maxAmount, '4.20');
    assert.ok((await client.scripts(imported.id)).some(item => item.script.title === '协议验收'));
    const invalid = join(directory, 'invalid.zip');
    await writeFile(invalid, 'INVALID');
    await assert.rejects(new ProjectArchive(studio.projects, studio.artifacts).import(invalid), /ZIP/);
    const spec = await client.get<{ openapi: string; paths: Record<string, unknown> }>('/openapi.json');
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/projects/{project}/runs']);
  } finally { await api.close(); await rm(directory, { recursive: true, force: true }); }
});
