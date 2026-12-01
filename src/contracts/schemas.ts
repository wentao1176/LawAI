import { z } from 'zod';

export function patchOf<S extends z.ZodRawShape>(shape: S) {
  type Fields = { [K in keyof S]: S[K] extends z.ZodDefault<infer Field> ? Field : S[K] };
  const fields = Object.fromEntries(Object.entries(shape).map(([key, field]) =>
    [key, field instanceof z.ZodDefault ? field.removeDefault() : field])) as Fields;
  return z.strictObject(fields).partial();
}

export const code = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,79}$/)
  .refine(value => !['__proto__', 'prototype', 'constructor'].includes(value), '此标识符是保留字');
export const uuid = z.string().uuid();
export const environmentSecretRef = /^env:LAWAI_[A-Z0-9_]+_API_KEY$/;
export const money = z.string().regex(/^\d{1,7}(?:\.\d{1,6})?$/);
export const capability = z.enum(['text', 'image', 'video']);
export type Capability = z.infer<typeof capability>;
const short = z.string().trim().min(1).max(300);
const line = z.string().trim().min(1).max(6000);
const notes = z.string().max(20000);
const references = z.array(code).max(100).default([]);
export const ratio = z.enum(['9:16', '16:9', '1:1', '4:3', '3:4']);
const currency = z.string().regex(/^[A-Z]{3}$/);

export const characterSchema = z.object({
  id: code, name: short, role: short, description: notes.default(''), appearance: notes.default(''),
  costume: notes.default(''), voiceProfile: notes.default(''), referenceArtifactIds: z.array(uuid).max(10).default([])
});
export const dialogueSchema = z.object({ speakerId: code.or(z.literal('narrator')), text: line });
export const sceneSchema = z.object({
  id: code, location: short, timeOfDay: z.string().max(300).default(''), action: line,
  dialogue: z.array(dialogueSchema).max(80).default([]), factRefs: references,
  dramatizedElements: z.array(line).max(50).default([])
});
export const scriptSchema = z.object({
  schemaVersion: z.literal(1).default(1), title: short, language: short.default('zh-CN'),
  characters: z.array(characterSchema).max(30).default([]), scenes: z.array(sceneSchema).min(1).max(60),
  factMappings: z.array(z.object({ factId: code, portrayal: line, fictional: z.boolean().default(false) })).max(100).default([]),
  reviewStatus: z.enum(['draft', 'approved', 'changes_requested']).default('draft'),
  estimatedDurationMs: z.number().int().min(1000).max(3_600_000).default(15000)
}).superRefine((script, context) => {
  const characters = new Set(script.characters.map(character => character.id));
  if (characters.size !== script.characters.length || new Set(script.scenes.map(scene => scene.id)).size !== script.scenes.length) {
    context.addIssue({ code: 'custom', message: '人物或场次 ID 重复' });
  }
  script.scenes.forEach((scene, index) => {
    if (scene.dialogue.some(dialogue => dialogue.speakerId !== 'narrator' && !characters.has(dialogue.speakerId))) {
      context.addIssue({ code: 'custom', path: ['scenes', index, 'dialogue'], message: '对白引用了未定义的人物' });
    }
  });
});
export type Script = z.infer<typeof scriptSchema>;
export type Character = z.infer<typeof characterSchema>;

export const caseFactsSchema = z.object({
  facts: z.array(z.object({ id: code, statement: line, quote: z.string().max(3000), sourceStart: z.number().int().optional(), sourceEnd: z.number().int().optional() })).max(100),
  chronology: z.array(z.object({ time: short, description: line, factRefs: references })).max(100).default([]),
  people: z.array(short).max(50).default([]), unknowns: z.array(line).max(60).default([])
});
export const legalSchema = z.object({
  jurisdiction: short.default('未知'), applicableDate: short.default('未知'),
  claims: z.array(line).max(60).default([]), judgment: line.default('未知'),
  issues: z.array(z.object({ issue: line, conclusion: line, factRefs: references })).max(40),
  citations: z.array(z.object({ citation: line, source: z.string().max(3000).default(''), verification: z.enum(['unverified', 'verified']).default('unverified') })).max(40).default([])
});
export const creativeSchema = z.object({
  direction: line, pacing: line, style: line, adaptationBoundaries: z.array(line).max(20).default([])
});
export const charactersSchema = z.object({ characters: z.array(characterSchema).max(30) });
export const plotSchema = z.object({
  beats: z.array(z.object({ summary: line, factRefs: references, fictional: z.boolean().default(false) })).min(1).max(60)
});
export const reviewSchema = z.object({
  summary: line, issues: z.array(z.object({
    severity: z.enum(['note', 'warning', 'blocking']), description: line, factRefs: references, suggestion: line
  })).max(80).default([])
});
export type ReviewReport = z.infer<typeof reviewSchema>;

export const shotSchema = z.object({
  id: code, sceneId: code, order: z.number().int().min(1).max(1000), durationMs: z.number().int().min(1000).max(60000),
  characterIds: references, camera: line, action: line, visualPrompt: line, lighting: z.string().max(1000).default(''),
  subtitles: z.array(line).max(24).default([]), referenceAssetIds: z.array(uuid).max(10).default([]),
  enabled: z.boolean().default(true), audioPlan: z.string().max(1000).default('')
});
export const shotsSchema = z.object({ shots: z.array(shotSchema).min(1).max(30) }).refine(value =>
  new Set(value.shots.map(shot => shot.id)).size === value.shots.length, '镜头 ID 重复');
export type Shot = z.infer<typeof shotSchema>;

export const settingsSchema = z.object({
  audience: z.string().max(500).default('普通观众'), language: short.default('zh-CN'), creativeNotes: notes.default(''),
  jurisdiction: z.string().max(300).default(''), applicableDate: z.string().max(300).default(''),
  aspectRatio: ratio.default('9:16'), targetDurationMs: z.number().int().min(2000).max(600000).default(15000),
  shotCount: z.number().int().min(1).max(30).default(3), resolution: z.enum(['480P', '720P', '1080P']).default('720P'),
  fps: z.number().int().min(15).max(60).default(24), fit: z.enum(['pad', 'crop']).default('pad'),
  reviewBeforeVideo: z.boolean().default(true), reviewStoryboard: z.boolean().default(false),
  autoRevisions: z.number().int().min(0).max(2).default(2),
  audioMode: z.enum(['silent_subtitles', 'native_video_audio']).default('silent_subtitles'),
  burnSubtitles: z.boolean().default(true),
  notice: z.string().max(200).default('基于案例改编，部分人物、场景与对白为虚构，AI 生成。内容不构成法律意见。')
});
export type Settings = z.infer<typeof settingsSchema>;
export const budgetSchema = z.object({
  currency: currency.default('CNY'), maxAmount: money.optional(), acceptUnknown: z.boolean().default(false),
  maxCalls: z.number().int().min(1).max(400).default(45),
  maxVideoJobs: z.number().int().min(1).max(60).default(6),
  maxVideoSeconds: z.number().int().min(2).max(3600).default(40)
});
export type Budget = z.infer<typeof budgetSchema>;
export const settingsPatchSchema = patchOf(settingsSchema.shape);
export const budgetPatchSchema = patchOf(budgetSchema.shape);
export const runRequestSchema = z.object({
  mode: z.enum(['script_only', 'video_only', 'full']), source: z.enum(['mock', 'live']).default('mock'),
  workflowId: code.optional(), workflowVersion: z.number().int().positive().optional(),
  creativePolicyId: code.optional(), policyVersion: z.number().int().positive().optional(),
  scriptId: uuid.optional(), freeTextScript: z.string().trim().min(1).max(30000).optional(),
  modelBindings: z.record(code, uuid).default({}), mockBindings: z.partialRecord(capability, code).default({}), settings: settingsPatchSchema.default({}),
  budget: budgetSchema.default(() => budgetSchema.parse({})), consentDigest: z.string().max(128).optional(),
  confirmed: z.boolean().default(false)
});
export type RunRequest = z.infer<typeof runRequestSchema>;

const mapping = z.string().max(300).regex(/^\$(?:project|nodes|run|item|policy)(?:\.[A-Za-z0-9_.-]+)?$/);
export const workflowNodeSchema = z.object({
  id: code.refine(value => !value.includes('.'), '节点 ID 不能包含句点'), label: short, executor: code, scope: z.enum(['script', 'video', 'both', 'convert']).default('both'),
  dependsOn: z.array(code).max(50).default([]),
  inputs: z.record(code, mapping).default({}), forEach: mapping.optional(),
  modelBinding: code.optional(), templateVersion: z.number().int().positive().optional(),
  timeoutMs: z.number().int().min(1000).max(86_400_000).optional(),
  recoverable: z.boolean().default(true), optional: z.boolean().default(false),
  condition: z.enum(['always', 'storyboard_review']).default('always'),
  outputVersion: z.literal(1).default(1)
});
export type WorkflowNode = z.infer<typeof workflowNodeSchema>;
export const workflowSchema = z.object({
  schemaVersion: z.literal(1).default(1), id: code, version: z.number().int().positive(), title: short,
  nodes: z.array(workflowNodeSchema).min(1).max(75)
});
export type Workflow = z.infer<typeof workflowSchema>;
export const policySchema = z.object({
  schemaVersion: z.literal(1).default(1), id: code, version: z.number().int().positive(), title: short,
  audience: short, narrativeRules: z.array(line).max(40), visualRules: z.array(line).max(40), legalConstraints: z.array(line).max(40),
  extraConfig: z.record(code, z.json()).default({})
});
export type Policy = z.infer<typeof policySchema>;

export const profileSchema = z.strictObject({
  name: short, capability, adapterId: code, baseUrl: z.string().max(1500), region: z.string().max(100).default(''),
  modelId: z.string().trim().min(1).max(200), enabled: z.boolean().default(true), isDefault: z.boolean().default(false),
  secretRef: z.string().max(100).refine(value => uuid.safeParse(value).success || environmentSecretRef.test(value), '无效的密钥引用').optional(),
  lastFour: z.string().max(4).optional(), accountGroup: z.string().max(100).default(''),
  limits: z.object({
    timeoutMs: z.number().int().min(1000).max(600000).default(90000),
    retries: z.number().int().min(0).max(5).default(2),
    concurrency: z.number().int().min(1).max(8).default(2)
  }).default({ timeoutMs: 90000, retries: 2, concurrency: 2 }),
  parameters: z.object({
    jsonMode: z.enum(['plain', 'json_object', 'json_schema']).optional(), temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(256).max(32768).optional(), seed: z.number().int().min(0).max(2147483647).optional(),
    watermark: z.boolean().optional(), promptExtend: z.boolean().optional(), asyncImage: z.boolean().optional(),
    thinking: z.boolean().optional(), videoInput: z.enum(['first-frame', 'text']).optional(),
    seedanceVersion: z.enum(['2.5', '2.5-flash', '2.0', '2.0-fast', '2.0-mini']).optional()
  }).default({}),
  pricing: z.object({ currency, amount: money, unit: z.enum(['request', 'image', 'second']) }).optional()
});
export type ProfileInput = z.infer<typeof profileSchema>;
export type Profile = ProfileInput & { schemaVersion: 1; id: string; revision: number; createdAt: string; updatedAt: string };
export const profilePatchSchema = patchOf({ ...profileSchema.shape, pricing: profileSchema.shape.pricing.nullable() });
export const sourceSchema = z.object({
  text: z.string().min(1).max(300000), anonymized: z.string().min(1).max(300000).optional(),
  sourceType: z.enum(['paste', 'txt', 'md']).default('paste'), filename: z.string().max(255).optional()
});
export const projectInputSchema = z.object({
  title: short, settings: settingsPatchSchema.optional(), budget: budgetPatchSchema.optional(), enforceProjectBudget: z.boolean().optional()
});
export const scriptInputSchema = z.object({ script: scriptSchema, approve: z.boolean().default(false) });
export const reviewInputSchema = z.object({
  decision: z.enum(['approve', 'revise', 'reject']), scriptId: uuid.optional(), notes: z.string().max(6000).default('')
});
export const retrySchema = z.object({ acknowledgeUnknown: z.boolean().default(false), regenerate: z.boolean().default(false) });
