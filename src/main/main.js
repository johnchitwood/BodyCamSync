'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setName('BodyCamSync');

const store = require('./store');
const analyzer = require('./analyze');
const media = require('./media');
const compact = require('./compact');
const jobs = require('./jobs');
const transcribe = require('./transcribe');
const speakers = require('./speakers');
const review = require('./review');
const updater = require('./updater');
const casework = require('./casework');
const exhibits = require('./exhibits');
const verify = require('./verify');
const docs = require('./docs');
const search = require('./search');

let win = null;
const DEBUG = !!process.env.BCS_DEBUG;

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const IS_MAC = process.platform === 'darwin';
// Windows/Linux draw the system window buttons over the right end of our title bar. That title bar is
// always paper on these systems, with near-black button symbols, so the buttons never land on navy.
// (Recolouring the buttons at runtime with setTitleBarOverlay is unreliable on Windows: the symbols
// could stay dark on the navy bar until hovered, which made minimize and maximize invisible.)
const PAPER = { color: '#f6f7f5', symbolColor: '#0b1118', height: 44 };

function createWindow() {
  win = new BrowserWindow({
    width: 1520,
    height: 920,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    backgroundColor: '#0d0e10',
    ...(IS_MAC
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 17 } }
      // Windows/Linux: our own title bar, with the system window buttons drawn over its right end
      : { titleBarStyle: 'hidden', titleBarOverlay: PAPER, autoHideMenuBar: true }),
    title: 'BodyCamSync',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: [`--bcs-platform=${process.platform}`, `--bcs-debug=${DEBUG ? 1 : 0}`, `--bcs-autotest=${process.env.BCS_AUTOTEST || ''}`],
    },
  });
  win.once('ready-to-show', () => win.show());
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  if (DEBUG && process.env.BCS_AUTOTEST) {
    win.webContents.once('did-finish-load', () => {
      const code = fs.readFileSync(process.env.BCS_AUTOTEST, 'utf8');
      win.webContents.executeJavaScript(code).catch((e) => { console.error('AUTOTEST ERROR', e); app.exit(1); });
    });
  }
  if (process.env.BCS_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

const REPO_URL = 'https://github.com/johnchitwood/BodyCamSync';

// File and Help are shared by the application menu (macOS menu bar, keyboard shortcuts everywhere)
// and the File / Help buttons drawn in our own title bar on Windows and Linux.
function fileItems(withRecents) {
  // Listing recent cases measures their folders on disk, so it is only built when the menu is opened.
  const recents = withRecents ? store.recents().filter((r) => r.exists).slice(0, 10) : [];
  return [
    { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: () => send('menu:open') },
    { label: 'Open Files…', accelerator: 'CmdOrCtrl+Shift+O', click: () => send('menu:openFiles') },
    ...(withRecents ? [{ label: 'Open Recent', submenu: recents.length
      ? recents.map((r) => ({ label: r.name.replace(/&/g, '&&'), click: () => send('menu:openRecent', r.selection || r.folder) }))
      : [{ label: 'No recent cases', enabled: false }] }] : []),
    { type: 'separator' },
    { label: 'Search All Cases…', accelerator: 'CmdOrCtrl+Shift+F', click: () => send('menu:searchAll') },
    { type: 'separator' }, IS_MAC ? { role: 'close' } : { role: 'quit', label: 'Exit', accelerator: 'Alt+F4' },
  ];
}
function showAbout() {
  const v = process.versions;
  dialog.showMessageBox(win, {
    type: 'info', title: 'About BodyCamSync', buttons: ['OK'],
    message: `BodyCamSync ${app.getVersion()}`,
    detail: `Synchronized multi-camera video review.\n\nElectron ${v.electron} · Chromium ${v.chrome} · Node ${v.node}\n${process.platform} ${process.arch}`,
  });
}
function helpItems() {
  return [
    { label: 'Check for Updates…', click: () => updater.check(true) },
    { label: 'Download the Latest Version', click: () => shell.openExternal(`${REPO_URL}/releases`) },
    { label: 'Report a Problem', click: () => shell.openExternal(`${REPO_URL}/issues/new`) },
    ...(IS_MAC ? [] : [{ type: 'separator' }, { label: 'About BodyCamSync', click: showAbout }]),
  ];
}

function buildMenu() {
  const template = [
    ...(IS_MAC ? [{ label: 'BodyCamSync', submenu: [{ label: 'About BodyCamSync', click: showAbout }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'File', submenu: fileItems() },
    { label: 'Edit', submenu: [{ role: 'copy' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { type: 'separator' }, { role: 'toggleDevTools' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, ...(IS_MAC ? [{ role: 'zoom' }] : [])] },
    { role: 'help', label: 'Help', submenu: helpItems() },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  store.init(app.getPath('userData'));
  buildMenu();
  createWindow();
  updater.init(() => win);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('window-all-closed', () => { jobs.cancelProxies(); jobs.cancelHash(); verify.cancel(); exhibits.cancel(); app.quit(); });

// ---------- IPC ----------
ipcMain.handle('dialog:openFolder', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose a folder of videos', properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('recents:list', () => store.recents().map((r) => ({ ...r, shrinkBytes: compact.estimate(r.id) })));
ipcMain.handle('compact:start', (_e, ids) => {
  const valid = (Array.isArray(ids) ? ids : []).filter((id) => /^[a-f0-9]{8,16}$/.test(String(id)));
  compact.compactAll(valid, (m) => send('compact:progress', m));
  return true;
});
ipcMain.handle('compact:cancel', () => { compact.cancel(); return true; });

ipcMain.handle('dialog:openFiles', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose video files',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Video', extensions: ['mp4', 'm4v', 'mov', 'mkv', 'avi', 'mts', 'm2ts', 'wmv', 'webm'] }, { name: 'All files', extensions: ['*'] }],
  });
  return r.canceled ? null : r.filePaths;
});

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

// `target` is a folder path, a single file path, or a list of files/folders.
ipcMain.handle('project:open', async (_e, target, opts = {}) => {
  try {
    const list = Array.isArray(target) ? target : [target];
    let folder, files = null;
    if (list.length === 1 && isDir(list[0])) folder = list[0];
    else {
      files = media.expandPaths(list);
      if (!files.length) throw new Error('No video files found in the selection.');
      folder = media.commonDir(files);
    }
    const project = await analyzer.analyze(folder, { emit: (m) => send('analysis:progress', m), force: !!opts.force, files });
    return { ok: true, project: analyzer.decorate(project) };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// Remove files the app made on this computer. Never touches originals, transcripts, speaker data or edits.
ipcMain.handle('cache:clear', (_e, id, kinds = {}) => {
  if (!/^[a-f0-9]{8,16}$/.test(String(id))) return false;
  const d = store.dir(id);
  if (kinds.proxies) fs.rmSync(path.join(d, 'proxies'), { recursive: true, force: true });
  if (kinds.audio) fs.rmSync(path.join(d, 'audio'), { recursive: true, force: true });
  return true;
});
ipcMain.handle('project:get', (_e, id) => { const p = store.load(id); return p ? analyzer.decorate(p) : null; });
ipcMain.handle('project:setNudge', (_e, id, groupId, seconds) => {
  const p = store.load(id); if (!p) return false;
  p.nudges = p.nudges || {};
  if (!seconds) delete p.nudges[groupId]; else p.nudges[groupId] = seconds;
  store.save(id, p); return true;
});
ipcMain.handle('project:setPrefs', (_e, id, prefs) => {
  const p = store.load(id); if (!p) return false;
  p.prefs = prefs; store.save(id, p); return true;
});
ipcMain.handle('proxy:build', (_e, id, groupId, angle) => { jobs.buildProxy(id, groupId, angle, (m) => send('proxy:progress', m)); return true; });
ipcMain.handle('proxy:cancel', () => { jobs.cancelProxies(); return true; });
ipcMain.handle('proxy:remove', (_e, id) => { jobs.removeProxies(id); return true; });
ipcMain.handle('disk:free', () => ({ free: jobs.freeBytes() }));
ipcMain.handle('hash:start', (_e, id) => {
  verify.seed(id); // keep the first fingerprint of every file, even if the file has changed since
  jobs.hashFiles(id, (m) => { if (m.state === 'finished') verify.seed(id); send('hash:progress', m); });
  return true;
});
ipcMain.handle('hash:cancel', () => { jobs.cancelHash(); return true; });
ipcMain.handle('transcript:status', () => transcribe.status());
ipcMain.handle('transcript:get', (_e, id) => transcribe.getTranscripts(id));
ipcMain.handle('transcript:start', (_e, id) => { transcribe.transcribeProject(id, (m) => send('transcript:progress', m)); return true; });
ipcMain.handle('transcript:cancel', () => { transcribe.cancel(); return true; });
ipcMain.handle('transcript:downloadModel', () => { transcribe.downloadModels((m) => send('transcript:model', m)); return true; });
ipcMain.handle('review:get', (_e, id) => review.load(id));
ipcMain.handle('review:save', (_e, id, data) => review.save(id, data));
ipcMain.handle('speakers:status', () => speakers.status());
ipcMain.handle('speakers:get', (_e, id) => speakers.getSpeakers(id));
ipcMain.handle('speakers:start', (_e, id) => { speakers.diarizeProject(id, (m) => send('speakers:progress', m)); return true; });
ipcMain.handle('speakers:cancel', () => { speakers.cancel(); return true; });
ipcMain.handle('speakers:downloadModels', () => { speakers.downloadModels((m) => send('speakers:model', m)); return true; });
ipcMain.handle('transcript:export', async (_e, suggested, text) => {
  const r = await dialog.showSaveDialog(win, { title: 'Export transcript', defaultPath: path.join(app.getPath('documents'), suggested), filters: [{ name: 'Text', extensions: ['txt'] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, text, 'utf8');
  return r.filePath;
});
// ---------- case work: notes, time of day, languages ----------
const okId = (id) => /^[a-f0-9]{8,16}$/.test(String(id));
ipcMain.handle('casework:get', (_e, id) => (okId(id) ? casework.load(id) : null));
ipcMain.handle('casework:set', (_e, id, part, value) => okId(id) && casework.setPart(id, part, value));
ipcMain.handle('search:all', (_e, q) => search.searchAll(q));

// ---------- fingerprint re-check ----------
ipcMain.handle('verify:start', (_e, id) => (okId(id) ? verify.check(id, (m) => send('verify:progress', m)) : null));
ipcMain.handle('verify:cancel', () => { verify.cancel(); return true; });

// ---------- exhibits and Word documents ----------
const safeName = (s) => String(s || 'Export').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '').slice(0, 150);
let exportDir = null; // exports go back to the last folder used
async function askSave(title, suggested, name, ext) {
  const r = await dialog.showSaveDialog(win, { title, defaultPath: path.join(exportDir || app.getPath('documents'), safeName(suggested)), filters: [{ name, extensions: [ext] }] });
  if (r.canceled || !r.filePath) return null;
  exportDir = path.dirname(r.filePath);
  return path.extname(r.filePath).toLowerCase() === '.' + ext ? r.filePath : r.filePath + '.' + ext;
}
const attempt = async (fn) => { try { return await fn(); } catch (e) { return { error: e.message === 'cancelled' ? 'cancelled' : String((e && e.message) || e) }; } };
ipcMain.handle('exhibit:dims', (_e, id, camId, angle) => attempt(() => exhibits.dimsFor(id, camId, angle)));
// Ask where to save first (only when needed), then make the exhibit. `ext` is the source's own type for an unaltered copy.
ipcMain.handle('exhibit:save', async (_e, id, kind, suggested, ext) => attempt(async () => {
  if (!okId(id) || !/^[a-z0-9]{2,5}$/.test(String(ext))) return null;
  const dest = DEBUG && process.env.BCS_SAVE_DIR ? path.join(process.env.BCS_SAVE_DIR, safeName(suggested)) : await askSave(kind === 'clip' ? 'Save clip' : 'Save still image', suggested, kind === 'clip' ? 'Video' : 'PNG image', ext);
  if (!dest) return null;
  const bad = exhibits.badDestination(store.load(id), dest, kind === 'clip');
  if (bad) throw new Error(bad);
  return { dest };
}));
ipcMain.handle('exhibit:clip', (_e, id, dest, opts) => attempt(() => exhibits.clip(id, dest, opts, (m) => send('exhibit:progress', m), app.getVersion())));
ipcMain.handle('exhibit:still', (_e, id, dest, opts) => attempt(() => exhibits.still(id, dest, opts, app.getVersion())));
ipcMain.handle('exhibit:cancel', () => { exhibits.cancel(); return true; });
ipcMain.handle('doc:save', (_e, suggested, model) => attempt(async () => {
  const dest = DEBUG && process.env.BCS_SAVE_DIR ? path.join(process.env.BCS_SAVE_DIR, safeName(suggested)) : await askSave('Save Word document', suggested, 'Word document', 'docx');
  if (!dest) return null;
  fs.writeFileSync(dest, await docs.build(model));
  return { file: dest };
}));

// Kept for older renderers; the window buttons now keep one fixed, high-contrast colour.
ipcMain.handle('ui:chrome', () => true);
// Windows/Linux: the File and Help buttons in our title bar open these menus just below themselves.
ipcMain.handle('menu:popup', (_e, name, x, y) => {
  const items = name === 'help' ? helpItems() : name === 'file' ? fileItems(true) : null;
  if (!items || !win) return false;
  Menu.buildFromTemplate(items).popup({ window: win, x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) });
  return true;
});
ipcMain.handle('shell:reveal', (_e, p) => { shell.showItemInFolder(p); return true; });

// ---------- debug / automation (only with BCS_DEBUG=1) ----------
if (DEBUG) {
  ipcMain.handle('debug:capture', async (_e, file) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(file, img.toPNG());
    return file;
  });
  ipcMain.handle('debug:write', (_e, file, text) => { fs.writeFileSync(file, text); return true; });
  ipcMain.handle('debug:readB64', (_e, file) => fs.readFileSync(file).toString('base64'));
  ipcMain.handle('debug:quit', () => { app.quit(); return true; });
  ipcMain.handle('debug:resize', (_e, w, h) => { win.setSize(w, h); return true; });
}
