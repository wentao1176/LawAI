import type { ProviderRegistry, ProviderAdapter, ModelRequest } from './protocol';
import { code, type Capability } from '../contracts/schemas';
import { StudioError } from '../domain/rules';

export function registerFixtures(registry: ProviderRegistry, fixtures: Record<string, unknown>) {
  for (const type of ['text', 'image', 'video'] as const) {
    const adapter: ProviderAdapter = {
      descriptor: { id: 'fixture-' + type, title: '模拟测试 · ' + type, capability: type, origin: 'mock',
        probe: false, async: false, cancellation: false, referenceImages: type === 'image' ? 3 : undefined,
        videoInput: type === 'video' ? 'first-frame' : undefined, resolutions: ['480P', '720P', '1080P'],
        seconds: [1, 60] },
      async submit(request, context) {
        if (request.type !== type) throw new StudioError('capability', '模拟适配器能力不匹配');
        context.signal.throwIfAborted();
        if (request.type === 'text') return { result: { text: JSON.stringify(mockText(request, fixtures)) } };
        return { result: { outputs: [{ type: 'fixture', kind: request.type, durationMs: request.type === 'video' ? request.durationMs : undefined }] } };
      }
    };
    registry.add(adapter);
  }
}
export const mockProfileId = (capability: Capability) => 'fixture-' + capability;
function mockText(request: Extract<ModelRequest, { type: 'text' }>, fixtures: Record<string, unknown>) {
  const key = code.parse(request.fixture);
  const input = typeof request.input === 'object' && request.input ? request.input as Record<string, unknown> : {};
  if (key === 'case-parser') {
    const quote = String(input.caseText ?? '').split(/[。！？\n]/)[0].slice(0, 1000);
    return { facts: quote ? [{ id: 'fact-1', statement: quote, quote }] : [],
      chronology: [], people: [], unknowns: ['案例的正式裁判未核验'] };
  }
  if (key !== 'storyboard') {
    const response = fixtures[key];
    if (!response) throw new StudioError('fixture_missing', '该文本子智能体尚无模拟响应：' + key, 422);
    return response;
  }
  const script = input.script as { scenes: { id: string; location: string; action: string; dialogue: { text: string }[] }[]; characters: { id: string }[] };
  const count = Number(input.shotCount);
  const seconds = Math.max(1, Math.round(Number(input.targetDurationMs) / 1000 / count));
  return { shots: Array.from({ length: count }, (_, index) => {
    const scene = script.scenes[index % script.scenes.length];
    const camera = ['建立镜头', '人物近景', '证据特写'][index % 3];
    return { id: 'shot-' + (index + 1), sceneId: scene.id, order: index + 1, durationMs: seconds * 1000,
      characterIds: script.characters.map(character => character.id), camera, action: scene.action,
      visualPrompt: `${scene.location}，${camera}，${scene.action}`,
      subtitles: [scene.dialogue[index % Math.max(1, scene.dialogue.length)]?.text ?? scene.action] };
  }) };
}
