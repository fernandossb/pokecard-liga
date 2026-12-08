const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pokecard', {
  importCollection: () => ipcRenderer.invoke('collection:import'),
  start: () => ipcRenderer.invoke('scan:start'),
  restart: () => ipcRenderer.invoke('scan:restart'),
  pause: () => ipcRenderer.invoke('scan:pause'),
  status: () => ipcRenderer.invoke('scan:status'),
  exportResults: () => ipcRenderer.invoke('scan:export'),
  openLigaHome: () => ipcRenderer.invoke('liga:home'),
  setBrowserBounds: bounds => ipcRenderer.send('layout:browser', bounds),
  onProgress: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('scan:progress', listener);
    return () => ipcRenderer.removeListener('scan:progress', listener);
  },
});
