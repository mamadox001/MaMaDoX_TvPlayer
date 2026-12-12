// Windows app: multi-view. Two or four live channels at once; the selected screen has the
// sound. Each screen is its own player (hls.js / mpegts.js), so each one uses a connection
// to your provider: subscriptions that allow one screen can show only one.
import { h } from '../src/util.js';
import { icon } from '../src/ui/widgets.js';
import { Video } from '../src/player/video.js';
import { Session, liveSource } from '../src/data/session.js';
import { Page, Nav, sheet, toast, askText } from './ui.js';
import { PlayerPage } from './pages/player.js';
import { playChannel } from './playback.js';

class Tile {
  constructor(index, page) {
    this.page = page;
    this.index = index;
    this.v = h('video', { playsinline: true });
    this.v.muted = true;
    this.name = h('div.mv-name');
    this.add = h('button.mv-add', { type: 'button' }, icon('plus'), h('span', { text: 'Add a channel' }));
    this.err = h('div.mv-err');
    this.el = h('div.mv-tile', null, this.v, this.name, this.err, this.add);
    this.add.addEventListener('click', (e) => {
      e.stopPropagation();
      page.pick(this);
    });
    this.el.addEventListener('click', () => this.ch && page.focus(this));
    this.el.addEventListener('dblclick', () => this.ch && page.full(this));
    this.v.addEventListener('playing', () => (this.err.textContent = ''));
    this.ch = null;
  }

  play(ch) {
    this.stop();
    this.ch = ch;
    this.el.classList.add('has-ch');
    this.name.textContent = `${ch.num ? ch.num + '  ' : ''}${ch.name}`;
    this.err.textContent = '';
    const url = liveSource(Session.pl, ch).url;
    const bare = url.split('?')[0].toLowerCase();
    const fail = () => (this.err.textContent = 'This channel is not playing. Your subscription may allow fewer screens.');
    const H = window.Hls;
    const M = window.mpegts;
    if (/\.m3u8?$/.test(bare) && H && H.isSupported()) {
      this.hls = new H({ lowLatencyMode: false, backBufferLength: 10, maxBufferLength: 20 });
      this.hls.on(H.Events.ERROR, (e, d) => d.fatal && fail());
      this.hls.loadSource(url);
      this.hls.attachMedia(this.v);
    } else if (M && M.isSupported() && !/\.(mp4|mkv|webm)$/.test(bare)) {
      this.ts = M.createPlayer({ type: 'mpegts', isLive: true, url }, { enableStashBuffer: true, liveBufferLatencyChasing: false });
      this.ts.on(M.Events.ERROR, fail);
      this.ts.attachMediaElement(this.v);
      this.ts.load();
    } else this.v.src = url;
    const p = this.v.play();
    if (p && p.catch) p.catch(() => {});
  }

  stop() {
    if (this.hls) this.hls.destroy();
    if (this.ts) {
      const p = this.ts;
      try {
        p.unload();
        p.detachMediaElement();
      } catch (e) {
        /* already stopped */
      }
      setTimeout(() => {
        try {
          p.destroy();
        } catch (e) {
          /* already gone */
        }
      }, 3000);
    }
    this.hls = this.ts = null;
    this.v.removeAttribute('src');
    try {
      this.v.load();
    } catch (e) {
      /* nothing loaded */
    }
    this.ch = null;
    this.el.classList.remove('has-ch', 'is-sound');
    this.name.textContent = '';
  }
}

export class MultiViewPage extends Page {
  constructor(first) {
    super('multiview');
    this.first = first;
    this.count = 4;
    this.fullscreen = true;
  }

  build() {
    this.grid = h('div.mv-grid');
    this.tiles = [0, 1, 2, 3].map((i) => new Tile(i, this));
    for (const t of this.tiles) this.grid.appendChild(t.el);
    const back = h('button.pl-btn.mv-back', { type: 'button', title: 'Back' }, icon('chevron'));
    back.addEventListener('click', () => Nav.pop());
    this.layoutBtn = h('button.mv-btn', { type: 'button' });
    this.layoutBtn.addEventListener('click', () => this.setCount(this.count === 4 ? 2 : 4));
    this.bar = h('div.mv-bar', null, back, h('div.mv-title', { text: 'Multi-view' }), h('div.mv-hint', { text: 'Click a screen for its sound. Double-click to watch it full screen.' }), this.layoutBtn);
    this.el.append(this.bar, this.grid);
    this.keys = (e) => {
      if (Nav.top() !== this || Nav.overlays.length) return;
      const n = +e.key;
      if (n >= 1 && n <= this.count && this.tiles[n - 1].ch) this.focus(this.tiles[n - 1]);
    };
    document.addEventListener('keydown', this.keys);
    this.setCount(4);
  }

  enter() {
    // the main player gives its connection to the screens here
    Video.stop();
    if (this.first && !this.started) {
      this.started = true;
      this.tiles[0].play(this.first);
      this.focus(this.tiles[0]);
    }
  }

  leave() {
    for (const t of this.tiles) t.stop();
    document.removeEventListener('keydown', this.keys);
  }

  setCount(n) {
    this.count = n;
    this.grid.classList.toggle('two', n === 2);
    this.layoutBtn.textContent = n === 4 ? '2 screens' : '4 screens';
    for (const t of this.tiles.slice(n)) t.stop();
    this.tiles.forEach((t, i) => (t.el.style.display = i < n ? '' : 'none'));
  }

  focus(tile) {
    for (const t of this.tiles) {
      t.v.muted = t !== tile;
      t.el.classList.toggle('is-sound', t === tile);
    }
  }

  full(tile) {
    const ch = tile.ch;
    Nav.pop();
    setTimeout(() => {
      playChannel(ch, 'full');
      Nav.push(new PlayerPage({ mode: 'live', ch }));
    }, 50);
  }

  /** Favorites and recent channels first, or a search by name. */
  async pick(tile) {
    const live = await Session.catalog.ensure('live');
    const lib = Session.lib;
    const ids = [];
    for (const id of (lib && lib.favs('live')) || []) if (ids.indexOf(id) < 0) ids.push(id);
    for (const id of (lib && lib.recent()) || []) if (ids.indexOf(id) < 0) ids.push(id);
    const quick = ids.map((id) => live.byId.get(id)).filter(Boolean).slice(0, 12);
    const choose = (ch) => {
      tile.play(ch);
      if (!this.tiles.some((t) => t.el.classList.contains('is-sound') && t.ch)) this.focus(tile);
    };
    const items = [{ label: 'Search by name', icon: 'search', action: () => setTimeout(() => this.search(live, choose), 0) }];
    for (const ch of quick) items.push({ label: ch.name, sub: ch.num ? 'Channel ' + ch.num : '', icon: 'tv', action: () => choose(ch) });
    sheet('Add a channel', items);
  }

  async search(live, choose) {
    const q = await askText('Search channels', 'Type part of the channel name.', { placeholder: 'beIN, 2M, TF1…', ok: 'Search' });
    if (!q) return;
    const n = q.toLowerCase();
    const found = live.items.filter((c) => !c.adult && c.name.toLowerCase().indexOf(n) >= 0).slice(0, 40);
    if (!found.length) return toast(`No channel matches "${q}"`);
    sheet('Pick a channel', found.map((ch) => ({ label: ch.name, sub: ch.num ? 'Channel ' + ch.num : '', icon: 'tv', action: () => choose(ch) })));
  }
}

// a Multi-view button in the player, for live channels
PlayerPage.hooks.push((what, page) => {
  if (what !== 'build' || !page.topExtra) return;
  const b = h('button.pl-btn.mv-open', { type: 'button', title: 'Multi-view: watch up to 4 channels' }, icon('grid'));
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!page.isLive) return toast('Multi-view works with live channels');
    Nav.push(new MultiViewPage(page.p.ch));
  });
  page.topExtra.appendChild(b);
});
