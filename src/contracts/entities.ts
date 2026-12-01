import type { Budget, Capability, Policy, Profile, ReviewReport, RunRequest, Script, Settings, Shot, Workflow } from './schemas';

export interface RecordInfo { id: string; schemaVersion: 1; createdAt: string; updatedAt: string }
export interface Project extends RecordInfo {
  title: string; locale: string; settings: Settings; budget: Budget; caseSourceId?: string; activeScriptId?: string;
  deleted?: boolean; references: Record<string, string>; enforceProjectBudget?: boolean;
}
export interface CaseSource extends RecordInfo {
  text: string; anonymized: string; sourceType: 'paste' | 'txt' | 'md'; filename?: string; checksum: string;
}
export interface ScriptVersion extends RecordInfo {
  version: number; projectId: string; runId?: string; script: Script; markdown: string;
  source: Origin; report?: ReviewReport; reviewedAt?: string; reviewer?: 'human' | 'rules';
  artifactIds: string[];
}
export type Origin = 'real_provider' | 'mock' | 'user_import' | 'local_composition';
export type ArtifactKind = 'reference' | 'keyframe' | 'clip' | 'final' | 'subtitles' | 'manifest' | 'script' | 'archive' | 'image' | 'audio';
export interface Artifact extends RecordInfo {
  projectId: string; runId?: string; nodeId?: string; attemptId?: string; kind: ArtifactKind; origin: Origin;
  fileName: string; mimeType: string; sizeBytes: number; sha256: string; parentArtifactIds: string[];
  metadata: Record<string, unknown>; stale?: boolean;
}
export type RunState = 'created' | 'queued' | 'running' | 'waiting_review' | 'paused' | 'succeeded' | 'failed' | 'cancelled' | 'completed_with_errors';
export type TaskState = 'pending' | 'running' | 'waiting_provider' | 'waiting_review' | 'succeeded' | 'failed' | 'skipped' | 'stale' | 'cancelled' | 'unknown_submission';
export interface Failure { code: string; message: string; retryable: boolean; status: number; providerCode?: string }
export interface Template {
  id: string; version: number; system: string; enabled: boolean; modelProfileId?: string;
}
export interface NodeRun {
  id: string; nodeId: string; itemId?: string; dependencies: string[]; state: TaskState;
  attemptId?: string; attempt: number; generation: number; candidates: { output: unknown; artifactIds: string[]; attemptId: string }[];
  input?: unknown; output?: unknown; inputHash?: string; error?: Failure; artifactIds: string[];
  startedAt?: string; endedAt?: string; progress?: number; providerJobId?: string; message?: string;
  retired?: boolean;
}
export interface FrozenRun {
  mode: RunRequest['mode']; source: RunRequest['source']; settings: Settings; budget: Budget;
  workflow: Workflow; policy: Policy; templates: Record<string, Template>; models: Record<string, Profile>;
  caseText?: string; script?: ScriptVersion; freeTextScript?: string; references: Record<string, string>;
  encryptedKeys?: never;
}
export interface Run extends RecordInfo {
  projectId: string; state: RunState; snapshot: FrozenRun; tasks: Record<string, NodeRun>;
  paused: boolean; cancelled: boolean; review?: { nodeId: string; scriptId?: string; revisions: number; notes?: string };
  shotEdits: Record<string, Shot>; shotOrder?: string[]; revisionNotes?: string; approvedScriptId?: string;
  incomplete?: boolean; error?: Failure;
}
export interface RunEvent {
  eventId: number; timestamp: string; projectId: string; runId: string; nodeId?: string; attemptId?: string;
  type: 'run' | 'node' | 'provider' | 'review' | 'artifact' | 'usage'; state: RunState | TaskState;
  message: string; artifactIds?: string[]; progress?: number; usage?: Usage;
}
export interface Usage {
  inputTokens?: number; outputTokens?: number; images?: number; generatedSeconds?: number;
  amountMicros?: number; currency?: string;
}
export interface JobHandle { providerJobId: string; submittedAt: string; expiresAt?: string; pollAfterMs?: number }
export interface CallRecord {
  schemaVersion: 1; id: string; projectId: string; runId: string; nodeId: string; attemptId: string;
  profileId: string; profileRevision: number; capability: Capability; createdAt: string; updatedAt: string; generation?: number;
  state: 'reserved' | 'submitting' | 'submitted' | 'polling' | 'downloading' | 'validating' | 'succeeded' | 'failed' | 'rejected' | 'unknown_submission' | 'cancelled';
  origin: 'mock' | 'real_provider'; requestedSeconds: number; currency: string; estimateMicros?: number;
  usage?: Usage; job?: JobHandle; providerRequestId?: string; output?: unknown; error?: Failure; terminalJob?: boolean;
}
export interface MediaInfo {
  durationMs: number; width: number; height: number; audio: boolean; codec: string; format: string;
  pixelFormat?: string; fps?: string;
}
