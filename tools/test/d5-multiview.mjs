// Windows app: multi-view with two channels, sound on the selected one.
import { launch, shot, sleep, waitFor, report } from './tv.mjs';

const { browser, page, errors } = await launch({ url: 'http://127.0.0.1:8095/?s=s3cret', viewport: { width: 1280, height: 720, deviceScaleFactor: 1 } });
const click = async (sel, i = 0) => {
  await page.waitForSelector(sel, { visible: true, timeout: 15000 });
  await (await page.$$(sel))[i].click();
  await sleep(500);
};
await sleep(1500);
if (await page.$('.setup .field')) {
  await page.type('input[name=server]', '127.0.0.1:8091');
  await page.type('input[name=user]', 'demo');
  await page.type('input[name=pass]', 'demo123');
  await click('.setup .btn.primary');
}
await waitFor(page, () => document.querySelector('.live .chrow .ch-name'), 90000);
await click('.live .chrow', 1);
await sleep(1500);
await click('.live .hole');
await sleep(2500);
await page.mouse.move(600, 300);
await page.mouse.move(620, 320);
await sleep(300);
console.log('button:', await page.evaluate(() => { const b = document.querySelector('.mv-open'); return b ? getComputedStyle(b).display + ' ' + b.getBoundingClientRect().width + ' in ' + b.parentElement.className : 'missing'; }));
await page.evaluate(() => document.querySelector('.mv-open').click());
await sleep(2500);
await shot(page, 'after-open');
console.log('page:', await page.evaluate(() => { const g = document.querySelector('.mv-grid'); return g ? 'grid ' + g.getBoundingClientRect().height + ' tiles ' + document.querySelectorAll('.mv-tile').length + ' page ' + g.parentElement.className : 'no grid'; }));
await page.evaluate(() => document.querySelectorAll('.mv-tile .mv-add')[1].click()); // second screen
await sleep(600);
console.log('picker:', await page.evaluate(() => [...document.querySelectorAll('.sheet .sh-item, .sheet button')].map((e) => e.textContent).slice(0, 6).join(' | ')));
const items = await page.$$('.sheet .sh-item, .sheet button');
await items[1].click(); // the first quick channel
await sleep(5000);
const st = await page.evaluate(() => [...document.querySelectorAll('.mv-tile')].map((t) => {
  const v = t.querySelector('video');
  return { ch: t.querySelector('.mv-name').textContent, time: +v.currentTime.toFixed(1), muted: v.muted, sound: t.classList.contains('is-sound'), err: t.querySelector('.mv-err').textContent };
}));
console.log(JSON.stringify(st));
await shot(page, 'multiview');
// sound to the second screen
await page.evaluate(() => document.querySelectorAll('.mv-tile')[1].click());
await sleep(300);
console.log('sound on:', await page.evaluate(() => [...document.querySelectorAll('.mv-tile')].map((t) => !t.querySelector('video').muted).join(',')));
await click('.mv-btn');
console.log('layout:', await page.evaluate(() => document.querySelector('.mv-btn').textContent + ', visible tiles ' + [...document.querySelectorAll('.mv-tile')].filter((t) => t.style.display !== 'none').length));
report(errors);
await browser.close();
