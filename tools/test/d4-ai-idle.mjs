// AI subtitles close the Gemini session after a minute without sound (paused) and reopen
// it when the sound comes back. Same helpers as d3-ai-timing.mjs.
import { launch, sleep, waitFor, report } from './tv.mjs';

const { browser, page, errors } = await launch({ url: 'http://127.0.0.1:8095/?s=s3cret', viewport: { width: 1280, height: 720, deviceScaleFactor: 1 } });
const click = async (sel, i = 0) => {
  await page.waitForSelector(sel, { visible: true, timeout: 15000 });
  await (await page.$$(sel))[i].click();
  await sleep(500);
};
await waitFor(page, () => document.querySelector('.live .chrow .ch-name'), 60000);
await click('.live .chrow', 1);
await sleep(2000);
await click('.live .hole');
await sleep(1500);
if (!(await page.evaluate(() => window.__aiSubs && window.__aiSubs.status !== 'off'))) await page.keyboard.press('c');
await page.keyboard.press('ArrowRight');
await waitFor(page, () => window.__aiSubs.status === 'on', 20000);
await sleep(3000);
await page.evaluate(() => document.querySelector('video').pause());
console.log('paused, status', await page.evaluate(() => window.__aiSubs.status));
await sleep(64000);
console.log('after 64 s paused:', await page.evaluate(() => window.__aiSubs.status));
await page.evaluate(() => document.querySelector('video').play());
await waitFor(page, () => window.__aiSubs.status === 'on', 20000);
await waitFor(page, () => document.querySelectorAll('.player .ai-subs .ai-line').length > 0, 20000);
console.log('playing again:', await page.evaluate(() => window.__aiSubs.status), '|', await page.evaluate(() => document.querySelector('.player .ai-subs').textContent));
report(errors);
await browser.close();
