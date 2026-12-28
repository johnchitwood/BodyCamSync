'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const testBuild = require('./testBuild');
app.setName(testBuild.APP_NAME);
// The test version keeps everything in its own folder, beside the installed app's and never inside it.
if (testBuild.IS_TEST) app.setPath('userData', process.env.BCS_USERDATA || path.join(app.getPath('appData'), testBuild.APP_NAME));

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
const relink = require('./relink');
const backup = require('./backup');
const report = require('./report');
const vision = require('./vision');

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
const PAPER = { color: '#ffffff', symbolColor: '#000000', height: 42 }; // 42: the bar's black rule runs on beneath the buttons

function createWindow() {
  win = new BrowserWindow({
    width: 1520,
    height: 920,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    backgroundColor: '#e6e6e6',
    ...(IS_MAC
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 17 } }
      // Windows/Linux: our own title bar, with the system window buttons drawn over its right end
      : { titleBarStyle: 'hidden', titleBarOverlay: PAPER, autoHideMenuBar: true }),
    title: testBuild.APP_NAME,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      additionalArguments: [`--bcs-platform=${process.platform}`, `--bcs-debug=${DEBUG ? 1 : 0}`, `--bcs-test=${testBuild.IS_TEST ? 1 : 0}`, `--bcs-autotest=${process.env.BCS_AUTOTEST || ''}`],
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
    { label: 'Add Videos to This Case…', click: () => send('menu:addVideos') },
    ...(withRecents ? [{ label: 'Open Recent', submenu: recents.length
      ? recents.map((r) => ({ label: r.name.replace(/&/g, '&&'), click: () => send('menu:openRecent', r.selection || r.folder) }))
      : [{ label: 'No recent cases', enabled: false }] }] : []),
    { type: 'separator' },
    { label: 'Search All Cases…', accelerator: 'CmdOrCtrl+Shift+F', click: () => send('menu:searchAll') },
    { label: 'Back Up This Case’s Work…', click: () => send('menu:backup') },
    { label: 'Restore Work from a Backup…', click: () => send('menu:restore') },
    ...(testBuild.IS_TEST ? [{ type: 'separator' }, { label: 'Copy Cases from the Installed App…', click: () => copyInstalledCases(true) }] : []),
    { type: 'separator' }, IS_MAC ? { role: 'close' } : { role: 'quit', label: 'Exit', accelerator: 'Alt+F4' },
  ];
}
// Test version only: bring in copies of the cases saved by the installed app. That app's own files are only read.
const installedData = () => process.env.BCS_INSTALLED_DATA || path.join(app.getPath('appData'), 'BodyCamSync');
let copyingCases = false;
async function copyInstalledCases(asked) {
  if (copyingCases) return;
  copyingCases = true;
  try {
    const from = installedData(), to = app.getPath('userData');
    const n = testBuild.missing(from, to).length;
    const one = n === 1;
    if (!n) { if (asked) await dialog.showMessageBox(win, { type: 'info', title: 'Copy saved cases', buttons: ['OK'], message: 'There are no other saved cases to copy.' }); return; }
    const r = await dialog.showMessageBox(win, {
      type: 'question', title: 'Copy saved cases', buttons: ['Copy', 'Not Now'], defaultId: 0, cancelId: 1, noLink: true,
      message: `Copy ${n} saved case${one ? '' : 's'} from the installed BodyCamSync?`,
      detail: 'Close the installed BodyCamSync first.\n\nThis test version works on its own copy of your transcripts, corrections and names. Nothing in the installed app or your video folders is changed, and work you do here does not go back to the installed app.\n\nYou can also do this later from the File menu.',
    });
    if (r.response !== 0) return;
    const done = await testBuild.copyCases(from, to);
    send('cases:copied');
    await dialog.showMessageBox(win, { type: done.failed.length ? 'warning' : 'info', title: 'Copy saved cases', buttons: ['OK'],
      message: `${done.copied} case${done.copied === 1 ? '' : 's'} copied.${done.failed.length ? ` ${done.failed.length} could not be copied.` : ''}`,
      detail: `The first time you open each one, its sound is prepared again.${done.failed.length ? '\n\n' + done.failed.map((f) => f.error).join('\n') : ''}` });
  } catch (e) { dialog.showErrorBox('Cases were not copied', String((e && e.message) || e)); } finally { copyingCases = false; }
}
function showAbout() {
  const v = process.versions;
  dialog.showMessageBox(win, {
    type: 'info', title: `About ${testBuild.APP_NAME}`, buttons: ['OK'],
    message: `${testBuild.APP_NAME} ${app.getVersion()}`,
    detail: `Synchronized multi-camera video review.\n\nElectron ${v.electron} · Chromium ${v.chrome} · Node ${v.node}\n${process.platform} ${process.arch}`,
  });
}
function helpItems() {
  return [
    { label: 'Keyboard Shortcuts', click: () => send('menu:shortcuts') }, { type: 'separator' },
    testBuild.IS_TEST ? { label: 'Test Version (Does Not Update Itself)', enabled: false } : { label: 'Check for Updates…', click: () => updater.check(true) },
    { label: 'Download the Latest Version', click: () => shell.openExternal(`${REPO_URL}/releases`) },
    { label: 'Report a Problem', click: () => shell.openExternal(`${REPO_URL}/issues/new`) },
    ...(IS_MAC ? [] : [{ type: 'separator' }, { label: 'About BodyCamSync', click: showAbout }]),
  ];
}

function buildMenu() {
  const template = [
    ...(IS_MAC ? [{ label: 'BodyCamSync', submenu: [{ label: 'About BodyCamSync', click: showAbout }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'File', submenu: fileItems() },
    // Without these entries a Mac has no keyboard shortcut for them in any text field.
    { label: 'Edit', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: 'View', submenu: [{ role: 'togglefullscreen' }, { type: 'separator' }, { role: 'toggleDevTools' }] },
    { label: 'Window', submenu: [{ role: 'minimize' }, ...(IS_MAC ? [{ role: 'zoom' }] : [])] },
    { role: 'help', label: 'Help', submenu: helpItems() },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  store.init(app.getPath('userData'));
  require('./staging').sweep(); // temporary copies left by a previous run
  buildMenu();
  createWindow();
  if (!testBuild.IS_TEST) updater.init(() => win);
  else win.webContents.once('did-finish-load', () => { if (!store.ids().length) copyInstalledCases(false); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
app.on('will-quit', () => { stopSpeech(); });
app.on('window-all-closed', () => { jobs.cancelProxies(); jobs.cancelHash(); verify.cancel(); exhibits.cancel(); vision.cancel(); setTimeout(() => { require('./staging').sweep(); app.quit(); }, 300); });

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

ipcMain.handle('dialog:openFiles', async (_e, adding) => {
  const r = await dialog.showOpenDialog(win, {
    title: adding ? 'Choose videos to add to this case' : 'Choose video files',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Video', extensions: ['mp4', 'm4v', 'mov', 'mkv', 'avi', 'mts', 'm2ts', 'wmv', 'webm'] }, { name: 'All files', extensions: ['*'] }],
  });
  return r.canceled ? null : r.filePaths;
});

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };

let openId = null; // the case now on screen

// Transcripts and speaker identification go on for a case that is no longer on screen.
const stopSpeech = (id) => Promise.all([transcribe.cancel(id), speakers.cancel(id)]);
// Once a case's automatic run has ended by itself or was stopped by the user, it doesn't start by itself again.
function endAuto(id, kind) {
  const p = store.load(id);
  if (p && p.autoSpeech && p.autoSpeech[kind]) store.update(id, (q) => { q.autoSpeech = { ...q.autoSpeech, [kind]: false }; });
}
function speechEvents(kind, channel) { return (m) => { if (m.state === 'finished') endAuto(m.projectId, kind); send(channel, m); }; }

// Work still running for a case would hold its files open while they are being moved.
async function stopJobs(id) {
  await stopSpeech(id);
  if (id !== openId) return;
  jobs.cancelProxies(); jobs.cancelHash(); verify.cancel(); exhibits.cancel(); vision.cancel(); listening.cancel();
  await new Promise((r) => setTimeout(r, 600));
}

// The same videos were reviewed before from another place: offer to bring that work here.
// Returns the folder to open (it changes only when both paths lead to the same folder) and any declined case.
async function offerEarlierWork(folder, files) {
  const list = relink.describe(files || media.listVideos(folder));
  const newId = files ? store.idForFiles(files) : store.idFor(folder);
  const found = relink.findEarlierCase(newId, list);
  if (!found) return { folder };
  const old = found.project;
  if (!files && !old.selection && relink.sameFolder(folder, old.folder)) return { folder: old.folder };
  const r = await dialog.showMessageBox(win, {
    type: 'question', title: 'Bring over your earlier work?', buttons: ['Bring it over', 'Start fresh'], defaultId: 0, cancelId: 1, noLink: true,
    message: 'You have worked on these videos before.',
    detail: `${found.matched} of ${found.total} videos in “${old.name}” match by file name and size. That case was at:\n${old.folder}\n\n`
      + (found.folderGone ? 'Bring its transcripts, corrections, speaker names and sync adjustments to this location?' : 'That folder is still there. Copy its transcripts, corrections, speaker names and sync adjustments to this location? The earlier case keeps its own copy, and later changes to one will not appear in the other.')
      + '\n\nYour video files are not changed.',
  });
  if (r.response !== 0) return { folder, notFrom: [found.id] };
  await stopJobs(found.id);
  relink.adopt(found.id, { newId, folder, selection: files, files: list });
  return { folder, adopted: found.id };
}

// One case is prepared at a time. Choosing another one stops the one before it, and waits until it has let go of its files.
let preparing = null; // { ac, ended }
async function prepare(run) {
  const before = preparing, ac = new AbortController();
  let end;
  const mine = preparing = { ac, ended: new Promise((r) => { end = r; }) };
  try {
    if (before) { before.ac.abort(); await before.ended; }
    return await run(ac.signal, (m) => { if (!ac.signal.aborted) send('analysis:progress', m); });
  } catch (err) {
    return ac.signal.aborted ? { ok: false, cancelled: true } : { ok: false, error: String((err && err.message) || err) };
  } finally { if (preparing === mine) preparing = null; end(); }
}
ipcMain.handle('project:cancelOpen', () => { if (preparing) preparing.ac.abort(); return true; });

// `target` is a folder path, a single file path, or a list of files/folders.
ipcMain.handle('project:open', (_e, target, opts = {}) => prepare(async (signal, emit) => {
  const list = Array.isArray(target) ? target : [target];
  let folder, files = null;
  if (list.length === 1 && isDir(list[0])) folder = list[0];
  else {
    files = media.expandPaths(list);
    if (!files.length) throw new Error('No video files found in the selection.');
    folder = media.commonDir(files);
  }
  if (signal.aborted) throw new Error('cancelled');
  // "Re-analyze" replaces the sound files these are reading.
  if (opts.force) await stopSpeech(files ? store.idForFiles(files) : store.idFor(folder));
  const from = opts.force ? { folder } : await offerEarlierWork(folder, files);
  try {
    const project = await analyzer.analyze(from.folder, { emit, force: !!opts.force, files, notFrom: from.notFrom, signal });
    openId = project.id;
    return { ok: true, project: analyzer.decorate(project) };
  } catch (err) {
    if (!signal.aborted) throw err;
    analyzer.discard(from.folder, files);
    return { ok: false, cancelled: true, adopted: from.adopted };
  }
}));

// Add videos, from any folder, to the case on screen. Everything saved for the case stays as it is.
ipcMain.handle('case:add', (_e, id, target) => prepare(async (signal, emit) => {
  const p = /^[a-f0-9]{8,16}$/.test(String(id)) ? store.load(id) : null;
  if (!p) throw new Error('Open a case first.');
  const left = [];
  const picked = relink.describe(media.expandPaths(Array.isArray(target) ? target : [target], left));
  const have = new Set(relink.caseFiles(p).map((f) => `${f.name}|${f.size}`));
  const already = [], add = [];
  for (const f of picked) { const k = `${f.name}|${f.size}`; if (have.has(k)) already.push(f.name); else { have.add(k); add.push(path.resolve(f.path)); } }
  const leftOut = left.map((x) => ({ name: path.basename(x.path), reason: x.reason }));
  if (!add.length) return { ok: true, project: null, already, leftOut };
  const dropNewSound = analyzer.soundGuard(id);
  try {
    const project = await analyzer.analyze(p.folder, { emit, files: p.selection || null, add, signal });
    transcribe.again(id); speakers.again(id); // jobs still running for this case take in the new cameras too
    openId = project.id;
    return { ok: true, project: analyzer.decorate(project), already, leftOut };
  } catch (err) {
    analyzer.discard(p.folder, p.selection || null); dropNewSound();
    throw err;
  }
}));
// Take a video that was added later back out of the case. The file, and any work on it, are kept.
ipcMain.handle('case:removeAdded', (_e, id, file) => /^[a-f0-9]{8,16}$/.test(String(id)) && store.update(id, (p) => { p.added = (p.added || []).filter((x) => x !== file); }));

// Recent list, "Locate…": point a case whose folder is gone at the folder's new place. Returns what to open.
ipcMain.handle('case:locate', async (_e, id) => {
  try {
    const old = /^[a-f0-9]{8,16}$/.test(String(id)) ? store.load(id) : null;
    if (!old) throw new Error('That case could not be read.');
    const r = await dialog.showOpenDialog(win, { title: `Where is “${old.name}” now?`, properties: ['openDirectory'] });
    if (r.canceled) return { ok: true, target: null };
    const picked = r.filePaths[0];
    let files = relink.describe(media.listVideos(picked));
    const m = relink.matchCount(old, files);
    if (!m.matched) throw new Error(`None of the ${m.total} videos in this case are in that folder (matched by file name and size).`);
    let folder = picked, selection = null;
    if (old.selection) { // a hand-picked set stays a hand-picked set
      const added = new Set(old.added || []);
      const sigs = (list) => new Set(list.map((f) => `${f.name}|${f.size}`));
      const want = sigs(relink.caseFiles(old)), first = sigs(relink.caseFiles(old).filter((f) => !added.has(f.path)));
      files = files.filter((f) => want.has(`${f.name}|${f.size}`));
      selection = files.filter((f) => first.has(`${f.name}|${f.size}`)).map((f) => f.path).sort();
      if (!selection.length) throw new Error('None of the videos this case was made from are in that folder.');
      folder = media.commonDir(selection);
    }
    if (m.matched < m.total) {
      const c = await dialog.showMessageBox(win, { type: 'warning', title: 'Some videos are missing', buttons: ['Use this folder', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
        message: `Only ${m.matched} of ${m.total} videos in this case are in that folder.`, detail: 'Work on the missing videos stays stored but will not be shown until they are back.' });
      if (c.response !== 0) return { ok: true, target: null };
    }
    const newId = selection ? store.idForFiles(selection) : store.idFor(folder);
    if (newId !== id) { await stopJobs(id); relink.adopt(id, { newId, folder, selection, files }); }
    return { ok: true, target: selection || folder };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});

ipcMain.handle('case:backup', async (_e, id) => {
  try {
    const p = store.load(id); if (!p) throw new Error('Open a case first.');
    const day = new Date(), pad = (n) => String(n).padStart(2, '0');
    const name = `${p.name} - BodyCamSync backup ${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}.json`.replace(/[<>:"/\\|?*]/g, '-');
    const r = await dialog.showSaveDialog(win, { title: 'Back up this case’s work', defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: 'BodyCamSync backup', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return { ok: true, file: null };
    backup.write(id, r.filePath, app.getVersion());
    return { ok: true, file: r.filePath };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});
ipcMain.handle('case:restore', async (_e, id) => {
  try {
    const p = store.load(id); if (!p) throw new Error('Open the case first, then restore its backup.');
    const r = await dialog.showOpenDialog(win, { title: 'Choose a backup of this case', properties: ['openFile'], filters: [{ name: 'BodyCamSync backup', extensions: ['json'] }] });
    if (r.canceled) return { ok: true, restored: false };
    const b = backup.read(r.filePaths[0]);
    const m = backup.match(id, b);
    if (!m.matched) throw new Error('None of the videos in that backup are in this case.');
    const c = await dialog.showMessageBox(win, { type: 'warning', title: 'Restore this backup?', buttons: ['Restore', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
      message: `Replace this case’s work with the backup from ${new Date(b.at).toLocaleString()}?`,
      detail: `${m.matched} of ${m.total} videos in the backup are in this case. Transcripts, corrections, speaker names and sync adjustments are replaced. A copy of your current corrections and names is kept with the case.` });
    if (c.response !== 0) return { ok: true, restored: false };
    await stopJobs(id);
    backup.restore(id, b);
    return { ok: true, restored: true };
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
});

// Remove files the app made on this computer. Never touches originals, transcripts, speaker data or edits.
ipcMain.handle('cache:clear', async (_e, id, kinds = {}) => {
  if (!/^[a-f0-9]{8,16}$/.test(String(id))) return false;
  if (kinds.audio) await stopSpeech(id);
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
// Advanced menu, Analysis: gaps, key moments, stop timer, clearer listening copies
const findings = require('./findings');
const listening = require('./listening');
app.on('will-quit', () => listening.cancel());
const guarded = (fn) => async (_e, ...a) => { try { return { ok: true, data: await fn(...a) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } };
ipcMain.handle('findings:get', guarded((id) => findings.load(id)));
ipcMain.handle('findings:save', guarded((id, data) => findings.save(id, data)));
ipcMain.handle('findings:sound', guarded((id) => findings.soundCheck(id)));
ipcMain.handle('findings:export', guarded(async (suggested, text) => {
  const r = await dialog.showSaveDialog(win, { title: 'Save analysis', defaultPath: path.join(app.getPath('documents'), suggested), filters: [{ name: 'Text', extensions: ['txt'] }] });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, text, 'utf8');
  return r.filePath;
}));
ipcMain.handle('listening:status', guarded((id) => listening.status(id)));
ipcMain.handle('listening:build', guarded((id, wanted) => { listening.build(id, wanted, (m) => send('listening:progress', m)); return true; }));
ipcMain.handle('listening:cancel', guarded(() => listening.cancel()));
ipcMain.handle('listening:remove', guarded((id) => listening.remove(id)));

ipcMain.handle('proxy:build', (_e, id, groupId, angle) => { jobs.buildProxy(id, groupId, angle, (m) => send('proxy:progress', { projectId: id, ...m })); return true; });
ipcMain.handle('proxy:cancel', () => { jobs.cancelProxies(); return true; });
ipcMain.handle('proxy:remove', (_e, id) => { jobs.removeProxies(id); return true; });
ipcMain.handle('disk:free', () => ({ free: jobs.freeBytes() }));
ipcMain.handle('hash:start', (_e, id) => {
  verify.seed(id); // keep the first fingerprint of every file, even if the file has changed since
  jobs.hashFiles(id, (m) => { if (m.state === 'finished') verify.seed(id); send('hash:progress', { projectId: id, ...m }); });
  return true;
});
ipcMain.handle('hash:cancel', () => { jobs.cancelHash(); return true; });
ipcMain.handle('transcript:status', () => transcribe.status());
ipcMain.handle('transcript:get', (_e, id) => transcribe.getTranscripts(id));
ipcMain.handle('transcript:start', (_e, id, opts) => { transcribe.transcribeProject(id, speechEvents('transcript', 'transcript:progress'), { redo: !!(opts && opts.redo) }); return true; });
ipcMain.handle('transcript:cancel', (_e, id) => { if (id) endAuto(id, 'transcript'); transcribe.cancel(id); return true; });
ipcMain.handle('transcript:downloadModel', () => { transcribe.downloadModels((m) => send('transcript:model', m)); return true; });
ipcMain.handle('review:get', (_e, id) => review.load(id));
ipcMain.handle('review:save', (_e, id, data) => review.save(id, data));
ipcMain.handle('speakers:status', (_e, id) => ({ ...speakers.status(), running: speakers.busy(id) }));
ipcMain.handle('speakers:get', (_e, id) => speakers.getSpeakers(id));
ipcMain.handle('speakers:start', (_e, id) => { speakers.diarizeProject(id, speechEvents('speakers', 'speakers:progress')); return true; });
ipcMain.handle('speakers:cancel', (_e, id) => { if (id) endAuto(id, 'speakers'); speakers.cancel(id); return true; });
ipcMain.handle('speakers:downloadModels', () => { speakers.downloadModels((m) => send('speakers:model', m)); return true; });
ipcMain.handle('vision:status', () => vision.status());
ipcMain.handle('vision:get', (_e, id) => vision.getResults(id));
ipcMain.handle('vision:start', (_e, id, slots) => { vision.scanProject(id, Array.isArray(slots) ? slots : [], (m) => send('vision:progress', m)); return true; });
ipcMain.handle('vision:cancel', () => { vision.cancel(); return true; });
ipcMain.handle('vision:downloadModels', () => { vision.downloadModels((m) => send('vision:model', m)); return true; });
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

// Police report check: the report is read on this computer; marks and notes are saved in the app's own case folder.
const validId = (id) => /^[a-f0-9]{8,16}$/.test(String(id));
ipcMain.handle('report:get', (_e, id) => (validId(id) ? report.load(id) : null));
ipcMain.handle('report:save', (_e, id, data) => { if (!validId(id)) throw new Error('unknown case'); return report.save(id, data); });
ipcMain.handle('report:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose a police report', properties: ['openFile'],
    filters: [{ name: 'Reports', extensions: ['pdf', 'docx', 'md', 'markdown', 'txt'] }],
  });
  if (r.canceled || !r.filePaths[0]) return null;
  try { return { report: await report.importFile(r.filePaths[0]) }; } catch (e) { return { error: String(e && e.message || e) }; }
});
ipcMain.handle('report:paste', (_e, name, text) => { try { return { report: report.importText(name, text) }; } catch (e) { return { error: String(e && e.message || e) }; } });
ipcMain.handle('report:export', async (_e, suggested, doc) => {
  const r = await dialog.showSaveDialog(win, { title: 'Export report check', defaultPath: path.join(app.getPath('documents'), String(suggested).replace(/[\\/:*?"<>|]/g, '_')), filters: [{ name: 'Word document', extensions: ['docx'] }] });
  if (r.canceled || !r.filePath) return null;
  try { fs.writeFileSync(r.filePath, await require('./reportDoc').build(doc)); return { path: r.filePath }; }
  catch (e) { return { error: ['EBUSY', 'EPERM', 'EACCES'].includes(e.code) ? 'The document could not be saved. If it is open in Word, close it and export again.' : 'The document could not be saved: ' + e.message }; }
});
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
