/* Theme, language, market tabs and live prices of the landing page. Everything else works without this file. */
{
  const root = document.documentElement;
  const $ = (q, el = document) => el.querySelector(q);
  const all = (q, el = document) => [...el.querySelectorAll(q)];
  const API = 'https://api.orderly.org';

  $('#theme').addEventListener('click', () => {
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    try {
      localStorage.setItem('theme', root.dataset.theme);
    } catch {
      /* storage blocked: the choice lasts for this page */
    }
  });

  for (const a of all('[data-lang]')) a.addEventListener('click', () => (document.cookie = `lang=${a.dataset.lang}; path=/; max-age=31536000; samesite=lax`));
  const langs = $('.langs');
  document.addEventListener('click', (e) => langs.contains(e.target) || (langs.open = false));
  langs.addEventListener('keydown', (e) => e.key === 'Escape' && ((langs.open = false), $('summary', langs).focus()));

  const tabs = all('[role=tab]');
  const show = (tab) => {
    for (const x of tabs) {
      x.setAttribute('aria-selected', String(x === tab));
      x.tabIndex = x === tab ? 0 : -1;
      document.getElementById(x.getAttribute('aria-controls')).hidden = x !== tab;
    }
  };
  show(tabs[0]);
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => show(tab));
    tab.addEventListener('keydown', (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      const next = tabs.at((i + (root.dir === 'rtl' ? -step : step)) % tabs.length);
      show(next);
      next.focus();
    });
  });

  const hero = $('#hero');
  const draw = (rows) => {
    const high = Math.max(...rows.map((r) => r[1]));
    const low = Math.min(...rows.map((r) => r[2]));
    const y = (v) => 290 - ((v - low) / (high - low || 1)) * 280;
    const step = 560 / rows.length;
    const bars = rows.map(([o, h, l, c], i) => {
      const x = i * step + step / 2;
      return `<g fill="${c >= o ? '#10B981' : '#F43F5E'}"><rect x="${x - 0.8}" y="${y(h)}" width="1.6" height="${y(l) - y(h)}"/><rect x="${x - step * 0.28}" y="${y(Math.max(o, c))}" width="${step * 0.56}" height="${Math.max(1.5, Math.abs(y(o) - y(c)))}" rx="1"/></g>`;
    });
    $('svg', hero).innerHTML = `<path d="M0 50H560M0 110H560M0 170H560M0 230H560" stroke="#1C2536"/>${bars.join('')}`;
  };
  draw(JSON.parse(hero.dataset.candles));

  const get = async (path) => {
    const r = await fetch(API + path, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  };
  const price = (n) => n.toLocaleString('en-US', n >= 1000 ? { minimumFractionDigits: 1, maximumFractionDigits: 1 } : { maximumSignificantDigits: 5 });
  const fill = (el, m) => {
    const now = Number(m.mark_price);
    const open = Number(m['24h_open']);
    $('.price', el).textContent = now > 0 ? price(now) : '–';
    const change = $('.change', el);
    const pct = now > 0 && open > 0 ? ((now - open) / open) * 100 : null;
    change.textContent = pct === null ? '–' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`;
    change.dataset.way = pct === null ? '' : pct >= 0 ? 'up' : 'down';
  };

  const note = $('#note');
  async function prices() {
    if (document.hidden) return;
    try {
      const rows = (await get('/v1/public/futures')).data.rows;
      const by = new Map(rows.map((m) => [m.symbol, m]));
      for (const el of all('[data-symbol]')) {
        const m = by.get(el.dataset.symbol);
        if (m) fill(el, m);
      }
      if (by.has('PERP_BTC_USDC')) fill(hero, by.get('PERP_BTC_USDC'));
      if (rows.length >= 10) $('#count').textContent = new Intl.NumberFormat(root.dataset.locale).format(Math.floor(rows.length / 10) * 10);
      note.textContent = note.dataset.live;
    } catch {
      note.textContent = note.dataset.off;
    }
  }
  async function candles() {
    try {
      const to = Math.floor(Date.now() / 1000);
      const d = await get(`/tv/history?symbol=PERP_BTC_USDC&resolution=60&from=${to - 40 * 3600}&to=${to}`);
      const rows = d.t.map((_, i) => [d.o[i], d.h[i], d.l[i], d.c[i]].map(Number)).slice(-32);
      if (rows.length < 10) return;
      draw(rows);
      $('.sample', hero).hidden = true;
    } catch {
      /* the example stays, marked as one */
    }
  }
  prices();
  candles();
  setInterval(prices, 15_000);
  document.addEventListener('visibilitychange', prices);
}
