import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

export function makeDoc() {
  return createVirtualDocument();
}

export function parseSvg(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  const svg = host.firstChild;
  if (!svg) throw new Error(`parseSvg: no element parsed from ${html}`);
  return svg;
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export function fakeDecoder(behavior) {
  const calls = [];
  const decodeImage = async (src) => {
    calls.push(src);
    if (typeof behavior === 'function') return behavior(src, calls.length);
    return { image: `img:${src.length}`, width: 24, height: 24 };
  };
  return { decodeImage, calls };
}
