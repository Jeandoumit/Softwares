const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktop', {
  saveFile: (defaultName, filters, data) => ipcRenderer.invoke('save-file', { defaultName, filters, data }),
  confirm: (message, detail, buttons) => ipcRenderer.invoke('confirm', { message, detail, buttons }),
  elevation: (points) => ipcRenderer.invoke('elevation', points),
  onMenu: (fn) => ipcRenderer.on('menu', (_e, cmd) => fn(cmd))
});
