const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aniverseDesktop', {
  isDesktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  openLibrary: () => ipcRenderer.invoke('library:open'),
  chooseLibrary: () => ipcRenderer.invoke('library:choose'),
  resetLibrary: () => ipcRenderer.invoke('library:reset'),
  scanLibrary: () => ipcRenderer.invoke('library:scan'),
  deleteDownloaded: (payload) => ipcRenderer.invoke('library:delete', payload),
  reveal: (filePath) => ipcRenderer.invoke('library:reveal', filePath),
  openFile: (filePath) => ipcRenderer.invoke('library:open-file', filePath),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  downloadStart: (task) => ipcRenderer.invoke('download:start', task),
  downloadCancel: (jobId) => ipcRenderer.invoke('download:cancel', jobId),
  downloadCancelBatch: (taskKey) => ipcRenderer.invoke('download:cancel-batch', taskKey),
  listDownloads: () => ipcRenderer.invoke('download:list'),
  resolvePreview: (opts) => ipcRenderer.invoke('download:resolve-preview', opts),
  onDownloadProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => { try { cb(payload); } catch (e) {} };
    ipcRenderer.on('download:progress', handler);
    return () => ipcRenderer.removeListener('download:progress', handler);
  },
  cloudRequest: (payload) => ipcRenderer.invoke('cloud:request', payload),
  anilistRequest: (payload) => ipcRenderer.invoke('anilist:request', payload),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: (payload) => ipcRenderer.invoke('update:download', payload),
  launchInstaller: (filePath) => ipcRenderer.invoke('update:launch', filePath),
  markVersionSeen: () => ipcRenderer.invoke('update:mark-seen'),
  capture: (name) => ipcRenderer.invoke('debug:capture', name),
  onUpdateProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, payload) => { try { cb(payload); } catch (e) {} };
    ipcRenderer.on('update:progress', handler);
    return () => ipcRenderer.removeListener('update:progress', handler);
  }
});
