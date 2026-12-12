// Backup links, sleep timer and programme reminders on the TV interface.
// Run after s1-setup.mjs with the dev host's data folder in DATA (default /tmp/iptv-data):
// it adds a second playlist that has a working copy of the dead channel 14, and a
// reminder that is due in a few seconds.
import fs from 'node:fs';
import path from 'node:path';
import { launch, key, shot, sleep, waitFor, report } from './tv.mjs';

const DATA = process.env.DATA || '/tmp/iptv-data';
const pls = JSON.parse(fs.readFileSync(path.join(DATA, 'playlists.json'), 'utf8'));
const main = pls.list[0];
if (!pls.list.some((p) => p.id === 'pbackup')) {
  pls.list.push({ id: 'pbackup', type: 'm3u', name: 'Backup TV', url: 'http://127.0.0.1:8091/plain.m3u', synced: { live: Math.floor(Date.now() / 1000) }, counts: { live: 1 }, created: 1 });
  fs.writeFileSync(path.join(DATA, 'playlists.json'), JSON.stringify(pls));
  fs.mkdirSync(path.join(DATA, 'pl/pbackup'), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'pl/pbackup/live.tsv'), 'H\t2\tm3u\t1\nC\t1\tSports\nL\tb1\t1\tFR: Oasis Goal 4 FHD\t\t1\t\t0\t0\thttp://127.0.0.1:8091/live/demo/demo123/1001.ts\t\n');
}
// start clean: no last channel or history from earlier runs
for (const f of fs.readdirSync(DATA)) if (/^lib-/.test(f)) fs.rmSync(path.join(DATA, f));
// a reminder for channel 1 that starts in 20 s
const now = Math.floor(Date.now() / 1000);
fs.writeFileSync(path.join(DATA, 'reminders.json'), JSON.stringify({ list: [{ key: `${main.id}|1000|${now + 20}`, pid: main.id, chId: '1000', chName: 'Horizon Arena SD', chNum: '1', title: 'Evening Kick-off', start: now + 70, stop: now + 3600 }] }));

const { browser, page, errors } = await launch();
const text = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent).join(' | '), sel);
await waitFor(page, () => document.querySelector('.home .nav-item'), 15000);
await sleep(1500);

// backup links: channel 14 is dead on the main playlist
await key(page, 'ok'); // Live TV
await waitFor(page, () => document.querySelector('.live .chrow .ch-name'), 8000);
await sleep(600);
await key(page, 'ok');
await sleep(1200);
await key(page, 'ok'); // full screen on channel 1
await sleep(2000);
await key(page, '1');
await key(page, '4');
await key(page, 'ok');
await sleep(4000);
await shot(page, 'after-digits');
await waitFor(page, () => /Backup/.test((document.querySelector('.bn-badges') || {}).textContent || '') || /Trying/.test((document.querySelector('.toast') || {}).textContent || ''), 30000);
await sleep(2500);
console.log('toast:', await text('.toast'));
console.log('badges:', await text('.bn-badges'), '| state:', await page.evaluate(() => window.__video && window.__video.state));
await shot(page, 'backup-playing');

// reminder due (written before start): the notice appears and switches by itself
await waitFor(page, () => /Reminder/.test((document.querySelector('.dialog-remind') || {}).textContent || ''), 70000);
await shot(page, 'reminder');
console.log('reminder:', await text('.dialog-remind .dialog-title'), '|', await text('.dialog-remind .dialog-msg'));
await waitFor(page, () => !document.querySelector('.dialog-remind'), 20000);
await sleep(1500);
console.log('after reminder, banner:', await text('.bn-name'));

// other sources menu
await key(page, 'menu');
await sleep(800);
await shot(page, 'options');
console.log('options:', await text('.ov .mrow-label'));
await key(page, 'back');

// sleep timer: 15 minutes, then shown in Options
await key(page, 'menu');
await sleep(400);
const labels = await page.evaluate(() => [...document.querySelectorAll('.ov .mrow-label')].map((e) => e.textContent));
const si = labels.indexOf('Sleep timer');
await key(page, 'down', si);
await key(page, 'ok');
await sleep(400);
console.log('sleep choices:', await text('.ov .mrow-label'));
await shot(page, 'sleep-menu');
const ch = await page.evaluate(() => [...document.querySelectorAll('.ov .mrow-label')].map((e) => e.textContent));
const i15 = ch.indexOf('15 minutes');
await key(page, 'down', i15 - (await page.evaluate(() => [...document.querySelectorAll('.ov .mrow')].findIndex((r) => r.classList.contains('is-focused')))));
await key(page, 'ok');
await sleep(500);
console.log('sleep toast:', await text('.toast'));
await key(page, 'menu');
await sleep(400);
console.log('sleep row:', await page.evaluate(() => {
  const r = [...document.querySelectorAll('.ov .mrow')].find((e) => /Sleep timer/.test(e.textContent));
  return r ? r.textContent : '';
}));
await key(page, 'back');
report(errors);
await browser.close();
