(function () {
  'use strict';
  window.lpc.on('notice', (n) => {
    document.getElementById('title').textContent = n.title;
    document.getElementById('text').textContent = n.text;
    document.body.className = n.level || '';
  });
  document.getElementById('ok').onclick = () => window.lpc.dismissNotice();
})();
