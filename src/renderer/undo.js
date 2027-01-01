'use strict';
// One list of what can be undone in the open case, newest last, shared by every tab. It lasts until another case is opened
// or the app is closed. The Undo button in a notice is a shortcut to the same entry, so nothing depends on catching it.
//
// Transcript corrections keep their own saved history (transcript.js). Undo takes whichever is newer: the last entry here
// or the last correction made since the case was opened.
(function () {
  const list = [];
  let since = Date.now();
  const TX = () => window.BCS.transcript;
  const told = () => { if (window.BCS.menuState) window.BCS.menuState(); };

  // fn puts things back, and returns false if it can't right now (the entry then stays)
  function add(label, fn) { const e = { label, fn, at: Date.now() }; list.push(e); if (list.length > 200) list.shift(); told(); return e; }
  function run(e) {
    const i = list.indexOf(e); if (i < 0) return false; // already undone
    if (e.fn() === false) return false;
    list.splice(i, 1); told();
    return true;
  }
  function last(anyAge) {
    const mine = list[list.length - 1], edit = TX().lastChange();
    if (edit && (anyAge || edit.at >= since) && (!mine || edit.at > mine.at)) return { edit, label: edit.label };
    return mine || null;
  }
  // The Transcript tab shows its own history, so there Undo also reaches corrections from earlier days.
  const anyAge = () => window.BCS.ctx.S.tab === 'transcript';
  function undo() {
    const e = last(anyAge()), say = window.BCS.ctx.toast;
    if (!e) { say('Nothing to undo'); return false; }
    if (e.edit) return TX().undoLast();
    if (!run(e)) return false;
    say(`Undone: ${e.label}`);
    return true;
  }
  const label = () => { const e = last(anyAge()); return e ? e.label : ''; };
  function reset() { list.length = 0; since = Date.now(); told(); }

  window.BCS = window.BCS || {};
  window.BCS.undo = { add, run, undo, label, reset, told };
})();
