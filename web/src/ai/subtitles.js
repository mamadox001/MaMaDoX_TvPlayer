// AI live subtitles for the TV app: the channel's sound goes to Gemini Live Translate and the
// translated words appear over the picture. Only runs while the viewer has it switched on.
//
// On the TV the native side cuts the sound out of the stream (see AiAudio.java) and hands it
// over in 100 ms chunks, already timed to the picture. The connection to Google is a plain
// WebSocket opened with a one-use token; the API key itself never reaches this page.
import { h } from '../util.js';
import { Native, events, isAndroid, videoElement } from '../native.js';
import { Video } from '../player/video.js';
import { settings, saveSettings } from '../store.js';
import { startTap, stopTap } from '../../mobile/ai/audio-tap.js';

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

/** Timing choices: positive values show subtitles later. */
export const TIMINGS = [-3000, -2500, -2000, -1500, -1000, -750, -500, -250, 0, 250, 500, 750, 1000, 1500, 2000, 3000, 4000, 5000];
export const timingLabel = (ms) => (!ms ? 'Automatic' : `${ms > 0 ? 'Later' : 'Earlier'} by ${Math.abs(ms) / 1000} s`);

// Gemini 4 Live Translate sessions last an hour, older models about 10 minutes: a fresh
// session opens before that (and whenever Google announces the end with goAway).
const renewMs = (model) => (/gemini-4/.test(model || '') ? 55 : 8.5) * 60 * 1000;
const IDLE_MS = 60000; // no sound for this long (paused, silent): close, reopen when sound returns
const MAX_LINE = 42;
const CLEAR_MS = 4000;
const BACKOFF = [1000, 2000, 4000, 8000, 15000, 30000]; // then every 30 s, for as long as it takes
const LEAD_MS = 1500; // sound goes out this far ahead of the picture until the real delay is measured

/**
 * Learns how long Gemini takes: from the first loud chunk after a pause to the first words
 * that come back. The median of recent measures decides how far ahead sound is sent.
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
    if (this.samples.length < 3) return LEAD_MS;
    const s = this.samples.slice().sort((a, b) => a - b);
    return Math.max(600, Math.min(4000, s[s.length >> 1]));
  }
}
const meter = new LatencyMeter();
let sentLead = 0;
const leadNow = () => meter.value - (settings().aiDelay || 0);
/** Tells the native side how far ahead to send sound, when it changed noticeably. */
function pushLead(force) {
  const l = leadNow();
  if (!isAndroid || (!force && Math.abs(l - sentLead) < 200)) return;
  sentLead = l;
  if (current && current.status !== 'off') Native.player({ cmd: 'ai', capture: true, lead: l });
}
export const learnedLatency = () => meter.value;
const VOD_EXT = /\.(mp4|mkv|avi|mov|m4v|webm|wmv|flv)(\?|$)/i;

export const aiOn = () => !!settings().aiSubs;
export const aiLang = () => settings().aiLang || 'en';

/** Streams AI subtitles can read: live channels and catch-up in MPEG-TS or HLS. */
export function aiCanRead(cur) {
  if (!cur) return false;
  const k = cur.meta && cur.meta.kind;
  return (k === 'live' || k === 'catchup') && !VOD_EXT.test(cur.src.url || '');
}

// The native player sends the stream through its relay only when asked at open time.
Video.tapFor = (src, meta) => aiOn() && isAndroid && aiCanRead({ src, meta });

// ------------------------------------------------------------------ native requests

let reqId = 0;
const waiting = {};
let current = null; // the controller of the open player screen

events.on('ai', (m) => {
  if (m.ev === 'pcm') {
    if (current && m.session === Video.session) current.chunk(m.d, m.rms);
  } else if (m.ev === 'format') {
    if (current && m.session === Video.session) current.format(m.state, m.codec);
  } else if (m.id && waiting[m.id]) {
    const w = waiting[m.id];
    delete waiting[m.id];
    clearTimeout(w.timer);
    if (m.ok) w.resolve(m);
    else w.reject(Object.assign(new Error(m.error || 'AI subtitles are not available right now.'), { code: m.code || 'error' }));
  }
});

function ask(method, args, ms) {
  return new Promise((resolve, reject) => {
    const id = 'ai' + ++reqId;
    waiting[id] = {
      resolve,
      reject,
      timer: setTimeout(() => {
        delete waiting[id];
        reject(Object.assign(new Error('The app could not reach Google in time.'), { code: 'offline' }));
      }, ms || 20000),
    };
    Native[method].apply(null, [id].concat(args));
  });
}

export const AiKey = {
  status: () => Native.aiStatus() || {},
  save: (key) => ask('aiSetKey', [key], 25000),
  remove: () => ask('aiSetKey', [''], 5000),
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
    this.text = (this.text + delta).replace(/[ \t]+/g, ' ');
    // keep memory small: only the tail can ever be on screen
    if (this.text.length > 400) this.text = this.text.slice(-200).replace(/^\S*\s/, '');
    this.paint();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear(), CLEAR_MS);
  }
  /** The speaker finished: the next sentence starts on a fresh line. */
  breakLine() {
    if (this.text && !/\n$/.test(this.text)) this.text += '\n';
  }
  paint() {
    const lines = [];
    const paras = this.text.split('\n');
    for (let p = 0; p < paras.length; p++) {
      let line = '';
      const words = paras[p].trim().split(' ');
      for (let i = 0; i < words.length; i++) {
        let word = words[i];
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
    for (let i = 0; i < last.length; i++) this.el.appendChild(h('span.ai-line', { text: last[i] }));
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
    if (msg) this.timer = setTimeout(() => this.clear(), 7000);
  }
}

// ------------------------------------------------------------------ one Live session

/** Gemini Live Translate over a plain WebSocket (the TV's web view is too old for the SDK). */
export class LiveClient {
  constructor(lang, handlers) {
    this.lang = lang;
    this.on = handlers;
    this.ws = null;
    this.open = false;
    this.closedByUs = false;
  }

  connect() {
    return ask('aiToken', [this.lang, LiveClient.badModel || ''], 25000).then(
      (t) =>
        new Promise((resolve, reject) => {
          this.model = t.model;
          let settled = false;
          const done = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) {
              // Google does not offer this model to the key: the app moves on to the next one
              if (/model|not found|not supported|unsupported|invalid argument/i.test(err.message)) LiveClient.badModel = this.model;
              this.close();
              reject(err);
            } else resolve(this);
          };
          const timer = setTimeout(() => done(new Error('The AI service did not answer.')), 12000);
          let ws;
          try {
            ws = this.ws = new WebSocket(t.ws + '?access_token=' + t.token);
          } catch (e) {
            return done(new Error('The app could not open a connection to Google.'));
          }
          ws.binaryType = 'arraybuffer';
          ws.onopen = () => {
            try {
              ws.send(JSON.stringify({ setup: JSON.parse(t.setup) }));
            } catch (e) {
              done(e);
            }
          };
          ws.onmessage = (e) => {
            let m;
            try {
              m = JSON.parse(typeof e.data === 'string' ? e.data : new TextDecoder('utf-8').decode(new Uint8Array(e.data)));
            } catch (err) {
              return;
            }
            if (m.setupComplete && !this.open) {
              this.open = true;
              done(null);
            }
            this.message(m);
          };
          ws.onerror = () => {
            this.lastError = 'connection error';
          };
          ws.onclose = (e) => {
            const was = this.open;
            this.open = false;
            const why = (e && e.reason) || this.lastError || 'The AI service closed the connection.';
            if (!settled) done(new Error(why));
            else if (!this.closedByUs && was) this.on.dropped(why);
          };
        })
    );
  }

  message(m) {
    if (m.goAway) this.on.goAway();
    const sc = m.serverContent;
    if (!sc) return;
    if (sc.outputTranscription && sc.outputTranscription.text) this.on.text(sc.outputTranscription.text);
    if (sc.turnComplete || sc.generationComplete || sc.interrupted) this.on.turnEnd();
  }

  /** b64: one 100 ms chunk, 16 kHz mono 16-bit little-endian, already base64. */
  send(b64) {
    if (!this.open || !this.ws) return;
    try {
      this.ws.send('{"realtimeInput":{"audio":{"data":"' + b64 + '","mimeType":"audio/pcm;rate=16000"}}}');
    } catch (e) {
      /* the close handler reports it */
    }
  }

  close() {
    this.closedByUs = true;
    this.open = false;
    try {
      if (this.ws) this.ws.close(1000);
    } catch (e) {
      /* already closed */
    }
    this.ws = null;
  }
}

function toB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ------------------------------------------------------------------ controller

/**
 * One per player screen. follow() whenever what plays may have changed; it opens a fresh
 * Live session for every new channel and closes everything when subtitles are off.
 */
export class AiSubtitles {
  constructor(onState) {
    this.box = new SubtitleBox();
    this.onState = onState || (() => {});
    this.live = null;
    this.gen = 0;
    this.queue = [];
    this.status = 'off';
    this.streamKey = '';
  }

  /** Call when the player screen opens or the stream changes. */
  follow() {
    current = this;
    const cur = Video.cur;
    const key = cur ? Video.session + '|' + cur.src.url : '';
    if (!aiOn() || !cur) return this.stop();
    if (!aiCanRead(cur)) {
      if (key !== this.streamKey) {
        this.stop();
        this.streamKey = key;
        this.box.notice('AI subtitles work on live TV and catch-up. Movies and series are not supported yet.');
      }
      return;
    }
    if (key === this.streamKey && this.status !== 'off' && this.status !== 'error') return;
    this.streamKey = key;
    this.start();
  }

  /** Start fresh: a new channel never carries over words from the last one. */
  start() {
    const gen = ++this.gen;
    this.closeLive();
    this.box.clear();
    this.queue = [];
    this.silentFor = 0;
    this.heard = false;
    this.lastChunk = Date.now();
    this.failures = 0;
    this.warned = false;
    this.state('connecting');
    this.capture(true);
    clearInterval(this.watch);
    this.watch = setInterval(() => this.check(gen), 1000);
    this.connect(gen);
  }

  /** Native side (or, in a desktop browser, the page's own video element) starts or stops sending sound. */
  capture(on) {
    if (isAndroid) {
      sentLead = leadNow();
      Native.player({ cmd: 'ai', capture: !!on, lead: sentLead });
      return;
    }
    if (!on) return stopTap();
    const v = videoElement();
    const gen = this.gen;
    if (v) startTap(v, (pcm, rms) => gen === this.gen && this.chunk(toB64(pcm), rms)).catch(() => this.fail('The sound of this channel could not be read.', true));
  }

  handlers(gen) {
    return {
      text: (t) => {
        if (gen !== this.gen) return;
        meter.text();
        pushLead(false);
        this.box.add(t);
      },
      turnEnd: () => gen === this.gen && this.box.breakLine(),
      goAway: () => gen === this.gen && this.renew(gen),
      dropped: (why) => gen === this.gen && this.dropped(gen, why),
    };
  }

  connect(gen) {
    if (this.connecting === gen) return;
    this.connecting = gen;
    new LiveClient(aiLang(), this.handlers(gen)).connect().then(
      (live) => {
        if (this.connecting === gen) this.connecting = 0;
        if (gen !== this.gen) return live.close();
        this.live = live;
        this.failures = 0;
        this.lastSent = Date.now();
        const q = this.queue.splice(0);
        for (let i = 0; i < q.length; i++) live.send(q[i]);
        this.state('on');
        clearTimeout(this.renewTimer);
        this.renewTimer = setTimeout(() => this.renew(gen), renewMs(live.model));
      },
      (e) => {
        if (this.connecting === gen) this.connecting = 0;
        if (gen !== this.gen) return;
        if (e.code === 'nokey') return this.fail('AI subtitles need a Gemini API key. Add one in Settings.', true);
        if (e.code === 'badkey') return this.fail('Google refused the Gemini API key. Check it in Settings.', true);
        if (e.code === 'quota') {
          // the quota comes back with time: try again in a minute
          this.box.notice('The Gemini quota is used up for now. AI subtitles try again every minute.');
          this.state('reconnecting');
          clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => gen === this.gen && this.connect(gen), 60000);
          return;
        }
        this.dropped(gen, e.message);
      }
    );
  }

  /** Opens the next session first, then retires the old one, so no speech is lost. */
  renew(gen) {
    if (gen !== this.gen || this.renewing) return;
    this.renewing = true;
    const old = this.live;
    new LiveClient(aiLang(), this.handlers(gen)).connect().then(
      (next) => {
        this.renewing = false;
        if (gen !== this.gen) return next.close();
        this.live = next;
        setTimeout(() => old && old.close(), 1500);
        clearTimeout(this.renewTimer);
        this.renewTimer = setTimeout(() => this.renew(gen), renewMs(next.model));
      },
      () => {
        this.renewing = false; // keep the old session; the drop handler takes over if it ends
      }
    );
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

  chunk(b64, rms) {
    if (this.status === 'off' || this.status === 'error' || this.status === 'stopped') return;
    this.lastChunk = Date.now();
    meter.sent(rms);
    if (rms < 1e-5) {
      this.silentFor += 100;
      if (this.silentFor === 8000 && !this.heard) this.box.notice('No sound is reaching AI subtitles from this channel.');
    } else {
      this.silentFor = 0;
      this.heard = true;
    }
    if (this.status === 'idle') {
      // sound is back after a pause: open a session again
      this.state('connecting');
      this.connect(this.gen);
    }
    this.lastSent = Date.now();
    if (this.live && this.live.open) this.live.send(b64);
    else {
      this.queue.push(b64);
      if (this.queue.length > 30) this.queue.shift(); // keep the last 3 s while connecting
    }
  }

  format(state, codec) {
    if (state === 'unsupported') this.box.notice(`This TV cannot decode the channel's sound (${codec}) for AI subtitles.`);
    if (state === 'unavailable') {
      this.warned = true;
      this.box.notice('This channel only plays without AI subtitles, so they are off for it.');
    }
  }

  /** Nothing arrives while the picture plays: the stream is encrypted or has no usable sound. */
  check(gen) {
    if (gen !== this.gen) return;
    // nothing to translate for a while: close the session instead of keeping it open
    if (this.live && this.status === 'on' && Date.now() - this.lastSent > IDLE_MS) {
      this.closeLive();
      this.state('idle');
    }
    if (this.warned) return;
    if (Video.state !== 'playing' || Video.buffering) {
      this.lastChunk = Date.now();
      return;
    }
    if (Date.now() - this.lastChunk > 10000) {
      this.warned = true;
      if (isAndroid && !Video.status().tap) this.box.notice('Restart the channel to start AI subtitles.');
      else this.box.notice('No sound is reaching AI subtitles from this channel.');
    }
  }

  fail(msg, final) {
    this.closeLive();
    this.capture(false);
    clearInterval(this.watch);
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
    this.streamKey = '';
    clearInterval(this.watch);
    this.closeLive();
    if (this.status !== 'off') this.capture(false);
    this.queue = [];
    this.box.clear();
    this.state('off');
  }

  /** Leaving the player screen. */
  detach() {
    this.stop();
    if (current === this) current = null;
  }
}

// the app went to the background: nothing plays, so close everything; start again on return
events.on('lifecycle', (m) => {
  if (!current) return;
  const c = current;
  if (m.state === 'background') c.stop();
  else if (m.state === 'resume') setTimeout(() => current === c && c.follow(), 1500);
});

export function setAi(on) {
  settings().aiSubs = !!on;
  saveSettings();
}

export function setLang(code) {
  settings().aiLang = code;
  saveSettings();
}

export function setDelay(ms) {
  settings().aiDelay = ms;
  saveSettings();
  pushLead(true);
}
