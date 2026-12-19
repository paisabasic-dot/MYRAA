'use strict';

const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

function allowedPage(address) {
  if (address === 'https://chatgpt.com/settings/usage') return 'usage';
  if (typeof address !== 'string' || address.length > 2081) return null;
  try {
    const url = new URL(address);
    if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize'
        || url.username || url.password || url.hash || url.href !== address) return null;
    const query = url.searchParams;
    const callback = new URL(query.get('redirect_uri'));
    if (callback.href !== 'http://127.0.0.1:' + callback.port + '/auth/callback' || !callback.port
        || query.getAll('redirect_uri').length !== 1 || query.get('response_type') !== 'code'
        || query.get('code_challenge_method') !== 'S256' || !query.get('code_challenge')
        || !query.get('state') || !query.get('nonce')) return null;
    return 'login';
  } catch { return null; }
}

// Ask the registered browser for a normal, visible window so sign-in doesn't
// disappear into an existing window or a different Edge profile's tab strip.
function launch(exe, url) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['--new-window', url], {
      shell: false, stdio: 'ignore', windowsHide: false, detached: true,
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function revealNewBrowser(owner, win32, exe, existing, wait) {
  // Stop as soon as the user switches elsewhere. Never search by page title
  // or activate an older sign-in window left by a different attempt.
  for (const ms of [75, 125, 200, 300, 450, 600, 800]) {
    await wait(ms);
    if (owner.isDestroyed() || !owner.isFocused()) return;
    const target = win32.listWindows().find(w => !existing.has(w.hwnd) && win32.isBrowserWindow(w, exe));
    if (!target) continue;
    if (!win32.bringForward(target, exe, owner) && owner.isFocused()) {
      // Windows can decline a focus request even from the foreground process.
      // Only step aside after the new browser window has actually appeared.
      owner.minimize();
    }
    return;
  }
}

async function openAccountPage(address, { app, shell, win32, owner, launchWindow = launch, wait = delay }) {
  const kind = allowedPage(address);
  if (!kind) return false;
  if (kind === 'login') {
    let exe;
    try {
      const info = await app.getApplicationInfoForProtocol('https://auth.openai.com/');
      if (path.win32.isAbsolute(info.path) && /^(msedge|chrome|brave)\.exe$/i.test(path.win32.basename(info.path))) {
        exe = info.path;
      }
    } catch { /* Other HTTPS handlers use the system URL opener. */ }
    if (exe) {
      let existing;
      try {
        if (owner && !owner.isDestroyed() && owner.isFocused() && win32.available()) {
          existing = new Set(win32.listWindows().map(w => w.hwnd));
        }
      } catch { /* Focus assistance is optional. */ }
      try {
        await launchWindow(exe, address);
        if (existing) void revealNewBrowser(owner, win32, exe, existing, wait).catch(() => {});
        return true;
      } catch { /* No process was started. Try the registered URL handler once. */ }
    }
  }
  try { await shell.openExternal(address); return true; }
  catch { return false; }
}

module.exports = { openAccountPage };
