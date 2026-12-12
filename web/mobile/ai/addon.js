// Desktop app: adds AI live subtitles to the full-screen player and their section to Settings.
import { h } from '../../src/util.js';
import { icon } from '../../src/ui/widgets.js';
import { settings, saveSettings } from '../../src/store.js';
import { Nav, sheet, toast, askText, progress, confirm } from '../ui.js';
import { PlayerPage } from '../pages/player.js';
import { SettingsPage } from '../pages/settings.js';
import { AiSubtitles, SubtitleBox, AiKey, LANGUAGES, langName, delayMs, setDelayMs, timingText } from './subtitles.js';

const STEP = 250; // ms per press of [ or ]

let hasKey = null;
let keyInfo = {};
async function refreshKey() {
  try {
    keyInfo = await AiKey.status();
    hasKey = !!keyInfo.hasKey;
  } catch (e) {
    hasKey = false;
  }
  return hasKey;
}
refreshKey();

/** Asks for the key, checks it with Google, and stores it in the app (never in the page). */
export async function setupKey() {
  const key = await askText(
    'Gemini API key',
    'AI subtitles use your own Google Gemini API key. Create one for free at aistudio.google.com/apikey. It is stored encrypted on this computer and only used to translate what you watch.',
    { secret: true, placeholder: 'AIza… or AQ.…', ok: 'Check and save' }
  );
  if (!key) return false;
  const box = progress('Checking the key');
  try {
    await AiKey.save(key);
    box.close();
    await refreshKey();
    toast('Gemini API key saved');
    return true;
  } catch (e) {
    box.close();
    await confirm('The key did not work', e.message);
    return false;
  }
}

/** Switching AI subtitles on without a key: a short explanation first, then the key. */
async function askForKey() {
  const go = await confirm(
    'AI subtitles need your Gemini API key',
    'AI subtitles use Google Gemini with your own API key. Get a free key at aistudio.google.com/apikey, then add it in Settings > AI live subtitles. It is saved only on this computer, encrypted.',
    [{ label: 'Add my key now', value: 'add' }, { label: 'Not now', value: null }]
  );
  return go === 'add' && setupKey();
}

// ------------------------------------------------------------------ player

const STATE_TEXT = { connecting: 'Starting AI subtitles…', reconnecting: 'Reconnecting AI subtitles…' };

PlayerPage.hooks.push((what, page) => {
  if (what === 'build') {
    page.aiBox = new SubtitleBox();
    page.aiStatus = h('div.ai-status');
    page.el.insertBefore(page.aiBox.el, page.ui);
    page.el.appendChild(page.aiStatus);
    page.aiBtn = h('button.pl-btn.ai-btn', { type: 'button', 'aria-label': 'AI subtitles', title: 'AI subtitles (C)' }, icon('subs'), h('span.ai-tag', { text: 'AI' }));
    page.aiBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      aiMenu(page);
      page.kick();
    });
    page.topExtra.appendChild(page.aiBtn);
    page.ai = new AiSubtitles(page.aiBox, (s) => paintState(page, s));
    window.__aiSubs = page.ai; // for diagnostics and tests
    page.aiKeyHandler = (e) => {
      if (Nav.top() !== page || Nav.overlays.length) return;
      if (e.key === 'c' || e.key === 'C') toggle(page);
      else if (e.key === '[' || e.key === '-') nudge(page, -STEP);
      else if (e.key === ']' || e.key === '=' || e.key === '+') nudge(page, STEP);
    };
    buildTiming(page);
    paintState(page, 'off');
  } else if (what === 'enter') {
    document.addEventListener('keydown', page.aiKeyHandler);
    follow(page);
  } else if (what === 'media') {
    follow(page);
  } else if (what === 'leave') {
    document.removeEventListener('keydown', page.aiKeyHandler);
    page.ai.stop();
    page.aiKey = null;
  }
});

/** Starts a fresh session whenever a different channel or video starts. */
function follow(page) {
  const key = page.mediaKey();
  if (!settings().aiSubs) {
    page.ai.key = key;
    return;
  }
  if (page.aiKey === key && page.ai.status && page.ai.status !== 'off' && page.ai.status !== 'error' && page.ai.status !== 'stopped') return;
  page.aiKey = key;
  page.ai.start(key);
}

function paintState(page, s) {
  const on = !!settings().aiSubs;
  page.aiBtn.classList.toggle('on', on && s !== 'error');
  page.aiStatus.textContent = STATE_TEXT[s] || '';
  page.aiStatus.classList.toggle('show', !!STATE_TEXT[s]);
}

async function toggle(page) {
  const on = !settings().aiSubs;
  if (on && !(hasKey || (await refreshKey())) && !(await askForKey())) return;
  settings().aiSubs = on;
  saveSettings();
  if (on) {
    page.aiKey = page.mediaKey();
    page.ai.start(page.aiKey);
  } else {
    page.aiKey = null;
    page.ai.stop();
  }
  toast(on ? `AI subtitles on: ${langName(settings().aiLang || 'en')}` : 'AI subtitles off');
}

// ------------------------------------------------------------------ timing

/** A small bar over the picture: earlier / later / automatic, also driven by [ and ]. */
function buildTiming(page) {
  const btn = (label, title, fn) => {
    const b = h('button.ai-tbtn', { type: 'button', text: label, title });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      fn();
    });
    return b;
  };
  page.aiTimingText = h('div.ai-ttext');
  page.aiTimingSub = h('div.ai-tsub');
  page.aiTiming = h(
    'div.ai-timing',
    null,
    btn('−', 'Show subtitles earlier ( [ )', () => nudge(page, -STEP)),
    h('div.ai-tmid', null, page.aiTimingText, page.aiTimingSub),
    btn('+', 'Show subtitles later ( ] )', () => nudge(page, STEP)),
    btn('Auto', 'Back to automatic timing', () => nudge(page, 0, true)),
    btn('✕', 'Close', () => page.aiTiming.classList.remove('show'))
  );
  page.aiTiming.addEventListener('click', (e) => e.stopPropagation());
  page.el.appendChild(page.aiTiming);
}

function showTiming(page) {
  const ms = delayMs();
  const ai = page.ai;
  page.aiTimingText.textContent = 'Subtitles: ' + timingText(ms);
  const auto = Math.round(ai.meter.value / 100) / 10;
  page.aiTimingSub.textContent =
    ai.mode === 'ahead' || ai.status === 'off'
      ? `Automatic timing allows ${auto} s for the translation. Use − and + (or [ and ]) to fine-tune.`
      : 'This stream is read as it plays, so subtitles can only be moved later.';
  page.aiTiming.classList.add('show');
  clearTimeout(page.aiTimingTimer);
  page.aiTimingTimer = setTimeout(() => page.aiTiming.classList.remove('show'), 6000);
}

function nudge(page, step, reset) {
  setDelayMs(reset ? 0 : delayMs() + step);
  showTiming(page);
  page.kick && page.kick();
}

function aiMenu(page) {
  const s = settings();
  const items = [
    {
      label: s.aiSubs ? 'Turn AI subtitles off' : 'Turn AI subtitles on',
      sub: 'Live translation of what is being said, by Google Gemini',
      icon: 'subs',
      action: () => toggle(page),
    },
    {
      label: 'Adjust timing',
      sub: 'Subtitles ' + timingText(delayMs()) + '. Keys [ and ] also work.',
      icon: 'history',
      action: () => showTiming(page),
    },
  ];
  for (const [code, name] of LANGUAGES) {
    items.push({
      label: name,
      on: (s.aiLang || 'en') === code,
      action: () => {
        page.ai.setLang(code);
        if (!s.aiSubs) toggle(page);
        else toast('Subtitles in ' + name);
      },
    });
  }
  sheet('AI subtitles', items);
}

// ------------------------------------------------------------------ settings

SettingsPage.groups.push((sp) => {
  const s = settings();
  const own = !!keyInfo.ownKey;
  const keyRow = sp.row(
    'Gemini API key',
    own ? 'Your key is saved on this computer, encrypted.' : 'Needed for AI subtitles. Get a free key at aistudio.google.com/apikey. Google bills the key for the sound it translates.',
    own ? 'Your key' : 'Not set',
    async () => {
      if (!own) {
        if (await setupKey()) sp.paint();
        return;
      }
      sheet('Your Gemini API key', [
        { label: 'Replace my key', icon: 'edit', action: async () => (await setupKey()) && sp.paint() },
        {
          label: 'Remove my key',
          icon: 'trash',
          danger: true,
          action: async () => {
            await AiKey.remove().catch(() => {});
            await refreshKey();
            if (!hasKey) sp.set('aiSubs', false);
            else sp.paint();
            toast('Your key was removed');
          },
        },
      ]);
    },
    'lock'
  );
  if (hasKey === null) refreshKey().then(() => Nav.top() === sp && sp.paint());
  return sp.group('AI live subtitles', [
    sp.row('AI subtitles', 'Translate speech into subtitles while you watch. Press C in the player to switch.', s.aiSubs ? 'On' : 'Off', async () => {
      if (!s.aiSubs && !(hasKey || (await refreshKey())) && !(await askForKey())) return;
      sp.set('aiSubs', !s.aiSubs);
    }, 'subs'),
    sp.row('Subtitle language', null, langName(s.aiLang || 'en'), () => sp.choose('Subtitle language', 'aiLang', Object.fromEntries(LANGUAGES)), 'subs'),
    sp.row('Subtitle timing', 'Automatic times subtitles to the speech. In the player, [ and ] move them earlier or later.', timingText(delayMs()), () => {
      const opts = {};
      for (const ms of [-2000, -1500, -1000, -500, -250, 0, 250, 500, 1000, 1500, 2000, 3000]) opts[ms] = ms ? timingText(ms) : 'Automatic';
      sheet('Subtitle timing', Object.keys(opts).sort((a, b) => a - b).map((k) => ({ label: opts[k], on: +k === delayMs(), action: () => {
        setDelayMs(+k);
        sp.paint();
      } })));
    }, 'history'),
    keyRow,
  ]);
});
