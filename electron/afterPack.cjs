'use strict';

const fs = require('fs');
const path = require('path');

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;

  const productName = context.packager.appInfo.productFilename;
  const primaryExe = path.join(context.appOutDir, productName + '.exe');
  const runtimeExe = path.join(context.appOutDir, productName + '-runtime.exe');
  const launcherExe = path.join(__dirname, '..', 'build', 'MYRAA-launcher.exe');

  if (!fs.existsSync(primaryExe)) throw new Error('Packaged Electron runtime is missing: ' + primaryExe);
  if (!fs.existsSync(launcherExe)) throw new Error('MYRAA launcher is missing: ' + launcherExe);

  // A Windows release must include the same helper and source used in development.
  const hands = path.join(context.appOutDir, 'resources', 'app', 'native', 'roamies-hands');
  for (const file of ['target/release/roamies-hands.exe', 'src/act/myraa/desktop.rs', 'LICENSE']) {
    await fs.promises.access(path.join(hands, file));
  }
  await fs.promises.copyFile(primaryExe, runtimeExe);
  await fs.promises.copyFile(launcherExe, primaryExe);
};
