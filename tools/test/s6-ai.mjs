// AI live subtitles on the TV interface, against the Gemini stand-in (tools/mock/gemini-live.mjs).
// In a browser the sound comes from the page's own <video> (hls.js); on the TV it comes from
// the native relay, which is tested separately with the Java harness.
import fs from 'node:fs';
import path from 'node:path';
import { launch, key, shot, sleep, waitFor, report } from './tv.mjs';

const { browser, page, errors } = await launch();
await page.addScriptTag({ path: path.resolve('node_modules/hls.js/dist/hls.min.js') });
const text = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((e) => e.textContent).join(' | '), sel);
async function pickRow(label) {
  for (let i = 0; i < 20; i++) {
    const cur = await page.evaluate(() => {
      const f = document.querySelector('.ov .mrow.is-focused .mrow-label, .ov .is-focused .mrow-label');
      return f ? f.textContent : '';
    });
    if (cur === label) return key(page, 'ok');
    await key(page, 'down');
  }
  throw new Error('row not found: ' + label);
}

await waitFor(page, () => document.querySelector('.home .nav-item'), 15000);
await sleep(1500);
await key(page, 'ok'); // Live TV
await waitFor(page, () => document.querySelector('.live .chrow .ch-name'), 8000);
await sleep(800);
await key(page, 'ok'); // preview
await sleep(1500);
await key(page, 'ok'); // full screen
await sleep(3000);
await key(page, 'F7'); // green: AI subtitles on, but there is no key yet
await sleep(600);
console.log('prompt:', await text('.ov .dialog-title'));
await shot(page, 'ai-need-key');
await key(page, 'ok'); // Add my key
await sleep(600);
await shot(page, 'ai-key-dialog');
console.log('key dialog:', await text('.dialog-key .dialog-title'), '| QR:', await page.evaluate(() => !!document.querySelector('.dialog-key .qr svg')));
// the phone page sends a wrong key, then the right one
const send = (k) => fetch('http://127.0.0.1:8090/__emit', { method: 'POST', body: JSON.stringify({ t: 'phone', kind: 'gemini', data: { key: k } }) });
await send('AIzaWRONG_key_0000000000000000000000');
await waitFor(page, () => /Try again/.test((document.querySelector('.key-status') || {}).textContent || ''), 10000);
console.log('wrong key:', await text('.key-status'));
await send('AIzaTEST_valid_key_000000000000000000');
await waitFor(page, () => !document.querySelector('.dialog-key'), 10000);
await sleep(800);
await shot(page, 'ai-starting');
await waitFor(page, () => /subtitle/.test((document.querySelector('.ai-subs') || {}).textContent || ''), 15000);
await sleep(300);
await shot(page, 'ai-subtitles');
const first = await text('.ai-subs .ai-line');
console.log('subtitles:', first);
console.log('banner badges:', await text('.bn-badges'));

// language through the options menu
await key(page, 'menu');
await sleep(500);
await pickRow('AI live subtitles');
await sleep(500);
await shot(page, 'ai-menu');
// timing: Right twice on the Timing row, without leaving the sheet
await key(page, 'down', 2);
await key(page, 'right', 2);
console.log('timing row:', await text('.ov .mrow.is-focused .mrow-val'), '| toast:', await text('.toast'));
await key(page, 'left', 2);
await key(page, 'up', 2);
await pickRow('Translate into');
await sleep(400);
await pickRow('French');
await waitFor(page, () => /\[fr\]/.test((document.querySelector('.ai-subs') || {}).textContent || ''), 15000);
console.log('after French:', await text('.ai-subs .ai-line'));

// zap: a fresh session
await key(page, 'down');
await sleep(6000);
await shot(page, 'ai-after-zap');
console.log('after zap:', await text('.ai-subs .ai-line'));

// off
await key(page, 'F7');
await sleep(1500);
console.log('after off:', JSON.stringify(await text('.ai-subs .ai-line')));

// settings section
await key(page, 'back');
await key(page, 'back');
await sleep(800);
await page.evaluate(() => (location.hash = '#settings'));
await sleep(300);
report(errors);
await browser.close();
