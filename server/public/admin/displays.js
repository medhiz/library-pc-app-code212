/* Dashboard "TV screens" tab: look and content of the public /display screens, and named screens per zone/floor. */
(function () {
  'use strict';
  const L = () => window.LPC;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  let settings = null; let screens = []; let layouts = []; let editing = null;

  const zonesKnown = () => {
    const snap = L().getSnap();
    const z = new Set((snap ? snap.pcs : []).map((p) => p.location).filter(Boolean));
    for (const s of screens) s.zones.forEach((x) => z.add(x));
    return [...z].sort((a, b) => a.localeCompare(b));
  };

  async function show() {
    try {
      [settings, screens, layouts] = await Promise.all([
        L().api('GET', '/api/admin/display-settings'), L().api('GET', '/api/admin/screens'), L().api('GET', '/api/admin/layouts')]);
    } catch (e) { if (e.message !== 'auth') L().toast(e.message, true); return; }
    fillForm(); renderScreens();
  }

  // ------------------------------------------------------------ settings form
  function fillForm() {
    const f = $('#dispForm');
    f.title.value = settings.title; f.accent.value = settings.accent; f.theme.value = settings.theme;
    $$('input[name=lang]', f).forEach((c) => { c.checked = settings.languages.includes(c.value); });
    f.rotateSeconds.value = settings.rotateSeconds; f.announce.value = settings.announce;
    f.hoursText.value = settings.hoursText; f.messages.value = settings.messages.join('\n'); f.tickerSpeed.value = settings.tickerSpeed;
    const img = $('#dispLogo');
    img.hidden = !settings.logoAssetId; if (settings.logoAssetId) img.src = `/api/map/asset/${settings.logoAssetId}`;
    $('#dispLogoClear').hidden = !settings.logoAssetId;
  }

  async function save(patch, msg = 'Saved') {
    await L().act(async () => { settings = await L().api('PUT', '/api/admin/display-settings', patch); fillForm(); }, msg);
  }

  $('#dispForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    save({
      title: f.title.value, accent: f.accent.value, theme: f.theme.value,
      languages: $$('input[name=lang]:checked', f).map((c) => c.value),
      rotateSeconds: Number(f.rotateSeconds.value), announce: f.announce.value,
      hoursText: f.hoursText.value, messages: f.messages.value, tickerSpeed: Number(f.tickerSpeed.value),
    }, 'TV screens updated');
    const s = $('#dispSaved'); s.hidden = false; setTimeout(() => { s.hidden = true; }, 2500);
  });

  $('#dispLogoFile').addEventListener('change', async (e) => {
    const file = e.target.files[0]; e.target.value = '';
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) { L().toast('Logo larger than 4 MB', true); return; }
    const dataUrl = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(file); });
    await L().act(async () => {
      const a = await L().api('POST', '/api/admin/assets', { mime: file.type, data: dataUrl.split(',')[1] });
      settings = await L().api('PUT', '/api/admin/display-settings', { logoAssetId: a.id }); fillForm();
    }, 'Logo updated');
  });
  $('#dispLogoClear').addEventListener('click', () => save({ logoAssetId: null }, 'Logo removed'));

  // ------------------------------------------------------------ screens
  function renderScreens() {
    const esc = L().esc;
    const layoutName = (id) => (id ? (layouts.find((l) => l.id === id) || { name: '(deleted – active map)' }).name : 'Active map');
    const rows = [{ id: -1, name: 'Whole library', slug: '', zones: [], layoutId: null, showQueue: settings.showQueue, showQr: settings.showQr, builtin: true }, ...screens];
    $('#scrtable tbody').innerHTML = rows.map((s) => {
      const url = `/display${s.slug ? `/${s.slug}` : ''}`;
      return `<tr data-id="${s.id}"><td><b>${esc(s.name)}</b></td>
        <td><a href="${url}" target="_blank" rel="noopener">${esc(url)}</a></td>
        <td>${s.zones.length ? s.zones.map(esc).join(', ') : 'All zones'}</td><td>${esc(layoutName(s.layoutId))}</td>
        <td>${[s.showQr && 'QR code', s.showQueue && 'Waiting list'].filter(Boolean).join(' · ') || '<span class="muted">Map only</span>'}</td>
        <td class="nowrap"><button class="btn secondary small" data-scr="edit">Edit</button>${s.builtin ? '' : ' <button class="btn danger small" data-scr="del">Delete</button>'}</td></tr>
        ${editing && editing.id === s.id ? `<tr class="editrow"><td colspan="6">${editorHtml(s)}</td></tr>` : ''}`;
    }).join('') + (editing && !editing.id ? `<tr class="editrow"><td colspan="6">${editorHtml(editing)}</td></tr>` : '');
  }

  const extrasHtml = (s) => `
      <p class="muted">By default the screen shows only the map. Tick what else it should show:</p>
      <label class="check"><input type="checkbox" name="showQr" ${s.showQr ? 'checked' : ''}> Large QR code to scan for a computer</label>
      <label class="check"><input type="checkbox" name="showQueue" ${s.showQueue ? 'checked' : ''}> Waiting list: "go to your computer" list, waiting tickets and the queue counter</label>`;

  function editorHtml(s) {
    const esc = L().esc;
    if (s.builtin) {
      return `<form class="form scr-form" data-scr-form>${extrasHtml(s)}
        <button class="btn">Save screen</button> <button class="btn secondary" type="button" data-scr="cancel">Cancel</button></form>`;
    }
    const zones = zonesKnown();
    return `<form class="form scr-form" data-scr-form>
      <div class="row">
        <label>Name<input name="name" value="${esc(s.name)}" required maxlength="60" placeholder="e.g. First floor TV"></label>
        <label>Address /display/…<input name="slug" value="${esc(s.slug)}" maxlength="40" placeholder="first-floor (from the name if empty)"></label>
        <label>Map<select name="layoutId"><option value="">Active map</option>${layouts.map((l) => `<option value="${l.id}" ${l.id === s.layoutId ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>
      </div>
      <fieldset class="checks"><legend>Zones / floors shown (none ticked = the whole library; the map zooms to the ticked zones)</legend>
        ${zones.length ? zones.map((z) => `<label class="check"><input type="checkbox" name="zone" value="${esc(z)}" ${s.zones.includes(z) ? 'checked' : ''}> ${esc(z)}</label>`).join('') : '<span class="muted">No zones yet – give PCs a zone on the PCs tab.</span>'}
      </fieldset>
      ${extrasHtml(s)}
      <button class="btn">${s.id ? 'Save screen' : 'Add screen'}</button> <button class="btn secondary" type="button" data-scr="cancel">Cancel</button>
    </form>`;
  }

  $('#scrAdd').addEventListener('click', () => { editing = { id: 0, name: '', slug: '', zones: [], layoutId: null, showQueue: false, showQr: false }; renderScreens(); $('[data-scr-form] input[name=name]').focus(); });

  $('#scrtable').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-scr]'); if (!b) return;
    const id = Number(b.closest('tr').dataset.id || (editing && editing.id) || 0);
    const s = id === -1 ? { id: -1, builtin: true, showQueue: settings.showQueue, showQr: settings.showQr } : screens.find((x) => x.id === id);
    if (b.dataset.scr === 'edit') { editing = { ...s }; renderScreens(); }
    else if (b.dataset.scr === 'cancel') { editing = null; renderScreens(); }
    else if (b.dataset.scr === 'del' && await window.LPC_confirm(`Delete the screen "${s.name}"? A TV showing /display/${s.slug} will show "Unknown screen".`)) {
      L().act(async () => { await L().api('DELETE', `/api/admin/screens/${id}`); await show(); }, 'Screen deleted');
    }
  });

  $('#scrtable').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (editing && editing.builtin) { // the whole-library screen: stored with the display settings
      L().act(async () => {
        settings = await L().api('PUT', '/api/admin/display-settings', { showQueue: f.showQueue.checked, showQr: f.showQr.checked });
        editing = null; renderScreens();
      }, 'Screen saved');
      return;
    }
    const body = {
      name: f.name.value, slug: f.slug.value, layoutId: f.layoutId.value ? Number(f.layoutId.value) : null,
      zones: $$('input[name=zone]:checked', f).map((c) => c.value), showQueue: f.showQueue.checked, showQr: f.showQr.checked,
    };
    const id = editing && editing.id;
    L().act(async () => {
      await L().api(id ? 'PUT' : 'POST', id ? `/api/admin/screens/${id}` : '/api/admin/screens', body);
      editing = null; await show();
    }, id ? 'Screen saved' : 'Screen added');
  });

  window.Displays = { show };
  // The dashboard may have reopened this tab before this script loaded.
  if (!$('#tab-displays').hidden) show();
})();
