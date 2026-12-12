// Sleep timer: stops playback after a while, with a "Still watching?" warning a minute
// before. Lives outside the player screen so it keeps running across channels and screens.
import { h } from '../util.js';
import { App } from '../ui/app.js';
import { Video } from './video.js';

const WARN_MS = 60000;
let at = 0; // when playback stops (ms), 0 = off
let warned = null; // the warning overlay while it is shown
let timer = 0;

export const Sleep = {
  /** Minutes left, rounded up; 0 when off. */
  left() {
    return at ? Math.max(1, Math.ceil((at - Date.now()) / 60000)) : 0;
  },
  /** ms from now, or 0 to switch off. */
  set(ms) {
    at = ms ? Date.now() + ms : 0;
    closeWarning();
    clearInterval(timer);
    if (at) timer = setInterval(tick, 1000);
  },
  get on() {
    return !!at;
  },
};

function tick() {
  if (!at) return;
  const left = at - Date.now();
  if (left <= 0) return stopNow();
  if (left <= WARN_MS && !warned) showWarning();
  if (warned) warned.count.textContent = `Playback stops in ${Math.ceil(left / 1000)} s`;
}

function stopNow() {
  Sleep.set(0);
  Video.stop();
  // back to the first screen: nothing keeps playing in a preview either
  while (App.stack.length > 1) App.pop();
  App.toast('Sleep timer: playback stopped', 'long');
}

function showWarning() {
  const count = h('div.dialog-msg');
  const btns = [h('div.btn.is-focused', { text: 'Keep watching (30 min more)' }), h('div.btn', { text: 'Stop now' })];
  let index = 0;
  const ov = {
    el: h('div.ov.ov-dialog', null, h('div.ov-dim'), h('div.dialog', null, h('div.dialog-title', { text: 'Still watching?' }), count, h('div.dialog-btns', null, btns))),
    key(ev) {
      if (ev.key === 'left' || ev.key === 'right') {
        index = ev.key === 'left' ? 0 : 1;
        btns.forEach((b, i) => b.classList.toggle('is-focused', i === index));
      } else if (ev.key === 'ok') {
        if (index === 0) {
          Sleep.set(30 * 60000);
          App.toast('Sleep timer: 30 more minutes');
        } else stopNow();
      } else if (ev.key === 'back') {
        Sleep.set(30 * 60000);
        App.toast('Sleep timer: 30 more minutes');
      }
      return true;
    },
  };
  warned = { ov, count };
  App.openOverlay(ov);
}

function closeWarning() {
  if (!warned) return;
  const w = warned;
  warned = null;
  App.closeOverlay(w.ov);
}
