







(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const lpc = window.lpc;
  let collapsed = false;
  let maint = false;

  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = s % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  };

  lpc.on('timer', (t) => {
    maint = !!t.maintenance;
    document.body.classList.toggle('maint', maint);
    if ($('rights')) $('rights').hidden = maint || collapsed;
    if (maint) {
      $('time').textContent = fmt(t.maintenance.remainingMs);
      $('who').textContent = `${t.pcName || `PC #${t.pcNumber}`} · MAINTENANCE (${t.maintenance.by})`;
      $('extend').hidden = true;
      document.body.classList.remove('danger', 'warn');
      return;
    }
    $('time').textContent = fmt(t.remainingMs);
    $('who').textContent = `${t.pcName || `PC #${t.pcNumber}`}${t.displayName ? ` · ${t.displayName}` : ''}`;
    document.body.classList.toggle('danger', t.remainingMs <= 60_000);
    document.body.classList.toggle('warn', t.remainingMs > 60_000 && t.remainingMs <= 5 * 60_000);
    const ext = t.extend;
    $('extend').hidden = !(ext && ext.canExtend);
    if (ext && ext.canExtend) { $('extend').textContent = `+${ext.minutes} min`; $('extend').title = `Add ${ext.minutes} minutes`; }
  });

  if ($('rights')) {
    $('rights').onclick = () => { if (lpc.openVerify) lpc.openVerify(); };
  }
  $('extend').onclick = async () => {
    $('extend').disabled = true;
    try { await lpc.extendSession(); } finally { $('extend').disabled = false; }
  };
  $('collapse').onclick = () => {
    collapsed = !collapsed;
    document.body.classList.toggle('collapsed', collapsed);
    if ($('rights')) $('rights').hidden = maint || collapsed;
    $('collapse').textContent = collapsed ? '+' : '–';
    lpc.setTimerCollapsed(collapsed);
  };
  $('end').onclick = () => {
    $('confirmText').textContent = maint ? 'End maintenance, log off & wipe?' : 'End session & erase files?';
    $('box').hidden = true; $('confirm').hidden = false;
  };
  $('no').onclick = () => { $('box').hidden = false; $('confirm').hidden = true; };
  $('yes').onclick = () => {
    if (maint) lpc.endMaintenance(); else lpc.endSession();
    $('box').hidden = false; $('confirm').hidden = true;
  };
})();
