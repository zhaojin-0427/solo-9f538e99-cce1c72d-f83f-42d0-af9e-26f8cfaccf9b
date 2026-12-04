// app.js — browser wiring: file picking, marking, overlay swap lifecycle,
// and patch (补片) export from the committed overlay.
// All pure math/session/budget logic lives in overlay-core.js (OverlayCore).
//
// Decoded-image budget (hard requirement: <= 3 full-size decoded images at
// once, including ones about to be displayed — patch export counts too):
//   * A full-size ImageBitmap is acquired only to paint a canvas, and is
//     closed immediately afterwards, so the displayed overlay keeps no bitmap.
//   * Previews, swap probes and the patch re-decode share one serial lock, so
//     at most one transient decode runs at a time; a swap briefly holds its
//     two new bitmaps together (peak 2), always within the cap of three.
//   * The patch export decodes the test-shot original under that same lock,
//     paints the crop canvas, closes the bitmap, and only THEN encodes the
//     PNG — so encoding never holds the lock and a pair swap can complete
//     while a patch is still encoding.
//   * Canvas backing stores (overlay layers, previews, the patch crop) are
//     draw targets, not "decoded images", and the previews are deliberately
//     downscaled.

(function () {
  'use strict';

  const core = window.OverlayCore;

  const slots = core.createSlotRegistry(3);
  const session = core.createSwapSession();

  const MAX_PREVIEW_W = 360;
  const MAX_PREVIEW_H = 300;

  const el = {
    fileRef: document.getElementById('file-ref'),
    fileTry: document.getElementById('file-try'),
    canvasRef: document.getElementById('canvas-ref'),
    canvasTry: document.getElementById('canvas-try'),
    hintRef: document.getElementById('hint-ref'),
    hintTry: document.getElementById('hint-try'),
    clearRef: document.getElementById('clear-ref'),
    clearTry: document.getElementById('clear-try'),
    marksRef: document.getElementById('marks-ref'),
    marksTry: document.getElementById('marks-try'),
    apply: document.getElementById('apply'),
    opacity: document.getElementById('opacity'),
    opacityValue: document.getElementById('opacity-value'),
    status: document.getElementById('status'),
    stage: document.getElementById('stage'),
    layerRef: document.getElementById('layer-ref'),
    layerTry: document.getElementById('layer-try'),
    info: document.getElementById('transform-info'),
    infoScale: document.getElementById('info-scale'),
    infoRotate: document.getElementById('info-rotate'),
    infoTranslate: document.getElementById('info-translate'),
    infoResidual: document.getElementById('info-residual'),
    selectionBox: document.getElementById('selection'),
    exportPatch: document.getElementById('export-patch'),
    retryPatch: document.getElementById('retry-patch'),
    clearSelection: document.getElementById('clear-selection'),
    patchState: document.getElementById('patch-state'),
    patchStatus: document.getElementById('patch-status'),
  };

  // pending[role] = {
  //   file, width, height (full px), previewScale,
  //   marks: [{x,y} in FULL pixels]
  // }
  const pending = { ref: null, try: null };
  // Committed overlay state (null until first successful swap). The decoded
  // bitmaps are only held long enough to paint the two canvases, then closed;
  // what stays on screen lives in the canvas backing stores, so the steady
  // state holds ZERO full-size decoded images and a swap peaks at two.
  // committed = { dims, marks, transform, files }
  // `files` are the original File handles (not decoded images): the patch
  // export re-reads the test-shot original from here at export time.
  let committed = null;
  let previewSerial = { ref: 0, try: 0 };
  let tokenSerial = 0;
  const nextToken = (role) => 'tok-' + role + '-' + (++tokenSerial);

  // ---------- patch-export state --------------------------------------------
  // selection: {x, y, w, h} in REFERENCE-frame pixels (floats while dragging),
  // or null. Survives opacity changes and window resizes; on a new committed
  // pair it is intersected with the new reference bounds.
  let selection = null;
  let stageFit = 1; // CSS pixels per reference pixel, maintained by fitStage
  let dragStart = null; // reference-pixel corner where the current drag began
  // One patch at a time: while an export runs, further exports are refused.
  let exportBusy = false;
  // Snapshot of the last failed patch ({file, transform, rect, filename}) so
  // it can be retried later — even after the overlay pair has been swapped.
  let failedPatch = null;

  function setStatus(text, kind) {
    el.status.textContent = text || '';
    el.status.className = 'status' + (kind ? ' ' + kind : '');
  }

  function reasonText(code, detail) {
    const base = core.REASON_TEXT_ZH[code] || code;
    return detail ? base + '（' + detail + '）' : base;
  }

  // ---------- preview rendering (small canvas, transient full-size decode) --

  function drawPreview(role) {
    const state = pending[role];
    const target = role === 'ref' ? el.canvasRef : el.canvasTry;
    const hint = role === 'ref' ? el.hintRef : el.hintTry;
    const ctx = target.getContext('2d');
    if (!state) {
      ctx.clearRect(0, 0, target.width, target.height);
      hint.textContent = '未选片';
      hint.style.display = 'flex';
      return;
    }
    hint.style.display = 'none';
    ctx.clearRect(0, 0, target.width, target.height);
    const color = role === 'ref' ? '#e0a458' : '#6fb7d9';
    state.marks.forEach((p, i) => {
      const x = p.x * state.previewScale;
      const y = p.y * state.previewScale;
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#14171c';
      ctx.stroke();
      ctx.fillStyle = '#14171c';
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(i + 1), x, y + 0.5);
    });
    if (state.marks.length < 2) {
      ctx.fillStyle = 'rgba(231,235,240,0.85)';
      ctx.font = '13px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('点第 ' + (state.marks.length + 1) + ' 个布景点', 10, target.height - 12);
    }
  }

  function refreshMarkState(role) {
    const state = pending[role];
    const count = state ? state.marks.length : 0;
    const markEl = role === 'ref' ? el.marksRef : el.marksTry;
    const clearBtn = role === 'ref' ? el.clearRef : el.clearTry;
    markEl.textContent = '标记 ' + count + '/2';
    clearBtn.disabled = count === 0;
    el.apply.disabled = !(pending.ref && pending.try);
  }

  // Strictly serial latest-wins decode lock. Only ONE task body runs at a
  // time, so full-size decodes never overlap. A swap's two bitmaps are the
  // most that coexist, and previews run alone, keeping the decoded-image peak
  // at two — within the cap of three. A task that is stale by the time it
  // acquires the lock resolves immediately without decoding or holding a slot;
  // when swaps are queued back-to-back, only the newest generation decodes.
  let lockTail = Promise.resolve();
  function withFullDecodeLock(task, isStale) {
    const run = lockTail.then(() => {
      if (isStale && isStale()) return undefined;
      return task();
    });
    // The lock chain itself never rejects; callers still get the real
    // rejection through `run`, and one failed task cannot block later ones.
    lockTail = run.then(() => {}, () => {});
    return run;
  }

  function loadPreview(role, file) {
    const mySerial = ++previewSerial[role];
    return withFullDecodeLock(async () => {
      if (mySerial !== previewSerial[role]) return; // a newer choice for THIS role
      const token = nextToken('preview-' + role);
      let bitmap;
      try {
        // Full-size decode: counted against the 3-image budget, then closed.
        slots.acquire(token, '预览解码 ' + role);
        bitmap = await createImageBitmap(file);
        const scale = Math.min(
          MAX_PREVIEW_W / bitmap.width,
          MAX_PREVIEW_H / bitmap.height,
          1
        );
        const target = role === 'ref' ? el.canvasRef : el.canvasTry;
        target.width = Math.max(1, Math.round(bitmap.width * scale));
        target.height = Math.max(1, Math.round(bitmap.height * scale));
        target.getContext('2d').drawImage(bitmap, 0, 0, target.width, target.height);
        pending[role] = {
          file,
          width: bitmap.width,
          height: bitmap.height,
          previewScale: scale,
          marks: [],
        };
      } catch (err) {
        pending[role] = null;
        setStatus(
          reasonText(role === 'ref' ? 'bad-ref-image' : 'bad-try-image', err.message),
          'error'
        );
      } finally {
        if (bitmap) bitmap.close();
        slots.release(token);
        drawPreview(role);
        refreshMarkState(role);
      }
    }, () => mySerial !== previewSerial[role]);
  }

  // ---------- canvas marking ------------------------------------------------

  function canvasToFullPoint(canvas, state, ev) {
    const rect = canvas.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
    const backingX = (cssX / rect.width) * canvas.width;
    const backingY = (cssY / rect.height) * canvas.height;
    return {
      x: backingX / state.previewScale,
      y: backingY / state.previewScale,
    };
  }

  function bindCanvas(role, canvas) {
    canvas.addEventListener('click', (ev) => {
      const state = pending[role];
      if (!state) return;
      const p = canvasToFullPoint(canvas, state, ev);
      // First two clicks are marks 1 then 2; a third click restarts the pair.
      if (state.marks.length >= 2) state.marks = [p];
      else state.marks.push(p);
      drawPreview(role);
      refreshMarkState(role);
    });
  }
  bindCanvas('ref', el.canvasRef);
  bindCanvas('try', el.canvasTry);

  el.clearRef.addEventListener('click', () => {
    if (pending.ref) { pending.ref.marks = []; drawPreview('ref'); refreshMarkState('ref'); }
  });
  el.clearTry.addEventListener('click', () => {
    if (pending.try) { pending.try.marks = []; drawPreview('try'); refreshMarkState('try'); }
  });

  el.fileRef.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) void loadPreview('ref', file);
  });
  el.fileTry.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) void loadPreview('try', file);
  });

  // ---------- opacity: always adjustable, even while swapping ---------------

  el.opacity.addEventListener('input', () => {
    const v = Number(el.opacity.value) / 100;
    el.opacityValue.textContent = el.opacity.value + '%';
    el.layerTry.style.opacity = String(v);
  });

  // ---------- server-side PNG validation ------------------------------------

  async function validateOnServer(file, role) {
    const fd = new FormData();
    fd.append('role', role);
    fd.append('image', file);
    let resp;
    try {
      resp = await fetch('/api/validate', { method: 'POST', body: fd });
    } catch (err) {
      return { ok: false, reason: '网络错误：' + err.message };
    }
    let body = {};
    try { body = await resp.json(); } catch (_) { /* non-JSON error page */ }
    if (!resp.ok || !body.ok) {
      return { ok: false, reason: body.reason || 'HTTP ' + resp.status };
    }
    return { ok: true, width: body.width, height: body.height };
  }

  // ---------- the atomic pair swap ------------------------------------------

  // Decode one full-size image under the serial lock. The caller owns the
  // returned bitmap and must close it once it has been painted. A superseded
  // generation returns null after closing/releasing everything itself.
  async function decodeCandidate(file, role, gen) {
    const token = nextToken('probe-' + role);
    let bitmap;
    let acquired = false;
    try {
      if (session.isStale(gen)) return null;
      slots.acquire(token, '换片全尺寸解码 ' + role);
      acquired = true;
      bitmap = await createImageBitmap(file);
      if (session.isStale(gen)) {
        bitmap.close();
        slots.release(token);
        return null;
      }
      return {
        bitmap,
        token,
        role,
        width: bitmap.width,
        height: bitmap.height,
      };
    } catch (err) {
      if (bitmap) bitmap.close();
      if (acquired) slots.release(token);
      err.overlayRole = role;
      throw err;
    }
  }

  function fitStage() {
    if (!committed) return;
    const { width, height } = committed.dims.ref;
    const available = el.stage.parentElement.clientWidth || width;
    const fit = Math.min(1, available / width);
    stageFit = fit;
    el.stage.style.width = Math.round(width * fit) + 'px';
    el.stage.style.height = Math.round(height * fit) + 'px';

    el.layerRef.style.transform = 'scale(' + fit + ')';
    el.layerRef.style.transformOrigin = '0 0';
    // CSS transforms apply left-to-right, so scale the coordinate system first,
    // then express the similarity in those scaled units (translation included).
    const m = core.toCssMatrix(committed.transform);
    const mf = {
      a: m.a, b: m.b, c: m.c, d: m.d,
      e: m.e * fit, f: m.f * fit,
    };
    el.layerTry.style.transformOrigin = '0 0';
    el.layerTry.style.transform =
      'scale(' + fit + ') matrix(' +
      [mf.a, mf.b, mf.c, mf.d, mf.e, mf.f].map((n) => n.toFixed(6)).join(', ') + ')';
    renderSelection();
  }
  window.addEventListener('resize', fitStage);

  // Paint both freshly decoded bitmaps onto the stage canvases, then release
  // them: the canvas backing stores retain the pixels without counting as
  // decoded images.
  function paintOverlay(refBitmap, tryBitmap) {
    el.layerRef.width = refBitmap.width;
    el.layerRef.height = refBitmap.height;
    el.layerRef.getContext('2d').drawImage(refBitmap, 0, 0);

    el.layerTry.width = refBitmap.width;
    el.layerTry.height = refBitmap.height;
    el.layerTry.getContext('2d').drawImage(tryBitmap, 0, 0);

    el.stage.classList.remove('empty');
    el.opacity.disabled = false;
    fitStage();
    el.layerTry.style.opacity = String(Number(el.opacity.value) / 100);
  }

  function renderCommitted() {
    const t = committed.transform;
    el.info.hidden = false;
    el.infoScale.textContent = t.scale.toFixed(6) + ' ×';
    el.infoRotate.textContent = t.degrees.toFixed(3) + '°';
    el.infoTranslate.textContent = 'x=' + t.tx.toFixed(2) + '，y=' + t.ty.toFixed(2);
    const residuals = committed.marks.try.map((p, i) => {
      const q = core.applySimilarity(t, p);
      return core.distance(q, committed.marks.ref[i]);
    });
    el.infoResidual.textContent = '最大 ' + Math.max(...residuals).toExponential(2) + ' px';
  }

  async function applySwap() {
    if (!pending.ref || !pending.try) return;
    const gen = session.begin();

    // Snapshot this generation's exact selection. Later file choices replace
    // `pending`; they must never mutate what an in-flight generation validates.
    const refState = pending.ref;
    const tryState = pending.try;
    const refFile = refState.file;
    const tryFile = tryState.file;

    // 1) Mark pair validation (full-pixel coordinates).
    const pair = {
      refMarks: refState.marks.map((p) => ({ ...p })),
      tryMarks: tryState.marks.map((p) => ({ ...p })),
    };
    const markErr = core.validatePendingPair(pair);
    if (markErr) {
      if (session.isCurrent(gen)) setStatus(reasonText(markErr), 'error');
      return;
    }

    setStatus('正在校验两张 PNG 并试解码，旧叠图保留可调…', 'busy');

    // 2) Server-side PNG validation (no local decode involved).
    const [refResult, tryResult] = await Promise.all([
      validateOnServer(refFile, 'ref').catch((e) => ({ ok: false, reason: e.message })),
      validateOnServer(tryFile, 'try').catch((e) => ({ ok: false, reason: e.message })),
    ]);
    if (session.isStale(gen)) return; // a newer selection owns the UI now
    if (!refResult.ok) {
      setStatus(reasonText('bad-ref-image', refResult.reason), 'error');
      return;
    }
    if (!tryResult.ok) {
      setStatus(reasonText('bad-try-image', tryResult.reason), 'error');
      return;
    }

    // 3) Full-size decodes, serialised through one lock. A bitmap is released
    //    as soon as it has been painted, so at most the two new bitmaps ever
    //    coexist (peak 2 <= 3), regardless of how many overlays already exist.
    const decoded = await withFullDecodeLock(async () => {
      if (session.isStale(gen)) return null; // superseded before any decode
      const refDecoded = await decodeCandidate(refFile, 'ref', gen);
      if (!refDecoded) return null;
      let tryDecoded;
      try {
        tryDecoded = await decodeCandidate(tryFile, 'try', gen);
      } catch (err) {
        refDecoded.bitmap.close();
        slots.release(refDecoded.token);
        return { error: err };
      }
      if (!tryDecoded) {
        refDecoded.bitmap.close();
        slots.release(refDecoded.token);
        return null;
      }
      return { refDecoded, tryDecoded };
    }, () => session.isStale(gen));

    // `null` means this generation was superseded (skipped or returned stale).
    if (!decoded) return;
    if (decoded.error) {
      if (session.isCurrent(gen)) {
        const code = decoded.error.overlayRole === 'ref'
          ? 'bad-ref-image' : 'bad-try-image';
        setStatus(reasonText(code, decoded.error.message), 'error');
      }
      return;
    }

    const { refDecoded, tryDecoded } = decoded;

    // Re-check after the await boundary: a newer generation may have begun
    // while these bitmaps were being decoded. Discard and leave the prior
    // overlay (which lives in the canvases) untouched.
    if (session.isStale(gen)) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      return;
    }

    // 4) Similarity transform from the four marks.
    let transform;
    try {
      transform = core.computeSimilarity(pair.refMarks, pair.tryMarks);
    } catch (err) {
      refDecoded.bitmap.close();
      tryDecoded.bitmap.close();
      slots.release(refDecoded.token);
      slots.release(tryDecoded.token);
      if (session.isCurrent(gen)) setStatus(err.message, 'error');
      return;
    }

    // 5) Atomic commit: compute the new state, paint both canvases, then close
    //    the bitmaps and release their slots. The previous overlay needs no
    //    explicit cleanup because it never held decoded bitmaps.
    committed = {
      dims: {
        ref: { width: refDecoded.width, height: refDecoded.height },
        try: { width: tryDecoded.width, height: tryDecoded.height },
      },
      marks: {
        ref: pair.refMarks.map((p) => ({ ...p })),
        try: pair.tryMarks.map((p) => ({ ...p })),
      },
      transform,
      // Original File handles for the patch export's re-read of the test
      // shot. File handles are not decoded images and hold no budget slot.
      files: { ref: refFile, try: tryFile },
    };
    paintOverlay(refDecoded.bitmap, tryDecoded.bitmap);
    refDecoded.bitmap.close();
    tryDecoded.bitmap.close();
    slots.release(refDecoded.token);
    slots.release(tryDecoded.token);

    session.commit(gen);
    renderCommitted();
    // The box belongs to the reference frame's pixel grid: intersect it with
    // the new frame's bounds (dropping it if it fell entirely outside).
    if (selection) {
      selection = core.clampRectToBounds(
        selection, committed.dims.ref.width, committed.dims.ref.height
      );
    }
    renderSelection();
    updatePatchControls();
    setStatus(
      '整对换上成功：缩放 ' + transform.scale.toFixed(4) +
      ' ×，旋转 ' + transform.degrees.toFixed(2) + '°',
      'ok'
    );
  }

  el.apply.addEventListener('click', () => { void applySwap(); });

  // ---------- patch export: box a region on the overlay, download a PNG -----

  function setPatchStatus(text, kind) {
    el.patchStatus.textContent = text || '';
    el.patchStatus.className = 'status' + (kind ? ' ' + kind : '');
  }

  // Position the rubber band from the reference-pixel selection through the
  // current responsive fit.
  function renderSelection() {
    if (!selection || !committed) {
      el.selectionBox.style.display = 'none';
      return;
    }
    el.selectionBox.style.display = 'block';
    el.selectionBox.style.left = (selection.x * stageFit) + 'px';
    el.selectionBox.style.top = (selection.y * stageFit) + 'px';
    el.selectionBox.style.width = (selection.w * stageFit) + 'px';
    el.selectionBox.style.height = (selection.h * stageFit) + 'px';
  }

  function updatePatchControls() {
    const snapped = selection && committed ? core.snapRectToGrid(selection) : null;
    el.exportPatch.disabled = !(committed && snapped && !exportBusy);
    el.retryPatch.hidden = !failedPatch;
    el.retryPatch.disabled = exportBusy || !failedPatch;
    el.clearSelection.disabled = !selection;
    el.patchState.textContent = snapped
      ? '选框 ' + snapped.w + '×' + snapped.h +
        '，左上角 (' + snapped.x + ', ' + snapped.y + ')'
      : '未框选';
  }

  // Pointer position -> reference-frame pixel, clamped to the frame so the
  // box (and the filename coordinates) never leave the original pixel grid.
  function stageToRefPoint(ev) {
    const rect = el.stage.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    const cssY = ev.clientY - rect.top;
    return {
      x: core.clampNum(cssX / stageFit, 0, committed.dims.ref.width),
      y: core.clampNum(cssY / stageFit, 0, committed.dims.ref.height),
    };
  }

  el.stage.addEventListener('pointerdown', (ev) => {
    if (!committed) return;
    dragStart = stageToRefPoint(ev);
    selection = { x: dragStart.x, y: dragStart.y, w: 0, h: 0 };
    if (el.stage.setPointerCapture && ev.pointerId != null) {
      try { el.stage.setPointerCapture(ev.pointerId); } catch (_) { /* noop */ }
    }
    if (ev.preventDefault) ev.preventDefault();
    renderSelection();
    updatePatchControls();
  });
  el.stage.addEventListener('pointermove', (ev) => {
    if (!dragStart || !committed) return;
    selection = core.normalizeRect(
      dragStart, stageToRefPoint(ev), committed.dims.ref
    );
    renderSelection();
    updatePatchControls();
  });
  function finishDrag(ev, cancel) {
    if (!dragStart) return;
    const rect = cancel
      ? null
      : core.normalizeRect(dragStart, stageToRefPoint(ev), committed.dims.ref);
    dragStart = null;
    // A box must cover at least one reference pixel on both axes.
    selection = rect && rect.w >= 1 && rect.h >= 1 ? rect : null;
    renderSelection();
    updatePatchControls();
  }
  el.stage.addEventListener('pointerup', (ev) => finishDrag(ev, false));
  el.stage.addEventListener('pointercancel', (ev) => finishDrag(ev, true));

  el.clearSelection.addEventListener('click', () => {
    selection = null;
    renderSelection();
    updatePatchControls();
  });

  function canvasToPngBlob(canvas) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('浏览器返回了空的 PNG 数据'));
        }, 'image/png');
      } catch (err) {
        reject(err);
      }
    });
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  // Export one patch from a frozen snapshot: the pair and box as they were
  // when the button was clicked. Later swaps never rewrite an in-flight or
  // failed snapshot, so a retry still produces the ORIGINAL patch.
  async function runExport(snapshot) {
    if (exportBusy) return;
    exportBusy = true;
    failedPatch = null;
    updatePatchControls();
    setPatchStatus(
      '正在重读试拍原图，按参考帧像素网格裁出 ' + snapshot.filename + '…',
      'busy'
    );
    try {
      // Phase A — full-size re-decode of the test-shot original, under the
      // shared serial lock and the 3-image budget. The bitmap is painted onto
      // the crop canvas and closed BEFORE the lock is released, so the lock
      // (and the decoded image) is never held during encoding.
      const patchCanvas = await withFullDecodeLock(async () => {
        const token = nextToken('patch');
        let bitmap;
        try {
          slots.acquire(token, '补片重读试拍原图');
          bitmap = await createImageBitmap(snapshot.file);
          const canvas = document.createElement('canvas');
          canvas.width = snapshot.rect.w;
          canvas.height = snapshot.rect.h;
          const ctx = canvas.getContext('2d');
          // Map test-shot pixels onto the reference grid, then shift the crop
          // origin to (0,0). The canvas starts fully transparent: wherever the
          // aligned test shot does not cover the box stays empty, and the
          // shot's own alpha is preserved by drawImage.
          const m = core.toCssMatrix(snapshot.transform);
          ctx.setTransform(
            m.a, m.b, m.c, m.d,
            m.e - snapshot.rect.x, m.f - snapshot.rect.y
          );
          ctx.drawImage(bitmap, 0, 0);
          return canvas;
        } catch (err) {
          err.patchPhase = 'decode';
          throw err;
        } finally {
          if (bitmap) bitmap.close();
          slots.release(token);
        }
      });

      // Phase B — PNG encoding happens AFTER the lock is released, so a full
      // pair swap can decode and commit while this patch is still encoding.
      let blob;
      try {
        blob = await canvasToPngBlob(patchCanvas);
      } catch (err) {
        err.patchPhase = 'encode';
        throw err;
      }
      downloadBlob(blob, snapshot.filename);
      setPatchStatus(
        '补片已导出：' + snapshot.filename +
        '（' + snapshot.rect.w + '×' + snapshot.rect.h + '，透明底）',
        'ok'
      );
    } catch (err) {
      // Keep the exact snapshot: the same patch can be retried later, even
      // after the overlay pair has been swapped out from under it.
      failedPatch = snapshot;
      const code = err.patchPhase === 'encode'
        ? 'patch-encode-failed'
        : 'patch-decode-failed';
      setPatchStatus(reasonText(code, err.message) + '；可点“重试补片”', 'error');
    } finally {
      exportBusy = false;
      updatePatchControls();
    }
  }

  el.exportPatch.addEventListener('click', () => {
    if (exportBusy) return; // one patch at a time
    if (!committed) {
      setPatchStatus(reasonText('patch-no-overlay'), 'error');
      return;
    }
    if (!selection) {
      setPatchStatus(reasonText('patch-no-selection'), 'error');
      return;
    }
    const rect = core.snapRectToGrid(selection);
    if (!rect) {
      setPatchStatus(reasonText('patch-too-small'), 'error');
      return;
    }
    // Freeze the pair and the box as of this click.
    void runExport({
      file: committed.files.try,
      transform: { ...committed.transform },
      rect,
      filename: core.patchFilename(rect),
    });
  });

  el.retryPatch.addEventListener('click', () => {
    if (exportBusy || !failedPatch) return;
    void runExport(failedPatch);
  });

  updatePatchControls();

  // Expose internals for automated self-tests (harmless in normal use).
  window.__overlay = {
    core,
    get slots() { return slots; },
    get session() { return session; },
    get pending() { return pending; },
    get committed() { return committed; },
    get selection() { return selection; },
    get failedPatch() { return failedPatch; },
    get exportBusy() { return exportBusy; },
    get stageFit() { return stageFit; },
    applySwap,
  };
})();
