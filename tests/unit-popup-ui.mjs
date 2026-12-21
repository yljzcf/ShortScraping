import './bootstrap.cjs';
// 弹窗底栏 / 单站刷新 / 标签条重画 / 「前往榜单页面」的回归测试（2026-09-25 审计批次 F）。
//
// 做法同 unit-popup-sync-control：vm 跑真实 popup.js（只把 DOMContentLoaded 注册行换成导出
// 内部函数），配一棵只含弹窗用到的节点的假 DOM；SiteRegistry / SubscriptionConfig / UrlMatch
// 用真实模块，SiteTabs 保留真实的纯函数、render 换成记录调用的桩（它的 DOM 行为在
// unit-site-tabs H 组），TimelineRender 换成桩（只数重建次数）。setTimeout 走手动时钟。
//
// 分组：
//   L 组：底栏「抓取于 …」——弹窗开着时跟上 lastScrape；最近一轮全部失败（lastScrapeFailure
//         比 lastScrape 新）时后缀「· 最近一轮全部失败」、原因进 title（契约 C1）
//   M 组：单站刷新——并入进行中的全量轮（merged:true）立即停转圈并提示；刷新中再点别的站
//         给出「正在刷新 X，请稍候」而不是静默吞掉（契约 C2）
//   T 组：本页选站写 siteTabPrefs 的回声不再重画标签条；设置页改了分组固定项才重画
//   G 组：「前往榜单页面」按域名归类挑当前站点的订阅页，挑不到去设置页（不再按 host 子串、不回退 urls[0]）
//   W 组：订阅归属判定委托 SubscriptionConfig.dramasUnderUrls，popup.html 按依赖顺序加载它
//   V 组：「抓到 0 条」告警（lastScrapeWarnings，v1.7.0 审查 M2）——底栏后缀、悬停明细、只算仍订阅的 URL、
//         整轮全失败优先；onChanged 只刷底栏；手动刷新的三种提示；v1.7.4 的 blocked / failed 文案与 detail（V9-V12）
//   S 组：搜索（v1.8.2）——放大镜展开 / Esc 与失焦收起、回车出结果并写 popupSearch、搜全库标「已退订」、
//         输入法选字回车不提交、重开弹窗直接恢复结果态、改了一半的词先退回再关闭、onChanged 跟上、零结果文案
//   P 组：卡片纸飞机（v1.8.4）——只有配了多维表格工作流 webhook（http/https）才把推送回调交给卡片渲染；
//         设置页清空 / 填上 webhook 时跟着重画，判定没变不重画
//   O 组：IMDb 卡「搜 X」没找到（v1.8.7）——后台给了平台页就先复制片名、再开平台页、不弹提示；
//         没给（或不是 http(s)）只提示并复制片名
//   Y 组：头部「中 / EN」显示语言（v1.8.12）——默认中文、点击切换并立即重画、写 popupLang、
//         重开弹窗沿用、订阅变化重读数据不回读旧值；按钮排在放大镜与全部翻译之间，genre-taxonomy 先于渲染与搜索加载
//   R 组：搜索结果的滚动位置跨弹窗开关保留（v1.8.22）——滚动停下 / 弹窗关闭时随词写进 popupSearch（像素值 + 顶部那张卡），
//         重开弹窗首帧按卡对齐（封面没加载、卡片偏矮时也对得上），封面陆续加载时钉住、用户一动手就放开；
//         卡已不在结果里按像素兜底；换词从头看、关闭搜索连位置一起清，站点时间线照旧不落盘
// 用法：node tests/unit-popup-ui.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SiteRegistry = require(path.join(root, 'src/shared/site-registry.js'));
const SiteTabs = require(path.join(root, 'src/shared/site-tabs.js'));
const SubscriptionConfig = require(path.join(root, 'src/shared/subscription-config.js'));
const UrlMatch = require(path.join(root, 'src/shared/url-match.js'));
const ScheduleConfig = require(path.join(root, 'src/shared/schedule-config.js'));
const DramaSearch = require(path.join(root, 'src/shared/drama-search.js'));

const results = [];
const check = (name, pass, detail = '') => results.push({ name, pass, detail });

class FakeEl {
  constructor(id) {
    this.id = id;
    this.listeners = {};
    this.classes = new Set();
    this.title = '';
    this.textContent = '';
    this.disabled = false;
    this.dataset = {};
    this.scrollTop = 0;
    this.listenerOpts = {};
    this.classList = {
      add: (...names) => names.forEach(n => this.classes.add(n)),
      remove: (...names) => names.forEach(n => this.classes.delete(n)),
      toggle: (name, force) => {
        const on = force === undefined ? !this.classes.has(name) : Boolean(force);
        if (on) this.classes.add(name); else this.classes.delete(name);
        return on;
      },
      contains: name => this.classes.has(name)
    };
  }
  addEventListener(type, fn, opts) {
    (this.listeners[type] ||= []).push(fn);
    (this.listenerOpts[type] ||= []).push(opts);
  }
  click() { for (const fn of this.listeners.click || []) fn({ target: this, stopPropagation() {} }); }
  contains(node) { return node === this; }
  focus() {}
  querySelectorAll() { return []; }
}

const IMDB = 'https://www.imdb.com/chart/tvmeter/';
const DRAMABOXDB = 'https://www.dramaboxdb.com/ranking';
const REELSHORT = 'https://www.reelshort.com/';

// beforeInit(h)：init（首帧渲染）之前调用，h 带 doc 与 lastRender，R 组用它在首帧前装上假布局
async function popupFixture({ stored = {}, reply = null, beforeInit = null } = {}) {
  const byId = {};
  const misc = {};
  const docListeners = {};
  const doc = {
    visibilityState: 'visible',
    getElementById: id => byId[id] || (byId[id] = new FakeEl(id)),
    querySelector: sel => misc[sel] || (misc[sel] = new FakeEl(sel)),
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    createElement: () => new FakeEl('')
  };

  const store = structuredClone(stored);
  let onChanged = null;
  const messages = [];
  const pendingScrapes = [];
  const tabsCreated = [];
  const events = [];   // 剪贴板写入与开标签页的先后
  const storageGets = [];
  const chrome = {
    runtime: {
      sendMessage(message) {
        messages.push(message);
        if (reply && message.action in reply) return Promise.resolve(reply[message.action](message));
        if (message.action === 'triggerScrape') return new Promise(resolve => pendingScrapes.push(resolve));
        if (message.action === 'getTranslateState') return Promise.resolve({ running: false });
        return Promise.resolve(undefined);
      },
      getURL: p => `chrome-extension://unit-test/${p}`,
      getManifest: () => ({ version: '9.9.9' })
    },
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          storageGets.push(list);
          return Object.fromEntries(list.filter(k => k in store).map(k => [k, structuredClone(store[k])]));
        },
        async set(obj) { Object.assign(store, structuredClone(obj)); },
        async remove(keys) { for (const k of [].concat(keys)) delete store[k]; }
      },
      onChanged: { addListener(fn) { onChanged = fn; } }
    },
    tabs: { create(opts) { tabsCreated.push(opts.url); events.push(`tab:${opts.url}`); } }
  };

  const tabRenders = [];
  const frames = [];
  let timelineRenders = 0;
  let lastRender = null;
  const timers = new Map();
  let seq = 0;
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    document: doc,
    window: { location: { href: '' } },
    navigator: { platform: 'MacIntel', clipboard: { async writeText(text) { events.push(`copy:${text}`); } } },
    chrome,
    SiteRegistry,
    SubscriptionConfig,
    UrlMatch,
    ScheduleConfig,
    DramaSearch,
    SiteTabs: { ...SiteTabs, render: (container, layout, opts) => { tabRenders.push({ layout, opts }); } },
    TimelineRender: {
      CATEGORY_SOURCES: SiteRegistry.CATEGORY_SOURCES,
      dramaSource: d => d.source,
      LANG_LABELS: { zh: { text: '中', title: '当前中文' }, en: { text: 'EN', title: '当前英文' } },
      normalizeLang: lang => (lang === 'en' ? 'en' : 'zh'),
      renderTimeline: (container, dramas, opts) => { timelineRenders++; lastRender = { dramas, opts }; return dramas.length > 0; },
      formatRelativeTime: iso => `REL(${iso})`
    },
    QrCode: { drawToCanvas() {} },
    AbortController,
    fetch: async () => { throw new TypeError('Failed to fetch'); },
    setTimeout(fn, ms = 0) { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(fn) { frames.push(fn); return frames.length; }
  });

  // popup.html 先载 shared/icons.js（按钮瞬态图标在 popup.js 求值时就取，v1.8.0），夹具照同一顺序
  vm.runInContext(fs.readFileSync(path.join(root, 'src/shared/icons.js'), 'utf8'), context);
  let script = fs.readFileSync(path.join(root, 'src/popup/popup.js'), 'utf8');
  const marker = "document.addEventListener('DOMContentLoaded', init);";
  if (!script.includes(marker)) throw new Error('popup.js 的 DOMContentLoaded 注册行已变，夹具需同步');
  script = script.replace(marker, 'globalThis.fixture = { elements, state, init, refreshActiveSource, '
    + 'filterDramasByConfiguredUrls, lastUpdateSummary, setToast: fn => { showToast = fn; } };');
  vm.runInContext(script, context);
  const fx = context.fixture;
  const toasts = [];
  fx.setToast((message, opts = {}) => toasts.push({ message, type: opts.type || 'info', duration: opts.duration }));

  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
  /** 触发全部到期计时器（去抖渲染等），不推进真实时间。 */
  const flushTimers = () => { const due = [...timers.values()]; timers.clear(); due.forEach(t => t.fn()); return due.length; };

  if (beforeInit) beforeInit({ doc, lastRender: () => lastRender });
  fx.init();
  await settle();

  return {
    fx, byId, doc, store, messages, pendingScrapes, tabsCreated, events, storageGets, tabRenders, toasts, settle, flushTimers,
    fireDoc: type => (docListeners[type] || []).forEach(fn => fn({ type })),
    /** 跑掉已排队的 requestAnimationFrame 回调，返回跑了几个。 */
    runFrames: () => frames.splice(0).map(fn => fn()).length,
    pendingFrames: () => frames.length,
    timelineRenders: () => timelineRenders,
    lastRender: () => lastRender,
    fireChange: changes => onChanged(changes, 'local'),
    // v1.8.0 起「抓取于 …」不常驻底栏：打开时弹提示，异常时底栏留警告图标。文案 / 明细 / 级别由 lastUpdateSummary 给出
    summary: () => fx.lastUpdateSummary(),
    alert: () => byId.scrapeAlert
  };
}

const T0 = '2026-09-25T10:00:00.000Z';
const T1 = '2026-09-25T11:00:00.000Z';
const T2 = '2026-09-25T12:00:00.000Z';
const baseStore = (extra = {}) => ({
  urlTags: [{ urlPattern: IMDB, tags: ['IMDB'] }, { urlPattern: REELSHORT, tags: ['ReelShort'] }],
  dramas: [{ id: 'a', source: 'imdb', sourceListUrl: IMDB, status: 'new' }],
  siteTabPrefs: { activeSource: 'imdb' },
  ...extra
});

// ============ L 组：「抓取于 …」文案（lastScrape / lastScrapeFailure） ============
{
  const h = await popupFixture({ stored: baseStore({ lastScrape: T0 }) });
  check('L0 前提：打开时显示「抓取于 …」、无失败后缀',
    h.summary().text === `抓取于 REL(${T0})` && h.summary().title === '', h.summary().text);

  const before = h.timelineRenders();
  h.fireChange({ lastScrape: { oldValue: T0, newValue: T1 } });
  check('L1 弹窗开着时后台收轮只写 lastScrape：底栏立即跟上（修复前停在旧时间）',
    h.summary().text === `抓取于 REL(${T1})`, h.summary().text);
  check('L1b 只有 lastScrape 变化不重建时间线', h.timelineRenders() === before && h.flushTimers() === 0,
    `renders ${before}→${h.timelineRenders()}`);

  h.fireChange({ lastScrapeFailure: { newValue: { at: T2, failed: 3, total: 3, error: 'net::ERR_INTERNET_DISCONNECTED' } } });
  check('L2 最近一轮全部失败（比 lastScrape 新）：「抓取于」后接「· 最近一轮全部失败」',
    h.summary().text === `抓取于 REL(${T1}) · 最近一轮全部失败`, h.summary().text);
  check('L2b 失败原因与条数进 title，并标红', h.summary().title.includes('net::ERR_INTERNET_DISCONNECTED')
    && h.summary().title.includes('3/3') && (h.summary().level === 'error'), h.summary().title);

  const T3 = '2026-09-25T13:00:00.000Z';
  h.fireChange({ lastScrape: { newValue: T3 }, lastScrapeFailure: { newValue: null } });
  check('L3 下一轮有成功（同一次写清掉失败记录）：后缀、title、标红一并撤掉',
    h.summary().text === `抓取于 REL(${T3})` && h.summary().title === '' && !(h.summary().level === 'error'),
    `${h.summary().text} | ${h.summary().title}`);

  h.fireChange({ dramas: { newValue: [] }, lastScrape: { newValue: null } });
  h.flushTimers();
  check('L4 清空数据（dramas 与 lastScrape:null 同一次写）：去抖渲染后显示「未抓取」',
    h.summary().text === '未抓取', h.summary().text);
}
{
  const h = await popupFixture({ stored: baseStore({ lastScrape: T2, lastScrapeFailure: { at: T1, failed: 2, total: 2, error: 'x' } }) });
  check('L5 失败记录比最近一次成功旧：不提示', h.summary().text === `抓取于 REL(${T2})` && h.summary().title === '',
    h.summary().text);
}
{
  const h = await popupFixture({ stored: baseStore({ lastScrapeFailure: { at: T1, failed: 2, total: 2, error: 'timeout' } }) });
  check('L6 从未成功过、只有失败记录：「未抓取 · 最近一轮全部失败」',
    h.summary().text === '未抓取 · 最近一轮全部失败' && h.summary().title.includes('timeout'), h.summary().text);
  check('L7 打开弹窗时一并读取 lastScrapeFailure', h.storageGets.some(keys => keys.includes('lastScrapeFailure')),
    JSON.stringify(h.storageGets));
}

// ============ O 组：打开弹窗时弹一次「抓取于 …」，异常时底栏留警告图标（v1.8.0） ============
{
  const h = await popupFixture({ stored: baseStore({ lastScrape: T0 }) });
  const opened = h.toasts.filter(t => t.message.startsWith('抓取于') || t.message.startsWith('未抓取'));
  check('O1 打开弹窗：顶部弹一次「抓取于 …」，正常 3 秒、info 样式',
    opened.length === 1 && opened[0].message === `抓取于 REL(${T0})` && opened[0].type === 'info' && opened[0].duration === 3000,
    JSON.stringify(h.toasts));
  check('O1b 正常时底栏不显示警告图标', h.alert().classes.has('hidden'), JSON.stringify([...h.alert().classes]));
  h.fireChange({ lastScrape: { oldValue: T0, newValue: T1 } });
  h.fireChange({ urlTags: { newValue: baseStore().urlTags } });   // 订阅变化会重读数据（loadData），也不再弹
  await h.settle();
  h.flushTimers();
  check('O2 之后的 storage 变化（含订阅变化重读数据）不再弹「抓取于」',
    h.toasts.filter(t => t.message.startsWith('抓取于')).length === 1, JSON.stringify(h.toasts));

  h.fireChange({ lastScrapeFailure: { newValue: { at: T2, failed: 3, total: 3, error: 'net::ERR_INTERNET_DISCONNECTED' } } });
  check('O3 弹窗开着时出现整轮全失败：底栏亮红色警告图标，悬停带失败原因',
    !h.alert().classes.has('hidden') && h.alert().classes.has('is-error') && !h.alert().classes.has('is-warning')
      && h.alert().title.includes('最近一轮全部失败') && h.alert().title.includes('net::ERR_INTERNET_DISCONNECTED'),
    JSON.stringify({ classes: [...h.alert().classes], title: h.alert().title }));
  const before = h.toasts.length;
  h.alert().click();
  check('O4 点警告图标再弹一次提示（error 样式、停 6 秒）',
    h.toasts.length === before + 1 && h.toasts.at(-1).type === 'error' && h.toasts.at(-1).duration === 6000
      && h.toasts.at(-1).message.endsWith('· 最近一轮全部失败'), JSON.stringify(h.toasts.at(-1)));
  h.fireChange({ lastScrape: { newValue: T2 }, lastScrapeFailure: { newValue: null } });
  check('O5 异常清掉：警告图标随之隐藏', h.alert().classes.has('hidden') && h.alert().title === '', JSON.stringify([...h.alert().classes]));
}
{
  const warnings = { at: T1, items: [{ url: IMDB, kind: 'empty' }] };
  const h = await popupFixture({ stored: baseStore({ lastScrape: T1, lastScrapeWarnings: warnings }) });
  const opened = h.toasts.find(t => t.message.startsWith('抓取于'));
  check('O6 打开时就有「抓到 0 条」告警：提示是 warning 样式、停 6 秒，底栏亮黄色警告图标并列出订阅',
    opened?.type === 'warning' && opened?.duration === 6000 && opened?.message === `抓取于 REL(${T1}) · 1 个订阅抓到 0 条`
      && h.alert().classes.has('is-warning') && !h.alert().classes.has('hidden') && h.alert().title.includes(IMDB),
    JSON.stringify({ opened, classes: [...h.alert().classes] }));
}
{
  // 底栏左侧按全库统计（已按订阅过滤），不再只算当前站点
  const h = await popupFixture({ stored: baseStore({
    lastScrape: T0,
    dramas: [
      { id: 'a', source: 'imdb', sourceListUrl: IMDB, status: 'new' },
      { id: 'b', source: 'reelshort', sourceListUrl: REELSHORT, status: 'trans' },
      { id: 'c', source: 'reelshort', sourceListUrl: REELSHORT, status: 'trans' }
    ]
  }) });
  check('O7 底栏左侧是全库条数与全库翻译状态（当前站点是 IMDB，只有 1 部）',
    h.byId.statsTotal.textContent === '共 3 部' && h.byId.statusText.textContent === '1 部待翻译',
    JSON.stringify({ total: h.byId.statsTotal.textContent, status: h.byId.statusText.textContent }));
}

// ============ M 组：单站刷新 ============
{
  const h = await popupFixture({ stored: baseStore({ lastScrape: T0 }) });
  const run = h.fx.refreshActiveSource('imdb');
  await h.settle();
  check('M0 前提：发出 triggerScrape 且图标转圈', h.messages.filter(m => m.action === 'triggerScrape').length === 1
    && h.tabRenders.at(-1).opts.refreshingSite === 'imdb', JSON.stringify(h.messages));

  const other = h.fx.refreshActiveSource('reelshort');
  await h.settle();
  check('M1 刷新中再点别的站：提示「正在刷新 IMDB，请稍候」而不是静默吞掉',
    h.toasts.at(-1)?.message === '正在刷新 IMDB，请稍候', JSON.stringify(h.toasts));
  check('M1b 且不发第二条 triggerScrape、转圈仍是原站', h.messages.filter(m => m.action === 'triggerScrape').length === 1
    && h.fx.state.refreshingSite === 'imdb', JSON.stringify(h.messages));
  await other;

  const getsBefore = h.storageGets.length;
  h.pendingScrapes.shift()({ success: true, merged: true });
  await run;
  check('M2 后台回 merged:true（并入进行中的全量轮）：提示本轮内更新、卡片自动出现',
    h.toasts.at(-1)?.message === '全量抓取进行中，该站点会在本轮内更新，新卡片会自动出现', JSON.stringify(h.toasts.at(-1)));
  check('M2b 立即停转圈（refreshingSite 清空并重画标签条）',
    h.fx.state.refreshingSite === null && h.tabRenders.at(-1).opts.refreshingSite === null, '');
  check('M2c 合并时不报「刷新失败」、也不去重读整库（卡片经 onChanged 到达）',
    !h.toasts.some(t => t.type === 'error') && h.storageGets.length === getsBefore, JSON.stringify(h.toasts));

  const again = h.fx.refreshActiveSource('reelshort');
  await h.settle();
  check('M3 合并后可立刻刷新别的站', h.messages.filter(m => m.action === 'triggerScrape').at(-1)?.site === 'reelshort', '');
  h.pendingScrapes.shift()({ success: true, summary: { totalNewCount: 2, results: [{ success: true }] } });
  await again;
  check('M4 正常应答（未合并）照旧：重读数据并报新增条数',
    h.toasts.at(-1)?.message === '本次刷新新增 2 条内容' && h.fx.state.refreshingSite === null, JSON.stringify(h.toasts.at(-1)));
}

// ============ V 组：「抓到 0 条」告警 ============
{
  const warnings = { at: T1, items: [{ url: IMDB, kind: 'empty' }, { url: 'https://gone.example/list', kind: 'unsubscribed' }] };
  const h = await popupFixture({ stored: baseStore({ lastScrape: T1, lastScrapeWarnings: warnings }) });
  check('V1 底栏后缀「· 1 个订阅抓到 0 条」（已退订的 URL 不算）、标黄 is-warning',
    h.summary().text === `抓取于 REL(${T1}) · 1 个订阅抓到 0 条` && (h.summary().level === 'warning'),
    h.summary().text);
  check('V2 悬停列出站名、URL 与原因', h.summary().title.includes('IMDB') && h.summary().title.includes(IMDB)
    && h.summary().title.includes('站点改版') && !h.summary().title.includes('gone.example'), h.summary().title);
  check('V3 loadData 连同 lastScrapeWarnings 一起读', h.storageGets.some(keys => keys.includes('lastScrapeWarnings')), JSON.stringify(h.storageGets));
  h.fireChange({ lastScrapeFailure: { newValue: { at: T2, failed: 2, total: 2, error: 'x' } } });
  check('V4 整轮全失败的提示优先，不再叠加 0 条告警', h.summary().text === `抓取于 REL(${T1}) · 最近一轮全部失败`
    && !(h.summary().level === 'warning') && (h.summary().level === 'error'), h.summary().text);
  const rendersBefore = h.timelineRenders();
  h.fireChange({ lastScrape: { newValue: T2 }, lastScrapeFailure: { newValue: null }, lastScrapeWarnings: { newValue: null } });
  h.flushTimers();
  check('V5 告警随 onChanged 清掉；只刷底栏、不重建时间线', h.summary().text === `抓取于 REL(${T2})`
    && !(h.summary().level === 'warning') && h.timelineRenders() === rendersBefore,
    `${h.summary().text} renders=${h.timelineRenders() - rendersBefore}`);

  const refresh = async (summary) => {
    const run = h.fx.refreshActiveSource('imdb');
    await h.settle();
    h.pendingScrapes.shift()({ success: true, summary });
    await run;
    return h.toasts.at(-1);
  };
  const onlyWarn = await refresh({ totalNewCount: 0, results: [{ success: true, newCount: 0, warning: 'empty' }] });
  check('V6 手动刷新只有告警：提示「1 个订阅抓到 0 条（…）」且是 warning 样式（不再说「无新增内容」）',
    onlyWarn?.message === '1 个订阅抓到 0 条（可能站点改版或页面未加载完整）' && onlyWarn?.type === 'warning', JSON.stringify(onlyWarn));
  const withNew = await refresh({ totalNewCount: 2, results: [{ success: true, newCount: 2 }, { success: true, newCount: 0, warning: 'unsubscribed' }] });
  check('V7 有新增也有告警：两件事一起说', withNew?.message === '本次刷新新增 2 条；1 个订阅抓到 0 条（可能站点改版或页面未加载完整）'
    && withNew?.type === 'warning', JSON.stringify(withNew));
  const withFail = await refresh({ totalNewCount: 0, results: [{ success: false, error: 'x' }, { success: true, newCount: 0, warning: 'empty' }] });
  check('V8 有失败也有告警：失败文案后补上告警条数', withFail?.message === '本次刷新新增 0 条，1 个来源失败，1 个订阅抓到 0 条'
    && withFail?.type === 'error', JSON.stringify(withFail));
  // v1.7.4：全是被拦截就直说，不再让人去查站点是不是改版了；混着别的告警仍是原文案
  const allBlocked = await refresh({ totalNewCount: 0, results: [{ success: true, newCount: 0, warning: 'blocked', detail: 'HTTP 403' }] });
  check('V9 手动刷新只有「被拦截」：提示站点拒绝访问', allBlocked?.message === '1 个订阅抓到 0 条（站点拒绝访问，多为网络 / 地区拦截）'
    && allBlocked?.type === 'warning', JSON.stringify(allBlocked));
  const mixed = await refresh({ totalNewCount: 0, results: [{ success: true, newCount: 0, warning: 'blocked' }, { success: true, newCount: 0, warning: 'empty' }] });
  check('V10 被拦截混着别的告警：仍是原来的通用文案', mixed?.message === '2 个订阅抓到 0 条（可能站点改版或页面未加载完整）', JSON.stringify(mixed));
}
{
  // v1.7.4 新增的两种告警：悬停明细给出原因与 detail（HTTP 状态码 / 错误原因）
  const warnings = { at: T1, items: [
    { url: IMDB, kind: 'blocked', detail: 'HTTP 403' },
    { url: REELSHORT, kind: 'failed', detail: '整页抓取超时' }
  ] };
  const h = await popupFixture({ stored: baseStore({ lastScrape: T1, lastScrapeWarnings: warnings }) });
  const title = h.summary().title;
  check('V11 底栏照样计数（被拦截 / 失败都算「抓到 0 条」）', h.summary().text === `抓取于 REL(${T1}) · 2 个订阅抓到 0 条`,
    h.summary().text);
  check('V12 悬停：blocked 说站点拒绝访问并附 HTTP 403，failed 说打开或抓取失败并附原因',
    title.includes(`${IMDB}：站点拒绝访问（多为网络 / 地区拦截，检查代理节点），HTTP 403`)
      && title.includes(`${REELSHORT}：打开或抓取失败，整页抓取超时`), title);
}

// ============ T 组：siteTabPrefs 回声 ============
{
  const h = await popupFixture({ stored: baseStore({ siteTabPrefs: { activeSource: 'imdb', pins: { video: 'netflix' } } }) });
  const before = h.tabRenders.length;
  h.fireChange({ siteTabPrefs: { newValue: { activeSource: 'reelshort', pins: { video: 'netflix' } } } });
  check('T1 本页选站写 siteTabPrefs（pins 未变）：不再重画标签条', h.tabRenders.length === before,
    `renders ${before}→${h.tabRenders.length}`);
  h.fireChange({ siteTabPrefs: { newValue: { activeSource: 'reelshort', pins: { video: 'appletv' } } } });
  check('T2 设置页改了分组固定项：重画一次且带上新固定项',
    h.tabRenders.length === before + 1 && JSON.stringify(h.fx.state.groupPins) === '{"video":"appletv"}',
    `renders ${before}→${h.tabRenders.length}`);
  h.fireChange({ siteTabPrefs: { newValue: undefined } });
  check('T3 固定项被清空（键被删）：按「全部自动」重画', h.tabRenders.length === before + 2
    && JSON.stringify(h.fx.state.groupPins) === '{}', JSON.stringify(h.fx.state.groupPins));
}

// ============ G 组：「前往榜单页面」 ============
{
  const h = await popupFixture({ stored: baseStore({
    urlTags: [{ urlPattern: IMDB, tags: ['IMDB'] }, { urlPattern: DRAMABOXDB, tags: ['DramaBox'] }],
    siteTabPrefs: { activeSource: 'dramabox' }
  }) });
  check('G0 前提：活动站点为 DramaBox', h.fx.state.activeSource === 'dramabox', h.fx.state.activeSource);
  h.byId.btnGoScrape.click();
  await h.settle();   // v1.7.0 起先读 scheduleConfig（IMDb 日期窗口）再开页
  check('G1 只订了 dramaboxdb.com：打开 DramaBox 的订阅页（修复前 host 子串不中，回退打开了 IMDB）',
    JSON.stringify(h.tabsCreated) === JSON.stringify([DRAMABOXDB]), JSON.stringify(h.tabsCreated));

  h.tabsCreated.length = 0;
  h.fx.state.activeSource = 'netflix';   // 当前站点名下没有订阅 URL
  h.byId.btnGoScrape.click();
  await h.settle();
  check('G2 当前站点没有订阅页：去设置页，不再随手开 urls[0]',
    JSON.stringify(h.tabsCreated) === JSON.stringify(['chrome-extension://unit-test/src/settings/settings.html']),
    JSON.stringify(h.tabsCreated));

  h.tabsCreated.length = 0;
  h.fx.state.activeSource = null;
  h.byId.btnGoScrape.click();
  await h.settle();
  check('G3 没有活动站点（零订阅）：去设置页', h.tabsCreated.length === 1 && h.tabsCreated[0].endsWith('settings.html'),
    JSON.stringify(h.tabsCreated));
}
{
  // G4 IMDb 订阅不带日期（v1.7.0）：「去抓取」打开时按设置的天数补 release_date，看到的就是后台实际抓的那页
  const SEARCH = 'https://www.imdb.com/search/title/?companies=co1028734';
  const h = await popupFixture({ stored: baseStore({
    urlTags: [{ urlPattern: SEARCH, tags: ['IMDB', 'DramaBox'] }],
    siteTabPrefs: { activeSource: 'imdb' },
    scheduleConfig: { scheduleMode: 'cron', scrapeCron: '45 * * * *', translateCron: '50 * * * *', imdbWindowDays: 30 }
  }) });
  h.byId.btnGoScrape.click();
  await h.settle();
  const expected = SubscriptionConfig.withReleaseWindow(SEARCH, 30);
  check('G4 IMDb 搜索页订阅：打开地址按设置的 30 天补上 release_date', h.tabsCreated.length === 1 && h.tabsCreated[0] === expected
    && /&release_date=\d{4}-\d{2}-\d{2},$/.test(expected), JSON.stringify(h.tabsCreated));
  h.tabsCreated.length = 0;
  h.store.scheduleConfig = { ...h.store.scheduleConfig, imdbWindowDays: 0 };
  h.byId.btnGoScrape.click();
  await h.settle();
  check('G5 天数设为 0（不限）：原样打开订阅地址', JSON.stringify(h.tabsCreated) === JSON.stringify([SEARCH]), JSON.stringify(h.tabsCreated));
}

// ============ W 组：订阅归属判定只在 subscription-config 一处 ============
{
  const h = await popupFixture({ stored: baseStore() });
  const cards = [
    { id: 'a', sourceListUrl: IMDB },
    { id: 'b', sourceListUrl: IMDB.replace(/\/$/, '') },   // 尾斜杠差异仍归属
    { id: 'c', sourceListUrl: `${IMDB}?ref=x` },           // 带参是另一条订阅，不归属
    null,                                                   // 脏条目不炸
    { id: 'd' }
  ];
  let kept;
  try { kept = h.fx.filterDramasByConfiguredUrls(cards).map(d => d.id); } catch (e) { kept = `抛错：${e.message}`; }
  check('W1 弹窗过滤与 SubscriptionConfig.dramasUnderUrls 同口径（尾斜杠归一、精确等值、脏条目跳过）',
    JSON.stringify(kept) === '["a","b"]', JSON.stringify(kept));
  h.fx.state.urlTags = [];
  check('W2 零订阅得空', h.fx.filterDramasByConfiguredUrls(cards).length === 0, '');

  const src = fs.readFileSync(path.join(root, 'src/popup/popup.js'), 'utf8');
  check('W3 popup.js 委托 SubscriptionConfig.dramasUnderUrls，不再自拼 UrlMatch 集合',
    src.includes('SubscriptionConfig.dramasUnderUrls(') && !src.includes('UrlMatch.buildConfiguredUrlSet'), '');
  check('W5 订阅 URL 清单也委托 SubscriptionConfig.configuredScrapeUrls（与后台同一份、同一去重口径）',
    src.includes('SubscriptionConfig.configuredScrapeUrls(') && !/\.map\(item => item\.urlPattern \|\| item\.url\)/.test(src), '');
  const html = fs.readFileSync(path.join(root, 'src/popup/popup.html'), 'utf8');
  const at = needle => html.indexOf(`src="${needle}"`);
  check('W4 popup.html 按依赖顺序加载：url-match → subscription-config → popup.js',
    at('../shared/url-match.js') >= 0 && at('../shared/url-match.js') < at('../shared/subscription-config.js')
    && at('../shared/subscription-config.js') < at('popup.js'),
    JSON.stringify([at('../shared/url-match.js'), at('../shared/subscription-config.js'), at('popup.js')]));
}

// ============ S 组：搜索（v1.8.2） ============
const OLD_LIST = 'https://www.imdb.com/chart/old-list/';   // 已退订的订阅
const searchStore = (extra = {}) => baseStore({
  dramas: [
    { id: 'a', source: 'imdb', sourceListUrl: IMDB, title: 'Payback', genres: ['Revenge'], status: 'trans', scrapedAt: T0 },
    { id: 'b', source: 'imdb', sourceListUrl: OLD_LIST, title: 'Old', titleZh: '复仇之路', status: 'trans', scrapedAt: T1 },
    { id: 'c', source: 'reelshort', sourceListUrl: REELSHORT, title: 'Sweet CEO', genres: ['Romance'], status: 'trans', scrapedAt: T2 }
  ],
  ...extra
});
const key = (h, k, extra = {}) => {
  for (const fn of h.byId.searchInput.listeners.keydown || []) fn({ key: k, preventDefault() {}, ...extra });
};
const searching = h => h.fx.elements.header.classes.has('is-searching');
const ids = h => h.lastRender().dramas.map(d => d.id).join(',');
{
  const h = await popupFixture({ stored: searchStore() });
  const rendersBefore = h.timelineRenders();
  check('S0 前提：打开时显示站点时间线（只含订阅内条目）、头部没有搜索态',
    !searching(h) && ids(h) === 'a' && h.lastRender().opts.source === 'imdb' && h.byId.searchResultBar.classes.has('hidden'), ids(h));

  h.byId.btnSearch.click();
  check('S1 点放大镜：头部进入搜索态（CSS 收起标签条），内容区不动、不写 popupSearch',
    searching(h) && h.fx.state.search.editing && h.timelineRenders() === rendersBefore && !('popupSearch' in h.store), '');

  key(h, 'Escape');
  check('S2 输入框空着按 Esc：收起搜索条，标签条回来', !searching(h) && !h.fx.state.search.editing, '');

  h.byId.btnSearch.click();
  h.byId.searchInput.value = '';
  for (const fn of h.byId.searchInput.listeners.blur || []) fn();
  check('S2b 还没搜过、输入框空着就失焦：同样收起', !searching(h), '');

  h.byId.btnSearch.click();
  h.byId.searchInput.value = ' 复仇 ';
  key(h, 'Enter', { isComposing: true });
  check('S3 输入法选字的回车不提交', h.fx.state.search.query === '' && !('popupSearch' in h.store), h.fx.state.search.query);

  key(h, 'Enter');
  await h.settle();
  const opts = h.lastRender().opts;
  check('S4 回车提交：搜全库（含已退订订阅的 b，中文标签体系让 Revenge 命中「复仇」），词去掉首尾空白后保留',
    ids(h) === 'a,b' && h.fx.state.search.query === '复仇' && JSON.stringify(h.store.popupSearch) === '{"query":"复仇"}', ids(h));
  check('S4b 结果卡片：source 记作 search、命中词高亮（标签的同义词、跨语言命中由卡片按词自己判断，不再传 highlightGenres）、只有已退订的 b 标「已退订」',
    opts.source === 'search' && JSON.stringify(opts.highlightTerms) === '["复仇"]'
      && opts.isUnsubscribed({ id: 'b' }) === true && opts.isUnsubscribed({ id: 'a' }) === false
      && !('highlightGenres' in opts), JSON.stringify(opts.highlightTerms));
  check('S4c 结果条显示词与条数，头部保持搜索态',
    !h.byId.searchResultBar.classes.has('hidden') && h.byId.searchResultText.textContent === '搜索“复仇” · 共 2 部' && searching(h),
    h.byId.searchResultText.textContent);

  h.fireChange({ dramas: { newValue: [...searchStore().dramas, { id: 'd', source: 'imdb', sourceListUrl: IMDB, description: 'A revenge story 复仇', scrapedAt: T2 }] } });
  h.flushTimers();
  check('S5 结果态下 storage 有新卡：去抖重画后结果跟上', ids(h) === 'a,b,d', ids(h));

  h.byId.searchInput.value = '半截';
  key(h, 'Escape');
  check('S6 结果态改了一半的词按 Esc：先退回当前词，结果不动、不关闭',
    h.byId.searchInput.value === '复仇' && h.fx.state.search.query === '复仇' && searching(h) && 'popupSearch' in h.store, h.byId.searchInput.value);

  key(h, 'Escape');
  await h.settle();
  check('S7 词没改再按 Esc：关闭搜索，清掉 popupSearch，回到站点时间线',
    !searching(h) && h.fx.state.search.query === '' && !('popupSearch' in h.store)
      && h.lastRender().opts.source === 'imdb' && h.lastRender().opts.highlightTerms === null
      && h.byId.searchResultBar.classes.has('hidden'), ids(h));
}
{
  const h = await popupFixture({ stored: searchStore({ popupSearch: { query: 'ceo' } }) });
  check('S8 关了弹窗再打开：首帧直接是上次的搜索结果，输入框带回原词',
    h.timelineRenders() === 1 && h.lastRender().opts.source === 'search' && ids(h) === 'c'
      && searching(h) && h.byId.searchInput.value === 'ceo', `${h.timelineRenders()} ${ids(h)}`);

  h.byId.btnSearchClose.click();
  await h.settle();
  check('S9 点「关闭搜索」：回到站点、popupSearch 清掉', !searching(h) && !('popupSearch' in h.store) && ids(h) === 'a', ids(h));
}
{
  const h = await popupFixture({ stored: searchStore() });
  h.byId.btnSearch.click();
  h.byId.searchInput.value = 'nothing-matches';
  h.byId.btnSearchSubmit.click();
  await h.settle();
  check('S10 零结果：空状态显示且换成搜索文案，隐藏「前往榜单页面」',
    !h.byId.emptyState.classes.has('hidden') && h.byId.emptyTitle.textContent === '没有找到匹配的条目'
      && h.byId.emptyDesc.textContent.includes('nothing-matches') && h.byId.btnGoScrape.classes.has('hidden'),
    h.byId.emptyDesc.textContent);

  h.byId.searchInput.value = '';
  h.byId.btnSearchSubmit.click();
  await h.settle();
  check('S11 结果态清空输入框再按搜索：等同关闭搜索，「前往榜单页面」回来',
    !searching(h) && !('popupSearch' in h.store) && !h.byId.btnGoScrape.classes.has('hidden'), '');
}
{
  const html = fs.readFileSync(path.join(root, 'src/popup/popup.html'), 'utf8');
  const at = needle => html.indexOf(needle);
  check('S12 popup.html：放大镜排在全部翻译与设置左边，搜索条与标签条同在头部',
    at('id="btnSearch"') > at('class="header-actions"') && at('id="btnSearch"') < at('id="btnTranslateAll"')
      && at('id="searchBar"') > at('id="categoryTabs"') && at('id="searchBar"') < at('class="header-actions"'), '');
  check('S13 popup.html 先载 drama-search.js 再载 popup.js',
    at('src="../shared/drama-search.js"') > 0 && at('src="../shared/drama-search.js"') < at('src="popup.js"'), '');
}

// ============ R 组：搜索结果的滚动位置跨弹窗开关保留（v1.8.22） ============
// 假布局：内容区可视区顶边在 y=100、高 400；顶上是 40px 的结果条，卡片按 lastRender 的顺序竖排，高度取
// heights[id]（缺省 150，即封面加载完的高度），卡间距 12。scrollTop 照浏览器按内容总高夹取。
// 改 heights 模拟封面加载完把卡片撑高（timeline-render 在封面 load 回调里按海报高重排）
const VIEW_TOP = 100;
const VIEW_H = 400;
const BAR_H = 40;
const GAP = 12;
function installLayout(h, heights = {}) {
  // 与 popup.js cacheElements 取的是同一个假节点（夹具按选择器缓存），init 之前也能装
  const content = h.doc.querySelector('.content');
  const timeline = h.doc.querySelector('.timeline-container');
  const cards = () => {
    let y = BAR_H;
    return (h.lastRender()?.dramas || []).map(d => {
      const card = { id: d.id, top: y, height: heights[d.id] ?? 150 };
      y = card.top + card.height + GAP;
      return card;
    });
  };
  const maxTop = () => {
    const last = cards().at(-1);
    return Math.max(0, (last ? last.top + last.height + GAP : 0) - VIEW_H);
  };
  let top = 0;
  Object.defineProperty(content, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: v => { top = Math.min(Math.max(0, Number(v) || 0), maxTop()); }
  });
  content.getBoundingClientRect = () => ({ top: VIEW_TOP, bottom: VIEW_TOP + VIEW_H });
  timeline.querySelectorAll = sel => (sel !== '.drama-card' ? [] : cards().map(c => ({
    dataset: { id: c.id },
    getBoundingClientRect: () => ({ top: VIEW_TOP + c.top - top, bottom: VIEW_TOP + c.top + c.height - top })
  })));
  // 可视区顶边压着哪张卡、卡顶在顶边之上多少像素，如 h5+50
  return { atTop: () => { const c = cards().find(card => card.top + card.height > top); return c ? `${c.id}+${top - c.top}` : 'none'; } };
}
const fire = (el, type) => (el.listeners[type] || []).forEach(fn => fn({ type, target: el }));
/** 用户滚动：先有滚轮（用户动手），再改位置并派发 scroll。 */
const userScroll = (h, to) => {
  const content = h.fx.elements.content;
  fire(content, 'wheel');
  content.scrollTop = to;
  fire(content, 'scroll');
};
const SCROLL_IDS = Array.from({ length: 10 }, (_, i) => `h${i}`);
const scrollStore = (extra = {}) => baseStore({
  dramas: SCROLL_IDS.map((id, i) => ({ id, source: 'imdb', sourceListUrl: IMDB, title: `Hit ${i}`, status: 'trans', scrapedAt: T0 })),
  ...extra
});
const submitQuery = async (h, query) => {
  h.byId.btnSearch.click();
  h.byId.searchInput.value = query;
  h.byId.btnSearchSubmit.click();
  await h.settle();
};
// 卡高 150、间距 12、结果条 40：第 i 张卡顶在 40 + 162i
{
  const h = await popupFixture({ stored: scrollStore() });
  const layout = installLayout(h);
  await submitQuery(h, 'hit');
  check('R0 前提：10 部全命中，popupSearch 只有词', ids(h) === SCROLL_IDS.join(',')
    && JSON.stringify(h.store.popupSearch) === '{"query":"hit"}', `${ids(h)} ${JSON.stringify(h.store.popupSearch)}`);

  userScroll(h, 500);
  const whileScrolling = JSON.stringify(h.store.popupSearch);
  h.flushTimers();
  await h.settle();
  check('R1 结果态滚动停下（去抖到点）后把位置随词写进 popupSearch：像素值 + 顶部那张卡与卡顶在顶边之上的像素',
    whileScrolling === '{"query":"hit"}'
      && JSON.stringify(h.store.popupSearch) === '{"query":"hit","scrollTop":500,"anchorId":"h2","anchorOffset":136}'
      && layout.atTop() === 'h2+136', `${whileScrolling} → ${JSON.stringify(h.store.popupSearch)}`);

  userScroll(h, 0);
  h.flushTimers();
  await h.settle();
  check('R2 滚回顶部：只留词，不记位置', JSON.stringify(h.store.popupSearch) === '{"query":"hit"}', JSON.stringify(h.store.popupSearch));

  userScroll(h, 700);
  h.doc.visibilityState = 'hidden';
  h.fireDoc('visibilitychange');
  await h.settle();
  check('R3 弹窗关闭（visibilitychange → hidden）：去抖还没到点也立刻写下',
    JSON.stringify(h.store.popupSearch) === '{"query":"hit","scrollTop":700,"anchorId":"h4","anchorOffset":12}', JSON.stringify(h.store.popupSearch));

  h.doc.visibilityState = 'visible';
  h.byId.btnSearchClose.click();
  await h.settle();
  userScroll(h, 300);
  h.flushTimers();
  h.doc.visibilityState = 'hidden';
  h.fireDoc('visibilitychange');
  await h.settle();
  check('R4 关闭搜索：位置随词一起清掉；站点时间线的滚动不写 popupSearch（平时的时间线照旧只记本次打开期间）',
    !('popupSearch' in h.store) && h.lastRender().opts.source === 'imdb', JSON.stringify(h.store.popupSearch));
}
{
  const h = await popupFixture({ stored: scrollStore({ popupSearch: { query: 'hit', scrollTop: 500, anchorId: 'h2', anchorOffset: 136 } }) });
  installLayout(h);
  userScroll(h, 600);   // 去抖还没到点就换词
  await submitQuery(h, 'hit 1');
  h.flushTimers();
  await h.settle();
  check('R5 换了词：从头看，popupSearch 只有新词（旧词挂着的写入不把位置写到新词头上）',
    ids(h) === 'h1' && h.fx.elements.content.scrollTop === 0
      && JSON.stringify(h.store.popupSearch) === '{"query":"hit 1"}', `${ids(h)} ${JSON.stringify(h.store.popupSearch)}`);
}
{
  // 重开弹窗时封面都还没加载：卡片只有文字高 110（加载完是 150）。上次停在 h5、卡顶在顶边之上 50（像素 900）
  const heights = Object.fromEntries(SCROLL_IDS.map(id => [id, 110]));
  let layout = null;
  const h = await popupFixture({
    stored: scrollStore({ popupSearch: { query: 'hit', scrollTop: 900, anchorId: 'h5', anchorOffset: 50 } }),
    beforeInit: hh => { layout = installLayout(hh, heights); }
  });
  const content = h.fx.elements.content;
  const timeline = h.fx.elements.containers.timeline;
  check('R6 关了弹窗再打开：首帧直接是搜索结果，并按上次顶部那张卡对齐（封面没加载、卡片偏矮时只按像素 900 会落到 h6 上）',
    h.timelineRenders() === 1 && h.lastRender().opts.source === 'search' && layout.atTop() === 'h5+50', layout.atTop());

  ['h0', 'h1', 'h2', 'h3'].forEach(id => { heights[id] = 150; });
  fire(timeline, 'load');
  fire(timeline, 'load');
  const queued = h.pendingFrames();
  const before = layout.atTop();
  h.runFrames();
  check('R7 上面的封面陆续加载、卡片变高：在容器上捕获 load，同一帧只排一次，下一帧重新对齐回 h5',
    timeline.listenerOpts.load?.[0] === true && queued === 1 && before !== 'h5+50' && layout.atTop() === 'h5+50',
    `capture=${timeline.listenerOpts.load?.[0]} queued=${queued} ${before} → ${layout.atTop()}`);

  fire(content, 'scroll');
  h.flushTimers();
  await h.settle();
  check('R8 钉住期间写下的仍是钉住的那张卡（卡片还没撑到最终高度，现量的顶部那张卡不准）',
    JSON.stringify(h.store.popupSearch) === `{"query":"hit","scrollTop":${content.scrollTop},"anchorId":"h5","anchorOffset":50}`,
    JSON.stringify(h.store.popupSearch));

  userScroll(h, 300);
  ['h4', 'h1'].forEach(id => { heights[id] = 200; });
  fire(timeline, 'load');
  check('R9 用户一动手（滚轮）就放开：之后封面加载不再把位置拉回 h5', h.pendingFrames() === 0 && h.runFrames() === 0
    && content.scrollTop === 300, `frames=${h.pendingFrames()} top=${content.scrollTop}`);
}
{
  let layout = null;
  const h = await popupFixture({
    stored: scrollStore({ popupSearch: { query: 'hit', scrollTop: 500, anchorId: 'gone', anchorOffset: 10 } }),
    beforeInit: hh => { layout = installLayout(hh); }
  });
  check('R10 上次顶部那张卡已不在结果里：按像素值恢复', h.fx.elements.content.scrollTop === 500 && layout.atTop() === 'h2+136',
    `${h.fx.elements.content.scrollTop} ${layout.atTop()}`);
}

// ============ P 组：卡片纸飞机按 webhook 配置显示（v1.8.4） ============
{
  const h = await popupFixture({ stored: baseStore() });
  check('P1 没有 larkConfig：不给卡片推送回调（纸飞机不渲染），打开时一并读 larkConfig',
    h.lastRender()?.opts.onLarkPush === undefined && h.storageGets.some(keys => keys.includes('larkConfig')), JSON.stringify(h.storageGets));
}
{
  const h = await popupFixture({ stored: baseStore({ larkConfig: { webhookUrl: '  https://x.larksuite.com/base/workflow/webhook/event/abc  ' } }) });
  check('P2 配了 http(s) 的 webhook：给推送回调', typeof h.lastRender()?.opts.onLarkPush === 'function', '');

  const before = h.timelineRenders();
  h.fireChange({ larkConfig: { newValue: { webhookUrl: 'https://x/other', botEnabled: true } } });
  check('P3 改了 larkConfig 但判定没变（换了地址、动了别的字段）：不重画', h.flushTimers() === 0 && h.timelineRenders() === before,
    `renders ${before}→${h.timelineRenders()}`);

  h.fireChange({ larkConfig: { newValue: { webhookUrl: '' } } });
  h.flushTimers();
  check('P4 设置页清空 webhook：重画一次，纸飞机收起', h.timelineRenders() === before + 1 && h.lastRender()?.opts.onLarkPush === undefined,
    `renders ${before}→${h.timelineRenders()}`);

  h.fireChange({ larkConfig: { newValue: { webhookUrl: 'ftp://not-http' } } });
  check('P5 不是 http(s) 的地址照样当没配', h.flushTimers() === 0 && h.lastRender()?.opts.onLarkPush === undefined, '');

  h.fireChange({ larkConfig: { newValue: { webhookUrl: 'http://x/y' } } });
  h.flushTimers();
  check('P6 重新填上 webhook：纸飞机回来', typeof h.lastRender()?.opts.onLarkPush === 'function', '');
}

// ---------- O 组：「搜 X」没找到（v1.8.7） ----------
{
  const notFound = fallbackUrl => ({ openPlatformPage: () => ({ success: false, notFound: true, name: 'MyDrama', title: 'Saddled with My Nemesis', reason: 'none', fallbackUrl }) });
  const run = async fallbackUrl => {
    const h = await popupFixture({ stored: { dramas: [] }, reply: notFound(fallbackUrl) });
    h.flushTimers();
    const before = h.toasts.length;   // 打开弹窗本身会弹「抓取于 …」，只看点击之后的
    await h.lastRender()?.opts.onOpenPlatform('id_tt1');
    return { ...h, toasts: h.toasts.slice(before) };
  };
  const h1 = await run('https://my-drama.com/');
  check('O1 后台给了平台页：先复制片名、再开平台页，不弹提示',
    JSON.stringify(h1.events) === JSON.stringify(['copy:Saddled with My Nemesis', 'tab:https://my-drama.com/']) && h1.toasts.length === 0,
    JSON.stringify({ events: h1.events, toasts: h1.toasts }));
  const h2 = await run(null);
  check('O2 没给平台页：不开页，只提示「没找到同名剧，已复制片名」',
    h2.tabsCreated.length === 0 && h2.toasts.some(t => t.message === 'MyDrama 上没找到同名剧，已复制片名'), JSON.stringify(h2.toasts));
  const h3 = await run('javascript:alert(1)');
  check('O3 平台页不是 http(s)：当没给，不开页', h3.tabsCreated.length === 0 && h3.toasts.length === 1, JSON.stringify({ tabs: h3.tabsCreated, toasts: h3.toasts }));
}

// ---------- Y 组：显示语言（v1.8.12） ----------
{
  const h = await popupFixture({ stored: baseStore() });
  const lang = () => h.lastRender().opts.lang;
  check('Y1 首帧默认中文：按钮显示「中」，渲染传 lang:zh，打开时一并读 popupLang',
    lang() === 'zh' && h.byId.btnLang.textContent === '中' && h.byId.btnLang.title === '当前中文'
      && h.storageGets.some(keys => keys.includes('popupLang')), JSON.stringify(h.lastRender().opts.lang));

  const before = h.timelineRenders();
  h.byId.btnLang.click();
  await h.settle();
  check('Y2 点击切到英文：按钮换成「EN」、不经去抖立即重画一次、写入 popupLang',
    lang() === 'en' && h.byId.btnLang.textContent === 'EN' && h.timelineRenders() === before + 1 && h.store.popupLang === 'en',
    JSON.stringify({ lang: lang(), renders: h.timelineRenders() - before, stored: h.store.popupLang }));

  // 设置页改订阅：popup.js 走 loadData 重读数据，此时存储里已是 en，但不能回读覆盖
  h.store.popupLang = 'zh';
  h.fireChange({ urlTags: { newValue: baseStore().urlTags } });
  await h.settle();
  check('Y3 订阅变化重读数据：显示语言不回读存储（只认首帧和按钮）', lang() === 'en' && h.byId.btnLang.textContent === 'EN', lang());

  h.byId.btnLang.click();
  await h.settle();
  check('Y4 再点一次切回中文', lang() === 'zh' && h.store.popupLang === 'zh', lang());
}
{
  const h = await popupFixture({ stored: baseStore({ popupLang: 'en' }) });
  check('Y5 关了弹窗再打开：首帧就是上次的英文，只画一次', h.timelineRenders() === 1 && h.lastRender().opts.lang === 'en'
    && h.byId.btnLang.textContent === 'EN', `${h.timelineRenders()} ${h.lastRender().opts.lang}`);
  const odd = await popupFixture({ stored: baseStore({ popupLang: 'ja' }) });
  check('Y6 存的值不认识：当中文', odd.lastRender().opts.lang === 'zh', odd.lastRender().opts.lang);
}
{
  const html = fs.readFileSync(path.join(root, 'src/popup/popup.html'), 'utf8');
  const at = needle => html.indexOf(needle);
  check('Y7 popup.html：语言按钮排在放大镜与全部翻译之间',
    at('id="btnSearch"') < at('id="btnLang"') && at('id="btnLang"') < at('id="btnTranslateAll"'), '');
  check('Y8 popup.html：genre-taxonomy.js 先于 timeline-render.js 与 drama-search.js 加载',
    at('src="../shared/genre-taxonomy.js"') > 0
      && at('src="../shared/genre-taxonomy.js"') < at('src="../shared/timeline-render.js"')
      && at('src="../shared/genre-taxonomy.js"') < at('src="../shared/drama-search.js"'), '');
}

console.log(results.map(r => `${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `   [${r.detail}]`}`).join('\n'));
const failed = results.filter(r => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
process.exit(failed ? 1 : 0);
