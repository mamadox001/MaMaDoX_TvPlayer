// Backup to a phone, restore from it, and sync between TVs on the same Wi-Fi.
// A backup holds playlists (with logins), settings, favorites, watch history and reminders.
// Sync shares only favorites, watch history and resume points, per playlist, matched by
// server and login (or M3U link) so two TVs with the same subscription line up.
import { Native, events } from '../native.js';
import { Store, settings } from '../store.js';
import { Session, Playlists } from './session.js';

// ------------------------------------------------------------------ backup / restore

export function backupData() {
  const pls = Playlists.list();
  const libs = {};
  for (const p of pls) libs[p.id] = Store.get('lib-' + p.id, null);
  return { app: 'mamadox-tvplayer', v: 1, created: Date.now(), playlists: Store.get('playlists', { list: [], active: null }), settings: settings(), libs, reminders: Store.get('reminders', { list: [] }) };
}

/** Checks a backup file; returns a short description or throws. */
export function readBackup(text) {
  let d;
  try {
    d = JSON.parse(text);
  } catch (e) {
    throw new Error('This is not a MaMaDoX backup file.');
  }
  if (!d || d.app !== 'mamadox-tvplayer' || !d.playlists || !Array.isArray(d.playlists.list)) throw new Error('This is not a MaMaDoX backup file.');
  return d;
}

/** Replaces this TV's playlists, settings and history with the backup's, then restarts. */
export function applyBackup(d) {
  const pl = d.playlists;
  // channel lists are not in the backup: each playlist loads again on start
  for (const p of pl.list) p.synced = {};
  Store.set('playlists', pl);
  if (d.settings) Store.set('settings', Object.assign({}, settings(), d.settings));
  for (const id in d.libs || {}) if (d.libs[id]) Store.set('lib-' + id, d.libs[id]);
  if (d.reminders) Store.set('reminders', d.reminders);
  Store.flush();
  setTimeout(() => location.reload(), 200);
}

// ------------------------------------------------------------------ sync between TVs

const identity = (p) => (p.type === 'xtream' ? `x|${String(p.base || '').toLowerCase().replace(/\/+$/, '')}|${p.user}` : `m|${p.url}`);

function shareData() {
  const out = [];
  for (const p of Playlists.list()) {
    const lib = Store.get('lib-' + p.id, null);
    if (!lib) continue;
    out.push({ key: identity(p), fav: lib.fav, favT: lib.favT || {}, progress: lib.progress, watching: lib.watching, recent: lib.recent, recentT: lib.recentT || 0, lastChannel: lib.lastChannel });
  }
  return { id: 'mamadox-sync', v: 1, libs: out };
}

/** Takes what is newer from another TV. Returns true when something changed. */
export function merge(remote) {
  if (!remote || !Array.isArray(remote.libs)) return false;
  let changed = false;
  for (const r of remote.libs) {
    const p = Playlists.list().find((x) => identity(x) === r.key);
    if (!p) continue;
    const live = Session.lib && Session.pl && Session.pl.id === p.id ? Session.lib : null;
    const d = live ? live.d : Store.get('lib-' + p.id, null);
    if (!d) continue;
    let ch = false;
    d.favT = d.favT || {};
    for (const type of ['live', 'vod', 'series']) {
      const lt = d.favT[type] || (d.favT[type] = {});
      const rt = (r.favT && r.favT[type]) || {};
      const list = d.fav[type] || (d.fav[type] = []);
      for (const id in rt) {
        const theirs = rt[id];
        const mine = lt[id];
        if (mine && mine[0] >= theirs[0]) continue;
        lt[id] = theirs;
        const i = list.indexOf(id);
        if (theirs[1] && i < 0) list.unshift(id);
        if (!theirs[1] && i >= 0) list.splice(i, 1);
        ch = true;
      }
      // favorites from before change times were kept
      for (const id of (r.fav && r.fav[type]) || []) {
        if (!rt[id] && !lt[id] && list.indexOf(id) < 0) {
          list.push(id);
          ch = true;
        }
      }
    }
    for (const k in r.progress || {}) {
      const a = d.progress[k];
      const b = r.progress[k];
      if (b && (!a || (b.t || 0) > (a.t || 0))) {
        d.progress[k] = b;
        ch = true;
      }
    }
    if (Array.isArray(r.watching)) {
      const byK = {};
      for (const w of d.watching.concat(r.watching)) if (!byK[w.k] || (w.t || 0) > (byK[w.k].t || 0)) byK[w.k] = w;
      const merged = Object.keys(byK).map((k) => byK[k]).sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 40);
      if (JSON.stringify(merged) !== JSON.stringify(d.watching)) {
        d.watching = merged;
        ch = true;
      }
    }
    if ((r.recentT || 0) > (d.recentT || 0) && Array.isArray(r.recent)) {
      d.recent = r.recent.slice(0, 40);
      d.recentT = r.recentT;
      ch = true;
    }
    if (ch) {
      changed = true;
      if (live) live.save();
      else Store.set('lib-' + p.id, d);
    }
  }
  return changed;
}

let reqId = 0;
const waiting = {};
const listeners = [];

events.on('sync', (m) => {
  if (m.id && waiting[m.id]) {
    const w = waiting[m.id];
    delete waiting[m.id];
    if (m.ok) w.resolve(m.data);
    else w.reject(new Error(m.error || 'The other TV did not answer.'));
    return;
  }
  for (const f of listeners) f(m);
});

function ask(fn) {
  return new Promise((resolve, reject) => {
    const id = 's' + ++reqId;
    waiting[id] = { resolve, reject };
    setTimeout(() => {
      if (waiting[id]) {
        delete waiting[id];
        reject(new Error('The other TV did not answer.'));
      }
    }, 30000);
    fn(id);
  });
}

export const Sync = {
  on: () => !!settings().lanSync,
  status: () => Native.syncStatus(),
  onEvent(f) {
    listeners.push(f);
  },
  enable(on) {
    Native.syncEnable(on);
    if (on) Sync.share();
  },
  share() {
    try {
      Native.syncShare(JSON.stringify(shareData()), JSON.stringify(backupData()));
    } catch (e) {
      /* nothing to share yet */
    }
  },
  pairStart: (peer) => ask((id) => Native.syncPair(id, peer, 'start')),
  pairFinish: (peer, code) => ask((id) => Native.syncPair(id, peer, 'finish', code)),
  unpair: (peer) => Native.syncUnpair(peer),
  fetch: (peer, what) => ask((id) => Native.syncFetch(id, peer, what)).then((t) => JSON.parse(t)),
  /** Pulls from every paired TV that is on; returns how many changed something here. */
  now() {
    const st = Sync.status();
    const online = (st.paired || []).filter((p) => p.online);
    return Promise.all(online.map((p) => Sync.fetch(p.id, 'data').then((d) => (merge(d) ? 1 : 0), () => 0))).then((r) => r.reduce((a, b) => a + b, 0));
  },
};

// while sync is on: share what changed, and take what the other TVs changed
let timer = 0;
export function startSync() {
  clearInterval(timer);
  if (!Sync.on()) return;
  Sync.enable(true);
  const tick = () => {
    Sync.share();
    Sync.now().then((n) => {
      if (n) Sync.share();
    });
  };
  setTimeout(tick, 4000);
  timer = setInterval(tick, 60000);
}

export function stopSync() {
  clearInterval(timer);
  Native.syncEnable(false);
}
