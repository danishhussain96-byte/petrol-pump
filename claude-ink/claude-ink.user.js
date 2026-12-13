// ==UserScript==
// @name         Claude Ink
// @namespace    claude-ink
// @version      1.0.0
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

  // ---------- Canvas ----------
  const canvas = document.createElement('canvas');
  canvas.id = 'claude-ink-canvas';
  Object.assign(canvas.style, {
    position: 'fixed', inset: '0', width: '100vw', height: '100vh',
    pointerEvents: 'none', zIndex: '2147483000',
  });
  const ctx = canvas.getContext('2d');
  document.body.appendChild(canvas);

  function sizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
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
  function origin() {
    const s = st.scroller || (st.scroller = findScroller());
    const isRoot = s === document.scrollingElement || s === document.documentElement;
    const r = isRoot ? { left: 0, top: 0 } : s.getBoundingClientRect();
    return { x: r.left - s.scrollLeft, y: r.top - s.scrollTop };
  }
  const toContent = (cx, cy) => { const o = origin(); return [cx - o.x, cy - o.y]; };

  // ---------- Rendering ----------
  function drawStroke(s, o) {
    const p = s.pts;
    if (!p.length) return;
    ctx.save();
    ctx.globalAlpha = s.alpha;
    ctx.strokeStyle = ctx.fillStyle = s.color;
    ctx.lineCap = ctx.lineJoin = 'round';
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
    ctx.restore();
  }
  function redraw() {
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    if (!st.visible) return;
    const o = origin();
    for (const s of st.strokes) drawStroke(s, o);
    if (st.cur && st.cur.tool !== 'eraser') drawStroke(st.cur, o);
  }
  let rafPending = false;
  const scheduleRedraw = () => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; redraw(); });
  };

  // ---------- Persistence (per conversation) ----------
  function save() {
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
  function eraseAt(x, y) {
    const r = TOOLS.eraser.width;
    const before = st.strokes.length;
    const removed = [];
    st.strokes = st.strokes.filter(s => {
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
    st.scroller = findScroller(e.clientX, e.clientY);
    const [x, y] = toContent(e.clientX, e.clientY);
    const pressure = e.pointerType === 'pen' ? (e.pressure || 0.5) : 0.5;
    if (st.tool === 'eraser') {
      st.cur = { tool: 'eraser', pts: [] };
      st.lastErase = [];
      eraseAt(x, y);
      return;
    }
    const t = TOOLS[st.tool];
    st.cur = { tool: st.tool, color: st.color, width: t.width, alpha: t.alpha, pts: [[x, y, pressure]] };
    scheduleRedraw();
  }
  function onMove(e) {
    if (!st.cur || e.pointerId !== activeId) return;
    e.preventDefault();
    e.stopPropagation();
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of (evs.length ? evs : [e])) {
      const [x, y] = toContent(ev.clientX, ev.clientY);
      if (st.cur.tool === 'eraser') { eraseAt(x, y); continue; }
      const last = st.cur.pts[st.cur.pts.length - 1];
      if ((last[0] - x) ** 2 + (last[1] - y) ** 2 < 1) continue;
      st.cur.pts.push([x, y, ev.pointerType === 'pen' ? (ev.pressure || 0.5) : 0.5]);
    }
    scheduleRedraw();
  }
  function onUp(e) {
    if (!st.cur || e.pointerId !== activeId) return;
    e.preventDefault();
    if (st.cur.tool === 'eraser') {
      if (st.lastErase && st.lastErase.length) st.history.push({ type: 'erase', strokes: st.lastErase });
    } else {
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
  addEventListener('resize', sizeCanvas);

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
      box-shadow:0 4px 18px rgba(0,0,0,.3);font:14px system-ui,sans-serif;user-select:none;-webkit-user-select:none;
      touch-action:manipulation}
    #claude-ink-bar button{all:unset;box-sizing:border-box;width:38px;height:38px;border-radius:10px;
      display:flex;align-items:center;justify-content:center;cursor:pointer;color:#fff;font-size:18px}
    #claude-ink-bar button:hover{background:rgba(255,255,255,.12)}
    #claude-ink-bar button.on{background:rgba(255,255,255,.25)}
    #claude-ink-bar .sw{width:24px;height:24px;border-radius:50%;border:2px solid rgba(255,255,255,.5)}
    #claude-ink-bar button.on .sw{border-color:#fff;box-shadow:0 0 0 2px #fff}
    #claude-ink-bar hr{width:24px;border:0;border-top:1px solid rgba(255,255,255,.2);margin:2px 0}
    #claude-ink-bar .more{display:none;flex-direction:column;align-items:center;gap:6px}
    #claude-ink-bar.active .more{display:flex}
    #claude-ink-bar.active #ink-toggle{background:#d97757}
    body.claude-ink-on{-webkit-user-select:none;user-select:none}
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
  }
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
      default:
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

  sizeCanvas();
  load();
  refreshBar();
})();
