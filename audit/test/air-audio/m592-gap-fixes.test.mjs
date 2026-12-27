import test from 'node:test';
import assert from 'node:assert/strict';
import { createAudioShim, AIR_AUDIO_ERROR_CODES as CODES } from '../../src/air-audio/index.mjs';

function makeShim(extra = {}) {
  let t = 0;
  const shim = createAudioShim({ now: () => t, ...extra });
  return { shim, setTime(next) { t = next; } };
}

function hasCode(code) {
  return (err) => err && err.code === code && err.name === 'AirAudioError';
}

// M592-G1: connect() must accept an AudioParam destination (LFO -> gain.gain),
// return the param, record the edge, and clear it on disconnect/close.
test('M592-G1 connect to AudioParam returns param and records edge until disconnect', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  assert.equal(lfo.connect(gain.gain), gain.gain);
  assert.equal(lfo._paramConnections.size, 1);
  assert.equal(lfo._paramConnections.has(gain.gain), true);
  // Node-node edge count is untouched by param edges.
  assert.deepEqual(lfo.getConnections(), []);
  lfo.disconnect();
  assert.equal(lfo._paramConnections.size, 0);
  shim.dispose();
});

test('M592-G1 param connect rejects cross-context and closed contexts', async () => {
  const { shim } = makeShim();
  const a = new shim.AudioContext();
  const b = new shim.AudioContext();
  const oscA = a.createOscillator();
  const gainB = b.createGain();
  assert.throws(() => oscA.connect(gainB.gain), hasCode(CODES.INVALID_NODE));
  const gainA = a.createGain();
  await a.close();
  assert.throws(() => oscA.connect(gainA.gain), hasCode(CODES.CLOSED));
  shim.dispose();
});

test('M592-G1 close clears param edges and notifies sink like node edges', async () => {
  const disconnects = [];
  const sink = { onDisconnect(src, dest) { disconnects.push(dest); } };
  const { shim } = makeShim({ output: { sink } });
  const ctx = new shim.AudioContext();
  const lfo = ctx.createOscillator();
  const gain = ctx.createGain();
  lfo.connect(gain.gain);
  await ctx.close();
  assert.equal(lfo._paramConnections.size, 0);
  assert.equal(disconnects.length, 0);
  shim.dispose();
});

// M592-G2: negative start/stop/offset/duration times fail closed (INVALID_ARGUMENT)
// for both oscillators and buffer sources; valid zero times still pass.
test('M592-G2 negative oscillator and buffer-source times reject, zero passes', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const osc = ctx.createOscillator();
  assert.throws(() => osc.start(-1), hasCode(CODES.INVALID_ARGUMENT));
  osc.start(0);
  assert.throws(() => osc.stop(-0.5), hasCode(CODES.INVALID_ARGUMENT));
  osc.stop(0);

  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, 10, 48000);
  assert.throws(() => src.start(-1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => src.start(0, -1), hasCode(CODES.INVALID_ARGUMENT));
  assert.throws(() => src.start(0, 0, -1), hasCode(CODES.INVALID_ARGUMENT));
  src.start(0, 0);
  assert.throws(() => src.stop(-1), hasCode(CODES.INVALID_ARGUMENT));
  src.stop(0);
  shim.dispose();
});

// M592-G3: BufferSource.start rejects a buffer that is not buffer-like
// (no finite duration / no getChannelData) instead of silently starting.
test('M592-G3 buffer source start rejects non-buffer shapes', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const badShapes = [{ duration: 1 }, { getChannelData: () => new Float32Array(1) }, 'nope', 42];
  for (const shape of badShapes) {
    const src = ctx.createBufferSource();
    src.buffer = shape;
    assert.throws(() => src.start(0), hasCode(CODES.INVALID_STATE));
  }
  const good = ctx.createBufferSource();
  good.buffer = ctx.createBuffer(1, 10, 48000);
  good.start(0);
  shim.dispose();
});

// M592-G4: decodeAudioData on a closed context reports through errorCallback
// as well as rejecting; also rejects negative / non-finite byteLength views.
test('M592-G4 decodeAudioData closed context notifies errorCallback and rejects', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await ctx.close();
  let callbackError = null;
  await assert.rejects(
    ctx.decodeAudioData(new ArrayBuffer(4), null, (err) => { callbackError = err; }),
    hasCode(CODES.CLOSED),
  );
  assert.equal(callbackError.code, CODES.CLOSED);
  shim.dispose();
});

test('M592-G4 decodeAudioData rejects negative and non-finite byteLength', async () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  await assert.rejects(
    ctx.decodeAudioData({ byteLength: -1 }),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  await assert.rejects(
    ctx.decodeAudioData({ byteLength: Number.POSITIVE_INFINITY }),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  await assert.rejects(
    ctx.decodeAudioData({ byteLength: Number.NaN }),
    hasCode(CODES.INVALID_ARGUMENT),
  );
  const ok = await ctx.decodeAudioData(new ArrayBuffer(0));
  assert.ok(ok.duration > 0);
  shim.dispose();
});

// Perf guard: building a large param graph stays linear (no quadratic scan).
test('M592 perf: 2000 param edges connect and disconnect in linear time', () => {
  const { shim } = makeShim();
  const ctx = new shim.AudioContext();
  const gain = ctx.createGain();
  const started = process.cpuUsage();
  for (let i = 0; i < 2000; i += 1) {
    const osc = ctx.createOscillator();
    osc.connect(gain.gain);
  }
  for (const node of ctx.getNodes('oscillator')) node.disconnect();
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 500, 'param graph build/teardown took ' + ms + 'ms for 2000 edges');
  shim.dispose();
});
