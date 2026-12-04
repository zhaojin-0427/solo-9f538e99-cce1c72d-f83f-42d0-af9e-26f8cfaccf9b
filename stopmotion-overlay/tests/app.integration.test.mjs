// Integration tests for app.js inside a sandboxed fake browser environment.
// No real DOM is available, so we provide just enough stub surface:
// elements with addEventListener/getContext/style/classList, createImageBitmap,
// fetch, and window.  These tests focus on the swap lifecycle, the 3-image
// budget and interleaved (rapid successive) pair changes.
//
// Run: node tests/app.integration.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
const test = async (name, fn) => { await fn(); passed += 1; console.log('  ok -', name); };

// ---- fakes ----------------------------------------------------------------

function makeClassList() {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
}

function makeElement(id) {
  const listeners = new Map();
  const el = {
    id,
    width: 360,
    height: 240,
    style: {},
    classList: makeClassList(),
    disabled: false,
    hidden: false,
    textContent: '',
    files: null,
    value: '55',
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event) {
      return (listeners.get(type) || []).map((fn) => fn(event));
    },
    getContext() {
      return {
        clearRect() {}, drawImage() {}, fillText() {}, beginPath() {},
        arc() {}, fill() {}, stroke() {}, fillRect() {},
      };
    },
  };
  return el;
}

class FakeFormData {
  constructor() { this.pairs = []; }
  append(key, value) { this.pairs.push([key, value]); }
  get(key) { const found = this.pairs.find(([k]) => k === key); return found ? found[1] : null; }
}

function makeEnvironment(options = {}) {
  const ids = [
    'file-ref', 'file-try', 'canvas-ref', 'canvas-try', 'hint-ref', 'hint-try',
    'clear-ref', 'clear-try', 'marks-ref', 'marks-try', 'apply', 'opacity',
    'opacity-value', 'status', 'stage', 'layer-ref', 'layer-try',
    'transform-info', 'info-scale', 'info-rotate', 'info-translate',
    'info-residual',
  ];
  const elements = new Map(ids.map((id) => [id, makeElement(id)]));
  elements.get('stage').parentElement = { clientWidth: 800 };
  const windowListeners = new Map();

  let bitmapId = 0;
  const liveBitmaps = new Map();
  let peak = 0;
  let probeArmed = false;
  const createImageBitmap = async (file) => {
    if (options.badFiles && options.badFiles.has(file.name)) {
      throw new Error('decode failed for ' + file.name);
    }
    // The optional gate blocks swap probes only when explicitly enabled via
    // gateOnDecode; previews always run immediately.
    if (options.gateFactory && options.gateOnDecode && probeArmed) {
      await options.gateFactory();
    }
    if (options.decodeDelay) await new Promise((r) => setTimeout(r, options.decodeDelay));
    const id = ++bitmapId;
    const bitmap = {
      id,
      width: file.width,
      height: file.height,
      closed: false,
      close() {
        if (this.closed) return;
        this.closed = true;
        liveBitmaps.delete(id);
      },
    };
    liveBitmaps.set(id, bitmap);
    peak = Math.max(peak, liveBitmaps.size);
    return bitmap;
  };

  const fetchCalls = [];
  const fetch = async (_url, init) => {
    fetchCalls.push(init);
    if (options.gateFactory) await options.gateFactory();
    const file = init.body && init.body.get ? init.body.get('image') : null;
    const reject = options.rejectOnCall && options.rejectOnCall(fetchCalls.length, file);
    if (reject) {
      return {
        ok: false,
        status: 422,
        json: async () => ({ ok: false, reason: '服务端拒绝：' + (file && file.name) }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, width: file.width, height: file.height }),
    };
  };

  const sandbox = {
    console,
    setTimeout,
    Promise,
    Map,
    Set,
    Object,
    Array,
    Math,
    JSON,
    Error,
    FormData: FakeFormData,
    OverlayCore: core,
    createImageBitmap,
    fetch,
  };
  sandbox.window = {
    OverlayCore: core,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };
  sandbox.document = {
    getElementById: (id) => elements.get(id),
  };

  const context = vm.createContext(sandbox);
  const appSource = readFileSync(
    path.join(here, '..', 'app', 'static', 'app.js'), 'utf8'
  );
  vm.runInContext(appSource, context, { filename: 'app.js' });

  return {
    elements,
    sandbox,
    overlay: sandbox.window.__overlay,
    stats: {
      get liveBitmapCount() { return liveBitmaps.size; },
      get peak() { return peak; },
      get fetchCalls() { return fetchCalls.length; },
      closedBitmapIds: () => Array.from(liveBitmaps.keys()),
    },
    chooseFile(role, file) {
      const input = elements.get(role === 'ref' ? 'file-ref' : 'file-try');
      input.files = [file];
      input.dispatch('change', { target: input });
    },
    clickApply() { probeArmed = true; elements.get('apply').dispatch('click', {}); },
    setMarks(role, marks) {
      this.overlay.pending[role].marks = marks.map((p) => ({ ...p }));
    },
    // Directly install a pending pair without going through async preview
    // decoding, so interleave tests control state with full determinism.
    injectPending(p) {
      const refFile = goodFile(p.ref, p.w, 300);
      const tryFile = goodFile(p.try, p.w, 300);
      this.overlay.pending.ref = {
        file: refFile, width: p.w, height: 300, previewScale: 0.9,
        marks: p.rm.map((x) => ({ ...x })),
      };
      this.overlay.pending.try = {
        file: tryFile, width: p.w, height: 300, previewScale: 0.9,
        marks: p.tm.map((x) => ({ ...x })),
      };
    },
    async waitForPreview(role) {
      const deadline = Date.now() + 2000;
      while (!this.overlay.pending[role] && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      if (!this.overlay.pending[role]) throw new Error('preview for ' + role + ' never loaded');
    },
    statusText() { return elements.get('status').textContent; },
    statusKind() { return elements.get('status').className; },
  };
}

const goodFile = (name, width = 400, height = 300) =>
  ({ name, width, height, type: 'image/png' });
const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];

async function settle() {
  // The decode chain is microtask-driven; flush microtasks first so chained
  // previews actually run, then allow any decode-delay timers to elapse.
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
  await new Promise((r) => setTimeout(r, 90));
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

// ---- tests ----------------------------------------------------------------

await test('successful swap commits two bitmaps and holds peak at three', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('a-ref.png'));
  env.chooseFile('try', goodFile('a-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();

  // After painting, bitmaps are closed and slots released: displayed pixels
  // live in the canvas backing stores, so the steady state holds none.
  assert.equal(env.stats.liveBitmapCount, 0, 'bitmaps released after paint');
  assert.ok(env.overlay.committed, 'overlay committed');
  assert.ok(env.stats.peak <= 3, 'peak decoded images must stay <= 3, got ' + env.stats.peak);
  assert.ok(env.statusKind().includes('ok'));
  assert.equal(env.overlay.slots.size, 0);

  // The committed transform maps both try marks onto the ref marks.
  const t = env.overlay.committed.transform;
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(Math.abs(q.x - refMarks[i].x) < 1e-9);
    assert.ok(Math.abs(q.y - refMarks[i].y) < 1e-9);
  }

  // The on-screen CSS transform must scale first then apply the similarity, so
  // the marks still coincide after the responsive fit (here fit === 1).
  const css = env.elements.get('layer-try').style.transform;
  assert.ok(css.startsWith('scale(1) matrix('), 'unexpected transform order: ' + css);
  const nums = css.match(/-?\d+(\.\d+)?/g).map(Number);
  const [a, b, c, d, e, f] = nums.slice(1);
  const m = core.toCssMatrix(t);
  assert.ok(Math.abs(a - m.a) < 1e-6 && Math.abs(b - m.b) < 1e-6);
  assert.ok(Math.abs(e - m.e) < 1e-6 && Math.abs(f - m.f) < 1e-6);
});

await test('coincident marks reject the pair and leave no overlay behind', async () => {
  const env = makeEnvironment();
  env.chooseFile('ref', goodFile('b-ref.png'));
  env.chooseFile('try', goodFile('b-try.png'));
  await settle();
  env.setMarks('ref', [{ x: 10, y: 10 }, { x: 10.4, y: 10 }]);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, null);
  assert.ok(env.statusText().includes('参考帧的两个标记重合'));
  assert.equal(env.stats.fetchCalls, 0, 'no server call before mark validation');
});

await test('server-rejected image explains the reason and keeps the old overlay', async () => {
  // Calls 1-2 validate the first healthy pair; call 4 rejects the second try.
  const env = makeEnvironment({
    rejectOnCall: (n, file) => n === 4 && file && file.name === 'c-try.png',
  });
  env.chooseFile('ref', goodFile('c-ref.png'));
  env.chooseFile('try', goodFile('c-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  const firstOverlay = env.overlay.committed;
  assert.ok(firstOverlay, 'first pair commits');

  // Second pair with a bad test-shot image.
  env.chooseFile('ref', goodFile('d-ref.png'));
  env.chooseFile('try', goodFile('c-try.png'));
  await settle();
  env.setMarks('ref', [{ x: 1, y: 1 }, { x: 2, y: 2 }]);
  env.setMarks('try', [{ x: 3, y: 3 }, { x: 4, y: 4 }]);
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed, firstOverlay, 'previous overlay retained');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.ok(env.statusText().includes('服务端拒绝'));
  assert.equal(env.stats.liveBitmapCount, 0, 'no bitmaps linger after a rejected swap');
});

await test('interleaved swaps: only the last selection commits', async () => {
  // Deterministic interleave. Probe decodes block on a shared gate, and the
  // three applies are fired synchronously back-to-back, so generations 1-3 all
  // exist (with 1 and 2 stale) before any full-size decode completes. When the
  // gate opens, only generation 3 decodes and commits.
  const sharedGate = createGate();
  const env = makeEnvironment({
    gateFactory: () => sharedGate.promise,
    gateOnDecode: true,
  });

  const pairs = [
    { ref: 'e1-ref.png', try: 'e1-try.png', w: 400, rm: refMarks, tm: tryMarks },
    { ref: 'e2-ref.png', try: 'e2-try.png', w: 410,
      rm: [{ x: 5, y: 5 }, { x: 55, y: 55 }],
      tm: [{ x: 8, y: 2 }, { x: 40, y: 60 }] },
    { ref: 'e3-ref.png', try: 'e3-try.png', w: 420,
      rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
      tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }] },
  ];

  // Synchronous burst: inject each pair and click apply with no await, so each
  // applySwap snapshots a distinct, deterministic pending state and all three
  // generations are created before the first decode can resolve.
  for (const p of pairs) {
    env.injectPending(p);
    env.clickApply();
  }
  await tick();

  assert.equal(env.overlay.session.currentGeneration, 3);
  assert.equal(env.overlay.committed, null, 'nothing commits while the gate is closed');

  sharedGate.resolveAll();
  await settle();
  await settle();

  assert.equal(env.overlay.session.lastCommittedGeneration, 3);
  assert.ok(env.overlay.committed, 'an overlay must exist');
  assert.equal(env.overlay.committed.dims.ref.width, 420, 'latest pair wins');
  assert.ok(env.stats.peak <= 3, 'peak=' + env.stats.peak);
  assert.equal(env.stats.liveBitmapCount, 0, 'winning pair released its bitmaps after paint');
});

function createGate() {
  const waiters = [];
  return {
    promise: new Promise((resolve) => waiters.push(resolve)),
    resolveAll() { waiters.forEach((r) => r()); },
  };
}
function tick() { return new Promise((r) => setTimeout(r, 1)); }

await test('latest of rapid choices failing keeps the last successful overlay', async () => {
  // First a healthy overlay exists; then the newest choice carries a bad image.
  const env = makeEnvironment({ badFiles: new Set(['f-try-bad.png']) });
  env.chooseFile('ref', goodFile('f-ref.png'));
  env.chooseFile('try', goodFile('f-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  const good = env.overlay.committed;

  // The newest pair references a bad test-shot image. Inject pending directly
  // (the preview path would already have flagged the file) so we exercise the
  // swap-time decode rejection and confirm the previous overlay is retained.
  env.injectPending({
    ref: 'f-ref-2.png', try: 'f-try-bad.png', w: 400,
    rm: [{ x: 1, y: 1 }, { x: 20, y: 20 }],
    tm: [{ x: 2, y: 2 }, { x: 22, y: 22 }],
  });
  env.clickApply();
  await settle();

  assert.equal(env.overlay.committed, good, 'failed newest pair keeps old overlay');
  assert.ok(env.statusText().includes('试拍帧图片无效'));
  assert.equal(env.stats.liveBitmapCount, 0, 'failed probe releases its bitmap');
});

await test('a second healthy swap on top of an existing overlay never exceeds three slots', async () => {
  // Regression for the 3-image cap: two consecutive successful pairs must both
  // commit. Because bitmaps are released right after painting, a later swap
  // never has to make room by evicting the overlay already on screen.
  const env = makeEnvironment();
  env.injectPending({
    ref: 'h1-ref.png', try: 'h1-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'first pair commits');
  assert.equal(env.stats.liveBitmapCount, 0);
  assert.ok(env.stats.peak <= 3, 'peak after first swap=' + env.stats.peak);

  env.injectPending({
    ref: 'h2-ref.png', try: 'h2-try.png', w: 420,
    rm: [{ x: 10, y: 10 }, { x: 60, y: 60 }],
    tm: [{ x: 12, y: 8 }, { x: 50, y: 64 }],
  });
  env.clickApply();
  await settle();

  assert.ok(env.statusKind().includes('ok'), 'second swap succeeds: ' + env.statusText());
  assert.equal(env.overlay.committed.dims.ref.width, 420);
  assert.equal(env.stats.liveBitmapCount, 0, 'new pair released after painting');
  assert.ok(env.stats.peak <= 3, 'peak across both swaps=' + env.stats.peak);
});

await test('opacity slider stays live while no swap is in flight and after commits', async () => {
  const env = makeEnvironment();
  const slider = env.elements.get('opacity');
  const tryLayer = env.elements.get('layer-try');
  slider.value = '80';
  slider.dispatch('input', {});
  assert.equal(tryLayer.style.opacity, '0.8', 'opacity adjustable before first swap');

  env.chooseFile('ref', goodFile('g-ref.png'));
  env.chooseFile('try', goodFile('g-try.png'));
  await settle();
  env.setMarks('ref', refMarks);
  env.setMarks('try', tryMarks);
  env.clickApply();
  await settle();
  slider.value = '30';
  slider.dispatch('input', {});
  assert.equal(tryLayer.style.opacity, '0.3');
});

await test('a failed preview does not poison the shared decode lock for a later swap', async () => {
  // The bad preview decodes inside the same serial lock; its rejection must be
  // swallowed by the lock chain so the subsequent healthy swap still runs.
  const env = makeEnvironment({ badFiles: new Set(['bad-preview.png']) });
  env.chooseFile('ref', goodFile('bad-preview.png'));
  await settle();
  assert.equal(env.overlay.pending.ref, null, 'bad preview leaves no pending ref');

  env.injectPending({
    ref: 'ok-ref.png', try: 'ok-try.png', w: 400, rm: refMarks, tm: tryMarks,
  });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed, 'swap still works after a failed preview');
  assert.ok(env.statusKind().includes('ok'));
});

console.log(`\n${passed} app.js integration tests passed`);
