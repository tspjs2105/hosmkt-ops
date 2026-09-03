'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getConfig: () => ipcRenderer.invoke('get-config'),
  saveConfig: (patch) => ipcRenderer.invoke('save-config', patch),
  pickServiceKey: () => ipcRenderer.invoke('pick-service-key'),
  addLoginSite: (site) => ipcRenderer.invoke('add-login-site', site),
  removeLoginSite: (id) => ipcRenderer.invoke('remove-login-site', id),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  listMasterTabs: () => ipcRenderer.invoke('list-master-tabs'),
  listHospitals: () => ipcRenderer.invoke('list-hospitals'),
  runNow: (payload) => ipcRenderer.invoke('run-now', payload),
  runQueue: () => ipcRenderer.invoke('run-queue'),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  stopRun: () => ipcRenderer.invoke('stop-run'),
  clearLog: (text) => ipcRenderer.invoke('clear-log', text),
  onLog: (cb) => ipcRenderer.on('log', (_e, line) => cb(line)),
  onLogHistory: (cb) => ipcRenderer.on('log-history', (_e, lines) => cb(lines)),
  onRunState: (cb) => ipcRenderer.on('run-state', (_e, state) => cb(state)),
  onRunSummary: (cb) => ipcRenderer.on('run-summary', (_e, s) => cb(s)),
});
