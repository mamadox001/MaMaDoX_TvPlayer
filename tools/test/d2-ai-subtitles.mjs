// AI subtitles in the Windows app, against the local Gemini stand-in (tools/mock/gemini-live.mjs).
// Helper: MAMADOX_GEMINI_TEST_URL=http://127.0.0.1:8099/ PORT=8095 SECRET=s3cret node desktop/run-local.js <data>
import { launch, shot, sleep, waitFor, report } from './tv.mjs';

const { browser, page, errors } = await launch({ url: 'http://127.0.0.1:8095/?s=s3cret', viewport: { width: 1280, height: 720, deviceScaleFactor: 1 } });
const click = async (sel, i = 0) => {
  await page.waitForSelector(sel, { visible: true, timeout: 15000 });
  const els = await page.$$(sel);
  await els[i].click();
  await sleep(500);
};
const subs = () => page.evaluate(() => [...document.querySelectorAll('.player .ai-subs .ai-line')].map((e) => e.textContent));

if (await page.$('.setup .field')) {
  await page.type('input[name=server]', '127.0.0.1:8091');
  await page.type('input[name=user]', 'demo');
  await page.type('input[name=pass]', 'demo123');
  await click('.setup .btn.primary');
}
await waitFor(page, () => document.querySelector('.live .chrow .ch-name') && document.querySelector('.live .chrow .ch-name').textContent, 90000);
await sleep(1500);
await click('.live .chrow', 1);
await sleep(2500);
await click('.live .hole');
await sleep(2000);

// 1. switch on without a key: asks for one; a wrong key is refused
await page.keyboard.press('c');
await waitFor(page, () => document.querySelector('.ov.dlg input.field'), 5000);
await page.type('.ov.dlg input.field', 'AIzaWRONG_key_00000000000000000000');
await click('.ov.dlg .btn.primary');
await waitFor(page, () => /did not work/.test(document.body.innerText), 10000);
console.log('wrong key refused:', await page.evaluate(() => document.querySelector('.ov.dlg .dlg-msg').textContent));
await shot(page, 'ai-badkey');
await click('.ov.dlg .btn.primary');
// 2. correct key
await page.keyboard.press('c');
await waitFor(page, () => document.querySelector('.ov.dlg input.field'), 5000);
await page.type('.ov.dlg input.field', 'AIzaTEST_valid_key_000000000000000000');
await click('.ov.dlg .btn.primary');
await waitFor(page, () => document.querySelectorAll('.player .ai-subs .ai-line').length > 0, 20000);
await sleep(1500);
console.log('subtitles:', await subs());
await page.mouse.move(10, 10);
await shot(page, 'ai-subs-on');
await sleep(5000);
console.log('after silence check, lines:', (await subs()).length);
// 3. language change via the menu
await page.mouse.move(600, 300);
await click('.player .ai-btn');
await page.evaluate(() => [...document.querySelectorAll('.ov.sheet .srow')].find((r) => /French/.test(r.textContent)).click());
await sleep(4500);
console.log('after French:', await subs());
// 4. change channel: a new session
await page.keyboard.press('ArrowRight');
await sleep(5000);
console.log('after zap:', await subs());
await shot(page, 'ai-subs-zap');
// 5. off
await page.keyboard.press('c');
await sleep(1500);
console.log('off, lines:', (await subs()).length, 'status', await page.evaluate(() => document.querySelector('.ai-btn').className));
// the helper refuses AI calls without the app's secret
console.log('no-secret status:', await page.evaluate(() => fetch('/ai/status').then((r) => r.status)));
report(errors);
await browser.close();
