'use strict';
// Checks the menus: the same commands are always listed, they are dimmed without a case, keys the page listens for are
// never taken from someone typing, and every command sent to the page is one it knows.
//   node scripts/test-menus.js   (part of npm test)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const menus = require('../src/main/menus');

let failed = 0;
function test(name, fn) { try { fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); } }
const flat = (items) => items.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);
const sent = [];
const host = (more = {}) => ({ mac: false, dev: false, state: {}, send: (channel, m) => sent.push([channel, m]), zoom() {}, recents: null, ...more });
const CASE = { open: true, tab: 'notes', mode: 'focus', captions: true, rate: 1.5, cams: [{ id: 'g1', name: 'Lund & Co' }, { id: 'g2', name: 'Squad 14' }], active: 'g2', undo: 'Remove Mark', marks: 2, transcript: true, reports: true };
const names = (h) => flat(menus.bar(h)).filter((i) => i.type !== 'separator').map((i) => i.label || i.role);

test('the same commands are listed with and without a case open', () => {
  const cams = CASE.cams;
  assert.deepStrictEqual(names(host({ state: { open: false, cams } })), names(host({ state: { ...CASE, undo: '' } })));
});
test('commands that need a case are dimmed without one', () => {
  const { playback, mark } = menus.templates(host());
  for (const i of [...playback, ...mark]) if (i.type !== 'separator') assert.strictEqual(i.enabled, false, i.label);
  for (const i of [...menus.templates(host({ state: CASE })).playback]) if (i.type !== 'separator') assert.strictEqual(i.enabled, true, i.label);
});
test('what is showing is ticked, and Undo says what it will undo', () => {
  const t = menus.templates(host({ state: CASE })), ticked = flat([...t.view, ...t.playback]).filter((i) => i.checked).map((i) => i.label);
  assert.deepStrictEqual(ticked, ['Notes', 'Captions', '1.5×', 'Squad 14']);
  assert.strictEqual(t.edit[0].label, 'Undo Remove Mark');
  assert.ok(flat(t.playback).some((i) => i.label === 'Lund && Co'));
});
test('plain keys are shown but never claimed', () => {
  for (const mac of [true, false]) for (const i of flat(menus.bar(host({ mac, state: CASE })))) {
    if (i.accelerator && !/CmdOrCtrl|Alt/.test(i.accelerator)) assert.ok(!mac && i.registerAccelerator === false, i.label);
  }
  assert.ok(names(host({ mac: true, state: CASE })).includes('Play or Pause (Space)'));
});
test('every command sent to the page is one it knows', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8'), block = app.slice(app.indexOf('const COMMANDS = {'), app.indexOf('function menuDo'));
  sent.length = 0;
  for (const i of flat(menus.bar(host({ state: CASE })))) if (i.click) i.click();
  const cmds = [...new Set(sent.filter(([c]) => c === 'menu:do').map(([, m]) => m.cmd))].filter((c) => c !== 'undo');
  assert.ok(cmds.length > 15);
  for (const c of cmds) assert.match(block, new RegExp(`\\b${c}: `), c);
});
test('developer tools are only in test and development builds', () => {
  const has = (dev) => flat(menus.bar(host({ dev }))).some((i) => i.role === 'toggleDevTools');
  assert.ok(!has(false) && has(true));
});
test('text size steps from 80% to 200% and back to normal', () => {
  let z = 1; for (let i = 0; i < 20; i++) z = menus.nextSize(z, 1); assert.strictEqual(z, 2);
  for (let i = 0; i < 20; i++) z = menus.nextSize(z, -1); assert.strictEqual(z, 0.8);
  assert.strictEqual(menus.nextSize(z, 0), 1); assert.strictEqual(menus.validSize('9'), 1);
  const k = (key, more) => menus.sizeKey({ type: 'keyDown', key, control: true, ...more }, false);
  assert.deepStrictEqual([k('='), k('+'), k('-'), k('0'), k('a')], [1, 1, -1, 0, null]);
  assert.strictEqual(k('=', { alt: true }), null); assert.strictEqual(k('=', { control: false }), null);
});
console.log(failed ? `\n${failed} test(s) failed` : '\nAll menu checks passed');
process.exit(failed ? 1 : 0);
