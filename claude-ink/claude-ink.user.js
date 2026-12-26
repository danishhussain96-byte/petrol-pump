// ==UserScript==
// @name         Claude Ink
// @namespace    claude-ink
// @version      2.6.0
// @description  Write, draw and highlight on claude.ai with Apple Pencil (or a mouse). Finger still scrolls. Works on file previews too.
// @match        https://*/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

// How it works
// - The top claude.ai page shows the toolbar. File previews (.docx, artifacts) live in
//   separate frames; Claude Ink runs inside those too and takes orders from the toolbar.
// - While you write, the line is drawn on a fixed overlay for zero lag. When you lift the
//   Pencil, the stroke is placed INSIDE the paragraph you wrote on, so the browser scrolls
//   ink and text together, exactly, with no catch-up wobble.

(() => {
  const CLAUDE = /^https:\/\/([a-z0-9-]+\.)*claude\.ai$/;

  function main(W, role, link) {
    const D = W.document;
    if (!D || !D.body || W.__claudeInk) return;
    W.__claudeInk = { role };
    const isTop = role === 'top';

    // ---------- State ----------
    const COLORS = ['#e5484d', '#3b82f6', '#22c55e', '#f5a524', '#111111', '#ffffff'];
    const ALPHA = { pen: 1, highlighter: 0.3 };
    const SIZE = {
      pen:         { presets: [1, 2, 3, 5, 8, 12],  min: 0.5, max: 24,  step: 0.5, def: 2.5 },
      highlighter: { presets: [6, 10, 16, 24, 34],  min: 4,   max: 60,  step: 2,   def: 18 },
      eraser:      { presets: [8, 16, 28, 44],      min: 4,   max: 100, step: 4,   def: 16 },
    };
    const st = {
      on: false, visible: true, tool: 'pen', color: COLORS[0],
      strokes: [], history: [], redo: [], cur: null, scroller: null,
      path: isTop ? W.location.pathname : null,   // frames learn the chat's path from the toolbar
      showSizes: false,
    };
    const prefs = { size: { pen: SIZE.pen.def, highlighter: SIZE.highlighter.def, eraser: SIZE.eraser.def }, pressure: true };
    const store = {
      get(k) { try { return W.localStorage.getItem(k); } catch (_) { return null; } },
      set(k, v) { try { v == null ? W.localStorage.removeItem(k) : W.localStorage.setItem(k, v); } catch (_) {} },
    };
    if (isTop) {
      try {
        const saved = JSON.parse(store.get('claude-ink-prefs') || '{}');
        Object.assign(prefs.size, saved.size || {});
        if (typeof saved.pressure === 'boolean') prefs.pressure = saved.pressure;
      } catch (_) {}
    }
    const savePrefs = () => store.set('claude-ink-prefs', JSON.stringify(prefs));
    const clampSize = (tool, v) => Math.min(SIZE[tool].max, Math.max(SIZE[tool].min, Math.round(v / SIZE[tool].step) * SIZE[tool].step));
    const penPressure = ev => (ev.pointerType === 'pen' && prefs.pressure) ? (ev.pressure || 0.5) : 0.5;
    const storeKey = () => st.path == null ? null
      : 'claude-ink:' + st.path + (isTop ? '' : '|' + W.location.href.split('#')[0]);

    // ---------- Live overlay (only the line being written right now) ----------
    const canvas = D.createElement('canvas');
    canvas.id = 'claude-ink-canvas';
    Object.assign(canvas.style, {
      position: 'fixed', left: '0', top: '0', right: 'auto', bottom: 'auto',
      pointerEvents: 'none', zIndex: '2147483000',
      // Set here, not in a style sheet: some pages (quizzes, apps) block added style sheets,
      // and then Safari would paint this layer white with a black border over the page.
      margin: '0', padding: '0', border: '0', background: 'transparent', overflow: 'visible',
      maxWidth: 'none', maxHeight: 'none', outline: 'none', boxShadow: 'none', color: 'transparent',
    });
    const ctx = canvas.getContext('2d', { desynchronized: true }) || canvas.getContext('2d');
    D.body.appendChild(canvas);
    function sizeCanvas() {
      // Exact px, never 100vh: on iPad Safari 100vh is taller than the visible area
      const dpr = W.devicePixelRatio || 1;
      const w = D.documentElement.clientWidth || W.innerWidth, h = W.innerHeight;
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      redraw();
    }

    // ---------- Finding what was written on ----------
    const cs = el => W.getComputedStyle(el);
    function isScrollable(el) {
      if (!el || el === D.body || el === D.documentElement) return false;
      const oy = cs(el).overflowY;
      return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1;
    }
    function hit(x, y) {
      const hide = [canvas, bar].filter(Boolean).map(el => [el, el.style.visibility]);
      hide.forEach(([el]) => { el.style.visibility = 'hidden'; });
      const el = D.elementFromPoint(x, y);
      hide.forEach(([el, v]) => { el.style.visibility = v; });
      return el;
    }
    function findScroller(x = W.innerWidth / 2, y = W.innerHeight / 2) {
      let el = hit(x, y);
      while (el && !isScrollable(el)) el = el.parentElement;
      return el || D.scrollingElement || D.documentElement;
    }
    const INLINE = /^(inline|contents)/;
    const NO_KIDS = /^(IMG|CANVAS|VIDEO|AUDIO|IFRAME|INPUT|TEXTAREA|SELECT|HR|BR|OBJECT|EMBED|PICTURE)$/;
    // The element a stroke is pinned to: the paragraph / list item / page under the Pencil
    function anchorAt(x, y) {
      let el = hit(x, y);
      if (!el) return null;
      if (el.namespaceURI === 'http://www.w3.org/2000/svg') el = (el.ownerSVGElement || el).parentElement || el.parentElement;
      // A scroll area itself never moves: pin to its content instead
      while (el && isScrollable(el)) {
        const kids = [...el.children].filter(k => { const r = k.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        el = kids.find(k => { const r = k.getBoundingClientRect(); return y >= r.top && y <= r.bottom; })
          || kids.reduce((b, k) => { const r = k.getBoundingClientRect(), d = Math.min(Math.abs(r.top - y), Math.abs(r.bottom - y));
               return !b || d < b.d ? { k, d } : b; }, null)?.k || null;
      }
      while (el && el.parentElement && (NO_KIDS.test(el.tagName) || INLINE.test(cs(el).display))) el = el.parentElement;
      // Written in the gap between paragraphs: pin to the nearest paragraph, not the whole message
      for (let guard = 0; el && guard < 8; guard++) {
        const kids = [...el.children].filter(k => !/^(SCRIPT|STYLE|TEMPLATE)$/.test(k.tagName) && !k.classList.contains('claude-ink-baked')
          && !INLINE.test(cs(k).display) && !NO_KIDS.test(k.tagName));
        if (!kids.length) break;
        let best = null;
        for (const k of kids) {
          const r = k.getBoundingClientRect();
          if (!r.width || !r.height) continue;
          const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
          const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
          if (!best || dy + dx < best.d) best = { k, d: dy + dx };
        }
        if (!best || best.d > 24) break;
        el = best.k;
      }
      if (el === D.documentElement) el = D.body;   // empty space: pin to the page itself
      if (!el) return null;
      return el;   // may be <body>: e.g. a picture filling a whole preview frame
    }
    function pathOf(el) {
      const path = [];
      while (el && el !== D.body) {
        const p = el.parentElement;
        if (!p) return null;
        path.unshift([...p.children].indexOf(el));
        el = p;
      }
      return el === D.body ? path : null;
    }
    function resolvePath(path) {
      let el = D.body;
      for (const i of path) { el = el && el.children[i]; if (!el) return null; }
      return el;
    }
    const setEl = (s, el) => Object.defineProperty(s, '_el', { value: el, writable: true, enumerable: false, configurable: true });
    function anchorEl(s) {
      if (!s.a) return null;
      if (!(s._el && s._el.isConnected)) setEl(s, resolvePath(s.a));
      return s._el || null;
    }
    // Screen position of a stroke's (0,0)
    function strokeOrigin(s) {
      if (s.a) {
        const el = anchorEl(s);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return (r.width || r.height) ? { x: r.left, y: r.top } : null;
      }
      // Ink saved by version 1.x: relative to a scroll area
      const sc = (s._el && s._el.isConnected) ? s._el : (st.scroller && st.scroller.isConnected ? st.scroller : (st.scroller = findScroller()));
      const root = sc === D.scrollingElement || sc === D.documentElement;
      const r = root ? { left: 0, top: 0 } : sc.getBoundingClientRect();
      return { x: r.left - sc.scrollLeft, y: r.top - sc.scrollTop };
    }

    // ---------- Drawing ----------
    function drawStroke(c, s, o) {
      const p = s.pred && s.pred.length ? s.pts.concat(s.pred) : s.pts;
      if (!p.length) return;
      c.save();
      c.globalAlpha = s.alpha;
      c.strokeStyle = c.fillStyle = s.color;
      c.lineCap = c.lineJoin = 'round';
      if (p.length === 1) {
        c.beginPath();
        c.arc(p[0][0] + o.x, p[0][1] + o.y, s.width * (s.tool === 'pen' ? 0.5 + p[0][2] : 1) / 2, 0, Math.PI * 2);
        c.fill();
      } else if (s.tool === 'highlighter') {
        c.lineWidth = s.width;
        c.lineCap = 'butt';
        c.beginPath();
        c.moveTo(p[0][0] + o.x, p[0][1] + o.y);
        for (let i = 1; i < p.length; i++) c.lineTo(p[i][0] + o.x, p[i][1] + o.y);
        c.stroke();
      } else {
        for (let i = 1; i < p.length; i++) {
          const a = p[i - 1], b = p[i], prev = p[i - 2] || a;
          c.lineWidth = s.width * (0.5 + (a[2] + b[2]) / 2);
          c.beginPath();
          c.moveTo((prev[0] + a[0]) / 2 + o.x, (prev[1] + a[1]) / 2 + o.y);
          c.quadraticCurveTo(a[0] + o.x, a[1] + o.y, (a[0] + b[0]) / 2 + o.x, (a[1] + b[1]) / 2 + o.y);
          c.stroke();
        }
        // Finish the line right up to the tip (smoothing stops halfway along the last step)
        const n = p.length, a = p[n - 2], b = p[n - 1];
        c.lineWidth = s.width * (0.5 + b[2]);
        c.beginPath();
        c.moveTo((a[0] + b[0]) / 2 + o.x, (a[1] + b[1]) / 2 + o.y);
        c.lineTo(b[0] + o.x, b[1] + o.y);
        c.stroke();
      }
      c.restore();
    }
    // Overlay: the line being written + any old 1.x ink that is not pinned to text
    function redraw() {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!st.visible) return;
      for (const s of st.strokes) if (!s.a) { const o = strokeOrigin(s); if (o) drawStroke(ctx, s, o); }
      if (live) drawLive();
      else if (st.cur && st.cur.tool !== 'eraser') { const o = strokeOrigin(st.cur); if (o) drawStroke(ctx, st.cur, o); }
    }

    // ---------- Pinned ink: a small canvas placed inside the text element ----------
    const baked = new Map();          // stroke -> canvas
    const madeRelative = new WeakSet();
    const ensurePositioned = el => { if (cs(el).position === 'static') { el.style.position = 'relative'; madeRelative.add(el); } };

    // Line being written: drawn INSIDE the element it is pinned to, like finished ink, so it
    // is exactly under the tip even where a fixed screen layer would be out of line.
    let live = null;   // { c, k, o }
    function startLive(el) {
      endLive();
      const r = el.getBoundingClientRect();
      const dpr = W.devicePixelRatio || 1;
      const vw = D.documentElement.clientWidth || W.innerWidth, vh = W.innerHeight;
      const c = D.createElement('canvas');
      c.className = 'claude-ink-baked claude-ink-live';
      c.setAttribute('aria-hidden', 'true');
      c.width = Math.round(vw * dpr); c.height = Math.round(vh * dpr);
      Object.assign(c.style, {
        position: 'absolute', width: vw + 'px', height: vh + 'px', pointerEvents: 'none', zIndex: '2147482001',
        margin: '0', padding: '0', border: '0', maxWidth: 'none', maxHeight: 'none', background: 'transparent',
      });
      ensurePositioned(el);
      // Cover the screen as it is now: canvas (0,0) = screen (0,0) at the start of the stroke
      c.style.left = (-r.left - el.clientLeft) + 'px';
      c.style.top = (-r.top - el.clientTop) + 'px';
      el.appendChild(c);
      const k = c.getContext('2d', { desynchronized: true }) || c.getContext('2d');
      k.setTransform(dpr, 0, 0, dpr, 0, 0);
      live = { c, k, o: { x: r.left, y: r.top } };
    }
    function drawLive() {
      if (!live || !st.cur) return;
      live.k.clearRect(0, 0, live.c.width, live.c.height);
      if (st.visible) drawStroke(live.k, st.cur, live.o);
    }
    function endLive() { if (live) { live.c.remove(); live = null; } }
    function bake(s) {
      const pad = s.width * 1.6 + 4;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of s.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
      const dpr = W.devicePixelRatio || 1;
      const c = D.createElement('canvas');
      c.className = 'claude-ink-baked';
      c.setAttribute('aria-hidden', 'true');
      c.width = Math.ceil((x1 - x0) * dpr);
      c.height = Math.ceil((y1 - y0) * dpr);
      Object.assign(c.style, {
        position: 'absolute', width: (x1 - x0) + 'px', height: (y1 - y0) + 'px',
        pointerEvents: 'none', zIndex: '2147482000', margin: '0', padding: '0', border: '0',
        maxWidth: 'none', maxHeight: 'none', background: 'transparent',
      });
      c.dataset.x = x0; c.dataset.y = y0;
      const k = c.getContext('2d');
      k.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawStroke(k, s, { x: -x0, y: -y0 });
      return c;
    }
    function place(s) {
      let c = baked.get(s);
      const el = anchorEl(s);
      if (!el) { if (c) c.remove(); return; }
      if (!c) { c = bake(s); baked.set(s, c); }
      if (c.parentElement !== el) {
        ensurePositioned(el);
        // Points are from the element's outer corner; an absolute child starts inside its border
        c.style.left = (+c.dataset.x - el.clientLeft) + 'px';
        c.style.top = (+c.dataset.y - el.clientTop) + 'px';
        el.appendChild(c);
      }
      const show = st.visible ? '' : 'none';
      if (c.style.display !== show) c.style.display = show;
    }
    function sync() {
      const live = new Set(st.strokes);
      for (const [s, c] of baked) if (!live.has(s)) { c.remove(); baked.delete(s); }
      for (const s of st.strokes) if (s.a) place(s);
      redraw();
    }
    // Pages re-render text (a reply streaming in): put ink back if it was knocked off
    function keepPinned() {
      for (const s of st.strokes) {
        if (!s.a) continue;
        const c = baked.get(s);
        if (!c || !c.isConnected || !(s._el && s._el.isConnected) || c.parentElement !== s._el) place(s);
      }
    }

    // ---------- Saving (per chat) ----------
    function save() {
      for (const s of st.strokes) if (s.a && s._el && s._el.isConnected) { const p = pathOf(s._el); if (p) s.a = p; }
      const k = storeKey();
      if (k) store.set(k, st.strokes.length ? JSON.stringify(st.strokes) : null);
    }
    function load() {
      for (const c of baked.values()) c.remove();
      baked.clear();
      const k = storeKey();
      try { st.strokes = k ? JSON.parse(store.get(k) || '[]') : []; } catch (_) { st.strokes = []; }
      st.history = []; st.redo = []; st.scroller = null;
      sync();
    }

    // ---------- History ----------
    // Frames started directly by the page talk through `link`; others use postMessage
    const tellTop = msg => {
      msg = Object.assign({ claudeInk: 1 }, msg);
      if (link) { link(msg, W); return; }
      try { W.parent.postMessage(msg, '*'); } catch (_) {}
    };
    function pushHistory(h) {
      st.history.push(h);
      st.redo = [];
      if (!isTop) tellTop({ type: 'did' });   // so the toolbar's undo can reach this frame
    }
    function undoLocal() {
      const h = st.history.pop();
      if (!h) return;
      if (h.type === 'draw') st.redo.push({ type: 'draw', stroke: st.strokes.pop() });
      else { st.strokes.push(...h.strokes); st.redo.push(h); }
      save(); sync();
    }
    function redoLocal() {
      const r = st.redo.pop();
      if (!r) return;
      if (r.type === 'draw') { st.strokes.push(r.stroke); st.history.push({ type: 'draw' }); }
      else { st.strokes = st.strokes.filter(s => !r.strokes.includes(s)); st.history.push(r); }
      save(); sync();
    }
    function clearLocal() { st.strokes = []; st.history = []; st.redo = []; save(); sync(); }

    // ---------- Eraser: removes whole strokes it touches ----------
    function eraseAt(cx, cy) {
      const r = prefs.size.eraser / 2 + 4;
      const removed = [];
      st.strokes = st.strokes.filter(s => {
        const o = strokeOrigin(s);
        if (!o) return true;
        const x = cx - o.x, y = cy - o.y;
        const h = s.pts.some(([px, py]) => (px - x) ** 2 + (py - y) ** 2 < (r + s.width / 2) ** 2);
        if (h) removed.push(s);
        return !h;
      });
      if (removed.length) { st.lastErase = (st.lastErase || []).concat(removed); sync(); }
    }

    // ---------- Pencil input ----------
    const inToolbar = el => el && el.closest && el.closest('#claude-ink-bar');
    const isEditable = el => el && el.closest && el.closest('textarea, input, select, [contenteditable=""], [contenteditable="true"], .ProseMirror');
    let activeId = null;
    // Every iframe on this page, including ones inside shadow roots
    function frames() {
      const out = [...D.querySelectorAll('iframe')];
      for (const el of D.querySelectorAll('*')) if (el.shadowRoot) out.push(...el.shadowRoot.querySelectorAll('iframe'));
      return out;
    }
    const where = () => isTop ? 'claude.ai page' : (W.location.host || 'sealed frame') + (W.location.protocol === 'about:' ? ' (inline frame)' : '');
    // Report each Pencil touch to the toolbar's info panel
    function report(result, e) {
      const info = { type: 'pen', where: where(), result, kind: e.pointerType, on: st.on };
      if (isTop) showPen(info); else tellTop(info);
    }
    function onDown(e) {
      if (e.pointerType !== 'touch' && !(e.pointerType === 'mouse' && e.button !== 0) && !inToolbar(e.target)) {
        report(!st.on ? 'ink is off here' : !st.visible ? 'ink hidden' : isEditable(e.target) ? 'text box (left for Scribble)' : 'drawing', e);
      }
      if (!st.on || !st.visible || e.pointerType === 'touch') return;   // fingers keep scrolling
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (inToolbar(e.target) || isEditable(e.target)) return;         // Scribble still works in text boxes
      e.preventDefault();
      e.stopPropagation();
      activeId = e.pointerId;
      if (st.tool === 'eraser') {
        st.cur = { tool: 'eraser', pts: [] };
        st.lastErase = [];
        eraseAt(e.clientX, e.clientY);
        return;
      }
      st.cur = { tool: st.tool, color: st.color, width: prefs.size[st.tool], alpha: ALPHA[st.tool], pts: [] };
      const el = anchorAt(e.clientX, e.clientY);
      const p = el && pathOf(el);
      if (p) { st.cur.a = p; setEl(st.cur, el); }
      if (!p || !strokeOrigin(st.cur)) { delete st.cur.a; setEl(st.cur, findScroller(e.clientX, e.clientY)); }
      const o = strokeOrigin(st.cur);
      st.cur.pts.push([e.clientX - o.x, e.clientY - o.y, penPressure(e)]);
      if (st.cur.a) startLive(st.cur._el);
      redraw();
    }
    function onMove(e) {
      if (!st.cur || e.pointerId !== activeId) return;
      e.preventDefault();
      e.stopPropagation();
      const evs = (e.getCoalescedEvents && e.getCoalescedEvents()) || [];
      for (const ev of (evs.length ? evs : [e])) {
        if (st.cur.tool === 'eraser') { eraseAt(ev.clientX, ev.clientY); continue; }
        const o = strokeOrigin(st.cur) || { x: 0, y: 0 };
        const x = ev.clientX - o.x, y = ev.clientY - o.y;
        const last = st.cur.pts[st.cur.pts.length - 1];
        if ((last[0] - x) ** 2 + (last[1] - y) ** 2 < 1) continue;
        st.cur.pts.push([x, y, penPressure(ev)]);
      }
      if (st.cur.tool !== 'eraser') {
        // Predicted points close the gap between ink and tip when moving fast
        const pe = (e.getPredictedEvents && e.getPredictedEvents()) || [];
        const o = strokeOrigin(st.cur) || { x: 0, y: 0 };
        const lp = st.cur.pts[st.cur.pts.length - 1];
        st.cur.pred = pe.slice(0, 2).map(ev => [ev.clientX - o.x, ev.clientY - o.y, lp[2]]);
      }
      redraw();
    }
    function onUp(e) {
      if (!st.cur || e.pointerId !== activeId) return;
      e.preventDefault();
      const s = st.cur;
      st.cur = null;
      endLive();
      quietUntil = Date.now() + 500;   // the tap that ends a stroke must not press a button
      activeId = null;
      if (s.tool === 'eraser') {
        if (st.lastErase && st.lastErase.length) pushHistory({ type: 'erase', strokes: st.lastErase });
      } else {
        delete s.pred;
        st.strokes.push(s);
        pushHistory({ type: 'draw' });
      }
      save();
      sync();
    }
    const opt = { capture: true, passive: false };
    // Writing over a quiz answer or link must not click it
    let quietUntil = 0;
    const swallow = e => {
      if (activeId !== null || Date.now() < quietUntil) {
        if (inToolbar(e.target)) return;
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      }
    };
    for (const t of ['click', 'mousedown', 'mouseup', 'touchend', 'contextmenu']) D.addEventListener(t, swallow, opt);
    D.addEventListener('pointerdown', onDown, opt);
    D.addEventListener('pointermove', onMove, opt);
    D.addEventListener('pointerup', onUp, opt);
    D.addEventListener('pointercancel', onUp, opt);
    // Stop the Pencil from scrolling / selecting text while ink is on (fingers unaffected)
    const blockStylus = e => {
      if (!st.on || !st.visible) return;
      const t = e.touches && e.touches[0];
      if (t && t.touchType === 'stylus' && !inToolbar(e.target) && !isEditable(e.target)) e.preventDefault();
    };
    D.addEventListener('touchstart', blockStylus, opt);
    D.addEventListener('touchmove', blockStylus, opt);

    // Old 1.x ink lives on the overlay and needs repainting when things move
    let lastSig = '';
    (function follow() {
      W.requestAnimationFrame(follow);
      if (D.hidden || st.cur || !st.strokes.length) return;
      keepPinned();
      let sig = '';
      for (const s of st.strokes) if (!s.a) { const o = strokeOrigin(s); sig += o ? Math.round(o.x) + ',' + Math.round(o.y) + ';' : '-;'; }
      if (sig !== lastSig) { lastSig = sig; redraw(); }
    })();
    W.addEventListener('resize', sizeCanvas);
    if (W.visualViewport) W.visualViewport.addEventListener('resize', sizeCanvas);

    // ---------- Stay above pop-up previews (<dialog>, popovers live in the "top layer") ----------
    let bar = null;
    function raise() {
      if (typeof canvas.showPopover !== 'function') return;
      let modal = null;
      for (const d of D.querySelectorAll('dialog[open]')) { try { if (d.matches(':modal')) modal = d; } catch (_) {} }
      if (bar) {
        const home = modal || D.body;
        if (bar.parentElement !== home) { try { if (bar.matches(':popover-open')) bar.hidePopover(); } catch (_) {} home.appendChild(bar); }
      }
      for (const el of (bar && !modal) ? [canvas, bar] : [canvas]) {
        try {
          if (!el.hasAttribute('popover')) el.setAttribute('popover', 'manual');
          if (el.matches(':popover-open')) el.hidePopover();
          el.showPopover();
        } catch (_) {}
      }
    }
    let lastTop = '';
    new W.MutationObserver(() => {
      const n = [...D.querySelectorAll('dialog[open], :popover-open')].filter(el => el !== canvas && el !== bar).length + '';
      if (n !== lastTop) { lastTop = n; raise(); }
    }).observe(D.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'popover', 'class'] });

    // ---------- Base styles ----------
    const css = D.createElement('style');
    css.textContent = `
      body.claude-ink-on{-webkit-user-select:none;user-select:none}
      #claude-ink-canvas[popover]{margin:0;padding:0;border:0;background:transparent;overflow:visible;max-width:none;max-height:none}
      canvas.claude-ink-baked{display:block}
      body.claude-ink-on iframe:not([data-ink-ready]){pointer-events:none!important}
    `;
    (D.head || D.documentElement).appendChild(css);
    // Also done in code, not only CSS, for pages that block added style sheets
    function applyOn() {
      D.body.classList.toggle('claude-ink-on', st.on);
      D.body.style.webkitUserSelect = D.body.style.userSelect = st.on ? 'none' : '';
      for (const f of frames()) {
        // Frames without Claude Ink can't take the Pencil: let it pass through to this page
        const pass = st.on && !f.dataset.inkReady;
        if (pass && f.style.pointerEvents !== 'none') { f.dataset.inkPe = f.style.pointerEvents || '-'; f.style.pointerEvents = 'none'; }
        if (!pass && f.dataset.inkPe) { f.style.pointerEvents = f.dataset.inkPe === '-' ? '' : f.dataset.inkPe; delete f.dataset.inkPe; }
      }
    }

    // ---------- Frames inside this page (previews, quizzes, frames inside frames) ----------
    // Every level passes the toolbar's state down and history up, so any depth works.
    function frameOf(win) {
      for (const f of frames()) if (f.contentWindow === win) return f;
      return null;
    }
    const stateMsg = () => ({ claudeInk: 1, type: 'state', on: st.on, visible: st.visible, tool: st.tool, color: st.color,
      size: prefs.size, pressure: prefs.pressure, path: st.path });
    const broadcast = msg => { for (const f of frames()) { try { f.contentWindow.postMessage(msg, '*'); } catch (_) {} } };
    let gotState = isTop;
    function fromFrame(m, src) {
      if (!m || m.claudeInk !== 1) return false;
      const f = frameOf(src);
      if (!f) return false;
      if (m.type === 'ready') { f.dataset.inkReady = '1'; applyOn(); if (gotState) { try { src.postMessage(stateMsg(), '*'); } catch (_) {} } }
      if (m.type === 'pen') { if (isTop) showPen(m); else tellTop(m); return true; }
      if (m.type === 'did') {
        st.history.push({ type: 'frame', win: src }); st.redo = [];
        if (!isTop) tellTop({ type: 'did' });
      }
      return true;
    }
    W.__claudeInkLink = fromFrame;
    const toFrame = (win, cmd) => { try { win.postMessage({ claudeInk: 1, type: 'cmd', cmd }, '*'); } catch (_) {} };
    function undo() {
      const h = st.history[st.history.length - 1];
      if (!h) return;
      if (h.type === 'frame') { st.history.pop(); st.redo.push(h); toFrame(h.win, 'undo'); return; }
      undoLocal();
    }
    function redo() {
      const r = st.redo[st.redo.length - 1];
      if (!r) return;
      if (r.type === 'frame') { st.redo.pop(); st.history.push(r); toFrame(r.win, 'redo'); return; }
      redoLocal();
    }

    // =================== FRAME: a file preview inside claude.ai ===================
    if (!isTop) {
      W.addEventListener('message', e => {
        const m = e.data;
        if (!m || m.claudeInk !== 1) return;
        if (fromFrame(m, e.source)) return;                 // from a frame inside this one
        // Anything that isn't from a frame inside this one comes from the page above. (Safari
        // runs extension scripts in a separate "world", so the sender may not equal W.parent.)
        if (m.type === 'state') {
          Object.assign(st, { on: m.on, visible: m.visible, tool: m.tool, color: m.color });
          prefs.size = m.size; prefs.pressure = m.pressure;
          gotState = true;
          applyOn();
          if (m.path !== st.path) { st.path = m.path; load(); } else sync();
          broadcast(stateMsg());                            // pass it on down
        } else if (m.type === 'cmd') {
          if (m.cmd === 'undo') undo();
          if (m.cmd === 'redo') redo();
          if (m.cmd === 'clear') { clearLocal(); broadcast(m); }
        } else if (m.type === 'ping') { tellTop({ type: 'ready' }); broadcast(m); }
      });
      // Previews inside previews
      setupFrames();
      sizeCanvas();
      raise();
      tellTop({ type: 'ready' });
      // Keep asking until the toolbar's settings arrive
      const ask = W.setInterval(() => { if (gotState) W.clearInterval(ask); else tellTop({ type: 'ready' }); }, 1000);
      return;
    }

    // =================== TOP: claude.ai page with the toolbar ===================
    W.addEventListener('message', e => fromFrame(e.data, e.source));
    function clearAll() {
      if (!W.confirm('Clear all ink on this chat (including file previews)?')) return;
      clearLocal();
      broadcast({ claudeInk: 1, type: 'cmd', cmd: 'clear' });
    }

    // Toolbar
    const barCss = D.createElement('style');
    barCss.textContent = `
      #claude-ink-bar{position:fixed;right:10px;top:50%;transform:translateY(-50%);z-index:2147483001;
        display:flex;flex-direction:column;align-items:center;gap:6px;padding:6px;border-radius:14px;
        background:rgba(30,30,30,.88);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
        box-shadow:0 4px 18px rgba(0,0,0,.3);max-height:96vh;overflow-y:auto;font:14px system-ui,sans-serif;
        user-select:none;-webkit-user-select:none;touch-action:manipulation}
      #claude-ink-bar button{all:unset;box-sizing:border-box;width:38px;height:38px;border-radius:10px;flex:none;
        display:flex;align-items:center;justify-content:center;cursor:pointer;color:#fff;font-size:18px}
      #claude-ink-bar button:hover{background:rgba(255,255,255,.12)}
      #claude-ink-bar button.on{background:rgba(255,255,255,.25)}
      #claude-ink-bar .sw{width:24px;height:24px;border-radius:50%;border:2px solid rgba(255,255,255,.5)}
      #claude-ink-bar button.on .sw{border-color:#fff;box-shadow:0 0 0 2px #fff}
      #claude-ink-bar .dot{display:block;border-radius:50%;background:currentColor;box-shadow:0 0 0 1px rgba(255,255,255,.6)}
      #claude-ink-bar .sizes{display:none;flex-direction:column;align-items:center;gap:4px;padding:4px 0;border-radius:10px;background:rgba(255,255,255,.07)}
      #claude-ink-bar .sizes.open{display:flex}
      #claude-ink-bar .sizes button{height:34px}
      #claude-ink-bar #ink-size-val{color:#fff;font:600 12px system-ui,sans-serif;min-height:16px}
      #claude-ink-bar #ink-pressure{font-size:12px;font-weight:700}
      #claude-ink-bar hr{width:24px;border:0;border-top:1px solid rgba(255,255,255,.2);margin:2px 0;flex:none}
      #claude-ink-bar .more{display:none;flex-direction:column;align-items:center;gap:6px}
      #claude-ink-bar.active .more{display:flex}
      #claude-ink-bar.active #ink-toggle{background:#d97757}
      #claude-ink-bar[popover]{margin:0;inset:auto;right:10px;top:50%;border:0;color:inherit}
    `;
    D.head.appendChild(barCss);

    bar = D.createElement('div');
    bar.id = 'claude-ink-bar';
    const btn = (id, label, title) => `<button id="${id}" title="${title}" aria-label="${title}">${label}</button>`;
    bar.innerHTML =
      btn('ink-toggle', '✏️', 'Ink mode (Alt+D)') +
      `<div class="more">` +
        btn('ink-pen', '🖊️', 'Pen') +
        btn('ink-hl', '🖍️', 'Highlighter') +
        btn('ink-eraser', '🧽', 'Eraser') +
        `<button id="ink-size" title="Tip size" aria-label="Tip size"><span class="dot"></span></button>` +
        `<div class="sizes" id="ink-sizes">` +
          `<div id="ink-presets" style="display:contents"></div>` +
          btn('ink-minus', '−', 'Thinner') +
          `<span id="ink-size-val"></span>` +
          btn('ink-plus', '+', 'Thicker') +
          btn('ink-pressure', 'P', 'Pressure') +
        `</div>` +
        `<hr>` +
        COLORS.map((c, i) => `<button class="ink-color" data-c="${c}" title="Colour ${i + 1}" aria-label="Colour ${c}"><span class="sw" style="background:${c}"></span></button>`).join('') +
        `<hr>` +
        btn('ink-undo', '↶', 'Undo (Ctrl+Z)') +
        btn('ink-redo', '↷', 'Redo (Ctrl+Shift+Z)') +
        btn('ink-eye', '👁️', 'Show / hide ink') +
        btn('ink-clear', '🗑️', 'Clear this chat') +
        btn('ink-info', 'ⓘ', 'What Claude Ink can see (for troubleshooting)') +
      `</div>`;
    D.body.appendChild(bar);

    const $ = id => bar.querySelector('#' + id);
    function refreshBar() {
      bar.classList.toggle('active', st.on);
      applyOn();
      $('ink-pen').classList.toggle('on', st.tool === 'pen');
      $('ink-hl').classList.toggle('on', st.tool === 'highlighter');
      $('ink-eraser').classList.toggle('on', st.tool === 'eraser');
      $('ink-eye').classList.toggle('on', !st.visible);
      bar.querySelectorAll('.ink-color').forEach(b => b.classList.toggle('on', b.dataset.c === st.color));
      const t = st.tool, w = prefs.size[t];
      const dotPx = v => Math.max(3, Math.min(26, t === 'pen' ? v * 1.6 : v * 0.7));
      const dotCol = t === 'eraser' ? '#fff' : st.color;
      Object.assign($('ink-size').querySelector('.dot').style, { width: dotPx(w) + 'px', height: dotPx(w) + 'px', color: dotCol });
      $('ink-size').classList.toggle('on', st.showSizes);
      $('ink-sizes').classList.toggle('open', st.showSizes);
      $('ink-presets').innerHTML = SIZE[t].presets.map(v =>
        `<button class="ink-preset${v === w ? ' on' : ''}" data-s="${v}" title="${v}px" aria-label="Size ${v}"><span class="dot" style="width:${dotPx(v)}px;height:${dotPx(v)}px;color:${dotCol}"></span></button>`).join('');
      $('ink-size-val').textContent = w + 'px';
      $('ink-pressure').style.display = t === 'pen' ? '' : 'none';
      $('ink-pressure').classList.toggle('on', prefs.pressure);
      $('ink-pressure').title = prefs.pressure ? 'Pressure on: press harder for a thicker line (tap for fixed size)' : 'Pressure off: fixed tip size (tap to turn on)';
      broadcast(stateMsg());
    }
    const setSize = v => { prefs.size[st.tool] = clampSize(st.tool, v); savePrefs(); };
    const setOn = v => { st.on = v; refreshBar(); };

    bar.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      switch (b.id) {
        case 'ink-toggle': setOn(!st.on); return;
        case 'ink-pen': st.tool = 'pen'; break;
        case 'ink-hl': st.tool = 'highlighter'; break;
        case 'ink-eraser': st.tool = 'eraser'; break;
        case 'ink-undo': undo(); break;
        case 'ink-redo': redo(); break;
        case 'ink-eye': st.visible = !st.visible; sync(); break;
        case 'ink-clear': clearAll(); break;
        case 'ink-info': toggleInfo(); return;
        case 'ink-size': st.showSizes = !st.showSizes; break;
        case 'ink-minus': setSize(prefs.size[st.tool] - SIZE[st.tool].step); break;
        case 'ink-plus': setSize(prefs.size[st.tool] + SIZE[st.tool].step); break;
        case 'ink-pressure': prefs.pressure = !prefs.pressure; savePrefs(); break;
        default:
          if (b.dataset.s) { setSize(+b.dataset.s); break; }
          if (b.dataset.c) { st.color = b.dataset.c; if (st.tool === 'eraser') st.tool = 'pen'; }
      }
      refreshBar();
    });
    D.addEventListener('keydown', e => {
      if (e.altKey && e.code === 'KeyD') { e.preventDefault(); setOn(!st.on); return; }
      if (!st.on || isEditable(e.target)) return;
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    });

    // claude.ai is a single-page app: swap ink when the chat changes
    W.setInterval(() => {
      if (W.location.pathname !== st.path) { st.path = W.location.pathname; load(); broadcast(stateMsg()); }
    }, 500);

    // ---------- Info panel (troubleshooting) ----------
    let infoBox = null, lastPen = null;
    function showPen(info) { lastPen = Object.assign({ at: new Date().toLocaleTimeString() }, info); if (infoBox) fillInfo(); }
    function fillInfo() {
      const fr = frames();
      const rows = fr.map((f, i) => {
        let src = f.getAttribute('src') || (f.hasAttribute('srcdoc') ? 'inline (srcdoc)' : 'blank');
        try { src = new URL(src, W.location.href).host || src; } catch (_) {}
        const r = f.getBoundingClientRect();
        return (i + 1) + '. ' + src + ' — ' + Math.round(r.width) + '×' + Math.round(r.height) + ' — '
          + (f.dataset.inkReady ? 'Claude Ink running ✅' : 'no Claude Ink ❌' + (st.on ? ', Pencil passes through' : ''))
          + (f.sandbox && f.sandbox.length ? ' — sandbox: ' + [...f.sandbox].join(' ') : '');
      });
      infoBox.textContent = [
        'Claude Ink 2.6 — ink ' + (st.on ? 'ON' : 'OFF'),
        'Frames on this page: ' + fr.length,
        ...rows,
        '',
        'Last Pencil touch: ' + (lastPen ? lastPen.at + ' — ' + lastPen.where + ' — ' + lastPen.result + ' (' + lastPen.kind + ')'
          : 'none seen yet — write on the quiz, then look here again'),
      ].join('\n');
    }
    function toggleInfo() {
      if (infoBox) { infoBox.remove(); infoBox = null; return; }
      infoBox = D.createElement('div');
      Object.assign(infoBox.style, {
        position: 'fixed', right: '64px', top: '12px', maxWidth: '460px', maxHeight: '80vh', overflow: 'auto', zIndex: '2147483002',
        background: 'rgba(20,20,20,.94)', color: '#fff', font: '13px/1.45 system-ui,sans-serif', padding: '12px 14px',
        border: '0', borderRadius: '12px', whiteSpace: 'pre-wrap', boxShadow: '0 4px 18px rgba(0,0,0,.35)', pointerEvents: 'auto',
      });
      infoBox.addEventListener('click', () => toggleInfo());
      D.body.appendChild(infoBox);
      try { infoBox.setAttribute('popover', 'manual'); infoBox.style.margin = '0'; infoBox.style.inset = 'auto'; infoBox.style.right = '64px'; infoBox.style.top = '12px'; infoBox.showPopover(); } catch (_) {}
      fillInfo();
    }
    W.setInterval(() => { if (infoBox) fillInfo(); }, 1000);

    W.__claudeInk = { role, state: st, setOn, undo, redo, redraw, sync };
    setupFrames();
    sizeCanvas();
    load();
    raise();
    refreshBar();

    // ---------- Frames on this page ----------
    // Same-site previews (srcdoc / blob frames) can't be reached by Userscripts, so start
    // Claude Ink in them directly. Other-site previews run their own copy (see bottom).
    function setupFrames() {
      const tryFrames = () => {
        applyOn();   // new frames appear as you browse
        for (const f of frames()) {
          let fw = null;
          try { fw = f.contentWindow; if (!fw || !fw.document || !fw.document.body) continue; } catch (_) { continue; }
          try {
            if (!fw.__claudeInk && fw.document.readyState !== 'loading') {
              // Messages from this frame reach the page that started it, with the frame named
              const up = W.__claudeInkLink || ((m, src) => { try { W.parent.postMessage(m, '*'); } catch (_) {} });
              main(fw, 'frame', up);
            }
          } catch (_) {}
        }
        if (isTop) broadcast({ claudeInk: 1, type: 'ping' });   // frames pass pings on down
      };
      tryFrames();
      W.setInterval(tryFrames, 1500);
    }
  }

  // ---------- Start ----------
  if (window.top === window) {
    if (CLAUDE.test(location.origin)) main(window, 'top');
  } else {
    // Running inside a frame: only for frames shown by claude.ai
    const anc = location.ancestorOrigins ? [...location.ancestorOrigins] : [];
    let ref = '';
    try { ref = new URL(document.referrer).origin; } catch (_) {}
    if (anc.some(o => CLAUDE.test(o)) || CLAUDE.test(ref)) main(window, 'frame');
  }
})();
