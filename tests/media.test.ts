import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { settingsSchema, shotSchema } from '../src/contracts/schemas';
import { MediaTools, nodeRunner } from '../src/media/ffmpeg';
import { sniff } from '../src/storage/artifacts';

test('normalizes two clips in a Chinese path and writes playable H.264 with timed Chinese subtitles', async () => {
  const directory = await mkdtemp(join(tmpdir(), '法学 短剧 '));
  const tools = new MediaTools();
  const signal = new AbortController().signal;
  const clips = [];
  try {
    for (const order of [1, 2]) {
      const path = join(directory, `镜头 ${order}.mp4`);
      await tools.fixture(path, 'video', 1000, signal);
      clips.push({ path, shot: shotSchema.parse({ id: 'shot-' + order, sceneId: 'scene', order,
        durationMs: 1000, camera: '近景', action: '交谈', visualPrompt: '街道', subtitles: [`受理镜头 ${order}`] }) });
    }
    const bad = join(directory, '损坏.mp4');
    await writeFile(bad, '<html>not video</html>');
    await assert.rejects(sniff(bad, 'video'), /MP4/);
    await assert.rejects(tools.probe(bad), /输入媒体容器或视频流已损坏/);
    const target = join(directory, '成片.mp4');
    const result = await tools.compose(directory, clips, target, settingsSchema.parse({ resolution: '480P' }), true, signal);
    assert.equal(result.info.codec, 'h264');
    assert.equal(result.info.audio, false);
    assert.equal(result.info.pixelFormat, 'yuv420p');
    assert.equal(result.info.durationMs, 2000);
    assert.match(await readFile(result.subtitlePath, 'utf8'), /00:00:01,000 --> 00:00:02,000[\s\S]+受理镜头 2/);
    assert.equal(await sniff(target, 'video'), 'video/mp4');
  } finally { await rm(directory, { force: true, recursive: true }); }
});

test('FFmpeg process runner neither inherits model keys nor the local API token', async () => {
  const prior = process.env.LAWAI_TEXT_API_KEY;
  const token = process.env.LAWAI_SERVER_TOKEN;
  process.env.LAWAI_TEXT_API_KEY = 'test-only';
  process.env.LAWAI_SERVER_TOKEN = 'test-only';
  try {
    const result = await nodeRunner.execute(process.execPath, ['-p', 'Boolean(process.env.LAWAI_TEXT_API_KEY || process.env.LAWAI_SERVER_TOKEN)'],
      { signal: new AbortController().signal, timeoutMs: 5000 });
    assert.equal(result.stdout.trim(), 'false');
  } finally {
    if (prior === undefined) delete process.env.LAWAI_TEXT_API_KEY;
    else process.env.LAWAI_TEXT_API_KEY = prior;
    if (token === undefined) delete process.env.LAWAI_SERVER_TOKEN;
    else process.env.LAWAI_SERVER_TOKEN = token;
  }
});
