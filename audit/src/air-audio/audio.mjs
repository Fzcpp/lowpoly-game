// Minimal silent WebAudio graph shim for host audio.
//
// createAudioShim({ env, output?, decodeAudioData?, sampleRate?, now? }) returns
// { AudioContext, webkitAudioContext, installOn(win), dispose, diagnostics }.
//
// Without an injected output (or output.sink) every node is recorded only:
// graph connections, AudioParam automation events, oscillator / buffer-source
// start/stop lifecycles and decoded buffers live in shim diagnostics with zero
// audible output. With output.sink (a plain object carrying optional
// onOscillator / onBufferSource / onDestinationConnect / onStateChange hooks)
// the same calls are additionally mirrored to the real host sink.
//
// Context clock: currentTime is derived from the injected now() (seconds)
// or env clock / performance.now, frozen while suspended/closed.
// decodeAudioData delegates to options.decodeAudioData (or env decode hook)
// when provided; otherwise it estimates a silent buffer from byte length and
// records a decode-diagnostic. Invalid arguments fail closed with structured
// AirAudioError codes (see errors.mjs); nothing touches bare host globals and
// no Node builtins are imported, so the module runs in browsers and Node.

import { AIR_AUDIO_ERROR_CODES as CODES, createAirAudioError } from './errors.mjs';

const DEFAULT_SAMPLE_RATE = 48000;
const NODE_KINDS = new Set([
  'destination', 'gain', 'oscillator', 'buffer-source', 'biquad-filter',
  'dynamics-compressor', 'stereo-panner',
]);
const BIQUAD_TYPES = new Set([
  'lowpass', 'highpass', 'bandpass', 'lowshelf', 'highshelf', 'peaking', 'notch', 'allpass',
]);
const OSC_TYPES = new Set(['sine', 'square', 'sawtooth', 'triangle', 'custom']);

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function coerceFinite(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampParamValue(value, min, max, fallback) {
  const n = coerceFinite(value);
  if (n === null) return fallback;
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

// ---------------------------------------------------------------------------
// AudioBuffer
// ---------------------------------------------------------------------------

export class AudioBufferShim {
  constructor(init) {
    const count = init && Number.isInteger(init.numberOfChannels) && init.numberOfChannels > 0
      ? init.numberOfChannels : 1;
    this._numberOfChannels = count;
    this._sampleRate = init && finiteNumber(init.sampleRate) && init.sampleRate > 0
      ? init.sampleRate : DEFAULT_SAMPLE_RATE;
    this._channelData = init && init.channelData
      ? init.channelData
      : Array.from({ length: count }, () => new Float32Array(0));
    this._length = this._channelData.length > 0 ? this._channelData[0].length : 0;
  }

  get numberOfChannels() { return this._numberOfChannels; }
  get length() { return this._length; }
  get sampleRate() { return this._sampleRate; }
  get duration() { return this._length / this._sampleRate; }

  getChannelData(channel) {
    const index = Number(channel);
    if (!Number.isInteger(index) || index < 0 || index >= this._channelData.length) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'getChannelData channel out of range', { channel: channel });
    }
    return this._channelData[index];
  }

  copyFromChannel(dest, channel) {
    const src = this.getChannelData(channel);
    if (!dest || typeof dest.length !== 'number') {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'copyFromChannel requires a typed-array destination');
    }
    dest.set(src.subarray(0, Math.min(dest.length, src.length)));
  }

  copyToChannel(src, channel) {
    const dest = this.getChannelData(channel);
    if (!src || typeof src.length !== 'number') {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'copyToChannel requires a typed-array source');
    }
    dest.set(src.subarray(0, Math.min(dest.length, src.length)));
  }
}

// ---------------------------------------------------------------------------
// AudioParam with recorded automation
// ---------------------------------------------------------------------------

export class AudioParamShim {
  constructor(owner, name, intrinsic, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    this._owner = owner;
    this._name = name;
    this._intrinsic = intrinsic;
    this._minValue = o.minValue;
    this._maxValue = o.maxValue;
    this._value = intrinsic;
    this._events = [];
    this._onEvent = typeof o.onEvent === 'function' ? o.onEvent : null;
  }

  get value() { return this._value; }

  set value(next) {
    const n = coerceFinite(next);
    if (n === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'AudioParam value must be a finite number', { param: this._name, value: next });
    }
    this._value = clampParamValue(n, this._minValue, this._maxValue, this._value);
    this._record({ type: 'set-value', value: this._value });
  }

  get defaultValue() { return this._intrinsic; }
  get minValue() { return this._minValue === undefined ? -Infinity : this._minValue; }
  get maxValue() { return this._maxValue === undefined ? Infinity : this._maxValue; }

  _record(event) {
    const ownerKind = this._owner && this._owner._kind ? this._owner._kind : undefined;
    const rec = ownerKind === undefined
      ? { param: this._name, ...event }
      : { nodeKind: ownerKind, param: this._name, ...event };
    this._events.push(rec);
    if (this._onEvent) {
      try { this._onEvent(rec); } catch { /* diagnostics sink must not break automation */ }
    }
    return this;
  }

  _requireTime(method, time) {
    const t = coerceFinite(time);
    if (t === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        method + ' requires a finite time', { param: this._name });
    }
    return t;
  }

  setValueAtTime(value, time) {
    const v = coerceFinite(value);
    const t = this._requireTime('setValueAtTime', time);
    if (v === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setValueAtTime value must be a finite number', { param: this._name });
    }
    return this._record({ type: 'setValueAtTime', value: clampParamValue(v, this._minValue, this._maxValue, v), time: t });
  }

  linearRampToValueAtTime(value, time) {
    const v = coerceFinite(value);
    const t = this._requireTime('linearRampToValueAtTime', time);
    if (v === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'linearRampToValueAtTime value must be a finite number', { param: this._name });
    }
    return this._record({ type: 'linearRampToValueAtTime', value: clampParamValue(v, this._minValue, this._maxValue, v), time: t });
  }

  exponentialRampToValueAtTime(value, time) {
    const v = coerceFinite(value);
    const t = this._requireTime('exponentialRampToValueAtTime', time);
    if (v === null || v === 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'exponentialRampToValueAtTime requires a non-zero finite value', { param: this._name });
    }
    if (this._value <= 0) {
      throw createAirAudioError(Error, CODES.INVALID_STATE,
        'exponentialRampToValueAtTime requires a positive starting value', { param: this._name });
    }
    return this._record({ type: 'exponentialRampToValueAtTime', value: clampParamValue(v, this._minValue, this._maxValue, v), time: t });
  }

  setTargetAtTime(target, startTime, timeConstant) {
    const v = coerceFinite(target);
    const t = this._requireTime('setTargetAtTime', startTime);
    const tc = coerceFinite(timeConstant);
    if (v === null || tc === null || tc < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setTargetAtTime requires finite target/startTime and a non-negative timeConstant', { param: this._name });
    }
    return this._record({ type: 'setTargetAtTime', value: clampParamValue(v, this._minValue, this._maxValue, v), time: t, timeConstant: tc });
  }

  cancelScheduledValues(time) {
    const t = time === undefined ? 0 : this._requireTime('cancelScheduledValues', time);
    this._events = this._events.filter((e) => !(typeof e.time === 'number' && e.time >= t));
    return this._record({ type: 'cancelScheduledValues', time: t });
  }

  cancelAndHoldAtTime(time) {
    const t = this._requireTime('cancelAndHoldAtTime', time);
    this._events = this._events.filter((e) => !(typeof e.time === 'number' && e.time > t));
    return this._record({ type: 'cancelAndHoldAtTime', time: t });
  }

  setValueCurveAtTime(values, startTime, duration) {
    const t = this._requireTime('setValueCurveAtTime', startTime);
    const d = coerceFinite(duration);
    if (!values || typeof values.length !== 'number' || d === null || d < 0) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setValueCurveAtTime requires curve values, startTime and duration', { param: this._name });
    }
    return this._record({ type: 'setValueCurveAtTime', values: Array.from(values), time: t, duration: d });
  }

  // Snapshot of recorded automation events (for tests / diagnostics).
  getEvents() {
    return this._events.map((e) => ({ ...e }));
  }

  _clearEvents() {
    this._events.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Audio nodes
// ---------------------------------------------------------------------------

let nextNodeId = 1;

function brandNode(node) {
  Object.defineProperty(node, '__airAudio', {
    value: true, enumerable: false, configurable: true,
  });
  Object.defineProperty(node, '__airAudioId', {
    value: nextNodeId, enumerable: false, configurable: true,
  });
  nextNodeId += 1;
  return node;
}

export class AudioNodeShim {
  constructor(context, kind, opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    this._context = context;
    this._kind = kind;
    this._connections = new Set();
    this._inputs = [];
    this._onConnect = typeof o.onConnect === 'function' ? o.onConnect : null;
    this._onDisconnect = typeof o.onDisconnect === 'function' ? o.onDisconnect : null;
    this.channelCount = o.channelCount === undefined ? 2 : Number(o.channelCount);
    this.channelCountMode = o.channelCountMode || 'max';
    this.channelInterpretation = o.channelInterpretation || 'speakers';
    brandNode(this);
  }

  get context() { return this._context; }
  get kind() { return this._kind; }

  connect(destination, output, input) {
    // output/input selectors are accepted for signature compatibility but the
    // silent graph records a single edge per (source, destination) pair.
    void output; void input;
    if (!isObjectLike(destination) || destination.__airAudio !== true) {
      throw createAirAudioError(TypeError, CODES.INVALID_NODE,
        'connect requires an audio node destination', { kind: this._kind });
    }
    if (this._context && this._context._state === 'closed') {
      throw createAirAudioError(Error, CODES.CLOSED,
        'cannot connect on a closed context', { kind: this._kind });
    }
    this._connections.add(destination);
    if (!destination._inputs.includes(this)) destination._inputs.push(this);
    if (this._onConnect) {
      try { this._onConnect(this, destination); } catch { /* graph recording stays fail-safe */ }
    }
    return destination;
  }

  disconnect(destination, output, input) {
    void output; void input;
    if (destination !== undefined && destination !== null) {
      if (!isObjectLike(destination) || destination.__airAudio !== true) {
        throw createAirAudioError(TypeError, CODES.INVALID_NODE,
          'disconnect requires an audio node destination or no argument', { kind: this._kind });
      }
      if (!this._connections.has(destination)) {
        throw createAirAudioError(Error, CODES.NOT_CONNECTED,
          'node is not connected to the given destination', { kind: this._kind });
      }
      this._connections.delete(destination);
      destination._inputs = destination._inputs.filter((n) => n !== this);
    } else {
      for (const dest of this._connections) {
        dest._inputs = dest._inputs.filter((n) => n !== this);
      }
      this._connections.clear();
    }
    if (this._onDisconnect) {
      try { this._onDisconnect(this, destination || null); } catch { /* fail-safe */ }
    }
    return this;
  }

  getConnections() {
    return Array.from(this._connections);
  }

  getInputs() {
    return Array.from(this._inputs);
  }
}

export class GainNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'gain', hooks);
    this.gain = new AudioParamShim(this, 'gain', 1, {
      minValue: -Infinity, maxValue: Infinity,
      onEvent: hooks && hooks.onParam,
    });
  }
}

export class OscillatorNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'oscillator', hooks);
    this._type = 'sine';
    this.frequency = new AudioParamShim(this, 'frequency', 440, {
      minValue: 0, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this.detune = new AudioParamShim(this, 'detune', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this._started = false;
    this._stopped = false;
    this._endedFired = false;
    this.onended = null;
    this._onStart = hooks && hooks.onOscillatorStart;
    this._onStop = hooks && hooks.onOscillatorStop;
  }

  get type() { return this._type; }
  set type(next) {
    const t = String(next);
    if (!OSC_TYPES.has(t)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'unsupported oscillator type: ' + t, { type: t });
    }
    this._type = t;
  }

  start(when) {
    if (this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'oscillator start() called more than once', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    if (t === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'oscillator start time must be finite', { kind: this.kind });
    }
    this._started = true;
    this._startTime = t;
    if (typeof this._onStart === 'function') {
      try { this._onStart(this, t); } catch { /* sink errors never break the graph */ }
    }
    return this;
  }

  stop(when) {
    if (!this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'oscillator stop() called before start()', { kind: this.kind });
    }
    if (this._stopped) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'oscillator stop() called more than once', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    if (t === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'oscillator stop time must be finite', { kind: this.kind });
    }
    this._stopped = true;
    this._stopTime = t;
    if (typeof this._onStop === 'function') {
      try { this._onStop(this, t); } catch { /* fail-safe */ }
    }
    this._fireEndedSoon();
    return this;
  }

  _fireEndedSoon() {
    if (this._endedFired) return;
    this._endedFired = true;
    const fire = () => {
      if (typeof this.onended === 'function') {
        try { this.onended.call(this); } catch { /* listener errors isolated */ }
      }
    };
    Promise.resolve().then(fire);
  }

  setPeriodicWave(wave) {
    if (!wave || typeof wave !== 'object') {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'setPeriodicWave requires a periodic wave object');
    }
    this._periodicWave = wave;
    return this;
  }
}

export class BufferSourceNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'buffer-source', hooks);
    this.buffer = null;
    this.loop = false;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.playbackRate = new AudioParamShim(this, 'playbackRate', 1, {
      minValue: 0, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this.detune = new AudioParamShim(this, 'detune', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: hooks && hooks.onParam,
    });
    this._started = false;
    this._stopped = false;
    this._endedFired = false;
    this.onended = null;
    this._onStart = hooks && hooks.onBufferSourceStart;
    this._onStop = hooks && hooks.onBufferSourceStop;
  }

  start(when, offset, duration) {
    if (this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'buffer source start() called more than once (one-shot node)', { kind: this.kind });
    }
    if (this.buffer === null || this.buffer === undefined) {
      throw createAirAudioError(Error, CODES.INVALID_STATE,
        'buffer source start() requires a buffer', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    const off = offset === undefined ? 0 : coerceFinite(offset);
    const dur = duration === undefined ? null : coerceFinite(duration);
    if (t === null || off === null || (duration !== undefined && dur === null)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source start times must be finite', { kind: this.kind });
    }
    this._started = true;
    this._startTime = t;
    this._startOffset = off;
    this._startDuration = dur;
    if (typeof this._onStart === 'function') {
      try { this._onStart(this, { when: t, offset: off, duration: dur }); } catch { /* fail-safe */ }
    }
    return this;
  }

  stop(when) {
    if (!this._started) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'buffer source stop() called before start()', { kind: this.kind });
    }
    if (this._stopped) {
      throw createAirAudioError(Error, CODES.INVALID_LIFECYCLE,
        'buffer source stop() called more than once', { kind: this.kind });
    }
    const t = when === undefined ? (this._context ? this._context.currentTime : 0)
      : coerceFinite(when);
    if (t === null) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'buffer source stop time must be finite', { kind: this.kind });
    }
    this._stopped = true;
    this._stopTime = t;
    if (typeof this._onStop === 'function') {
      try { this._onStop(this, t); } catch { /* fail-safe */ }
    }
    this._fireEndedSoon();
    return this;
  }

  _fireEndedSoon() {
    if (this._endedFired) return;
    this._endedFired = true;
    const fire = () => {
      if (typeof this.onended === 'function') {
        try { this.onended.call(this); } catch { /* isolated */ }
      }
    };
    Promise.resolve().then(fire);
  }
}

export class BiquadFilterNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'biquad-filter', hooks);
    this._type = 'lowpass';
    const onParam = hooks && hooks.onParam;
    this.frequency = new AudioParamShim(this, 'frequency', 350, {
      minValue: 0, maxValue: Infinity, onEvent: onParam,
    });
    this.Q = new AudioParamShim(this, 'Q', 1, {
      minValue: -Infinity, maxValue: Infinity, onEvent: onParam,
    });
    this.detune = new AudioParamShim(this, 'detune', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: onParam,
    });
    this.gain = new AudioParamShim(this, 'gain', 0, {
      minValue: -Infinity, maxValue: Infinity, onEvent: onParam,
    });
  }

  get type() { return this._type; }
  set type(next) {
    const t = String(next);
    if (!BIQUAD_TYPES.has(t)) {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'unsupported biquad filter type: ' + t, { type: t });
    }
    this._type = t;
  }

  getFrequencyResponse(frequencyHz, magResponse, phaseResponse) {
    if (!magResponse || typeof magResponse.length !== 'number'
      || !phaseResponse || typeof phaseResponse.length !== 'number') {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'getFrequencyResponse requires two output arrays');
    }
    void frequencyHz;
    for (let i = 0; i < magResponse.length; i += 1) magResponse[i] = 1;
    for (let i = 0; i < phaseResponse.length; i += 1) phaseResponse[i] = 0;
  }
}

export class DynamicsCompressorNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'dynamics-compressor', hooks);
    const onParam = hooks && hooks.onParam;
    this.threshold = new AudioParamShim(this, 'threshold', -24, { onEvent: onParam });
    this.knee = new AudioParamShim(this, 'knee', 30, { onEvent: onParam });
    this.ratio = new AudioParamShim(this, 'ratio', 12, { onEvent: onParam });
    this.attack = new AudioParamShim(this, 'attack', 0.003, { onEvent: onParam });
    this.release = new AudioParamShim(this, 'release', 0.25, { onEvent: onParam });
    this._reduction = 0;
  }

  get reduction() { return this._reduction; }
}

export class StereoPannerNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'stereo-panner', hooks);
    this.pan = new AudioParamShim(this, 'pan', 0, {
      minValue: -1, maxValue: 1, onEvent: hooks && hooks.onParam,
    });
  }
}

export class DestinationNodeShim extends AudioNodeShim {
  constructor(context, hooks) {
    super(context, 'destination', hooks);
    this.maxChannelCount = 2;
  }
}

// ---------------------------------------------------------------------------
// AudioContext
// ---------------------------------------------------------------------------

export class AudioContextShim {
  constructor(deps) {
    const d = deps && typeof deps === 'object' ? deps : {};
    this._deps = d;
    this._sampleRate = finiteNumber(d.sampleRate) && d.sampleRate > 0
      ? d.sampleRate : DEFAULT_SAMPLE_RATE;
    this._state = 'running';
    this._closed = false;
    this._baseTime = 0;
    this._baseNow = this._rawNow();
    this._nodes = new Set();
    this._buffers = [];
    this._decodes = [];
    this._onStateChange = typeof d.onStateChange === 'function' ? d.onStateChange : null;
    this._onParam = typeof d.onParam === 'function' ? d.onParam : null;
    this._onConnect = typeof d.onConnect === 'function' ? d.onConnect : null;
    this._onDisconnect = typeof d.onDisconnect === 'function' ? d.onDisconnect : null;
    this._sink = d.sink && typeof d.sink === 'object' ? d.sink : null;
    this.destination = new DestinationNodeShim(this, {
      onConnect: (src, dest) => this._noteConnect(src, dest),
      onDisconnect: (src, dest) => this._noteDisconnect(src, dest),
    });
    this._track(this.destination);
    this._listener = null;
    this.onstatechange = null;
    this._hooks = {
      onParam: (event) => {
        if (this._onParam) { try { this._onParam(event); } catch { /* fail-safe */ } }
      },
      onConnect: (src, dest) => this._noteConnect(src, dest),
      onDisconnect: (src, dest) => this._noteDisconnect(src, dest),
      onOscillatorStart: (node, when) => {
        if (this._sink && typeof this._sink.onOscillatorStart === 'function') {
          try { this._sink.onOscillatorStart(node, when); } catch { /* sink fail-safe */ }
        }
      },
      onOscillatorStop: (node, when) => {
        if (this._sink && typeof this._sink.onOscillatorStop === 'function') {
          try { this._sink.onOscillatorStop(node, when); } catch { /* fail-safe */ }
        }
      },
      onBufferSourceStart: (node, info) => {
        if (this._sink && typeof this._sink.onBufferSourceStart === 'function') {
          try { this._sink.onBufferSourceStart(node, info); } catch { /* fail-safe */ }
        }
      },
      onBufferSourceStop: (node, when) => {
        if (this._sink && typeof this._sink.onBufferSourceStop === 'function') {
          try { this._sink.onBufferSourceStop(node, when); } catch { /* fail-safe */ }
        }
      },
    };
  }

  _rawNow() {
    const nowFn = this._deps.now;
    if (typeof nowFn === 'function') {
      // Injected now() returns seconds (the AudioContext time base).
      const v = coerceFinite(nowFn());
      if (v !== null) return v;
    }
    if (this._deps.clock && typeof this._deps.clock.now === 'function') {
      const v = coerceFinite(this._deps.clock.now());
      if (v !== null) return v;
    }
    const env = this._deps.env && typeof this._deps.env === 'object' ? this._deps.env : null;
    if (env && env.performance && typeof env.performance.now === 'function') {
      const v = coerceFinite(env.performance.now());
      if (v !== null) return v / 1000;
    }
    if (env && typeof env.now === 'function') {
      const v = coerceFinite(env.now());
      if (v !== null) return v;
    }
    return 0;
  }

  _track(node) {
    this._nodes.add(node);
    return node;
  }

  _noteConnect(src, dest) {
    if (this._sink && typeof this._sink.onConnect === 'function') {
      try { this._sink.onConnect(src, dest); } catch { /* fail-safe */ }
    }
    if (this._onConnect) { try { this._onConnect(src, dest); } catch { /* fail-safe */ } }
  }

  _noteDisconnect(src, dest) {
    if (this._sink && typeof this._sink.onDisconnect === 'function') {
      try { this._sink.onDisconnect(src, dest); } catch { /* fail-safe */ }
    }
    if (this._onDisconnect) { try { this._onDisconnect(src, dest); } catch { /* fail-safe */ } }
  }

  _setState(next) {
    if (this._state === next) return;
    const prev = this._state;
    // Freeze the clock at the transition instant, then rebase on resume.
    this._baseTime = this.currentTime;
    this._baseNow = this._rawNow();
    this._state = next;
    if (this._onStateChange) { try { this._onStateChange(next, prev); } catch { /* fail-safe */ } }
    if (this._sink && typeof this._sink.onStateChange === 'function') {
      try { this._sink.onStateChange(next, prev); } catch { /* fail-safe */ }
    }
    if (typeof this.onstatechange === 'function') {
      try { this.onstatechange.call(this); } catch { /* listener isolated */ }
    }
  }

  get state() { return this._state; }
  get sampleRate() { return this._sampleRate; }
  get listener() {
    if (!this._listener) {
      this._listener = {
        positionX: new AudioParamShim(this, 'positionX', 0, { onEvent: this._hooks.onParam }),
        positionY: new AudioParamShim(this, 'positionY', 0, { onEvent: this._hooks.onParam }),
        positionZ: new AudioParamShim(this, 'positionZ', 0, { onEvent: this._hooks.onParam }),
        forwardX: new AudioParamShim(this, 'forwardX', 0, { onEvent: this._hooks.onParam }),
        forwardY: new AudioParamShim(this, 'forwardY', 0, { onEvent: this._hooks.onParam }),
        forwardZ: new AudioParamShim(this, 'forwardZ', -1, { onEvent: this._hooks.onParam }),
        upX: new AudioParamShim(this, 'upX', 0, { onEvent: this._hooks.onParam }),
        upY: new AudioParamShim(this, 'upY', 0, { onEvent: this._hooks.onParam }),
        upZ: new AudioParamShim(this, 'upZ', 1, { onEvent: this._hooks.onParam }),
      };
    }
    return this._listener;
  }

  get currentTime() {
    if (this._state !== 'running') return this._baseTime;
    const delta = this._rawNow() - this._baseNow;
    return this._baseTime + (delta > 0 ? delta : 0);
  }

  get baseLatency() { return 0; }
  get outputLatency() { return 0; }

  resume() {
    if (this._state === 'closed') {
      return Promise.reject(createAirAudioError(Error, CODES.CLOSED,
        'cannot resume a closed AudioContext'));
    }
    if (this._state === 'suspended' || this._state === 'interrupted') {
      this._setState('running');
    }
    return Promise.resolve();
  }

  suspend() {
    if (this._state === 'closed') {
      return Promise.reject(createAirAudioError(Error, CODES.CLOSED,
        'cannot suspend a closed AudioContext'));
    }
    if (this._state === 'running') this._setState('suspended');
    return Promise.resolve();
  }

  close() {
    if (this._state === 'closed') return Promise.resolve();
    this._setState('closed');
    this._closed = true;
    for (const node of this._nodes) {
      try { node._connections.clear(); } catch { /* ignore */ }
      try { node._inputs.length = 0; } catch { /* ignore */ }
    }
    return Promise.resolve();
  }

  _assertOpen(method) {
    if (this._state === 'closed') {
      throw createAirAudioError(Error, CODES.CLOSED,
        'AudioContext.' + method + ' called on a closed context', { method });
    }
  }

  createGain() {
    this._assertOpen('createGain');
    return this._track(new GainNodeShim(this, this._hooks));
  }

  createOscillator() {
    this._assertOpen('createOscillator');
    return this._track(new OscillatorNodeShim(this, this._hooks));
  }

  createBufferSource() {
    this._assertOpen('createBufferSource');
    return this._track(new BufferSourceNodeShim(this, this._hooks));
  }

  createBiquadFilter() {
    this._assertOpen('createBiquadFilter');
    return this._track(new BiquadFilterNodeShim(this, this._hooks));
  }

  createDynamicsCompressor() {
    this._assertOpen('createDynamicsCompressor');
    return this._track(new DynamicsCompressorNodeShim(this, this._hooks));
  }

  createStereoPanner() {
    this._assertOpen('createStereoPanner');
    return this._track(new StereoPannerNodeShim(this, this._hooks));
  }

  createDelay(maxDelayTime) {
    this._assertOpen('createDelay');
    const node = new GainNodeShim(this, this._hooks);
    node._kind = 'delay';
    const cap = coerceFinite(maxDelayTime);
    node.delayTime = new AudioParamShim(node, 'delayTime', 0, {
      minValue: 0,
      maxValue: cap !== null && cap > 0 ? cap : 1,
      onEvent: this._hooks.onParam,
    });
    return this._track(node);
  }

  createChannelMerger(numberOfInputs) {
    this._assertOpen('createChannelMerger');
    const n = Number(numberOfInputs);
    const node = new AudioNodeShim(this, 'channel-merger', this._hooks);
    node._numberOfInputs = Number.isInteger(n) && n > 0 ? n : 1;
    return this._track(node);
  }

  createChannelSplitter(numberOfOutputs) {
    this._assertOpen('createChannelSplitter');
    const n = Number(numberOfOutputs);
    const node = new AudioNodeShim(this, 'channel-splitter', this._hooks);
    node._numberOfOutputs = Number.isInteger(n) && n > 0 ? n : 1;
    return this._track(node);
  }

  createAnalyser() {
    this._assertOpen('createAnalyser');
    const node = new AudioNodeShim(this, 'analyser', this._hooks);
    const onParam = this._hooks.onParam;
    node.fftSize = 2048;
    node.frequencyBinCount = 1024;
    node.minDecibels = -100;
    node.maxDecibels = -30;
    node.smoothingTimeConstant = 0.8;
    node._freqData = new Uint8Array(node.frequencyBinCount);
    node._timeData = new Uint8Array(node.fftSize);
    node.getFloatFrequencyData = (arr) => { if (arr) arr.fill(-100); };
    node.getFloatTimeDomainData = (arr) => { if (arr) arr.fill(0); };
    node.getByteFrequencyData = (arr) => { if (arr) arr.set(node._freqData.subarray(0, arr.length)); };
    node.getByteTimeDomainData = (arr) => { if (arr) arr.set(node._timeData.subarray(0, arr.length)); };
    void onParam;
    return this._track(node);
  }

  createBuffer(numberOfChannels, length, sampleRate) {
    this._assertOpen('createBuffer');
    const channels = Number(numberOfChannels);
    const len = Number(length);
    const rate = sampleRate === undefined ? this._sampleRate : Number(sampleRate);
    if (!Number.isInteger(channels) || channels < 1 || channels > 32) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'createBuffer numberOfChannels must be an integer in 1..32', { numberOfChannels });
    }
    if (!Number.isInteger(len) || len < 0) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'createBuffer length must be a non-negative integer', { length });
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
        'createBuffer sampleRate must be positive', { sampleRate });
    }
    const channelData = Array.from({ length: channels }, () => new Float32Array(len));
    const buffer = new AudioBufferShim({ numberOfChannels: channels, sampleRate: rate, channelData });
    this._buffers.push(buffer);
    return buffer;
  }

  async decodeAudioData(data, successCallback, errorCallback) {
    this._assertOpen('decodeAudioData');
    if (!data || typeof data.byteLength !== 'number') {
      const err = createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'decodeAudioData requires an ArrayBuffer-like value with byteLength');
      if (typeof errorCallback === 'function') {
        try { errorCallback(err); } catch { /* isolated */ }
      }
      throw err;
    }
    const decoder = this._deps.decodeAudioData
      || (this._deps.env && typeof this._deps.env.decodeAudioData === 'function'
        ? this._deps.env.decodeAudioData : null)
      || (this._deps.env && this._deps.env.audioDecode === 'function'
        ? this._deps.env.audioDecode : null);
    let buffer;
    if (typeof decoder === 'function') {
      try {
        buffer = await decoder(data, this);
      } catch (cause) {
        const err = createAirAudioError(Error, CODES.DECODE_FAILED,
          'injected decodeAudioData failed: ' + (cause && cause.message ? cause.message : String(cause)), {}, cause);
        if (typeof errorCallback === 'function') {
          try { errorCallback(err); } catch { /* isolated */ }
        }
        throw err;
      }
      if (!buffer || typeof buffer.duration !== 'number' || typeof buffer.getChannelData !== 'function') {
        // Tolerate plain { duration, sampleRate, ... } shapes by wrapping.
        if (buffer && typeof buffer === 'object' && typeof buffer.duration === 'number') {
          const len = Math.max(0, Math.floor((buffer.duration || 0) * (buffer.sampleRate || this._sampleRate)));
          const channels = Number.isInteger(buffer.numberOfChannels) && buffer.numberOfChannels > 0
            ? buffer.numberOfChannels : 1;
          buffer = new AudioBufferShim({
            numberOfChannels: channels,
            sampleRate: buffer.sampleRate || this._sampleRate,
            channelData: Array.from({ length: channels }, () => new Float32Array(len)),
          });
        } else {
          const err = createAirAudioError(Error, CODES.DECODE_FAILED,
            'injected decodeAudioData returned an invalid buffer');
          if (typeof errorCallback === 'function') {
            try { errorCallback(err); } catch { /* isolated */ }
          }
          throw err;
        }
      }
    } else {
      // No decoder injected: estimate a silent buffer. Duration derives from
      // byte length at ~16 bytes per frame (stereo 16-bit heuristic) so game
      // code reading buffer.duration still gets a positive, stable value.
      const bytes = Number(data.byteLength) || 0;
      const frames = Math.max(1, Math.floor(bytes / 4));
      buffer = new AudioBufferShim({
        numberOfChannels: 2,
        sampleRate: this._sampleRate,
        channelData: [new Float32Array(frames), new Float32Array(frames)],
      });
      this._decodes.push({ byteLength: bytes, duration: buffer.duration, via: 'silent-estimate' });
    }
    if (typeof decoder === 'function') {
      this._decodes.push({ byteLength: Number(data.byteLength) || 0, duration: buffer.duration, via: 'injected' });
    }
    this._buffers.push(buffer);
    if (typeof successCallback === 'function') {
      try { successCallback(buffer); } catch { /* isolated */ }
    }
    return buffer;
  }

  createPeriodicWave(real, imag, constraints) {
    this._assertOpen('createPeriodicWave');
    if (!real || !imag || typeof real.length !== 'number' || typeof imag.length !== 'number') {
      throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
        'createPeriodicWave requires real and imag arrays');
    }
    void constraints;
    return Object.freeze({
      real: Array.from(real), imag: Array.from(imag),
    });
  }

  getNodes(kind) {
    if (kind === undefined || kind === null) return Array.from(this._nodes);
    return Array.from(this._nodes).filter((n) => n.kind === kind);
  }

  getDecodes() {
    return this._decodes.map((d) => ({ ...d }));
  }

  // Internal teardown helper used by shim.dispose().
  _dispose() {
    for (const node of this._nodes) {
      try { node.disconnect(); } catch { /* ignore */ }
    }
    this._nodes.clear();
    this._buffers.length = 0;
  }
}
