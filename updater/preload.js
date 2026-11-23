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
  openLogFolder: () => ipcRenderer.invoke('open-log-folder'),
  onLog: (cb) => ipcRenderer.on('log', (_e, line) => cb(line)),
  onLogHistory: (cb) => ipcRenderer.on('log-history', (_e, lines) => cb(lines)),
  onRunState: (cb) => ipcRenderer.on('run-state', (_e, state) => cb(state)),
  onRunSummary: (cb) => ipcRenderer.on('run-summary', (_e, s) => cb(s)),

  // 2.0.0: DB 연동(테스트 단계). 토큰 원문은 여기서 나가기만 하고 절대 돌아오지 않는다.
  ingestStatus: () => ipcRenderer.invoke('ingest-status'),
  ingestSetToken: (token) => ipcRenderer.invoke('ingest-set-token', token),
  ingestClearToken: () => ipcRenderer.invoke('ingest-clear-token'),
  ingestRefreshJobs: () => ipcRenderer.invoke('ingest-refresh-jobs'),
  ingestFlush: () => ipcRenderer.invoke('ingest-flush'),
  ingestReleaseHold: (codes) => ipcRenderer.invoke('ingest-release-hold', codes),
  ingestHolds: () => ipcRenderer.invoke('ingest-holds'),
  ingestOpenFolder: () => ipcRenderer.invoke('ingest-open-folder'),
  onIngestState: (cb) => ipcRenderer.on('ingest-state', (_e, st) => cb(st)),
});
