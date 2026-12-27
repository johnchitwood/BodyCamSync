'use strict';
// Builds "BodyCamSync Test": installs beside the regular app, keeps its own data and never updates itself.
//   npm run dist:win:test   on Windows: an installer and a zip
//   npm run dist:mac:test   on an Apple silicon Mac: a disk image; on Linux: a zip of the same app, which can't be
//                           started there (needs rcodesign and zip)                    (TEST_NUMBER sets the last part of the version, e.g. 0.3.0-test.7)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { build, Platform, Arch } = require('electron-builder');
const base = require('../package.json').build;
const { getMacNode } = require('./get-mac-node');

const name = 'BodyCamSync Test';
const version = `0.3.0-test.${process.env.TEST_NUMBER || 1}`;
const config = {
  ...base,
  appId: 'com.bodycamsync.app.test',
  productName: name,
  publish: null, // no update feed inside the app, and no latest.yml
  extraMetadata: { name: 'bodycamsync-test', productName: name, version, bcsTest: true },
  win: { ...base.win, artifactName: 'BodyCamSync-TEST-Windows-x64.${ext}' },
  nsis: { ...base.nsis, shortcutName: name, uninstallDisplayName: name, artifactName: 'BodyCamSync-TEST-Setup.${ext}', differentialPackage: false },
};

if (require.main === module) {
  // Handed over as a file, which replaces the "build" section of package.json. Given as an object it would be merged
  // with that section, listing the speech engines twice, and the two copies would collide on Windows.
  const file = path.join(__dirname, '..', 'dist', 'test-build.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  const mac = process.argv.includes('--mac');
  if (mac) getMacNode();
  const targets = mac ? Platform.MAC.createTarget('dir', Arch.arm64) : Platform.WINDOWS.createTarget(process.argv.includes('--dir') ? 'dir' : ['nsis', 'zip'], Arch.x64);
  build({ targets, config: file, publish: 'never' }).then((f) => { console.log(f.join('\n')); if (mac) packMac(); }).catch((e) => { console.error(e); process.exit(1); });
}

// macOS will not run an Apple silicon app whose signature doesn't match its contents, so the finished app gets a local
// ("ad hoc") signature. It is not signed with an Apple developer account, so the first start has to be allowed by hand.
function packMac() {
  const dist = path.join(__dirname, '..', 'dist'), folder = path.join(dist, 'mac-arm64'), app = path.join(folder, `${name}.app`);
  const run = (cmd, args, cwd) => execFileSync(cmd, args, { stdio: 'inherit', cwd });
  if (process.platform !== 'darwin') {
    run(process.env.RCODESIGN || 'rcodesign', ['sign', app]);
    checkMac(app);
    const zip = path.join(dist, 'BodyCamSync-TEST-Mac.zip');
    fs.rmSync(zip, { force: true });
    run('zip', ['-qry', zip, `${name}.app`], folder); // -y keeps the links inside the app
    return;
  }
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  checkMac(app);
  const root = path.join(dist, 'dmg');
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root);
  run('ditto', [app, path.join(root, `${name}.app`)]);
  fs.symlinkSync('/Applications', path.join(root, 'Applications'));
  run('hdiutil', ['create', '-volname', name, '-srcfolder', root, '-ov', '-format', 'UDZO', path.join(dist, 'BodyCamSync-TEST-Mac.dmg')]);
}

// Every program and library in the app has to be there, be made for Apple silicon and carry a signature. An Intel one
// would need Rosetta, and macOS stops an unsigned one.
function checkMac(app) {
  const found = [], bad = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (e.isFile()) look(p);
    }
  })(app);
  function look(p) {
    const fd = fs.openSync(p, 'r'), head = Buffer.alloc(32);
    try {
      if (fs.readSync(fd, head, 0, 32, 0) < 32) return;
      const magic = head.readUInt32LE(0), rel = path.relative(app, p);
      if (magic === 0xbebafeca) { bad.push(`${rel} holds several processor types, which this check can't read`); return; }
      if (magic !== 0xfeedfacf) return;
      found.push(rel);
      if (head.readUInt32LE(4) !== 0x0100000c) bad.push(`${rel} is not made for Apple silicon`);
      const cmds = Buffer.alloc(head.readUInt32LE(20)); fs.readSync(fd, cmds, 0, cmds.length, 32);
      let signed = false;
      for (let i = 0, o = 0; i < head.readUInt32LE(16); i++, o += cmds.readUInt32LE(o + 4)) if (cmds.readUInt32LE(o) === 0x1d) signed = true; // LC_CODE_SIGNATURE
      if (!signed) bad.push(`${rel} is not signed`);
    } finally { fs.closeSync(fd); }
  }
  for (const want of ['bin/whisper-cli', 'bin/node', '/ffmpeg', '/ffprobe', 'sherpa-onnx.node', 'onnxruntime_binding.node']) if (!found.some((f) => f.endsWith(want))) bad.push(`${want} is missing`);
  if (bad.length) throw new Error(`The Mac app is not usable:\n  ${bad.join('\n  ')}`);
  console.log(`${found.length} programs and libraries checked: all for Apple silicon and signed`);
}
