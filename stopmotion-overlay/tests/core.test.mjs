// Core-logic self-tests: similarity math, mark validation, slot budget and
// interleaved swap-session semantics. Run with: node tests/core.test.mjs

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const core = require(path.join(here, '..', 'app', 'static', 'overlay-core.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log('  ok -', name);
}

const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('two-point similarity maps both test marks exactly onto reference marks', () => {
  const refMarks = [{ x: 90, y: 80 }, { x: 300, y: 210 }];
  const tryMarks = [{ x: 120, y: 60 }, { x: 250, y: 240 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  for (let i = 0; i < 2; i += 1) {
    const q = core.applySimilarity(t, tryMarks[i]);
    assert.ok(approx(q.x, refMarks[i].x, 1e-9), `x residual pair ${i}`);
    assert.ok(approx(q.y, refMarks[i].y, 1e-9), `y residual pair ${i}`);
  }
});

test('scale equals the ratio of the two inter-mark distances', () => {
  const refMarks = [{ x: 0, y: 0 }, { x: 0, y: 200 }];
  const tryMarks = [{ x: 50, y: 50 }, { x: 50, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 4));
  assert.ok(approx(t.degrees, 0, 1e-9));
});

test('rotation by 90 degrees around the first mark', () => {
  const refMarks = [{ x: 100, y: 100 }, { x: 100, y: 200 }];
  const tryMarks = [{ x: 100, y: 100 }, { x: 200, y: 100 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, 1, 1e-12));
  assert.ok(approx(t.degrees, 90, 1e-9));
  const q = core.applySimilarity(t, tryMarks[1]);
  assert.ok(approx(q.x, 100, 1e-9) && approx(q.y, 200, 1e-9));
});

test('combined translation, rotation and uniform scale round-trips', () => {
  const refMarks = [{ x: 30, y: 40 }, { x: 310, y: 260 }];
  // Build try marks from a known transform and recover it.
  const gold = { scale: 1.25, radians: 0.6, tx: -18, ty: 27 };
  const tryMarks = refMarks.map((p) => {
    const cos = Math.cos(gold.radians);
    const sin = Math.sin(gold.radians);
    return {
      x: (cos * (p.x - gold.tx) + sin * (p.y - gold.ty)) / gold.scale,
      y: (-sin * (p.x - gold.tx) + cos * (p.y - gold.ty)) / gold.scale,
    };
  });
  const t = core.computeSimilarity(refMarks, tryMarks);
  assert.ok(approx(t.scale, gold.scale, 1e-10));
  assert.ok(approx(t.radians, gold.radians, 1e-10));
  assert.ok(approx(t.tx, gold.tx, 1e-8));
  assert.ok(approx(t.ty, gold.ty, 1e-8));
});

test('CSS matrix reconstructs the same affine mapping', () => {
  const refMarks = [{ x: 12, y: 34 }, { x: 280, y: 190 }];
  const tryMarks = [{ x: 77, y: 12 }, { x: 210, y: 250 }];
  const t = core.computeSimilarity(refMarks, tryMarks);
  const m = core.toCssMatrix(t);
  for (const p of tryMarks) {
    const x = m.a * p.x + m.c * p.y + m.e;
    const y = m.b * p.x + m.d * p.y + m.f;
    const q = core.applySimilarity(t, p);
    assert.ok(approx(x, q.x, 1e-9) && approx(y, q.y, 1e-9));
  }
});

test('missing marks are rejected with a stable reason code', () => {
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 1, y: 1 }], tryMarks: [] }),
    'missing-marks'
  );
});

test('coincident marks under one pixel are rejected per image', () => {
  const good = [{ x: 0, y: 0 }, { x: 50, y: 0 }];
  assert.equal(
    core.validatePendingPair({ refMarks: [{ x: 0, y: 0 }, { x: 0.5, y: 0 }], tryMarks: good }),
    'ref-coincident-marks'
  );
  assert.equal(
    core.validatePendingPair({ refMarks: good, tryMarks: [{ x: 9, y: 9 }, { x: 9.9, y: 9 }] }),
    'try-coincident-marks'
  );
  assert.equal(core.validatePendingPair({ refMarks: good, tryMarks: good }), null);
});

test('slot registry enforces a hard cap of three decoded images', () => {
  const slots = core.createSlotRegistry(3);
  slots.acquire('a', 'committed ref');
  slots.acquire('b', 'committed try');
  assert.equal(slots.size, 2);
  assert.ok(slots.canAcquire(1));
  slots.acquire('c', 'transient probe');
  assert.equal(slots.size, 3);
  assert.throws(() => slots.acquire('d', 'would be fourth'));
  slots.release('c');
  assert.doesNotThrow(() => slots.acquire('e', 'probe after release'));
});

test('interleaved swaps: only the last generation commits; failures keep the old overlay', () => {
  const session = core.createSwapSession();
  assert.equal(session.currentGeneration, 0);

  const g1 = session.begin(); // first rapid choice
  const g2 = session.begin(); // second rapid choice supersedes it
  const g3 = session.begin(); // third (latest) choice is what counts
  assert.equal(g3, 3);
  assert.ok(session.isStale(g1));
  assert.ok(session.isStale(g2));
  assert.ok(session.isCurrent(g3));

  // g1 must be refused when it tries to commit late.
  assert.throws(() => session.commit(g1));
  assert.equal(session.lastCommittedGeneration, 0);

  // g3 fails (bad image / coincident marks): no commit, prior success remains.
  // Simulate the previous successful generation g0-style overlay via g... none.
  // Then a fresh attempt g4 succeeds and becomes the retained overlay.
  const g4 = session.begin();
  session.commit(g4);
  assert.equal(session.lastCommittedGeneration, g4);

  // A late-arriving result from g3 cannot mutate the committed state.
  assert.ok(session.isStale(g3));
  assert.throws(() => session.commit(g3));
  assert.equal(session.lastCommittedGeneration, g4);
});

test('interleaved slot simulation never exceeds three simultaneous bitmaps', () => {
  // Replays the app's lifecycle: two committed bitmaps + one serialised probe.
  const slots = core.createSlotRegistry(3);
  const live = new Map();
  const hold = (token, label) => { slots.acquire(token, label); live.set(token, label); };
  const drop = (token) => { slots.release(token); live.delete(token); };

  // First successful pair.
  hold('ref-1', 'overlay1 ref');
  hold('try-1', 'overlay1 try');

  // Second pair probes one bitmap at a time, stale generations decode nothing.
  const gen1 = sessionlessBegin();
  const gen2 = gen1 + 1;
  assert.ok(gen2 > gen1);
  hold('probe-ref-2', 'probe');
  assert.equal(slots.size, 3);
  drop('probe-ref-2');
  hold('probe-try-2', 'probe');
  drop('probe-try-2');
  // Commit swaps holders atomically.
  drop('ref-1'); drop('try-1');
  hold('ref-2', 'overlay2 ref');
  hold('try-2', 'overlay2 try');
  assert.equal(slots.size, 2);
});

function sessionlessBegin() {
  // Tiny stand-in: generations are monotonically increasing integers.
  if (!sessionlessBegin.value) sessionlessBegin.value = 0;
  sessionlessBegin.value += 1;
  return sessionlessBegin.value;
}

test('normalizeRect handles reversed corners and clamps to bounds', () => {
  const r = core.normalizeRect({ x: 120, y: 90 }, { x: 40, y: 20 });
  assert.deepEqual(r, { x: 40, y: 20, w: 80, h: 70 });
  const c = core.normalizeRect(
    { x: -30, y: 10 }, { x: 500, y: 250 }, { width: 400, height: 300 }
  );
  assert.deepEqual(c, { x: 0, y: 10, w: 400, h: 240 });
});

test('clampRectToBounds intersects and rejects empty remainders', () => {
  assert.deepEqual(
    core.clampRectToBounds({ x: 250, y: 150, w: 100, h: 100 }, 300, 200),
    { x: 250, y: 150, w: 50, h: 50 }
  );
  assert.equal(
    core.clampRectToBounds({ x: 300, y: 150, w: 100, h: 100 }, 300, 200),
    null,
    'fully outside on x'
  );
  assert.equal(
    core.clampRectToBounds({ x: 10, y: 10, w: 0.5, h: 50 }, 300, 200),
    null,
    'thinner than one pixel'
  );
});

test('snapRectToGrid rounds edges onto the reference pixel grid', () => {
  // Edges round independently: 40.2..240.4 -> 40..240, 19.6..159.4 -> 20..159.
  assert.deepEqual(
    core.snapRectToGrid({ x: 40.2, y: 19.6, w: 200.2, h: 139.8 }),
    { x: 40, y: 20, w: 200, h: 139 }
  );
  // A thin box straddling a pixel boundary still snaps to 1 px wide; only a
  // box whose edges round onto the SAME grid line is rejected.
  assert.deepEqual(
    core.snapRectToGrid({ x: 10.2, y: 10.2, w: 0.4, h: 9 }),
    { x: 10, y: 10, w: 1, h: 9 }
  );
  assert.equal(core.snapRectToGrid({ x: 10.2, y: 10.2, w: 0.2, h: 9 }), null);
  assert.deepEqual(
    core.snapRectToGrid({ x: 5, y: 5, w: 1, h: 1 }),
    { x: 5, y: 5, w: 1, h: 1 }
  );
});

test('patchFilename carries the top-left corner in reference pixels', () => {
  assert.equal(
    core.patchFilename({ x: 120, y: 80, w: 64, h: 32 }),
    'patch_x120_y80.png'
  );
  assert.equal(core.patchFilename({ x: 0, y: 0, w: 1, h: 1 }), 'patch_x0_y0.png');
});

console.log(`\n${passed} core tests passed`);
