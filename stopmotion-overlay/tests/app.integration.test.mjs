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
    getBoundingClientRect() {
      return {
        left: 0, top: 0,
        right: this.width, bottom: this.height,
        width: this.width, height: this.height,
      };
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
    'info-residual', 'selection', 'export-patch', 'retry-patch',
    'clear-selection', 'patch-state', 'patch-status',
  ];
  const elements = new Map(ids.map((id) => [id, makeElement(id)]));
  elements.get('stage').parentElement = { clientWidth: 800 };
  const windowListeners = new Map();

  let bitmapId = 0;
  const liveBitmaps = new Map();
  const decodeCounts = new Map(); // file name -> full-size decode count
  let peak = 0;
  let probeArmed = false;
  const createImageBitmap = async (file) => {
    decodeCounts.set(file.name, (decodeCounts.get(file.name) || 0) + 1);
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

  // Patch-canvas fakes: document.createElement('canvas') records the 2d
  // transform/draw calls, and toBlob is steered through encodeControl so tests
  // can hold encoding open or make it fail.
  const encodeControl = { gate: null, fail: null, started: 0 };
  const patchCanvases = [];
  const downloads = [];
  const objectUrls = new Map();
  let urlSerial = 0;

  function makePatchCanvas() {
    const ctx = {
      transforms: [],
      drawCalls: 0,
      setTransform(...args) { this.transforms.push(args); },
      drawImage() { this.drawCalls += 1; },
      clearRect() {}, fillRect() {},
    };
    const canvas = {
      width: 300,
      height: 150,
      getContext: () => ctx,
      toBlob(cb, type) {
        encodeControl.started += 1;
        if (encodeControl.fail === 'throw') throw new Error('模拟编码器故障');
        const finish = () => {
          if (encodeControl.fail === 'null') cb(null);
          else cb({ type: type || 'image/png', size: 64 });
        };
        if (encodeControl.gate) { encodeControl.gate.then(finish); return; }
        finish();
      },
    };
    const record = { canvas, ctx };
    patchCanvases.push(record);
    return canvas;
  }

  const body = {
    children: [],
    appendChild(c) { this.children.push(c); },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
    },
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
    URL: {
      createObjectURL(blob) {
        const u = 'blob:fake-' + (++urlSerial);
        objectUrls.set(u, blob);
        return u;
      },
      revokeObjectURL(u) { objectUrls.delete(u); },
    },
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
    createElement(tag) {
      if (tag === 'canvas') return makePatchCanvas();
      if (tag === 'a') {
        return {
          href: '',
          download: '',
          style: {},
          click() { downloads.push({ href: this.href, download: this.download }); },
        };
      }
      return makeElement('dyn-' + tag);
    },
    body,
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
    encodeControl,
    patchCanvases,
    downloads,
    decodeCounts,
    objectUrls,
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
    clickExport() { elements.get('export-patch').dispatch('click', {}); },
    clickRetry() { elements.get('retry-patch').dispatch('click', {}); },
    // Drag a box on the stage in CSS pixels (what a real pointer would send).
    dragOnStage(x0, y0, x1, y1) {
      const stage = elements.get('stage');
      stage.dispatch('pointerdown', {
        clientX: x0, clientY: y0, pointerId: 1, preventDefault() {},
      });
      stage.dispatch('pointermove', { clientX: x1, clientY: y1, pointerId: 1 });
      stage.dispatch('pointerup', { clientX: x1, clientY: y1, pointerId: 1 });
    },
    setMarks(role, marks) {
      this.overlay.pending[role].marks = marks.map((p) => ({ ...p }));
    },
    // Directly install a pending pair without going through async preview
    // decoding, so interleave tests control state with full determinism.
    injectPending(p) {
      const h = p.h || 300;
      const refFile = goodFile(p.ref, p.w, h);
      const tryFile = goodFile(p.try, p.w, h);
      this.overlay.pending.ref = {
        file: refFile, width: p.w, height: h, previewScale: 0.9,
        marks: p.rm.map((x) => ({ ...x })),
      };
      this.overlay.pending.try = {
        file: tryFile, width: p.w, height: h, previewScale: 0.9,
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
    patchStatusText() { return elements.get('patch-status').textContent; },
    patchStatusKind() { return elements.get('patch-status').className; },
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

// ---- patch export -----------------------------------------------------------

await test('patch export: box dragged on a shrunken stage crops on the reference pixel grid', async () => {
  // 缩窗框选：stage is fitted at 0.5 (200 CSS px for a 400 px reference), so
  // every CSS pixel of the drag is two reference pixels.
  const env = makeEnvironment();
  env.elements.get('stage').parentElement = { clientWidth: 200 };
  env.injectPending({ ref: 'p1-ref.png', try: 'p1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  assert.ok(env.overlay.committed);
  assert.equal(env.overlay.stageFit, 0.5, 'stage shrunk to half size');

  env.dragOnStage(20, 10, 120, 80);
  assert.deepEqual(env.overlay.selection, { x: 40, y: 20, w: 200, h: 140 });
  assert.equal(env.elements.get('export-patch').disabled, false);
  assert.ok(env.elements.get('patch-state').textContent.includes('(40, 20)'));

  env.clickExport();
  await settle();

  assert.equal(env.downloads.length, 1, 'one PNG downloaded');
  assert.equal(env.downloads[0].download, 'patch_x40_y20.png',
    'filename carries the top-left corner in reference pixels');
  const patch = env.patchCanvases[0];
  assert.equal(patch.canvas.width, 200);
  assert.equal(patch.canvas.height, 140);
  // The crop canvas maps test-shot pixels through the committed similarity,
  // shifted so the box origin lands at (0,0).
  const m = core.toCssMatrix(env.overlay.committed.transform);
  const t = patch.ctx.transforms[0];
  assert.ok(Math.abs(t[0] - m.a) < 1e-9 && Math.abs(t[1] - m.b) < 1e-9);
  assert.ok(Math.abs(t[2] - m.c) < 1e-9 && Math.abs(t[3] - m.d) < 1e-9);
  assert.ok(Math.abs(t[4] - (m.e - 40)) < 1e-9, 'crop origin x');
  assert.ok(Math.abs(t[5] - (m.f - 20)) < 1e-9, 'crop origin y');
  assert.equal(patch.ctx.drawCalls, 1);
  assert.ok(env.patchStatusKind().includes('ok'), env.patchStatusText());
  assert.equal(env.stats.liveBitmapCount, 0, 'patch bitmap closed after painting the crop');
  assert.equal(env.overlay.slots.size, 0, 'budget slot released');
});

await test('a pair swap completes while the patch is still encoding', async () => {
  // 编码未完时换片：the encode gate holds toBlob open; the swap must decode
  // and commit anyway because encoding never holds the serial decode lock.
  const env = makeEnvironment();
  env.injectPending({ ref: 'q1-ref.png', try: 'q1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  env.dragOnStage(50, 40, 150, 120); // fit 1 -> {50,40,100,80}

  const encodeGate = createGate();
  env.encodeControl.gate = encodeGate.promise;
  env.clickExport();
  await settle();
  assert.equal(env.encodeControl.started, 1, 'encoding started');
  assert.equal(env.downloads.length, 0, 'download still blocked by the gate');
  assert.ok(env.overlay.exportBusy, 'patch export in flight');

  env.injectPending({
    ref: 'q2-ref.png', try: 'q2-try.png', w: 420,
    rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
    tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }],
  });
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed.dims.ref.width, 420,
    'new pair committed while the patch was still encoding');
  assert.ok(env.statusKind().includes('ok'), env.statusText());

  encodeGate.resolveAll();
  await settle();
  assert.equal(env.downloads.length, 1);
  assert.equal(env.downloads[0].download, 'patch_x50_y40.png',
    'the patch still carries the snapshot taken at export time');
  assert.ok(env.stats.peak <= 3, 'peak=' + env.stats.peak);
  assert.equal(env.stats.liveBitmapCount, 0);
});

await test('a failed patch can be retried after a pair swap; the retry re-decodes the test shot', async () => {
  // 失败后重试：encoding fails -> swap in a new pair -> retry still produces
  // the ORIGINAL patch, re-reading the ORIGINAL test-shot file.
  const env = makeEnvironment();
  env.injectPending({ ref: 'r1-ref.png', try: 'r1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  env.dragOnStage(60, 30, 160, 110); // {60,30,100,80}

  env.encodeControl.fail = 'null'; // encoder returns an empty blob
  env.clickExport();
  await settle();
  assert.ok(env.patchStatusText().includes('补片 PNG 编码失败'), env.patchStatusText());
  assert.ok(env.patchStatusText().includes('空的 PNG 数据'), 'failure reason shown');
  assert.ok(env.overlay.failedPatch, 'failed snapshot retained for retry');
  assert.equal(env.elements.get('retry-patch').hidden, false);
  assert.equal(env.downloads.length, 0);
  assert.equal(env.decodeCounts.get('r1-try.png'), 2,
    'swap decode + export re-read so far');

  // Swap in a whole new pair; the failed patch must survive the swap.
  env.injectPending({
    ref: 'r2-ref.png', try: 'r2-try.png', w: 420,
    rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
    tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }],
  });
  env.clickApply();
  await settle();
  assert.equal(env.overlay.committed.dims.ref.width, 420);
  assert.ok(env.overlay.failedPatch, 'failed patch survives the pair swap');
  assert.equal(env.elements.get('retry-patch').hidden, false);

  env.encodeControl.fail = null;
  env.clickRetry();
  await settle();
  assert.equal(env.downloads.length, 1);
  assert.equal(env.downloads[0].download, 'patch_x60_y30.png',
    'retry exports the original box, not the current selection');
  assert.equal(env.decodeCounts.get('r1-try.png'), 3,
    'retry re-decoded the original test-shot original (no bitmap is retained)');
  assert.ok(env.patchStatusKind().includes('ok'), env.patchStatusText());
  assert.equal(env.overlay.failedPatch, null, 'retry state cleared after success');
  assert.equal(env.overlay.committed.dims.ref.width, 420, 'current overlay untouched');
});

await test('a failed re-read of the test-shot original explains itself and keeps the overlay', async () => {
  // 重读失败：the committed file becomes unreadable after the swap; the export
  // says why, the overlay stays usable, and a later retry succeeds.
  const bad = new Set();
  const env = makeEnvironment({ badFiles: bad });
  env.injectPending({ ref: 's1-ref.png', try: 's1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  const overlay = env.overlay.committed;
  env.dragOnStage(10, 10, 110, 90);

  bad.add('s1-try.png');
  env.clickExport();
  await settle();
  assert.ok(env.patchStatusText().includes('重读试拍原图失败'), env.patchStatusText());
  assert.ok(env.patchStatusText().includes('decode failed'), 'underlying reason included');
  assert.equal(env.overlay.committed, overlay, 'current overlay still in place');
  assert.ok(env.overlay.failedPatch, 'retryable snapshot retained');
  assert.equal(env.stats.liveBitmapCount, 0, 'failed re-read holds no bitmap');
  assert.equal(env.overlay.slots.size, 0, 'failed re-read holds no slot');

  bad.delete('s1-try.png');
  env.clickRetry();
  await settle();
  assert.equal(env.downloads.length, 1);
  assert.equal(env.downloads[0].download, 'patch_x10_y10.png');
  assert.ok(env.patchStatusKind().includes('ok'), env.patchStatusText());
});

await test('only one patch is processed at a time', async () => {
  // 一次只处理一块：while an export is encoding, further export clicks are
  // refused — no extra decode, no extra encode.
  const env = makeEnvironment();
  env.injectPending({ ref: 't1-ref.png', try: 't1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  env.dragOnStage(5, 5, 105, 85);

  const gate = createGate();
  env.encodeControl.gate = gate.promise;
  env.clickExport();
  await settle();
  assert.equal(env.encodeControl.started, 1);
  assert.equal(env.elements.get('export-patch').disabled, true, 'button disabled while busy');
  const decodesSoFar = env.decodeCounts.get('t1-try.png');

  env.clickExport(); // must be ignored
  await settle();
  assert.equal(env.encodeControl.started, 1, 'no second encode while busy');
  assert.equal(env.decodeCounts.get('t1-try.png'), decodesSoFar, 'no second decode while busy');

  gate.resolveAll();
  await settle();
  assert.equal(env.downloads.length, 1);
  assert.equal(env.elements.get('export-patch').disabled, false, 're-enabled afterwards');
});

await test('the box is intersected with a newly committed pair and dropped when fully outside', async () => {
  const env = makeEnvironment();
  env.injectPending({ ref: 'u1-ref.png', try: 'u1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  env.dragOnStage(250, 150, 350, 250); // {250,150,100,100}
  assert.deepEqual(env.overlay.selection, { x: 250, y: 150, w: 100, h: 100 });

  env.injectPending({
    ref: 'u2-ref.png', try: 'u2-try.png', w: 300, h: 200,
    rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
    tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }],
  });
  env.clickApply();
  await settle();
  assert.deepEqual(env.overlay.selection, { x: 250, y: 150, w: 50, h: 50 },
    'box clamped to the smaller 300x200 reference frame');

  env.dragOnStage(280, 180, 299, 199); // near the bottom-right corner
  env.injectPending({
    ref: 'u3-ref.png', try: 'u3-try.png', w: 200, h: 100,
    rm: [{ x: 7, y: 7 }, { x: 77, y: 77 }],
    tm: [{ x: 9, y: 3 }, { x: 49, y: 63 }],
  });
  env.clickApply();
  await settle();
  assert.equal(env.overlay.selection, null, 'box dropped when fully outside the new frame');
  assert.equal(env.elements.get('export-patch').disabled, true);
});

await test('export without an overlay or without a box explains what is missing', async () => {
  const env = makeEnvironment();
  env.clickExport();
  await settle();
  assert.ok(env.patchStatusText().includes('尚无成功叠图'));

  env.injectPending({ ref: 'v1-ref.png', try: 'v1-try.png', w: 400, rm: refMarks, tm: tryMarks });
  env.clickApply();
  await settle();
  env.clickExport();
  await settle();
  assert.ok(env.patchStatusText().includes('请先'), env.patchStatusText());
  assert.equal(env.downloads.length, 0);
});

console.log(`\n${passed} app.js integration tests passed`);
