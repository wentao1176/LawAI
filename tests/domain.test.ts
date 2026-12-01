import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sortWorkflow, redactCase, scriptMarkdown, amountMicros } from '../src/domain/rules';
import { profilePatchSchema, runRequestSchema, scriptSchema, workflowSchema } from '../src/contracts/schemas';

test('sorts dependencies and rejects a cyclic workflow', () => {
  const workflow = { id: 'custom', title: '测试流程', version: 1, nodes: [
    { id: 'finish', label: '完成', executor: 'media.probe', dependsOn: ['start'] },
    { id: 'start', label: '开始', executor: 'agent.writer' }
  ] };
  assert.deepEqual(sortWorkflow(workflowSchema.parse(workflow)).map(node => node.id), ['start', 'finish']);
  workflow.nodes[1].dependsOn = ['finish'];
  assert.throws(() => sortWorkflow(workflowSchema.parse(workflow)), /循环/);
});

test('partial settings and model mutations keep unspecified stored fields', () => {
  assert.deepEqual(runRequestSchema.parse({ mode: 'full', settings: { reviewStoryboard: true } }).settings, { reviewStoryboard: true });
  assert.deepEqual(profilePatchSchema.parse({ enabled: false }), { enabled: false });
  assert.deepEqual(profilePatchSchema.parse({ pricing: null }), { pricing: null });
  assert.throws(() => profilePatchSchema.parse({ secretRef: 'env:AWS_SECRET_ACCESS_KEY' }), /密钥引用/);
  assert.equal(profilePatchSchema.parse({ secretRef: 'env:LAWAI_VIDEO_API_KEY' }).secretRef, 'env:LAWAI_VIDEO_API_KEY');
});

test('masks common identifiers and keeps Chinese script mappings readable', () => {
  const redacted = redactCase('姓名：张三，身份证号 110101199001011234，电话 13900000000。');
  assert.doesNotMatch(redacted, /张三|110101199001011234|13900000000/);
  const script = scriptSchema.parse({ title: '借条', characters: [{ id: 'c1', name: '甲', role: '当事人' }], scenes: [
    { id: 's1', location: '街道', action: '展示凭证', dialogue: [{ speakerId: 'c1', text: '这是凭证。' }], factRefs: ['f1'], dramatizedElements: ['地点'] }
  ] });
  assert.match(scriptMarkdown(script), /甲.*这是凭证。/);
  assert.match(scriptMarkdown(script), /虚构改编.*地点/);
  assert.throws(() => scriptSchema.parse({ ...script, scenes: [{ ...script.scenes[0], dialogue: [{ speakerId: 'x', text: '未知人物' }] }] }));
  assert.equal(amountMicros('10.035001'), 10_035_001);
});
