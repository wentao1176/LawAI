import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, session, shell, utilityProcess, type IpcMainInvokeEvent, type UtilityProcess } from 'electron';
import type { Connection } from '../client/application-client';

const identifier = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
app.setName('LegalDrama Studio');
if (process.env.LAWAI_DATA_DIR) {
  const directory = resolve(process.env.LAWAI_DATA_DIR);
  mkdirSync(directory, { recursive: true });
  app.setPath('userData', directory);
}
const dataDirectory = join(app.getPath('userData'), 'studio-data');
const vaultDirectory = join(dataDirectory, 'secrets');
const fileReplies = new Map<string, (path?: string) => void>();
let worker: UtilityProcess | undefined;
let window: BrowserWindow | undefined;
let connection: Connection | undefined;
let quitting = false;
let exited = false;

function id(value: unknown) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new Error('无效标识符');
  return value;
}
function encryptionAvailable() {
  if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('系统密钥加密不可用，请检查 Windows 用户账户与系统密钥服务');
  }
}
const vaultPath = (ref: string) => join(vaultDirectory, id(ref) + '.key');
async function readKey(ref: string) {
  const path = vaultPath(ref);
  const encrypted = await readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!encrypted) return undefined;
  encryptionAvailable();
  return safeStorage.decryptString(encrypted);
}
async function storeKey(raw: unknown) {
  if (typeof raw !== 'string' || raw.length > 2048 || raw.trim().length < 4 || /[\r\n\u0000]/.test(raw)) throw new Error('API Key 格式无效');
  encryptionAvailable();
  const key = raw.trim();
  const secretRef = randomUUID();
  await mkdir(vaultDirectory, { recursive: true, mode: 0o700 });
  await writeFile(vaultPath(secretRef), safeStorage.encryptString(key), { flag: 'wx', mode: 0o600 });
  return { secretRef, lastFour: key.slice(-Math.min(4, Math.floor(key.length / 2))) };
}
function check(event: IpcMainInvokeEvent) {
  const frame = event.senderFrame;
  if (!connection || !window || event.sender !== window.webContents || !frame || frame.parent || new URL(frame.url).origin !== connection.origin) {
    throw new Error('桌面操作来源无效');
  }
}
function handler<T>(name: string, action: (value?: unknown) => Promise<T> | T) {
  ipcMain.handle('studio:' + name, (event, value: unknown) => { check(event); return action(value); });
}
function resolveFile(kind: 'artifact' | 'project', raw: unknown) {
  const target = id(raw);
  return new Promise<string>((resolvePath, reject) => {
    const requestId = randomUUID();
    const timer = setTimeout(() => { fileReplies.delete(requestId); reject(new Error('后台未返回素材位置')); }, 5000);
    fileReplies.set(requestId, path => {
      clearTimeout(timer);
      if (path) resolvePath(path); else reject(new Error('找不到请求的项目目录或素材'));
    });
    worker?.postMessage({ type: 'file-request', id: requestId, kind, target });
  });
}
function installIpc() {
  handler('connection', () => connection);
  handler('save-key', storeKey);
  handler('discard-key', value => rm(vaultPath(id(value)), { force: true }));
  handler('directory', async () => {
    const result = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handler('reveal-project', async value => {
    const path = await resolveFile('project', value);
    await mkdir(path, { recursive: true });
    const error = await shell.openPath(path);
    if (error) throw new Error('无法打开项目目录');
  });
  handler('open-artifact', async value => {
    const path = await resolveFile('artifact', value);
    if (!/\.(?:mp4|png|jpe?g|webp|bmp|srt|vtt|md|json|mp3|wav)$/i.test(path)) {
      throw new Error('请先下载此类型素材再选择打开方式');
    }
    const error = await shell.openPath(path);
    if (error) throw new Error('Windows 未能打开此素材');
  });
}
function backend() {
  return new Promise<Connection>((resolveConnection, reject) => {
    const timeout = setTimeout(() => reject(new Error('后台启动超时')), 25000);
    const resources = app.isPackaged ? join(process.resourcesPath, 'studio-resources') : join(app.getAppPath(), 'resources');
    const child = utilityProcess.fork(join(__dirname, 'worker.cjs'), [], { serviceName: 'LegalDrama Studio Backend', stdio: 'pipe' });
    worker = child;
    child.stderr?.on('data', () => {});
    child.stdout?.on('data', () => {});
    child.on('message', (message: {
      type: string; origin?: string; token?: string; id?: string; operation?: string; secretRef?: string; path?: string; message?: string; error?: boolean;
    }) => {
      if (message.type === 'ready' && message.origin && message.token) {
        clearTimeout(timeout);
        resolveConnection({ origin: message.origin, token: message.token });
      } else if (message.type === 'vault-request' && message.id && message.secretRef) {
        const operation = message.operation === 'get' ? readKey(message.secretRef) :
          message.operation === 'delete' ? rm(vaultPath(message.secretRef), { force: true }) : Promise.reject();
        void operation.then(value => child.postMessage({ type: 'vault-response', id: message.id, value }),
          () => child.postMessage({ type: 'vault-response', id: message.id, error: true }));
      } else if (message.type === 'file-response' && message.id) {
        const reply = fileReplies.get(message.id);
        fileReplies.delete(message.id);
        reply?.(message.error ? undefined : message.path);
      } else if (message.type === 'fatal') {
        clearTimeout(timeout);
        if (!connection) reject(new Error(message.message ?? '后台启动失败'));
        else if (!quitting) dialog.showErrorBox('后台错误', message.message ?? '后台发生错误');
      }
    });
    child.once('exit', () => {
      clearTimeout(timeout);
      exited = true;
      if (!connection) reject(new Error('后台进程提前退出'));
      if (quitting) app.quit();
      else if (connection) dialog.showErrorBox('后台已断开', '请关闭并重新启动软件。已保存的任务将尝试恢复。');
    });
    child.once('spawn', () => child.postMessage({ type: 'start', dataDirectory, ui: join(__dirname, 'ui'), resources }));
  });
}
async function launch() {
  connection = await backend();
  installIpc();
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  window = new BrowserWindow({
    width: 1510, height: 960, minWidth: 920, minHeight: 680, show: false, backgroundColor: '#f3f4f5',
    title: 'LegalDrama Studio · 法律短剧工作台',
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, webSecurity: true, spellcheck: false }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.on('ready-to-show', () => { if (process.env.LAWAI_HIDE_WINDOW !== '1') window?.show(); });
  await window.loadURL(connection.origin + '/');
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (window?.isMinimized()) window.restore(); window?.focus(); });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', event => {
    if (!worker || exited) return;
    event.preventDefault();
    if (!quitting) {
      quitting = true;
      worker.postMessage({ type: 'stop' });
      setTimeout(() => worker?.kill(), 8000).unref();
    }
  });
  void app.whenReady().then(launch).catch(error => {
    dialog.showErrorBox('LegalDrama Studio 启动失败', error instanceof Error ? error.message : '本地后台不可用');
    app.quit();
  });
}
