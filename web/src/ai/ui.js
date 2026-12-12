// AI live subtitles: the player's menu, the Settings section and the key entry dialog.
import { h } from '../util.js';
import { App } from '../ui/app.js';
import { Menu, pick, confirm } from '../ui/dialogs.js';
import { Keyboard } from '../ui/keyboard.js';
import { Video } from '../player/video.js';
import { isAndroid, Native, events } from '../native.js';
import qrcode from 'qrcode-generator';
import { settings } from '../store.js';
import { LANGUAGES, TIMINGS, langName, timingLabel, aiOn, aiLang, aiCanRead, setAi, setLang, setDelay, AiKey, learnedLatency } from './subtitles.js';

const PRIVACY = "Uses Google Gemini. While it is on, the channel's sound is sent to Google to be translated.";

function chooseLang() {
  return pick('Translate into', LANGUAGES.map((l) => ({ value: l[0], label: l[1] })), aiLang());
}

function chooseTiming() {
  return pick('Subtitle timing', TIMINGS.map((ms) => ({ value: ms, label: timingLabel(ms), sub: ms ? '' : 'Subtitles appear with the speech' })), settings().aiDelay || 0, { sub: `Automatic allows ${Math.round(learnedLatency() / 100) / 10} s for the translation, measured as you watch. Move subtitles if they still come too early or too late.` });
}

/** Switches AI subtitles on or off from the player. */
const hasKey = () => !!AiKey.status().hasKey;

/**
 * Turning AI subtitles on without a key: a short explanation, then the key dialog.
 * Resolves true when a key is there (already, or just added).
 */
export function needKey() {
  if (hasKey()) return Promise.resolve(true);
  return confirm(
    'AI subtitles need your Gemini API key',
    'AI subtitles use Google Gemini with your own API key. Get a free key at aistudio.google.com/apikey, then add it here. The key is saved only on this TV.',
    [{ label: 'Add my key', value: 'add' }, { label: 'Not now', value: null }]
  ).then((v) => (v === 'add' ? keyDialog() : false));
}

export function toggleAi(page) {
  if (!aiOn() && !hasKey()) {
    needKey().then((ok) => ok && !aiOn() && toggleAi(page));
    return;
  }
  const on = !aiOn();
  setAi(on);
  App.toast(on ? `AI subtitles on, in ${langName(aiLang())}` : 'AI subtitles off');
  // the native player hands over a stream's sound only if asked when it opens it
  if (on && isAndroid && aiCanRead(Video.cur) && !Video.status().tap) page.retry();
  page.ai.follow();
  if (page.paintBadge) page.paintBadge();
}

/** The AI subtitles sheet in the player. */
export function aiMenu(page) {
  const items = [
    { label: 'AI subtitles', sub: PRIVACY, value: aiOn() ? 'On' : 'Off', icon: 'subs', action: () => toggleAi(page) },
    { label: 'Translate into', value: langName(aiLang()), icon: 'audio', action: () => chooseLang().then((v) => {
      if (!v) return;
      setLang(v);
      if (!aiOn()) toggleAi(page);
      else {
        page.ai.streamKey = ''; // a fresh session in the new language
        page.ai.follow();
      }
    }) },
    { id: 'timing', label: 'Timing', sub: 'Left: earlier. Right: later. OK: all choices.', value: timingLabel(settings().aiDelay || 0), icon: 'history', action: () => chooseTiming().then((v) => v !== undefined && setDelay(v)) },
  ];
  // Left and Right move the subtitles by a quarter second while you watch
  const nudge = (it, step) => {
    if (!it || it.id !== 'timing') return;
    const ms = Math.max(-3000, Math.min(5000, (settings().aiDelay || 0) + step));
    setDelay(ms);
    it.value = timingLabel(ms);
    App.toast('Subtitles: ' + (ms ? timingLabel(ms).toLowerCase() : 'automatic timing'));
  };
  new Menu('AI live subtitles', items, { onLeft: (it) => nudge(it, -250), onRight: (it) => nudge(it, 250) }).open();
}

/** The menu row offered in the player's Subtitles list. */
export function aiMenuItem(page) {
  return { label: 'AI live subtitles', sub: aiOn() ? `On, in ${langName(aiLang())}` : 'Translate speech with Google Gemini', icon: 'subs', action: () => {
    setTimeout(() => aiMenu(page), 0);
  } };
}

// ------------------------------------------------------------------ Settings

export function aiSettingsRows(screen) {
  const s = settings();
  const k = AiKey.status();
  const keyVal = k.ownKey ? 'Your key' : k.builtin ? 'Built in' : 'Not set';
  return [
    { label: 'AI live subtitles', sub: "Translates what is said on live channels into subtitles. " + PRIVACY, value: s.aiSubs ? 'On' : 'Off', icon: 'subs', action: () => {
      if (s.aiSubs || hasKey()) return screen.set('aiSubs', !s.aiSubs);
      needKey().then((ok) => {
        if (ok) screen.set('aiSubs', true);
        else screen.refresh();
      });
    } },
    { label: 'Translate into', sub: 'The language of the subtitles.', value: langName(aiLang()), icon: 'audio', action: () => chooseLang().then((v) => v && screen.set('aiLang', v)) },
    { label: 'Subtitle timing', sub: 'Automatic keeps subtitles with the speech. Change it if they come too early or too late.', value: timingLabel(s.aiDelay || 0), icon: 'history', action: () => chooseTiming().then((v) => {
      if (v === undefined) return;
      setDelay(v);
      screen.refresh();
    }) },
    { label: 'Gemini API key', sub: k.ownKey ? 'Your key is saved on this TV, encrypted.' : 'Needed for AI subtitles. Get a free key at aistudio.google.com/apikey and add it here, from your phone or with the remote.', value: keyVal, icon: 'lock', action: () => keyMenu(screen, k) },
    { label: 'Channels and formats', sub: 'Works on live TV and catch-up. The TV decodes the sound itself: AAC and MPEG audio work everywhere, Dolby Digital only on TVs that support it.', icon: 'info', action: () => false },
  ];
}

function keyMenu(screen, k) {
  if (!k.ownKey) return keyDialog().then(() => screen.refresh());
  const items = [{ label: 'Change the key', icon: 'lock', action: () => {
    setTimeout(() => keyDialog().then(() => screen.refresh()), 0);
  } }];
  items.push({ label: 'Remove my key', sub: 'AI subtitles stop until a key is added again', icon: 'trash', danger: true, action: () => {
    AiKey.remove().then(() => {
      App.toast('Your Gemini key was removed');
      screen.refresh();
    }, () => screen.refresh());
  } });
  new Menu('Gemini API key', items).open();
}

/**
 * Adding the key: scan the code and paste it on the phone, or type it with the remote.
 * Resolves true once Google accepted a key and it is saved.
 */
export function keyDialog() {
  return new Promise((resolve) => {
    const link = Native.phoneLink('gemini');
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
    const btnDefs = [
      { label: 'Type it with the remote', act: () => typeIt() },
      { label: 'Close', act: () => close(false) },
    ];
    const btns = btnDefs.map((b) => h('div.btn', { text: b.label }));
    let index = link ? 1 : 0;
    let busy = false;
    const mark = () => btns.forEach((b, i) => b.classList.toggle('is-focused', i === index));
    const body = link
      ? h('div.key-body', null, qr, h('div.key-steps', null,
          h('p', { text: 'On your phone (same Wi-Fi as this TV), scan the code. It shows how to get a free key from Google AI Studio and where to paste it.' }),
          h('div.key-url', { text: link.replace(/^http:\/\//, '') }),
          status))
      : h('div.key-body', null, h('div.key-steps', null, h('p', { text: 'Get a free key at aistudio.google.com/apikey, then type it here with the remote.' }), status));
    const off = events.on('phone', (m) => m.kind === 'gemini' && m.data && check(m.data.key));
    const ov = {
      el: h('div.ov.ov-dialog', null, h('div.ov-dim'), h('div.dialog.dialog-key', null, h('div.dialog-title', { text: 'Add your Gemini API key' }), body, h('div.dialog-btns', null, btns))),
      key(ev) {
        if (busy) return true;
        if (ev.key === 'left') index = Math.max(0, index - 1);
        else if (ev.key === 'right') index = Math.min(btns.length - 1, index + 1);
        else if (ev.key === 'ok') btnDefs[index].act();
        else if (ev.key === 'back') close(false);
        mark();
        return true;
      },
    };
    function close(ok) {
      off();
      Native.phoneSetup(false);
      App.closeOverlay(ov);
      resolve(ok);
    }
    function say(text, cls) {
      status.textContent = text;
      status.className = 'key-status' + (cls ? ' ' + cls : '');
    }
    function check(key) {
      if (!key || busy) return;
      busy = true;
      say('Checking the key with Google…');
      AiKey.save(key).then(
        () => {
          busy = false;
          App.toast('Gemini key saved');
          close(true);
        },
        (e) => {
          busy = false;
          say(e.message + ' Try again.', 'is-err');
        }
      );
    }
    function typeIt() {
      askText('Your Gemini API key', 'Type the key from Google AI Studio exactly, capitals included.').then((key) => key && check(key));
    }
    mark();
    App.openOverlay(ov);
  });
}

/** Text entry with the on-screen keyboard. Resolves with the text or null. */
export function askText(title, message) {
  return new Promise((resolve) => {
    const field = h('div.ask-field');
    field.noTr = true; // what is typed is shown as typed
    let kbd;
    const close = (v) => {
      App.closeOverlay(ov);
      resolve(v);
    };
    const paint = () => {
      field.textContent = kbd.value || ' ';
    };
    kbd = new Keyboard({ mode: 'text', onChange: paint, onDone: (v) => close(v.trim() || null) });
    const ov = {
      el: h('div.ov.ov-dialog', null, h('div.ov-dim'), h('div.dialog.dialog-ask', null, h('div.dialog-title', { text: title }), h('div.dialog-msg', { text: message }), field, kbd.el)),
      key(ev) {
        if (ev.key === 'back') {
          close(null);
          return true;
        }
        kbd.key(ev);
        return true;
      },
    };
    kbd.setActive(true);
    paint();
    App.openOverlay(ov);
  });
}
