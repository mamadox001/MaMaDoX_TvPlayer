// Reads the stream's sound BEFORE it is played, so AI subtitles can be timed to the picture.
//
// hls.js and mpegts.js hand the player fragmented MP4 through Media Source Extensions,
// seconds ahead of playback. We keep a copy of the audio they append, decode it with
// WebCodecs, turn it into 16 kHz mono 16-bit chunks of 100 ms, and stamp each chunk with
// the playback time (video.currentTime) at which it will be heard.

// ------------------------------------------------------------------ MSE hook

let listener = null; // (sourceBuffer, ArrayBuffer view) for every append
const MS = window.MediaSource || window.ManagedMediaSource;
if (MS && window.SourceBuffer && !SourceBuffer.prototype.__aiTap) {
  const add = MS.prototype.addSourceBuffer;
  MS.prototype.addSourceBuffer = function (mime) {
    const sb = add.call(this, mime);
    sb.__mime = String(mime || '');
    return sb;
  };
  const append = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    // remember each sound buffer's init segment: it is appended once, often before subtitles start
    try {
      const mime = this.__mime || '';
      if ((/^audio\//i.test(mime) || /mp4a/i.test(mime)) && data && data.byteLength < 65536) {
        const v = data instanceof ArrayBuffer ? new DataView(data) : new DataView(data.buffer, data.byteOffset, data.byteLength);
        if (find(v, 0, v.byteLength, ['moov'])) this.__aiTrack = initTrack(v);
      }
    } catch (e) {
      /* not ours to break */
    }
    if (listener) {
      try {
        listener(this, data);
      } catch (e) {
        /* subtitles must never break playback */
      }
    }
    return append.call(this, data);
  };
  SourceBuffer.prototype.__aiTap = true;
}

// ------------------------------------------------------------------ MP4 boxes

function boxes(v, start, end, cb) {
  let p = start;
  while (p + 8 <= end) {
    let size = v.getUint32(p);
    const type = String.fromCharCode(v.getUint8(p + 4), v.getUint8(p + 5), v.getUint8(p + 6), v.getUint8(p + 7));
    let hdr = 8;
    if (size === 1) {
      size = v.getUint32(p + 8) * 4294967296 + v.getUint32(p + 12);
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    if (cb(type, p + hdr, p + size, p) === false) break;
    p += size;
  }
}

function find(v, start, end, path) {
  let found = null;
  boxes(v, start, end, (type, s, e) => {
    if (type !== path[0]) return true;
    found = path.length === 1 ? [s, e] : find(v, s, e, path.slice(1));
    return !found;
  });
  return found;
}

/** Init segment: the sound track's id, timescale and decoder config. */
function parseInit(v) {
  const moov = find(v, 0, v.byteLength, ['moov']);
  if (!moov) return null;
  let out = null;
  boxes(v, moov[0], moov[1], (type, s, e) => {
    if (type !== 'trak') return true;
    const hdlr = find(v, s, e, ['mdia', 'hdlr']);
    if (!hdlr || String.fromCharCode(v.getUint8(hdlr[0] + 8), v.getUint8(hdlr[0] + 9), v.getUint8(hdlr[0] + 10), v.getUint8(hdlr[0] + 11)) !== 'soun') return true;
    const tkhd = find(v, s, e, ['tkhd']);
    const mdhd = find(v, s, e, ['mdia', 'mdhd']);
    const stsd = find(v, s, e, ['mdia', 'minf', 'stbl', 'stsd']);
    if (!tkhd || !mdhd || !stsd) return true;
    const tv = v.getUint8(tkhd[0]);
    const id = v.getUint32(tkhd[0] + (tv === 1 ? 20 : 12));
    const mv = v.getUint8(mdhd[0]);
    const timescale = v.getUint32(mdhd[0] + (mv === 1 ? 20 : 12));
    // stsd: version/flags(4) count(4), then the sample entry
    const entry = stsd[0] + 8;
    const fmt = String.fromCharCode(v.getUint8(entry + 4), v.getUint8(entry + 5), v.getUint8(entry + 6), v.getUint8(entry + 7));
    const channels = v.getUint16(entry + 8 + 16);
    const rate = v.getUint32(entry + 8 + 24) >>> 16;
    const esds = fmt === 'mp4a' ? find(v, entry + 8 + 28, entry + v.getUint32(entry), ['esds']) : null;
    let asc = null;
    if (esds) {
      // walk the descriptors to DecoderSpecificInfo (tag 5)
      let p = esds[0] + 4;
      while (p < esds[1]) {
        const tag = v.getUint8(p++);
        let len = 0;
        for (let i = 0; i < 4; i++) {
          const b = v.getUint8(p++);
          len = (len << 7) | (b & 0x7f);
          if (!(b & 0x80)) break;
        }
        if (tag === 3) p += 3; // ES_ID + flags, then nested descriptors
        else if (tag === 4) p += 13; // DecoderConfig fields, then DecoderSpecificInfo
        else if (tag === 5) {
          asc = new Uint8Array(v.buffer, v.byteOffset + p, len).slice();
          break;
        } else p += len;
      }
    }
    if (fmt === 'mp4a' && asc && asc.length >= 2) {
      const aot = asc[0] >> 3;
      out = { id, timescale, channels, rate, codec: 'mp4a.40.' + (aot === 31 ? 2 : aot), description: asc };
    } else if (fmt === '.mp3' || fmt === 'mp4a') {
      out = { id, timescale, channels, rate, codec: 'mp3' };
    }
    return !out;
  });
  return out;
}

function initTrack(v) {
  const t = parseInit(v);
  if (!t) return null;
  const trex = find(v, 0, v.byteLength, ['moov', 'mvex', 'trex']);
  if (trex) {
    t.defDur = v.getUint32(trex[0] + 12);
    t.defSize = v.getUint32(trex[0] + 16);
  }
  return t;
}

/** Media segment: the sound samples with their times, in seconds. */
function parseSegment(v, track) {
  const samples = [];
  boxes(v, 0, v.byteLength, (type, s, e, boxStart) => {
    if (type !== 'moof') return true;
    boxes(v, s, e, (t2, ts, te) => {
      if (t2 !== 'traf') return true;
      const tfhd = find(v, ts, te, ['tfhd']);
      if (!tfhd || v.getUint32(tfhd[0] + 4) !== track.id) return true;
      const ff = v.getUint32(tfhd[0]) & 0xffffff;
      let q = tfhd[0] + 8;
      let base = boxStart; // default-base-is-moof (what hls.js and mpegts.js write)
      if (ff & 1) {
        base = v.getUint32(q) * 4294967296 + v.getUint32(q + 4);
        q += 8;
      }
      if (ff & 2) q += 4;
      let defDur = track.defDur || 1024;
      let defSize = track.defSize || 0;
      if (ff & 8) {
        defDur = v.getUint32(q);
        q += 4;
      }
      if (ff & 0x10) {
        defSize = v.getUint32(q);
        q += 4;
      }
      const tfdt = find(v, ts, te, ['tfdt']);
      let time = 0;
      if (tfdt) time = v.getUint8(tfdt[0]) === 1 ? v.getUint32(tfdt[0] + 4) * 4294967296 + v.getUint32(tfdt[0] + 8) : v.getUint32(tfdt[0] + 4);
      boxes(v, ts, te, (t3, rs) => {
        if (t3 !== 'trun') return true;
        const rf = v.getUint32(rs) & 0xffffff;
        const count = v.getUint32(rs + 4);
        let r = rs + 8;
        let off = base;
        if (rf & 1) {
          off = base + v.getInt32(r);
          r += 4;
        }
        if (rf & 4) r += 4;
        for (let i = 0; i < count; i++) {
          let dur = defDur;
          let size = defSize;
          if (rf & 0x100) {
            dur = v.getUint32(r);
            r += 4;
          }
          if (rf & 0x200) {
            size = v.getUint32(r);
            r += 4;
          }
          if (rf & 0x400) r += 4;
          if (rf & 0x800) r += 4;
          if (off + size > v.byteLength) return false;
          samples.push({ t: time / track.timescale, d: dur / track.timescale, data: new Uint8Array(v.buffer, v.byteOffset + off, size) });
          off += size;
          time += dur;
        }
        return true;
      });
      return true;
    });
    return true;
  });
  return samples;
}

// ------------------------------------------------------------------ 16 kHz resampler

class Resampler {
  constructor(rate) {
    this.ratio = rate / 16000;
    const taps = (this.taps = 64);
    const fc = 7200 / rate;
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
    this.rate = rate;
    this.hist = new Float32Array(16384);
    this.len = 0;
    this.pos = 0;
    this.t0 = -1; // time of hist[0], seconds
    this.out = new Int16Array(1600);
    this.n = 0;
    this.sq = 0;
  }
  /** mono: Float32Array at the input rate, starting at time t. */
  push(mono, t, emit) {
    if (this.len + mono.length > this.hist.length) {
      const keep = Math.ceil(this.taps + this.ratio);
      const start = Math.max(0, Math.floor(this.pos) - keep);
      this.hist.copyWithin(0, start, this.len);
      this.len -= start;
      this.pos -= start;
      if (this.t0 >= 0) this.t0 += start / this.rate;
      if (this.len + mono.length > this.hist.length) {
        const g = new Float32Array((this.len + mono.length) * 2);
        g.set(this.hist.subarray(0, this.len));
        this.hist = g;
      }
    }
    if (this.t0 < 0) this.t0 = t - this.len / this.rate;
    this.hist.set(mono, this.len);
    this.len += mono.length;
    const half = this.taps / 2;
    while (this.pos + half < this.len) {
      if (this.n === 0) this.chunkT = this.t0 + this.pos / this.rate;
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
        emit(this.out.slice(0).buffer, this.chunkT, Math.sqrt(this.sq / 1600));
        this.n = 0;
        this.sq = 0;
      }
      this.pos += this.ratio;
    }
  }
}

// ------------------------------------------------------------------ the tap

/**
 * Starts collecting sound ahead of playback. onChunk(pcm ArrayBuffer, time seconds, rms).
 * Returns a handle with stop(); handle.active tells whether any sound has been found.
 */
export function startStreamTap(onChunk) {
  if (!window.AudioDecoder || !MS) return null;
  const tap = { active: false, stopped: false, stats: { appends: 0, samples: 0, outputs: 0, chunks: 0, errors: '' } };
  let track = null;
  let decoder = null;
  let resampler = null;
  let lastEnd = -1;
  let configured = '';

  function reset() {
    if (decoder) {
      try {
        decoder.close();
      } catch (e) {
        /* closed */
      }
    }
    decoder = null;
    resampler = null;
    configured = '';
    lastEnd = -1;
  }

  function configure() {
    const key = track.codec + track.rate + track.channels;
    if (decoder && configured === key) return true;
    reset();
    try {
      decoder = new AudioDecoder({
        output: (ad) => {
          try {
            out(ad);
          } finally {
            ad.close();
          }
        },
        error: (e) => {
          tap.stats.errors = String((e && e.message) || e);
          reset();
        },
      });
      const cfg = { codec: track.codec, sampleRate: track.rate || 48000, numberOfChannels: track.channels || 2 };
      if (track.description) cfg.description = track.description;
      decoder.configure(cfg);
      configured = key;
      return true;
    } catch (e) {
      tap.stats.errors = String((e && e.message) || e);
      decoder = null;
      return false;
    }
  }

  function out(ad) {
    if (tap.stopped) return;
    tap.stats.outputs++;
    const n = ad.numberOfFrames;
    const ch = ad.numberOfChannels;
    const mono = new Float32Array(n);
    const tmp = new Float32Array(n);
    for (let c = 0; c < ch; c++) {
      ad.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
      for (let i = 0; i < n; i++) mono[i] += tmp[i];
    }
    if (ch > 1) for (let i = 0; i < n; i++) mono[i] /= ch;
    if (!resampler || resampler.rate !== ad.sampleRate) resampler = new Resampler(ad.sampleRate);
    resampler.push(mono, ad.timestamp / 1e6, (pcm, t, rms) => {
      tap.stats.chunks++;
      onChunk(pcm, t, rms);
    });
  }

  const mine = (sb, data) => {
    if (tap.stopped) return;
    tap.stats.appends++;
    const mime = sb.__mime || '';
    if (/mpeg|mp3/i.test(mime) && !/mp4/i.test(mime)) return; // raw MP3: not handled here
    const v = data instanceof ArrayBuffer ? new DataView(data) : new DataView(data.buffer, data.byteOffset, data.byteLength);
    const isAudioSb = /^audio\//i.test(mime) || /mp4a/i.test(mime);
    if (!isAudioSb) return;
    const t = sb.__aiTrack; // set by the hook, from this buffer's init segment
    if (t && t !== track) {
      if (!track || t.codec !== track.codec || t.rate !== track.rate || t.channels !== track.channels) reset();
      track = t;
    }
    if (!track || !find(v, 0, v.byteLength, ['moof'])) return;
    const offset = sb.timestampOffset || 0;
    const samples = parseSegment(v, track);
    tap.stats.samples += samples.length;
    if (!samples.length || !configure()) return;
    const start = samples[0].t + offset;
    // a gap, or the player replacing what it had (quality switch, seek): start the decoder over
    if (lastEnd >= 0 && (start < lastEnd - 0.05 || start > lastEnd + 0.5)) {
      reset();
      if (!configure()) return;
      if (tap.onRestart) tap.onRestart(start);
    }
    for (const s of samples) {
      try {
        decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round((s.t + offset) * 1e6), duration: Math.round(s.d * 1e6), data: s.data }));
      } catch (e) {
        reset();
        return;
      }
      lastEnd = s.t + offset + s.d;
    }
    tap.active = true;
  };

  listener = mine;
  tap.stop = () => {
    tap.stopped = true;
    if (listener === mine) listener = null; // a newer tap may own it already
    reset();
  };
  return tap;
}
