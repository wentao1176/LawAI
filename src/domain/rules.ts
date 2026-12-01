import type { Failure, TaskState } from '../contracts/entities';
import type { Script, Workflow, WorkflowNode } from '../contracts/schemas';

export class StudioError extends Error {
  readonly details: Failure;
  readonly retryAfterMs?: number;
  constructor(code: string, message: string, status = 400, retryable = false, providerCode?: string, retryAfterMs?: number) {
    super(message);
    this.details = { code, message, status, retryable, providerCode };
    this.retryAfterMs = retryAfterMs;
  }
}
export const now = () => new Date().toISOString();
export const amountMicros = (value: string) => {
  const [integer, fraction = ''] = value.split('.');
  return Number(integer) * 1_000_000 + Number(fraction.padEnd(6, '0'));
};
export function redactCase(value: string) {
  return value
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '[身份证号已隐藏]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号已隐藏]')
    .replace(/(?<!\d)\d{16,19}(?!\d)/g, '[号码已隐藏]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[邮箱已隐藏]')
    .replace(/(姓名|原告|被告|当事人)([：:]\s*)[\p{Script=Han}·]{2,12}(?=[，。；、\s]|$)/gu, '$1$2[姓名已隐藏]')
    .replace(/(地址|住址|住所)([：:]\s*)[^，。；\r\n]{4,100}/g, '$1$2[地址已隐藏]');
}
export function scrubText(value: string) {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, match => {
      try {
        const url = new URL(match);
        return url.search || url.username || url.password ? '[链接已隐藏]' : match;
      } catch { return '[链接已隐藏]'; }
    })
    .replace(/data:[^\s"']+;base64,[\w+/=]+/gi, '[媒体数据]')
    .replace(/\bBearer\s+[\w.\-+/=]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:sk|rk|pk)-(?:proj-)?[\w-]{8,}\b/g, '[密钥已隐藏]')
    .replace(/(api[_ -]?key|authorization|secret|signature|token)(\s*["']?\s*[:=]\s*["']?)\S+/gi, '$1$2[已隐藏]');
}
export function sanitize<T>(value: T, secret?: string): T {
  if (typeof value === 'string') return scrubText(secret ? value.replaceAll(secret, '[密钥已隐藏]') : value) as T;
  if (Array.isArray(value)) return value.map(entry => sanitize(entry, secret)) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !/^(authorization|apiKey|secret|providerUrl)$/i.test(key)).map(
      ([key, entry]) => [key, sanitize(entry, secret)])) as T;
  }
  return value;
}
export function describeError(error: unknown): Failure {
  if (error instanceof StudioError) return sanitize(error.details);
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return { code: 'interrupted', message: '操作已中断或超时', status: 409, retryable: true };
  }
  return { code: 'internal', message: '后台操作失败，检查存储权限、磁盘空间及任务诊断。', status: 500, retryable: false };
}

export function sortWorkflow(workflow: Workflow): WorkflowNode[] {
  const nodes = new Map(workflow.nodes.map(node => [node.id, node]));
  if (nodes.size !== workflow.nodes.length) throw new StudioError('invalid_workflow', '工作流节点 ID 重复');
  const visiting = new Set<string>();
  const done = new Set<string>();
  const sorted: WorkflowNode[] = [];
  function visit(id: string) {
    const node = nodes.get(id);
    if (!node) throw new StudioError('missing_node', '工作流依赖不存在：' + id);
    if (visiting.has(id)) throw new StudioError('workflow_cycle', '工作流存在循环：' + id);
    if (done.has(id)) return;
    visiting.add(id);
    for (const dependency of node.dependsOn) visit(dependency);
    for (const input of [...Object.values(node.inputs), node.forEach]) {
      if (!input?.startsWith('$nodes.')) continue;
      const reference = input.slice(7).split('.')[0];
      if (!node.dependsOn.includes(reference)) throw new StudioError('missing_dependency', `节点 ${id} 必须声明依赖 ${reference}`);
    }
    visiting.delete(id);
    done.add(id);
    sorted.push(node);
  }
  for (const node of workflow.nodes) visit(node.id);
  return sorted;
}

const transitions: Record<TaskState, TaskState[]> = {
  pending: ['running', 'skipped', 'cancelled', 'stale'],
  running: ['waiting_provider', 'waiting_review', 'succeeded', 'failed', 'cancelled', 'unknown_submission', 'pending', 'skipped'],
  waiting_provider: ['running', 'succeeded', 'failed', 'cancelled', 'unknown_submission', 'pending'],
  waiting_review: ['succeeded', 'failed', 'pending', 'cancelled', 'stale'],
  succeeded: ['stale', 'pending'],
  failed: ['pending', 'skipped', 'cancelled', 'stale'],
  skipped: ['pending', 'stale'],
  stale: ['pending', 'running', 'cancelled', 'skipped'],
  cancelled: [],
  unknown_submission: ['pending', 'skipped', 'cancelled', 'stale']
};
export function assertTransition(from: TaskState, to: TaskState) {
  if (from !== to && !transitions[from].includes(to)) {
    throw new StudioError('invalid_transition', `节点不能从 ${from} 进入 ${to}`, 409);
  }
}
export function scriptMarkdown(script: Script) {
  const names = new Map(script.characters.map(character => [character.id, character.name]));
  return [
    `# ${script.title}`, '', `审核状态：${({ draft: '草稿', approved: '已审核', changes_requested: '需修订' })[script.reviewStatus]}`, '',
    '## 人物', '', ...script.characters.map(c => `- **${c.name}**（${c.role}）${[c.description, c.appearance, c.costume].filter(Boolean).join('，')}`), '',
    ...script.scenes.flatMap((scene, index) => [
      `## ${index + 1}. ${scene.location} ${scene.timeOfDay}`.trimEnd(), '', scene.action, '',
      ...scene.dialogue.map(dialogue => `- **${names.get(dialogue.speakerId) ?? '旁白'}**：${dialogue.text}`), '',
      ...(scene.factRefs.length ? [`案例事实引用：${scene.factRefs.join('、')}`] : []),
      ...(scene.dramatizedElements.length ? [`虚构改编：${scene.dramatizedElements.join('；')}`] : []), ''
    ]),
    ...(script.factMappings.length ? ['## 改编与事实映射', '', ...script.factMappings.map(item =>
      `- ${item.factId}（${item.fictional ? '虚构改编' : '案例事实'}）：${item.portrayal}`), ''] : [])
  ].join('\n');
}
