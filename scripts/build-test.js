'use strict';
// Builds "BodyCamSync Test" for Windows: installs beside the regular app, keeps its own data and never updates itself.
//   npm run dist:win:test          (TEST_NUMBER sets the last part of the version, e.g. 0.3.0-test.7)
const fs = require('fs');
const path = require('path');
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
  const targets = Platform.WINDOWS.createTarget(process.argv.includes('--dir') ? 'dir' : ['nsis', 'zip'], Arch.x64);
  build({ targets, config: file, publish: 'never' }).then((f) => console.log(f.join('\n'))).catch((e) => { console.error(e); process.exit(1); });
}
