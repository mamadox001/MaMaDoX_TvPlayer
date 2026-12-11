// AI live subtitles: streams the channel's sound to Gemini Live Translate and shows the
// translated text over the picture. Only runs while the viewer has it switched on.
import { GoogleGenAI, Modality } from '@google/genai';
import { h } from '../../src/util.js';
import { Video } from '../../src/player/video.js';
import { settings, saveSettings } from '../../src/store.js';
import { startTap, stopTap } from './audio-tap.js';
import { startStreamTap } from './stream-tap.js';

export const LANGUAGES = [
  ['en', 'English'],
  ['fr', 'French'],
  ['ar', 'Arabic'],
  ['es', 'Spanish'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['pt', 'Portuguese'],
  ['nl', 'Dutch'],
  ['tr', 'Turkish'],
  ['ru', 'Russian'],
  ['hi', 'Hindi'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['zh-Hans', 'Chinese (Simplified)'],
];
export const langName = (code) => (LANGUAGES.find((l) => l[0] === code) || [code, code])[1];

// Gemini 4 Live Translate sessions last an hour, older models about 10 minutes: a fresh
// session opens before that (and whenever Google announces the end with goAway).
const renewMs = (model) => (/gemini-4/.test(model || '') ? 55 : 8.5) * 60 * 1000;
const IDLE_MS = 60000; // no sound for this long (paused, silent): close, reopen when sound returns
const MAX_LINE = 42;
const CLEAR_MS = 4000;
const BACKOFF = [1000, 2000, 4000, 8000, 15000, 30000]; // then every 30 s, for as long as it takes
const DEFAULT_LATENCY = 1500; // until measured: how long Gemini takes to send words back

/** Viewer's timing correction in ms: positive shows subtitles later, negative earlier. */
export const delayMs = () => settings().aiDelay || 0;
export function setDelayMs(ms) {
  settings().aiDelay = Math.max(-3000, Math.min(5000, Math.round(ms / 50) * 50));
  saveSettings();
  return settings().aiDelay;
}
export function timingText(ms) {
  if (!ms) return 'In time with the speech';
  return `${Math.abs(ms) / 1000} s ${ms < 0 ? 'earlier' : 'later'}`;
}

/**
 * Learns how long Gemini takes: from the first loud chunk after a pause to the first words
 * that come back. The median of recent measures is used to send sound that far ahead.
 */
class LatencyMeter {
  constructor() {
    this.samples = [];
    this.quiet = 0;
    this.onset = 0;
  }
  sent(rms) {
    if (rms < 0.008) this.quiet++;
    else {
      if (this.quiet >= 6) this.onset = Date.now();
      this.quiet = 0;
    }
  }
  text() {
    if (!this.onset) return;
    const d = Date.now() - this.onset;
    this.onset = 0;
    if (d < 300 || d > 8000) return;
    this.samples.push(d);
    if (this.samples.length > 9) this.samples.shift();
  }
  get value() {
    if (this.samples.length < 3) return DEFAULT_LATENCY;
    const s = this.samples.slice().sort((a, b) => a - b);
    return Math.max(600, Math.min(4000, s[s.length >> 1]));
  }
}

// ------------------------------------------------------------------ helper (desktop app)

const secret = (() => {
  try {
    return new URLSearchParams(location.search).get('s') || '';
  } catch (e) {
    return '';
  }
})();

async function helper(path, body) {
  const r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-App-Secret': secret }, body: body ? JSON.stringify(body) : undefined });
  let j = {};
  try {
    j = await r.json();
  } catch (e) {
    /* empty */
  }
  if (!r.ok) {
    const err = new Error(j.error || 'The app could not reach the AI service.');
    err.code = j.code || r.status;
    throw err;
  }
  return j;
}

export const AiKey = {
  status: () => helper('/ai/status'),
  save: (key) => helper('/ai/key', { key }),
  remove: () => helper('/ai/key', { key: '' }),
};

// ------------------------------------------------------------------ subtitle box

export class SubtitleBox {
  constructor() {
    this.el = h('div.ai-subs', { dir: 'auto' });
    this.text = '';
    this.timer = 0;
  }
  add(delta) {
    if (!delta) return;
    this.text = (this.text + delta).replace(/\s+/g, ' ');
    // keep memory small: only the tail can ever be on screen
    if (this.text.length > 400) this.text = this.text.slice(-200).replace(/^\S*\s/, '');
    this.paint();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear(), CLEAR_MS);
  }
  /** The speaker finished: start the next sentence on a fresh line. */
  breakLine() {
    if (this.text && !/\n$/.test(this.text)) this.text += '\n';
  }
  paint() {
    const lines = [];
    for (const para of this.text.split('\n')) {
      let line = '';
      for (let word of para.trim().split(' ')) {
        if (!word) continue;
        while (word.length > MAX_LINE) {
          // a very long word (a link, a run of characters) is cut so it stays on screen
          if (line) lines.push(line);
          lines.push(word.slice(0, MAX_LINE));
          word = word.slice(MAX_LINE);
          line = '';
        }
        if (line && (line + ' ' + word).length > MAX_LINE) {
          lines.push(line);
          line = word;
        } else line = line ? line + ' ' + word : word;
      }
      if (line) lines.push(line);
    }
    const last = lines.slice(-2);
    this.el.textContent = '';
    for (const l of last) this.el.appendChild(h('span.ai-line', { text: l }));
    this.el.classList.toggle('on', last.length > 0);
  }
  clear() {
    clearTimeout(this.timer);
    this.text = '';
    this.paint();
  }
  notice(msg) {
    clearTimeout(this.timer);
    this.text = '';
    this.el.textContent = '';
    if (msg) this.el.appendChild(h('span.ai-line.ai-notice', { text: msg }));
    this.el.classList.toggle('on', !!msg);
    if (msg) this.timer = setTimeout(() => this.clear(), 6000);
  }
}

// ------------------------------------------------------------------ one Live session

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

class LiveTranslate {
  constructor(lang, handlers) {
    this.lang = lang;
    this.on = handlers;
    this.session = null;
    this.open = false;
    this.closedByUs = false;
  }

  async connect() {
    const t = await helper('/ai/token', { lang: this.lang, failedModel: LiveTranslate.badModel || '' });
    this.model = t.model;
    const v = t.apiVersion || 'v1beta';
    const ai = new GoogleGenAI({ apiKey: t.token, httpOptions: t.baseUrl ? { apiVersion: v, baseUrl: t.baseUrl } : { apiVersion: v } });
    const opened = new Promise((resolve, reject) => {
      this.resolveOpen = resolve;
      this.rejectOpen = reject;
    });
    opened.catch(() => {}); // awaited below; avoids an unhandled rejection if connect() itself fails
    this.session = await ai.live.connect({
      model: t.model,
      config: t.config,
      callbacks: {
        onopen: () => {},
        onmessage: (m) => this.message(m),
        onerror: (e) => {
          this.lastError = (e && e.message) || 'connection error';
        },
        onclose: (e) => {
          const was = this.open;
          this.open = false;
          if (this.rejectOpen) this.rejectOpen(new Error((e && e.reason) || this.lastError || 'The AI service closed the connection.'));
          this.rejectOpen = null;
          if (!this.closedByUs && was) this.on.dropped((e && e.reason) || this.lastError || '');
        },
      },
    });
    // the session is usable once the server confirms the setup
    const timeout = setTimeout(() => this.rejectOpen && this.rejectOpen(new Error('The AI service did not answer.')), 12000);
    try {
      await opened;
    } catch (e) {
      // Google does not offer this model to the key: the app switches to the next one
      if (/model|not found|not supported|unsupported|invalid argument/i.test(e.message)) LiveTranslate.badModel = this.model;
      this.close();
      throw e;
    } finally {
      clearTimeout(timeout);
    }
    return this;
  }

  message(m) {
    if (m.setupComplete) {
      this.open = true;
      if (this.resolveOpen) this.resolveOpen();
      this.resolveOpen = this.rejectOpen = null;
    }
    if (m.goAway) this.on.goAway();
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.outputTranscription && sc.outputTranscription.text) this.on.text(sc.outputTranscription.text);
    if (sc.turnComplete || sc.generationComplete || sc.interrupted) this.on.turnEnd();
  }

  send(pcm) {
    if (!this.open || !this.session) return;
    try {
      this.session.sendRealtimeInput({ audio: { data: b64(pcm), mimeType: 'audio/pcm;rate=16000' } });
    } catch (e) {
      /* the close callback reports it */
    }
  }

  close() {
    this.closedByUs = true;
    this.open = false;
    try {
      if (this.session) this.session.close();
    } catch (e) {
      /* already closed */
    }
    this.session = null;
  }
}

// ------------------------------------------------------------------ controller

/**
 * One per player screen. start(key) whenever a new channel or video starts playing,
 * stop() when the player closes or the viewer switches subtitles off.
 */
export class AiSubtitles {
  constructor(box, onState) {
    this.box = box;
    this.onState = onState || (() => {});
    this.live = null;
    this.key = null;
    this.gen = 0;
    this.queue = [];
    this.silentFor = 0;
    this.heard = false;
    this.failures = 0;
    this.meter = new LatencyMeter();
    this.ahead = []; // sound read before playback: {pcm, t, rms}, sent when the picture is near
    this.aheadAt = 0;
    this.held = []; // fallback: sound heard now, held back when subtitles should come later
  }

  /** How far ahead of the picture sound goes to Gemini, in ms. */
  get leadMs() {
    return this.meter.value - delayMs();
  }

  /** 'ahead' when the stream's sound is read before playback (exact timing), else 'live'. */
  get mode() {
    return this.useAhead ? 'ahead' : 'live';
  }

  get enabled() {
    return !!settings().aiSubs;
  }

  get lang() {
    return settings().aiLang || 'en';
  }

  setLang(code) {
    settings().aiLang = code;
    saveSettings();
    if (this.enabled && this.key) this.start(this.key);
  }

  /** A new channel or video: a fresh session so nothing from the last one carries over. */
  async start(key) {
    this.key = key;
    if (!this.enabled) return;
    const gen = ++this.gen;
    this.closeLive();
    this.box.clear();
    this.queue = [];
    this.silentFor = 0;
    this.heard = false;
    this.failures = 0;
    this.state('connecting');
    this.ahead = [];
    this.held = [];
    this.aheadAt = 0;
    this.aheadEnd = -1;
    this.useAhead = false;
    try {
      const v = Video.element && Video.element();
      if (!v) throw Object.assign(new Error('AI subtitles need the built-in player.'), { code: 'noplayer' });
      this.video = v;
      if (this.stream) this.stream.stop();
      // sound read from the stream before it plays, so subtitles can be timed to the picture
      this.stream = startStreamTap((pcm, t, rms) => {
        if (gen !== this.gen) return;
        this.aheadAt = Date.now();
        this.aheadEnd = Math.max(this.aheadEnd, t + 0.1);
        this.ahead.push({ pcm, t, rms });
        if (this.ahead.length > 1200) this.ahead.splice(0, this.ahead.length - 1200);
      });
      if (this.stream) this.stream.onRestart = (t) => {
        this.ahead = this.ahead.filter((c) => c.t < t - 0.05);
        this.aheadEnd = this.ahead.length ? this.ahead[this.ahead.length - 1].t + 0.1 : -1;
        if (!this.ahead.length) this.useAhead = false; // seek: sound as heard until read-ahead catches up
      };
      clearInterval(this.pump);
      this.pump = setInterval(() => this.release(gen), 50);
      // what the speakers play: used when the stream's sound cannot be read ahead
      await startTap(v, (pcm, rms) => this.mode === 'live' && this.held.push({ pcm, rms, at: Date.now() }));
    } catch (e) {
      if (gen !== this.gen) return;
      this.fail(e.code === 'noplayer' ? e.message : 'The sound of this channel could not be read.', true);
      return;
    }
    this.connect(gen);
  }

  async connect(gen) {
    if (this.connecting === gen) return;
    this.connecting = gen;
    try {
      const live = await new LiveTranslate(this.lang, {
        text: (t) => gen === this.gen && this.text(t),
        turnEnd: () => gen === this.gen && this.box.breakLine(),
        goAway: () => gen === this.gen && this.renew(gen),
        dropped: (why) => gen === this.gen && this.dropped(gen, why),
      }).connect();
      if (gen !== this.gen) return live.close();
      this.live = live;
      this.failures = 0;
      this.lastSent = Date.now();
      for (const c of this.queue.splice(0)) live.send(c);
      this.state('on');
      clearTimeout(this.renewTimer);
      this.renewTimer = setTimeout(() => this.renew(gen), renewMs(live.model));
    } catch (e) {
      if (gen !== this.gen) return;
      if (e.code === 'nokey') return this.fail('Add your Gemini API key in Settings to use AI subtitles.', true);
      if (e.code === 'badkey') return this.fail('Your Gemini API key was refused. Check it in Settings.', true);
      if (e.code === 'quota') {
        // the quota comes back with time: try again in a minute
        this.box.notice('The Gemini quota is used up for now. AI subtitles try again every minute.');
        this.state('reconnecting');
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => gen === this.gen && this.connect(gen), 60000);
        return;
      }
      this.dropped(gen, e.message);
    } finally {
      if (this.connecting === gen) this.connecting = 0;
    }
  }

  /** Opens the next session first, then retires the old one, so no speech is lost. */
  async renew(gen) {
    if (gen !== this.gen || this.renewing) return;
    this.renewing = true;
    const old = this.live;
    try {
      const next = await new LiveTranslate(this.lang, {
        text: (t) => gen === this.gen && this.text(t),
        turnEnd: () => gen === this.gen && this.box.breakLine(),
        goAway: () => gen === this.gen && this.renew(gen),
        dropped: (why) => gen === this.gen && this.dropped(gen, why),
      }).connect();
      if (gen !== this.gen) return next.close();
      this.live = next;
      setTimeout(() => old && old.close(), 1500);
      clearTimeout(this.renewTimer);
      this.renewTimer = setTimeout(() => this.renew(gen), renewMs(next.model));
    } catch (e) {
      /* keep the old session; the drop handler takes over if it ends */
    } finally {
      this.renewing = false;
    }
  }

  dropped(gen, why) {
    if (gen !== this.gen) return;
    if (this.live) this.live.close();
    this.live = null;
    const wait = BACKOFF[Math.min(this.failures++, BACKOFF.length - 1)];
    if (this.failures === 4) this.box.notice('AI subtitles lost the connection to Google. Reconnecting…');
    this.state('reconnecting');
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => gen === this.gen && this.connect(gen), wait);
  }

  /** Every 50 ms: hands Gemini the sound that is due. */
  release(gen) {
    if (gen !== this.gen) return;
    // nothing to translate for a while (paused, silent): close the session instead of keeping it open
    if (this.live && this.status === 'on' && Date.now() - this.lastSent > IDLE_MS) {
      this.closeLive();
      this.state('idle');
    }
    const v = this.video;
    if (!v) return;
    const now = v.currentTime;
    const due = now + this.leadMs / 1000;
    // read-ahead still covers what is playing (players load in bursts, seconds apart)
    const covered = this.aheadEnd > now - 1.5;
    if (!covered) this.useAhead = false;
    // Read-ahead takes over once its sound is due. Until then (it only sees what the player
    // loads from now on), the sound as heard keeps subtitles going.
    if (covered && this.ahead.length && this.ahead[0].t <= due) {
      this.useAhead = true;
      this.held = [];
    }
    if (this.useAhead) {
      while (this.ahead.length && this.ahead[0].t <= due) {
        const c = this.ahead.shift();
        if (c.t < now - 1) continue; // already heard: too late to be useful
        this.chunk(gen, c.pcm, c.rms);
      }
      return;
    }
    while (this.ahead.length && this.ahead[0].t < now - 1) this.ahead.shift();
    // only "later" is possible here: the sound is already being heard
    const hold = Math.max(0, delayMs());
    while (this.held.length && Date.now() - this.held[0].at >= hold) {
      const c = this.held.shift();
      this.chunk(gen, c.pcm, c.rms);
    }
  }

  chunk(gen, pcm, rms) {
    if (gen !== this.gen) return;
    this.meter.sent(rms);
    // no sound at all for 8 s while the picture plays: tell the viewer once
    if (rms < 1e-5 && Video.state === 'playing') {
      this.silentFor += 100;
      if (this.silentFor === 8000 && !this.heard) this.box.notice('No sound is reaching AI subtitles from this channel.');
    } else if (rms >= 1e-5) {
      this.silentFor = 0;
      this.heard = true;
    }
    if (Video.state !== 'playing') return; // paused or buffering: nothing to translate
    if (this.status === 'idle') {
      // sound is back after a pause: open a session again
      this.state('connecting');
      this.connect(gen);
    }
    this.lastSent = Date.now();
    if (this.live && this.live.open) this.live.send(pcm);
    else {
      this.queue.push(pcm);
      if (this.queue.length > 30) this.queue.shift(); // keep the last 3 s while connecting
    }
  }

  text(t) {
    this.meter.text();
    this.box.add(t);
  }

  stopTaps() {
    stopTap();
    clearInterval(this.pump);
    if (this.stream) this.stream.stop();
    this.stream = null;
    this.ahead = [];
    this.held = [];
  }

  fail(msg, final) {
    this.closeLive();
    this.stopTaps();
    this.box.notice(msg);
    this.state(final ? 'error' : 'stopped');
  }

  state(s) {
    this.status = s;
    this.onState(s);
  }

  closeLive() {
    clearTimeout(this.renewTimer);
    clearTimeout(this.retryTimer);
    if (this.live) this.live.close();
    this.live = null;
  }

  stop() {
    this.gen++;
    this.closeLive();
    this.stopTaps();
    this.box.clear();
    this.state('off');
  }
}

export { Modality };
