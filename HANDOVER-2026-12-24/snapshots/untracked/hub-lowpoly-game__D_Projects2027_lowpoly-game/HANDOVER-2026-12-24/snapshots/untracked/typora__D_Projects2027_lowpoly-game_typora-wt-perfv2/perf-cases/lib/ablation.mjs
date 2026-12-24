export const ABLATION_STYLE_ID = '__perfAblationStyle';

export function cssAblation(cssText) {
  return {
    apply: async (page) => {
      await page.evaluate(({ id, css }) => {
        let el = document.getElementById(id);
        if (!el) { el = document.createElement('style'); el.id = id; document.head.appendChild(el); }
        el.textContent = css;
      }, { id: ABLATION_STYLE_ID, css: cssText });
    },
    verify: async (page) => page.evaluate(({ id }) => {
      const el = document.getElementById(id);
      return { engaged: !!(el && el.textContent && el.textContent.length > 0), readback: { styleBytes: el ? el.textContent.length : 0, styleId: id } };
    }, { id: ABLATION_STYLE_ID }).catch(() => ({ engaged: false, readback: {} }))
  };
}

export function flagAblation(flagName) {
  return {
    apply: async (page) => { await page.evaluate((name) => { globalThis[name] = true; }, flagName); },
    verify: async (page) => page.evaluate((name) => ({ engaged: globalThis[name] === true, readback: { [name]: globalThis[name] === true } }), flagName).catch(() => ({ engaged: false, readback: {} }))
  };
}

export function pauseGameRafVariant() {
  return {
    apply: async (page) => {
      await page.evaluate(() => {
        if (globalThis.__perfPauseGameRafInstalled) return;
        globalThis.__perfPauseGameRafInstalled = true;
        globalThis.__perfDroppedGameRaf = 0;
        const orig = globalThis.requestAnimationFrame;
        globalThis.__perfOrigRaf = orig;
        globalThis.requestAnimationFrame = function (cb) {
          if (globalThis.__perfPauseGameRaf === true) { globalThis.__perfDroppedGameRaf = (globalThis.__perfDroppedGameRaf || 0) + 1; return 0; }
          return orig.call(this, cb);
        };
        globalThis.__perfPauseGameRaf = true;
      });
    },
    verify: async (page) => page.evaluate(() => ({ engaged: globalThis.__perfPauseGameRaf === true, readback: { dropped: globalThis.__perfDroppedGameRaf || 0, pauseFlag: globalThis.__perfPauseGameRaf === true } })).catch(() => ({ engaged: false, readback: {} }))
  };
}

export function fakeVariant() {
  return {
    apply: async () => {},
    verify: async () => ({ engaged: false, readback: { claimed: 'no-backdrop', actual: 'not-applied' } })
  };
}
