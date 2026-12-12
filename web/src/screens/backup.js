// Settings > Backup and sync: back up to a phone, restore from it, and pair TVs on the same
// Wi-Fi so favorites, watch history and resume points follow you from one to another.
import { h } from '../util.js';
import { App } from '../ui/app.js';
import { Menu, confirm, askPin } from '../ui/dialogs.js';
import { Native, events } from '../native.js';
import { settings, saveSettings } from '../store.js';
import { backupData, readBackup, applyBackup, Sync, startSync, stopSync } from '../data/sync.js';
import qrcode from 'qrcode-generator';

/** A code for a page on the phone. Resolves when closed. */
function phoneDialog(title, page, text, onPhone) {
  return new Promise((resolve) => {
    const link = Native.phoneLink(page);
    const qr = h('div.qr');
    if (link) {
      try {
        const q = qrcode(0, 'M');
        q.addData(link);
        q.make();
        qr.innerHTML = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
      } catch (e) {
        qr.textContent = '';
      }
    }
    const status = h('div.key-status');
    const btn = h('div.btn.is-focused', { text: 'Close' });
    const body = link
      ? h('div.key-body', null, qr, h('div.key-steps', null, h('p', { text }), h('div.key-url', { text: link.replace(/^http:\/\//, '') }), status))
      : h('div.key-body', null, h('div.key-steps', null, h('p', { text: 'Connect the TV to your network to use this.' })));
    const off = events.on('phone', (m) => onPhone && onPhone(m, ctl));
    const ov = {
      el: h('div.ov.ov-dialog', null, h('div.ov-dim'), h('div.dialog.dialog-key', null, h('div.dialog-title', { text: title }), body, h('div.dialog-btns', null, btn))),
      key(ev) {
        if (ev.key === 'ok' || ev.key === 'back') ctl.close();
        return true;
      },
    };
    const ctl = {
      say: (t, err) => {
        status.textContent = t;
        status.className = 'key-status' + (err ? ' is-err' : '');
      },
      close() {
        off();
        Native.phoneSetup(false);
        App.closeOverlay(ov);
        resolve();
      },
    };
    App.openOverlay(ov);
  });
}

function backupToPhone() {
  Native.phoneOffer(JSON.stringify(backupData()));
  return phoneDialog('Back up to your phone', 'backup', 'On your phone (same Wi-Fi as this TV), scan the code and save the file. It holds your playlists with their logins, so keep it private.');
}

function restoreFromPhone() {
  return phoneDialog('Restore from your phone', 'restore', 'On your phone (same Wi-Fi as this TV), scan the code and pick the MaMaDoX backup file. You confirm here before anything changes.', (m, ctl) => {
    if (m.kind !== 'restore') return;
    let d;
    try {
      d = readBackup((m.data && m.data.text) || '');
    } catch (e) {
      ctl.say(e.message, true);
      return;
    }
    ctl.close();
    const n = d.playlists.list.length;
    confirm('Restore this backup?', `${n} playlist${n === 1 ? '' : 's'}, settings, favorites and watch history replace what is on this TV now. The app restarts and loads the channels again.`, [{ label: 'Restore', value: 1 }, { label: 'Cancel', value: 0 }]).then((v) => v && applyBackup(d));
  });
}

function pairMenu(screen) {
  const st = Sync.status();
  const paired = new Set((st.paired || []).map((p) => p.id));
  const found = (st.found || []).filter((p) => !paired.has(p.id));
  if (!found.length) {
    confirm('No other TV found', 'Open MaMaDoX TvPlayer on the other TV, turn on Sync with other TVs there too (Settings > Backup and sync), and keep both on the same Wi-Fi. Then try again.', [{ label: 'OK', value: 1 }]);
    return;
  }
  new Menu('Pair a TV', found.map((p) => ({ label: p.name, sub: p.ip, icon: 'tv', action: () => setTimeout(() => pairWith(screen, p), 0) }))).open();
}

function pairWith(screen, p) {
  Sync.pairStart(p.id).then(
    () => askPin(`Code shown on ${p.name}`, `Type the 4 digits that ${p.name} shows now.`).then((code) => {
      if (!code) return;
      Sync.pairFinish(p.id, code).then(
        () => {
          App.toast(`Paired with ${p.name}`);
          Sync.now().then(() => screen.refresh());
        },
        (e) => App.toast(e.message)
      );
    }),
    (e) => App.toast(e.message)
  );
}

function pairedMenu(screen, p) {
  new Menu(p.name, [
    { label: 'Sync now', sub: 'Favorites, watch history and resume points', icon: 'refresh', action: () => {
      Sync.now().then((n) => {
        App.toast(n ? 'Synced' : 'Already up to date');
        screen.refresh();
      });
    } },
    { label: 'Copy everything from this TV', sub: 'Playlists, settings and history replace what is on this TV', icon: 'tv', action: () => {
      Sync.fetch(p.id, 'full').then(
        (d) => {
          let b;
          try {
            b = readBackup(JSON.stringify(d));
          } catch (e) {
            return App.toast(e.message);
          }
          confirm(`Copy everything from ${p.name}?`, `Its ${b.playlists.list.length} playlist(s), settings and history replace what is on this TV now. The app restarts.`, [{ label: 'Copy', value: 1 }, { label: 'Cancel', value: 0 }]).then((v) => v && applyBackup(b));
        },
        (e) => App.toast(e.message)
      );
    } },
    { label: 'Unpair', icon: 'trash', danger: true, action: () => {
      Sync.unpair(p.id);
      App.toast(`${p.name} unpaired`);
      screen.refresh();
    } },
  ]).open();
}

export function backupRows(screen) {
  const s = settings();
  const rows = [
    { label: 'Back up to your phone', sub: 'Saves playlists, settings, favorites and watch history as a file on your phone.', icon: 'phone', action: () => backupToPhone() },
    { label: 'Restore from your phone', sub: 'Puts a backup file from your phone back on this TV, or on a new one.', icon: 'phone', action: () => restoreFromPhone() },
    { label: 'Sync with other TVs', sub: 'TVs on this Wi-Fi share favorites, watch history and resume points. Each TV is paired once with a code; nothing leaves your home network.', value: s.lanSync ? 'On' : 'Off', icon: 'refresh', action: () => {
      s.lanSync = !s.lanSync;
      saveSettings();
      if (s.lanSync) startSync();
      else stopSync();
      setTimeout(() => screen.refresh(), 600);
    } },
  ];
  if (!s.lanSync) return rows;
  const st = Sync.status();
  rows.push({ label: 'This TV', sub: 'The name other TVs see', value: st.name || '', icon: 'tv', action: () => false });
  for (const p of st.paired || []) rows.push({ label: p.name, sub: p.online ? 'Paired, on the network' : 'Paired, not found on the network now', value: p.online ? 'Online' : 'Offline', icon: 'tv', action: () => pairedMenu(screen, p) });
  rows.push({ label: 'Pair a TV', sub: 'Then pick “Copy everything from this TV” to set up a new TV in one go.', icon: 'plus', action: () => pairMenu(screen) });
  return rows;
}

// another TV asks to pair: show the code here
let codeOv = null;
Sync.onEvent((m) => {
  if (m.ev === 'code') {
    if (codeOv) App.closeOverlay(codeOv);
    const btn = h('div.btn.is-focused', { text: 'Close' });
    codeOv = {
      el: h('div.ov.ov-dialog', null, h('div.ov-dim'), h('div.dialog', null, h('div.dialog-title', { text: `${m.from} wants to sync with this TV` }), h('div.dialog-msg', { text: 'Type this code on that TV:' }), h('div.pair-code', { text: m.code }), h('div.dialog-btns', null, btn))),
      key(ev) {
        if (ev.key === 'ok' || ev.key === 'back') {
          App.closeOverlay(codeOv);
          codeOv = null;
        }
        return true;
      },
    };
    App.openOverlay(codeOv);
    setTimeout(() => {
      if (codeOv) {
        App.closeOverlay(codeOv);
        codeOv = null;
      }
    }, 120000);
  } else if (m.ev === 'paired') {
    if (codeOv) App.closeOverlay(codeOv);
    codeOv = null;
    App.toast(`Paired with ${m.name}`);
  }
});
