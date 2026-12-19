// After npm run build, run electron tests/characterStudio.electron.cjs.
// Use a hidden renderer, a local library fixture and no real app settings.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { setTimeout: delay } = require('node:timers/promises');
require('tsx/cjs');
const { normalizeSettings } = require('../settings/appSettings.ts');

const root = path.resolve(__dirname, '..');
const profile = path.join(root, 'build', 'studio-test-profile');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

async function check() {
  const api = express();
  const settings = normalizeSettings({ onboardingComplete: true });
  settings.graphics.quality = 'low';
  const saves = [];
  const users = Array.from({ length: 24 }, (_, i) => ({ id: 'test-' + i, displayName: 'Model ' + i }));
  users.unshift({ id: 'avatarsample-b', displayName: 'Duplicate local import' });
  api.get('/api/config', (_, res) => res.json({ hasApiKey: true }));
  api.get('/api/app-settings', (_, res) => res.json(settings));
  api.post('/api/app-settings', express.json(), (req, res) => {
    if (req.body.character?.activeCharacterId) {
      settings.character.activeCharacterId = req.body.character.activeCharacterId;
      saves.push(settings.character.activeCharacterId);
    }
    res.json(settings);
  });
  api.get('/api/characters', (_, res) => res.json(users));
  api.get('/api/characters/:id', (_, res) => res.sendStatus(404));
  api.get('/api/events', (_, res) => { res.type('text/event-stream').write(': ready\n\n'); });
  api.use('/api', (_, res) => res.json([]));
  api.use(express.static(path.join(root, 'dist')));
  const server = api.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const win = new BrowserWindow({
    show: false, width: 840, height: 680, useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true },
  });
  const wc = win.webContents;
  wc.on('paint', () => {});
  wc.setAudioMuted(true);
  wc.session.setPermissionRequestHandler((_wc, _permission, respond) => respond(false));
  wc.session.webRequest.onBeforeRequest((req, respond) => respond({
    cancel: !req.url.startsWith(base + '/') && !/^(blob|data):/.test(req.url),
  }));
  const run = script => wc.executeJavaScript(script);
  const wait = async expr => {
    const until = Date.now() + 30000;
    do {
      if (await run(expr)) return;
      await delay(75);
    } while (Date.now() < until);
    throw new Error('Timed out waiting for ' + expr);
  };
  const click = async selector => {
    const button = 'document.querySelector(' + JSON.stringify(selector) + ')';
    await wait(button + '?.disabled === false');
    await run(button + '.click()');
  };
  const byTitle = async text => {
    const button = 'Array.from(document.querySelectorAll("button")).find(b=>b.innerText.trim()===' + JSON.stringify(text) + ')';
    await wait('!!' + button);
    await run(button + '.click()');
  };
  const ready = 'document.querySelector(".studio-viewport canvas")?.style.opacity === "1"';
  await win.loadURL(base + '/');
  await wait('document.querySelector(".character-stage canvas")?.style.opacity === "1"');
  await click('button[aria-label="Settings"]');
  await byTitle('Character & companion');
  await byTitle('Open');
  await wait(ready);
  assert.equal(await run('document.querySelectorAll(".studio-card").length'), 26);
  const active = 'document.querySelector(".studio-card[aria-current=true]")?.dataset.model';
  assert.equal(await run(active), 'vita');
  await click('.studio-card[data-model="avatarsample-b"]');
  await wait(active + ' === "avatarsample-b"');
  await click('.studio-card[data-model="vita"]');
  await wait(active + ' === "vita"');

  // Select B and immediately return to Vita within a single render.
  await run('document.querySelectorAll(".studio-card")[1].click();document.querySelectorAll(".studio-card")[0].click()');
  await delay(500);
  await wait(ready);
  assert.equal(await run(active), 'vita');
  assert.equal(await run('document.querySelector(".studio-stage").dataset.model'), 'vita');
  assert.deepEqual(saves, ['avatarsample-b', 'vita']);

  for (const [width, height] of [[840, 680], [390, 720]]) {
    win.setContentSize(width, height);
    await delay(350);
    assert.ok(await run(`(() => {
      const list = document.querySelector('.studio-list');
      const studio = document.querySelector('.character-studio');
      const stage = document.querySelector('.studio-stage');
      const top = stage.getBoundingClientRect().top;
      list.scrollTop = list.scrollHeight;
      return list.scrollTop > 0 && top === stage.getBoundingClientRect().top
        && studio.scrollWidth <= studio.clientWidth && studio.scrollHeight <= studio.clientHeight;
    })()`));
  }
  await click('.studio-card[data-model="test-23"]');
  await wait('!!document.querySelector(".studio-message")');
  await wait(ready);
  assert.deepEqual(saves, ['avatarsample-b', 'vita']);
  await click('.studio-close');
  await wait('!document.querySelector(".character-studio")');
  win.destroy();
  server.close();
  console.log('Studio switching, recovery and scrolling passed.');
}

app.whenReady().then(check).then(() => app.exit(0)).catch(error => {
  console.error(error);
  app.exit(1);
});
