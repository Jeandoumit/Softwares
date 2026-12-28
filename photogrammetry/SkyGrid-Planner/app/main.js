// SkyGrid Planner - Electron main process.
const { app, BrowserWindow, ipcMain, dialog, Menu, net, shell } = require('electron');
const path = require('path');
const fs = require('fs');

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640,
    title: 'SkyGrid Planner',
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    backgroundColor: '#f4f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Keep the app on its own page: links open in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file://')) e.preventDefault(); });
  if (process.env.SKYGRID_SHOT) {
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      try { await win.webContents.executeJavaScript(process.env.SKYGRID_SCRIPT || '0'); } catch (e) { console.error('script', e); }
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.SKYGRID_SHOT, img.toPNG());
        app.quit();
      }, Number(process.env.SKYGRID_WAIT || 2500));
    }, 800));
  }
}

const menu = Menu.buildFromTemplate([
  { label: 'File', submenu: [
    { label: 'New area mission', accelerator: 'CmdOrCtrl+N', click: () => win.webContents.send('menu', 'new-area') },
    { label: 'Import KML / KMZ / workspace…', accelerator: 'CmdOrCtrl+O', click: () => win.webContents.send('menu', 'import') },
    { type: 'separator' },
    { label: 'Save workspace file…', accelerator: 'CmdOrCtrl+S', click: () => win.webContents.send('menu', 'save-workspace') },
    { label: 'Export DJI KMZ…', accelerator: 'CmdOrCtrl+E', click: () => win.webContents.send('menu', 'export-dji') },
    { type: 'separator' },
    { role: 'quit' }
  ] },
  { label: 'Edit', submenu: [
    { label: 'Undo map edit', accelerator: 'CmdOrCtrl+Z', click: () => win.webContents.send('menu', 'undo') },
    { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }
  ] },
  { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
  { label: 'Help', submenu: [{ label: 'How to use SkyGrid Planner', accelerator: 'F1', click: () => win.webContents.send('menu', 'help') }] }
]);

ipcMain.handle('save-file', async (_e, { defaultName, filters, data }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: defaultName, filters });
  if (r.canceled || !r.filePath) return { canceled: true };
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  fs.writeFileSync(r.filePath, buf);
  return { canceled: false, path: r.filePath };
});

ipcMain.handle('confirm', async (_e, { message, detail, buttons }) => {
  const r = await dialog.showMessageBox(win, { type: 'question', message, detail, buttons: buttons || ['OK', 'Cancel'], defaultId: 0, cancelId: (buttons || ['OK', 'Cancel']).length - 1, noLink: true });
  return r.response;
});

// Ground heights from the Open-Meteo elevation service (Copernicus DEM, about 90 m grid).
ipcMain.handle('elevation', async (_e, points) => {
  const out = new Array(points.length);
  for (let i = 0; i < points.length; i += 100) {
    const chunk = points.slice(i, i + 100);
    const lat = chunk.map((p) => p[0].toFixed(5)).join(',');
    const lon = chunk.map((p) => p[1].toFixed(5)).join(',');
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`;
    let ok = false, lastErr = '';
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      try {
        const res = await net.fetch(url);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const j = await res.json();
        if (!Array.isArray(j.elevation) || j.elevation.length !== chunk.length) throw new Error('Unexpected answer');
        j.elevation.forEach((v, k) => { out[i + k] = v; });
        ok = true;
      } catch (err) { lastErr = String(err.message || err); await new Promise((r) => setTimeout(r, 600 * (attempt + 1))); }
    }
    if (!ok) return { ok: false, error: lastErr };
    await new Promise((r) => setTimeout(r, 120));
  }
  return { ok: true, elevations: out };
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(menu);
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
