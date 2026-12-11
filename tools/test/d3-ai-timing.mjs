// AI subtitles timing in the Windows app: sound is read ahead of playback and sent to
// Gemini just before it is heard. Same helpers as d2-ai-subtitles.mjs (key already saved there,
// or a built-in key).
import { launch, shot, sleep, waitFor, report } from './tv.mjs';

const { browser, page, errors } = await launch({ url: 'http://127.0.0.1:8095/?s=s3cret', viewport: { width: 1280, height: 720, deviceScaleFactor: 1 } });
const click = async (sel, i = 0) => {
  await page.waitForSelector(sel, { visible: true, timeout: 15000 });
  const els = await page.$$(sel);
  await els[i].click();
  await sleep(500);
};
await sleep(1500);
if (await page.$('.setup .field')) {
  await page.type('input[name=server]', '127.0.0.1:8091');
  await page.type('input[name=user]', 'demo');
  await page.type('input[name=pass]', 'demo123');
  await click('.setup .btn.primary');
}
await waitFor(page, () => document.querySelector('.live .chrow .ch-name') && document.querySelector('.live .chrow .ch-name').textContent, 90000);
await sleep(1000);
await click('.live .chrow', 1);
await sleep(2500);
await click('.live .hole');
await sleep(2000);
const on = await page.evaluate(() => !!(window.__aiSubs && window.__aiSubs.status && window.__aiSubs.status !== 'off'));
if (!on) await page.keyboard.press('c');
await waitFor(page, () => document.querySelectorAll('.player .ai-subs .ai-line').length > 0, 20000);
// a new channel while subtitles are on: the sound is read from its very first segment
await page.keyboard.press('ArrowRight');
await sleep(4000);
// record when each chunk is sent, versus the picture's clock and the chunk's own time
await page.evaluate(() => {
  const ai = window.__aiSubs;
  window.__sent = [];
  const orig = ai.chunk.bind(ai);
  const rel = ai.release.bind(ai);
  ai.release = (gen) => {
    const before = ai.ahead.map((c) => c.t);
    rel(gen);
    const after = new Set(ai.ahead.map((c) => c.t));
    for (const t of before) if (!after.has(t)) window.__sent.push({ t, now: ai.video.currentTime });
  };
  void orig;
});
await sleep(6000);
const r = await page.evaluate(() => {
  const ai = window.__aiSubs;
  const s = window.__sent.slice(-30);
  const leads = s.map((x) => x.t - x.now);
  const avg = leads.reduce((a, b) => a + b, 0) / (leads.length || 1);
  const buffered = ai.ahead.length ? ai.ahead[ai.ahead.length - 1].t - ai.video.currentTime : 0;
  return { mode: ai.mode, stats: ai.stream && ai.stream.stats, sent: window.__sent.length, avgLeadS: +avg.toFixed(2), wantLeadS: ai.leadMs / 1000, readAheadS: +buffered.toFixed(1) };
});
console.log('default timing:', JSON.stringify(r));
// ] three times: 0.75 s later
await page.mouse.move(640, 360);
for (let i = 0; i < 3; i++) await page.keyboard.press(']');
await sleep(400);
await shot(page, 'ai-timing-bar');
console.log('bar:', await page.evaluate(() => document.querySelector('.ai-timing').innerText.replace(/\n/g, ' | ')));
await page.evaluate(() => (window.__sent = []));
await sleep(5000);
const r2 = await page.evaluate(() => {
  const s = window.__sent.slice(-30);
  const leads = s.map((x) => x.t - x.now);
  return { avgLeadS: +(leads.reduce((a, b) => a + b, 0) / (leads.length || 1)).toFixed(2), wantLeadS: window.__aiSubs.leadMs / 1000 };
});
console.log('after 0.75 s later:', JSON.stringify(r2));
for (let i = 0; i < 3; i++) await page.keyboard.press('[');
console.log('back to:', await page.evaluate(() => document.querySelector('.ai-ttext').textContent));
report(errors);
await browser.close();
