// SplatSweep - the small, fixed set of functions the page may call.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('ss', {
  openDialog: () => ipcRenderer.invoke('open-dialog'),
  openText: (opts) => ipcRenderer.invoke('open-text', opts || {}),
  allowPath: (p) => ipcRenderer.invoke('allow-path', p),
  pathForFile: (file) => { try { return webUtils.getPathForFile(file); } catch (e) { return ''; } },
  saveDialog: (opts) => ipcRenderer.invoke('save-dialog', opts),
  writeBegin: (p) => ipcRenderer.invoke('write-begin', p),
  writeChunk: (id, data) => ipcRenderer.invoke('write-chunk', id, data),
  writeEnd: (id, abort) => ipcRenderer.invoke('write-end', id, abort),
  writeText: (p, text) => ipcRenderer.invoke('write-text', p, text),
  confirm: (opts) => ipcRenderer.invoke('confirm', opts),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  setTitle: (t) => ipcRenderer.invoke('set-title', t),
  onMenu: (fn) => ipcRenderer.on('menu', (_e, cmd, arg) => fn(cmd, arg))
});
