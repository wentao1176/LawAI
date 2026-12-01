import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import type { CallRecord, Run } from '../src/contracts/entities';
import { budgetSchema } from '../src/contracts/schemas';
import { Repository } from '../src/storage/repository';

test('reservations survive restart and competing reservations stop at the cap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lawai 测试 '));
  const file = join(directory, 'database.sqlite');
  let repo = new Repository(file);
  try {
    const record: CallRecord = {
      schemaVersion: 1, id: 'call-1', projectId: 'p', runId: 'r', nodeId: 'video', attemptId: 'a', profileId: 'model',
      profileRevision: 1, capability: 'video', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      state: 'reserved', origin: 'real_provider', requestedSeconds: 5, currency: 'CNY', estimateMicros: 1_000_000
    };
    const budget = budgetSchema.parse({ maxVideoJobs: 1, maxVideoSeconds: 5, maxAmount: '2' });
    repo.reserve(record, budget);
    assert.throws(() => repo.reserve({ ...record, id: 'call-2' }, budget), /预算/);
    repo.save('call', { ...record, state: 'submitted', job: { providerJobId: 'task-7', submittedAt: record.createdAt } }, 'p', 'r');
    repo.close();
    repo = new Repository(file);
    assert.equal(repo.get<CallRecord>('call', 'call-1')?.job?.providerJobId, 'task-7');
    assert.equal(repo.list<CallRecord>('call', 'p', 'r').length, 1);
  } finally {
    repo.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('upgrades a version-one database without losing records or events', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'LawAI 迁移 '));
  const path = join(directory, 'old.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE records(kind TEXT, id TEXT, project_id TEXT, run_id TEXT, body TEXT, PRIMARY KEY(kind,id));
    CREATE TABLE run_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, body TEXT);
    INSERT INTO records VALUES('project','old',NULL,NULL,'{"title":"旧项目"}');
    INSERT INTO run_events(run_id,body) VALUES('old-run','{"message":"旧事件"}');
    PRAGMA user_version=1;`);
  old.close();
  const upgraded = new Repository(path);
  try {
    upgraded.claimOwner();
    assert.deepEqual(upgraded.get('project', 'old'), { title: '旧项目' });
    assert.equal(upgraded.events('old-run', 0)[0].message, '旧事件');
  } finally { upgraded.close(); await rm(directory, { recursive: true, force: true }); }
});

test('event cursors replay only the committed states after the last event', () => {
  const repo = new Repository(':memory:');
  try {
    const run = { id: 'run', projectId: 'p', state: 'queued', updatedAt: '2026-01-01T00:00:00Z' } as Run;
    const first = repo.commitRun(run, { type: 'run', state: 'queued', message: '已排队' });
    repo.commitRun({ ...run, state: 'running' }, { type: 'run', state: 'running', message: '已启动' });
    assert.equal(repo.get<Run>('run', 'run')?.state, 'running');
    assert.deepEqual(repo.events('run', first.eventId).map(event => event.state), ['running']);
  } finally { repo.close(); }
});
