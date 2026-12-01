import { randomUUID } from 'node:crypto';
import { uuid } from '../contracts/schemas';
import { describeError } from '../domain/rules';
import { makeStudio } from '../server/composition';
import { startHttp } from '../server/http';
import type { SecretStore } from '../engine/ports';

interface ParentPort {
  on(event: 'message', listener: (event: { data: WorkerMessage }) => void): void;
  postMessage(message: unknown): void;
}
type WorkerMessage =
  | { type: 'start'; dataDirectory: string; ui: string; resources: string }
  | { type: 'vault-response'; id: string; value?: string; error?: boolean }
  | { type: 'file-request'; id: string; kind: 'artifact' | 'project'; target: string }
  | { type: 'stop' };
const parent = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;
if (!parent) throw new Error('Desktop worker must start with an Electron parent port');
let current: Awaited<ReturnType<typeof startHttp>> | undefined;
let studio: Awaited<ReturnType<typeof makeStudio>> | undefined;
const replies = new Map<string, { resolve: (value?: string) => void; reject: (error: Error) => void }>();
const vault = (operation: 'get' | 'delete', secretRef: string) => new Promise<string | undefined>((resolve, reject) => {
  const id = randomUUID();
  const timer = setTimeout(() => { replies.delete(id); reject(new Error('系统密钥存储访问超时')); }, 10000);
  replies.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
  parent.postMessage({ type: 'vault-request', id, operation, secretRef });
});
const secrets: SecretStore = { get: ref => vault('get', ref), async delete(ref) { await vault('delete', ref); } };
async function receive(message: WorkerMessage) {
  if (message.type === 'start') {
    studio = await makeStudio({ data: message.dataDirectory, resources: message.resources, secrets });
    current = await startHttp(studio, { ui: message.ui });
    parent!.postMessage({ type: 'ready', origin: current.origin, token: current.token });
  } else if (message.type === 'vault-response') {
    const reply = replies.get(message.id);
    replies.delete(message.id);
    if (message.error) reply?.reject(new Error('系统密钥不可用'));
    else reply?.resolve(message.value);
  } else if (message.type === 'stop') {
    if (current) await current.close();
    else await studio?.close();
    parent!.postMessage({ type: 'stopped' });
    process.exit(0);
  } else if (message.type === 'file-request') {
    try {
      if (!studio) throw new Error('服务未启动');
      const target = uuid.parse(message.target);
      const path = message.kind === 'artifact' ? studio.artifacts.path(studio.artifact(target)) :
        studio.artifacts.root(studio.projects.get(target).id);
      parent!.postMessage({ type: 'file-response', id: message.id, path });
    } catch { parent!.postMessage({ type: 'file-response', id: message.id, error: true }); }
  }
}
parent.on('message', event => {
  void receive(event.data).catch(error => parent.postMessage({ type: 'fatal', message: describeError(error).message }));
});
