'use strict';
// Builds "BodyCamSync Test": installs beside the regular app, keeps its own data and never updates itself.
//   npm run dist:win:test   on Windows: an installer and a zip
//   npm run dist:mac:test   on an Apple silicon Mac: a disk image                       (TEST_NUMBER sets the last part of the version, e.g. 0.3.0-test.7)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { build, Platform, Arch } = require('electron-builder');
const base = require('../package.json').build;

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
  const targets = mac ? Platform.MAC.createTarget('dir', Arch.arm64) : Platform.WINDOWS.createTarget(process.argv.includes('--dir') ? 'dir' : ['nsis', 'zip'], Arch.x64);
  build({ targets, config: file, publish: 'never' }).then((f) => { console.log(f.join('\n')); if (mac) packMac(); }).catch((e) => { console.error(e); process.exit(1); });
}

// macOS will not run an Apple silicon app whose signature doesn't match its contents, so the finished app gets a local
// ("ad hoc") signature. It is not signed with an Apple developer account, so the first start has to be allowed by hand.
function packMac() {
  const dist = path.join(__dirname, '..', 'dist'), app = path.join(dist, 'mac-arm64', `${name}.app`);
  const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit' });
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  const root = path.join(dist, 'dmg');
  fs.rmSync(root, { recursive: true, force: true }); fs.mkdirSync(root);
  run('ditto', [app, path.join(root, `${name}.app`)]);
  fs.symlinkSync('/Applications', path.join(root, 'Applications'));
  run('hdiutil', ['create', '-volname', name, '-srcfolder', root, '-ov', '-format', 'UDZO', path.join(dist, 'BodyCamSync-TEST-Mac.dmg')]);
}
