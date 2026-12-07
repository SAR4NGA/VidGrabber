// CommonJS preload: exposes a narrow, typed bridge to the renderer.
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const handler = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

contextBridge.exposeInMainWorld('grabber', {
  probe: (url, headers) => ipcRenderer.invoke('probe', { url, headers }),
  variants: (url, headers) =>
    ipcRenderer.invoke('variants', { url, headers }),
  scrape: (url, headers) => ipcRenderer.invoke('scrape', { url, headers }),
  chooseSave: (name) => ipcRenderer.invoke('choose-save', name),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  copy: (text) => ipcRenderer.invoke('copy', text),
  download: (job) => ipcRenderer.invoke('download', job),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),

  browse: (url) => ipcRenderer.invoke('browse', url),
  back: () => ipcRenderer.invoke('back'),
  forward: () => ipcRenderer.invoke('forward'),
  reload: () => ipcRenderer.invoke('reload'),
  currentUrl: () => ipcRenderer.invoke('current-url'),

  onCandidate: (callback) => subscribe('capture:candidate', callback),
  onProgress: (callback) => subscribe('download:progress', callback),
  onQueued: (callback) => subscribe('download:queued', callback),
  onNavigate: (callback) => subscribe('browse:url', callback),
  onNavigateError: (callback) => subscribe('browse:error', callback),

  ready: (info) => ipcRenderer.send('smoke-ready', info),
});
