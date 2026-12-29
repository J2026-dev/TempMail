import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../../web/public/plugins/mail-muse.js', import.meta.url), 'utf8');

// Exercise the shipped file with a small DOM double, without a browser or a network.
function fixture() {
  const timers = new Set(), frames = new Set();
  const window = new EventTarget();
  const document = Object.assign(new EventTarget(), { documentElement: new EventTarget() });
  const ctx = { drawImage() {}, clearRect() {}, save() {}, clip() {}, restore() {} };
  const button = Object.assign(new EventTarget(), { classList: { contains: () => false, add() {}, remove() {} } });
  const canvas = { getContext: () => ctx };
  const hide = new EventTarget();
  let Widget, observe;
  const env = {
    window, document, Image: class {}, Path2D: class {}, CustomEvent,
    customElements: { get: () => Widget, define: (_, widget) => { Widget = widget; } },
    HTMLElement: class extends EventTarget {
      attachShadow() {
        return { querySelector: selector => selector === '.pet' ? button : selector === '.hide' ? hide : canvas };
      }
    },
    matchMedia: () => new EventTarget(),
    IntersectionObserver: class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() {}
    },
    setTimeout: fn => { timers.add(fn); return fn; }, clearTimeout: fn => timers.delete(fn),
    requestAnimationFrame: fn => { frames.add(fn); return fn; }, cancelAnimationFrame: fn => frames.delete(fn)
  };
  vm.runInNewContext(script, env);
  const widget = new Widget();
  const connect = () => { widget.isConnected = true; widget.connectedCallback(); };
  const disconnect = () => { widget.isConnected = false; widget.disconnectedCallback(); };
  connect();
  return { widget, window, document, timers, frames, connect, disconnect,
    show: visible => observe?.([{ isIntersecting: visible }]) };
}

test('offscreen and detached widgets stop both eye timers and pointer tracking; remount resumes once', () => {
  const { widget, show, connect, disconnect, window, timers, frames } = fixture();
  const move = () => window.dispatchEvent(new Event('pointermove'));
  widget.atlas.onload();
  show(true);
  move();
  assert.equal(timers.size, 1);
  assert.equal(frames.size, 1);
  show(false);
  move();
  assert.equal(timers.size, 0);
  assert.equal(frames.size, 0);
  show(true);
  assert.equal(timers.size, 1);
  disconnect();
  move();
  assert.equal(timers.size + frames.size, 0);
  connect();
  show(true);
  move();
  assert.equal(timers.size, 1);
  assert.equal(frames.size, 1);
});

test('failed image loads leave no invisible floating button and report a preview error', () => {
  const { widget, show, timers, frames } = fixture();
  let errors = 0;
  widget.addEventListener('muse-error', () => errors++);
  show(true);
  widget.atlas.onerror?.();
  assert.equal(widget.hidden, true);
  assert.equal(errors, 1);
  assert.equal(timers.size + frames.size, 0);
});
