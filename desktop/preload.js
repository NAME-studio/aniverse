const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aniverseDesktop', {
  isDesktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  openLibrary: () => ipcRenderer.invoke('library:open'),
  chooseLibrary: () => ipcRenderer.invoke('library:choose'),
  resetLibrary: () => ipcRenderer.invoke('library:reset'),
  scanLibrary: () => ipcRenderer.invoke('library:scan'),
  reveal: (filePath) => ipcRenderer.invoke('library:reveal', filePath),
  openFile: (filePath) => ipcRenderer.invoke('library:open-file', filePath),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  downloadStart: (task) => ipcRenderer.invoke('download:start', task),
  downloadCancel: (jobId) => ipcRenderer.invoke('download:cancel', jobId),
  resolvePreview: (opts) => ipcRenderer.invoke('download:resolve-preview', opts),
  onDownloadProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => { try { cb(payload); } catch (e) {} };
    ipcRenderer.on('download:progress', handler);
    return () => ipcRenderer.removeListener('download:progress', handler);
  }
});
