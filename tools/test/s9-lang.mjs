// The interface in French and Arabic: Home, Live TV, Settings and Options.
// LANG=fr|ar; uses the dev host data folder in DATA (default /tmp/iptv-data).
import fs from 'node:fs';
import path from 'node:path';
import { launch, key, shot, sleep, waitFor, report } from './tv.mjs';

const DATA = process.env.DATA || '/tmp/iptv-data';
const LANG = process.env.LANG_UI || 'fr';
const sf = path.join(DATA, 'settings.json');
const s = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : {};
s.uiLang = LANG;
s.startOn = 'home';
fs.writeFileSync(sf, JSON.stringify(s));
const { browser, page, errors } = await launch();
const text = (sel) => page.evaluate((q) => [...document.querySelectorAll(q)].map((e) => e.textContent).join(' | '), sel);
await waitFor(page, () => document.querySelector('.home .nav-item'), 15000);
await sleep(1500);
await shot(page, LANG + '-home');
console.log('home nav:', await text('.home .nav-item'));
await key(page, 'right', 5);
await key(page, 'ok'); // Settings
await waitFor(page, () => document.querySelector('.settings .orow'), 8000);
await sleep(600);
await shot(page, LANG + '-settings');
console.log('settings sections:', await text('.settings .st-nav-item, .settings .st-sec'));
await key(page, 'down', 2);
await sleep(500);
await shot(page, LANG + '-settings-live');
console.log('live rows:', (await text('.settings .orow-label')).slice(0, 300));
report(errors);
await browser.close();
