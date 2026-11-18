(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let left = 30; let timer = null;
  window.lpc.on('consent', (c) => {
    const who = c.by ? `${c.by} from the library staff` : 'Library staff';
    if (c.kind === 'control') {
      $('title').textContent = 'Library staff would like to control this computer';
      $('text').textContent = `${who} would like to use the mouse and keyboard of this computer to help you. You will see everything they do.`;
    } else {
      $('title').textContent = 'Library staff would like to see your screen';
      $('text').textContent = `${who} would like to see what is on this screen to help you.`;
    }
    left = c.seconds || 30;
    $('secs').textContent = left;
    clearInterval(timer);
    timer = setInterval(() => { left = Math.max(0, left - 1); $('secs').textContent = left; }, 1000);
    $('no').focus();
  });
  $('yes').onclick = () => window.lpc.remoteConsent(true);
  $('no').onclick = () => window.lpc.remoteConsent(false);
})();
