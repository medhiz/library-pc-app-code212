'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['state', 'timer', 'notice', 'staff', 'config', 'consent', 'remote-bar'];

contextBridge.exposeInMainWorld('lpc', {
  on(channel, cb) {
    if (!CHANNELS.includes(channel)) throw new Error(`unknown channel ${channel}`);
    ipcRenderer.on(channel, (_e, data) => cb(data));
  },
  confirmCode: (code) => ipcRenderer.invoke('confirm-code', code),
  endSession: () => ipcRenderer.invoke('end-session'),
  extendSession: () => ipcRenderer.invoke('extend-session'),
  dismissNotice: () => ipcRenderer.invoke('dismiss-notice'),
  setTimerCollapsed: (c) => ipcRenderer.invoke('timer-size', !!c),
  staffUnlock: (password, minutes) => ipcRenderer.invoke('staff-unlock', password, minutes),
  adminSwitch: (password) => ipcRenderer.invoke('admin-switch', password),
  resetSetup: (password) => ipcRenderer.invoke('reset-setup', password),
  guestStart: (name) => ipcRenderer.invoke('guest-start', name),
  endMaintenance: () => ipcRenderer.invoke('end-maintenance'),
  remoteConsent: (allow) => ipcRenderer.invoke('remote-consent', !!allow),
  remoteStop: () => ipcRenderer.invoke('remote-stop'),
});
