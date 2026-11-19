/* Floor plan editor (dashboard "Map" tab).
   Layouts are edited locally and saved with "Save"; saving the active layout updates every TV at once. */
(function () {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => [...document.querySelectorAll(s)];
  const L = () => window.LPC;
  const FM = window.FloorMap;
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const r3 = (n) => Math.round(n * 1000) / 1000;

  let layouts = []; let cur = null; // { id, name, active, data }
  let savedJson = ''; let undoStack = []; let redoStack = [];
  let selected = new Set(); let tool = 'select'; let objectKind = 'entrance';
  let view = null; // { x, y, w, h } viewBox
  let drag = null; let spaceDown = false; let placing = null; let rowPlan = null; let clipboard = null;
  let shown = false; let pcs = {}; let raf = 0; let lastClick = null;

  // ------------------------------------------------------------------ data
  function pcMap() {
    const snap = L().getSnap();
    const out = {};
    if (snap) for (const p of snap.pcs) out[p.id] = { name: p.name, number: p.number, zone: p.location, state: p.state, minutesLeft: p.session ? Math.ceil(L().remaining(p) / 60000) : null };
    return out;
  }
  const d = () => cur.data;
  const dirty = () => cur && JSON.stringify(cur.data) !== savedJson;

  function pushHistory() {
    undoStack.push(JSON.stringify(cur.data));
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
  }
  function undo() { if (!undoStack.length) return; redoStack.push(JSON.stringify(cur.data)); cur.data = JSON.parse(undoStack.pop()); pruneSelection(); render(); }
  function redo() { if (!redoStack.length) return; undoStack.push(JSON.stringify(cur.data)); cur.data = JSON.parse(redoStack.pop()); pruneSelection(); render(); }
  function pruneSelection() { const ids = new Set(d().items.map((i) => i.id)); selected = new Set([...selected].filter((id) => ids.has(id))); }

  // ------------------------------------------------------------------ layouts
  async function loadLayouts(selectId) {
    layouts = await L().api('GET', '/api/admin/layouts');
    if (!layouts.length) {
      await L().api('POST', '/api/admin/layouts', { name: 'Normal', data: null });
      layouts = await L().api('GET', '/api/admin/layouts');
    }
    const id = selectId || (cur && layouts.some((l) => l.id === cur.id) ? cur.id : (layouts.find((l) => l.active) || layouts[0]).id);
    $('#meLayout').innerHTML = layouts.map((l) => `<option value="${l.id}">${L().esc(l.name)}${l.active ? ' ★' : ''}</option>`).join('');
    $('#meLayout').value = String(id);
    await openLayout(id);
  }

  async function openLayout(id, keepView = false) {
    cur = await L().api('GET', `/api/admin/layouts/${id}`);
    savedJson = JSON.stringify(cur.data);
    undoStack = []; redoStack = []; selected.clear(); staleWarned = false;
    $('#meLayout').value = String(id);
    $('#meGrid').value = String(cur.data.grid);
    if (!keepView || !view) fit();
    render();
  }

  // The same map saved in another window or by another staff member: load it (or warn if there are unsaved changes here).
  let staleWarned = false; let refreshing = false;
  async function checkNewer(updatedAt) {
    if (!cur || refreshing || !(Number(updatedAt) > Number(cur.updatedAt || 0))) return;
    if (dirty()) {
      if (!staleWarned) { staleWarned = true; L().toast('This map was just changed elsewhere. Saving now would overwrite those changes – Undo yours or save on purpose.', true); }
      return;
    }
    refreshing = true;
    try { await openLayout(cur.id, true); L().toast('Map updated with the latest saved version'); } catch { /* next time */ } finally { refreshing = false; }
  }

  async function confirmDiscard() { return !dirty() || await window.LPC_confirm('Discard the unsaved changes to this layout?'); }

  async function save() {
    if (!cur) return;
    try {
      // Someone saved this map after it was opened here: ask before overwriting their version.
      const latest = await L().api('GET', `/api/admin/layouts/${cur.id}`).catch(() => null);
      if (latest && Number(latest.updatedAt) > Number(cur.updatedAt || 0) && !await window.LPC_confirm('This map was changed in another window or by another staff member after you opened it. Save anyway and replace their version?')) return;
      cur = await L().api('PUT', `/api/admin/layouts/${cur.id}`, { name: cur.name, data: cur.data });
      savedJson = JSON.stringify(cur.data);
      L().toast(cur.active ? 'Saved – the TV shows it now' : 'Saved');
      render();
    } catch (e) { L().toast(e.message, true); }
  }

  // ------------------------------------------------------------------ view (zoom / pan)
  function fit() {
    const W = d().width; const H = d().height; const pad = 1;
    view = { x: -pad, y: -pad, w: W + 2 * pad, h: H + 2 * pad };
  }
  function zoomAt(factor, cx, cy) {
    const nw = Math.min(Math.max(view.w * factor, 2), 4000);
    const k = nw / view.w;
    view = { x: cx - (cx - view.x) * k, y: cy - (cy - view.y) * k, w: nw, h: view.h * k };
    render();
  }
  function svgPoint(evt) {
    const svg = $('#meCanvas svg');
    const pt = svg.createSVGPoint(); pt.x = evt.clientX; pt.y = evt.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM().inverse());
    return { x: p.x, y: p.y };
  }
  const snapOn = () => $('#meSnap').checked;
  const snapV = (v) => (snapOn() ? Math.round(v / d().grid) * d().grid : v);

  // ------------------------------------------------------------------ rendering
  function render() {
    if (!cur || !shown) return;
    // Batch redraws (~60/s). A timer instead of requestAnimationFrame, which some embedded/hidden views pause.
    if (raf) return;
    raf = setTimeout(() => { raf = 0; draw(); }, 16);
  }
  function draw() {
    pcs = pcMap();
    let extra = '';
    if (drag && drag.mode === 'band') {
      const x = Math.min(drag.x0, drag.x1); const y = Math.min(drag.y0, drag.y1);
      extra += `<rect class="me-band" x="${x}" y="${y}" width="${Math.abs(drag.x1 - drag.x0)}" height="${Math.abs(drag.y1 - drag.y0)}"/>`;
    }
    if (drag && drag.mode === 'room') extra += `<rect class="me-ghost" x="${Math.min(drag.x0, drag.x1)}" y="${Math.min(drag.y0, drag.y1)}" width="${Math.abs(drag.x1 - drag.x0)}" height="${Math.abs(drag.y1 - drag.y0)}"/>`;
    if (drag && drag.mode === 'wall') extra += `<line class="me-ghost-l" x1="${drag.x0}" y1="${drag.y0}" x2="${drag.x1}" y2="${drag.y1}"/>`;
    if (rowPlan && rowPlan.preview) {
      for (const p of rowPlan.preview) {
        const side = (p.rotation || 0) % 180 === 90; const w = side ? FM.PC_H : FM.PC_W; const h = side ? FM.PC_W : FM.PC_H;
        extra += `<rect class="me-ghost" x="${p.x - w / 2}" y="${p.y - h / 2}" width="${w}" height="${h}" rx="0.1"/>`;
      }
    }
    $('#meCanvas').innerHTML = FM.render(d(), {
      pcs, editing: true, selected, extra, assetUrl: (a) => `/api/map/asset/${a}`,
      viewBox: `${view.x} ${view.y} ${view.w} ${view.h}`,
    });
    $('#meZoom').textContent = `${Math.round((d().width + 2) / view.w * 100)}%`;
    $('#meSave').disabled = !dirty();
    $('#meSave').textContent = dirty() ? 'Save*' : 'Saved';
    $('#meUndo').disabled = !undoStack.length;
    $('#meRedo').disabled = !redoStack.length;
    $('#meActiveTag').hidden = !cur.active;
    $('#meActivate').hidden = !!cur.active;
    $('#meDelete').disabled = !!cur.active;
    $('#meW').value = d().width; $('#meH').value = d().height;
    $$('#meTools button').forEach((b) => b.classList.toggle('on', b.dataset.tool === tool && (tool !== 'object' || b.dataset.kind === objectKind)));
    $('#meCanvas').dataset.tool = tool;
    renderProps();
    renderUnplaced();
    renderBgProps();
  }

  // ------------------------------------------------------------------ item helpers
  const byId = (id) => d().items.find((i) => i.id === id);
  const selItems = () => d().items.filter((i) => selected.has(i.id));
  function center(it) {
    if (it.type === 'wall') return { x: (it.x1 + it.x2) / 2, y: (it.y1 + it.y2) / 2 };
    if (it.type === 'room') return { x: it.x + it.w / 2, y: it.y + it.h / 2 };
    return { x: it.x, y: it.y };
  }
  function moveItem(it, dx, dy) {
    if (it.type === 'wall') { it.x1 = r3(it.x1 + dx); it.x2 = r3(it.x2 + dx); it.y1 = r3(it.y1 + dy); it.y2 = r3(it.y2 + dy); } else { it.x = r3(it.x + dx); it.y = r3(it.y + dy); }
  }
  function anchor(it) { return it.type === 'wall' ? { x: it.x1, y: it.y1 } : { x: it.x, y: it.y }; }
  function rotateSel(deg) {
    if (!selected.size) return;
    pushHistory();
    const items = selItems();
    if (items.length === 1) {
      const it = items[0];
      if (it.type === 'wall') { const c = center(it); rotatePoint(it, c, deg); } else it.rotation = ((it.rotation || 0) + deg + 360) % 360;
    } else {
      // Rotate the group around its centre (positions + each item's own rotation).
      const cs = items.map(center); const c = { x: cs.reduce((a, p) => a + p.x, 0) / cs.length, y: cs.reduce((a, p) => a + p.y, 0) / cs.length };
      for (const it of items) {
        if (it.type === 'wall') { rotatePoint(it, c, deg); continue; }
        const p = center(it); const q = rot(p, c, deg);
        moveItem(it, q.x - p.x, q.y - p.y);
        it.rotation = ((it.rotation || 0) + deg + 360) % 360;
      }
    }
    render();
  }
  function rot(p, c, deg) { const a = (deg * Math.PI) / 180; const dx = p.x - c.x; const dy = p.y - c.y; return { x: r3(c.x + dx * Math.cos(a) - dy * Math.sin(a)), y: r3(c.y + dx * Math.sin(a) + dy * Math.cos(a)) }; }
  function rotatePoint(w, c, deg) { const a = rot({ x: w.x1, y: w.y1 }, c, deg); const b = rot({ x: w.x2, y: w.y2 }, c, deg); w.x1 = a.x; w.y1 = a.y; w.x2 = b.x; w.y2 = b.y; }
  function deleteSel() {
    if (!selected.size) return;
    pushHistory();
    d().items = d().items.filter((i) => !selected.has(i.id));
    selected.clear(); render();
  }
  function selectRow(rowId) { selected = new Set(d().items.filter((i) => i.rowId === rowId).map((i) => i.id)); render(); }

  // Copy / paste. PCs can be on the map only once, so pasted PCs become NEW PCs (a copy of the row).
  function copySel() { if (selected.size) { clipboard = clone(selItems()); L().toast(`Copied ${clipboard.length} item${clipboard.length > 1 ? 's' : ''}`); } }
  async function paste(items = clipboard) {
    if (!items || !items.length) return;
    const off = d().grid * 2;
    const pcItems = items.filter((i) => i.type === 'pc');
    let newIds = [];
    if (pcItems.length) {
      const names = pcItems.map((i) => (pcs[i.pcId] ? pcs[i.pcId].name : '')).filter(Boolean);
      const guess = (names[0] || 'PC-').replace(/\d+$/, '');
      const zone = pcs[pcItems[0].pcId] ? pcs[pcItems[0].pcId].zone : '';
      const r = await L().ask(`Copy ${pcItems.length} PC${pcItems.length > 1 ? 's' : ''} as new PCs`, [
        { type: 'note', label: 'A PC can be on the map only once, so the copy creates new PCs (they still need a computer to be approved for each).' },
        { name: 'prefix', label: 'Name prefix of the new PCs', value: guess === names[0] ? `${guess}-` : guess },
        { name: 'start', label: 'First number', type: 'number', value: 1, min: 0 },
        { name: 'zone', label: 'Zone / room', value: zone },
      ], 'Create & paste');
      if (!r) return;
      try {
        const res = await L().api('POST', '/api/admin/pcs/create', { count: pcItems.length, prefix: r.prefix, start: Number(r.start), pad: 2, zone: r.zone });
        newIds = res.created.map((p) => p.id);
      } catch (e) { L().toast(e.message, true); return; }
    }
    pushHistory();
    const rowMap = {}; let k = 0; const added = [];
    for (const src of items) {
      const it = clone(src);
      it.id = uid();
      moveItem(it, off, off);
      if (it.type === 'pc') { it.pcId = newIds[k++]; if (it.rowId) it.rowId = rowMap[it.rowId] || (rowMap[it.rowId] = uid()); }
      d().items.push(it); added.push(it.id);
    }
    selected = new Set(added);
    render();
  }

  // ------------------------------------------------------------------ pointer handling
  function onPointerDown(e) {
    if (!cur) return;
    const p = svgPoint(e);
    $('#meCanvas').focus();
    if (e.button === 1 || (e.button === 0 && spaceDown)) {
      drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, view: { ...view } };
      e.preventDefault(); return;
    }
    if (e.button !== 0) return;
    if (placing) { // place one PC picked in the list
      pushHistory();
      d().items.push({ id: uid(), type: 'pc', pcId: placing, x: snapV(p.x), y: snapV(p.y), rotation: 0 });
      placing = null; render(); return;
    }
    if (tool === 'row' && rowPlan) { placeRow(p); return; }
    if (tool === 'room') { drag = { mode: 'room', x0: snapV(p.x), y0: snapV(p.y), x1: snapV(p.x), y1: snapV(p.y) }; return; }
    if (tool === 'wall') { drag = { mode: 'wall', x0: snapV(p.x), y0: snapV(p.y), x1: snapV(p.x), y1: snapV(p.y) }; return; }
    if (tool === 'label') { addLabel(p); return; }
    if (tool === 'object') { pushHistory(); const it = { id: uid(), type: 'object', kind: objectKind, x: snapV(p.x), y: snapV(p.y), rotation: 0, label: '' }; d().items.push(it); selected = new Set([it.id]); setTool('select'); return; }

    const g = e.target.closest && e.target.closest('.it');
    if (g) {
      const id = g.dataset.id;
      // Own double-click detection: the SVG is redrawn on every change, so the browser's dblclick is unreliable.
      const now = Date.now();
      if (lastClick && lastClick.id === id && now - lastClick.t < 400) { lastClick = null; onDblClick({ target: g }); return; }
      lastClick = { id, t: now };
      if (e.shiftKey || e.ctrlKey || e.metaKey) { if (selected.has(id)) selected.delete(id); else selected.add(id); render(); return; }
      if (!selected.has(id)) selected = new Set([id]);
      drag = { mode: 'move', x0: p.x, y0: p.y, moved: false, orig: selItems().map((it) => ({ it, a: anchor(it), snapshot: clone(it) })) };
      render();
    } else {
      drag = { mode: 'band', x0: p.x, y0: p.y, x1: p.x, y1: p.y, add: e.shiftKey, base: new Set(selected) };
      if (!e.shiftKey) selected.clear();
      render();
    }
  }

  function onPointerMove(e) {
    if (!drag) {
      if (tool === 'row' && rowPlan && $('#meCanvas svg')) { rowPlan.preview = rowPositions(svgPoint(e)); render(); }
      return;
    }
    if (drag.mode === 'pan') {
      const svg = $('#meCanvas svg'); const k = view.w / svg.clientWidth;
      view = { ...drag.view, x: drag.view.x - (e.clientX - drag.sx) * k, y: drag.view.y - (e.clientY - drag.sy) * k };
      render(); return;
    }
    const p = svgPoint(e);
    if (drag.mode === 'move') {
      let dx = p.x - drag.x0; let dy = p.y - drag.y0;
      if (!drag.moved && Math.hypot(dx, dy) < view.w / 400) return;
      if (!drag.moved) { pushHistory(); drag.moved = true; }
      // Snap the first item's anchor to the grid; move the rest by the same amount (keeps spacing).
      const a = drag.orig[0].a;
      if (snapOn()) { dx = snapV(a.x + dx) - a.x; dy = snapV(a.y + dy) - a.y; }
      for (const o of drag.orig) {
        const s = o.snapshot;
        if (s.type === 'wall') { o.it.x1 = r3(s.x1 + dx); o.it.x2 = r3(s.x2 + dx); o.it.y1 = r3(s.y1 + dy); o.it.y2 = r3(s.y2 + dy); } else { o.it.x = r3(s.x + dx); o.it.y = r3(s.y + dy); }
      }
      render(); return;
    }
    if (drag.mode === 'band') {
      drag.x1 = p.x; drag.y1 = p.y;
      const x0 = Math.min(drag.x0, drag.x1); const x1 = Math.max(drag.x0, drag.x1); const y0 = Math.min(drag.y0, drag.y1); const y1 = Math.max(drag.y0, drag.y1);
      selected = new Set(drag.add ? drag.base : []);
      for (const it of d().items) { const c = center(it); if (c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1) selected.add(it.id); }
      render(); return;
    }
    if (drag.mode === 'room' || drag.mode === 'wall') {
      drag.x1 = snapV(p.x); drag.y1 = snapV(p.y);
      if (drag.mode === 'wall' && e.shiftKey) { if (Math.abs(drag.x1 - drag.x0) > Math.abs(drag.y1 - drag.y0)) drag.y1 = drag.y0; else drag.x1 = drag.x0; }
      render();
    }
  }

  async function onPointerUp() {
    if (!drag) return;
    const dr = drag; drag = null;
    if (dr.mode === 'room') {
      const w = Math.abs(dr.x1 - dr.x0); const h = Math.abs(dr.y1 - dr.y0);
      if (w >= 0.5 && h >= 0.5) {
        const r = await L().ask('Room / zone', [{ name: 'label', label: 'Name (shown on the map)', value: 'Reading room' }], 'Add');
        pushHistory();
        const it = { id: uid(), type: 'room', x: Math.min(dr.x0, dr.x1), y: Math.min(dr.y0, dr.y1), w: r3(w), h: r3(h), rotation: 0, label: r ? r.label : '', color: '' };
        d().items.push(it); selected = new Set([it.id]);
      }
      setTool('select');
    } else if (dr.mode === 'wall') {
      if (Math.hypot(dr.x1 - dr.x0, dr.y1 - dr.y0) >= 0.2) { pushHistory(); const it = { id: uid(), type: 'wall', x1: dr.x0, y1: dr.y0, x2: dr.x1, y2: dr.y1 }; d().items.push(it); selected = new Set([it.id]); }
    }
    render();
  }

  function onDblClick(e) {
    const g = e.target.closest && e.target.closest('.it');
    if (!g) return;
    const it = byId(g.dataset.id);
    if (it && it.rowId) selectRow(it.rowId);
    else if (it && (it.type === 'label' || it.type === 'room')) editText(it);
  }

  async function addLabel(p) {
    const r = await L().ask('Text label', [{ name: 'text', label: 'Text', value: 'Silent area' }, { name: 'size', label: 'Text height (m)', type: 'number', value: 0.5 }], 'Add');
    if (!r || !r.text.trim()) return;
    pushHistory();
    const it = { id: uid(), type: 'label', x: snapV(p.x), y: snapV(p.y), rotation: 0, text: r.text.trim(), size: Number(r.size) || 0.5 };
    d().items.push(it); selected = new Set([it.id]); setTool('select');
  }
  async function editText(it) {
    const r = await L().ask(it.type === 'room' ? 'Room name' : 'Text', [{ name: 'v', label: 'Text', value: it.type === 'room' ? it.label : it.text }], 'Save');
    if (!r) return;
    pushHistory();
    if (it.type === 'room') it.label = r.v; else it.text = r.v;
    render();
  }

  // ------------------------------------------------------------------ row tool
  async function startRow() {
    const snap = L().getSnap();
    const unplaced = unplacedPcs();
    const r = await L().ask('Row or column of desks', [
      { type: 'note', label: 'Creates the PCs (or uses PCs not yet on the map) and places them in a line. Then click on the map where the first desk goes.' },
      { name: 'perDesk', label: 'PCs per desk: 1, or 2 = a left PC and a right PC (named B-01-L, B-01-R …)', type: 'number', value: 2, min: 1 },
      { name: 'arrange', label: 'With 2 per desk: f = R faces L across the desk, s = side by side', value: 'f' },
      { name: 'prefix', label: 'Row / column name (prefix)', value: 'B-' },
      { name: 'count', label: 'Number of desks', type: 'number', value: 6, min: 1 },
      { name: 'start', label: 'First number', type: 'number', value: 1, min: 0 },
      { name: 'zone', label: 'Zone / room', value: '' },
      { name: 'dir', label: 'Direction: v = column (desks one behind the other), h = row (desks side by side)', value: 'v' },
      { name: 'spacing', label: 'Distance from one desk to the next (m)', type: 'number', value: 1.4 },
      { name: 'existing', label: `Use PCs not on the map instead of creating new ones (yes/no) – ${unplaced.length} available`, value: 'no' },
    ], 'Choose position');
    if (!r) { setTool('select'); return; }
    const pairs = Number(r.perDesk) === 2;
    const facing = pairs && !/^s/i.test(r.arrange || 'f');
    const count = Math.max(1, Math.min(pairs ? 250 : 500, parseInt(r.count, 10) || 1));
    const minSpacing = facing ? FM.PC_W + 0.04 : pairs ? (/^v/i.test(r.dir) ? FM.PC_H + 0.1 : 2 * FM.PC_W + 0.15) : FM.PC_W;
    rowPlan = { prefix: r.prefix, count, pairs, facing, start: parseInt(r.start, 10) || 0, zone: r.zone, vertical: /^v/i.test(r.dir),
      spacing: Math.max(minSpacing, Number(r.spacing) || 1.4), existing: /^y/i.test(r.existing), preview: null };
    const need = count * (pairs ? 2 : 1);
    if (rowPlan.existing && unplaced.length < need) { L().toast(`Only ${unplaced.length} PCs are not on the map (${need} needed).`, true); rowPlan = null; setTool('select'); return; }
    void snap;
    L().toast(pairs ? 'Click on the map where the first desk (its left PC) goes' : 'Click on the map where the first PC of the row goes');
  }
  /**
   * Positions in placement order: desk by desk, left PC then right PC.
   * Facing: R sits across the desk from L, turned around (screens back to back, people face each other).
   * Side by side: R right next to L.
   */
  function rowPositions(p) {
    const out = []; const x0 = snapV(p.x); const y0 = snapV(p.y);
    const pairGap = FM.PC_W + 0.04; // right PC sits right next to the left one
    const across = FM.PC_H + 0.06;  // depth of one PC + a thin divider
    for (let i = 0; i < rowPlan.count; i++) {
      const dx = rowPlan.vertical ? 0 : i * rowPlan.spacing; const dy = rowPlan.vertical ? i * rowPlan.spacing : 0;
      if (rowPlan.facing) {
        const L = { x: r3(x0 + dx), y: r3(y0 + dy), side: 'L', rotation: rowPlan.vertical ? 90 : 0 };
        out.push(L, { ...facingPartner(L, across), side: 'R' });
      } else if (rowPlan.pairs) {
        out.push({ x: r3(x0 + dx), y: r3(y0 + dy), side: 'L' });
        out.push({ x: r3(x0 + dx + pairGap), y: r3(y0 + dy), side: 'R' });
      } else out.push({ x: r3(x0 + dx), y: r3(y0 + dy) });
    }
    return out;
  }
  /** Where the R PC goes so it faces an L PC: across its screen side, turned 180°. */
  function facingPartner(L, across = FM.PC_H + 0.06) {
    const t = ((L.rotation || 0) % 360) * Math.PI / 180;
    return { x: r3(L.x + across * Math.sin(t)), y: r3(L.y - across * Math.cos(t)), rotation: ((L.rotation || 0) + 180) % 360 };
  }

  /**
   * "Face to face" for desks already on the map: each selected B-xx-R moves across the desk from its B-xx-L.
   * The distance from one desk to the next stays as it was, unless staff choose another one.
   */
  async function facePairsSel() {
    const items = selItems().filter((i) => i.type === 'pc' && pcs[i.pcId]);
    const byName = new Map(d().items.filter((i) => i.type === 'pc' && pcs[i.pcId]).map((i) => [pcs[i.pcId].name.toUpperCase(), i]));
    const pairs = [];
    for (const it of items) {
      const m = pcs[it.pcId].name.toUpperCase().match(/^(.+)-L$/);
      const r = m && byName.get(`${m[1]}-R`);
      if (r) pairs.push([it, r]);
    }
    if (!pairs.length) { L().toast('Select desks whose PCs are named …-L and …-R', true); return; }
    // Which way do the desks run? Look at where the L PCs are, not at how they are turned:
    // a row runs left-right (R goes across, above L), a column runs top-bottom (R goes across, to the right of L).
    let ax = null; let lRot = null;
    if (pairs.length > 1) {
      const xs = pairs.map(([l]) => l.x); const ys = pairs.map(([l]) => l.y);
      const isRow = (Math.max(...xs) - Math.min(...xs)) >= (Math.max(...ys) - Math.min(...ys));
      ax = isRow ? { x: 1, y: 0 } : { x: 0, y: 1 };
      lRot = isRow ? 0 : 90; // L's screen points across the desk, towards R
    }
    let spacing = null;
    if (ax) {
      const along = (it) => it.x * ax.x + it.y * ax.y;
      pairs.sort((a, b) => along(a[0]) - along(b[0]));
      // Current distance from one desk to the next (L to L), so nothing moves unless staff want it to.
      const gaps = pairs.slice(1).map(([l], i) => along(l) - along(pairs[i][0])).sort((a, b) => a - b);
      const min = r3(FM.PC_W + 0.04);
      const current = Math.max(min, r3(gaps[Math.floor(gaps.length / 2)] || 0)); // never suggest a value the form refuses
      const r = await L().ask('Face to face', [
        { type: 'note', label: `Each R PC moves across the desk from its L PC. ${pairs.length} desks in a ${lRot === 0 ? 'row' : 'column'}.` },
        { name: 'spacing', label: `Distance from one desk to the next (m) – now ${current} m, at least ${min} m (desks touching)`, type: 'number', value: current, min: 0 },
      ], 'Face to face');
      if (!r) return;
      spacing = Math.max(min, Number(r.spacing) || current);
    }
    pushHistory();
    if (spacing !== null) {
      // Keep the first desk where it is, turn the L PCs to face across, and line the desks up at the chosen distance.
      const first = { x: pairs[0][0].x, y: pairs[0][0].y };
      pairs.forEach(([l], i) => { l.x = r3(first.x + ax.x * i * spacing); l.y = r3(first.y + ax.y * i * spacing); l.rotation = lRot; });
    }
    for (const [l, r] of pairs) Object.assign(r, facingPartner(l));
    selected = new Set(pairs.flat().map((i) => i.id));
    render();
    L().toast(`${pairs.length} desk${pairs.length > 1 ? 's' : ''}: R now faces L. Press Save to keep it.`);
  }

  async function placeRow(p) {
    const plan = rowPlan; const pos = rowPositions(p);
    let ids;
    // PCs with exactly these names may exist already (made earlier, or removed from this map): place those.
    const names = [];
    for (let i = 0; i < plan.count; i++) {
      const base = `${plan.prefix}${String(plan.start + i).padStart(2, '0')}`;
      if (plan.pairs) names.push(`${base}-L`, `${base}-R`); else names.push(base);
    }
    const byName = new Map(L().getSnap().pcs.map((x) => [x.name.toLowerCase(), x.id]));
    const found = names.map((n) => byName.get(n.toLowerCase()));
    const onMap = new Set(d().items.filter((i) => i.type === 'pc').map((i) => i.pcId));
    if (!plan.existing && found.every(Boolean)) {
      const already = names.filter((n, i) => onMap.has(found[i]));
      if (already.length) { L().toast(`${already.slice(0, 3).join(', ')}${already.length > 3 ? ' …' : ''} ${already.length > 1 ? 'are' : 'is'} already on this map. Move ${already.length > 1 ? 'them' : 'it'}, or choose another name or first number.`, true); return; }
      ids = found;
      L().toast(`Using the existing PCs ${names[0]} … ${names[names.length - 1]}`);
    } else if (!plan.existing && found.some(Boolean)) {
      L().toast(`Some of these names already exist (${names.filter((n, i) => found[i]).slice(0, 3).join(', ')}) and others don't. Choose another name or first number.`, true);
      return;
    }
    if (ids) { /* reusing */ } else if (plan.existing) ids = unplacedPcs().slice(0, pos.length).map((x) => x.id);
    else {
      try {
        const res = await L().api('POST', '/api/admin/pcs/create', { count: plan.count, prefix: plan.prefix, start: plan.start, pad: 2, zone: plan.zone, pairs: plan.pairs });
        ids = res.created.map((x) => x.id);
      } catch (e) { L().toast(e.message, true); return; }
    }
    pushHistory();
    const rowId = uid(); const added = [];
    // Desks with a left and right PC face the same way; a single-PC column is turned sideways as before.
    const rotation = plan.vertical && !plan.pairs ? 90 : 0;
    ids.forEach((pcId, i) => { const it = { id: uid(), type: 'pc', pcId, x: pos[i].x, y: pos[i].y, rotation: pos[i].rotation ?? rotation, rowId }; d().items.push(it); added.push(it.id); });
    selected = new Set(added); rowPlan = null; setTool('select');
    L().toast(plan.pairs
      ? `Placed ${plan.count} desks with a left and a right PC (${ids.length} PCs). Drag to move them; double-click a PC selects the whole ${plan.vertical ? 'column' : 'row'}.`
      : `Row placed: ${ids.length} PCs. Drag to move it; Ctrl+C / Ctrl+V copies it; double-click a PC selects its row.`);
  }

  // ------------------------------------------------------------------ panels
  function unplacedPcs() {
    const snap = L().getSnap(); if (!snap || !cur) return [];
    const placed = new Set(d().items.filter((i) => i.type === 'pc').map((i) => i.pcId));
    return snap.pcs.filter((p) => !placed.has(p.id)).sort((a, b) => a.number - b.number);
  }
  function renderUnplaced() {
    const q = ($('#meUnplacedQ').value || '').toLowerCase();
    const list = unplacedPcs();
    $('#meUnplacedCount').textContent = `(${list.length})`;
    $('#meUnplaced').innerHTML = list.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.location || '').toLowerCase().includes(q)).slice(0, 300)
      .map((p) => `<button draggable="true" data-pc="${L().esc(p.id)}" class="${placing === p.id ? 'on' : ''}" title="${L().esc(p.location || '')}">${L().esc(p.name)}${p.location ? ` <span class="muted">${L().esc(p.location)}</span>` : ''}</button>`).join('')
      || '<p class="muted small">All PCs are on this map.</p>';
  }

  function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
  function renderProps() {
    const box = $('#meProps'); const items = selItems();
    if (!items.length) {
      box.innerHTML = `<h3>${L().esc(cur.name)}</h3><p class="muted small">${d().items.filter((i) => i.type === 'pc').length} PCs on this map. ${cur.active ? 'This layout is on the TV.' : 'Not on the TV.'} Select something to edit it.</p>`;
      return;
    }
    if (items.length > 1) {
      const rows = new Set(items.map((i) => i.rowId).filter(Boolean));
      const hasPairs = items.some((i) => i.type === 'pc' && pcs[i.pcId] && /-L$/i.test(pcs[i.pcId].name));
      box.innerHTML = `<h3>${items.length} selected</h3>
        ${hasPairs ? '<div class="actions"><button class="btn small" data-p="face">⇅ Face to face (R across from L)</button></div>' : ''}
        <div class="actions"><button class="btn secondary small" data-p="rot90">Rotate 90°</button><button class="btn secondary small" data-p="alignx">Align in a row</button><button class="btn secondary small" data-p="aligny">Align in a column</button>
        <button class="btn secondary small" data-p="copy">Copy</button><button class="btn danger small" data-p="del">Remove from map</button></div>
        ${rows.size === 1 && items.every((i) => i.rowId) ? '<p class="muted small">This is a whole row.</p>' : ''}`;
      return;
    }
    const it = items[0]; const e = L().esc;
    let html = '';
    if (it.type === 'pc') {
      const p = pcs[it.pcId];
      html = `<h3>${p ? e(p.name) : e(it.pcId)}</h3>${p ? `<p class="muted small">${e(FM.STATE_LABEL[FM.visualState(p)] || p.state)}${p.zone ? ` · ${e(p.zone)}` : ''}</p>` : '<p class="small" style="color:var(--danger)">This PC was deleted.</p>'}
        <div class="me-row"><label>Name<input data-pc-f="name" value="${p ? e(p.name) : ''}" maxlength="30"></label><label>Zone / room<input data-pc-f="location" value="${p ? e(p.zone || '') : ''}" maxlength="60"></label></div>`;
    } else if (it.type === 'room') {
      html = `<h3>Room</h3><div class="me-row"><label>Name<input data-f="label" value="${e(it.label)}"></label><label>Colour<input type="color" data-f="color" value="${it.color || '#eef1f5'}"></label></div>
        <div class="me-row"><label>Width (m)<input type="number" step="0.1" data-f="w" value="${it.w}"></label><label>Height (m)<input type="number" step="0.1" data-f="h" value="${it.h}"></label></div>`;
    } else if (it.type === 'label') {
      html = `<h3>Label</h3><div class="me-row"><label>Text<input data-f="text" value="${e(it.text)}"></label><label>Size (m)<input type="number" step="0.1" data-f="size" value="${it.size}"></label></div>`;
    } else if (it.type === 'object') {
      html = `<h3>${e(FM.OBJECTS[it.kind].label)}</h3><label>Label (optional)<input data-f="label" value="${e(it.label)}" placeholder="${e(FM.OBJECTS[it.kind].label)}"></label>`;
    } else if (it.type === 'wall') {
      html = `<h3>Wall</h3><p class="muted small">${Math.hypot(it.x2 - it.x1, it.y2 - it.y1).toFixed(2)} m long</p>`;
    }
    if (it.type !== 'wall') {
      html += `<div class="me-row"><label>X (m)<input type="number" step="0.1" data-f="x" value="${it.x}"></label><label>Y (m)<input type="number" step="0.1" data-f="y" value="${it.y}"></label>${it.type !== 'object' ? `<label>Rotation°<input type="number" step="15" data-f="rotation" value="${it.rotation || 0}"></label>` : ''}</div>`;
    }
    html += `<div class="actions">${it.type !== 'wall' && it.type !== 'object' ? '<button class="btn secondary small" data-p="rot90">Rotate 90°</button>' : ''}
      ${it.rowId ? '<button class="btn secondary small" data-p="row">Select whole row</button>' : ''}
      ${it.type === 'pc' && pcs[it.pcId] ? '<button class="btn secondary small" data-p="openpc">PC panel</button>' : ''}
      <button class="btn danger small" data-p="del">Remove from map</button></div>`;
    box.innerHTML = html;
  }

  function renderBgProps() {
    const b = d().background;
    $('#meBgProps').innerHTML = b ? `<div class="me-row"><label>Opacity<input type="range" min="0" max="1" step="0.05" id="meBgOp" value="${b.opacity}"></label><label>Width (m)<input type="number" step="0.5" id="meBgW" value="${b.w}"></label></div>
      <div class="me-row"><label>X (m)<input type="number" step="0.5" id="meBgX" value="${b.x}"></label><label>Y (m)<input type="number" step="0.5" id="meBgY" value="${b.y}"></label></div>
      <button class="btn danger small" id="meBgDel">Remove background</button>` : '<p class="muted small">Upload a scan or drawing of your floor plan, then set its width in metres so the PCs match its scale.</p>';
  }

  // ------------------------------------------------------------------ wiring
  function setTool(t, kind) {
    tool = t; if (kind) objectKind = kind;
    if (t !== 'row') rowPlan = null;
    placing = null;
    render();
    if (t === 'row') startRow();
  }

  function wire() {
    const canvas = $('#meCanvas');
    canvas.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', (e) => { if (shown) onPointerMove(e); });
    window.addEventListener('pointerup', () => { if (shown) onPointerUp(); });
    canvas.addEventListener('wheel', (e) => { if (!cur) return; e.preventDefault(); const p = svgPoint(e); zoomAt(e.deltaY > 0 ? 1.15 : 1 / 1.15, p.x, p.y); }, { passive: false });
    canvas.addEventListener('dragover', (e) => { e.preventDefault(); });
    canvas.addEventListener('drop', (e) => {
      e.preventDefault();
      const pcId = e.dataTransfer.getData('text/x-lpc-pc'); if (!pcId) return;
      const p = svgPoint(e); pushHistory();
      const it = { id: uid(), type: 'pc', pcId, x: snapV(p.x), y: snapV(p.y), rotation: 0 };
      d().items.push(it); selected = new Set([it.id]); render();
    });
    $('#meUnplaced').addEventListener('dragstart', (e) => { const b = e.target.closest('[data-pc]'); if (b) e.dataTransfer.setData('text/x-lpc-pc', b.dataset.pc); });
    $('#meUnplaced').addEventListener('click', (e) => { const b = e.target.closest('[data-pc]'); if (!b) return; placing = placing === b.dataset.pc ? null : b.dataset.pc; tool = 'select'; render(); if (placing) L().toast('Click on the map to place it'); });
    $('#meUnplacedQ').addEventListener('input', renderUnplaced);
    $('#mePlaceAll').onclick = () => {
      const list = unplacedPcs(); if (!list.length) return;
      pushHistory();
      const perRow = Math.max(1, Math.floor((d().width - 1) / 1.4));
      const maxY = d().items.reduce((m, i) => Math.max(m, i.type === 'wall' ? Math.max(i.y1, i.y2) : (i.type === 'room' ? i.y + i.h : i.y)), 0);
      const added = [];
      list.forEach((p, i) => { const it = { id: uid(), type: 'pc', pcId: p.id, x: r3(1 + (i % perRow) * 1.4), y: r3(maxY + 1.5 + Math.floor(i / perRow) * 1.4), rotation: 0 }; d().items.push(it); added.push(it.id); });
      const needH = Math.ceil(maxY + 2.5 + Math.ceil(list.length / perRow) * 1.4); if (needH > d().height) d().height = needH;
      selected = new Set(added); fit(); render();
    };
    $('#meTools').addEventListener('click', (e) => { const b = e.target.closest('button[data-tool]'); if (b) setTool(b.dataset.tool, b.dataset.kind); });
    $('#meLayout').onchange = async (e) => { if (!(await confirmDiscard())) { e.target.value = String(cur.id); return; } await openLayout(Number(e.target.value)); };
    $('#meSave').onclick = save;
    $('#meUndo').onclick = undo; $('#meRedo').onclick = redo;
    $('#meZoomIn').onclick = () => zoomAt(1 / 1.25, view.x + view.w / 2, view.y + view.h / 2);
    $('#meZoomOut').onclick = () => zoomAt(1.25, view.x + view.w / 2, view.y + view.h / 2);
    $('#meFit').onclick = () => { fit(); render(); };
    $('#meSnap').onchange = render;
    $('#meGrid').onchange = (e) => { pushHistory(); d().grid = Number(e.target.value); render(); };
    $('#meW').onchange = (e) => { pushHistory(); d().width = Math.max(2, num(e.target.value)); fit(); render(); };
    $('#meH').onchange = (e) => { pushHistory(); d().height = Math.max(2, num(e.target.value)); fit(); render(); };
    $('#meNew').onclick = async () => {
      if (!(await confirmDiscard())) return;
      const r = await L().ask('New layout', [{ name: 'name', label: 'Name', value: 'Exam period' }, { type: 'note', label: 'Starts as a copy of the current plan (walls, rooms, PCs). You can change it freely.' }], 'Create');
      if (!r) return;
      try { const l = await L().api('POST', `/api/admin/layouts/${cur.id}/duplicate`, { name: r.name }); await loadLayouts(l.id); } catch (e) { L().toast(e.message, true); }
    };
    $('#meDup').onclick = async () => { if (!(await confirmDiscard())) return; try { const l = await L().api('POST', `/api/admin/layouts/${cur.id}/duplicate`, {}); await loadLayouts(l.id); } catch (e) { L().toast(e.message, true); } };
    $('#meRename').onclick = async () => {
      const r = await L().ask('Rename layout', [{ name: 'name', label: 'Name', value: cur.name }], 'Rename');
      if (!r || !r.name.trim()) return;
      try { await L().api('PUT', `/api/admin/layouts/${cur.id}`, { name: r.name.trim() }); cur.name = r.name.trim(); const keep = JSON.stringify(cur.data); await loadLayouts(cur.id); cur.data = JSON.parse(keep); render(); } catch (e) { L().toast(e.message, true); }
    };
    $('#meDelete').onclick = async () => {
      if (!await window.LPC_confirm(`Delete the layout "${cur.name}"? PCs are not deleted.`)) return;
      try { await L().api('DELETE', `/api/admin/layouts/${cur.id}`); cur = null; await loadLayouts(); } catch (e) { L().toast(e.message, true); }
    };
    $('#meActivate').onclick = async () => {
      if (dirty() && await window.LPC_confirm('Save the changes first?')) await save();
      try { cur = await L().api('POST', `/api/admin/layouts/${cur.id}/activate`); const keep = cur.id; await loadLayouts(keep); L().toast(`"${cur.name}" is now on the TV`); } catch (e) { L().toast(e.message, true); }
    };
    $('#meBgFile').onchange = async (e) => {
      const file = e.target.files[0]; e.target.value = '';
      if (!file) return;
      if (file.size > 8 * 1024 * 1024) { L().toast('Image larger than 8 MB', true); return; }
      const dataUrl = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file); });
      const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = dataUrl; });
      try {
        const a = await L().api('POST', '/api/admin/assets', { mime: file.type, data: dataUrl.split(',')[1] });
        pushHistory();
        const w = d().width; const h = r3(w * img.naturalHeight / img.naturalWidth);
        d().background = { assetId: a.id, x: 0, y: 0, w, h, opacity: 0.5 };
        if (h > d().height) d().height = Math.ceil(h);
        fit(); render();
        L().toast('Background added – set its width in metres to match the real size');
      } catch (err) { L().toast(err.message, true); }
    };
    $('#meBgProps').addEventListener('change', (e) => {
      const b = d().background; if (!b) return;
      pushHistory();
      if (e.target.id === 'meBgOp') b.opacity = num(e.target.value);
      if (e.target.id === 'meBgW') { const k = b.h / b.w; b.w = Math.max(0.5, num(e.target.value)); b.h = r3(b.w * k); }
      if (e.target.id === 'meBgX') b.x = num(e.target.value);
      if (e.target.id === 'meBgY') b.y = num(e.target.value);
      render();
    });
    $('#meBgProps').addEventListener('click', (e) => { if (e.target.id === 'meBgDel') { pushHistory(); d().background = null; render(); } });
    $('#meProps').addEventListener('change', async (e) => {
      const it = selItems()[0]; if (!it) return;
      if (e.target.dataset.f) {
        pushHistory();
        const f = e.target.dataset.f; const v = e.target.type === 'number' ? num(e.target.value) : e.target.value;
        it[f] = f === 'rotation' ? ((v % 360) + 360) % 360 : v;
        render();
      } else if (e.target.dataset.pcF && it.type === 'pc') {
        try { await L().api('PATCH', `/api/admin/pcs/${encodeURIComponent(it.pcId)}`, { [e.target.dataset.pcF]: e.target.value }); L().toast('PC updated'); } catch (err) { L().toast(err.message, true); }
      }
    });
    $('#meProps').addEventListener('click', (e) => {
      const b = e.target.closest('[data-p]'); if (!b) return;
      const items = selItems();
      switch (b.dataset.p) {
        case 'rot90': rotateSel(90); break;
        case 'face': facePairsSel(); break;
        case 'del': deleteSel(); break;
        case 'row': selectRow(items[0].rowId); break;
        case 'copy': copySel(); break;
        case 'openpc': L().openPc(items[0].pcId); break;
        case 'alignx': case 'aligny': {
          pushHistory();
          const pts = items.filter((i) => i.type !== 'wall');
          const key = b.dataset.p === 'alignx' ? 'y' : 'x';
          const avg = r3(pts.reduce((a, i) => a + i[key], 0) / pts.length);
          pts.forEach((i) => { i[key] = snapOn() ? snapV(avg) : avg; });
          render(); break;
        }
        default:
      }
    });

    document.addEventListener('keydown', (e) => {
      if (!shown || !cur) return;
      if (e.key === ' ' && !/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) { spaceDown = true; e.preventDefault(); return; }
      if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || $('#dialog').open) return;
      const ctrl = e.ctrlKey || e.metaKey; const k = e.key.toLowerCase();
      if (ctrl && k === 's') { e.preventDefault(); save(); return; }
      if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
      if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
      if (ctrl && k === 'c') { copySel(); return; }
      if (ctrl && k === 'v') { e.preventDefault(); paste(); return; }
      if (ctrl && k === 'd') { e.preventDefault(); if (selected.size) paste(clone(selItems())); return; }
      if (ctrl && k === 'a') { e.preventDefault(); selected = new Set(d().items.map((i) => i.id)); render(); return; }
      if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSel(); return; }
      if (k === 'escape') { selected.clear(); placing = null; setTool('select'); return; }
      if (k === 'r') { rotateSel(e.shiftKey ? 15 : 90); return; }
      if (k === 'v') { setTool('select'); return; }
      if (k === 'm') { setTool('room'); return; }
      if (k === 'w') { setTool('wall'); return; }
      if (k === 't') { setTool('label'); return; }
      const arrows = { arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, -1], arrowdown: [0, 1] };
      if (arrows[k] && selected.size) {
        e.preventDefault(); pushHistory();
        const step = (snapOn() ? d().grid : 0.1) * (e.shiftKey ? 5 : 1);
        selItems().forEach((it) => moveItem(it, arrows[k][0] * step, arrows[k][1] * step));
        render();
      }
    });
    document.addEventListener('keyup', (e) => { if (e.key === ' ') spaceDown = false; });
    window.addEventListener('beforeunload', (e) => { if (dirty()) { e.preventDefault(); e.returnValue = ''; } });
    window.addEventListener('lpc-snapshot', (e) => {
      const lay = e.detail && e.detail.layout; // the active (TV) map: id + last save time
      if (lay && cur && lay.id === cur.id) checkNewer(lay.updatedAt);
      if (shown) render();
    });
  }

  window.MapEditor = {
    async show() {
      shown = true;
      if (!cur) { try { await loadLayouts(); } catch (e) { L().toast(e.message, true); } return; }
      render();
      // Back on the Map tab: pick up any version saved meanwhile (other maps aren't in the live feed).
      try { const latest = await L().api('GET', `/api/admin/layouts/${cur.id}`); checkNewer(latest.updatedAt); } catch { /* ignore */ }
    },
    hide() { shown = false; },
    isDirty: dirty,
  };
  wire();
})();
