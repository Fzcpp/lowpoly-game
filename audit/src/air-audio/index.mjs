// air-audio: minimal silent WebAudio graph shim for host audio.
//
// createAudioShim({ env, output?, decodeAudioData?, sampleRate?, now? }) returns
// { AudioContext, webkitAudioContext, installOn(win), dispose, diagnostics }.
// The returned AudioContext constructor builds a recorded node graph
// (gain / oscillator / buffer-source / biquad / compressor / stereo-panner /
// delay / analyser / channel merger+splitter) whose AudioParam automation is
// captured event-by-event; nothing produces sound unless a real host sink is
// injected via output.sink. installOn(window) wires AudioContext and
// webkitAudioContext onto the given window-like object and returns an
// uninstall handle; dispose() closes every created context and removes any
// installed globals. diagnostics() snapshots context/node/buffer/decode and
// graph-edge counts plus recent automation events.
//
// Options:
//   env               virtual window / environment bag (clock, performance,
//                     decode hook). Never read from bare globals.
//   output            optional { sink } real-host sink with optional
//                     onConnect/onDisconnect/onOscillatorStart/
//                     onOscillatorStop/onBufferSourceStart/
//                     onBufferSourceStop/onStateChange hooks.
//   decodeAudioData   injected decoder (data, context) => AudioBuffer|Promise.
//                     Falls back to env.decodeAudioData / env.audioDecode,
//                     then to a silent length estimate (see audio.mjs).
//   sampleRate        context sample rate (default 48000).
//   now               clock returning seconds (tests inject a fake clock).
//   clock             object with now() returning seconds.

import {
  AudioBufferShim,
  AudioContextShim,
  AudioNodeShim,
  AudioParamShim,
  BiquadFilterNodeShim,
  BufferSourceNodeShim,
  DestinationNodeShim,
  DynamicsCompressorNodeShim,
  GainNodeShim,
  OscillatorNodeShim,
  StereoPannerNodeShim,
} from './audio.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES, createAirAudioError } from './errors.mjs';

export { AIR_AUDIO_ERROR_CODES } from './errors.mjs';
export {
  AudioBufferShim,
  AudioContextShim,
  AudioNodeShim,
  AudioParamShim,
  BiquadFilterNodeShim,
  BufferSourceNodeShim,
  DestinationNodeShim,
  DynamicsCompressorNodeShim,
  GainNodeShim,
  OscillatorNodeShim,
  StereoPannerNodeShim,
} from './audio.mjs';

const MAX_AUTOMATION_LOG = 512;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function createAudioShim(options = {}) {
  if (!options || typeof options !== 'object') {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim requires an options object');
  }
  const env = options.env === undefined || options.env === null ? {} : options.env;
  if (!isObjectLike(env)) {
    throw createAirAudioError(TypeError, CODES.INVALID_ENV,
      'createAudioShim env must be an object when provided');
  }
  const output = options.output && typeof options.output === 'object' ? options.output : null;
  const sink = output && output.sink && typeof output.sink === 'object' ? output.sink : null;
  const decodeHook = typeof options.decodeAudioData === 'function'
    ? options.decodeAudioData
    : (typeof env.decodeAudioData === 'function' ? env.decodeAudioData
      : (typeof env.audioDecode === 'function' ? env.audioDecode : null));
  const sampleRate = finiteNumber(options.sampleRate) && options.sampleRate > 0
    ? options.sampleRate
    : (finiteNumber(env.sampleRate) && env.sampleRate > 0 ? env.sampleRate : 48000);
  const nowFn = typeof options.now === 'function' ? options.now : null;
  const clock = options.clock && typeof options.clock === 'object' && typeof options.clock.now === 'function'
    ? options.clock : null;

  const contexts = new Set();
  const automationLog = [];
  let disposed = false;
  let installedWin = null;
  let previousAudioContext;
  let previousWebkitAudioContext;
  let hadAudioContext = false;
  let hadWebkitAudioContext = false;

  function recordParam(event, nodeKindHint) {
    const rec = { ...event };
    if (nodeKindHint !== undefined && rec.nodeKind === undefined) rec.nodeKind = nodeKindHint;
    automationLog.push(rec);
    if (automationLog.length > MAX_AUTOMATION_LOG) {
      automationLog.splice(0, automationLog.length - MAX_AUTOMATION_LOG);
    }
  }

  class ShimAudioContext extends AudioContextShim {
    constructor(contextOptions) {
      if (disposed) {
        throw createAirAudioError(Error, CODES.DISPOSED,
          'audio shim is disposed; cannot create a new AudioContext');
      }
      void contextOptions;
      super({
        env,
        now: nowFn,
        clock,
        sampleRate,
        sink,
        decodeAudioData: decodeHook,
        onParam: (event) => recordParam(event, undefined),
        onConnect: null,
        onDisconnect: null,
        onStateChange: null,
      });
      contexts.add(this);
    }
  }

  function diagnostics() {
    let nodeCount = 0;
    let bufferCount = 0;
    let edgeCount = 0;
    const byKind = {};
    const ctxSummaries = [];
    for (const ctx of contexts) {
      let ctxNodes = 0;
      let ctxEdges = 0;
      for (const node of ctx._nodes) {
        ctxNodes += 1;
        byKind[node.kind] = (byKind[node.kind] || 0) + 1;
        ctxEdges += node._connections.size;
      }
      // Destination connections live on source nodes; count edges from sources.
      ctxSummaries.push({
        state: ctx.state,
        sampleRate: ctx.sampleRate,
        currentTime: ctx.currentTime,
        nodes: ctxNodes,
        edges: ctxEdges,
        buffers: ctx._buffers.length,
        decodes: ctx._decodes.length,
      });
      nodeCount += ctxNodes;
      bufferCount += ctx._buffers.length;
      edgeCount += ctxEdges;
    }
    return {
      disposed,
      sampleRate,
      hasSink: Boolean(sink),
      hasDecoder: Boolean(decodeHook),
      contexts: ctxSummaries,
      contextCount: ctxSummaries.length,
      nodeCount,
      bufferCount,
      edgeCount,
      nodesByKind: byKind,
      automation: automationLog.map((e) => ({ ...e })),
      automationCount: automationLog.length,
      installed: installedWin !== null,
    };
  }

  function installOn(win) {
    if (disposed) {
      throw createAirAudioError(Error, CODES.DISPOSED, 'audio shim is disposed');
    }
    if (!isObjectLike(win)) {
      throw createAirAudioError(TypeError, CODES.INVALID_WINDOW,
        'installOn requires a window-like object');
    }
    if (installedWin === win) {
      return { uninstall, window: win, AudioContext: ShimAudioContext };
    }
    if (installedWin && installedWin !== win) uninstall();
    installedWin = win;
    hadAudioContext = 'AudioContext' in win;
    hadWebkitAudioContext = 'webkitAudioContext' in win;
    previousAudioContext = win.AudioContext;
    previousWebkitAudioContext = win.webkitAudioContext;
    try { win.AudioContext = ShimAudioContext; } catch { /* read-only window: keep handle */ }
    try { win.webkitAudioContext = ShimAudioContext; } catch { /* ignore */ }
    return { uninstall, window: win, AudioContext: ShimAudioContext };
  }

  function uninstall() {
    if (!installedWin) return;
    const win = installedWin;
    installedWin = null;
    try {
      if (hadAudioContext) {
        if (win.AudioContext === ShimAudioContext) win.AudioContext = previousAudioContext;
      } else if (win.AudioContext === ShimAudioContext) {
        delete win.AudioContext;
      }
    } catch { /* ignore read-only */ }
    try {
      if (hadWebkitAudioContext) {
        if (win.webkitAudioContext === ShimAudioContext) win.webkitAudioContext = previousWebkitAudioContext;
      } else if (win.webkitAudioContext === ShimAudioContext) {
        delete win.webkitAudioContext;
      }
    } catch { /* ignore */ }
    hadAudioContext = false;
    hadWebkitAudioContext = false;
    previousAudioContext = undefined;
    previousWebkitAudioContext = undefined;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    uninstall();
    for (const ctx of Array.from(contexts)) {
      try { ctx._dispose(); } catch { /* ignore */ }
      try { void ctx.close(); } catch { /* ignore */ }
    }
    contexts.clear();
    automationLog.length = 0;
  }

  return {
    AudioContext: ShimAudioContext,
    webkitAudioContext: ShimAudioContext,
    installOn,
    uninstall,
    dispose,
    diagnostics,
    get disposed() { return disposed; },
  };
}

export default createAudioShim;
