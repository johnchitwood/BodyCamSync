'use strict';
// Puts a plain copy of Node in resources/mac/node for the Mac app, which runs the speaker engine in it (see `runtime` in
// src/main/speakers.js for why). The official build, checked against a fixed fingerprint; it keeps its own signature.
//   node scripts/get-mac-node.js     (run by scripts/build-test.js --mac)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const NAME = 'node-v22.24.0-darwin-arm64';
const SHA256 = '3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b'; // from nodejs.org/dist/v22.24.0/SHASUMS256.txt
const out = path.join(__dirname, '..', 'resources', 'mac', 'node');

function getMacNode() {
  if (fs.existsSync(out)) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bcs-node-')), tar = path.join(tmp, 'node.tgz');
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', tar, `https://nodejs.org/dist/${NAME.split('-')[1]}/${NAME}.tar.gz`], { stdio: 'inherit' });
    const got = crypto.createHash('sha256').update(fs.readFileSync(tar)).digest('hex');
    if (got !== SHA256) throw new Error(`Node download has fingerprint ${got}, expected ${SHA256}`);
    execFileSync('tar', ['xzf', tar, '-C', tmp, `${NAME}/bin/node`]);
    fs.copyFileSync(path.join(tmp, NAME, 'bin', 'node'), out);
    fs.chmodSync(out, 0o755);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
module.exports = { getMacNode };
if (require.main === module) getMacNode();
