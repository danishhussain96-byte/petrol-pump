// ==UserScript==
// @name         Claude Ink
// @namespace    claude-ink
// @version      1.4.0
// @description  Write, draw and highlight on claude.ai with Apple Pencil (or a mouse). Finger still scrolls.
// @match        https://claude.ai/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(() => {
  if (window.__claudeInk) return;
  window.__claudeInk = true;

  // ---------- State ----------
  const COLORS = ['#e5484d', '#3b82f6', '#22c55e', '#f5a524', '#111111', '#ffffff'];
  const TOOLS = {
    pen:         { width: 2.5, alpha: 1 },
    highlighter: { width: 18,  alpha: 0.3 },
    eraser:      { width: 16 },
  };
  const st = {
    on: false,
    visible: true,
    tool: 'pen',
    color: COLORS[0],
    strokes: [],      // { tool, color, width, alpha, pts: [[x, y, pressure], ...] } in content coords
    redo: [],
    cur: null,
    scroller: null,
    path: location.pathname,
  };
  const storeKey = () => 'claude-ink:' + st.path;

  // Tip sizes (px), adjustable per tool and remembered between visits
  const SIZE = {
    pen:         { presets: [1, 2, 3, 5, 8, 12],  min: 0.5, max: 24,  step: 0.5 },
    highlighter: { presets: [6, 10, 16, 24, 34],  min: 4,   max: 60,  step: 2 },
    eraser:      { presets: [8, 16, 28, 44],      min: 4,   max: 100, step: 4 },
  };
  const prefs = { size: { pen: TOOLS.pen.width, highlighter: TOOLS.highlighter.width, eraser: TOOLS.eraser.width }, pressure: true };
  try {
    const saved = JSON.parse(localStorage.getItem('claude-ink-prefs') || '{}');
    Object.assign(prefs.size, saved.size || {});
    if (typeof saved.pressure === 'boolean') prefs.pressure = saved.pressure;
  } catch (_) {}
  const savePrefs = () => { try { localStorage.setItem('claude-ink-prefs', JSON.stringify(prefs)); } catch (_) {} };
  const clampSize = (tool, v) => Math.min(SIZE[tool].max, Math.max(SIZE[tool].min, Math.round(v / SIZE[tool].step) * SIZE[tool].step));
  const penPressure = ev => (ev.pointerType === 'pen' && prefs.pressure) ? (ev.pressure || 0.5) : 0.5;

  // ---------- Canvas ----------
  const canvas = document.createElement('canvas');
  canvas.id = 'claude-ink-canvas';
  Object.assign(canvas.style, {
    position: 'fixed', left: '0', top: '0', right: 'auto', bottom: 'auto',
    pointerEvents: 'none', zIndex: '2147483000', touchAction: 'none',
  });
  // desynchronized = low-latency canvas (ink follows the Pencil tip with less lag)
  const ctx = canvas.getContext('2d', { desynchronized: true }) || canvas.getContext('2d');
  document.body.appendChild(canvas);

  function sizeCanvas() {
    // Size in exact px, never 100vh: on iPad Safari 100vh is taller than the visible
    // area, which stretched the ink and put it below the Pencil tip.
    const dpr = window.devicePixelRatio || 1;
    const w = document.documentElement.clientWidth || innerWidth;
    const h = innerHeight;
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  }

  // ---------- Scroll anchoring (ink sticks to the content, not the screen) ----------
  function isScrollable(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const oy = getComputedStyle(el).overflowY;
    return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1;
  }
  function findScroller(x = innerWidth / 2, y = innerHeight / 2) {
    canvas.style.display = 'none';
    let el = document.elementFromPoint(x, y);
    canvas.style.display = '';
    while (el && !isScrollable(el)) el = el.parentElement;
    return el || document.scrollingElement || document.documentElement;
  }
  // Each stroke remembers the scroll area it was drawn on (chat, file preview...),
  // so ink in one area never jumps when you write in another.
  const anchor = (stroke, el) => Object.defineProperty(stroke, '_el', { value: el, writable: true, enumerable: false });
  const elOf = stroke => (stroke._el && stroke._el.isConnected) ? stroke._el : (st.scroller && st.scroller.isConnected ? st.scroller : (st.scroller = findScroller()));
  function origin(el) {
    const s = el || st.scroller || (st.scroller = findScroller());
    const isRoot = s === document.scrollingElement || s === document.documentElement;
    const r = isRoot ? { left: 0, top: 0 } : s.getBoundingClientRect();
    return { x: r.left - s.scrollLeft, y: r.top - s.scrollTop };
  }
  const toContent = (cx, cy, el) => { const o = origin(el); return [cx - o.x, cy - o.y]; };

  // ---------- Element anchoring ----------
  // Each stroke is pinned to the element you wrote on (a paragraph, a list item...).
  // Its points are stored relative to that element's top-left corner, so the ink
  // moves with that text however the page scrolls or shifts.
  const INLINE = /^(inline|contents)/;
  function anchorAt(x, y) {
    const hidden = [canvas, bar].map(el => [el, el.style.visibility]);
    hidden.forEach(([el]) => { el.style.visibility = 'hidden'; });
    let el = document.elementFromPoint(x, y);
    hidden.forEach(([el, v]) => { el.style.visibility = v; });
    if (!el) return null;
    // A scroll area itself never moves: pin to its content instead
    while (el && isScrollable(el)) {
      const kids = [...el.children].filter(k => { const r = k.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      el = kids.find(k => { const r = k.getBoundingClientRect(); return y >= r.top && y <= r.bottom; })
        || kids.reduce((best, k) => { const r = k.getBoundingClientRect(), d = Math.min(Math.abs(r.top - y), Math.abs(r.bottom - y));
             return !best || d < best.d ? { k, d } : best; }, null)?.k || null;
    }
    // Inline bits (bold, links) get re-rendered often: use their block
    while (el && el.parentElement && INLINE.test(getComputedStyle(el).display)) el = el.parentElement;
    if (!el || el === document.body || el === document.documentElement) return null;
    return el;
  }
  function pathOf(el) {
    const path = [];
    while (el && el !== document.body) {
      const parent = el.parentElement;
      if (!parent) return null;
      path.unshift([...parent.children].indexOf(el));
      el = parent;
    }
    return path;
  }
  function resolvePath(path) {
    let el = document.body;
    for (const i of path) { el = el && el.children[i]; if (!el) return null; }
    return el;
  }
  // Screen position of a stroke's (0,0), or null if its text is not on the page now
  function strokeOrigin(s) {
    if (!s.a) return origin(elOf(s));                       // ink saved by older versions
    if (!(s._el && s._el.isConnected)) anchor(s, resolvePath(s.a));
    if (!s._el) return null;
    const r = s._el.getBoundingClientRect();
    if (!r.width && !r.height) return null;                 // hidden (e.g. other tab of a preview)
    return { x: r.left, y: r.top };
  }

  // ---------- Rendering ----------
  function drawStroke(s, o) {
    const p = s.pts;
    if (!p.length) return;
    ctx.save();
    ctx.globalAlpha = s.alpha;
    ctx.strokeStyle = ctx.fillStyle = s.color;
    ctx.lineCap = ctx.lineJoin = 'round';
    if (s.pred && s.pred.length) p.push(...s.pred);   // predicted tip points (drawn, never saved)
    if (p.length === 1) {
      ctx.beginPath();
      ctx.arc(p[0][0] + o.x, p[0][1] + o.y, s.width * (0.5 + p[0][2]) / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (s.tool === 'highlighter') {
      ctx.lineWidth = s.width;
      ctx.lineCap = 'butt';
      ctx.beginPath();
      ctx.moveTo(p[0][0] + o.x, p[0][1] + o.y);
      for (let i = 1; i < p.length; i++) ctx.lineTo(p[i][0] + o.x, p[i][1] + o.y);
      ctx.stroke();
    } else {
      // Pressure-sensitive smoothed pen: draw segments through midpoints
      for (let i = 1; i < p.length; i++) {
        const a = p[i - 1], b = p[i];
        const prev = p[i - 2] || a;
        ctx.lineWidth = s.width * (0.5 + (a[2] + b[2]) / 2);
        ctx.beginPath();
        ctx.moveTo((prev[0] + a[0]) / 2 + o.x, (prev[1] + a[1]) / 2 + o.y);
        ctx.quadraticCurveTo(a[0] + o.x, a[1] + o.y, (a[0] + b[0]) / 2 + o.x, (a[1] + b[1]) / 2 + o.y);
        ctx.stroke();
      }
    }
    if (s.pred && s.pred.length) p.length -= s.pred.length;
    ctx.restore();
  }
  function redraw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (!st.visible) return;
    for (const s of st.strokes) { const o = strokeOrigin(s); if (o) drawStroke(s, o); }
    if (st.cur && st.cur.tool !== 'eraser') { const o = strokeOrigin(st.cur); if (o) drawStroke(st.cur, o); }
  }
  let rafPending = false;
  const scheduleRedraw = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; redraw(); });
  };

  // ---------- Persistence (per conversation) ----------
  function save() {
    // Keep each stroke's saved location in step with where its text is now
    for (const k of st.strokes) if (k.a && k._el && k._el.isConnected) { const pth = pathOf(k._el); if (pth) k.a = pth; }
    try {
      if (st.strokes.length) localStorage.setItem(storeKey(), JSON.stringify(st.strokes));
      else localStorage.removeItem(storeKey());
    } catch (_) { /* storage full or blocked: keep ink in memory */ }
  }
  function load() {
    try { st.strokes = JSON.parse(localStorage.getItem(storeKey()) || '[]'); }
    catch (_) { st.strokes = []; }
    st.redo = [];
    st.scroller = null;
    scheduleRedraw();
  }

  // ---------- Eraser: removes whole strokes it touches ----------
  function eraseAt(cx, cy) {
    const r = prefs.size.eraser / 2 + 4;
    const before = st.strokes.length;
    const removed = [];
    st.strokes = st.strokes.filter(s => {
      const o = strokeOrigin(s);
      if (!o) return true;
      const x = cx - o.x, y = cy - o.y;
      const hit = s.pts.some(([px, py]) => (px - x) ** 2 + (py - y) ** 2 < (r + s.width / 2) ** 2);
      if (hit) removed.push(s);
      return !hit;
    });
    if (st.strokes.length !== before) {
      st.redo = [];
      st.lastErase = (st.lastErase || []).concat(removed);
      scheduleRedraw();
    }
  }

  // ---------- Input ----------
  const inToolbar = el => el && el.closest && el.closest('#claude-ink-bar');
  const isEditable = el => el && el.closest && el.closest('textarea, input, [contenteditable="true"], .ProseMirror');
  let activeId = null;

  function onDown(e) {
    if (!st.on || !st.visible || e.pointerType === 'touch') return; // fingers keep scrolling
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (inToolbar(e.target) || isEditable(e.target)) return;       // Scribble still works in the chat box
    e.preventDefault();
    e.stopPropagation();
    activeId = e.pointerId;
    if (st.tool === 'eraser') {
      st.cur = { tool: 'eraser', pts: [] };
      st.lastErase = [];
      eraseAt(e.clientX, e.clientY);
      return;
    }
    const t = TOOLS[st.tool];
    st.cur = { tool: st.tool, color: st.color, width: prefs.size[st.tool], alpha: t.alpha, pts: [] };
    const el = anchorAt(e.clientX, e.clientY);
    const path = el && pathOf(el);
    if (path) { st.cur.a = path; anchor(st.cur, el); }
    if (!path || !strokeOrigin(st.cur)) { delete st.cur.a; anchor(st.cur, findScroller(e.clientX, e.clientY)); }
    const o = strokeOrigin(st.cur);
    st.cur.pts.push([e.clientX - o.x, e.clientY - o.y, penPressure(e)]);
    redraw();   // draw the first dot immediately, no frame wait
  }
  function onMove(e) {
    if (!st.cur || e.pointerId !== activeId) return;
    e.preventDefault();
    e.stopPropagation();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of (evs.length ? evs : [e])) {
      if (st.cur.tool === 'eraser') { eraseAt(ev.clientX, ev.clientY); continue; }
      const o = strokeOrigin(st.cur) || { x: 0, y: 0 };
      const x = ev.clientX - o.x, y = ev.clientY - o.y;
      const last = st.cur.pts[st.cur.pts.length - 1];
      if ((last[0] - x) ** 2 + (last[1] - y) ** 2 < 1) continue;
      st.cur.pts.push([x, y, penPressure(ev)]);
    }
    if (st.cur.tool !== 'eraser') {
      // Predicted points close the gap between the ink and the tip while moving fast
      const pe = e.getPredictedEvents ? e.getPredictedEvents() : [];
      const lastP = st.cur.pts[st.cur.pts.length - 1];
      const o = strokeOrigin(st.cur) || { x: 0, y: 0 };
      st.cur.pred = pe.slice(0, 2).map(ev => [ev.clientX - o.x, ev.clientY - o.y, lastP[2]]);
    }
    redraw();   // draw on the event itself, not a frame later
  }
  function onUp(e) {
    if (!st.cur || e.pointerId !== activeId) return;
    e.preventDefault();
    if (st.cur.tool === 'eraser') {
      if (st.lastErase && st.lastErase.length) st.history.push({ type: 'erase', strokes: st.lastErase });
    } else {
      delete st.cur.pred;
      st.strokes.push(st.cur);
      st.history.push({ type: 'draw' });
      st.redo = [];
    }
    st.cur = null;
    activeId = null;
    save();
    scheduleRedraw();
  }
  st.history = [];

  document.addEventListener('pointerdown', onDown, { capture: true, passive: false });
  document.addEventListener('pointermove', onMove, { capture: true, passive: false });
  document.addEventListener('pointerup', onUp, { capture: true, passive: false });
  document.addEventListener('pointercancel', onUp, { capture: true, passive: false });

  // Stop the Pencil from scrolling / selecting text while ink mode is on (fingers unaffected)
  const blockStylus = e => {
    if (!st.on || !st.visible) return;
    const t = e.touches && e.touches[0];
    if (t && t.touchType === 'stylus' && !inToolbar(e.target) && !isEditable(e.target)) e.preventDefault();
  };
  document.addEventListener('touchstart', blockStylus, { capture: true, passive: false });
  document.addEventListener('touchmove', blockStylus, { capture: true, passive: false });

  document.addEventListener('scroll', scheduleRedraw, { capture: true, passive: true });
  // Text can move without a scroll (a reply streaming in, a panel opening): follow it
  new MutationObserver(() => { if (st.strokes.length) scheduleRedraw(); })
    .observe(document.body, { childList: true, subtree: true, characterData: true });
  addEventListener('touchmove', () => { if (st.strokes.length) scheduleRedraw(); }, { passive: true });
  // Safety net: every frame, check whether any inked text moved (momentum scrolling,
  // animations, anything that fires no event) and redraw if it did.
  let lastSig = '';
  (function follow() {
    requestAnimationFrame(follow);
    if (!st.strokes.length || document.hidden || st.cur) return;
    const seen = new Map();
    let sig = '';
    for (const k of st.strokes) {
      const key = k._el || k;
      if (!seen.has(key)) { const o = strokeOrigin(k); seen.set(key, o ? Math.round(o.x) + ',' + Math.round(o.y) : '-'); }
      sig += seen.get(key) + ';';
    }
    if (sig !== lastSig) { lastSig = sig; redraw(); }
  })();
  addEventListener('resize', sizeCanvas);
  if (window.visualViewport) visualViewport.addEventListener('resize', sizeCanvas);

  // claude.ai is a single-page app: swap ink when the conversation changes
  setInterval(() => {
    if (location.pathname !== st.path) { st.path = location.pathname; st.history = []; load(); }
  }, 500);

  // ---------- Actions ----------
  function undo() {
    const h = st.history.pop();
    if (!h) return;
    if (h.type === 'draw') st.redo.push({ type: 'draw', stroke: st.strokes.pop() });
    else { st.strokes.push(...h.strokes); st.redo.push(h); }
    save(); scheduleRedraw();
  }
  function redo() {
    const r = st.redo.pop();
    if (!r) return;
    if (r.type === 'draw') { st.strokes.push(r.stroke); st.history.push({ type: 'draw' }); }
    else { st.strokes = st.strokes.filter(s => !r.strokes.includes(s)); st.history.push(r); }
    save(); scheduleRedraw();
  }
  function clearAll() {
    if (!st.strokes.length || !confirm('Clear all ink on this chat?')) return;
    st.strokes = []; st.history = []; st.redo = [];
    save(); scheduleRedraw();
  }

  // ---------- Toolbar ----------
  const css = document.createElement('style');
  css.textContent = `
    #claude-ink-bar{position:fixed;right:10px;top:50%;transform:translateY(-50%);z-index:2147483001;
      display:flex;flex-direction:column;align-items:center;gap:6px;padding:6px;border-radius:14px;
      background:rgba(30,30,30,.88);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
      box-shadow:0 4px 18px rgba(0,0,0,.3);max-height:96vh;overflow-y:auto;font:14px system-ui,sans-serif;user-select:none;-webkit-user-select:none;
      touch-action:manipulation}
    #claude-ink-bar button{all:unset;box-sizing:border-box;width:38px;height:38px;border-radius:10px;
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
    #claude-ink-bar hr{width:24px;border:0;border-top:1px solid rgba(255,255,255,.2);margin:2px 0}
    #claude-ink-bar .more{display:none;flex-direction:column;align-items:center;gap:6px}
    #claude-ink-bar.active .more{display:flex}
    #claude-ink-bar.active #ink-toggle{background:#d97757}
    body.claude-ink-on{-webkit-user-select:none;user-select:none}
    /* File previews (docx, artifacts) live in iframes: let the Pencil reach the ink layer over them */
    body.claude-ink-on iframe{pointer-events:none!important}
    /* Popover reset so canvas/toolbar can sit in the browser's top layer above modal previews */
    #claude-ink-canvas[popover]{margin:0;padding:0;border:0;background:transparent;overflow:visible;max-width:none;max-height:none}
    #claude-ink-bar[popover]{margin:0;inset:auto;right:10px;top:50%;border:0;color:inherit;overflow:visible}
  `;
  document.head.appendChild(css);

  const bar = document.createElement('div');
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
        btn('ink-pressure', 'P', 'Pressure: tip gets thicker when you press harder') +
      `</div>` +
      `<hr>` +
      COLORS.map((c, i) => `<button class="ink-color" data-c="${c}" title="Colour ${i + 1}" aria-label="Colour ${c}"><span class="sw" style="background:${c}"></span></button>`).join('') +
      `<hr>` +
      btn('ink-undo', '↶', 'Undo (Ctrl+Z)') +
      btn('ink-redo', '↷', 'Redo (Ctrl+Shift+Z)') +
      btn('ink-eye', '👁️', 'Show / hide ink') +
      btn('ink-clear', '🗑️', 'Clear this chat') +
    `</div>`;
  document.body.appendChild(bar);

  const $ = id => bar.querySelector('#' + id);
  function refreshBar() {
    bar.classList.toggle('active', st.on);
    document.body.classList.toggle('claude-ink-on', st.on);
    $('ink-pen').classList.toggle('on', st.tool === 'pen');
    $('ink-hl').classList.toggle('on', st.tool === 'highlighter');
    $('ink-eraser').classList.toggle('on', st.tool === 'eraser');
    $('ink-eye').classList.toggle('on', !st.visible);
    bar.querySelectorAll('.ink-color').forEach(b => b.classList.toggle('on', b.dataset.c === st.color));
    // Tip size controls
    const t = st.tool, w = prefs.size[t];
    const dotPx = v => Math.max(3, Math.min(26, t === 'pen' ? v * 1.6 : v * 0.7));
    const dotCol = t === 'eraser' ? '#fff' : st.color;
    const d = $('ink-size').querySelector('.dot');
    Object.assign(d.style, { width: dotPx(w) + 'px', height: dotPx(w) + 'px', color: dotCol });
    $('ink-size').classList.toggle('on', st.showSizes);
    $('ink-sizes').classList.toggle('open', !!st.showSizes);
    $('ink-presets').innerHTML = SIZE[t].presets.map(v =>
      `<button class="ink-preset${v === w ? ' on' : ''}" data-s="${v}" title="${v}px" aria-label="Size ${v}"><span class="dot" style="width:${dotPx(v)}px;height:${dotPx(v)}px;color:${dotCol}"></span></button>`).join('');
    $('ink-size-val').textContent = w + 'px';
    $('ink-pressure').style.display = t === 'pen' ? '' : 'none';
    $('ink-pressure').classList.toggle('on', prefs.pressure);
    $('ink-pressure').title = prefs.pressure ? 'Pressure on: press harder for a thicker line (tap for fixed size)' : 'Pressure off: fixed tip size (tap to turn on)';
  }
  const setSize = v => { prefs.size[st.tool] = clampSize(st.tool, v); savePrefs(); };
  const setOn = v => { st.on = v; refreshBar(); };

  bar.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    switch (b.id) {
      case 'ink-toggle': setOn(!st.on); break;
      case 'ink-pen': st.tool = 'pen'; break;
      case 'ink-hl': st.tool = 'highlighter'; break;
      case 'ink-eraser': st.tool = 'eraser'; break;
      case 'ink-undo': undo(); break;
      case 'ink-redo': redo(); break;
      case 'ink-eye': st.visible = !st.visible; scheduleRedraw(); break;
      case 'ink-clear': clearAll(); break;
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

  document.addEventListener('keydown', e => {
    if (e.altKey && e.code === 'KeyD') { e.preventDefault(); setOn(!st.on); return; }
    if (!st.on || isEditable(e.target)) return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
    }
  });

  // Expose a tiny API (handy for testing / debugging)
  window.__claudeInk = { state: st, setOn, undo, redo, redraw };

  // ---------- Stay above modal file previews ----------
  // Previews opened as <dialog>/popover sit in the "top layer", above any z-index.
  // Putting the canvas and toolbar in the top layer too (re-shown last) keeps ink visible on them.
  const topLayer = typeof canvas.showPopover === 'function';
  function raise() {
    if (!topLayer) return;
    // A modal <dialog> makes everything outside it untappable, so the toolbar moves inside it
    const modal = [...document.querySelectorAll('dialog[open]')].filter(d => { try { return d.matches(':modal'); } catch (_) { return false; } }).pop();
    const home = modal || document.body;
    if (bar.parentElement !== home) {
      try { if (bar.matches(':popover-open')) bar.hidePopover(); } catch (_) {}
      home.appendChild(bar);
    }
    for (const el of modal ? [canvas] : [canvas, bar]) {
      try {
        if (!el.hasAttribute('popover')) el.setAttribute('popover', 'manual');
        if (el.matches(':popover-open')) el.hidePopover();
        el.showPopover();
      } catch (_) { /* not supported: fall back to z-index */ }
    }
  }
  let lastTop = '';
  const topObs = new MutationObserver(() => {
    const sig = [...document.querySelectorAll('dialog[open], :popover-open')]
      .filter(el => el !== canvas && el !== bar).length + '';
    if (sig !== lastTop) { lastTop = sig; raise(); }
  });
  topObs.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['open', 'popover', 'class'] });

  sizeCanvas();
  load();
  raise();
  refreshBar();
})();
