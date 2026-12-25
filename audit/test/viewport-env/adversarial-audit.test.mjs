import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  createEnvState,
  evaluateMediaQuery,
  computeEnvMaskFromMediaQueries,
} from '../../src/viewport-env/env-state.mjs';
import { EnvDependencyRegistry } from '../../src/viewport-env/dependency-tracker.mjs';
import { LayoutScheduler, DIRTY_CLEAN } from '../../src/layout-scheduler/scheduler.mjs';

test('值在前的范围比较方向正确：(600px <= width) 等价 (min-width: 600px)', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(600px <= width)', env), true, '600 <= 800');
  assert.equal(evaluateMediaQuery('(600px > width)', env), false, '600 > 800 is false');
  assert.equal(evaluateMediaQuery('(900px >= width)', env), true, '900 >= 800');
  assert.equal(evaluateMediaQuery('(600px < width)', env), true, '600 < 800');
  assert.equal(evaluateMediaQuery('(800px = width)', env), true);
  assert.equal(evaluateMediaQuery('(600px <= width)', createEnvState({ width: 500, height: 600 })), false, '600 <= 500 is false');
  assert.equal(evaluateMediaQuery('(400px <= width)', env), evaluateMediaQuery('(min-width: 400px)', env));
  assert.equal(computeEnvMaskFromMediaQueries(['(600px <= width)']), ENV_W, 'value-first range still tracks width bit');
});

test('链式范围比较正确评估且跟踪依赖位：(400px <= width <= 800px)', () => {
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 600, height: 800 })), true);
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 900, height: 800 })), false);
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 300, height: 800 })), false);
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 400, height: 800 })), true, 'inclusive lower bound');
  assert.equal(evaluateMediaQuery('(400px <= width <= 800px)', createEnvState({ width: 800, height: 800 })), true, 'inclusive upper bound');
  assert.equal(evaluateMediaQuery('(400px < width < 800px)', createEnvState({ width: 600, height: 800 })), true);
  assert.equal(evaluateMediaQuery('(400px < width < 800px)', createEnvState({ width: 400, height: 800 })), false, 'strict lower bound');
  assert.equal(computeEnvMaskFromMediaQueries(['(400px <= width <= 800px)']), ENV_W);

  const reg = new EnvDependencyRegistry({ envState: { width: 500, height: 800 } });
  reg.registerTemplate('t-chain', { mediaQueries: ['(400px <= width <= 800px)'] });
  const ok = reg.applyEnvChange({ width: 900 });
  assert.deepEqual(ok.mediaFlips, [
    { templateId: 't-chain', query: '(400px <= width <= 800px)', from: true, to: false },
  ]);
  const back = reg.applyEnvChange({ width: 600 });
  assert.deepEqual(back.mediaFlips, [
    { templateId: 't-chain', query: '(400px <= width <= 800px)', from: false, to: true },
  ]);
});

test('负长度被判非法且不误报命中：(min-width: -10px) 为 false、ENV_W 仍跟踪', () => {
  const env = createEnvState({ width: 800, height: 600 });
  assert.equal(evaluateMediaQuery('(min-width: -10px)', env), false, 'negative length threshold is an invalid query');
  assert.equal(evaluateMediaQuery('(width: -5px)', env), false);
  assert.equal(computeEnvMaskFromMediaQueries(['(min-width: -10px)']) & ENV_W, ENV_W, 'mask still tracks width for invalid thresholds');
});

test('重复通知去重：相同 env 连续两次只触发一次 onEnvChange 与一次评估', () => {
  let calls = 0;
  const seen = [];
  const reg = new EnvDependencyRegistry({
    envState: { width: 800, height: 600 },
    onEnvChange: (result) => { calls += 1; seen.push(result); },
  });
  reg.registerTemplate('t-w', { mediaQueries: ['(min-width: 600px)'] });
  reg.resetStats();

  const first = reg.applyEnvChange({ width: 900 });
  assert.equal(first.changedEnvBits & ENV_W, ENV_W);
  assert.equal(calls, 1);
  const callsAfterFirst = reg.getStats().evaluateCalls;

  const repeat = reg.applyEnvChange({ width: 900 });
  assert.equal(repeat.changedEnvBits, 0);
  assert.deepEqual(repeat.mediaFlips, []);
  assert.equal(calls, 1, 'identical repeat notification is deduplicated');
  assert.equal(reg.getStats().evaluateCalls, callsAfterFirst, 'repeat does not re-evaluate candidates');
  assert.equal(seen.length, 1);

  // a real change after the dedup still notifies
  reg.applyEnvChange({ width: 1000 });
  assert.equal(calls, 2);
});

test('实例轴限制生效：dependsOnViewport:false 的实例不被模板翻转污染', () => {
  const session = {
    sendFull() { return { status: 0 }; },
    sendDelta() { return { status: 0, boxesSoA: { rects: [0, 0, 10, 10] } }; },
  };
  const scheduler = new LayoutScheduler({ session });
  scheduler.setViewport(800, 600, 16);
  scheduler.registerInstance({
    instanceId: 'inst-h',
    templateId: 't-h',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
    cbW: 300,
    cbH: 600,
    rootPx: 16,
  });

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-h', { mediaQueries: ['(max-height: 850px)'] });
  reg.registerInstance('inst-h', { templateId: 't-h', dependsOnViewport: false });
  reg.bindLayoutScheduler(scheduler);
  assert.equal(scheduler.getInstance('inst-h').dependsOnViewport, false);

  const res = reg.applyEnvChange({ height: 900 });
  assert.deepEqual(res.affectedTemplateIds, ['t-h'], 'template-level flip is still reported');
  assert.equal(scheduler.getInstance('inst-h').dirtyLevel, DIRTY_CLEAN, 'opted-out instance record stays clean after forwarding');

  const action = res.actions.find((a) => a.instanceId === 'inst-h');
  assert.equal(action.action, 'keep-g0', 'opted-out instance action is keep-g0');
  assert.match(action.reason, /opted-out/);
});

test('实例 dims 限制生效：仅依赖 width 的实例不被高度翻转标为 media-flip', () => {
  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600 } });
  reg.registerTemplate('t-h', { mediaQueries: ['(max-height: 850px)'] });
  reg.registerInstance('i-wonly', { templateId: 't-h', viewportDependencies: ['width'] });
  const res = reg.applyEnvChange({ height: 900 });
  assert.deepEqual(res.affectedTemplateIds, ['t-h'], 'template-level flip still reported');
  const action = res.actions.find((a) => a.instanceId === 'i-wonly');
  assert.equal(action.action, 'keep-g0', 'width-only instance is not invalidated by a height flip');
});

test('别名与快照一致：any-hover 覆盖不改 hover、devicePixelRatio 别名写穿同一 dpr', () => {
  const env = createEnvState({ width: 800, height: 600, hover: 'none' });
  env.setFeature('any-hover', 'hover');
  assert.equal(env.getFeature('hover'), 'none');
  assert.equal(env.getFeature('any-hover'), 'hover');
  assert.equal(env.snapshot().anyHover, 'hover');
  assert.equal(evaluateMediaQuery('(hover: none)', env), true);
  assert.equal(evaluateMediaQuery('(any-hover: hover)', env), true);

  const env2 = createEnvState({ width: 800, height: 600 });
  assert.ok(env2.setFeature('devicePixelRatio', 2) & ENV_DPR);
  assert.equal(env2.dpr, 2);
  assert.equal(env2.snapshot().devicePixelRatio, 2);

  const reg = new EnvDependencyRegistry({ envState: { width: 800, height: 600, dpr: 1 } });
  reg.registerTemplate('t-dpr', { mediaQueries: ['(resolution: 2dppx)'] });
  const res = reg.applyEnvChange({ viewport: { devicePixelRatio: 2 } });
  assert.equal(res.changedEnvBits & ENV_DPR, ENV_DPR);
  assert.deepEqual(res.mediaFlips, [
    { templateId: 't-dpr', query: '(resolution: 2dppx)', from: false, to: true },
  ]);
});
