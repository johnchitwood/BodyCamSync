'use strict';
// The application menus. One set of templates serves the macOS menu bar, the keyboard shortcuts on every system, and the
// menu buttons drawn in our own title bar on Windows and Linux.
//
// Every command is always listed, and is dimmed when it can't be used. A command that acts inside the window is sent to
// the page as { cmd, arg }; `state` is what the page last reported (which tab, which camera, what Undo would undo).

const EMPTY = { open: false, tab: '', mode: 'focus', captions: false, rate: 1, cams: [], active: null, undo: '', marks: 0, transcript: false, reports: false };
const TABS = [['transcript', 'Transcript'], ['report', 'Report'], ['notes', 'Notes'], ['find', 'Find']];
const ANALYSIS = [['gaps', 'Gaps'], ['moments', 'Moments'], ['timer', 'Timer'], ['listening', 'Listening']];
const SETUP = [['cameras', 'Cameras'], ['sync', 'Sync'], ['playback', 'Playback'], ['files', 'Files']];
const RATES = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];
const plain = (s) => String(s).replace(/&/g, '&&'); // a single & would be taken for a shortcut mark

// Keys the page itself listens for, such as Space and M. They are shown but never registered with the system, which would
// take them away from someone typing. macOS can't show a key without claiming it, so there it goes in the item's name.
const keyed = (mac, label, key, shown = key) => (mac ? { label: `${label} (${shown})` } : { label, accelerator: key, registerAccelerator: false });

// h: { mac, dev, state, send(channel, payload), zoom(step), fileExtras: [items], recents: [items] | null, help: [items] }
function templates(h) {
  const st = { ...EMPTY, ...(h.state || {}) }, open = !!st.open, sep = { type: 'separator' };
  const act = (cmd, arg) => ({ click: () => h.send('menu:do', { cmd, arg }) });
  const inCase = (label, cmd, arg, more = {}) => ({ label, enabled: open, ...act(cmd, arg), ...more });
  const key = (label, k, cmd, arg, shown) => ({ ...keyed(h.mac, label, k, shown), enabled: open, ...act(cmd, arg) });
  const tab = ([id, label]) => inCase(label, 'tab', id, { type: 'radio', checked: open && st.tab === id });
  // A row of radio items always shows one as chosen, so tabs reached from elsewhere are plain checkboxes instead.
  const tick = (x) => ({ ...tab(x), type: 'checkbox' });

  return {
    file: [
      { label: 'Open Folder…', accelerator: 'CmdOrCtrl+O', click: () => h.send('menu:open') },
      { label: 'Open Files…', accelerator: 'CmdOrCtrl+Shift+O', click: () => h.send('menu:openFiles') },
      ...(h.recents ? [{ label: 'Open Recent', submenu: h.recents.length ? h.recents : [{ label: 'No recent cases', enabled: false }] }] : []),
      inCase('All Cases', 'home'),
      sep,
      { label: 'Add Videos to This Case…', enabled: open, click: () => h.send('menu:addVideos') },
      { label: 'Search All Cases…', accelerator: 'CmdOrCtrl+Shift+F', click: () => h.send('menu:searchAll') },
      sep,
      inCase('Export Transcript to Word…', 'exportTranscript', undefined, { enabled: open && !!st.transcript }),
      inCase('Export Notes to Word…', 'exportNotes', undefined, { enabled: open && st.marks > 0 }),
      inCase('Export Report Check to Word…', 'exportReport', undefined, { enabled: open && !!st.reports }),
      inCase('Save Analysis…', 'exportAnalysis'),
      sep,
      { label: 'Back Up This Case’s Work…', enabled: open, click: () => h.send('menu:backup') },
      { label: 'Restore Work from a Backup…', enabled: open, click: () => h.send('menu:restore') },
      ...(h.fileExtras || []),
      sep, h.mac ? { role: 'close' } : { role: 'quit', label: 'Exit', accelerator: 'Alt+F4' },
    ],
    // Without the text commands a Mac has no keyboard shortcut for them in any text field. Undo is always enabled because it
    // also undoes typing; the page decides which, by where the cursor is.
    edit: [
      { label: plain(st.undo ? `Undo ${st.undo}` : 'Undo'), accelerator: 'CmdOrCtrl+Z', ...act('undo') },
      { role: 'redo' }, sep, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, sep,
      inCase('Find in Transcript…', 'findText', undefined, { accelerator: 'CmdOrCtrl+F' }),
    ],
    view: [
      ...TABS.map(tick), { label: 'Analysis', submenu: ANALYSIS.map(tick) }, { label: 'Case Setup', submenu: SETUP.map(tick) }, sep,
      { ...key('Switch Between One Large Picture and All Cameras', 'G', 'layout') },
      { ...key('Captions', 'C', 'captions'), type: 'checkbox', checked: open && !!st.captions }, sep,
      { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: () => h.zoom(1) },
      { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => h.zoom(-1) },
      { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => h.zoom(0) }, sep,
      { role: 'togglefullscreen' }, ...(h.dev ? [{ role: 'toggleDevTools' }] : []),
    ],
    playback: [
      key('Play or Pause', 'Space', 'play'), sep,
      key('Back One Frame', 'Left', 'frame', -1, '←'), key('Forward One Frame', 'Right', 'frame', 1, '→'),
      key('Back One Second', 'Shift+Left', 'skip', -1, '⇧←'), key('Forward One Second', 'Shift+Right', 'skip', 1, '⇧→'),
      key('Back Ten Seconds', 'J', 'skip', -10), key('Forward Ten Seconds', 'L', 'skip', 10),
      key('Go to the Beginning', 'Home', 'start'), sep,
      { label: 'Speed', enabled: open, submenu: RATES.map((r) => inCase(`${r}×`, 'rate', r, { type: 'radio', checked: st.rate === r })) },
      { label: 'Camera', enabled: open && st.cams.length > 0, submenu: st.cams.map((c, i) => ({ ...(i < 9 ? key(plain(c.name), String(i + 1), 'camera', c.id) : inCase(plain(c.name), 'camera', c.id)), type: 'radio', checked: c.id === st.active })) },
    ],
    mark: [
      key('Mark This Moment', 'M', 'mark'), inCase('Add Timer Event', 'timerEvent'), sep,
      key('Start a Clip Here', 'I', 'clipStart'), key('End the Clip Here', 'O', 'clipEnd'),
    ],
    help: h.help || [],
  };
}

// The whole menu bar
function bar(h, appMenu) {
  const t = templates(h);
  return [
    ...(appMenu ? [appMenu] : []),
    { label: 'File', submenu: t.file }, { label: 'Edit', submenu: t.edit }, { label: 'View', submenu: t.view },
    { label: 'Playback', submenu: t.playback }, { label: 'Mark', submenu: t.mark },
    { label: 'Window', submenu: [{ role: 'minimize' }, ...(h.mac ? [{ role: 'zoom' }] : [])] },
    { role: 'help', label: 'Help', submenu: t.help },
  ];
}

// ---------- text size ----------
const SIZES = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
const validSize = (z) => (SIZES.includes(z) ? z : 1);
function nextSize(z, step) {
  if (!step) return 1;
  const i = SIZES.indexOf(validSize(z)) + step;
  return SIZES[Math.max(0, Math.min(SIZES.length - 1, i))];
}
// The keys for it: Ctrl or ⌘ with + (or =, the same key without Shift), − and 0, on the main keys or the number pad
function sizeKey(input, mac) {
  if (input.type !== 'keyDown' || input.alt || !(mac ? input.meta && !input.control : input.control && !input.meta)) return null;
  return { '+': 1, '=': 1, '-': -1, _: -1, 0: 0 }[input.key] ?? null;
}

module.exports = { templates, bar, nextSize, validSize, sizeKey, SIZES };
