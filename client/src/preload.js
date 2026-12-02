'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['state', 'timer', 'notice', 'staff', 'config', 'consent', 'remote-bar', 'elevation-decision'];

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
  // V1 Verification & Elevation
  openVerify: () => ipcRenderer.invoke('open-verify'),
  closeVerify: () => ipcRenderer.invoke('close-verify'),
  pickInstaller: () => ipcRenderer.invoke('pick-installer'),
  fileInfo: (filePath) => ipcRenderer.invoke('file-info', filePath),
  listDevApps: () => ipcRenderer.invoke('list-dev-apps'),
  launchDevApp: (filePath) => ipcRenderer.invoke('launch-dev-app', filePath),
  requestElevation: (payload) => ipcRenderer.invoke('request-elevation', payload),
  verifyStaffCode: (payload) => ipcRenderer.invoke('verify-staff-code', payload),
  verifyWindows: (payload) => ipcRenderer.invoke('verify-windows', payload),
});
