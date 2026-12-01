import type { Artifact, CallRecord, Run, RunEvent } from '../contracts/entities';
import type { Budget } from '../contracts/schemas';

export interface SecretStore {
  get(secretRef: string): Promise<string | undefined>;
  delete(secretRef: string): Promise<void>;
}
export interface RepositoryPort {
  get<T>(kind: string, id: string): T | undefined;
  list<T>(kind: string, projectId?: string, runId?: string): T[];
  save<T extends { id: string }>(kind: string, value: T, projectId?: string, runId?: string): T;
  remove(kind: string, id: string): void;
  transaction<T>(work: () => T): T;
  commitRun(run: Run, event: Omit<RunEvent, 'eventId' | 'timestamp' | 'runId' | 'projectId'>): RunEvent;
  reserve(record: CallRecord, budget: Budget, projectBudget?: Budget): CallRecord;
}
export interface ArtifactPort {
  get(id: string): Artifact | undefined;
  dataUri(id: string, projectId: string, live: boolean, maxBytes: number): Promise<string>;
}
export interface LegalResearchProvider {
  lookup(query: { jurisdiction: string; date: string; issue: string }, signal: AbortSignal): Promise<{
    title: string; authority: string; url: string; version: string; retrievedAt: string;
  }[]>;
}
export interface EvidenceRetriever {
  locate(input: { sourceId: string; query: string }, signal: AbortSignal): Promise<{ start: number; end: number; quote: string }[]>;
}
export interface QueuePort {
  enqueue(runId: string): void;
}
