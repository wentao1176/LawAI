import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import type { CallRecord, Run, RunEvent } from '../contracts/entities';
import type { Budget } from '../contracts/schemas';
import { amountMicros, now, StudioError } from '../domain/rules';
import type { RepositoryPort } from '../engine/ports';

const migrations = [
  `
    CREATE TABLE records (
      kind TEXT NOT NULL, id TEXT NOT NULL, project_id TEXT, run_id TEXT, body TEXT NOT NULL CHECK(json_valid(body)),
      PRIMARY KEY (kind, id)
    );
    CREATE INDEX records_project ON records(kind, project_id, run_id);
    CREATE TABLE run_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
    );
    CREATE INDEX events_run ON run_events(run_id, sequence);
  `,
  `
    CREATE TABLE service_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), pid INTEGER NOT NULL);
    CREATE INDEX records_run ON records(kind, run_id);
  `
];

export class Repository implements RepositoryPort {
  private readonly db: DatabaseSync;
  private transactionDepth = 0;
  private closed = false;
  private owner = false;
  private readonly updates = new EventEmitter().setMaxListeners(0);

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    try {
      this.transaction(() => {
        const schema = Number(this.db.prepare('PRAGMA user_version').get()?.user_version);
        if (schema > migrations.length) throw new StudioError('database_version', '数据库由更新版本创建，请升级软件', 409);
        for (const [index, sql] of migrations.entries()) {
          if (index < schema) continue;
          this.db.exec(sql);
          this.db.exec(`PRAGMA user_version = ${index + 1}`);
        }
      });
    } catch (error) { this.close(); throw error; }
  }

  claimOwner() {
    this.transaction(() => {
      const existing = this.db.prepare('SELECT pid FROM service_owner WHERE slot = 1').get();
      if (existing) {
        let alive = true;
        try { process.kill(Number(existing.pid), 0); }
        catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
        if (alive) throw new StudioError('database_open', '此数据目录已有后台实例正在运行', 409);
      }
      this.db.prepare('INSERT OR REPLACE INTO service_owner VALUES (1, ?)').run(process.pid);
    });
    this.owner = true;
  }

  transaction<T>(work: () => T): T {
    if (this.transactionDepth) return work();
    this.db.exec('BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally { this.transactionDepth--; }
  }

  get<T>(kind: string, id: string): T | undefined {
    const row = this.db.prepare('SELECT body FROM records WHERE kind = ? AND id = ?').get(kind, id);
    return row ? JSON.parse(String(row.body)) as T : undefined;
  }
  list<T>(kind: string, projectId?: string, runId?: string): T[] {
    const parameters = [kind];
    const filters = ['kind = ?'];
    if (projectId !== undefined) { filters.push('project_id = ?'); parameters.push(projectId); }
    if (runId !== undefined) { filters.push('run_id = ?'); parameters.push(runId); }
    return this.db.prepare(`SELECT body FROM records WHERE ${filters.join(' AND ')} ORDER BY rowid DESC`).all(...parameters)
      .map(row => JSON.parse(String(row.body)) as T);
  }
  save<T extends { id: string }>(kind: string, value: T, projectId?: string, runId?: string): T {
    this.db.prepare(`
      INSERT INTO records (kind, id, project_id, run_id, body) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET project_id = excluded.project_id, run_id = excluded.run_id, body = excluded.body
    `).run(kind, value.id, projectId ?? null, runId ?? null, JSON.stringify(value));
    return value;
  }
  remove(kind: string, id: string) { this.db.prepare('DELETE FROM records WHERE kind = ? AND id = ?').run(kind, id); }
  close() {
    if (this.closed) return;
    if (this.owner) this.db.prepare('DELETE FROM service_owner WHERE slot = 1 AND pid = ?').run(process.pid);
    this.closed = true;
    this.db.close();
    this.updates.removeAllListeners();
  }

  commitRun(run: Run, input: Omit<RunEvent, 'eventId' | 'timestamp' | 'runId' | 'projectId'>): RunEvent {
    const event = this.transaction(() => {
      this.save('run', run, run.projectId);
      const body = { ...input, timestamp: run.updatedAt, runId: run.id, projectId: run.projectId };
      const { lastInsertRowid } = this.db.prepare('INSERT INTO run_events (run_id, body) VALUES (?, ?)').run(run.id, JSON.stringify(body));
      return { ...body, eventId: Number(lastInsertRowid) };
    });
    this.updates.emit(run.id, event);
    return event;
  }
  events(runId: string, after: number, limit = 1000): RunEvent[] {
    return this.db.prepare('SELECT sequence, body FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(runId, after, limit).map(row => ({ ...JSON.parse(String(row.body)), eventId: Number(row.sequence) }) as RunEvent);
  }
  subscribe(runId: string, handler: (event: RunEvent) => void) {
    this.updates.on(runId, handler);
    return () => { this.updates.off(runId, handler); };
  }

  reserve(record: CallRecord, budget: Budget, projectBudget?: Budget) {
    return this.transaction(() => {
      const existing = this.get<CallRecord>('call', record.id);
      if (existing) return existing;
      const records = this.list<CallRecord>('call', record.projectId).filter(item => item.origin === record.origin);
      checkAllowance(record, records.filter(item => item.runId === record.runId), budget);
      if (projectBudget) checkAllowance(record, records, projectBudget);
      return this.save('call', record, record.projectId, record.runId);
    });
  }
}

function checkAllowance(call: CallRecord, records: CallRecord[], budget: Budget) {
  if (records.length >= budget.maxCalls) throw new StudioError('budget_calls', '超过调用次数预算，未提交新请求', 409);
  const videos = records.filter(record => record.capability === 'video');
  if (call.capability === 'video' && (videos.length >= budget.maxVideoJobs
    || videos.reduce((total, item) => total + Math.max(item.requestedSeconds, item.usage?.generatedSeconds ?? 0), call.requestedSeconds) > budget.maxVideoSeconds)) {
    throw new StudioError('budget_video', '超过视频次数或生成秒数预算，未提交新请求', 409);
  }
  if (call.origin === 'mock') return;
  if (call.currency !== budget.currency) throw new StudioError('budget_currency', '模型计价币种与预算币种不同', 409);
  if (call.estimateMicros === undefined && !budget.acceptUnknown) throw new StudioError('budget_unknown', '费用未知，需要确认未知费用并设置次数和时长预算', 409);
  if (budget.maxAmount !== undefined) {
    const known = records.filter(record => record.currency === budget.currency && record.state !== 'rejected').reduce(
      (total, record) => total + (record.usage?.currency === budget.currency ? record.usage.amountMicros ?? record.estimateMicros ?? 0 : record.estimateMicros ?? 0),
      call.estimateMicros ?? 0
    );
    if (known > amountMicros(budget.maxAmount)) throw new StudioError('budget_amount', '超过已知费用预算，未提交新请求', 409);
  }
}

export function newRecord(id: string) {
  const timestamp = now();
  return { id, schemaVersion: 1 as const, createdAt: timestamp, updatedAt: timestamp };
}
