// M2 dual-run comparison & report assembly (pure functions only).
// Takes the three raw traces per game returned by the remote worker and
// produces the honest per-game verdict: native determinism (pass1 vs
// pass2), bridge-guard agreement with the native oracle, per-step
// mismatch excerpts, and pageErrors totals per arm.

import { normalizeTrace, compareTraces, compareStepSnapshots } from './trace-normalize.mjs';

export function pageErrorCount(trace) {
  return trace && Array.isArray(trace.pageErrors) ? trace.pageErrors.length : 0;
}

export function stepFailureCount(trace) {
  const steps = trace && Array.isArray(trace.steps) ? trace.steps : [];
  return steps.filter((s) => s && s.ok === false).length;
}

function summarizeTrace(trace) {
  const t = normalizeTrace(trace);
  return {
    gameId: t.gameId,
    arm: t.arm,
    steps: t.steps.length,
    failedSteps: t.steps.filter((s) => !s.ok).length,
    pageErrors: pageErrorCount(trace),
  };
}

function firstStepDiff(nativeTrace, bridgeTrace) {
  const n = normalizeTrace(nativeTrace);
  const b = normalizeTrace(bridgeTrace);
  const len = Math.max(n.steps.length, b.steps.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareStepSnapshots(n.steps[i]?.snapshot, b.steps[i]?.snapshot, { maxDiffs: 8 });
    const okDiffers = (n.steps[i]?.ok !== b.steps[i]?.ok);
    if (!cmp.matched || okDiffers) {
      return {
        stepIndex: i,
        stepName: n.steps[i]?.name || b.steps[i]?.name || '',
        diffs: cmp.diffs,
        nativeOk: n.steps[i]?.ok !== false,
        bridgeOk: b.steps[i]?.ok !== false,
      };
    }
  }
  return null;
}

export function compareGameTraces({ gameId, native, nativeAgain, bridge, ignoreRects = false }) {
  const determinism = compareTraces(native, nativeAgain, { caseId: gameId, maxDiffs: 16, ignoreRects });
  const agreement = compareTraces(native, bridge, { caseId: gameId, maxDiffs: 16, ignoreRects });
  const firstDiff = firstStepDiff(native, bridge);
  const nativeSummary = summarizeTrace(native);
  return {
    gameId,
    nativeDeterministic: determinism.matched,
    bridgeMatchesNative: agreement.matched,
    determinismDiffs: determinism.diffs,
    agreementDiffs: agreement.diffs,
    firstDivergentStep: firstDiff,
    summaries: {
      native: nativeSummary,
      nativeAgain: summarizeTrace(nativeAgain),
      bridge: summarizeTrace(bridge),
    },
    pageErrors: {
      native: pageErrorCount(native),
      nativeAgain: pageErrorCount(nativeAgain),
      bridge: pageErrorCount(bridge),
    },
    flowErrors: {
      native: native?.flowError || null,
      bridge: bridge?.flowError || null,
    },
    bridgeStats: bridge?.bridgeStats || null,
  };
}

export function buildDualRunReport({ rawTraces, environment, games, ignoreRects = false, generatedAt }) {
  const byKey = new Map();
  for (const t of rawTraces || []) byKey.set(`${t.gameId}::${t.arm}`, t);
  const gameResults = [];
  for (const gameId of games) {
    const native = byKey.get(`${gameId}::native`);
    const nativeAgain = byKey.get(`${gameId}::native-again`);
    const bridge = byKey.get(`${gameId}::bridge-guard`);
    if (!native || !bridge) {
      gameResults.push({
        gameId,
        nativeDeterministic: false,
        bridgeMatchesNative: false,
        error: `missing trace(s): native=${!!native} nativeAgain=${!!nativeAgain} bridge=${!!bridge}`,
        pageErrors: {},
      });
      continue;
    }
    gameResults.push(compareGameTraces({ gameId, native, nativeAgain, bridge, ignoreRects }));
  }
  const totalSteps = gameResults.reduce((acc, g) => acc + (g.summaries?.native?.steps || 0), 0);
  const matchedGames = gameResults.filter((g) => g.bridgeMatchesNative).length;
  const deterministicGames = gameResults.filter((g) => g.nativeDeterministic).length;
  const bridgePageErrors = gameResults.reduce((acc, g) => acc + (g.pageErrors?.bridge || 0), 0);
  return {
    schemaVersion: 'm2-dom-p0/1',
    mission: 'M265',
    generatedAt: generatedAt || new Date().toISOString(),
    graphNote: '同源码、同一声明式交互轨迹在原生 Chromium DOM（Oracle）与 audit 桥守卫拦截臂（value-guards/dataset/classList/innerHTML 拦截 + 原生 DOM 终写回）双跑；native 第二遍为确定性自证。事件派发仍走宿主原生（组件级事件语义由 tools/dom-p0-verify 146 例覆盖）。非正式计时窗，不测量 frameMs。',
    ignoreRects,
    environment: environment || {},
    stats: {
      games: gameResults.length,
      totalSteps,
      nativeDeterministicGames: deterministicGames,
      bridgeMatchedGames: matchedGames,
      bridgePageErrorsTotal: bridgePageErrors,
      allBridgeMatched: gameResults.every((g) => g.bridgeMatchesNative === true),
      allNativeDeterministic: gameResults.every((g) => g.nativeDeterministic === true),
    },
    gameResults,
  };
}

function mdCell(v) {
  return String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 300);
}

export function renderMarkdownReport(report) {
  const lines = [];
  lines.push('# M2 真游戏 Chrome 双跑 P0 参考采集报告（M265）');
  lines.push('');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 口径：\`${report.schemaVersion}\`；${report.graphNote}`);
  lines.push(`- 环境：${mdCell(JSON.stringify(report.environment))}`);
  lines.push('');
  lines.push('## 总览');
  lines.push('');
  lines.push('| 游戏 | 步数 | native 确定性 | 桥臂与 native 一致 | native pageErrors | 桥臂 pageErrors |');
  lines.push('|---|---:|---|---|---:|---:|');
  for (const g of report.gameResults) {
    lines.push(`| ${mdCell(g.gameId)} | ${g.summaries?.native?.steps ?? '-'} | ${g.nativeDeterministic ? '是' : '否'} | ${g.bridgeMatchesNative ? '是' : '否'} | ${g.pageErrors?.native ?? '-'} | ${g.pageErrors?.bridge ?? '-'} |`);
  }
  lines.push('');
  lines.push(`- 桥臂全游戏一致：**${report.stats.allBridgeMatched ? '是' : '否'}**（${report.stats.bridgeMatchedGames}/${report.stats.games} 款）`);
  lines.push(`- native 双遍确定：**${report.stats.allNativeDeterministic ? '是' : '否'}**（${report.stats.nativeDeterministicGames}/${report.stats.games} 款）`);
  lines.push(`- 桥臂 pageErrors 合计：${report.stats.bridgePageErrorsTotal}`);
  lines.push('');
  for (const g of report.gameResults) {
    lines.push(`## ${g.gameId}`);
    lines.push('');
    if (g.error) lines.push(`- 错误：${mdCell(g.error)}`);
    if (g.flowErrors?.native) lines.push(`- native flowError：${mdCell(g.flowErrors.native)}`);
    if (g.flowErrors?.bridge) lines.push(`- bridge flowError：${mdCell(g.flowErrors.bridge)}`);
    if (g.firstDivergentStep) {
      const d = g.firstDivergentStep;
      lines.push(`- 首个分歧步骤：#${d.stepIndex} ${mdCell(d.stepName)}（native ok=${d.nativeOk}, bridge ok=${d.bridgeOk}）`);
      for (const diff of (d.diffs || []).slice(0, 8)) {
        lines.push(`  - ${mdCell(diff.path)}: ${mdCell(JSON.stringify(diff.expected))} != ${mdCell(JSON.stringify(diff.actual))}`);
      }
    } else if (g.bridgeMatchesNative) {
      lines.push('- 全部步骤快照与 native 一致。');
    }
    if (g.bridgeStats) {
      lines.push(`- 桥统计：${mdCell(JSON.stringify(g.bridgeStats))}`);
    }
    lines.push('');
  }
  lines.push('> 证据分层：远端同窗双跑实测（同源码同轨迹）。比较项为可观察状态（屏幕可见性、计数、文本、dataset/属性、checked/disabled、几何）；pageErrors 为 Playwright pageerror 通道计数。非正式计时窗，不作 frameMs/性能门证据。');
  lines.push('');
  return lines.join('\n');
}
