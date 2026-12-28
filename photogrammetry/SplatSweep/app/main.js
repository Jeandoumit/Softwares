// SplatSweep - Electron main process: window, menus, file access.
const { app, BrowserWindow, ipcMain, dialog, Menu, shell, protocol, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');

const RENDERER = path.join(__dirname, 'renderer');
const allowed = new Set(); // files the user picked or dropped
const writers = new Map();
let win;
let pendingOpen = null;

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function registerProtocol() {
  protocol.handle('app', async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/__file') {
      const p = url.searchParams.get('p');
      if (!p || !allowed.has(path.resolve(p))) return new Response('Not allowed', { status: 403 });
      const st = await fs.promises.stat(p);
      return new Response(Readable.toWeb(fs.createReadStream(p, { highWaterMark: 8 << 20 })), { headers: { 'content-length': String(st.size), 'content-type': 'application/octet-stream' } });
    }
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const full = path.normalize(path.join(RENDERER, rel));
    if (!full.startsWith(RENDERER)) return new Response('Not found', { status: 404 });
    try {
      const data = await fs.promises.readFile(full);
      return new Response(data, { headers: { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' } });
    } catch (e) { return new Response('Not found', { status: 404 }); }
  });
}

function send(cmd, arg) { if (win) win.webContents.send('menu', cmd, arg); }

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1000, minHeight: 640,
    title: 'SplatSweep',
    icon: path.join(RENDERER, 'icon.png'),
    backgroundColor: '#15181d',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: false }
  });
  win.loadURL('app://bundle/index.html');
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://bundle/')) e.preventDefault(); });
  win.on('close', async (e) => {
    if (win.__forceClose) return;
    e.preventDefault();
    let dirty = false;
    try { dirty = await win.webContents.executeJavaScript('window.__ssDirty ? window.__ssDirty() : false'); } catch (_) { }
    if (dirty) {
      const r = await dialog.showMessageBox(win, { type: 'question', message: 'Quit without saving?', detail: 'Your cleaning changes have not been saved.', buttons: ['Quit', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true });
      if (r.response !== 0) return;
    }
    win.__forceClose = true; win.close();
  });
  win.webContents.once('did-finish-load', () => { if (pendingOpen) { openPath(pendingOpen); pendingOpen = null; } });
  if (process.env.SS_TEST_SCRIPT && !app.isPackaged) runTestScript();
}

function openPath(p) {
  const full = path.resolve(p);
  allowed.add(full);
  let size = 0; try { size = fs.statSync(full).size; } catch (_) { }
  send('open-path', { path: full, name: path.basename(full), size });
}

// Test hook: runs a script of renderer commands and writes screenshots (used only for automated checks).
function runTestScript() {
  const steps = JSON.parse(fs.readFileSync(process.env.SS_TEST_SCRIPT, 'utf8'));
  win.webContents.on('console-message', (_e, level, message) => console.log('[page]', message));
  win.webContents.once('did-finish-load', async () => {
    for (const st of steps) {
      try {
        if (st.open) { openPath(st.open); }
        if (st.js) { const r = await win.webContents.executeJavaScript(st.js); if (r !== undefined) console.log('[js]', JSON.stringify(r)); }
        if (st.wait) await new Promise((r) => setTimeout(r, st.wait));
        if (st.until) { const t0 = Date.now(); while (Date.now() - t0 < (st.timeout || 60000)) { if (await win.webContents.executeJavaScript(st.until)) break; await new Promise((r) => setTimeout(r, 200)); } }
        if (st.shot) { const img = await win.webContents.capturePage(); fs.writeFileSync(st.shot, img.toPNG()); console.log('[shot]', st.shot); }
      } catch (e) { console.error('[step error]', e.message); }
    }
    win.__forceClose = true; app.quit();
  });
}

const menuTemplate = [
  { label: 'File', submenu: [
    { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => send('open') },
    { type: 'separator' },
    { label: 'Save cleaned splats', accelerator: 'CmdOrCtrl+S', click: () => send('save') },
    { label: 'Save cleaned splats as…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('save-as') },
    { type: 'separator' },
    { label: 'Export point cloud…', click: () => send('export-points') },
    { label: 'Export orthoimage…', click: () => send('export-ortho') },
    { label: 'Export 3D mesh…', click: () => send('export-mesh') },
    { label: 'Save screenshot…', click: () => send('screenshot') },
    { type: 'separator' },
    { label: 'Import control points (GCPs)…', click: () => send('gcp-import') },
    { label: 'Save control points…', click: () => send('gcp-save') },
    { type: 'separator' },
    { role: 'quit' }
  ] },
  { label: 'Edit', submenu: [
    { label: 'Undo', accelerator: 'CmdOrCtrl+Z', click: () => send('undo') },
    { label: 'Redo', accelerator: 'CmdOrCtrl+Y', click: () => send('redo') },
    { type: 'separator' },
    { label: 'Select all', accelerator: 'CmdOrCtrl+A', click: () => send('select-all') },
    { label: 'Select none', accelerator: 'CmdOrCtrl+Shift+A', click: () => send('select-none') },
    { label: 'Invert selection', accelerator: 'CmdOrCtrl+I', click: () => send('invert') },
    { type: 'separator' },
    { label: 'Delete selected', accelerator: 'Delete', registerAccelerator: false, click: () => send('delete') },
    { label: 'Hide selected', accelerator: 'H', registerAccelerator: false, click: () => send('hide') },
    { label: 'Show hidden', accelerator: 'Shift+H', registerAccelerator: false, click: () => send('unhide') },
    { label: 'Restore all deleted', click: () => send('restore') },
    { type: 'separator' }, { role: 'copy' }, { role: 'paste' }
  ] },
  { label: 'View', submenu: [
    { label: 'Reset view', accelerator: 'Home', registerAccelerator: false, click: () => send('reset-view') },
    { label: 'Frame selection', accelerator: 'F', registerAccelerator: false, click: () => send('frame') },
    { label: 'Top view', accelerator: 'T', registerAccelerator: false, click: () => send('top-view') },
    { label: 'Show splat centres', accelerator: 'C', registerAccelerator: false, click: () => send('toggle-centres') },
    { type: 'separator' }, { role: 'togglefullscreen' }, { role: 'toggleDevTools' }
  ] },
  { label: 'Help', submenu: [{ label: 'Keys and mouse', accelerator: 'F1', click: () => send('help') }, { label: 'About SplatSweep', click: () => send('about') }] }
];

ipcMain.handle('open-dialog', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Gaussian splats and point clouds', extensions: ['ply', 'splat'] }, { name: 'All files', extensions: ['*'] }] });
  if (r.canceled || !r.filePaths.length) return null;
  const p = path.resolve(r.filePaths[0]); allowed.add(p);
  return { path: p, name: path.basename(p), size: fs.statSync(p).size };
});
ipcMain.handle('open-text', async (_e, { title, filters }) => {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openFile'], filters: filters || [{ name: 'Text', extensions: ['csv', 'txt'] }, { name: 'All files', extensions: ['*'] }] });
  if (r.canceled || !r.filePaths.length) return null;
  const st = await fs.promises.stat(r.filePaths[0]);
  if (st.size > 20 * 1024 * 1024) throw new Error('That file is too large for a control point list.');
  return { name: path.basename(r.filePaths[0]), text: await fs.promises.readFile(r.filePaths[0], 'utf8') };
});
ipcMain.handle('allow-path', async (_e, p) => {
  const full = path.resolve(p);
  if (!fs.existsSync(full)) return null;
  allowed.add(full);
  return { path: full, name: path.basename(full), size: fs.statSync(full).size };
});
ipcMain.handle('save-dialog', async (_e, { defaultPath, filters }) => {
  const r = await dialog.showSaveDialog(win, { defaultPath, filters });
  return r.canceled ? null : r.filePath;
});
// Chunked writing, so large files never need one huge message.
ipcMain.handle('write-begin', async (_e, p) => {
  const id = Math.random().toString(36).slice(2);
  const tmp = p + '.part';
  writers.set(id, { fd: await fs.promises.open(tmp, 'w'), tmp, final: p });
  return id;
});
ipcMain.handle('write-chunk', async (_e, id, data) => { const w = writers.get(id); await w.fd.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength)); return true; });
ipcMain.handle('write-end', async (_e, id, abort) => {
  const w = writers.get(id); writers.delete(id);
  await w.fd.close();
  if (abort) { await fs.promises.rm(w.tmp, { force: true }); return false; }
  await fs.promises.rename(w.tmp, w.final);
  return true;
});
ipcMain.handle('write-text', async (_e, p, text) => { await fs.promises.writeFile(p, text, 'utf8'); return true; });
ipcMain.handle('confirm', async (_e, { message, detail, buttons }) => {
  const b = buttons || ['OK', 'Cancel'];
  const r = await dialog.showMessageBox(win, { type: 'question', message, detail, buttons: b, defaultId: 0, cancelId: b.length - 1, noLink: true });
  return r.response;
});
ipcMain.handle('show-in-folder', async (_e, p) => { shell.showItemInFolder(p); });
ipcMain.handle('set-title', async (_e, t) => { if (win) win.setTitle(t); });

const gotLock = (process.env.SS_TEST_SCRIPT && !app.isPackaged) ? true : app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', (_e, argv) => {
    const f = argv.slice(1).find((a) => /\.(ply|splat)$/i.test(a));
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); if (f) openPath(f); }
  });
  app.whenReady().then(() => {
    registerProtocol();
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate));
    const f = process.argv.slice(1).find((a) => /\.(ply|splat)$/i.test(a));
    if (f && fs.existsSync(f)) pendingOpen = f;
    createWindow();
  });
  app.on('window-all-closed', () => app.quit());
}
