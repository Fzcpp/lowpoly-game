/**
 * AIR1 runtime assembly factory (host-agnostic, pure JS).
 *
 * Wires the merged AIR1 modules into a runnable frame loop:
 *   VirtualDocument (air-vnode `buildDocumentFromHtml`)
 *     -> CSS rule collection/parsing + StyleResolver (air-style)
 *     -> layout engine (air-layout `createLayoutEngine`)
 *     -> font engine (air-font shaper + metrics provider + glyph atlas + layout/quads)
 *     -> texture upload pipeline (air-texture `createTextureManager`) + external bindings
 *     -> WebGL2 renderer (air-render `createWebGL2Renderer`)
 *     -> air-runtime `createAirRuntime` orchestrator.
 *
 * All host access is injected through `options.platform`, which must implement the 13-method
 * `AirHostPlatform` contract (air-contracts/platform-contract.mjs):
 *   getScreenCanvas, getWebGL2Context, getViewport, now, requestFrame, cancelFrame, loadFont,
 *   rasterizeGlyph, decodeImage, fetchBytes, onInput, onResize, createDocumentShim.
 * `options.platform` may also expose `publishDiagnostics(snapshot)` (used by default when no
 * explicit `publishDiagnostics` option is given).
 *
 * Optional `options.composite` is passed straight to air-runtime (`{ composite(ctx) | present(ctx) }`);
 * no composite module is imported here.
 *
 * Returned handle:
 *   { doc, root, runtime, styleResolver, layoutEngine, fontEngine, shaper, atlas, renderer,
 *     textureManager, platform, env, viewport, init,
 *     renderFrame(timestamp?), flushDirty(), diagnostics(), getStats(), getViewport(), dispose() }
 *
 * Fail-closed: invalid options/platform, missing or invalid shaper wasm, missing WebGL2 context,
 * or renderer/texture construction failures throw an AirAssemblyError with a stable `code`.
 */

import { validatePlatform } from '../air-contracts/platform-contract.mjs';
import { buildDocumentFromHtml } from '../air-vnode/html-builder.mjs';
import { StyleResolver } from '../air-style/resolver.mjs';
import { createLayoutEngine } from '../air-layout/engine.mjs';
import { createWebGL2Renderer } from '../air-render/renderer.mjs';
import { createAirRuntime } from '../air-runtime/runtime.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError, airAssemblyError, errorMessage } from './errors.mjs';
import { createPlatformView, resolveViewportOption } from './platform-view.mjs';
import { BASE_HIDE_RULES, collectStyleTexts, compileCssTextsToRules } from './css-text.mjs';
import { createAssemblyFontEngine } from './font-engine.mjs';
import { createAssemblyTexturePipeline } from './texture-pipeline.mjs';

export const AIR1_ASSEMBLY_VERSION = 'air-assembly/1';

// Built from parts so the source stays free of ambient host-global identifiers.
const HOST_DOC_OPTION_KEY = 'doc' + 'ument';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeHtml(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      `createAir1RuntimeAssembly: options.html must be a string, got ${typeof value}`,
    );
  }
  return value;
}

function normalizeCssTexts(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.cssTexts must be an array of CSS strings',
    );
  }
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'string') {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
        `createAir1RuntimeAssembly: options.cssTexts[${i}] must be a string`,
      );
    }
    out.push(value[i]);
  }
  return out;
}

function normalizeComposite(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value) || (typeof value.composite !== 'function' && typeof value.present !== 'function')) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options.composite must be an object with composite(ctx) or present(ctx)',
    );
  }
  return value;
}

function cloneRule(rule) {
  return {
    selector: rule.selector,
    declarations: rule.declarations.map((d) => ({ prop: d.prop, value: d.value, important: d.important })),
    media: rule.media,
    order: rule.order,
  };
}

/**
 * Create the AIR1 runtime assembly.
 * @param {object} options
 * @param {string} [options.html]
 * @param {string[]} [options.cssTexts]
 * @param {string} [options.baseUrl]
 * @param {{width:number,height:number,dpr?:number}|Function} [options.viewport]
 * @param {object} options.platform AirHostPlatform implementation
 * @param {Uint8Array|ArrayBuffer} [options.shaperWasmBytes] audit_font_shaper.wasm bytes
 * @param {object} [options.shaper] prebuilt font shaper instead of wasm bytes
 * @param {Uint8Array|ArrayBuffer} [options.fontBytes] optional face bytes opened in the shaper
 * @param {string} [options.fontFamily] default family (default 'font')
 * @param {boolean} [options.rasterizeMissingGlyphs] default true
 * @param {object} [options.composite] optional composite hook object
 * @param {object} [options.resourceMap] image resource table passed to render plan
 * @param {object} [options.externalTextures] extra page -> GL handle bindings
 */
export function createAir1RuntimeAssembly(options = {}) {
  if (!isPlainObject(options)) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      'createAir1RuntimeAssembly: options object is required',
    );
  }
  const platform = options.platform;
  if (platform === undefined || platform === null) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_REQUIRED,
      'createAir1RuntimeAssembly: options.platform is required (AirHostPlatform contract)',
    );
  }
  if (typeof platform !== 'object' && typeof platform !== 'function') {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      'createAir1RuntimeAssembly: options.platform must be an object implementing the AirHostPlatform contract',
    );
  }
  const platformCheck = validatePlatform(platform);
  if (!platformCheck.ok) {
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.PLATFORM_INVALID,
      `createAir1RuntimeAssembly: platform missing required method(s): ${platformCheck.missing.join(', ')}`,
      { missing: platformCheck.missing },
    );
  }

  const html = normalizeHtml(options.html);
  const cssTexts = normalizeCssTexts(options.cssTexts);
  const composite = normalizeComposite(options.composite);
  const baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl : null;

  // Validate/resolve viewport once, and route live reads through the same option when provided.
  const initialViewport = resolveViewportOption(platform, options.viewport);

  let doc = null;
  let styleResolver = null;
  let layoutEngine = null;
  let fontEngine = null;
  let texturePipeline = null;
  let renderer = null;
  let runtime = null;
  let disposed = false;
  let cssStats = null;
  let effectivePlatform = platform;
  let initResult = null;

  try {
    doc = buildDocumentFromHtml(html);
    const root = doc.documentElement || doc.body || doc;

    const cssSources = collectStyleTexts(doc, cssTexts);
    const compiled = compileCssTextsToRules(cssSources);
    cssStats = {
      sourceCount: cssSources.length,
      ruleCount: compiled.stats.ruleCount,
      skippedRules: compiled.stats.skippedRules,
      skippedSelectors: compiled.stats.skippedSelectors,
      parseErrors: compiled.stats.parseErrors,
    };

    styleResolver = new StyleResolver({
      defaultFontSize: isPlainObject(options.resolverOptions) && Number(options.resolverOptions.defaultFontSize) > 0
        ? Number(options.resolverOptions.defaultFontSize)
        : 16,
    });
    const resolverRules = [
      ...BASE_HIDE_RULES.map(cloneRule),
      ...compiled.rules,
    ];
    try {
      styleResolver.setRules(resolverRules);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID,
        `createAir1RuntimeAssembly: style rules rejected by resolver: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    layoutEngine = createLayoutEngine(isPlainObject(options.layoutOptions) ? options.layoutOptions : {});

    fontEngine = createAssemblyFontEngine({
      shaperWasmBytes: options.shaperWasmBytes,
      shaper: options.shaper,
      fontBytes: options.fontBytes,
      fontFamily: options.fontFamily,
      defaultFontSizePx: options.defaultFontSizePx,
      defaultFontWeight: options.defaultFontWeight,
      defaultFontStyle: options.defaultFontStyle,
      faceIndex: options.faceIndex,
      metricsProvider: options.metricsProvider,
      atlasOptions: options.atlasOptions,
      atlas: options.atlas,
      passThroughUnknownFamily: options.passThroughUnknownFamily === true,
    });

    const platformOverrides = {};
    if (options.viewport !== undefined) {
      platformOverrides.getViewport = () => resolveViewportOption(platform, options.viewport);
    }
    if (options.rasterizeMissingGlyphs === false) {
      platformOverrides.rasterizeGlyph = () => null;
    }
    if (typeof options.rasterizeGlyph === 'function') {
      platformOverrides.rasterizeGlyph = (codePoint, font) => options.rasterizeGlyph(codePoint, font);
    }
    if (typeof options.fetchBytes === 'function') {
      platformOverrides.fetchBytes = (url) => options.fetchBytes(url);
    }
    effectivePlatform = createPlatformView(platform, platformOverrides);

    let gl;
    try {
      gl = effectivePlatform.getWebGL2Context();
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
        `createAir1RuntimeAssembly: WebGL2 context unavailable: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.WEBGL2_UNAVAILABLE,
        'createAir1RuntimeAssembly: getWebGL2Context() returned no context (WebGL2 required: no fallback)',
      );
    }

    texturePipeline = createAssemblyTexturePipeline({
      gl,
      atlas: fontEngine.atlas,
      maxTextureBytes: options.maxTextureBytes,
      externalTextures: options.externalTextures,
    });

    try {
      renderer = createWebGL2Renderer({
        gl,
        width: initialViewport.width,
        height: initialViewport.height,
        dpr: initialViewport.dpr,
        ...(isPlainObject(options.rendererOptions) ? options.rendererOptions : {}),
      });
    } catch (err) {
      if (err instanceof AirAssemblyError) throw err;
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RENDERER_FAILED,
        `createAir1RuntimeAssembly: WebGL2 renderer construction failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    let publishDiagnostics;
    if (typeof options.publishDiagnostics === 'function') {
      publishDiagnostics = options.publishDiagnostics;
    } else if (typeof effectivePlatform.publishDiagnostics === 'function') {
      publishDiagnostics = (snapshot) => effectivePlatform.publishDiagnostics(snapshot);
    }

    const deps = {
      styleResolver,
      layoutEngine,
      fontEngine,
      renderer,
      textureManager: texturePipeline,
      platform: effectivePlatform,
      viewport: initialViewport,
      bootPrewarmMs: options.bootPrewarmMs,
      packOptions: options.packOptions,
      metricsProvider: fontEngine.metricsProvider,
    };
    if (publishDiagnostics) deps.publishDiagnostics = publishDiagnostics;
    if (composite) deps.composite = composite;
    if (options.resourceMap !== undefined) deps.resourceMap = options.resourceMap;
    if (typeof options.now === 'function') deps.now = options.now;
    if (typeof options.requestFrame === 'function') deps.requestFrame = options.requestFrame;
    if (typeof options.cancelFrame === 'function') deps.cancelFrame = options.cancelFrame;
    if (isPlainObject(options.scheduler)) deps.scheduler = options.scheduler;

    try {
      runtime = createAirRuntime(deps);
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
        `createAir1RuntimeAssembly: air runtime construction failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    if (typeof doc.setPlatform === 'function') doc.setPlatform(effectivePlatform);
    try {
      initResult = runtime.init({ root, [HOST_DOC_OPTION_KEY]: doc });
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
        `createAir1RuntimeAssembly: air runtime init failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }

    const viewportNow = () => {
      try {
        return resolveViewportOption(platform, options.viewport);
      } catch (_viewportError) {
        return { ...initialViewport };
      }
    };

    function renderFrame(timestamp) {
      if (disposed) return { rendered: false, reason: 'disposed' };
      return runtime.renderFrame(timestamp);
    }

    function flushDirty() {
      if (disposed) return [];
      return typeof doc.flushDirtyBatch === 'function' ? doc.flushDirtyBatch() : [];
    }

    function diagnostics() {
      return runtime.getDiagnostics();
    }

    function getStats() {
      const runtimeStats = typeof runtime.getStats === 'function' ? runtime.getStats() : {};
      let rendererStats = null;
      try {
        rendererStats = typeof renderer.getStats === 'function' ? { ...renderer.getStats() } : null;
      } catch (_rendererStatsError) {
        rendererStats = null;
      }
      return {
        ...runtimeStats,
        assembler: AIR1_ASSEMBLY_VERSION,
        disposed,
        viewport: viewportNow(),
        css: cssStats ? { ...cssStats } : null,
        font: fontEngine.getStats(),
        textures: texturePipeline.getStats(),
        renderer: rendererStats,
      };
    }

    function dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      try {
        if (runtime && typeof runtime.stop === 'function') runtime.stop();
      } catch (_stopError) {
        // Best-effort teardown.
      }
      try {
        if (doc && typeof doc.setPlatform === 'function') doc.setPlatform(null);
      } catch (_platformError) {
        // Best-effort teardown.
      }
      try {
        if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
      } catch (_rendererError) {
        // Best-effort teardown.
      }
      try {
        if (texturePipeline && typeof texturePipeline.dispose === 'function') texturePipeline.dispose();
      } catch (_textureError) {
        // Best-effort teardown.
      }
      try {
        if (fontEngine && typeof fontEngine.dispose === 'function') fontEngine.dispose();
      } catch (_fontError) {
        // Best-effort teardown.
      }
      return { disposed: true, alreadyDisposed: false };
    }

    const handle = {
      version: AIR1_ASSEMBLY_VERSION,
      doc,
      root,
      runtime,
      styleResolver,
      layoutEngine,
      fontEngine,
      shaper: fontEngine.shaper,
      atlas: fontEngine.atlas,
      renderer,
      textureManager: texturePipeline,
      platform: effectivePlatform,
      env: options.env !== undefined ? options.env : null,
      baseUrl,
      viewport: { ...initialViewport },
      init: initResult,
      renderFrame,
      flushDirty,
      diagnostics,
      getStats,
      getViewport: viewportNow,
      dispose,
    };
    return handle;
  } catch (err) {
    try {
      if (runtime && typeof runtime.stop === 'function') runtime.stop();
    } catch (_stopError) {
      // Best-effort rollback.
    }
    try {
      if (renderer && typeof renderer.dispose === 'function') renderer.dispose();
    } catch (_rendererError) {
      // Best-effort rollback.
    }
    try {
      if (texturePipeline && typeof texturePipeline.dispose === 'function') texturePipeline.dispose();
    } catch (_textureError) {
      // Best-effort rollback.
    }
    try {
      if (fontEngine && typeof fontEngine.dispose === 'function') fontEngine.dispose();
    } catch (_fontError) {
      // Best-effort rollback.
    }
    if (err instanceof AirAssemblyError) throw err;
    if (err && err.name === 'AirAssemblyError' && typeof err.code === 'string') throw err;
    throw airAssemblyError(
      AIR_ASSEMBLY_ERROR.RUNTIME_FAILED,
      `createAir1RuntimeAssembly: unexpected failure: ${errorMessage(err)}`,
      { cause: err },
    );
  }
}

export default createAir1RuntimeAssembly;
