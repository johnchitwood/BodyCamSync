'use strict';
// The test version ("BodyCamSync Test") is a separate app: its own name, install folder and data folder, and no
// automatic updates. `npm run dist:win:test` turns it on by adding "bcsTest" to the packaged package.json.
//
// It never writes to the installed app's data. If asked, it copies the installed app's saved cases into its own folder.
const fs = require('fs');
const path = require('path');

const IS_TEST = process.env.BCS_TEST === '1' || !!require('../../package.json').bcsTest;
const APP_NAME = IS_TEST ? 'BodyCamSync Test' : 'BodyCamSync';

// Left behind on purpose: large files the app makes again by itself when the case is opened.
const REMADE = new Set(['audio', 'proxies', 'staging']);

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
const casesIn = (base) => { try { return fs.readdirSync(path.join(base, 'projects')).filter((n) => /^[a-f0-9]{8,16}$/.test(n) && fs.existsSync(path.join(base, 'projects', n, 'project.json'))); } catch (_) { return []; } };

// Cases the installed app has that this one does not. A case already here is never replaced.
function missing(from, to) {
  const have = new Set(casesIn(to));
  return casesIn(from).filter((id) => !have.has(id));
}

// Plain recursive copy (fs.cpSync can end the process on Windows when a path has an accented letter).
async function copyTree(from, to, skip = new Set()) {
  await fs.promises.mkdir(to, { recursive: true });
  for (const e of await fs.promises.readdir(from, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) await copyTree(a, b); else if (e.isFile()) await fs.promises.copyFile(a, b);
  }
}

// Copy the missing cases, and any speech or speaker models, from one data folder to another. `from` is only read.
async function copyCases(from, to) {
  if (path.resolve(from) === path.resolve(to)) throw new Error('Both folders are the same.');
  const ids = missing(from, to), failed = [];
  for (const id of ids) {
    const src = path.join(from, 'projects', id), dest = path.join(to, 'projects', id), part = path.join(to, 'copying', id);
    try {
      await fs.promises.rm(part, { recursive: true, force: true });
      await copyTree(src, part, REMADE);
      // The saved case holds full paths to its prepared audio. Point them here, or this app would work inside the
      // installed app's folder.
      const file = path.join(part, 'project.json');
      const p = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      for (const g of p.groups || []) for (const t of g.tracks || []) if (t.wav) t.wav = path.join(dest, 'audio', g.id, path.basename(t.wav.replace(/\\/g, '/')));
      await fs.promises.writeFile(file, JSON.stringify(p));
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.rm(dest, { recursive: true, force: true }); // only ever a leftover without a project.json
      await fs.promises.rename(part, dest);
    } catch (e) { failed.push({ id, error: e.message }); }
  }
  await fs.promises.rm(path.join(to, 'copying'), { recursive: true, force: true });
  const models = path.join(from, 'models');
  if (isDir(models)) for (const n of await fs.promises.readdir(models)) {
    const a = path.join(models, n), b = path.join(to, 'models', n);
    if (/\.part$/.test(n) || fs.existsSync(b)) continue;
    try {
      const tmp = b + '.part';
      if (isDir(a)) await copyTree(a, tmp); else { await fs.promises.mkdir(path.dirname(b), { recursive: true }); await fs.promises.copyFile(a, tmp); }
      await fs.promises.rename(tmp, b);
    } catch (_) { /* can be downloaded again in the app */ }
  }
  return { copied: ids.length - failed.length, failed };
}

module.exports = { IS_TEST, APP_NAME, missing, copyCases };
