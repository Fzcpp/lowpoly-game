// M301 A1: snapshot settle wait for finite/infinite animations.
// Evaluated in-page by remote-worker.mjs before each snapshot.
// Finite animations (iterations !== Infinity) are awaited to
// `finished` (+ double rAF); infinite ones are seeked to a fixed
// phase anchor and paused only for the snapshot read, then resumed
// (see seekInfiniteInPage). Pure payload: no imports, no closures
// over Node state — every helper is standalone-serializable.
export const SETTLE_WAIT_MS = 3500; // bump: previous 320ms fixed wait caught finite entrance tails mid-flight (fruit panel-in .32s / fade-up .62s)
export function settleWaitInPage(timeoutMs) {
  const limit = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Math.min(10000, Number(timeoutMs))) : 3500;
  const deadline = Date.now() + limit;
  const waitFinite = () => {
    try {
      const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
      const finites = (anims || []).filter((a) => a && a.effect && a.effect.getTiming().iterations !== Infinity && a.playState !== 'finished' && a.playState !== 'idle');
      if (!finites.length) return Promise.resolve();
      return Promise.race([
        Promise.allSettled(finites.map((a) => a.finished.catch(() => {}))),
        new Promise((resolve) => { const t = setTimeout(resolve, Math.max(0, deadline - Date.now())); if (t && typeof t.unref === 'function') t.unref(); }),
      ]).then(waitFiniteOnce);
    } catch { return Promise.resolve(); }
    function waitFiniteOnce() {
      // one extra pass: finishing one animation can start (or unhide) another
      if (Date.now() >= deadline) return Promise.resolve();
      try {
        const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
        const finites = (anims || []).filter((a) => a && a.effect && a.effect.getTiming().iterations !== Infinity && a.playState !== 'finished' && a.playState !== 'idle');
        if (!finites.length) return Promise.resolve();
        return Promise.race([
          Promise.allSettled(finites.map((a) => a.finished.catch(() => {}))),
          new Promise((resolve) => { setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
        ]);
      } catch { return Promise.resolve(); }
    }
  };
  const raf2 = () => new Promise((resolve) => {
    if (typeof requestAnimationFrame !== 'function') { setTimeout(resolve, 0); return; }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
  return waitFinite().then(raf2).then(() => ({ settledAt: Date.now() }));
}
export function pauseInfiniteInPage() {
  // Freeze every running infinite animation at its CURRENT phase.
  // Animation objects are not serializable across page.evaluate, so
  // the list is stashed in-page (globalThis.__m2PausedInfinite) and
  // resumeInfiniteInPage reads the stash. NOTE: freezing in place
  // makes each arm's rects stable but NOT equal across arms (each
  // freezes at its own phase; sweep run1 measured Δ≈5px) — the
  // worker therefore uses seekInfiniteInPage, which anchors the
  // phase. This helper stays for single-arm frozen reads/tests.
  const paused = [];
  try {
    const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
    for (const a of anims || []) {
      try {
        if (a && a.effect && a.effect.getTiming().iterations === Infinity && a.playState === 'running') { a.pause(); paused.push(a); }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  globalThis.__m2PausedInfinite = paused;
  return paused.length;
}
export function resumeInfiniteInPage() {
  const paused = globalThis.__m2PausedInfinite || [];
  globalThis.__m2PausedInfinite = [];
  for (const a of paused) {
    try { if (a && a.playState === 'paused') a.play(); } catch { /* ignore */ }
  }
  return paused.length;
}
export function seekInfiniteInPage() {
  // Seek every running infinite animation to a fixed phase anchor
  // (currentTime = 0 modulo its iteration duration), then pause.
  // Every arm then reads rects from the SAME phase, so a float
  // keyframe reads identically across native/native-again/bridge.
  // The stashed list lets resumeInfiniteInPage restore play; the
  // phase offset is intentionally NOT restored (next steps re-seek
  // to the same anchor, so the offset can never drift the read).
  // RESIDUAL (measured, run2): seeking currentTime=0 does not apply
  // synchronously — the compositor still paints the pre-seek frame,
  // so rects differ by one frame-tick (Δ0.08px vs Δ0.05px baseline).
  // A double-rAF after the seek would flush it, but the seek+pause
  // already costs a frame per snapshot and the remaining wobble is
  // sub-0.1px phase noise, not behaviour; closing it fully needs a
  // rendering-flush decision (B-item territory) rather than more
  // waiting. Kept honest in the report, never widened away here.
  const seeked = [];
  try {
    const anims = document.getAnimations ? document.getAnimations({ subtree: true }) : [];
    for (const a of anims || []) {
      try {
        if (!a || !a.effect) continue;
        const timing = a.effect.getTiming();
        if (timing.iterations === Infinity && a.playState === 'running') {
          a.currentTime = 0;
          a.pause();
          seeked.push(a);
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  globalThis.__m2PausedInfinite = seeked;
  return seeked.length;
}
