import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { profileSchema, runRequestSchema } from '../contracts/schemas';
import { describeError, StudioError } from '../domain/rules';
import { makeStudio } from './composition';
import { report, waitForRun } from './cli';

async function live() {
  if (process.env.LAWAI_LIVE !== '1') {
    console.log('NOT RUN · 未开启真实付费测试。启用参数和预算见 docs/testing.md。');
    return;
  }
  if (process.env.LAWAI_CONFIRM_BILLING !== 'YES' || process.env.LAWAI_ALLOW_UNKNOWN_COST !== 'YES') {
    throw new StudioError('live_consent', '真实测试要求显式确认付费和未知费用，使用视频次数与秒数硬上限');
  }
  const profileInputs = (['text', 'image', 'video'] as const).map(capability => {
    const prefix = 'LAWAI_' + capability.toUpperCase();
    const values = [process.env[prefix + '_URL'], process.env[prefix + '_MODEL'], process.env[prefix + '_API_KEY']];
    if (values.some(value => !value?.trim())) throw new StudioError('live_keys', '缺少 ' + prefix + ' 对应的 URL、MODEL 或 API_KEY');
    const adapterId = process.env[prefix + '_ADAPTER'] || { text: 'chat-completions', image: 'dashscope-qwen-image',
      video: 'dashscope-wan-i2v' }[capability];
    return profileSchema.parse({ name: 'Live ' + capability, capability, baseUrl: values[0], modelId: values[1],
      adapterId, secretRef: 'env:' + prefix + '_API_KEY', isDefault: true });
  });
  const shotCount = Number(process.env.LAWAI_LIVE_SHOTS ?? 2);
  const seconds = Number(process.env.LAWAI_LIVE_SHOT_SECONDS ?? 5);
  if (![2, 3].includes(shotCount) || !Number.isInteger(seconds) || seconds < 2 || seconds > 8) {
    throw new StudioError('live_budget', '真实验收预设要求 2–3 个镜头，每镜头 2–8 秒');
  }
  const data = resolve(process.env.LAWAI_LIVE_DATA ?? join('.qa', 'live', String(Date.now())));
  const studio = await makeStudio({ data, resources: resolve('resources'), allowEnvironment: true });
  try {
    profileInputs.forEach(profile => studio.catalogue.saveProfile(profile));
    const project = studio.projects.create({ title: '虚构案例 · 真实 API 验收',
      settings: { shotCount, targetDurationMs: shotCount * seconds * 1000, autoRevisions: 0, resolution: '720P' } });
    studio.projects.caseSource(project.id, { text: studio.sampleCase, sourceType: 'md' });
    const input = runRequestSchema.parse({ mode: 'full', source: 'live',
      budget: { acceptUnknown: true, maxVideoJobs: shotCount, maxVideoSeconds: shotCount * seconds, maxCalls: 25 } });
    const plan = studio.prepare(project.id, input);
    const run = studio.start(project.id, { ...input, confirmed: true, consentDigest: plan.consentDigest });
    console.log(JSON.stringify({ projectId: project.id, runId: run.id, data, budget: input.budget }));
    const done = await waitForRun(studio, run.id, async active => {
      // The gate is deliberately left for the user's review if rule checks fail.
      const draft = active.review?.scriptId && studio.projects.script(project.id, active.review.scriptId);
      if (!draft || draft.report?.issues.some(issue => issue.severity === 'blocking')) {
        throw new StudioError('live_review', '试运行已保留待人工审核的剧本，未授权继续该分镜链路', 409);
      }
      await studio.engine.review(active.id, { decision: 'approve', notes: '虚构样本，规则检查通过，使用预先确认的试运行预算' });
    });
    const result = report(studio, done);
    await writeFile(join(data, 'live-report.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  } finally { await studio.close(); }
}
void live().catch(error => { console.error(describeError(error).message); process.exitCode = 1; });
