// Taps the player's sound without changing what the speakers play, and turns it into
// 16 kHz mono 16-bit little-endian PCM in 100 ms chunks (1,600 samples, 3,200 bytes).

// Runs on the audio thread. Downmixes to mono, low-passes and resamples with a windowed
// sinc filter (works for any device rate: 44.1, 48, 96 kHz...), then packs Int16 chunks.
const WORKLET = `
class Pcm16k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    // low-pass at 7.2 kHz (below the 8 kHz Nyquist of the output), 64-tap Blackman window
    const taps = 64, fc = 7200 / sampleRate;
    this.taps = taps;
    this.h = new Float32Array(taps);
    let sum = 0;
    for (let i = 0; i < taps; i++) {
      const x = i - (taps - 1) / 2;
      const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
      const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (taps - 1));
      this.h[i] = sinc * w;
      sum += this.h[i];
    }
    for (let i = 0; i < taps; i++) this.h[i] /= sum;
    this.hist = new Float32Array(8192);
    this.len = 0;          // samples held in hist
    this.pos = 0;          // next output position, in input samples, relative to hist[0]
    this.out = new Int16Array(1600);
    this.n = 0;
    this.sq = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || !input[0]) return true;
    const frames = input[0].length;
    const ch = input.length;
    if (this.len + frames > this.hist.length) {
      // drop what the filter no longer needs
      const keep = Math.ceil(this.taps + this.ratio);
      const start = Math.max(0, Math.floor(this.pos) - keep);
      this.hist.copyWithin(0, start, this.len);
      this.len -= start;
      this.pos -= start;
    }
    for (let i = 0; i < frames; i++) {
      let s = 0;
      for (let c = 0; c < ch; c++) s += input[c][i];
      this.hist[this.len++] = s / ch;
    }
    const half = this.taps / 2;
    while (this.pos + half < this.len) {
      const base = Math.floor(this.pos) - half + 1;
      let acc = 0;
      for (let k = 0; k < this.taps; k++) {
        const j = base + k;
        if (j >= 0) acc += this.hist[j] * this.h[k];
      }
      const v = acc < -1 ? -1 : acc > 1 ? 1 : acc;
      this.sq += v * v;
      this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === 1600) {
        const pcm = this.out.slice(0).buffer;
        this.port.postMessage({ pcm, rms: Math.sqrt(this.sq / 1600) }, [pcm]);
        this.n = 0;
        this.sq = 0;
      }
      this.pos += this.ratio;
    }
    return true;
  }
}
registerProcessor('pcm-16k', Pcm16k);
`;

let ctx = null;
let source = null;
let tapped = null; // the video element the source belongs to
let node = null;
let ready = null;

/**
 * Starts sending chunks to onChunk(ArrayBuffer, rms). Normal playback goes on through the
 * same audio graph, so the speakers are unaffected.
 */
export async function startTap(video, onChunk) {
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    // the video's sound now runs through this context: never let it stay paused
    // (sound device changes, sleep, focus rules can suspend it)
    const wake = () => {
      if (ctx.state !== 'running' && ctx.state !== 'closed') ctx.resume().catch(() => {});
    };
    ctx.onstatechange = () => setTimeout(wake, 200);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    video.addEventListener('play', wake);
  }
  if (!ready) {
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    ready = ctx.audioWorklet.addModule(url);
  }
  await ready;
  if (tapped !== video) {
    // A media element can be routed into Web Audio only once: keep that route for good.
    source = ctx.createMediaElementSource(video);
    source.connect(ctx.destination);
    tapped = video;
  }
  stopTap();
  node = new AudioWorkletNode(ctx, 'pcm-16k', { numberOfInputs: 1, numberOfOutputs: 0, channelCountMode: 'max' });
  node.port.onmessage = (e) => onChunk(e.data.pcm, e.data.rms);
  source.connect(node);
  if (ctx.state !== 'running') await ctx.resume();
}

export function stopTap() {
  if (node) {
    try {
      source.disconnect(node);
    } catch (e) {
      /* already disconnected */
    }
    node.port.onmessage = null;
    node = null;
  }
}

export function tapRunning() {
  return !!node;
}
