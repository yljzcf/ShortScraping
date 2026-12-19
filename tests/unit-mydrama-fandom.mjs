import './bootstrap.cjs';
// My Drama fandom 子域（2026-12 改版后的 Next.js 新站）单测（v1.8.19）：加载真实 content.js。
//
// 旧站是 WordPress：首页文章流 li.wp-block-post、导航里的 Most Trending 下拉。新站这两样都没了，
// 首页改成五个板块（Popular reviews / Guides / Hot series reviews / Popular series / Latest posts），
// 每个板块一个 h2#<板块键>-title、卡片是 article；卡片链到 fandom 自己的剧目页、影评页（相对路径），
// 页里有「Watch on My Drama」回主站播放页的链接。旧适配器在新站上每轮都抓到 0 条。
// 结构取自 2026-12-19 内置浏览器里的实际页面（水合后与 SSR 一致）。用 dom-fixture 搭真元素树，
// 选择器本身也在考核之内。易回归点各有专门用例：
//  L) 板块选择：无参数抓 Latest posts；旧订阅 ?list=trending 改抓 Popular series；按板块键或标题选；
//     对不上的值零条并点名告警，不退回默认板块；
//  K) 相对链接按路径末段造 mdf- 临时键（旧写法只认带域名的绝对链接，新站上一律取不到 id）；
//  M) 映射：页内主站播放页去重后恰好一部才映射；攻略（零部）、盘点（多部）不入库；
//  C) 卡片字段：影评卡标题是「<片名> Review — …」，片名取封面 alt；新卡按主站详情补官方英文名、
//     简介、genres、/convert/ 封面；主站详情失败时退回文章正文与 fandom 封面；
//  S) 存量：映射后库里已有且带 genres → 零代理、零 saveDrama。
//
// 用法：node tests/unit-mydrama-fandom.mjs
import fs from 'node:fs';
import { el, documentFrom } from './dom-fixture.mjs';
import { scrapeContextReply } from './content-fixture.mjs';

const contentSrc = fs.readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
(0, eval)(fs.readFileSync(new URL('../src/shared/site-registry.js', import.meta.url), 'utf8'));

const results = [];
const check = (name, pass, detail = '') => results.push({ name, pass, detail });
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = v => JSON.stringify(v);

const origLog = console.log, origWarn = console.warn, origError = console.error;
const warnings = [];
console.log = (...a) => { if (!String(a[0]).includes('[ShortScraping]')) origLog(...a); };
console.warn = (...a) => { if (String(a[0]).includes('[ShortScraping]')) warnings.push(a.join(' ')); else origWarn(...a); };
console.error = (...a) => { if (!String(a[0]).includes('[ShortScraping]')) origError(...a); };

// ---------- 片单 ----------
const ORIGIN = 'https://fandom.my-drama.com';
const HOME = `${ORIGIN}/`;
const TRENDING = `${ORIGIN}/?list=trending`;

// Latest posts：影评横卡。title 是片名，review 是卡片 / 影评页上的标题
const LATEST = [
  { uuid: '566dc90a-d3af-4bdf-8b91-917ad540bd35', title: 'Between Ice and Fire', slug: 'between-ice-and-fire-review-by-my-drama-king',
    review: 'Between Ice and Fire Review — The Stolen Bride and the Brother Who Came Back for Revenge' },
  { uuid: '07ef3d16-fc15-41f5-bd26-d0dbf97555c0', title: 'Bloodlust', slug: 'bloodlust-review-by-my-drama-king',
    review: 'Bloodlust Review — The Runaway Bride and the Vampire Who Signed Her in Blood' },
  { uuid: 'da45e88e-2172-4839-ae11-834c1c2edb30', title: 'Bound by His Kitchen', slug: 'bound-by-his-kitchen-review-by-my-drama-king',
    review: 'Bound by His Kitchen Review — The Intern Who Was Never Just an Intern' }
];
// Popular series：剧目卡，链接在根路径（旧站沿用下来的地址）
const SERIES = [
  { uuid: '32dd52b1-1264-49b0-9d9b-e5a9b340c62b', title: 'Mrs. Blaire', slug: 'mrs-blaire' },
  { uuid: '8946790e-8f6f-408e-a440-7896b5615b46', title: 'I’m Her Most Dangerous Obsession', slug: 'im-her-most-dangerous-obsession' }
];
// Popular reviews：影评竖卡
const REVIEWS = [
  { uuid: '55ea12a0-8241-43b9-823d-bab5e3835e3d', title: 'Call Me Gianni, Babygirl', slug: 'call-me-gianni-babygirl-review-by-my-drama-king',
    review: 'Call Me Gianni, Babygirl Review — Her Best Friend’s Father and the Line She Crossed' }
];
// Hot series reviews：轮播幻灯片，链接在「Read review」按钮上，另有一张 alt 为空的背景图
const HOT = [
  { uuid: '7888746e-6bdb-47fe-93a6-803f007a238c', title: 'Playing Her Dirty', slug: 'playing-her-dirty-review-by-my-drama-king',
    review: 'Playing Her Dirty Review — The Dealer, the Mafia Princess and the Bet Neither Wants to Lose' }
];
// Guides：攻略，封面不是 /covers/<UUID>/，文章里也没有主站播放页链接
const GUIDES = [
  { slug: 'how-to-get-free-coins-my-drama', title: 'My Drama Coin Guide: How to Earn Free Coins and Unlock More Episodes', img: '/uploads/my-drama-coin-guide.webp' }
];
const ALL_DRAMAS = [...LATEST, ...SERIES, ...REVIEWS, ...HOT];

// ---------- fandom 首页 ----------
const coverSrc = uuid => `/covers/${uuid}/1aebb484-400.webp`;
const reviewHref = s => `/reviews/${s.slug}/`;
const seriesHref = s => `/${s.slug}/`;

const vcard = ({ href, alt, cardTitle, badge, img }) => el('article', { class: 'vcard' }, [
  el('div', { class: 'vcard__media' }, [el('img', { src: img, alt })]),
  el('div', { class: 'vcard__body' }, [el('div', { class: 'vcard__text' }, [
    el('span', { class: 'badge' }, [], badge),
    el('h3', { class: 'card-title' }, [el('a', { href }, [], cardTitle)]),
    el('p', { class: 'card-desc' }, [], 'Card teaser.')
  ])])
]);
const hcard = s => el('article', { class: 'hcard' }, [
  el('div', { class: 'hcard__cover' }, [el('img', { src: coverSrc(s.uuid), alt: `${s.title} series cover` }), el('span', { class: 'badge' }, [], 'REVIEW')]),
  el('div', { class: 'hcard__body' }, [el('div', { class: 'hcard__text' }, [
    el('h3', { class: 'card-title' }, [el('a', { href: reviewHref(s) }, [], s.review)]),
    el('p', { class: 'card-desc' }, [], 'Card teaser.')
  ])])
]);
const slide = s => el('article', { class: 'slide' }, [el('div', { class: 'slide__inner' }, [
  el('img', { class: 'slide__bg', src: coverSrc(s.uuid), alt: '', 'aria-hidden': 'true' }),
  el('div', { class: 'slide__poster' }, [el('img', { src: coverSrc(s.uuid), alt: `${s.title} series cover` })]),
  el('div', { class: 'slide__text' }, [
    el('h3', { class: 'slide__title' }, [], s.review),
    el('a', { class: 'btn btn--light slide__read', 'data-kind': 'review', href: reviewHref(s) }, [], 'Read review')
  ])
])]);
const sectionHead = (key, title) => el('div', { class: 'section-head' }, [
  el('h2', { id: `${key}-title` }, [], title),
  el('a', { class: 'see-all', href: '/reviews/' }, [el('span', { class: 'see-all__text' }, [], 'See all')])
]);
const rail = (key, title, cards) => el('section', { class: 'rail-section wrap has-slider-btns', id: key }, [
  sectionHead(key, title), el('div', { class: 'rail' }, [el('div', { class: 'rail__track' }, cards)])
]);

const homePage = ({ latest = LATEST.map(hcard), series = SERIES.map(s => vcard({
  href: seriesHref(s), alt: `${s.title} series cover`, cardTitle: s.title, badge: 'SERIES', img: coverSrc(s.uuid)
})) } = {}) => el('html', {}, [el('body', {}, [
  el('header', { class: 'header wrap' }, [el('nav', { class: 'nav' }, [
    el('a', { href: '/' }, [], 'Home'), el('a', { href: '/reviews/' }, [], 'Reviews'), el('a', { href: '/series/' }, [], 'Series')
  ])]),
  el('main', { id: 'content' }, [
    el('section', { class: 'hero wrap' }, [el('h1', { class: 'hero__title' }, [], 'My Drama Fandom: reviews, guides & episodes')]),
    rail('reviews', 'Popular reviews', REVIEWS.map(s => vcard({
      href: reviewHref(s), alt: `${s.title} series cover`, cardTitle: s.review, badge: 'REVIEW', img: coverSrc(s.uuid)
    }))),
    rail('guides', 'Guides', GUIDES.map(g => vcard({ href: `/${g.slug}/`, alt: `${g.title} series cover`, cardTitle: g.title, badge: 'GUIDE', img: g.img }))),
    el('section', { class: 'hot' }, [
      el('div', { class: 'wrap' }, [sectionHead('hot', 'Hot series reviews')]),
      el('div', { class: 'slider' }, [el('div', { class: 'slider__track' }, HOT.map(slide))])
    ]),
    rail('popular-series', 'Popular series', series),
    el('section', { class: 'latest wrap' }, [sectionHead('latest', 'Latest posts'), el('div', { class: 'latest__grid' }, latest)])
  ])
])]);

// ---------- fandom 文章页（剧目页 / 影评页 / 攻略） ----------
const LEAD = 'This fixture paragraph stands in for the opening of a fandom article and is long enough to pass the lead filter.';
const watch = uuid => el('a', { class: 'btn btn--primary', href: `https://my-drama.com/video/${uuid}?from_site=fandom` }, [], 'Watch on My Drama');
const articlePage = ({ h1, uuids = [], ogImage = `${ORIGIN}/wp-content/uploads/2026/08/og.webp` }) => el('html', {}, [
  el('head', {}, [el('meta', { property: 'og:image', content: ogImage })]),
  el('body', {}, [el('main', {}, [
    el('h1', { class: 'phero__title' }, [], h1),
    ...uuids.map(watch),
    el('p', {}, [], LEAD),
    el('p', {}, [], 'Short line.'),
    ...uuids.map(watch),
    el('a', { href: '/reviews/some-other-review/' }, [], 'More reviews')
  ])])
]);
const fandomDocs = (overrides = {}) => Object.fromEntries([
  ...[...LATEST, ...REVIEWS, ...HOT].map(s => [`${ORIGIN}${reviewHref(s)}`, articlePage({ h1: s.review, uuids: [s.uuid] })]),
  ...SERIES.map(s => [`${ORIGIN}${seriesHref(s)}`, articlePage({ h1: s.title, uuids: [s.uuid] })]),
  ...GUIDES.map(g => [`${ORIGIN}/${g.slug}/`, articlePage({ h1: g.title })]),
  ...Object.entries(overrides)
]);

// ---------- 主站播放页（经后台代理取）：og 元信息 + JSON-LD，剧名在 partOfSeries ----------
const playUrl = uuid => `https://my-drama.com/video/${uuid}`;
const GENRES = uuid => ['Dark Romance', `G-${uuid.slice(0, 4)}`];
const convertCover = s => `https://dj0vkl2i4vsbo.cloudfront.net/convert/${encodeURIComponent(s.title)}/en/2026-03-26%2015:00:23/cover.webp`;
const mainDoc = s => el('html', {}, [el('head', {}, [
  el('meta', { property: 'og:title', content: `${s.title} - Episode 1 | My Drama` }),
  el('meta', { property: 'og:description', content: `Synopsis of ${s.title} from the main site.` }),
  el('meta', { property: 'og:image', content: convertCover(s) }),
  el('script', { type: 'application/ld+json' }, [], JSON.stringify({ '@context': 'https://schema.org', '@graph': [
    { '@type': 'VideoObject', name: `${s.title} — Episode 1`, genre: GENRES(s.uuid) },
    { '@type': 'TVEpisode', name: 'Episode 1', partOfSeries: { '@type': 'TVSeries', name: s.title } }
  ] }))
])]);
const mainDocs = () => Object.fromEntries(ALL_DRAMAS.map(s => [playUrl(s.uuid), mainDoc(s)]));

const loc = h => { const u = new URL(h); return { href: h, hostname: u.hostname, pathname: u.pathname, search: u.search, origin: u.origin }; };

/**
 * fandom 文章页走同源 fetch，主站播放页走后台代理（fetchDetailHtml）。fetch / 代理返回的「html」就是
 * 被请求的 URL 本身，DOMParser 再按 URL 查表拿预建的元素树（同 unit-mydrama-home 的手法）。
 */
async function runScenario({
  href: pageHref = HOME, subscription = pageHref, page = homePage(), docs = fandomDocs(), main = mainDocs(),
  dramas = [], proxyFails = false
} = {}) {
  const store = { dramas: structuredClone(dramas) };
  const fetched = [];
  const proxyCalls = [];
  const saveCalls = [];
  const listeners = [];

  globalThis.chrome = {
    runtime: {
      onMessage: { addListener(fn) { listeners.push(fn); } },
      async sendMessage(message) {
        await Promise.resolve();
        if (message?.action === 'getScrapeContext') return scrapeContextReply(store.dramas, [{ urlPattern: subscription, tags: ['MyDrama', 'fandom'] }]);
        if (message?.action === 'saveDrama') {
          saveCalls.push(structuredClone(message.drama));
          const dup = store.dramas.some(d => d.itemId === message.drama.itemId);
          if (!dup) store.dramas.push(structuredClone(message.drama));
          return { success: true, saved: !dup };
        }
        if (message?.action === 'fetchDetailHtml') {
          proxyCalls.push(message.url);
          return (!proxyFails && message.url in main) ? { success: true, html: message.url } : { success: false };
        }
        return { success: true };
      }
    }
  };
  globalThis.window = { location: loc(pageHref) };
  globalThis.document = documentFrom(page);
  const trees = { ...docs, ...main };
  globalThis.DOMParser = class {
    parseFromString(html) { return documentFrom(trees[html] || el('html')); }
  };
  globalThis.fetch = async (url) => {
    fetched.push(url);
    if (!(url in docs)) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, status: 200, url, text: async () => url };
  };

  (0, eval)(contentSrc);
  const response = await new Promise(resolve => {
    for (const fn of listeners) fn({ action: 'scrape' }, { tab: { id: 1 } }, resolve);
  });
  return { saved: store.dramas, saveCalls, fetched, proxyCalls, response };
}

const ids = list => list.map(s => `md${s.uuid}`);
const warnedAbout = (from, text) => warnings.slice(from).some(w => w.includes(text));

// ---------- L 板块选择 ----------
{
  const { saved, response, fetched } = await runScenario();
  check('L1 无 ?list= → 抓 Latest posts，按卡片顺序，不吃别的板块',
    response?.success === true && eq(saved.map(d => d.itemId), ids(LATEST)), show(saved.map(d => d.itemId)));
  check('L1b listCount 是 Latest posts 的卡片数', response?.listCount === LATEST.length, show(response));
  check('L1c 文章页按相对链接解析成 fandom 绝对地址去取',
    eq(fetched, LATEST.map(s => `${ORIGIN}${reviewHref(s)}`)), show(fetched));
}
{
  const { saved } = await runScenario({ href: TRENDING });
  check('L2 旧订阅 ?list=trending → 改抓 Popular series（Most Trending 菜单新站没了）',
    eq(saved.map(d => d.itemId), ids(SERIES)), show(saved.map(d => d.itemId)));
}
{
  const { saved } = await runScenario({ href: `${ORIGIN}/?list=popular_series` });
  check('L3 ?list=popular_series（板块键 popular-series 折成下划线）→ Popular series',
    eq(saved.map(d => d.itemId), ids(SERIES)), show(saved.map(d => d.itemId)));
}
{
  const { saved } = await runScenario({ href: `${ORIGIN}/?list=popular_reviews` });
  check('L4 ?list=popular_reviews（按 h2 标题归一）→ Popular reviews',
    eq(saved.map(d => d.itemId), ids(REVIEWS)), show(saved.map(d => d.itemId)));
}
{
  const { saved } = await runScenario({ href: `${ORIGIN}/?list=hot` });
  check('L5 ?list=hot → 轮播幻灯片（section 没有 id，按 h2 定位；链接取「Read review」按钮）',
    eq(saved.map(d => d.itemId), ids(HOT)), show(saved.map(d => d.itemId)));
  check('L5b 幻灯片片名取海报 img 的 alt，跳过 alt 为空的背景图',
    saved[0]?.title === HOT[0].title, show(saved[0]?.title));
}
{
  const mark = warnings.length;
  const { saved, response, fetched } = await runScenario({ href: `${ORIGIN}/?list=trending_now` });
  check('L6 ?list=trending_now 对不上任何板块 → 0 条、不退回 Latest posts、不发请求',
    response?.success === true && response.listCount === 0 && saved.length === 0 && fetched.length === 0, show({ response, fetched }));
  check('L6b 同上：告警点名坏值', warnedAbout(mark, 'trending_now'), show(warnings.slice(mark)));
}
{
  const { saved, response } = await runScenario({ href: `${ORIGIN}/?list=best` });
  check('L7 不认识的 ?list=best → 0 条，不退回默认板块', response?.listCount === 0 && saved.length === 0, show(response));
}
{
  const dupLatest = [...LATEST.map(hcard), hcard(LATEST[0])];
  const { saved, response, fetched } = await runScenario({ page: homePage({ latest: dupLatest }) });
  check('L8 同一板块里重复的卡片（同一链接）只取一份，文章页只取一次',
    response?.listCount === LATEST.length && eq(saved.map(d => d.itemId), ids(LATEST))
      && fetched.filter(u => u.endsWith(reviewHref(LATEST[0]))).length === 1, show({ listCount: response?.listCount, fetched }));
}

// ---------- K 临时键 ----------
{
  // 影评页与剧目页同名时两个临时键也不同；映射后都是同一部剧
  const mixed = [hcard(LATEST[0]), vcard({ href: `/${LATEST[0].title.toLowerCase().replace(/ /g, '-')}/`, alt: `${LATEST[0].title} series cover`, cardTitle: LATEST[0].title, badge: 'SERIES', img: coverSrc(LATEST[0].uuid) })];
  const docs = fandomDocs({ [`${ORIGIN}/between-ice-and-fire/`]: articlePage({ h1: LATEST[0].title, uuids: [LATEST[0].uuid] }) });
  const { saved, saveCalls, fetched, proxyCalls } = await runScenario({ page: homePage({ latest: mixed }), docs });
  check('K1 影评卡、剧目卡指向同一部剧：两张临时键各取文章页，映射后只入库一次、主站详情只取一次',
    fetched.length === 2 && saved.length === 1 && saveCalls.length === 1 && proxyCalls.length === 1,
    show({ fetched, saved: saved.map(d => d.itemId), proxyCalls }));
}

// ---------- M 映射 ----------
{
  const guides = GUIDES.map(g => vcard({ href: `/${g.slug}/`, alt: `${g.title} series cover`, cardTitle: g.title, badge: 'GUIDE', img: g.img }));
  const roundup = vcard({ href: '/best-mafia-dramas/', alt: 'Best Mafia Dramas series cover', cardTitle: 'Best Mafia Dramas', badge: 'GUIDE', img: '/uploads/x.webp' });
  const docs = fandomDocs({ [`${ORIGIN}/best-mafia-dramas/`]: articlePage({ h1: 'Best Mafia Dramas', uuids: [LATEST[0].uuid, LATEST[1].uuid] }) });
  const { saved, saveCalls, proxyCalls, response } = await runScenario({ page: homePage({ latest: [...guides, roundup, hcard(LATEST[2])] }), docs });
  check('M1 攻略（页内零部主站剧）不入库', !saved.some(d => /coin|Coin/.test(d.title)), show(saved.map(d => d.title)));
  check('M2 盘点文章（页内两部不同的主站剧）不映射、不入库，也不去取主站详情',
    !saved.some(d => d.itemId === `md${LATEST[0].uuid}` || d.itemId === `md${LATEST[1].uuid}`)
      && !proxyCalls.some(u => u.includes(LATEST[0].uuid) || u.includes(LATEST[1].uuid)), show({ saved: saved.map(d => d.itemId), proxyCalls }));
  check('M3 同一页里只有一部剧的照常映射入库（同一部剧的多个链接算一部）',
    eq(saved.map(d => d.itemId), [`md${LATEST[2].uuid}`]) && saveCalls.length === 1 && response?.listCount === 3,
    show({ saved: saved.map(d => d.itemId), listCount: response?.listCount }));
}
{
  // 2026-12-19 实测 Taboo Match 剧目页：顶部 Play 按钮链到另一部草稿剧，本剧的 WATCH NOW 按钮在后面。
  // 以前取页内第一个链接，会把这张卡记成那部草稿剧
  const DRAFT = { uuid: 'c0d7fb3b-bcde-4813-a01f-7d098a70e5c0', title: 'What Was I Made For (DRAFT)' };
  const TABOO = { uuid: '76f5b305-2679-48c7-875c-82e28e02f940', title: 'Taboo Match', slug: 'taboo-match' };
  const tabooPage = el('html', {}, [el('body', {}, [el('main', {}, [
    el('h1', {}, [], TABOO.title),
    el('div', { class: 'phero__btns' }, [el('a', { class: 'btn btn--light btn--l', href: `https://my-drama.com/video/${DRAFT.uuid}/?from_site=fandom` }, [], 'Play')]),
    el('p', {}, [], LEAD),
    ...[1, 2, 3].map(() => el('div', { class: 'cta-row' }, [el('a', { class: 'btn btn--light btn--l', href: `https://my-drama.com/video/${TABOO.uuid}/?from_site=fandom` }, [], 'WATCH NOW')]))
  ])])]);
  const card = (cover) => vcard({ href: seriesHref(TABOO), alt: `${TABOO.title} series cover`, cardTitle: TABOO.title, badge: 'SERIES', img: cover });
  const docs = fandomDocs({ [`${ORIGIN}${seriesHref(TABOO)}`]: tabooPage });
  const main = { ...mainDocs(), [playUrl(TABOO.uuid)]: mainDoc(TABOO), [playUrl(DRAFT.uuid)]: mainDoc(DRAFT) };
  {
    const { saved, proxyCalls } = await runScenario({ href: TRENDING, page: homePage({ series: [card(coverSrc(TABOO.uuid))] }), docs, main });
    check('M4 页内链到多部剧（站点把 Play 按钮链错）→ 取与卡片封面 UUID 一致的那部，不是页内第一个链接',
      eq(saved.map(d => d.itemId), [`md${TABOO.uuid}`]) && saved[0]?.title === TABOO.title && eq(proxyCalls, [playUrl(TABOO.uuid)]),
      show({ saved: saved.map(d => [d.itemId, d.title]), proxyCalls }));
  }
  {
    const { saved, proxyCalls } = await runScenario({ href: TRENDING, page: homePage({ series: [card('/uploads/taboo-match.webp')] }), docs, main });
    check('M5 同上但封面路径里没有 UUID（对不上任何一部）→ 不映射、不入库',
      saved.length === 0 && proxyCalls.length === 0, show({ saved: saved.map(d => d.itemId), proxyCalls }));
  }
}

// ---------- C 卡片字段 ----------
{
  const { saved, proxyCalls } = await runScenario();
  const card = saved.find(d => d.itemId === `md${LATEST[0].uuid}`);
  check('C1 url 是主站规范播放页（无 ?from_site、无尾斜杠），主站详情经后台代理取',
    card?.url === playUrl(LATEST[0].uuid) && eq(proxyCalls, LATEST.map(s => playUrl(s.uuid))), show({ url: card?.url, proxyCalls }));
  check('C2 片名是主站官方名，不是影评标题', card?.title === LATEST[0].title, show(card?.title));
  check('C3 简介取主站 og:description（不是影评正文），genres 取主站 JSON-LD',
    card?.description === `Synopsis of ${LATEST[0].title} from the main site.` && eq(card?.genres, GENRES(LATEST[0].uuid)),
    show({ description: card?.description, genres: card?.genres }));
  check('C4 封面换成主站 /convert/ 封面', card?.poster === convertCover(LATEST[0]), show(card?.poster));
  check('C5 来源与状态：mydrama、标签取订阅、status=new 等 AI 翻译',
    card?.source === 'mydrama' && eq(card?.tags, ['MyDrama', 'fandom']) && card?.status === 'new' && card?.sourceListUrl === HOME,
    show({ source: card?.source, tags: card?.tags, status: card?.status, sourceListUrl: card?.sourceListUrl }));
}
{
  const { saved, proxyCalls } = await runScenario({ proxyFails: true });
  const card = saved.find(d => d.itemId === `md${LATEST[1].uuid}`);
  check('C6 主站详情取不到：照常入库，片名取封面 alt（不是「… Review — …」）',
    saved.length === LATEST.length && proxyCalls.length === LATEST.length && card?.title === LATEST[1].title, show({ n: saved.length, title: card?.title }));
  check('C7 同上：简介退回文章正文前几个长段落，封面用 fandom 自己的缩略图（绝对地址），genres 空',
    card?.description === LEAD && card?.poster === `${ORIGIN}${coverSrc(LATEST[1].uuid)}` && eq(card?.genres, []),
    show({ description: card?.description, poster: card?.poster, genres: card?.genres }));
  check('C8 同上：url 仍是主站规范播放页', card?.url === playUrl(LATEST[1].uuid), show(card?.url));
}

// ---------- S 存量 ----------
{
  const existing = LATEST.map(s => ({ id: `old-${s.slug}`, itemId: `md${s.uuid}`, title: s.title, tags: ['MyDrama', 'Banner'], source: 'mydrama', status: 'trans', genres: ['Old'] }));
  const { saveCalls, proxyCalls, saved } = await runScenario({ dramas: existing });
  check('S1 映射后库里已有且带 genres → 零代理请求、零 saveDrama，存量不变',
    proxyCalls.length === 0 && saveCalls.length === 0 && saved.every(d => eq(d.genres, ['Old']) && eq(d.tags, ['MyDrama', 'Banner'])),
    show({ proxyCalls, saveCalls: saveCalls.length }));
}
{
  const existing = [{ id: 'old-a', itemId: `md${LATEST[0].uuid}`, title: LATEST[0].title, tags: ['MyDrama'], source: 'mydrama', status: 'trans' }];
  const { saveCalls, proxyCalls } = await runScenario({ dramas: existing });
  const first = saveCalls.find(d => d.itemId === `md${LATEST[0].uuid}`);
  check('S2 映射后命中缺 genres 的存量 → 取一次主站详情、提交一次带 genres 的 saveDrama（后台只合并 genres）',
    proxyCalls.filter(u => u === playUrl(LATEST[0].uuid)).length === 1
      && saveCalls.filter(d => d.itemId === `md${LATEST[0].uuid}`).length === 1 && eq(first?.genres, GENRES(LATEST[0].uuid)),
    show({ proxyCalls, calls: saveCalls.map(d => [d.itemId, d.genres]) }));
}

// ---------- 源码守卫：旧 WordPress 选择器退场 ----------
{
  const fandomSrc = contentSrc.slice(contentSrc.indexOf('function getFandomListItems'), contentSrc.indexOf('async function fetchFandomDetail'));
  check('G1 fandom 列表不再依赖 WordPress 结构（li.wp-block-post / 导航下拉）',
    fandomSrc.length > 0 && !/wp-block-post|wp-block-navigation/.test(fandomSrc), '');
}

console.log = origLog; console.warn = origWarn; console.error = origError;
console.log(results.map(r => `${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `   [${r.detail}]`}`).join('\n'));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
