// AI live subtitles, app side: keeps the viewer's Gemini API key (encrypted on disk, never
// sent to the page) and turns it into one-use, short-lived tokens for each Live session.
'use strict';
const fs = require('fs');
const path = require('path');
const { GoogleGenAI, Modality } = require('@google/genai');

// Newest first. If Google rejects one (not available on this key or region), the next is used.
const MODELS = ['gemini-4-live-translate', 'gemini-3.5-live-translate-preview'];
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
// for automated tests only: point the app at a local stand-in for Google's service
const BASE = process.env.MAMADOX_GEMINI_TEST_URL || '';

// A key can be built into the app (builtin-key.dat, made by build-windows.sh from the
// GEMINI_API_KEY variable, never committed). It is only scrambled, not secret: anyone who
// unpacks the app can recover it. A viewer's own key, if saved, is used instead.
const PAD = 'MaMaDoX-TvPlayer';
function builtinKey() {
  try {
    const b = fs.readFileSync(path.join(__dirname, 'builtin-key.dat'));
    let out = '';
    for (let i = 0; i < b.length; i++) out += String.fromCharCode(b[i] ^ PAD.charCodeAt(i % PAD.length));
    return out.trim();
  } catch (e) {
    return '';
  }
}

function create({ data, protect }) {
  // protect: { encrypt(str) -> Buffer, decrypt(Buffer) -> str } (Electron safeStorage), or null
  const file = path.join(data, 'gemini-key.bin');
  const builtin = builtinKey();
  let modelIndex = 0;
  // Token times must be in Google's time. A PC clock that is off (often a wrong time zone)
  // would make every token "expire in the past", so the app reads Google's clock instead.
  let skewMs = 0;
  let skewKnown = false;

  async function syncClock() {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch((BASE || 'https://generativelanguage.googleapis.com/') + 'v1alpha/models?pageSize=1', { method: 'GET', signal: ctl.signal });
      clearTimeout(t);
      const d = Date.parse(r.headers.get('date') || '');
      if (!isNaN(d)) {
        // Date has 1 s resolution: aim at the middle of that second
        skewMs = d + 500 - Date.now();
        skewKnown = true;
      }
    } catch (e) {
      /* no answer: keep the PC clock */
    }
  }

  function ownKey() {
    try {
      const b = fs.readFileSync(file);
      return protect ? protect.decrypt(b) : b.toString('utf8');
    } catch (e) {
      return '';
    }
  }

  function readKey() {
    return ownKey() || builtin;
  }

  function writeKey(key) {
    if (!key) return fs.rmSync(file, { force: true });
    const b = protect ? protect.encrypt(key) : Buffer.from(key, 'utf8');
    fs.writeFileSync(file + '.tmp', b, { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }

  function liveConfig(lang) {
    return {
      // Live Translate answers with translated speech; we only keep its written transcript.
      responseModalities: [Modality.AUDIO],
      outputAudioTranscription: {},
      // echo: still show subtitles when the channel already speaks the chosen language
      translationConfig: { targetLanguageCode: lang, echoTargetLanguage: true },
    };
  }

  // Live Translate takes ephemeral tokens on v1beta; v1alpha is the fallback
  const VERSIONS = ['v1beta', 'v1alpha'];
  let versionIndex = 0;
  const http = () => (BASE ? { apiVersion: VERSIONS[versionIndex], baseUrl: BASE } : { apiVersion: VERSIONS[versionIndex] });

  async function mint(key, lang) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await mintOnce(key, lang);
      } catch (e) {
        const m = String((e && e.message) || e);
        if (attempt >= 2) throw e;
        if (/expire_?time|in the future|in the past/i.test(m)) {
          await syncClock(); // the clock moved, or the first check failed: read Google's again
          continue;
        }
        if (/404|NOT_FOUND|not found/i.test(m)) {
          // not offered to this key: the next model, or the other API version
          if (/model/i.test(m) && modelIndex < MODELS.length - 1) modelIndex++;
          else if (versionIndex < VERSIONS.length - 1) versionIndex++;
          else throw e;
          continue;
        }
        throw e;
      }
    }
  }

  async function mintOnce(key, lang) {
    const ai = new GoogleGenAI({ apiKey: key, httpOptions: http() });
    const model = MODELS[modelIndex];
    const config = liveConfig(lang);
    if (!skewKnown) await syncClock();
    const now = Date.now() + skewMs;
    const token = await ai.authTokens.create({
      config: {
        uses: 1, // one session per token
        // the token must outlive the session (up to an hour); a new session must start within a minute
        expireTime: new Date(now + 65 * 60 * 1000).toISOString(),
        newSessionExpireTime: new Date(now + 60 * 1000).toISOString(),
        // lock the token to this model and setup, so it is useless for anything else
        liveConnectConstraints: { model, config },
        httpOptions: http(),
      },
    });
    return { token: token.name, model, config, apiVersion: VERSIONS[versionIndex], baseUrl: BASE || undefined };
  }

  function explain(e) {
    const m = String((e && e.message) || e || '');
    if (/API[_ ]?key|API_KEY_INVALID|PERMISSION_DENIED|401|403/i.test(m)) return { status: 401, code: 'badkey', error: 'Google refused this API key. Check that it is a Gemini API key and that it is active.' };
    if (/expire_?time|in the future/i.test(m)) return { status: 400, code: 'clock', error: "Your computer's clock is wrong. In Windows Settings, turn on Set time automatically and Set time zone automatically, then try again." };
    if (/quota|RESOURCE_EXHAUSTED|429/i.test(m)) return { status: 429, code: 'quota', error: 'Your Gemini quota is used up for now. Try again later or check your plan in Google AI Studio.' };
    if (/ENOTFOUND|ECONN|ETIMEDOUT|fetch failed|network/i.test(m)) return { status: 503, code: 'offline', error: 'The app could not reach Google. Check the internet connection.' };
    return { status: 502, code: 'error', error: 'Google answered: ' + m.slice(0, 200) };
  }

  return {
    status: () => ({ hasKey: !!readKey(), ownKey: !!ownKey(), builtin: !!builtin, model: MODELS[modelIndex], encrypted: !!protect }),

    /** For tests: how far the PC clock is from Google's. */
    clockSkew: () => skewMs,

    /** Saves a key after checking it with Google; an empty key removes it. */
    async setKey(key) {
      key = String(key || '').trim();
      if (!key) {
        writeKey('');
        return { ok: true };
      }
      if (!/^[A-Za-z0-9._-]{20,200}$/.test(key)) throw { status: 400, code: 'badkey', error: 'That does not look like an API key. Copy it again from Google AI Studio.' };
      try {
        await mint(key, 'en');
      } catch (e) {
        throw explain(e);
      }
      writeKey(key);
      return { ok: true };
    },

    /** A one-use token for one Live session, locked to the model and language. */
    async token(lang, failedModel) {
      if (!LANG.test(String(lang || ''))) lang = 'en';
      // the page reports when Google did not accept the model: move on to the next one
      if (failedModel && failedModel === MODELS[modelIndex] && modelIndex < MODELS.length - 1) modelIndex++;
      const key = readKey();
      if (!key) throw { status: 400, code: 'nokey', error: 'Add your Gemini API key in Settings.' };
      try {
        return await mint(key, lang);
      } catch (e) {
        throw explain(e);
      }
    },
  };
}

module.exports = { create, MODELS };
