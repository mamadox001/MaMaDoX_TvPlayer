// Interface language: English, French or Arabic. Text is written in English in the code and
// translated where it reaches the screen (every textContent and text node), so screens need
// no changes. Values inside sentences ("Switching to {} in {} s") are matched by patterns.
import fr from './fr.js';
import ar from './ar.js';

const EXTRA = {
  fr: { days: ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'], months: ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'] },
  ar: { days: ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'], months: ['يناير', 'فبراير', 'مارس', 'أبريل', 'ماي', 'يونيو', 'يوليوز', 'غشت', 'شتنبر', 'أكتوبر', 'نونبر', 'دجنبر'] },
};
const EN_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DICTS = { fr, ar };

let lang = 'en';
let exact = null; // Map English -> translation
let byFirst = null; // first word -> [pattern]
let byLast = null; // last word -> [pattern]
let loose = []; // patterns that start and end with a value
const memo = new Map();

export const LANGS = [
  ['auto', 'Device language'],
  ['en', '\u200eEnglish'],
  ['fr', 'Français'],
  ['ar', 'العربية'],
];

export function deviceLang() {
  const l = String((navigator.languages && navigator.languages[0]) || navigator.language || 'en').toLowerCase();
  if (l.indexOf('ar') === 0) return 'ar';
  if (l.indexOf('fr') === 0) return 'fr';
  return 'en';
}

export const currentLang = () => lang;
export const dayName = (i) => (lang === 'en' ? EN_DAYS[i] : EXTRA[lang].days[i]);
export const monthName = (i) => (lang === 'en' ? EN_MONTHS[i] : EXTRA[lang].months[i]);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const words = (s) => s.trim().split(/\s+/);

/** Chooses the language: 'auto' follows the device. */
export function setLang(choice) {
  lang = choice === 'en' || choice === 'fr' || choice === 'ar' ? choice : deviceLang();
  memo.clear();
  const root = document.documentElement;
  root.setAttribute('lang', lang);
  root.className = root.className.replace(/\blang-\w+/g, '').trim() + ' lang-' + lang;
  if (lang === 'en') {
    exact = null;
    return lang;
  }
  const d = DICTS[lang];
  exact = new Map();
  byFirst = new Map();
  byLast = new Map();
  loose = [];
  for (const k in d) {
    if (k.indexOf('{}') < 0) {
      exact.set(k, d[k]);
      continue;
    }
    const parts = k.split('{}');
    const re = new RegExp('^' + parts.map(esc).join('([\\s\\S]+?)') + '$');
    const p = { re, out: d[k] };
    const first = parts[0].trim() ? words(parts[0])[0].toLowerCase() : '';
    const last = parts[parts.length - 1].trim() ? words(parts[parts.length - 1]).pop().toLowerCase() : '';
    if (first) (byFirst.get(first) || byFirst.set(first, []).get(first)).push(p);
    else if (last) (byLast.get(last) || byLast.set(last, []).get(last)).push(p);
    else loose.push(p);
  }
  return lang;
}

function viaPattern(s, depth) {
  const w = words(s);
  const lists = [byFirst.get(w[0].toLowerCase()), byLast.get(w[w.length - 1].toLowerCase()), loose];
  for (let li = 0; li < lists.length; li++) {
    const list = lists[li];
    if (!list) continue;
    for (const p of list) {
      const m = p.re.exec(s);
      if (!m) continue;
      // "{} at {}" style patterns only fit short values, not whole sentences
      if (li === 2 && m.slice(1).some((v) => v.length > 24)) continue;
      return p.out.replace(/\{(\d)\}/g, (_, i) => {
        const v = m[+i + 1] || '';
        // a value can itself be text to translate ("Subtitles: Later by 0.5 s")
        return (depth < 2 && one(v, depth + 1)) || v;
      });
    }
  }
  return null;
}

function one(s, depth) {
  return exact.get(s) || viaPattern(s, depth || 0);
}

/** Several sentences glued together ("A. B. C."): the longest known runs are translated. */
function sentences(core) {
  // cut after . ! ? … followed by a space
  const sents = [];
  let start = 0;
  for (let i = 0; i < core.length; i++) {
    if ('.!?…'.indexOf(core[i]) < 0 || (i + 1 < core.length && !/\s/.test(core[i + 1]))) continue;
    let next = i + 1;
    while (next < core.length && /\s/.test(core[next])) next++;
    sents.push(core.slice(start, next));
    start = next;
    i = next - 1;
  }
  if (start < core.length) sents.push(core.slice(start));
  if (sents.length < 2) return null;
  let out = '';
  let any = false;
  for (let a = 0; a < sents.length; ) {
    let done = false;
    for (let b = sents.length; b > a; b--) {
      const run = sents.slice(a, b).join('');
      const body = run.trim();
      const gap = run.slice(body.length + (run.length - run.replace(/^\s+/, '').length));
      let t = one(body);
      if (t == null && /[.!?…]$/.test(body)) {
        const bare = one(body.slice(0, -1));
        if (bare != null) t = bare + body.slice(-1);
      }
      if (t != null) {
        out += t + gap;
        any = true;
        a = b;
        done = true;
        break;
      }
    }
    if (!done) {
      out += sents[a];
      a++;
    }
  }
  return any ? out : null;
}

/** Translates a piece of interface text; anything unknown stays as it is. */
export function tr(s) {
  if (!exact || typeof s !== 'string' || s.length < 2 || !/[A-Za-z]/.test(s)) return s;
  let r = memo.get(s);
  if (r !== undefined) return r;
  const lead = /^\s*/.exec(s)[0];
  const trail = /\s*$/.exec(s)[0];
  const core = s.trim();
  r = one(core);
  if (r == null && core.length > 20) r = sentences(core);
  r = r == null ? s : lead + r + trail;
  if (memo.size > 3000) memo.clear();
  memo.set(s, r);
  return r;
}

/** Puts translation on everything the interface writes to the screen. */
export function installTranslation() {
  const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
  if (desc && desc.set && !Node.prototype.__trPatched) {
    Object.defineProperty(Node.prototype, 'textContent', {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set(v) {
        desc.set.call(this, exact && !this.noTr && typeof v === 'string' ? tr(v) : v);
      },
    });
    Node.prototype.__trPatched = true;
  }
  const make = document.createTextNode;
  document.createTextNode = function (v) {
    return make.call(document, exact && typeof v === 'string' ? tr(v) : v);
  };
}
