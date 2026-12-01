import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { profileSchema, runRequestSchema, scriptSchema, type ProfileInput } from '../src/contracts/schemas';
import { MediaTools } from '../src/media/ffmpeg';
import { createProviderRegistry } from '../src/providers/http-adapters';
import type { ModelContext, ModelRequest } from '../src/providers/protocol';
import { waitForRun } from '../src/server/cli';
import { makeStudio } from '../src/server/composition';

const registry = createProviderRegistry(() => true);
const frame = 'data:image/png;base64,iVBORw==';
const signal = new AbortController().signal;
const textRequest = { type: 'text', system: '输出案例概要', input: { title: '合同纠纷' }, outputSchema: { type: 'object' } } as const;
const videoRequest = { type: 'video', prompt: '窗边的桌面', durationMs: 5000, resolution: '720P',
  aspectRatio: '9:16', audioMode: 'silent_subtitles' } as const;

async function fixture(handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>, run: (base: string) => Promise<void>) {
  const server = createServer(handle).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try { await run('http://127.0.0.1:' + address.port); }
  finally { server.close(); await once(server, 'close'); }
}
async function body(req: IncomingMessage) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function context(baseUrl: string, given: Partial<ProfileInput>): ModelContext {
  return { profile: profileSchema.parse({ name: '本地契约', baseUrl, ...given }), key: 'fixture-only', signal, requestId: 'request' };
}

test('DeepSeek probes the configured model and sends structured Chat Completions requests', async () => {
  const calls: string[] = [];
  await fixture(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-only');
    calls.push(req.url ?? '');
    if (req.method === 'GET') return void res.end(JSON.stringify({ data: [{ id: 'deepseek-flash' }] }));
    const input = await body(req);
    assert.equal(input.model, 'deepseek-flash');
    assert.deepEqual(input.response_format, { type: 'json_object' });
    assert.deepEqual(input.thinking, { type: 'disabled' });
    res.end(JSON.stringify({ choices: [{ message: { content: '{"title":"合同纠纷"}' } }], usage: { prompt_tokens: 12, completion_tokens: 6 } }));
  }, async base => {
    const adapter = registry.get('deepseek');
    const connection = context(base, { capability: 'text', adapterId: 'deepseek', modelId: 'deepseek-flash' });
    assert.equal((await adapter.probe!(connection)).modelListed, true);
    const reply = await adapter.submit(textRequest, connection);
    assert.ok('result' in reply);
    assert.equal(reply.result.usage?.outputTokens, 6);
    assert.equal(JSON.parse(reply.result.text ?? '').title, '合同纠纷');
  });
  assert.deepEqual(calls, ['/models', '/chat/completions']);
});

test('Seedance applies frame and model-specific settings and polls the saved task id', async () => {
  let submissions = 0;
  let state = 'running';
  await fixture(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-only');
    if (req.method === 'POST') {
      submissions++;
      assert.equal(req.url, '/api/v3/contents/generations/tasks');
      const input = await body(req);
      assert.equal(input.model, 'doubao-seedance-2-5-260628');
      assert.equal(input.ratio, 'adaptive');
      assert.equal(input.duration, 5);
      assert.equal(input.resolution, '720p');
      assert.equal(input.generate_audio, false);
      assert.deepEqual(input.content, [{ type: 'text', text: '窗边的桌面' },
        { type: 'image_url', image_url: { url: frame }, role: 'first_frame' }]);
      res.end(JSON.stringify({ id: 'cgt-fixture-video' }));
      return;
    }
    assert.equal(req.url, '/api/v3/contents/generations/tasks/cgt-fixture-video');
    res.end(JSON.stringify({ status: state, content: { video_url: 'https://example.com/clip.mp4?Signature=fixture' },
      duration: 5, usage: { completion_tokens: 20560 },
      error: state === 'failed' ? { code: 'InputImageSensitiveContentDetected.RealHumanFace' } : undefined }));
  }, async base => {
    const adapter = registry.get('ark-seedance');
    const connection = context(base, { capability: 'video', adapterId: 'ark-seedance', modelId: 'doubao-seedance-2-5-260628' });
    await assert.rejects(adapter.submit(videoRequest, connection), /首帧/);
    const reply = await adapter.submit({ ...videoRequest, firstFrame: frame }, connection);
    assert.ok('job' in reply);
    assert.equal(reply.job.providerJobId, 'cgt-fixture-video');
    assert.equal((await adapter.poll!(reply.job, connection)).state, 'running');
    state = 'succeeded';
    const done = await adapter.poll!(reply.job, connection);
    assert.equal(done.state, 'succeeded');
    assert.equal(done.result?.outputs?.[0]?.type, 'url');
    assert.equal(done.result?.usage?.outputTokens, 20560);
    state = 'expired';
    assert.equal((await adapter.poll!(reply.job, connection)).error?.details.code, 'job_expired');
    state = 'failed';
    assert.equal((await adapter.poll!(reply.job, connection)).error?.details.code, 'provider_moderation');
    const fast = { ...connection.profile, modelId: 'doubao-seedance-2-0-fast-260128' };
    assert.deepEqual(registry.describe(fast).resolutions, ['480P', '720P']);
    await assert.rejects(adapter.submit({ ...videoRequest, firstFrame: frame, resolution: '1080P' }, { ...connection, profile: fast }), /分辨率/);
  });
  assert.equal(submissions, 1);
});

test('the workflow hands DeepSeek shots and Seedream keyframes to Seedance and assembles test media', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'LawAI 模型组合夹具 '));
  const png = join(directory, 'synthetic-keyframe.png');
  const mp4 = join(directory, 'synthetic-clip.mp4');
  const modelCalls: string[] = [];
  const jobIds: string[] = [];
  const queried = new Set<string>();
  const shots = [1, 2].map(order => ({ id: `shot-${order}`, sceneId: 's1', order, durationMs: 4000,
    camera: '桌面近景', action: '当事人核对书面材料', visualPrompt: '桌上一叠收据，柔和日光', subtitles: ['核对材料'] }));
  try {
    const media = new MediaTools();
    await Promise.all([media.fixture(png, 'image', 4000, signal), media.fixture(mp4, 'video', 4000, signal)]);
    await fixture(async (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer fixture-only');
      if (req.method === 'GET') {
        const id = req.url?.split('/').at(-1) ?? '';
        assert.ok(jobIds.includes(id));
        queried.add(id);
        res.end(JSON.stringify({ status: 'succeeded', duration: 4, content: { video_url: 'https://example.com/synthetic-clip.mp4' } }));
        return;
      }
      const input = await body(req);
      modelCalls.push(input.model);
      if (req.url === '/chat/completions') {
        assert.equal(input.model, 'deepseek-flash');
        assert.match(input.messages[1].content, /"allowedSeconds":\[4,30\]/);
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ shots }) } }] }));
      } else if (req.url === '/api/v3/images/generations') {
        assert.equal(input.model, 'doubao-seedream-5-5-261028');
        res.end(JSON.stringify({ data: [{ url: 'https://example.com/synthetic-keyframe.png' }] }));
      } else {
        assert.equal(req.url, '/api/v3/contents/generations/tasks');
        assert.equal(input.model, 'doubao-seedance-2-5-260628');
        assert.equal(input.duration, 4);
        assert.equal(input.content[1].role, 'first_frame');
        assert.match(input.content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
        const id = 'cgt-fixture-' + (jobIds.length + 1);
        jobIds.push(id);
        res.end(JSON.stringify({ id }));
      }
    }, async baseUrl => {
      const studio = await makeStudio({ data: directory, resources: resolve('resources'), pollIntervalMs: 30,
        secrets: { async get() { return 'fixture-only'; }, async delete() {} },
        async download(url, path) {
          if (url === 'https://example.com/synthetic-keyframe.png') await copyFile(png, path);
          else {
            assert.equal(url, 'https://example.com/synthetic-clip.mp4');
            await copyFile(mp4, path);
          }
        }
      });
      try {
        studio.catalogue.savePreferences({ allowLocalHttp: true });
        for (const [capability, adapterId, modelId] of [
          ['text', 'deepseek', 'deepseek-flash'],
          ['image', 'ark-seedream', 'doubao-seedream-5-5-261028'],
          ['video', 'ark-seedance', 'doubao-seedance-2-5-260628']
        ]) {
          studio.catalogue.saveProfile(profileSchema.parse({ name: adapterId, capability, adapterId, modelId,
            baseUrl, secretRef: randomUUID(), isDefault: true }));
        }
        const project = studio.projects.create({ title: '模型组合协议夹具', settings: { shotCount: 2, targetDurationMs: 8000, resolution: '480P' } });
        const draft = scriptSchema.parse({ title: '虚构案例',
          scenes: [{ id: 's1', location: '工作室', action: '当事人核对书面材料' }]
        });
        const script = await studio.projects.saveScript(project.id, draft, { source: 'user_import', approved: 'human' });
        const input = runRequestSchema.parse({ mode: 'video_only', source: 'live', scriptId: script.id,
          budget: { acceptUnknown: true, maxVideoJobs: 2, maxVideoSeconds: 8 } });
        const { consentDigest } = studio.prepare(project.id, input);
        const run = studio.start(project.id, { ...input, confirmed: true, consentDigest });
        const done = await waitForRun(studio, run.id, undefined, 25000);
        assert.equal(done.state, 'succeeded');
        assert.deepEqual(queried, new Set(jobIds));
        assert.equal(modelCalls.filter(id => id === 'deepseek-flash').length, 1);
        assert.equal(modelCalls.filter(id => id === 'doubao-seedream-5-5-261028').length, 2);
        assert.equal(jobIds.length, 2);
        const { finalId, clipCount } = studio.result(done) as { finalId: string; clipCount: number };
        assert.equal(clipCount, 2);
        const result = await media.probe(studio.artifacts.path(studio.artifact(finalId)));
        assert.equal(result.codec, 'h264');
        assert.equal(result.durationMs, 8000);
      } finally { await studio.close(); }
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('BytePlus Seedance sends text-only generation without a fake frame', async () => {
  await fixture(async (req, res) => {
    assert.equal(req.url, '/api/v3/contents/generations/tasks');
    const input = await body(req);
    assert.equal(input.model, 'dreamina-seedance-2-0-260128');
    assert.equal(input.ratio, '9:16');
    assert.equal(input.generate_audio, true);
    assert.deepEqual(input.content, [{ type: 'text', text: '窗边的桌面' }]);
    res.end(JSON.stringify({ id: 'cgt-byteplus' }));
  }, async base => {
    const adapter = registry.get('byteplus-seedance');
    const connection = context(base, { capability: 'video', adapterId: 'byteplus-seedance', modelId: 'dreamina-seedance-2-0-260128',
      parameters: { videoInput: 'text' } });
    const request: ModelRequest = { ...videoRequest, audioMode: 'native_video_audio' };
    assert.equal(registry.describe(connection.profile).videoInput, 'text');
    assert.ok('job' in await adapter.submit(request, connection));
  });
});

test('Ark Seedream sends references and parses an image generation response', async () => {
  await fixture(async (req, res) => {
    assert.equal(req.url, '/api/v3/images/generations');
    const input = await body(req);
    assert.equal(input.model, 'doubao-seedream-5-5-261028');
    assert.equal(input.image, frame);
    assert.match(input.prompt, /9:16/);
    assert.equal(input.response_format, 'url');
    res.end(JSON.stringify({ data: [{ url: 'https://example.com/image.png' }], usage: { generated_images: 1 } }));
  }, async base => {
    const adapter = registry.get('ark-seedream');
    const connection = context(base, { capability: 'image', adapterId: 'ark-seedream', modelId: 'doubao-seedream-5-5-261028' });
    const reply = await adapter.submit({ type: 'image', prompt: '人物参考图', width: 720, height: 1280, referenceImages: [frame] }, connection);
    assert.ok('result' in reply);
    assert.equal(reply.result.usage?.images, 1);
    assert.equal(reply.result.outputs?.[0]?.kind, 'image');
  });
});
