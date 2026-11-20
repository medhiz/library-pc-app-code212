/* Floor plan renderer shared by the TV display, the dashboard's map view and the map editor.
   Units are metres; the SVG viewBox is the layout size. Colours come from CSS classes (.st-free …). */
(function () {
  'use strict';
  const PC_W = 0.9; const PC_H = 0.7;
  const OBJECTS = {
    entrance: { icon: '\u{1F6AA}', label: 'Entrance' },
    exit: { icon: '\u{1F6AA}', label: 'Exit' },
    desk: { icon: '\u{1F6CE}️', label: 'Help desk' },
    printer: { icon: '\u{1F5A8}️', label: 'Printer' },
    toilets: { icon: '\u{1F6BB}', label: 'Toilets' },
    here: { icon: '\u{1F4CD}', label: 'You are here' },
    stairs: { icon: '\u{1FA9C}', label: 'Stairs' },
    lift: { icon: '\u{1F6D7}', label: 'Lift' },
    info: { icon: 'ℹ️', label: 'Information' },
  };
  const STATE_LABEL = { free: 'Free', reserved: 'Reserved', in_use: 'In use', ending: 'Free soon', offline: 'Offline', maintenance: 'Maintenance', exam: 'Exam', disabled: 'Out of service', closed: 'Closed', unknown: 'Not set up' };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f = (n) => (Math.round(n * 1000) / 1000).toString();

  /** Visual state of a PC for the map: in use with < 10 min left shows as "free soon". */
  function visualState(p) {
    if (!p) return 'unknown';
    if (p.state === 'in_use' && p.minutesLeft !== null && p.minutesLeft !== undefined && p.minutesLeft <= 10) return 'ending';
    return p.state;
  }

  function itemSvg(it, ctx) {
    const sel = ctx.selected && ctx.selected.has(it.id) ? ' sel' : '';
    const rot = it.rotation ? ` rotate(${f(it.rotation)})` : '';
    switch (it.type) {
      case 'room': {
        const fill = it.color ? ` style="fill:${esc(it.color)}"` : '';
        return `<g class="it room${sel}" data-id="${esc(it.id)}" transform="translate(${f(it.x)} ${f(it.y)})${rot}">
          <rect class="room-r" x="0" y="0" width="${f(it.w)}" height="${f(it.h)}" rx="0.15"${fill}/>
          ${it.label ? `<text class="room-t" x="${f(it.w / 2)}" y="0.55" text-anchor="middle">${esc(it.label)}</text>` : ''}</g>`;
      }
      case 'wall':
        return `<g class="it wall${sel}" data-id="${esc(it.id)}"><line class="wall-hit" x1="${f(it.x1)}" y1="${f(it.y1)}" x2="${f(it.x2)}" y2="${f(it.y2)}"/><line class="wall-l" x1="${f(it.x1)}" y1="${f(it.y1)}" x2="${f(it.x2)}" y2="${f(it.y2)}"/></g>`;
      case 'label':
        return `<g class="it label${sel}" data-id="${esc(it.id)}" transform="translate(${f(it.x)} ${f(it.y)})${rot}"><text class="label-t" text-anchor="middle" dominant-baseline="middle" style="font-size:${f(it.size || 0.5)}px">${esc(it.text || 'Label')}</text></g>`;
      case 'object': {
        const o = OBJECTS[it.kind] || OBJECTS.info;
        const lbl = it.label || o.label;
        return `<g class="it obj obj-${esc(it.kind)}${sel}" data-id="${esc(it.id)}" transform="translate(${f(it.x)} ${f(it.y)})">
          <circle class="obj-c" r="0.45"/><text class="obj-i" text-anchor="middle" dominant-baseline="central" y="0.02">${o.icon}</text>
          <text class="obj-t" y="0.85" text-anchor="middle">${esc(lbl)}</text></g>`;
      }
      case 'pc': {
        const p = ctx.pcs ? ctx.pcs[it.pcId] : null;
        const vs = visualState(p);
        const name = p ? p.name : (ctx.editing ? `${it.pcId} (deleted)` : '');
        if (!p && !ctx.editing) return '';
        const mins = ctx.showMinutes && p && p.state === 'in_use' && p.minutesLeft !== null ? `<text class="pc-m" y="0.62" text-anchor="middle">${p.minutesLeft} min</text>` : '';
        const tip = p ? `${p.name}${p.zone ? ` · ${p.zone}` : ''} – ${STATE_LABEL[vs] || vs}${p.state === 'in_use' && p.minutesLeft !== null ? ` (${p.minutesLeft} min left)` : ''}` : name;
        const psel = ctx.selectedPcs && ctx.selectedPcs.has(it.pcId) ? ' sel' : '';
        const dim = ctx.dim && ctx.dim.has(it.pcId) ? ' dim' : '';
        const flash = ctx.flash && ctx.flash.has(it.pcId) ? ' flash' : '';
        return `<g class="it pc st-${vs}${sel}${psel}${dim}${flash}${p ? '' : ' ghost'}" data-id="${esc(it.id)}" data-pc="${esc(it.pcId)}" transform="translate(${f(it.x)} ${f(it.y)})" ${ctx.tooltips ? `data-tip="${esc(tip)}"` : ''}>
          <g transform="${rot.trim() || 'rotate(0)'}">
            <rect class="pc-r" x="${-PC_W / 2}" y="${-PC_H / 2}" width="${PC_W}" height="${PC_H}" rx="0.1"/>
            <line class="pc-screen" x1="${-PC_W / 2 + 0.12}" y1="${-PC_H / 2 + 0.08}" x2="${PC_W / 2 - 0.12}" y2="${-PC_H / 2 + 0.08}"/>
          </g>
          ${pcLabel(name)}${mins}</g>`;
      }
      default:
        return '';
    }
  }

  /** PC name on its icon. Desk PCs named "B-01-L" / "B-01-R" show the desk number with a big L or R under it. */
  function pcLabel(name) {
    const m = String(name).match(/^(.+)-(L|R)$/i);
    const fit = (s, w) => (s.length > 5 ? ` textLength="${w}" lengthAdjust="spacingAndGlyphs"` : '');
    if (m) {
      return `<text class="pc-t" y="0.02" text-anchor="middle"${fit(m[1], PC_W - 0.14)}>${esc(m[1])}</text>`
        + `<text class="pc-t pc-side" y="0.27" text-anchor="middle">${m[2].toUpperCase() === 'L' ? 'L' : 'R'}</text>`;
    }
    return `<text class="pc-t" y="0.1" text-anchor="middle"${fit(String(name), PC_W - 0.1)}>${esc(name)}</text>`;
  }

  /**
   * Full SVG for a layout.
   * ctx: { pcs: {pcId: {name, zone, state, minutesLeft}}, assetUrl(id), selected:Set, editing, showMinutes, tooltips, extra }
   */
  function render(layout, ctx = {}) {
    const d = layout || { width: 30, height: 20, items: [] };
    const order = { room: 0, wall: 1, label: 2, object: 3, pc: 4 };
    const items = [...(d.items || [])].sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9));
    let bg = '';
    if (d.background && ctx.assetUrl) {
      const b = d.background;
      bg = `<image class="bg" href="${esc(ctx.assetUrl(b.assetId))}" x="${f(b.x)}" y="${f(b.y)}" width="${f(b.w)}" height="${f(b.h)}" opacity="${f(b.opacity)}" preserveAspectRatio="none"/>`;
    }
    let grid = '';
    if (ctx.editing && ctx.showGrid !== false) {
      const g = d.grid || 0.5; const big = g * Math.max(1, Math.round(1 / g));
      grid = `<defs><pattern id="gsm" width="${f(g)}" height="${f(g)}" patternUnits="userSpaceOnUse"><path d="M ${f(g)} 0 L 0 0 0 ${f(g)}" class="grid-s"/></pattern>
        <pattern id="gbg" width="${f(big)}" height="${f(big)}" patternUnits="userSpaceOnUse"><rect width="${f(big)}" height="${f(big)}" fill="url(#gsm)"/><path d="M ${f(big)} 0 L 0 0 0 ${f(big)}" class="grid-b"/></pattern></defs>
        <rect x="0" y="0" width="${f(d.width)}" height="${f(d.height)}" fill="url(#gbg)" class="grid-area"/>`;
    }
    const vb = ctx.viewBox || `0 0 ${f(d.width)} ${f(d.height)}`;
    return `<svg xmlns="http://www.w3.org/2000/svg" class="floormap${ctx.editing ? ' editing' : ''}" viewBox="${vb}" preserveAspectRatio="xMidYMid meet">
      <rect class="floor" x="0" y="0" width="${f(d.width)}" height="${f(d.height)}"/>${bg}${grid}
      ${items.map((it) => itemSvg(it, ctx)).join('')}${ctx.extra || ''}</svg>`;
  }

  /** When no layout exists yet: a simple automatic plan, one block per zone. */
  function autoLayout(pcs) {
    const zones = new Map();
    for (const [id, p] of Object.entries(pcs)) {
      const z = p.zone || 'PCs';
      if (!zones.has(z)) zones.set(z, []);
      zones.get(z).push([id, p]);
    }
    const items = []; let y = 0.5; const perRow = 12; let maxW = 0;
    for (const [zone, list] of zones) {
      list.sort((a, b) => a[1].number - b[1].number);
      const rows = Math.ceil(list.length / perRow);
      const w = Math.min(list.length, perRow) * 1.4 + 0.6; maxW = Math.max(maxW, w);
      items.push({ id: `z-${items.length}`, type: 'room', x: 0.5, y, w, h: rows * 1.5 + 1.1, label: zone });
      list.forEach(([id], i) => items.push({ id: `p-${id}`, type: 'pc', pcId: id, x: 0.5 + 1 + (i % perRow) * 1.4, y: y + 1.5 + Math.floor(i / perRow) * 1.5, rotation: 0 }));
      y += rows * 1.5 + 1.6;
    }
    return { version: 1, width: Math.max(10, maxW + 1), height: Math.max(6, y), grid: 0.5, background: null, items };
  }

  /** viewBox around the PCs (and rooms) of some zones, for TVs that show one zone/floor. */
  function zoneViewBox(layout, pcs, zones) {
    if (!zones || !zones.length || !layout) return null;
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    const add = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
    for (const it of layout.items) {
      if (it.type === 'pc' && pcs[it.pcId] && zones.includes(pcs[it.pcId].zone || '')) { add(it.x - 0.6, it.y - 0.6); add(it.x + 0.6, it.y + 0.9); }
      if (it.type === 'room' && zones.includes(it.label)) { add(it.x, it.y); add(it.x + it.w, it.y + it.h); }
    }
    if (!Number.isFinite(x0)) return null;
    const pad = 1.2;
    return `${f(x0 - pad)} ${f(y0 - pad)} ${f(x1 - x0 + 2 * pad)} ${f(y1 - y0 + 2 * pad)}`;
  }

  /**
   * Walking path from the nearest entrance (or "You are here") to a PC: A* on a grid that avoids walls and
   * other desks. Returns [{x, y}, …] (simplified) or null.
   */
  function findPath(layout, pcId) {
    if (!layout) return null;
    const target = layout.items.find((i) => i.type === 'pc' && i.pcId === pcId);
    let starts = layout.items.filter((i) => i.type === 'object' && i.kind === 'entrance');
    if (!starts.length) starts = layout.items.filter((i) => i.type === 'object' && i.kind === 'here');
    if (!target || !starts.length) return null;
    const W = layout.width; const H = layout.height;
    const res = Math.max(0.2, Math.max(W, H) / 220);
    const cols = Math.ceil(W / res) + 1; const rows = Math.ceil(H / res) + 1;
    const blocked = new Uint8Array(cols * rows);
    const idx = (c, r) => r * cols + c;
    const cellOf = (x, y) => [Math.max(0, Math.min(cols - 1, Math.round(x / res))), Math.max(0, Math.min(rows - 1, Math.round(y / res)))];
    const block = (x, y, rad) => {
      const [c0, r0] = cellOf(x - rad, y - rad); const [c1, r1] = cellOf(x + rad, y + rad);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (Math.hypot(c * res - x, r * res - y) <= rad) blocked[idx(c, r)] = 1;
    };
    for (const it of layout.items) {
      if (it.type === 'wall') {
        const len = Math.hypot(it.x2 - it.x1, it.y2 - it.y1); const n = Math.max(1, Math.ceil(len / (res / 2)));
        for (let k = 0; k <= n; k++) block(it.x1 + (it.x2 - it.x1) * (k / n), it.y1 + (it.y2 - it.y1) * (k / n), 0.25);
      } else if (it.type === 'pc' && it !== target) block(it.x, it.y, 0.4);
    }
    // Goal: free cells close to the target PC.
    const goal = new Set();
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const d = Math.hypot(c * res - target.x, r * res - target.y);
      if (d <= 0.9 && d >= 0.45 && !blocked[idx(c, r)]) goal.add(idx(c, r));
    }
    if (!goal.size) return null;
    const g = new Float32Array(cols * rows).fill(Infinity); const prev = new Int32Array(cols * rows).fill(-1);
    const h = (c, r) => Math.hypot(c * res - target.x, r * res - target.y);
    const open = []; // binary heap of [f, i]
    const push = (fv, i) => { open.push([fv, i]); let k = open.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (open[p][0] <= open[k][0]) break; [open[p], open[k]] = [open[k], open[p]]; k = p; } };
    const pop = () => { const top = open[0]; const last = open.pop(); if (open.length) { open[0] = last; let k = 0; for (;;) { const l = 2 * k + 1; const r = l + 1; let m = k; if (l < open.length && open[l][0] < open[m][0]) m = l; if (r < open.length && open[r][0] < open[m][0]) m = r; if (m === k) break; [open[m], open[k]] = [open[k], open[m]]; k = m; } } return top; };
    for (const s of starts) { const [c, r] = cellOf(s.x, s.y); const i = idx(c, r); blocked[i] = 0; g[i] = 0; push(h(c, r), i); }
    const dirs = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];
    let end = -1; let guard = 0;
    while (open.length && guard++ < cols * rows * 4) {
      const [, i] = pop();
      if (goal.has(i)) { end = i; break; }
      const c = i % cols; const r = (i - c) / cols;
      for (const [dc, dr, cost] of dirs) {
        const nc = c + dc; const nr = r + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const j = idx(nc, nr);
        if (blocked[j]) continue;
        if (dc && dr && (blocked[idx(c + dc, r)] || blocked[idx(c, r + dr)])) continue; // no corner cutting through walls
        const ng = g[i] + cost * res;
        if (ng < g[j]) { g[j] = ng; prev[j] = i; push(ng + h(nc, nr), j); }
      }
    }
    if (end < 0) return null;
    const pts = [];
    for (let i = end; i >= 0; i = prev[i]) pts.push({ x: (i % cols) * res, y: Math.floor(i / cols) * res });
    pts.reverse();
    pts.push({ x: target.x, y: target.y });
    // Simplify: drop points on straight runs.
    const out = [pts[0]];
    for (let k = 1; k < pts.length - 1; k++) {
      const a = out[out.length - 1]; const b = pts[k]; const c = pts[k + 1];
      const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(cross) > 1e-6) out.push(b);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  /** SVG overlay: walking path + start marker + pulsing ring around the target PC. */
  function pathSvg(points, target) {
    let s = '';
    if (points && points.length > 1) {
      const d = points.map((p, i) => `${i ? 'L' : 'M'}${f(p.x)} ${f(p.y)}`).join(' ');
      s += `<path class="walk-bg" d="${d}"/><path class="walk" d="${d}"/><circle class="walk-start" cx="${f(points[0].x)}" cy="${f(points[0].y)}" r="0.35"/>`;
    }
    if (target) s += `<circle class="target-ring" cx="${f(target.x)}" cy="${f(target.y)}" r="0.9"/><circle class="target-ring r2" cx="${f(target.x)}" cy="${f(target.y)}" r="0.9"/>`;
    return s;
  }

  const api = { render, itemSvg, autoLayout, visualState, zoneViewBox, findPath, pathSvg, OBJECTS, STATE_LABEL, PC_W, PC_H };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.FloorMap = api;
})();
