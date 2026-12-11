// AI live subtitles: the player's menu, the Settings section and the key entry dialog.
import { h } from '../util.js';
import { App } from '../ui/app.js';
import { Menu, pick, confirm } from '../ui/dialogs.js';
import { Keyboard } from '../ui/keyboard.js';
import { Video } from '../player/video.js';
import { isAndroid } from '../native.js';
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
export function toggleAi(page) {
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
    { label: 'AI live subtitles', sub: "Translates what is said on live channels into subtitles. " + PRIVACY, value: s.aiSubs ? 'On' : 'Off', icon: 'subs', action: () => screen.set('aiSubs', !s.aiSubs) },
    { label: 'Translate into', sub: 'The language of the subtitles.', value: langName(aiLang()), icon: 'audio', action: () => chooseLang().then((v) => v && screen.set('aiLang', v)) },
    { label: 'Subtitle timing', sub: 'Automatic keeps subtitles with the speech. Change it if they come too early or too late.', value: timingLabel(s.aiDelay || 0), icon: 'history', action: () => chooseTiming().then((v) => {
      if (v === undefined) return;
      setDelay(v);
      screen.refresh();
    }) },
    { label: 'Gemini API key', sub: k.builtin ? 'This app comes with a key, so subtitles work right away. You can use your own key instead.' : 'Get a free key at aistudio.google.com and enter it here.', value: keyVal, icon: 'lock', action: () => keyMenu(screen, k) },
    { label: 'Channels and formats', sub: 'Works on live TV and catch-up. The TV decodes the sound itself: AAC and MPEG audio work everywhere, Dolby Digital only on TVs that support it.', icon: 'info', action: () => false },
  ];
}

function keyMenu(screen, k) {
  const items = [{ label: k.ownKey ? 'Enter a different key' : 'Use my own key', icon: 'lock', action: () => {
    setTimeout(() => enterKey(screen), 0);
  } }];
  if (k.ownKey) items.push({ label: k.builtin ? 'Remove my key and use the built-in one' : 'Remove my key', icon: 'trash', danger: true, action: () => {
    AiKey.remove().then(() => {
      App.toast('Your Gemini key was removed');
      screen.refresh();
    }, () => screen.refresh());
  } });
  new Menu('Gemini API key', items).open();
}

function enterKey(screen) {
  askText('Your Gemini API key', 'Type the key from Google AI Studio. The app checks it with Google before saving.').then((key) => {
    if (!key) return;
    App.toast('Checking the key with Google');
    AiKey.save(key).then(
      () => {
        App.toast('Key saved. AI subtitles use your key now.');
        screen.refresh();
      },
      (e) => confirm('The key did not work', e.message, [{ label: 'OK', value: 1 }])
    );
  });
}

/** Text entry with the on-screen keyboard. Resolves with the text or null. */
export function askText(title, message) {
  return new Promise((resolve) => {
    const field = h('div.ask-field');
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
