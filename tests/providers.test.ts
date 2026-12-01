import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createProviderRegistry } from '../src/providers/http-adapters';
import { profileSchema } from '../src/contracts/schemas';
import { safeDownloadUrl } from '../src/storage/network-media';
import { StudioError } from '../src/domain/rules';

async function fixture(server: Server, action: (base: string) => Promise<void>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address();
  assert.ok(bound && typeof bound !== 'string');
  try { await action(`http://127.0.0.1:${bound.port}`); }
  finally { server.close(); await once(server, 'close'); }
}
const signal = new AbortController().signal;
const registry = createProviderRegistry(() => true);

test('Wan 2.7 submits a first-frame data URI and polls the returned task ID', async () => {
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer contract-key');
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') {
      assert.equal(req.url, '/api/v1/services/aigc/video-generation/video-synthesis');
      assert.equal(req.headers['x-dashscope-async'], 'enable');
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      assert.deepEqual(parsed.input.media, [{ type: 'first_frame', url: 'data:image/png;base64,iVBORw==' }]);
      assert.equal(parsed.parameters.duration, 5);
      assert.equal(parsed.parameters.ratio, undefined);
      res.end(JSON.stringify({ output: { task_id: 'wan-job-1', task_status: 'PENDING' } }));
      return;
    }
    assert.equal(req.url, '/api/v1/tasks/wan-job-1');
    res.end(JSON.stringify({ output: { task_status: 'SUCCEEDED', video_url: 'https://example.com/clip.mp4?Signature=fixture' }, usage: { duration: 5 } }));
  });
  await fixture(server, async base => {
    const adapter = registry.get('dashscope-wan-i2v');
    const context = { profile: profileSchema.parse({ name: 'Wan', capability: 'video', adapterId: 'dashscope-wan-i2v', modelId: 'wan2.7-i2v-2026-04-25', baseUrl: base }), key: 'contract-key', signal, requestId: 'req' };
    const submission = await adapter.submit({ type: 'video', prompt: '街景', firstFrame: 'data:image/png;base64,iVBORw==', durationMs: 5000, resolution: '720P', aspectRatio: '9:16', audioMode: 'silent_subtitles' }, context);
    assert.ok('job' in submission);
    assert.equal(submission.job.providerJobId, 'wan-job-1');
    const result = await adapter.poll!(submission.job, context);
    assert.equal(result.state, 'succeeded');
    assert.equal(result.result?.usage?.generatedSeconds, 5);
  });
});

test('provider errors classify authentication, rate limits and moderation without echoing input', async () => {
  let status = 401;
  await fixture(createServer((_req, res) => {
    res.statusCode = status;
    res.setHeader('retry-after', '3');
    res.end(JSON.stringify({ error: { code: status === 400 ? 'DataInspectionFailed' : 'ApiError', message: 'contract-key full case https://example.com/?Signature=do-not-log' } }));
  }), async base => {
    const context = { profile: profileSchema.parse({ name: 'Text', capability: 'text', adapterId: 'chat-completions', modelId: 'custom', baseUrl: base }), key: 'contract-key', signal, requestId: 'req' };
    const adapter = registry.get('chat-completions');
    for (const [http, code] of [[401, 'provider_auth'], [403, 'provider_auth'], [429, 'provider_rate_limit'], [400, 'provider_moderation']] as const) {
      status = http;
      await assert.rejects(adapter.submit({ type: 'text', system: 'JSON', input: {}, outputSchema: {} }, context), (error: unknown) => {
        assert.ok(error instanceof StudioError);
        assert.equal(error.details.code, code);
        assert.doesNotMatch(JSON.stringify(error.details), /contract-key|full case|Signature/);
        if (http === 429) assert.equal(error.retryAfterMs, 3000);
        return true;
      });
    }
  });
});

test('rejects loopback, credentials and non-HTTPS for remote media', () => {
  for (const url of ['https://127.0.0.1/a', 'https://[::ffff:127.0.0.1]/a', 'https://u:p@example.com/a', 'http://example.com/a', 'file:///a.mp4']) {
    assert.throws(() => safeDownloadUrl(url), /下载/);
  }
  assert.equal(safeDownloadUrl('https://example.com/a').hostname, 'example.com');
});

test('reads successful Chat Completions, Qwen image JSON and image task polling', async () => {
  await fixture(createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    let input = '';
    for await (const chunk of req) input += chunk;
    if (req.url === '/v1/chat/completions') {
      const body = JSON.parse(input);
      assert.equal(body.model, 'configurable-model-id');
      assert.equal(body.messages[0].role, 'system');
      res.end(JSON.stringify({ choices: [{ message: { content: '{"summary":"案例摘要"}' } }], usage: { prompt_tokens: 17, completion_tokens: 5 } }));
      return;
    }
    if (req.url === '/api/v1/services/aigc/image-generation/generation') {
      assert.equal(req.headers['x-dashscope-async'], 'enable');
      const body = JSON.parse(input);
      assert.equal(body.parameters.size, '720*720');
      assert.deepEqual(body.input.messages[0].content, [{ image: 'data:image/png;base64,AA==' }, { text: '校验' }]);
      res.end(JSON.stringify({ output: { task_id: 'image-123', task_status: 'PENDING' } }));
      return;
    }
    assert.ok(req.url === '/api/v1/tasks/image-123' || req.url === '/api/v1/services/aigc/multimodal-generation/generation');
    res.end(JSON.stringify({ output: { task_status: 'SUCCEEDED', choices: [{ message: { content: [{ image: 'https://example.com/image.png?Signature=fixture' }] } }] },
      usage: { output_image_count: 1 } }));
  }), async base => {
    const context = { key: 'fixture', requestId: 'test', signal };
    const text = await registry.get('chat-completions').submit(
      { type: 'text', system: '输出结构化摘要', input: { example: '合同履行' }, outputSchema: { type: 'object' } },
      { ...context, profile: profileSchema.parse({ name: 'text', modelId: 'configurable-model-id', baseUrl: base, capability: 'text', adapterId: 'chat-completions' }) });
    assert.ok('result' in text);
    assert.equal(text.result.usage?.inputTokens, 17);
    assert.equal(JSON.parse(text.result.text ?? '').summary, '案例摘要');
    const adapter = registry.get('dashscope-qwen-image');
    const request = { type: 'image' as const, prompt: '校验', width: 720, height: 720, referenceImages: ['data:image/png;base64,AA=='] };
    const image = profileSchema.parse({ name: 'image', modelId: 'qwen-image-3.0', baseUrl: base, capability: 'image', adapterId: 'dashscope-qwen-image' });
    const job = await adapter.submit(request, { ...context, profile: image });
    assert.ok('job' in job);
    assert.equal((await adapter.poll!(job.job, { ...context, profile: image })).result?.usage?.images, 1);
    const inline = await adapter.submit(request, { ...context, profile: { ...image, parameters: { asyncImage: false } } });
    assert.ok('result' in inline);
    assert.equal(inline.result.outputs?.[0].type, 'url');
  });
});
