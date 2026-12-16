const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aniverseDesktop', {
  isDesktop: true,
  info: () => ipcRenderer.invoke('app:info'),
  openLibrary: () => ipcRenderer.invoke('library:open'),
  chooseLibrary: () => ipcRenderer.invoke('library:choose'),
  resetLibrary: () => ipcRenderer.invoke('library:reset'),
  scanLibrary: () => ipcRenderer.invoke('library:scan'),
  reveal: (filePath) => ipcRenderer.invoke('library:reveal', filePath),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url)
});
