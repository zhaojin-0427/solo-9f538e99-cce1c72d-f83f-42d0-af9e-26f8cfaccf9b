// overlay-core.js
// DOM-free core logic for the stop-motion overlay page.
// Runs unchanged in the browser (plain script) and under Node (ESM tests).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.OverlayCore = api;
  }
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // A point is always expressed in full-resolution image pixels: {x, y}.

  function distance(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  // Two marks on the same image must not coincide.  Coincidence is judged in
  // full-pixel units; anything strictly below one pixel is unusable because the
  // scale/rotation would be numerically unstable.
  function marksCoincident(points, epsilonPx) {
    if (!Array.isArray(points) || points.length !== 2) return true;
    const [a, b] = points;
    if (!a || !b) return true;
    return distance(a, b) < (epsilonPx == null ? 1 : epsilonPx);
  }

  // Validate a full pending pair.  Returns null when everything is usable,
  // otherwise a stable machine-readable reason code:
  //   missing-marks        one of the four marks is absent
  //   ref-coincident-marks reference marks sit on the same pixel
  //   try-coincident-marks test-shot marks sit on the same pixel
  function validatePendingPair(pending, epsilonPx) {
    if (!pending) return 'missing-marks';
    const ref = pending.refMarks || [];
    const tryMarks = pending.tryMarks || [];
    if (ref.length !== 2 || tryMarks.length !== 2) return 'missing-marks';
    if (ref.some((p) => !p) || tryMarks.some((p) => !p)) return 'missing-marks';
    if (marksCoincident(ref, epsilonPx)) return 'ref-coincident-marks';
    if (marksCoincident(tryMarks, epsilonPx)) return 'try-coincident-marks';
    return null;
  }

  // Two-point similarity transform (translation + rotation + uniform scale):
  // maps the two test-shot points onto the two reference points in order.
  // Returns { scale, radians, degrees, tx, ty } such that
  //   transformed(p) = R(rad) * (scale * p) + (tx, ty)
  // and transformed(tryMarks[i]) == refMarks[i].
  function computeSimilarity(refMarks, tryMarks) {
    const err = validatePendingPair({ refMarks, tryMarks });
    if (err) throw new Error('invalid mark pair: ' + err);

    const r1 = refMarks[0];
    const r2 = refMarks[1];
    const t1 = tryMarks[0];
    const t2 = tryMarks[1];

    const refLen = distance(r1, r2);
    const tryLen = distance(t1, t2);
    const scale = refLen / tryLen;

    const refAngle = Math.atan2(r2.y - r1.y, r2.x - r1.x);
    const tryAngle = Math.atan2(t2.y - t1.y, t2.x - t1.x);
    let radians = refAngle - tryAngle;
    // Normalise to (-pi, pi].
    while (radians <= -Math.PI) radians += 2 * Math.PI;
    while (radians > Math.PI) radians -= 2 * Math.PI;

    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    // t1 must land on r1 after scaling + rotation + translation.
    const tx = r1.x - scale * (cos * t1.x - sin * t1.y);
    const ty = r1.y - scale * (sin * t1.x + cos * t1.y);

    return {
      scale,
      radians,
      degrees: (radians * 180) / Math.PI,
      tx,
      ty,
    };
  }

  function applySimilarity(t, p) {
    const cos = Math.cos(t.radians);
    const sin = Math.sin(t.radians);
    return {
      x: t.scale * (cos * p.x - sin * p.y) + t.tx,
      y: t.scale * (sin * p.x + cos * p.y) + t.ty,
    };
  }

  // CSS matrix() is column-major: matrix(a, b, c, d, e, f)
  // corresponds to [[a c e],[b d f],[0 0 1]].
  function toCssMatrix(t) {
    const a = t.scale * Math.cos(t.radians);
    const b = t.scale * Math.sin(t.radians);
    const c = -b;
    const d = a;
    return { a, b, c, d, e: t.tx, f: t.ty };
  }

  // SwapSession is a generation counter.  Every attempt to swap in a new
  // pair starts a generation; only the latest generation is allowed to commit.
  // Earlier attempts become stale and must leave the previously committed
  // overlay untouched (the caller is responsible for discarding their work).
  function createSwapSession() {
    let generation = 0;
    let committedGeneration = 0;
    return {
      begin() {
        generation += 1;
        return generation;
      },
      isStale(gen) {
        return gen !== generation;
      },
      isCurrent(gen) {
        return gen === generation;
      },
      commit(gen) {
        if (gen !== generation) {
          throw new Error('stale generation cannot commit');
        }
        committedGeneration = gen;
      },
      get currentGeneration() {
        return generation;
      },
      get lastCommittedGeneration() {
        return committedGeneration;
      },
    };
  }

  // Decoded-image budget.  The web page may hold at most `limit` (default 3)
  // full-size decoded images at once, including any image about to be shown.
  // Holds are reference counted: the two committed overlay images keep a hold
  // each, and a short-lived validation decode takes a temporary hold.
  function createSlotRegistry(limit) {
    const max = limit == null ? 3 : limit;
    const holds = new Map(); // token -> description
    return {
      get limit() {
        return max;
      },
      get size() {
        return holds.size;
      },
      canAcquire(count) {
        return holds.size + (count || 1) <= max;
      },
      acquire(token, description) {
        if (token == null) throw new Error('acquire requires a token');
        if (holds.has(token)) return;
        if (!this.canAcquire(1)) {
          throw new Error(
            'decoded-image budget exceeded: ' + holds.size + '/' + max
          );
        }
        holds.set(token, description || 'image');
      },
      release(token) {
        holds.delete(token);
      },
      descriptions() {
        return Array.from(holds.values());
      },
    };
  }

  // ---------- patch-rectangle geometry (reference-frame pixel space) --------

  function clampNum(v, lo, hi) {
    return Math.min(hi, Math.max(lo, v));
  }

  // Axis-aligned rectangle from two corner points, optionally intersected with
  // image bounds ({width, height}). Returns {x, y, w, h}; w/h may be 0.
  function normalizeRect(a, b, bounds) {
    let x0 = Math.min(a.x, b.x);
    let x1 = Math.max(a.x, b.x);
    let y0 = Math.min(a.y, b.y);
    let y1 = Math.max(a.y, b.y);
    if (bounds) {
      x0 = clampNum(x0, 0, bounds.width);
      x1 = clampNum(x1, 0, bounds.width);
      y0 = clampNum(y0, 0, bounds.height);
      y1 = clampNum(y1, 0, bounds.height);
    }
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // Intersect a rectangle with image bounds. Returns null when nothing usable
  // (under one pixel on either axis) remains.
  function clampRectToBounds(rect, width, height) {
    const out = normalizeRect(
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.w, y: rect.y + rect.h },
      { width, height }
    );
    if (out.w < 1 || out.h < 1) return null;
    return out;
  }

  // Snap a rectangle to the reference frame's original pixel grid: each edge
  // rounds to the nearest whole pixel. Returns null when the snapped rectangle
  // is smaller than one pixel on either axis.
  function snapRectToGrid(rect) {
    const x0 = Math.round(rect.x);
    const y0 = Math.round(rect.y);
    const x1 = Math.round(rect.x + rect.w);
    const y1 = Math.round(rect.y + rect.h);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 1 || h < 1) return null;
    return { x: x0, y: y0, w, h };
  }

  // Download filename carrying the box's top-left corner in reference-frame
  // pixels, e.g. patch_x120_y80.png.
  function patchFilename(rect) {
    return 'patch_x' + rect.x + '_y' + rect.y + '.png';
  }

  // Human-readable Chinese reason text used by the UI.
  const REASON_TEXT_ZH = {
    'missing-marks': '标记不完整：每张图都需要按相同顺序标两个布景点',
    'ref-coincident-marks': '参考帧的两个标记重合，无法确定旋转与缩放',
    'try-coincident-marks': '试拍帧的两个标记重合，无法确定旋转与缩放',
    'bad-ref-image': '参考帧图片无效：不是可用的 PNG 或已损坏',
    'bad-try-image': '试拍帧图片无效：不是可用的 PNG 或已损坏',
    'rejected-stale': '已被后续选择取代：只认最后一次选择',
    'server-error': '服务端校验失败，请稍后重试',
    'patch-no-overlay': '尚无成功叠图，先整对换上再框选出片',
    'patch-no-selection': '请先在叠图上拖拽框选手偶周围的一块',
    'patch-too-small': '选框不足 1 像素，无法按参考帧像素网格裁切',
    'patch-decode-failed': '重读试拍原图失败',
    'patch-encode-failed': '补片 PNG 编码失败',
  };

  return {
    distance,
    marksCoincident,
    validatePendingPair,
    computeSimilarity,
    applySimilarity,
    toCssMatrix,
    createSwapSession,
    createSlotRegistry,
    clampNum,
    normalizeRect,
    clampRectToBounds,
    snapRectToGrid,
    patchFilename,
    REASON_TEXT_ZH,
  };
});
