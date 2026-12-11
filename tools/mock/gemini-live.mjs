// Local stand-in for the Gemini Live API, for testing AI subtitles without a real key.
// Mints tokens, accepts Live Translate sessions, checks the audio format and answers with
// fake translated subtitles. Writes what it saw to stdout as JSON lines.
// Run: PORT=8099 node tools/mock/gemini-live.mjs   then start the app with
//      MAMADOX_GEMINI_TEST_URL=http://127.0.0.1:8099/
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = +process.env.PORT || 8099;
const DROP_AFTER = +process.env.DROP_AFTER || 0; // close sessions after N chunks (reconnect test)
const GOAWAY_AFTER = +process.env.GOAWAY_AFTER || 0; // send goAway after N chunks (renewal test)
const log = (o) => console.log(JSON.stringify(o));
let tokens = 0;
let sessions = 0;

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const key = req.headers['x-goog-api-key'] || new URL(req.url, 'http://x').searchParams.get('key');
    if (req.method === 'POST' && /auth_tokens/.test(req.url)) {
      if (key !== 'AIzaTEST_valid_key_000000000000000000') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }));
      }
      let cfg = {};
      try {
        cfg = JSON.parse(body);
      } catch (e) {
        /* empty */
      }
      // optional failures, to test the fallbacks
      if (process.env.NO_V1BETA && /v1beta/.test(req.url)) {
        log({ ev: 'token-404-version', url: req.url });
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 404, message: 'Method not found.', status: 'NOT_FOUND' } }));
      }
      const m = cfg.bidiGenerateContentSetup && cfg.bidiGenerateContentSetup.model;
      if (process.env.BAD_MODELS && m && process.env.BAD_MODELS.split(',').some((b) => m.endsWith(b))) {
        log({ ev: 'token-404-model', model: m });
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 404, message: `models/${m.replace('models/', '')} is not found for API version, or is not supported for bidiGenerateContent.`, status: 'NOT_FOUND' } }));
      }
      // like Google: token times are checked against the server's clock
      if (!(Date.parse(cfg.expireTime) > Date.now())) {
        log({ ev: 'token-expired', expireTime: cfg.expireTime });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 400, message: 'expire_time must be in the future', status: 'INVALID_ARGUMENT' } }));
      }
      tokens++;
      log({ ev: 'token', n: tokens, body: cfg });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ name: 'auth_tokens/test' + tokens }));
    }
    res.writeHead(404);
    res.end();
  });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  log({ ev: 'upgrade', url: req.url.replace(/access_token=[^&]+/, 'access_token=…') });
  wss.handleUpgrade(req, sock, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  const id = ++sessions;
  let chunks = 0;
  let bad = 0;
  let loud = 0;
  let setup = null;
  ws.on('message', (data) => {
    let m;
    try {
      m = JSON.parse(data.toString());
    } catch (e) {
      return log({ ev: 'bad-json', id });
    }
    if (m.setup) {
      setup = m.setup;
      log({ ev: 'setup', id, setup: m.setup });
      ws.send(JSON.stringify({ setupComplete: {} }));
      return;
    }
    const audio = m.realtimeInput && (m.realtimeInput.audio || (m.realtimeInput.mediaChunks && m.realtimeInput.mediaChunks[0]));
    if (audio) {
      chunks++;
      const buf = Buffer.from(audio.data, 'base64');
      if (buf.length !== 3200 || audio.mimeType !== 'audio/pcm;rate=16000') bad++;
      let sq = 0;
      for (let i = 0; i < buf.length; i += 2) sq += (buf.readInt16LE(i) / 32768) ** 2;
      const rms = Math.sqrt(sq / (buf.length / 2));
      if (rms > 0.01) loud++;
      if (chunks % 20 === 0) {
        const lang = setup && setup.generationConfig && setup.generationConfig.translationConfig && setup.generationConfig.translationConfig.targetLanguageCode;
        log({ ev: 'audio', id, chunks, bad, loud, rms: +rms.toFixed(4), lang });
        const words = `[${lang}] subtitle ${chunks / 20} from session ${id}, a fairly long translated sentence to test line wrapping`.split(' ');
        words.forEach((w, i) => setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ serverContent: { outputTranscription: { text: (i ? ' ' : '') + w } } })), i * 40));
        setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ serverContent: { turnComplete: true } })), words.length * 40 + 50);
      }
      if (GOAWAY_AFTER && chunks === GOAWAY_AFTER) ws.send(JSON.stringify({ goAway: { timeLeft: '5s' } }));
      if (DROP_AFTER && chunks === DROP_AFTER) ws.close(1011, 'test drop');
    }
  });
  ws.on('close', (code, reason) => log({ ev: 'close', id, code, reason: String(reason), chunks, bad }));
});

server.listen(PORT, '127.0.0.1', () => log({ ev: 'listening', port: PORT }));
