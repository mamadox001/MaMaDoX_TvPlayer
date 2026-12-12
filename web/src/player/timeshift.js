// Pause live TV: the TV records the channel you watch (the last 30 or 60 minutes, set in
// Settings > Live TV) so you can pause it, go back and return to live.
import { Native, events, isAndroid } from '../native.js';
import { Video } from './video.js';
import { settings } from '../store.js';

Video.tsFor = (src, meta, opts) => (isAndroid && meta.kind === 'live' && !(opts && opts.muted) ? settings().timeshift || 0 : 0);

let unavailable = null; // session for which the recording could not work, and why

events.on('ts', (m) => {
  if (m.session !== Video.session) return;
  unavailable = { session: m.session, ev: m.ev, why: m.why };
  Video.ev.emit('timeshift', unavailable);
});

export const Timeshift = {
  /** On for this stream: {behind, kept} in ms, or null. */
  info() {
    const st = Video.status();
    return st && st.ts ? st.ts : null;
  },
  enabled() {
    return (settings().timeshift || 0) > 0;
  },
  why() {
    return unavailable && unavailable.session === Video.session ? unavailable.ev : '';
  },
  /** Goes back (positive) or forward (negative) by ms; forward past live means live. */
  jump(ms) {
    const t = this.info();
    if (!t) return false;
    const behind = Math.max(0, Math.min(t.kept - 1500, t.behind + ms));
    if (behind < 2500) Native.player({ cmd: 'tsLive' });
    else Native.player({ cmd: 'tsSeek', behind });
    return true;
  },
  live() {
    Native.player({ cmd: 'tsLive' });
  },
};

/** 1:05:12 / 5:12 */
export function fmtBehind(ms) {
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const two = (n) => ('0' + n).slice(-2);
  return h ? `${h}:${two(m)}:${two(ss)}` : `${m}:${two(ss)}`;
}
