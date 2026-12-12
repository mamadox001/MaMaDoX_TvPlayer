// Backup links: the same channel found elsewhere (another quality in this playlist, or
// another playlist), used when a channel does not play.
import { Session, Playlists, liveSource } from './session.js';
import { loadSection } from './catalog.js';
import { settings } from '../store.js';
import { Video } from '../player/video.js';

// words that only describe the copy, not the channel
const TAGS = /\b(uhd|fhd|hd|sd|hq|lq|4k|8k|2160p?|1080[pi]?|720p?|576[pi]?|480p?|hevc|h\.?265|h\.?264|x265|x264|50fps|60fps|25fps|fps|backup|bkp|alt|vip|premium|plus|raw|multi(audio)?|direct|live|tv)\b/g;
// "FR:", "|AR|", "AR -", "[UK]", "(MA)" style country or group prefixes
const PREFIX = /^\s*(\[[^\]]{1,12}\]|\([^)]{1,12}\)|\|[^|]{1,12}\||[a-z]{2,4}\s*[:|\-–]\s+|[a-z]{2,4}\s*:)/i;

/** "FR: beIN Sports 1 FHD (backup)" and "beIN SPORTS 1 HD" give the same key. */
export function channelKey(name) {
  let s = String(name || '').toLowerCase();
  for (let i = 0; i < 2; i++) s = s.replace(PREFIX, '');
  s = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[★☆✪●◉•·*_+.,;!?'"`~^]/g, ' ')
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(TAGS, ' ')
    .replace(/&/g, ' and ')
    // spaces, punctuation and symbols go; letters of any script and digits stay
    .replace(/[\s!-\/:-@[-`{-~\u00a0-\u00bf\u2000-\u2bff\u3000-\u303f\ufe00-\ufe6f\uff00-\uff0f]+/g, '');
  return s;
}

const sections = new Map(); // playlist id -> live section (kept for this app session, 3 at most)

function liveOf(pl) {
  if (Session.pl && pl.id === Session.pl.id) return Session.catalog.ensure('live');
  if (sections.has(pl.id)) return Promise.resolve(sections.get(pl.id));
  return loadSection(pl.id, 'live').then((sec) => {
    sections.set(pl.id, sec);
    if (sections.size > 3) sections.delete(sections.keys().next().value);
    return sec;
  });
}

/** Other copies of ch: [{pl, ch}], this playlist's other qualities first. */
export function alternatives(ch) {
  const key = channelKey(ch.name);
  const epg = (ch.epg || '').toLowerCase();
  if (!key && !epg) return Promise.resolve([]);
  const pls = Playlists.list().slice().sort((a, b) => (Session.pl && a.id === Session.pl.id ? -1 : Session.pl && b.id === Session.pl.id ? 1 : 0));
  return Promise.all(pls.map((pl) => liveOf(pl).then((sec) => ({ pl, sec }), () => ({ pl, sec: null })))).then((all) => {
    const out = [];
    for (const { pl, sec } of all) {
      if (!sec || !sec.items) continue;
      for (const it of sec.items) {
        if (Session.pl && pl.id === Session.pl.id && it.id === ch.id) continue;
        if (it.adult && !ch.adult) continue;
        const same = (key && key.length >= 2 && channelKey(it.name) === key) || (epg && it.epg && it.epg.toLowerCase() === epg && channelKey(it.name).slice(0, 3) === key.slice(0, 3));
        if (same) out.push({ pl, ch: it });
        if (out.length >= 12) return out;
      }
    }
    return out;
  });
}

export const backupOn = () => settings().backupLinks !== false;

/** Plays the copy instead; the screen keeps showing the original channel. */
export function playAlternative(alt, original, placement) {
  const src = liveSource(alt.pl, alt.ch);
  Video.open(src, { kind: 'live', ch: original, fmt: src.fmt, triedAlt: true, via: { pl: alt.pl.id, plName: alt.pl.name, ch: alt.ch.id, name: alt.ch.name } }, placement || 'keep', { aspect: settings().aspect });
}

export function altLabel(alt) {
  const here = Session.pl && alt.pl.id === Session.pl.id;
  return { label: alt.ch.name, sub: here ? 'This playlist' : `Playlist: ${alt.pl.name}` };
}
