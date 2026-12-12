// Settings > Backup and sync and Live TV (pause live TV) render, and the pause key offers to
// turn pause live TV on. Uses the dev host data folder.
import { launch, key, shot, sleep, waitFor, report } from './tv.mjs';

const { browser, page, errors } = await launch();
const text = (q) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent).join(' | '), q);
await waitFor(page, () => document.querySelector('.home .nav-item'), 15000);
await sleep(1200);
await key(page, 'right', 5);
await key(page, 'ok');
await waitFor(page, () => document.querySelector('.settings .orow'), 8000);
await sleep(500);
const secs = await page.evaluate(() => [...document.querySelectorAll('.settings .st-nav-item, .settings .st-sec')].map((e) => e.textContent));
const bi = secs.indexOf('Backup and sync');
await key(page, 'down', bi);
await sleep(500);
await shot(page, 'settings-backup');
console.log('backup rows:', await text('.settings .orow-label'));
await key(page, 'right');
await key(page, 'ok'); // back up to phone
await sleep(600);
await shot(page, 'backup-qr');
console.log('dialog:', await text('.dialog-key .dialog-title'), '| QR', await page.evaluate(() => !!document.querySelector('.dialog-key .qr svg')));
await key(page, 'ok');
// restore: a file sent from the phone page
await key(page, 'down');
await key(page, 'ok');
await sleep(500);
await fetch('http://127.0.0.1:8090/__emit', { method: 'POST', body: JSON.stringify({ t: 'phone', kind: 'restore', data: { text: '{"hello":1}' } }) });
await sleep(500);
console.log('bad file:', await text('.key-status'));
await key(page, 'ok');
report(errors);
await browser.close();
