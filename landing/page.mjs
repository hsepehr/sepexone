/** The landing page as HTML. Texts come from text/<language>.json. */
export const LANGS = [
  { code: 'en', name: 'English', locale: 'en-GB' },
  { code: 'fa', name: 'فارسی', locale: 'fa-IR', rtl: true },
  { code: 'ps', name: 'پښتو', locale: 'ps-AF', rtl: true },
  { code: 'ar', name: 'العربية', locale: 'ar-u-nu-latn', rtl: true },
  { code: 'ur', name: 'اردو', locale: 'ur-PK', rtl: true },
  { code: 'tr', name: 'Türkçe', locale: 'tr-TR' },
  { code: 'ru', name: 'Русский', locale: 'ru-RU' },
  { code: 'fr', name: 'Français', locale: 'fr-FR' },
  { code: 'es', name: 'Español', locale: 'es-ES' },
  { code: 'id', name: 'Bahasa Indonesia', locale: 'id-ID' },
];

/** [name or text key, symbol on Orderly]; shown in this order. */
const MARKETS = {
  crypto: [['Bitcoin', 'PERP_BTC_USDC'], ['Ethereum', 'PERP_ETH_USDC'], ['Solana', 'PERP_SOL_USDC'], ['XRP', 'PERP_XRP_USDC'], ['Hyperliquid', 'PERP_HYPE_USDC'], ['BNB', 'PERP_BNB_USDC']],
  stocks: [['Tesla', 'PERP_TSLA_USDC'], ['Nvidia', 'PERP_NVDA_USDC'], ['Google', 'PERP_GOOGL_USDC'], ['Apple', 'PERP_AAPL_USDC_mythos'], ['Meta', 'PERP_META_USDC_mythos'], ['Microsoft', 'PERP_MSFT_USDC_mythos']],
  commodities: [['@gold', 'PERP_XAU_USDC'], ['@silver', 'PERP_XAG_USDC'], ['@copper', 'PERP_COPPER_USDC_mythos'], ['@wti', 'PERP_CL_USDC'], ['@brent', 'PERP_BZ_USDC_mythos'], ['@gas', 'PERP_NATGAS_USDC_mythos']],
  indices: [['S&P 500', 'PERP_SPX500_USDC'], ['Nasdaq 100', 'PERP_NAS100_USDC']],
};
const NETWORKS = ['TON', 'BNB Chain', 'Ethereum', 'Base', 'Arbitrum', 'Optimism', 'Polygon', 'Avalanche'];
/** Example order books, one from each network Spot takes deposits on. A level is [price, bar width in %, amount]. */
const BOOKS = [
  { pair: 'GRAM/USDT', network: 'TON', price: '0.6700', asks: [['0.6740', 66, '792'], ['0.6727', 48, '528'], ['0.6713', 26, '286']], bids: [['0.6687', 34, '374'], ['0.6673', 55, '605'], ['0.6660', 70, '880']] },
  { pair: 'BNB/USDT', network: 'BNB Chain', price: '449.20', asks: [['451.90', 64, '3.20'], ['451.00', 40, '2.00'], ['450.10', 30, '1.50']], bids: [['448.30', 28, '1.40'], ['447.40', 50, '2.50'], ['446.50', 70, '3.80']] },
];
/** An hour-by-hour example, drawn until the live candles arrive: [open, high, low, close]. */
const SAMPLE = [[50835,51097,50631,50968],[50968,51120,50728,51076],[51076,51393,51044,51300],[51300,51408,51085,51371],[51371,51377,50931,50940],[50940,51300,50808,51222],[51222,51257,50945,50945],[50945,51078,50623,50830],[50830,50986,50682,50830],[50830,51104,50804,51013],[51013,51019,50798,50952],[50952,51008,50770,50906],[50906,51155,50435,50701],[50701,50749,49580,49581],[49581,49712,48707,49097],[49097,49238,48962,49104],[49104,49173,48993,49068],[49068,49346,49054,49274],[49274,49275,49100,49218],[49218,49416,49119,49352],[49352,49654,49334,49530],[49530,49530,49152,49318],[49318,49411,49128,49186],[49186,49258,49023,49113],[49113,49283,49087,49264],[49264,49347,49145,49158],[49158,49203,49046,49085],[49085,49166,49055,49105],[49105,49385,49105,49332],[49332,49399,49248,49346],[49346,49386,49313,49332],[49332,49546,49332,49485]];

/** Plus Jakarta Sans has no Russian letters. */
export const fontOf = (lang) => (lang.rtl ? 'Vazirmatn' : lang.code === 'ru' ? 'Manrope' : 'Plus Jakarta Sans');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const FACETS = '<path d="M222 74h68l38 38-72 72-72-72zM222 438h68l38-38-72-72-72 72zM354 136l51 44-1 38h-96zM150 378l-44-38 2-46 100 4zM108 178l50-46 56 86 190 46v76l-50 40-46-82-200-50z"/>';
export const logo = (cls) => `<svg class="logo ${cls}" viewBox="0 0 512 512" aria-hidden="true"><rect width="512" height="512" rx="112"/>${FACETS}</svg>`;
export const mark = (cls) => `<svg class="${cls}" viewBox="90 60 330 390" aria-hidden="true">${FACETS}</svg>`;
const SUN = 'M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4';
const MOON = 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z';
const icon = (d, cls = '') => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const GLOBE = 'M12 2a10 10 0 1 0 0 20a10 10 0 1 0 0-20M2 12h20M12 2a15 15 0 0 1 0 20a15 15 0 0 1 0-20';

export function page({ lang, t: raw, appUrl, siteUrl, files }) {
  const t = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, esc(v)]));
  const num = (n) => new Intl.NumberFormat(lang.locale).format(n);
  const app = (section) => (section === 'p2p' ? `${appUrl}/p2p` : section ? `${appUrl}/?section=${section}` : appUrl);
  const name = (n) => (n[0] === '@' ? t[n.slice(1)] : esc(n));
  const row = ([n, symbol]) => `<div class="row" data-symbol="${symbol}"><div><b>${name(n)}</b> <small dir="ltr">${symbol.split('_')[1]}</small></div><span dir="ltr" class="price">–</span><span dir="ltr" class="change">–</span></div>`;
  const kinds = Object.keys(MARKETS);
  const way = (id, visual) => `
<article class="way">
<div><h3>${t[`${id}T`]}</h3><p>${t[`${id}P`]}</p><a class="more" href="${app(id)}">${t[`${id}Go`]}</a></div>
${visual}
</article>`;
  const level = ([price, width, amount], side) => `<div class="level ${side}"><i style="width:${width}%"></i><span>${price}</span><span>${amount}</span></div>`;
  const book = ({ pair, network, price, asks, bids }) => `<div><div class="level head"><b>${pair}</b><span>${network}</span></div>${asks.map((x) => level(x, 'ask')).join('')}<strong>${price}</strong>${bids.map((x) => level(x, 'bid')).join('')}</div>`;
  const item = (id) => `<div class="item"><h3>${t[`${id}T`]}</h3><p>${t[`${id}P`]}</p></div>`;
  const qa = (i, open) => `<details${open ? ' open' : ''}><summary>${t[`q${i}`]}</summary><p>${t[`a${i}`]}</p></details>`;
  const col = (title, links) => `<div><b>${title}</b>${links.map(([label, href]) => `<a href="${href}">${label}</a>`).join('')}</div>`;
  const alternates = siteUrl
    ? `<link rel="canonical" href="${siteUrl}/${lang.code}/">\n${LANGS.map((l) => `<link rel="alternate" hreflang="${l.code}" href="${siteUrl}/${l.code}/">`).join('\n')}\n<link rel="alternate" hreflang="x-default" href="${siteUrl}/">\n<meta property="og:url" content="${siteUrl}/${lang.code}/">\n<meta property="og:image" content="${siteUrl}/share/${lang.code}.png">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n<meta property="og:image:alt" content="Sepex · ${t.title}">\n<meta name="twitter:card" content="summary_large_image">`
    : '';

  return `<!doctype html>
<html lang="${lang.code}" dir="${lang.rtl ? 'rtl' : 'ltr'}" data-theme="dark" data-locale="${lang.locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sepex · ${t.title}</title>
<meta name="description" content="${t.lead}">
<meta property="og:title" content="Sepex · ${t.title}">
<meta property="og:description" content="${t.lead}">
<meta property="og:type" content="website">
<meta name="theme-color" content="#0062E0">
${alternates}
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/svg+xml" href="/sepex-icon.svg">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<script>if(/tgWebApp/.test(location.hash))location.replace(${JSON.stringify(appUrl)}+"/"+location.search+location.hash);try{if(localStorage.getItem('theme')==='light')document.documentElement.dataset.theme='light'}catch{}</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${fontOf(lang).replaceAll(' ', '+')}:wght@400;500;600;700;800${lang.rtl ? ';900' : ''}&display=swap">
<link rel="stylesheet" href="${files.css}">
<script src="${files.js}" defer></script>
</head>
<body>
<header class="blue">
${mark('back')}
<div class="wrap">
<nav class="top" aria-label="${t.menu}">
<a class="brand" href="#">${logo('white')}<span dir="ltr">Sepex</span></a>
<div class="links"><a href="#markets">${t.navMarkets}</a><a href="#trade">${t.navTrade}</a><a href="#earn">${t.navEarn}</a><a href="#security">${t.navSecurity}</a><a href="#projects">${t.navProjects}</a><a href="#faq">${t.navFaq}</a></div>
<div class="tools">
<details class="langs"><summary aria-label="${t.language}">${icon(GLOBE)}</summary><div>${LANGS.map((l) => `<a href="/${l.code}/" lang="${l.code}" data-lang="${l.code}"${l.code === lang.code ? ' aria-current="true"' : ''}>${l.name}</a>`).join('')}</div></details>
<button type="button" id="theme" aria-label="${t.theme}">${icon(SUN, 'sun')}${icon(MOON, 'moon')}</button>
<a class="open" href="${app()}">${t.open}</a>
</div>
</nav>
<div class="hero">
<div class="say"><h1>${t.title}</h1><p>${t.lead}</p><div class="buttons"><a class="btn white" href="${app()}">${t.start}</a><a class="btn line" href="#markets">${t.seeMarkets}</a></div><small>${t.signIn}</small></div>
<div class="terminal" dir="ltr" id="hero" data-candles="${JSON.stringify(SAMPLE)}"><div class="head"><b>BTC</b><em>100x</em><b class="price"></b><span class="change"></span><small class="sample" dir="auto">${t.example}</small></div><svg viewBox="0 0 560 300" role="img" aria-label="${t.chart}"></svg><div class="sides" aria-hidden="true"><span>Buy / Long</span><span>Sell / Short</span></div></div>
</div>
</div>
</header>

<main>
<section id="markets" class="deep"><div class="wrap split">
<div class="text"><h2>${t.marketsT.replace('{n}', `<span id="count">${num(130)}</span>`)}</h2><p>${t.marketsP}</p><p>${t.marketsP2}</p><a class="btn sky" href="${app('futures')}">${t.futuresGo}</a></div>
<div class="table">
<div class="tabs" role="tablist" aria-label="${t.navMarkets}">${kinds.map((k, i) => `<button type="button" role="tab" id="tab-${k}" aria-controls="list-${k}" aria-selected="${i === 0}">${t[k]}</button>`).join('')}</div>
${kinds.map((k, i) => `<div role="tabpanel" id="list-${k}" aria-labelledby="tab-${k}"${i ? ' hidden' : ''}>${MARKETS[k].map(row).join('')}</div>`).join('\n')}
<p class="note" id="note" data-live="${t.live}" data-off="${t.offline}">${t.loading}</p>
</div>
</div></section>

<section id="trade"><div class="wrap stack">
<h2>${t.tradeT}</h2>
${way('swap', `<div class="panel pale"><div class="cell"><span>${t.send}</span><b dir="ltr">100 USDT</b></div><div class="cell"><span>${t.receive}</span><b dir="ltr">ETH</b></div><div class="chips">${NETWORKS.map((n) => `<span dir="ltr">${n}</span>`).join('')}</div></div>`)}
${way('spot', `<div class="panel book" dir="ltr" role="img" aria-label="${t.bookAlt}"><p dir="auto">${t.example}</p><div class="books">${BOOKS.map(book).join('')}</div></div>`)}
${way('p2p', `<ol class="panel pale steps">${[1, 2, 3].map((i) => `<li><b>${t[`p2pS${i}`]}</b><span>${t[`p2pD${i}`]}</span></li>`).join('')}</ol>`)}
</div></section>

<section class="pale"><div class="wrap stack">
<div class="text"><h2>${t.custodyT}</h2><p>${t.custodyP}</p></div>
<div class="two"><div class="card own"><h3>${t.ownT}</h3><b>${t.ownFor}</b><p>${t.ownP}</p></div><div class="card"><h3>${t.accountT}</h3><b>${t.accountFor}</b><p>${t.accountP}</p></div></div>
</div></section>

<section id="earn"><div class="wrap stack">
<h2>${t.earnT}</h2>
<div class="points"><div><h3>${t.pointsT}</h3><p>${t.pointsP}</p><a href="${app('points')}">${t.pointsGo}</a></div><div class="referral"><h4>${t.referralT}</h4><p>${t.referralP}</p></div></div>
<div class="grid">${item('staking')}${item('pools')}${item('card')}${item('gift')}${item('transfer')}${item('charity')}</div>
</div></section>

<section id="security" class="deep"><div class="wrap split">
<div class="text"><h2>${t.securityT}</h2>${mark('big')}</div>
<ul class="table">${[1, 2, 3, 4, 5].map((i) => `<li><b>${t[`sec${i}T`]}</b><span>${t[`sec${i}P`]}</span></li>`).join('')}</ul>
</div></section>

<section id="start"><div class="wrap stack">
<h2>${t.beginT}</h2>
<ol class="grid begin">${[1, 2, 3].map((i) => `<li><img src="/steps/${lang.code}-${i}.jpg" width="390" height="430" loading="lazy" alt="${t[`b${i}T`]}"><h3>${num(i)}. ${t[`b${i}T`]}</h3><p>${t[`b${i}P`]}</p></li>`).join('')}</ol>
</div></section>

<section id="projects" class="pale"><div class="wrap stack">
<div class="between"><div class="text"><h2>${t.projectsT}</h2><p>${t.projectsP}</p></div><a class="btn ink" href="${app('pools')}">${t.projectsGo}</a></div>
<div class="grid">${[1, 2, 3].map((i) => `<div><h3>${t[`pr${i}T`]}</h3><p>${t[`pr${i}P`]}</p></div>`).join('')}</div>
</div></section>

<section id="faq"><div class="wrap split"><h2>${t.navFaq}</h2><div class="table">${[1, 2, 3, 4, 5].map((i) => qa(i, i === 1)).join('')}</div></div></section>

<section class="blue">${mark('back')}<div class="wrap end"><h2>${t.endT}</h2><a class="btn white" href="${app()}">${t.open}</a></div></section>
</main>

<footer class="deep"><div class="wrap">
<div class="cols"><div class="brand">${logo('sky')}<span dir="ltr">Sepex</span></div>
${col(t.navTrade, [[t.swap, app('swap')], [t.spot, app('spot')], [t.futures, app('futures')], [t.p2p, app('p2p')]])}
${col(t.navEarn, [[t.points, app('points')], [t.stakingT, app('staking')], [t.poolsT, app('pools')], [t.charityT, app('charity')]])}
${col('Sepex', [[t.navMarkets, '#markets'], [t.navSecurity, '#security'], [t.navProjects, '#projects'], [t.navFaq, '#faq']])}
</div>
<p class="risk">${t.risk}</p>
<small dir="ltr">© ${new Date().getUTCFullYear()} Sepex</small>
</div></footer>
</body>
</html>
`;
}
