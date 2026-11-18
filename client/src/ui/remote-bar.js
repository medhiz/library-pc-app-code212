(function () {
  'use strict';
  window.lpc.on('remote-bar', (b) => {
    const who = b.by || 'Library staff';
    document.getElementById('text').textContent = b.control
      ? `${who} (library staff) can see and control this screen`
      : `${who} (library staff) can see this screen`;
  });
  document.getElementById('stop').onclick = () => window.lpc.remoteStop();
})();
