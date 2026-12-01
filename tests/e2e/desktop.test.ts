import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { _electron as electron, expect } from '@playwright/test';
import { ApplicationClient } from '../../src/client/application-client';

test('Windows workbench persists models, drives real workflow states and plays the exported offline composition', { timeout: 120000 }, async () => {
  const data = await mkdtemp(join(tmpdir(), 'LawAI 桌面验收 '));
  const env = { ...process.env, LAWAI_DATA_DIR: data, LAWAI_HIDE_WINDOW: '1' };
  const packaged = process.env.LAWAI_E2E_EXE;
  const launch = () => electron.launch({ executablePath: packaged, args: packaged ? [] : [resolve('.')], env, timeout: 25000 });
  let app = await launch();
  const capture = async (path: string | undefined) => {
    if (!path) return;
    const snapshot = app.evaluate(async ({ BrowserWindow }) => {
      const surface = await BrowserWindow.getAllWindows()[0].webContents.capturePage(undefined, { stayHidden: true, stayAwake: true });
      return surface.toPNG().toString('base64');
    });
    const png = await Promise.race([snapshot.catch(() => undefined), delay(4000, undefined, { ref: false })]);
    if (!png) return;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.from(png, 'base64'));
  };
  try {
    let page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: '项目库' })).toBeVisible();
    await page.getByRole('button', { name: '模型中心' }).click();
    await page.getByRole('button', { name: '新增模型' }).click();
    await page.getByLabel('模型适配器').selectOption('deepseek');
    await expect(page.getByLabel('Base URL')).toHaveValue('https://api.deepseek.com');
    await expect(page.getByLabel('Model ID')).toHaveValue('deepseek-flash');
    await page.getByLabel('配置名称').fill('验收文本模型');
    await page.getByLabel('Model ID').fill('test-model');
    const sentinel = 'desktop-test-vault-sentinel-83270';
    await page.getByLabel('API Key').fill(sentinel);
    await page.getByRole('button', { name: '保存模型' }).click();
    await expect(page.getByText('验收文本模型')).toBeVisible();
    for (const profile of [
      { id: 'ark-seedream', name: '验收图像模型', url: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seedream-5-5-261028' },
      { id: 'byteplus-seedance', name: '验收视频模型', url: 'https://ark.ap-southeast.bytepluses.com/api/v3', model: 'dreamina-seedance-2-5-260628' }
    ]) {
      await page.getByRole('button', { name: '新增模型' }).click();
      await page.getByLabel('模型适配器').selectOption(profile.id);
      await page.getByLabel('配置名称').fill(profile.name);
      await expect(page.getByLabel('Base URL')).toHaveValue(profile.url);
      await expect(page.getByLabel('Model ID')).toHaveValue(profile.model);
      if (profile.id === 'byteplus-seedance') await page.getByLabel('视频输入').selectOption('text');
      await page.getByLabel('API Key').fill(sentinel + '-' + profile.id);
      await page.getByRole('button', { name: '保存模型' }).click();
      await expect(page.getByText(profile.name)).toBeVisible();
    }
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await capture(process.env.LAWAI_E2E_MODELS_SCREENSHOT);
    const vault = join(data, 'studio-data', 'secrets');
    const secrets = await readdir(vault);
    assert.equal(secrets.length, 3);
    for (const secret of secrets) assert.ok(!(await readFile(join(vault, secret))).includes(sentinel));
    await page.getByRole('button', { name: '项目库' }).click();
    await page.getByRole('button', { name: '创建示例项目' }).click();
    await expect(page.getByRole('heading', { name: '案例与策略' })).toBeVisible();
    await page.getByRole('button', { name: '工作流', exact: true }).click();
    await page.getByRole('button', { name: '创建运行' }).click();
    await page.getByRole('button', { name: '启动模拟运行' }).click();
    await expect(page.getByRole('button', { name: '通过审核' })).toBeVisible({ timeout: 35000 });
    await page.getByRole('button', { name: '通过审核' }).click();
    await expect(page.getByText('成片已通过技术检查')).toBeVisible({ timeout: 50000 });
    await page.getByRole('button', { name: '视频阶段' }).click();
    await expect(page.getByRole('button', { name: '视频阶段' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '节点列表' }).click();
    const finalCheck = page.getByRole('button', { name: /成片技术检查/ });
    await finalCheck.click();
    await expect(finalCheck).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('heading', { name: '成片技术检查' })).toBeVisible();
    await capture(process.env.LAWAI_E2E_WORKFLOW_SCREENSHOT);
    await page.getByRole('button', { name: '流程图' }).click();
    await expect(page.locator('.react-flow')).toBeVisible();
    await page.getByRole('button', { name: '查看成片' }).click();
    const video = page.locator('video');
    await expect(video).toBeVisible();
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).readyState), { timeout: 20000 }).toBeGreaterThan(1);
    await video.evaluate(element => (element as HTMLVideoElement).play());
    await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
    await expect(page.getByText('模拟测试成片')).toBeVisible();
    await capture(process.env.LAWAI_E2E_SCREENSHOT);
    const security = await page.evaluate(() => ({
      ...window.studio?.security(),
      node: typeof (window as unknown as { require?: unknown }).require
    }));
    assert.deepEqual(security, { isolated: true, sandboxed: true, node: 'undefined' });
    await app.close();
    for (const name of ['database.sqlite', 'database.sqlite-wal']) {
      const database = await readFile(join(data, 'studio-data', name)).catch(() => Buffer.alloc(0));
      assert.ok(!database.includes(sentinel));
    }
    app = await launch();
    page = await app.firstWindow();
    await expect(page.getByText('虚构合同纠纷示例')).toBeVisible();
    await page.getByRole('button', { name: '模型中心' }).click();
    await expect(page.getByText('验收文本模型')).toBeVisible();
    await expect(page.getByText('验收图像模型')).toBeVisible();
    await expect(page.getByText('验收视频模型')).toBeVisible();
    let authorization: string | undefined;
    const server = createServer((request, response) => {
      assert.equal(request.url, '/v1/models');
      authorization = request.headers.authorization;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const api = new ApplicationClient(await page.evaluate(() => window.studio!.connection()));
      const config = (await api.models()).find(model => model.name === '验收文本模型');
      assert.ok(config);
      const seedance = (await api.models()).find(model => model.name === '验收视频模型');
      assert.equal(seedance?.parameters.videoInput, 'text');
      await api.patch('/settings', { allowLocalHttp: true });
      await api.patch(`/model-profiles/${config.id}`, { baseUrl: 'http://127.0.0.1:' + address.port + '/v1' });
      const evidence = await api.post<{ modelListed: boolean }>(`/model-profiles/${config.id}/test`);
      assert.equal(evidence.modelListed, true);
      assert.equal(authorization, 'Bearer ' + sentinel);
    } finally { server.close(); await once(server, 'close'); }
  } catch (error) {
    const page = app.windows()[0];
    if (page && !page.isClosed()) console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2500));
    throw error;
  } finally {
    await app.close().catch(() => {});
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
