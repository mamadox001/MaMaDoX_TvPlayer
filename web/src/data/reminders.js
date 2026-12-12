// Programme reminders: pick a future show in the TV guide; when it starts, a notice offers to
// switch to the channel and does so after a short countdown unless dismissed.
import { h, fmtClock, fmtDay, nowSec } from '../util.js';
import { tr } from '../i18n/index.js';
import { App } from '../ui/app.js';
import { Store } from '../store.js';
import { Session, Playlists } from './session.js';

const NOTICE_EARLY = 30; // seconds before the start the notice appears
const COUNTDOWN = 15; // seconds before it switches by itself
let goTo = null; // set by the app: (ch) => opens the player on that channel

function data() {
  return Store.get('reminders', { list: [] });
}

const keyOf = (pid, chId, start) => `${pid}|${chId}|${start}`;

export const Reminders = {
  /** How the app opens a channel (kept out of this module to avoid an import cycle). */
  onWatch(fn) {
    goTo = fn;
  },
  list() {
    const now = nowSec();
    return data().list.filter((r) => r.stop > now).sort((a, b) => a.start - b.start);
  },
  has(ch, p) {
    const pid = Session.pl && Session.pl.id;
    const k = keyOf(pid, ch.id, p.start);
    return data().list.some((r) => r.key === k);
  },
  toggle(ch, p) {
    const d = data();
    const pid = Session.pl && Session.pl.id;
    const k = keyOf(pid, ch.id, p.start);
    const i = d.list.findIndex((r) => r.key === k);
    if (i >= 0) {
      d.list.splice(i, 1);
      Store.set('reminders', d);
      return false;
    }
    // old ones go when a new one is added
    const now = nowSec();
    d.list = d.list.filter((r) => r.stop > now);
    d.list.push({ key: k, pid, chId: ch.id, chName: ch.name, chNum: ch.num || '', title: p.title || 'Programme', start: p.start, stop: p.stop });
    Store.set('reminders', d);
    return true;
  },
  remove(key) {
    const d = data();
    d.list = d.list.filter((r) => r.key !== key);
    Store.set('reminders', d);
  },
  /** "Today at 20:00" style text. */
  when(r) {
    const day = fmtDay(r.start);
    return day === tr('Today') ? tr(`Today at ${fmtClock(r.start)}`) : tr(`${day} at ${fmtClock(r.start)}`);
  },
};

// ------------------------------------------------------------------ the notice

let showing = null;

function check() {
  // not on top of another dialog: it comes once that one is closed
  if (showing || App.overlays.length) return;
  const now = nowSec();
  const d = data();
  const due = d.list.find((r) => !r.done && r.start - NOTICE_EARLY <= now && r.stop > now);
  if (!due) return;
  due.done = true;
  Store.set('reminders', d);
  notice(due);
}

function notice(r) {
  const samePl = Session.pl && Session.pl.id === r.pid;
  const pl = Playlists.get(r.pid);
  const count = h('div.dialog-msg');
  const labels = samePl ? ['Watch now', 'Dismiss'] : ['OK'];
  const btns = labels.map((l, i) => h('div.btn' + (i === 0 ? '.is-focused' : ''), { text: l }));
  let index = 0;
  let left = COUNTDOWN;
  const title = `${r.title} ${r.start > nowSec() ? 'is about to start' : 'has started'}`;
  const where = `${r.chNum ? r.chNum + '  ' : ''}${r.chName}, ${fmtClock(r.start)} to ${fmtClock(r.stop)}`;
  const ov = {
    el: h('div.ov.ov-dialog', null, h('div.ov-dim'), h('div.dialog.dialog-remind', null, h('div.dialog-kicker', { text: 'Reminder' }), h('div.dialog-title', { text: title }), h('div.dialog-msg', { text: where }), count, h('div.dialog-btns', null, btns))),
    key(ev) {
      if (ev.key === 'left' || ev.key === 'right') {
        index = Math.max(0, Math.min(btns.length - 1, index + (ev.key === 'left' ? -1 : 1)));
        btns.forEach((b, i) => b.classList.toggle('is-focused', i === index));
      } else if (ev.key === 'ok') {
        if (samePl && index === 0) watch();
        else close();
      } else if (ev.key === 'back') close();
      return true;
    },
  };
  function close() {
    clearInterval(timer);
    App.closeOverlay(ov);
    showing = null;
    setTimeout(check, 500); // another one may be due too
  }
  function watch() {
    close();
    const live = Session.catalog && Session.catalog.get('live');
    const ch = live && live.byId.get(r.chId);
    if (ch && goTo) goTo(ch);
    else App.toast(`${r.chName} is no longer in this playlist`);
  }
  const paint = () => {
    count.textContent = samePl ? `Switching to ${r.chName} in ${left} s` : `It is on your playlist ${pl ? pl.name : 'that is not open'}. Open it from Settings to watch.`;
  };
  const timer = samePl
    ? setInterval(() => {
        left--;
        if (left <= 0) watch();
        else paint();
      }, 1000)
    : 0;
  paint();
  showing = ov;
  App.openOverlay(ov);
}

setInterval(check, 10000);
setTimeout(check, 3000);
