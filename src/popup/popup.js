/**
 * ShortScraping Popup Script
 * 渐进式加载：先显示英文卡片，翻译后更新中文
 */

(function() {
  'use strict';

  const SYNC_BASE_URL = 'http://127.0.0.1:31919';
  const SYNC_HEALTH_URL = `${SYNC_BASE_URL}/health`;
  const REMOTE_MANIFEST_URL = 'https://raw.githubusercontent.com/yljzcf/ShortScraping/master/manifest.json';

  // 状态
  let state = {
    dramas: [],
    // 未按订阅过滤的全库（v1.8.2 搜索用）：dramas 只含仍订阅的条目，搜索要连已退订的一起搜
    allDramas: [],
    // 搜索（v1.8.2）：query 是已提交的词，非空＝结果态（内容区显示搜索结果，跨弹窗开关经
    // storage 键 popupSearch 保留，用户点关闭才清）；editing＝头部输入框展开但还没提交
    search: { editing: false, query: '' },
    // 卡片显示语言（v1.8.12）：'zh' | 'en'，头部「中 / EN」按钮切换，经 storage 键 popupLang 跨弹窗开关保留
    lang: 'zh',
    urlTags: [],
    lastScrape: null,
    // 后台写的「最近一轮全部失败」{ at, failed, total, error }；有 URL 成功时后台同一次写清成 null
    lastScrapeFailure: null,
    // 后台写的「抓到 0 条」告警 { at, items: [{ url, kind }] }（v1.7.0）：抓取成功却一条都没拿到的订阅
    lastScrapeWarnings: null,
    activeSource: null,
    // 分组代表 logo 的固定项（设置页写入）：{ [group]: site|null }
    groupPins: {},
    refreshingSite: null,
    lanUrls: [],
    syncServerDir: null,
    // 本地数据已由更新版本升级为新的存储布局（dramasMeta.layout 高于本版本认识的）：后台只读停摆，
    // 状态栏提示升级（见 background.js 前向兼容护栏）
    dramasLayoutAhead: false,
    // 配了多维表格工作流 webhook 才显示卡片上的纸飞机（v1.8.4）：没配时点了只会报「未配置」，
    // 新增内容已由同步服务自动进表（v1.8.3），多数人不再需要单卡推送
    larkPushReady: false
  };

  // 与 lark.js configReadiness 同一判据（弹窗不加载 lark.js）：webhook 地址必须是 http(s)
  function larkPushReadyFrom(larkConfig) {
    return /^https?:\/\//i.test(String(larkConfig?.webhookUrl || '').trim());
  }

  // 本版本认识的 dramas 存储布局，与 background.js 的 DRAMAS_LAYOUT_SUPPORTED 同值：更新版本改用按站点
  // 分片的布局时会写 dramasMeta.layout=2，旧键 dramas 冻结不再更新，后台据此拒写、停推送与翻译
  const DRAMAS_LAYOUT_SUPPORTED = 1;
  const DRAMAS_LAYOUT_AHEAD_HINT = '数据已由更新版本升级，请升级扩展';

  function isDramasLayoutAhead(meta) {
    const layout = Number(meta?.layout);
    return Number.isFinite(layout) && layout > DRAMAS_LAYOUT_SUPPORTED;
  }

  // DOM 元素
  const elements = {};

  /**
   * 初始化
   */
  function init() {
    cacheElements();
    bindEvents();
    loadData();
    checkSyncServiceStatus();
    checkVersionStatus();
    reconcileTranslateState();

    // 监听 storage 变化，实现动态更新
    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== 'local') return;

      // 翻译按钮状态机独立分支，不触碰下面的卡片渲染逻辑
      if (changes.translateRunState) {
        handleTranslateRunStateChange(changes.translateRunState.newValue);
      }

      // 设置页改了分组固定 logo：只重画标签条，不动卡片。本页选站时 persistActiveSource
      // 也写这个键（只改 activeSource），pins 没变就不重画——setActiveCategory 已经画过一次，
      // 再画一次只是白白重建标签条（丢焦点、打断拖动）
      if (changes.siteTabPrefs) {
        const pins = (changes.siteTabPrefs.newValue || {}).pins || {};
        if (JSON.stringify(pins) !== JSON.stringify(state.groupPins)) {
          state.groupPins = pins;
          renderCategoryTabs();
        }
      }

      // 底栏「抓取于 …」：后台每存一张新卡、每收一轮都会写 lastScrape，弹窗开着也要跟上
      if (changes.lastScrape) {
        state.lastScrape = changes.lastScrape.newValue ?? null;
      }
      if (changes.lastScrapeFailure) {
        state.lastScrapeFailure = changes.lastScrapeFailure.newValue ?? null;
      }
      if (changes.lastScrapeWarnings) {
        state.lastScrapeWarnings = changes.lastScrapeWarnings.newValue ?? null;
      }

      if (changes.urlTags) {
        state.urlTags = changes.urlTags.newValue || [];
      }

      if (changes.dramasMeta) {
        state.dramasLayoutAhead = isDramasLayoutAhead(changes.dramasMeta.newValue);
      }

      // 设置页清空 / 填上工作流 webhook：纸飞机跟着收起或出现（只在判定翻转时重画）
      if (changes.larkConfig) {
        const ready = larkPushReadyFrom(changes.larkConfig.newValue);
        if (ready !== state.larkPushReady) {
          state.larkPushReady = ready;
          if (!changes.dramas && !changes.urlTags) scheduleRender();
        }
      }

      if (changes.dramas) {
        state.allDramas = changes.dramas.newValue || [];
        state.dramas = filterDramasByConfiguredUrls(state.allDramas);
      } else if (changes.urlTags) {
        loadData();
        return;
      }

      if (changes.dramas || changes.urlTags) {
        // 抓取洪峰期 storage 每保存一张卡变更一次，整树重渲染合并为 ≤1 次/秒
        scheduleRender();
      } else if (changes.lastScrape || changes.lastScrapeFailure || changes.lastScrapeWarnings || changes.dramasMeta) {
        // 只有抓取时间（收轮时单独写）或布局标记变了：刷底栏即可，不重建时间线
        updateStats();
      }
    });
  }

  /**
   * 缓存元素
   */
  function cacheElements() {
    elements.containers = {
      timeline: document.querySelector('.timeline-container')
    };

    elements.header = document.querySelector('.header');

    elements.buttons = {
      search: document.getElementById('btnSearch'),
      lang: document.getElementById('btnLang'),
      translateAll: document.getElementById('btnTranslateAll'),
      settings: document.getElementById('btnSettings'),
      goScrape: document.getElementById('btnGoScrape')
    };

    elements.states = {
      empty: document.getElementById('emptyState'),
      loading: document.getElementById('loadingState')
    };

    // 空状态的标题与说明：搜索没结果时换文案，回到站点时换回 HTML 里写的原文
    elements.emptyText = {
      title: document.getElementById('emptyTitle'),
      desc: document.getElementById('emptyDesc')
    };
    elements.emptyText.defaults = {
      title: elements.emptyText.title.textContent,
      desc: elements.emptyText.desc.textContent
    };

    elements.search = {
      input: document.getElementById('searchInput'),
      submit: document.getElementById('btnSearchSubmit'),
      cancel: document.getElementById('btnSearchCancel'),
      resultBar: document.getElementById('searchResultBar'),
      resultText: document.getElementById('searchResultText'),
      close: document.getElementById('btnSearchClose')
    };

    elements.toastBar = document.getElementById('toastBar');

    elements.syncService = {
      container: document.getElementById('syncServiceStatus'),
      text: document.getElementById('syncServiceText'),
      folderBtn: document.getElementById('btnSyncFolder'),
      startBtn: document.getElementById('btnSyncStart'),
      stopBtn: document.getElementById('btnSyncStop'),
      restartBtn: document.getElementById('btnSyncRestart')
    };

    elements.versionStatus = {
      container: document.getElementById('versionStatus'),
      text: document.getElementById('versionStatusText')
    };

    elements.stats = {
      total: document.getElementById('statsTotal'),
      status: document.getElementById('statusText'),
      alert: document.getElementById('scrapeAlert')
    };

    elements.lanShare = {
      container: document.getElementById('lanShare'),
      text: document.getElementById('lanShareText'),
      popover: document.getElementById('lanQrPopover'),
      qrCanvas: document.getElementById('lanQrCanvas'),
      qrUrl: document.getElementById('lanQrUrl')
    };

    // 标签条内容由 SiteTabs 动态渲染，这里只缓存容器
    elements.categoryTabs = document.getElementById('categoryTabs');
    elements.content = document.querySelector('.content');
  }

  /**
   * 绑定事件
   */
  /**
   * div[role="button"] 的键盘可达绑定：click + Enter/Space 键激活
   * （Space 需 preventDefault 防页面滚动）。原生 button 不需要此包装。
   * 只认焦点在容器本身：内嵌的文件夹 / 启动 / 重启 / 停止是原生按钮，它们的 keydown 冒泡上来时
   * 若在这里 preventDefault，按钮自己的键盘激活就被取消，执行成了容器的动作。
   */
  function bindActivatable(el, handler) {
    el.addEventListener('click', handler);
    el.addEventListener('keydown', (e) => {
      if (e.target !== el) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handler(e);
      }
    });
  }

  function bindEvents() {
    bindSearchEvents();
    elements.buttons.lang.addEventListener('click', toggleLang);
    elements.buttons.translateAll.addEventListener('click', translateAllData);
    elements.buttons.settings.addEventListener('click', openSettings);
    bindActivatable(elements.syncService.container, checkSyncServiceStatus);
    elements.syncService.folderBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onSyncFolderClick();
    });
    elements.syncService.startBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onSyncStartClick();
    });
    elements.syncService.stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onSyncStopClick();
    });
    elements.syncService.restartBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onSyncRestartClick();
    });
    // 箭头包装防 click 事件对象误入参数位；手动重检永远绕过缓存
    bindActivatable(elements.versionStatus.container, () => checkVersionStatus({ force: true }));
    // 点底栏「局域网」开合二维码浮层；浮层里点地址复制（v1.8.0 前是点区块复制、另有一枚二维码按钮）
    bindActivatable(elements.lanShare.container, onLanShareClick);
    elements.lanShare.qrUrl.addEventListener('click', (e) => {
      e.stopPropagation();
      onLanUrlClick();
    });
    // 抓取异常的警告图标：再弹一次「抓取于 …」提示（明细在它的悬停 title 里）
    elements.stats.alert.addEventListener('click', (e) => {
      e.stopPropagation();
      showLastUpdateToast();
    });
    // 点浮层与局域网区块之外的任意位置关闭二维码
    document.addEventListener('click', (e) => {
      const { popover, container } = elements.lanShare;
      if (!popover.classList.contains('hidden') &&
          !popover.contains(e.target) &&
          !container.contains(e.target)) {
        popover.classList.add('hidden');
      }
    });
    // Esc 关闭二维码浮层并把焦点归还底栏「局域网」
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const { popover, container } = elements.lanShare;
      if (!popover.classList.contains('hidden')) {
        popover.classList.add('hidden');
        container.focus();
      }
    });

    elements.buttons.goScrape.addEventListener('click', async () => {
      // 按域名归类挑当前站点的订阅页，与图标栏 getSubscribedSites 同一标准（siteOfUrl）。
      // 此前按 host 子串挑：DramaBox 只订了 dramaboxdb.com 时 'dramabox.com' 子串不中，
      // 回退到 urls[0] 打开了别的站。找不到就去设置页，不再随手开一条别站的订阅
      const target = state.activeSource
        ? getConfiguredScrapeUrls().find(u => siteOfUrl(u) === state.activeSource)
        : null;
      if (target) {
        // IMDb 订阅 URL 不带日期（v1.7.0），打开时同样补上滚动窗口：看到的就是后台实际抓的那一页
        let scheduleConfig;
        try {
          ({ scheduleConfig } = await chrome.storage.local.get('scheduleConfig'));
        } catch (e) {
          // 读不到就按默认天数
        }
        chrome.tabs.create({ url: SubscriptionConfig.withReleaseWindow(target, ScheduleConfig.normalizeConfig(scheduleConfig).imdbWindowDays) });
        return;
      }

      openSettings();
    });
  }

  /**
   * 带超时的 fetch + 读 JSON：期限连正文一起算，超时即 abort。正文不是 JSON 时 body 为 null。
   * 弹窗里所有对外请求（同步服务 /health 与控制接口、GitHub 远端版本）都走这一份。
   */
  async function fetchJsonWithTimeout(url, options, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { ...options, signal: controller.signal });
      const body = await response.json().catch(() => null);
      return { response, body };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 检查本地 CSV 同步服务状态（状态栏与局域网区块一起刷新）。
   */
  async function checkSyncServiceStatus() {
    updateSyncServiceStatus('checking');

    const result = await fetchSyncHealth(1500);
    const ok = Boolean(result?.ok);
    // 服务在跑、却找不到 config/tag.json（v1.7.0）：推送会被 409 TAG_CONFIG_MISSING 拒绝（服务端不再按零订阅
    // 清空时间线），状态栏改黄色提示，也不再发注定被拒的补喂
    const tagConfigMissing = ok && result.tagConfigMissing === true;
    updateSyncServiceStatus(!ok ? 'off' : (tagConfigMissing ? 'degraded' : 'on'));
    updateLanShare(ok ? (Array.isArray(result.lanUrls) ? result.lanUrls : []) : null);
    if (ok) {
      try {
        cacheSyncServerDir(result);
        if (tagConfigMissing) {
          if (!tagConfigMissingToasted) {
            tagConfigMissingToasted = true;
            showToast('同步服务找不到 config/tag.json，时间线暂停写入：到设置页「订阅」点一次保存即可恢复', { type: 'error', duration: 6000 });
          }
          return;
        }
        // 服务健康即请后台补喂共享快照：服务比扩展后启动时，
        // SW 启动时的预热推送已丢失，靠弹窗打开补喂（服务端同内容不广播）；
        // 后台先比对冷启动指纹，服务上已是本地这一版就不推（见 warmupCsvSyncMessage）
        chrome.runtime.sendMessage(warmupCsvSyncMessage(result)).catch(() => {});
      } catch (e) {
        // 弹窗开着时扩展被重载：chrome.* 同步抛「Extension context invalidated」，状态栏已按健康检查显示，忽略
      }
    }
  }

  /**
   * 补喂消息带上刚读到的 /health 指纹（本机块的 contentHash / csvInSync，v1.6.21 起的同步服务才有）：
   * 后台据此比对冷启动指纹，服务上已确认是本地这一版就不推（免得每开一次弹窗整表 POST 一次）。
   * 旧版服务没有 contentHash 时不带，后台照旧强推。
   */
  function warmupCsvSyncMessage(health) {
    const message = { action: 'warmupCsvSync' };
    if (typeof health?.contentHash === 'string' && health.contentHash) {
      message.contentHash = health.contentHash;
      message.csvInSync = health.csvInSync === true;
    }
    return message;
  }

  /**
   * 缓存同步服务脚本目录（/health 本机块的 serverDir）。落库后即使服务已关闭，📁 也能给出路径
   * （扩展无法感知自己的磁盘路径，只能从服务端学来）。v1.4.0 以前的服务没有 serverDir、要从 csvPath 推导，
   * 那段兼容 v1.7.0 删了：跑过任何新一点的服务的用户早已缓存了路径，真遇到也只是回落「尚未获取到路径」提示。
   */
  function cacheSyncServerDir(health) {
    const dir = (typeof health?.serverDir === 'string' && health.serverDir) ? health.serverDir : null;

    if (dir && dir !== state.syncServerDir) {
      state.syncServerDir = dir;
      chrome.storage.local.set({ syncServerDir: dir }).catch(() => {});
    }
  }

  async function getSyncServerDir() {
    if (state.syncServerDir) return state.syncServerDir;
    const { syncServerDir } = await chrome.storage.local.get('syncServerDir');
    state.syncServerDir = syncServerDir || null;
    return state.syncServerDir;
  }

  function isWindowsPlatform() {
    return /Win/i.test(navigator.platform || '');
  }

  /**
   * 触发 shortscraping:// 自定义协议（需用户注册过：Windows 运行 server/setup-launcher.bat，
   * 由 launcher.vbs 接住；macOS 运行 server/setup-autostart.command，由它生成的
   * ~/Applications/ShortScraping Launcher.app 接住）。外部协议导航不会真正离开页面：已注册时
   * Chrome 弹确认框（可勾选一律允许），未注册时静默无反应——因此配套提示条给出降级指引。
   */
  function triggerLauncherProtocol(action) {
    try {
      window.location.href = `shortscraping://${action}`;
    } catch (e) {
      console.warn('[ShortScraping] 协议触发失败:', e);
    }
  }

  /**
   * 📁：尝试经已注册协议打开 server 文件夹；同时复制路径作为全平台降级
   * （扩展无法直接开资源管理器，也无法探知协议是否已注册）。
   */
  async function onSyncFolderClick() {
    triggerLauncherProtocol('open-folder');

    const dir = await getSyncServerDir();
    if (!dir) {
      showToast('尚未获取到路径：请先启动一次同步服务（运行 npm run sync）', { type: 'error', duration: 4000 });
      return;
    }

    try {
      await copyTextToClipboard(dir);
    } catch (e) {
      // 复制失败就把路径直接给出来，别再说「路径已复制」
      showToast(`复制路径失败（${e.message}）：${dir}`, { type: 'error', duration: 6000 });
      return;
    }
    showToast(
      isWindowsPlatform()
        ? '路径已复制：未自动打开时 Win+E 粘贴，或运行 setup-launcher.bat 注册一键打开'
        : '路径已复制：未自动打开时在访达按 ⌘⇧G 粘贴，或运行 setup-autostart.command 注册一键打开',
      { duration: 4000 }
    );
  }

  /**
   * ▶ 一键启动：经协议拉起同步服务（Windows 由 launcher.vbs 运行 start-sync.bat；macOS 由
   * Launcher.app 执行 launchctl kickstart，拉起开机自启注册的后台服务），随后轮询 /health 等服务上线。
   * 未注册协议时协议触发静默无反应，轮询超时后给出降级指引。
   */
  async function onSyncStartClick() {
    const btn = elements.syncService.startBtn;
    if (btn.disabled) return;
    btn.disabled = true;

    triggerLauncherProtocol('start-sync');
    showToast('已尝试启动同步服务，正在检测…', { duration: 13000 });

    try {
      const ok = await waitForSyncServiceUp(8, 1500);
      if (ok) {
        showToast('同步服务已启动 ✓', { type: 'success' });
      } else {
        showToast(
          isWindowsPlatform()
            ? '未检测到服务：请运行 server/start-sync.bat（一键启动需先运行 setup-launcher.bat 注册）'
            : '未检测到服务：请双击 server/start-sync.command 或运行 npm run sync；想开机自启可运行一次 server/setup-autostart.command',
          { type: 'error', duration: 5000 }
        );
      }
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * ⏹ 停止：直接调服务的 /shutdown（与 npm run stop 同一接口；服务只认固定下来的本扩展来源）。
   * macOS 开机自启下这属于正常退出，launchd 不会拉回；之后用 ▶ 或 start-sync.command 再开。
   */
  async function onSyncStopClick() {
    await runSyncControl(async () => {
      await postSyncControl('/shutdown');
      const stopped = await waitForSyncService(6, 500, health => !health);
      // 判定停止时 waitForSyncService 已刷新过状态栏；没停下来才需要按实测再刷一次
      if (!stopped) await checkSyncServiceStatus();
      showToast(stopped ? '同步服务已停止' : '已发送停止请求，服务仍在响应，请稍后点状态刷新',
        { type: stopped ? 'success' : 'error' });
    }, '停止');
  }

  /**
   * 🔄 重启：调 /restart 后轮询到「进程号变了」才算成功——旧进程退出前还可能应答一两次 /health。
   * macOS 开机自启交给 launchd 拉起，其余场景由服务自行派生新实例（见 sync-server.js /restart）。
   */
  async function onSyncRestartClick() {
    await runSyncControl(async () => {
      const before = await fetchSyncHealth();
      const result = await postSyncControl('/restart');
      showToast('正在重启同步服务…', { duration: 13000 });
      const ok = await waitForSyncService(10, 1000, health => health?.ok && health.pid !== before?.pid);
      const logPath = typeof result.logPath === 'string' && result.logPath ? abbreviateHomePath(result.logPath) : '';
      if (ok) {
        // 前台窗口派生出的新实例转入后台，终端里不再有输出、关窗口也停不掉它，告诉用户日志去哪看；
        // launchd 托管时本就写这份日志，不必多说
        const viaRespawn = result.mode === 'respawn' && logPath;
        showToast(viaRespawn ? `同步服务已重启 ✓，已转入后台运行（日志：${logPath}）` : '同步服务已重启 ✓',
          { type: 'success', duration: viaRespawn ? 5000 : 3000 });
        return;
      }
      // 新实例没起来时状态栏还停在「已开启」+ 局域网链接，按实测刷新
      await checkSyncServiceStatus();
      showToast(logPath ? `重启后未检测到服务，请查看日志：${logPath}` : '重启后未检测到服务：请点状态刷新，或手动启动',
        { type: 'error', duration: logPath ? 6000 : 5000 });
    }, '重启');
  }

  /** macOS / Linux 的家目录缩成 ~，路径短一截，访达 ⌘⇧G 与终端都认。 */
  function abbreviateHomePath(p) {
    return p.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, '~');
  }

  /** 停止/重启期间两个按钮一起禁用，防连点；请求失败统一给出原因。 */
  async function runSyncControl(action, label) {
    const { stopBtn, restartBtn } = elements.syncService;
    if (stopBtn.disabled) return;
    stopBtn.disabled = restartBtn.disabled = true;
    try {
      await action();
    } catch (e) {
      showToast(`${label}失败：${e.message}`, { type: 'error', duration: 5000 });
      // 请求没发成（Failed to fetch）往往是服务早已不在，别让状态栏停在「已开启」
      await checkSyncServiceStatus();
    } finally {
      stopBtn.disabled = restartBtn.disabled = false;
    }
  }

  async function postSyncControl(route) {
    const { response, body } = await fetchJsonWithTimeout(SYNC_BASE_URL + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }, 2000);
    const result = body || {};
    if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
    return result;
  }

  /** 读一次 /health，服务不在或返回异常时为 null。状态栏检测与 🔄/⏹/▶ 的轮询共用。 */
  async function fetchSyncHealth(timeoutMs = 1200) {
    try {
      const { response, body } = await fetchJsonWithTimeout(SYNC_HEALTH_URL, { cache: 'no-store' }, timeoutMs);
      return response.ok ? body : null;
    } catch (e) {
      return null;
    }
  }

  function waitForSyncServiceUp(attempts, intervalMs) {
    return waitForSyncService(attempts, intervalMs, health => health?.ok);
  }

  /** 按间隔轮询 /health 直到 accept(health) 成立；成立时顺带刷新状态栏。 */
  async function waitForSyncService(attempts, intervalMs, accept) {
    for (let i = 0; i < attempts; i++) {
      await new Promise(r => setTimeout(r, intervalMs));
      if (accept(await fetchSyncHealth())) {
        await checkSyncServiceStatus();
        return true;
      }
    }
    return false;
  }

  /**
   * 更新底栏局域网共享区块。
   * lanUrls 为 null：同步服务未启动；空数组：服务在但无局域网地址
   * （--local-only 模式或旧版服务）；非空：展示首个地址，其余进悬停提示。
   */
  function updateLanShare(lanUrls) {
    const { container, text, popover } = elements.lanShare;
    container.classList.remove('is-on', 'is-off');
    state.lanUrls = Array.isArray(lanUrls) ? lanUrls : [];

    if (lanUrls === null) {
      container.classList.add('is-off');
      container.title = '同步服务未启动：运行 npm run sync（Windows 可双击 start-sync.bat，macOS 可双击 start-sync.command）后点击重新检测';
      text.textContent = '局域网未启动';
      popover.classList.add('hidden');
      return;
    }

    if (state.lanUrls.length === 0) {
      container.classList.add('is-off');
      container.title = '同步服务未返回局域网地址（--local-only 模式或旧版服务）；重启最新版同步服务后点击重新检测';
      text.textContent = '局域网不可用';
      popover.classList.add('hidden');
      return;
    }

    const primary = state.lanUrls[0];
    container.classList.add('is-on');
    const extra = state.lanUrls.length > 1
      ? `\n其他候选：${state.lanUrls.slice(1).join('、')}`
      : '';
    container.title = `局域网共享：点击显示二维码与地址 ${primary}${extra}`;
    text.textContent = '局域网';
  }

  /**
   * 复制文本到剪贴板。无用户激活/文档失焦时 writeText 可能既不成功也不拒绝地挂起，600ms 超时即退回隐藏输入框方案。
   * 两条路都失败时抛错（v1.7.0）：execCommand 失败不抛、只回 false，以前这里吞掉它，调用方照样提示「已复制」。
   * 与 settings.js 的同名函数逐字相同（两页没有共同载体的共享模块，unit-popup-sync-control Y4 守着不漂移）。
   */
  async function copyTextToClipboard(text) {
    try {
      await Promise.race([
        navigator.clipboard.writeText(text),
        new Promise((resolve, reject) => setTimeout(() => reject(new Error('clipboard timeout')), 600))
      ]);
    } catch (e) {
      const input = document.createElement('textarea');
      input.value = text;
      document.body.appendChild(input);
      let copied = false;
      try {
        input.select();
        copied = document.execCommand('copy');
      } finally {
        input.remove();
      }
      if (!copied) throw new Error(`浏览器拒绝写入剪贴板（${e.message}）`);
    }
  }

  /**
   * 点击底栏「局域网」：有链接则开合二维码浮层（浮层里有地址），无链接则触发重新检测。
   */
  function onLanShareClick() {
    if (state.lanUrls.length === 0) {
      checkSyncServiceStatus();
      return;
    }
    toggleLanQrPopover();
  }

  /**
   * 点浮层里的地址：复制链接。反馈写在地址本身上，1.2 秒后恢复；复制失败时错误提示里直接给出链接。
   */
  async function onLanUrlClick() {
    if (state.lanUrls.length === 0) return;
    const url = state.lanUrls[0];
    let copied = true;
    try {
      await copyTextToClipboard(url);
    } catch (e) {
      copied = false;
      showToast(`复制链接失败（${e.message}）：${url}`, { type: 'error', duration: 6000 });
    }

    elements.lanShare.qrUrl.textContent = copied ? '已复制 ✓' : '复制失败';
    setTimeout(() => {
      elements.lanShare.qrUrl.textContent = url;
    }, 1200);
  }

  function toggleLanQrPopover() {
    const { popover, qrCanvas, qrUrl } = elements.lanShare;
    if (!popover.classList.contains('hidden')) {
      popover.classList.add('hidden');
      return;
    }
    if (state.lanUrls.length === 0) return;

    const url = state.lanUrls[0];
    try {
      QrCode.drawToCanvas(qrCanvas, url, 4, 4);
      qrUrl.textContent = url;
      popover.classList.remove('hidden');
      popover.focus(); // 焦点移入 dialog，Esc 关闭时归还底栏「局域网」
    } catch (e) {
      console.error('[ShortScraping] 二维码生成失败:', e);
    }
  }

  function updateSyncServiceStatus(status) {
    const container = elements.syncService.container;
    const text = elements.syncService.text;
    const running = status === 'on' || status === 'degraded';

    container.classList.remove('is-on', 'is-off', 'is-warn');
    // ▶ 启动只在确认服务未开启时出现；⏹ 停止 / 🔄 重启只在确认已开启（含缺订阅配置）时出现
    elements.syncService.startBtn.classList.toggle('hidden', status !== 'off');
    elements.syncService.stopBtn.classList.toggle('hidden', !running);
    elements.syncService.restartBtn.classList.toggle('hidden', !running);

    if (status === 'on') {
      container.classList.add('is-on');
      container.title = '本地 CSV 同步服务已开启，点击可重新检测';
      text.textContent = '同步服务：已开启';
      return;
    }

    if (status === 'degraded') {
      container.classList.add('is-on', 'is-warn');
      container.title = '同步服务在运行，但找不到 config/tag.json：推送被拒绝（已有的 CSV 与共享页不会被清空）。'
        + '到设置页「订阅」点一次保存即可重新生成该文件，再打开弹窗就会补推；点击可重新检测';
      text.textContent = '同步服务：缺订阅配置';
      return;
    }

    if (status === 'off') {
      container.classList.add('is-off');
      container.title = '本地 CSV 同步服务未开启，请运行 npm run sync（Windows 可双击 start-sync.bat，macOS 可双击 start-sync.command）；点击可重新检测';
      text.textContent = '同步服务：已关闭';
      return;
    }

    container.title = '正在检测本地 CSV 同步服务';
    text.textContent = '同步服务：检测中';
  }

  /**
   * 检查远端（GitHub master）是否发布了新版本。
   */
  // 版本检查缓存：成功结果 6 小时内直接复用、失败 5 分钟退避（此前每次开弹窗
  // 都请求 GitHub raw）。缓存只存 remoteVersion——升级判定每次用本地版本现算，
  // 用户 git pull 重载扩展后不会被缓存里的陈旧判定误导。点击状态栏 force 绕过。
  const VERSION_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
  const VERSION_CHECK_FAIL_BACKOFF_MS = 5 * 60 * 1000;

  async function checkVersionStatus({ force = false } = {}) {
    if (!force) {
      try {
        const { versionCheck } = await chrome.storage.local.get('versionCheck');
        const now = Date.now();
        if (versionCheck?.remoteVersion && now - (versionCheck.checkedAt || 0) < VERSION_CHECK_TTL_MS) {
          const hasUpgrade = compareVersions(versionCheck.remoteVersion, getLocalVersion()) > 0;
          updateVersionStatus(hasUpgrade ? 'upgrade' : 'latest', versionCheck.remoteVersion);
          return;
        }
        if (versionCheck?.failedAt && now - versionCheck.failedAt < VERSION_CHECK_FAIL_BACKOFF_MS) {
          updateVersionStatus('fail');
          return;
        }
      } catch (e) {
        // 缓存读取失败不阻断检查，落到网络路径
      }
    }

    updateVersionStatus('checking');

    try {
      const { response, body } = await fetchJsonWithTimeout(REMOTE_MANIFEST_URL, { cache: 'no-store' }, 4000);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const remoteVersion = String(body?.version || '').trim();
      if (!remoteVersion) {
        throw new Error('远端 manifest 缺少 version');
      }

      await chrome.storage.local.set({ versionCheck: { remoteVersion, checkedAt: Date.now() } }).catch(() => {});
      const hasUpgrade = compareVersions(remoteVersion, getLocalVersion()) > 0;
      updateVersionStatus(hasUpgrade ? 'upgrade' : 'latest', remoteVersion);
    } catch (e) {
      await chrome.storage.local.set({ versionCheck: { failedAt: Date.now() } }).catch(() => {});
      updateVersionStatus('fail');
    }
  }

  function getLocalVersion() {
    return chrome.runtime.getManifest().version;
  }

  /**
   * 按点分数字段比较版本号，返回正数表示 a 比 b 新。
   */
  function compareVersions(a, b) {
    const pa = String(a).split('.').map(n => parseInt(n, 10) || 0);
    const pb = String(b).split('.').map(n => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  function updateVersionStatus(status, remoteVersion) {
    const container = elements.versionStatus.container;
    const text = elements.versionStatus.text;
    const local = getLocalVersion();

    container.classList.remove('is-latest', 'is-upgrade', 'is-fail');

    if (status === 'latest') {
      container.classList.add('is-latest');
      container.title = `当前 v${local} 已是最新（远端 v${remoteVersion}）；点击重新检查`;
      text.textContent = `v${local} · 已是最新`;
      return;
    }

    if (status === 'upgrade') {
      container.classList.add('is-upgrade');
      container.title = `远端已发布 v${remoteVersion}：git pull 更新代码后在 chrome://extensions 重载扩展；点击重新检查`;
      text.textContent = `v${local} → v${remoteVersion} 可更新`;
      return;
    }

    if (status === 'fail') {
      container.classList.add('is-fail');
      container.title = '远端版本检查失败（网络或 GitHub 不可达），点击重试';
      text.textContent = `v${local} · 检查失败`;
      return;
    }

    container.title = '正在检查远端版本';
    text.textContent = `v${local} · 检查中`;
  }

  /**
   * 加载数据
   */
  async function loadData() {
    showLoading(true);

    try {
      const result = await chrome.storage.local.get(['dramas', 'dramasMeta', 'urlTags', 'lastScrape', 'lastScrapeFailure', 'lastScrapeWarnings', 'syncServerDir', 'siteTabPrefs', 'popupSearch', 'popupLang', 'larkConfig']);

      state.dramasLayoutAhead = isDramasLayoutAhead(result.dramasMeta);
      state.urlTags = result.urlTags || [];
      state.allDramas = result.dramas || [];
      state.dramas = filterDramasByConfiguredUrls(state.allDramas);
      state.lastScrape = result.lastScrape;
      state.lastScrapeFailure = result.lastScrapeFailure || null;
      state.lastScrapeWarnings = result.lastScrapeWarnings || null;
      state.syncServerDir = result.syncServerDir || state.syncServerDir;
      state.larkPushReady = larkPushReadyFrom(result.larkConfig);

      // 上次看的站点与分组固定项；首帧之后 activeSource 只由用户操作改写
      const prefs = result.siteTabPrefs || {};
      state.groupPins = prefs.pins || {};
      if (state.activeSource === null) state.activeSource = prefs.activeSource || null;

      // 上次没关的搜索：首帧就直接是结果态，不先闪一下站点页
      if (!searchRestored) {
        searchRestored = true;
        restoreSearch(result.popupSearch);
      }
      // 显示语言同样只在首帧读一次，之后只由按钮改（订阅变化重读数据时不回读，免得盖掉刚点的）
      if (!langRestored) {
        langRestored = true;
        state.lang = TimelineRender.normalizeLang(result.popupLang);
        syncLangButton();
      }

      renderNow(); // 弹窗打开首帧不经去抖
      // 「抓取于 …」只在打开弹窗时弹一下；订阅变化重读数据（也走这里）与之后的 storage 变化都不再弹
      if (!lastUpdateToasted) {
        lastUpdateToasted = true;
        showLastUpdateToast();
      }
    } catch (e) {
      console.error('[ShortScraping] 加载数据失败:', e);
    } finally {
      showLoading(false);
    }
  }

  /**
   * 状态栏下方的临时提示条。重复调用清旧计时器换新文案（last-write-wins）。
   */
  let toastTimer = null;
  // 「缺订阅配置」提示每次打开弹窗只弹一次（状态栏重新检测不再重复弹）
  let tagConfigMissingToasted = false;
  // 「抓取于 …」提示每次打开弹窗只弹一次（loadData 首帧之后）
  let lastUpdateToasted = false;

  function showToast(message, { type = 'info', duration = 3000 } = {}) {
    const bar = elements.toastBar;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }

    bar.textContent = message;
    bar.classList.remove('hidden', 'is-info', 'is-success', 'is-error', 'is-warning');
    bar.classList.add(`is-${type}`);

    toastTimer = setTimeout(() => {
      toastTimer = null;
      bar.classList.add('hidden');
    }, duration);
  }

  /**
   * 把单站点抓取 summary 转成提示条文案。
   */
  function toastScrapeSummary(summary) {
    const results = summary?.results || [];
    const failedCount = results.filter(r => !r.success).length;
    // 抓取成功却一条都没拿到的订阅（页面跳转 / 站点改版，v1.7.0）：以前也报「无新增内容」
    const warnedCount = results.filter(r => r.success && r.warning).length;
    const newCount = summary?.totalNewCount || 0;

    if (results.length > 0 && failedCount === results.length) {
      const reason = results[0]?.error || '未知错误';
      showToast(`刷新失败：${reason}`, { type: 'error' });
      return;
    }

    if (failedCount > 0) {
      const warned = warnedCount > 0 ? `，${warnedCount} 个订阅抓到 0 条` : '';
      showToast(`本次刷新新增 ${newCount} 条，${failedCount} 个来源失败${warned}`, { type: newCount > 0 ? 'success' : 'error' });
      return;
    }

    if (warnedCount > 0) {
      // 全是被拦截（v1.7.4）就直说，免得用户去查站点是不是改版了
      const allBlocked = results.every(r => !r.success || !r.warning || r.warning === 'blocked');
      const reason = allBlocked ? '站点拒绝访问，多为网络 / 地区拦截' : '可能站点改版或页面未加载完整';
      const warned = `${warnedCount} 个订阅抓到 0 条（${reason}）`;
      showToast(newCount > 0 ? `本次刷新新增 ${newCount} 条；${warned}` : warned, { type: 'warning', duration: 5000 });
      return;
    }

    showToast(
      newCount > 0 ? `本次刷新新增 ${newCount} 条内容` : '本次刷新无新增内容',
      { type: newCount > 0 ? 'success' : 'info' }
    );
  }

  /**
   * 再次点击已激活的站点标签：只抓取该站点的订阅 URL。
   * 转圈状态记在 state 里由标签条渲染读取——抓取期间卡片陆续入库会重建整条
   * 标签栏，直接给 DOM 节点加 class 会被下一次重建抹掉。
   * 定时全量抓取在跑（或排着）且还没抓到该站时，后台不再重复排队，直接回 merged:true：
   * 该站会在那一轮里更新、卡片经 onChanged 陆续出现，这里立刻停转圈并告知，不等整轮跑完。
   */
  async function refreshActiveSource(site) {
    const source = site || state.activeSource;
    if (!source) return;
    if (state.refreshingSite) {
      // 一次只刷一个站：此前静默吞掉，用户以为点了没反应
      const name = SiteRegistry.SOURCE_NAMES[state.refreshingSite] || state.refreshingSite;
      showToast(`正在刷新 ${name}，请稍候`, { type: 'info' });
      return;
    }

    state.refreshingSite = source;
    renderCategoryTabs();

    try {
      console.log(`[ShortScraping] 手动触发站点抓取: ${source}`);
      const response = await chrome.runtime.sendMessage({ action: 'triggerScrape', site: source });

      if (!response?.success) {
        throw new Error(response?.error || '后台抓取失败');
      }

      if (response.merged) {
        // 并入进行中的全量轮：没有本次新增条数可报，finally 里立即停转圈
        showToast('全量抓取进行中，该站点会在本轮内更新，新卡片会自动出现', { type: 'info', duration: 4000 });
        return;
      }

      console.log('[ShortScraping] 站点抓取完成:', response.summary);
      await loadData();
      toastScrapeSummary(response.summary);
    } catch (e) {
      console.error('[ShortScraping] 站点刷新失败:', e);
      showToast(`刷新失败：${e.message}`, { type: 'error' });
    } finally {
      state.refreshingSite = null;
      renderCategoryTabs();
    }
  }

  /**
   * 全部翻译按钮状态机。任务跑在后台 SW（弹窗关闭也继续），按钮不再依赖
   * 可能挂几十分钟的 sendMessage 往返，而是由 SW 持久化的 translateRunState
   * 驱动：点击只做触发与传输错误反馈，进度/终态经 storage.onChanged 到达，
   * 弹窗重开时经 getTranslateState 对账（后台在翻则恢复转圈）。
   */
  // 按钮瞬态图标（v1.8.0 起是 shared/icons.js 的线条图标，取代 ⏳ / ✅ / ❌）：
  // 全部翻译、单卡翻译、推送飞书三处共用；转圈与红绿配色在 css 里（.icon-loader / .icon-check / .icon-x）
  const BUTTON_BUSY_ICON = Icons.svg('loader');
  const BUTTON_DONE_ICON = Icons.svg('check');
  const BUTTON_FAILED_ICON = Icons.svg('x');

  const translateUi = {
    manualPending: false,  // 本弹窗发起过手动翻译，终态时显示成功 / 失败图标反馈
    sawRunning: false,     // 本弹窗见过 running:true，终态需 1.5s 宽限吸收轮间隙
    graceTimer: null,
    terminalTimer: null
  };

  function clearTranslateTimers() {
    if (translateUi.graceTimer) {
      clearTimeout(translateUi.graceTimer);
      translateUi.graceTimer = null;
    }
    if (translateUi.terminalTimer) {
      clearTimeout(translateUi.terminalTimer);
      translateUi.terminalTimer = null;
    }
  }

  function setTranslateBusy(state) {
    const btn = elements.buttons.translateAll;
    btn.disabled = true;
    btn.innerHTML = BUTTON_BUSY_ICON;
    btn.title = typeof state?.processedCount === 'number'
      ? `翻译中：已处理 ${state.processedCount}/${state.pendingCount}，成功 ${state.translatedCount}`
      : '翻译中…';
  }

  function resetTranslateButton() {
    const btn = elements.buttons.translateAll;
    btn.innerHTML = Icons.svg('language');
    btn.disabled = false;
    btn.title = '全部翻译：检查所有待翻译条目并开始翻译';
  }

  /**
   * 弹窗打开时向 SW 对账一次（顺带唤醒 SW，触发其孤儿状态清理）。
   * 只对「正在翻译」起反应；陈旧终态忽略，不补显示结果。
   */
  async function reconcileTranslateState() {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'getTranslateState' });
      if (response?.running) {
        translateUi.sawRunning = true;
        setTranslateBusy(response.state);
      }
    } catch (e) {
      // SW 不可达的罕见情况：保持默认空闲态
    }
  }

  /**
   * translateRunState 变化驱动按钮。抓取后翻译线轮与轮之间有 1s 间隙
   * （running false→true 翻转），见过 running 的终态延迟 1.5s 生效吸收之；
   * 手动空轮从未 running，立即反馈「没有待翻译条目」。
   */
  function handleTranslateRunStateChange(state) {
    if (!state) return;

    if (state.running) {
      clearTranslateTimers();
      translateUi.sawRunning = true;
      setTranslateBusy(state);
      return;
    }

    clearTranslateTimers();
    if (translateUi.sawRunning) {
      translateUi.graceTimer = setTimeout(() => {
        translateUi.graceTimer = null;
        showTranslateTerminal(state);
      }, 1500);
    } else {
      showTranslateTerminal(state);
    }
  }

  function showTranslateTerminal(state) {
    translateUi.sawRunning = false;

    if (!translateUi.manualPending) {
      // 旁观的定时/抓取后翻译轮结束：静默复位，不抢反馈
      resetTranslateButton();
      return;
    }

    translateUi.manualPending = false;
    const btn = elements.buttons.translateAll;
    const summary = state.summary || {};

    if (summary.error) {
      btn.innerHTML = BUTTON_FAILED_ICON;
      btn.title = `全部翻译失败：${summary.error}，可点击重试`;
    } else if ((summary.pendingCount || 0) === 0) {
      btn.innerHTML = BUTTON_DONE_ICON;
      btn.title = '全部翻译：当前没有待翻译条目';
    } else {
      btn.innerHTML = BUTTON_DONE_ICON;
      btn.title = `全部翻译：本轮检查到 ${summary.pendingCount} 条待翻译，成功翻译 ${summary.translatedCount || 0} 条`;
    }

    translateUi.terminalTimer = setTimeout(() => {
      translateUi.terminalTimer = null;
      resetTranslateButton();
    }, 2000);
  }

  async function translateAllData() {
    translateUi.manualPending = true;
    clearTranslateTimers();
    setTranslateBusy(null);

    try {
      console.log('[ShortScraping] 手动触发全部翻译');
      const response = await chrome.runtime.sendMessage({ action: 'triggerTranslate' });

      if (!response?.success) {
        throw new Error(response?.error || '后台翻译失败');
      }
      // 立即 ack；进度与终态由 handleTranslateRunStateChange 驱动
    } catch (e) {
      console.error('[ShortScraping] 全部翻译失败:', e);
      translateUi.manualPending = false;
      const btn = elements.buttons.translateAll;
      btn.innerHTML = BUTTON_FAILED_ICON;
      btn.title = `全部翻译失败：${e.message}，可点击重试`;
      translateUi.terminalTimer = setTimeout(() => {
        translateUi.terminalTimer = null;
        resetTranslateButton();
      }, 2000);
    }
  }

  /**
   * 打开设置
   */
  function openSettings() {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/settings/settings.html') });
  }

  /**
   * 推送单张卡片到飞书（后台经多维表格工作流 webhook 投递）。
   * storage.onChanged 的全量重渲染会把按钮重建成未禁用态，仅 btn.disabled
   * 挡不住重复点击，larkInFlight 按 dramaId 兜底；终态回写按 data-id 重新
   * 查找节点，避免写到重渲染后已脱离 DOM 的旧节点。
   */
  const larkInFlight = new Set();
  const LARK_BUTTON_ICON = Icons.svg('send');

  /**
   * 卡片操作按钮（翻译 / Lark）的瞬态：转圈进行中、成功 / 失败图标终态 2 秒窗口。写入按 selector +
   * data-id 重查当前节点（找不到才退回传入的旧节点），并记进 cardButtonStates——
   * storage.onChanged 的全量重渲染会把按钮重建成默认态，而翻译成功本身就会触发一次
   * 重渲染（落库 → onChanged），不重贴的话成功图标只闪几十毫秒（2026-09-17 真机实测）。
   * renderTimeline 重建卡片后调 reapplyCardButtonStates 按记录重贴；复原默认态时忘掉。
   */
  const cardButtonStates = new Map();   // `${selector}|${dramaId}` → { selector, dramaId, html, disabled }

  function applyCardButtonState(selector, dramaId, fallbackBtn, html, disabled) {
    const btn = Array.from(elements.containers.timeline.querySelectorAll(selector))
      .find(node => node.dataset.id === dramaId) || fallbackBtn;
    if (!btn) return;
    btn.innerHTML = html;
    btn.disabled = disabled;
  }

  function setCardButtonState(selector, dramaId, fallbackBtn, html, disabled) {
    cardButtonStates.set(`${selector}|${dramaId}`, { selector, dramaId, html, disabled });
    applyCardButtonState(selector, dramaId, fallbackBtn, html, disabled);
  }

  function resetCardButtonState(selector, dramaId, fallbackBtn, defaultHtml) {
    cardButtonStates.delete(`${selector}|${dramaId}`);
    applyCardButtonState(selector, dramaId, fallbackBtn, defaultHtml, false);
  }

  function reapplyCardButtonStates() {
    for (const { selector, dramaId, html, disabled } of cardButtonStates.values()) {
      applyCardButtonState(selector, dramaId, null, html, disabled);
    }
  }

  function setLarkButtonState(dramaId, fallbackBtn, html, disabled) {
    setCardButtonState('.btn-lark', dramaId, fallbackBtn, html, disabled);
  }

  function resetLarkButtonState(dramaId, fallbackBtn) {
    resetCardButtonState('.btn-lark', dramaId, fallbackBtn, LARK_BUTTON_ICON);
  }

  async function pushCardToLark(dramaId, btn) {
    if (larkInFlight.has(dramaId)) {
      showToast('该卡片正在推送中', { type: 'info' });
      return;
    }

    larkInFlight.add(dramaId);
    setLarkButtonState(dramaId, btn, BUTTON_BUSY_ICON, true);

    try {
      const response = await chrome.runtime.sendMessage({ action: 'larkPush', dramaId });

      if (response?.notConfigured) {
        showToast('Lark 推送未配置，已打开设置页', { type: 'info' });
        resetLarkButtonState(dramaId, btn);
        openSettings();
        return;
      }

      if (!response?.success) {
        throw new Error(response?.error || '后台推送失败');
      }

      showToast('已推送到飞书工作流', { type: 'success' });
      setLarkButtonState(dramaId, btn, BUTTON_DONE_ICON, true);
    } catch (e) {
      console.error('[ShortScraping] Lark 推送失败:', e);
      showToast(`Lark 推送失败：${e.message}`, { type: 'error', duration: 5000 });
      setLarkButtonState(dramaId, btn, BUTTON_FAILED_ICON, true);
    } finally {
      larkInFlight.delete(dramaId);
    }

    // 成功 / 失败图标展示 2 秒后复原；期间若同卡又发起新推送，交给新流程接管
    setTimeout(() => {
      if (!larkInFlight.has(dramaId)) {
        resetLarkButtonState(dramaId, btn);
      }
    }, 2000);
  }

  /**
   * IMDb 卡封面菜单「搜 X」（v1.7.3）：查找与开标签页都在后台（openPlatformPage）——弹窗一失焦就关，
   * 自己开页或等结果都靠不住。菜单项的「⏳」与收起由渲染模块管（它等这里返回的 promise）。
   * 没找到只会发生在网页端没有搜索页的 MyDrama / Shortical / NetShort：复制片名，再开后台给的平台页
   * （fallbackUrl，v1.8.7），到站内或 App 粘贴就能搜；开页弹窗随之关闭，所以先复制后开页。拿不到
   * 平台页（片名为空）只提示。同一张卡查找期间再点，等同一次结果、不重复发消息。
   */
  const platformSearchInFlight = new Map();   // dramaId → promise

  function searchOnPlatform(dramaId) {
    if (platformSearchInFlight.has(dramaId)) return platformSearchInFlight.get(dramaId);
    const run = (async () => {
      try {
        const response = await chrome.runtime.sendMessage({ action: 'openPlatformPage', dramaId });
        if (response?.notFound) {
          const name = response.name || '平台';
          const what = response.reason === 'ambiguous' ? `${name} 上有多部同名剧`
            : response.reason === 'error' ? `${name} 暂时查不了（网络或站点异常）`
              : `${name} 上没找到同名剧`;
          let copied = false;
          if (response.title) {
            try {
              await copyTextToClipboard(response.title);
              copied = true;
            } catch (e) {
              // 复制失败不影响提示：片名直接写进提示里
            }
          }
          const fallbackUrl = typeof response.fallbackUrl === 'string' && /^https?:\/\//i.test(response.fallbackUrl)
            ? response.fallbackUrl : null;
          if (fallbackUrl) {
            await chrome.tabs.create({ url: fallbackUrl });
            return;
          }
          const tail = copied ? '，已复制片名' : (response.title ? `（片名：${response.title}）` : '');
          showToast(`${what}${tail}`, { type: 'info', duration: 4000 });
          return;
        }
        if (!response?.success) throw new Error(response?.error || '后台无响应');
        // 成功：标签页已由后台打开（弹窗通常随之关闭）
      } catch (e) {
        console.error('[ShortScraping] 搜平台失败:', e);
        showToast(`搜平台失败：${e.message}`, { type: 'error', duration: 5000 });
      }
    })().finally(() => platformSearchInFlight.delete(dramaId));
    platformSearchInFlight.set(dramaId, run);
    return run;
  }

  /**
   * 翻译单张卡片：只发 translateSingle 消息，翻译请求与落库都在后台完成——弹窗一关
   * 页面即销毁，页内发起的 fetch 会被掐断，与 Lark 推送走后台同理。防重与终态回写
   * 与 pushCardToLark 同款：translateInFlight 按 dramaId 兜底（瞬态重贴之外的第二道
   * 防线），终态经 setCardButtonState 按 data-id 重查节点。成功不弹 toast（卡片经
   * onChanged 自会刷新）；只翻出一半时后台保持待翻译等下轮补齐，要提示用户这不是失败。
   */
  const translateInFlight = new Set();
  const TRANSLATE_BUTTON_ICON = Icons.svg('language');

  async function translateSingleCard(dramaId, btn) {
    if (translateInFlight.has(dramaId)) {
      showToast('该卡片正在翻译中', { type: 'info' });
      return;
    }

    translateInFlight.add(dramaId);
    setCardButtonState('.btn-translate', dramaId, btn, BUTTON_BUSY_ICON, true);

    try {
      const response = await chrome.runtime.sendMessage({ action: 'translateSingle', dramaId });
      if (!response?.success) {
        throw new Error(response?.error || '后台翻译失败');
      }

      setCardButtonState('.btn-translate', dramaId, btn, BUTTON_DONE_ICON, true);
      if (response.complete === false) {
        showToast('只翻出一部分，已保存；剩余部分留待下轮自动补齐', { type: 'info', duration: 4000 });
      }
    } catch (e) {
      console.error('[ShortScraping] 翻译失败:', e);
      showToast(`翻译失败：${e.message}`, { type: 'error', duration: 5000 });
      setCardButtonState('.btn-translate', dramaId, btn, BUTTON_FAILED_ICON, true);
    } finally {
      translateInFlight.delete(dramaId);
    }

    // 成功 / 失败图标展示 2 秒后复原；期间若同卡又发起新翻译，交给新流程接管
    setTimeout(() => {
      if (!translateInFlight.has(dramaId)) {
        resetCardButtonState('.btn-translate', dramaId, btn, TRANSLATE_BUTTON_ICON);
      }
    }, 2000);
  }

  /**
   * 渲染时间线：站点筛选与空状态切换归弹窗管，分组/卡片渲染走共享模块
   * TimelineRender（src/shared/timeline-render.js，与局域网共享页共用同一份文件）。
   */
  function getVisibleDramas() {
    if (isSearchActive()) return DramaSearch.searchDramas(state.allDramas, state.search.query);
    if (!state.activeSource) return [];
    return state.dramas.filter(d => TimelineRender.dramaSource(d) === state.activeSource);
  }

  /**
   * 按域名判断订阅 URL 所属站点。规则单一真源在 src/shared/site-registry.js。
   */
  function siteOfUrl(url) {
    return SiteRegistry.siteOfUrl(url);
  }

  /**
   * 用户实际订阅了哪些站点（按域名归类订阅 URL）。图标栏据此显隐：
   * 只显示订阅集合内的站点，未订阅站点不出现空图标。
   */
  function getSubscribedSites() {
    const set = new Set();
    (state.urlTags || []).forEach(item => {
      const site = siteOfUrl(item.urlPattern || item.url);
      if (site) set.add(site);
    });
    return set;
  }

  /**
   * 折叠标签条的输入参数。展开的组由 activeSource 推导（SiteTabs 的核心不变量），
   * 所以这里不传也不存 expandedGroup。
   */
  function siteTabsInput() {
    return {
      visibleSites: getSubscribedSites(),
      activeSource: state.activeSource,
      pins: state.groupPins,
      // 代表 logo 的「最近有更新」口径：各站点条目 scrapedAt 的最大值
      latestBySite: SiteTabs.latestUpdateBySite(state.dramas)
    };
  }

  /**
   * 重画标签条。SiteTabs 会顺带把失效的 activeSource（站点已退订等）
   * 归正到默认短剧组的代表站点，这里把归正结果写回 state。
   */
  function renderCategoryTabs() {
    const layout = SiteTabs.resolveLayout(siteTabsInput());
    state.activeSource = layout.activeSource;

    SiteTabs.render(elements.categoryTabs, layout, {
      assetsBase: '../../assets/icons',
      onSelectSite: setActiveCategory,
      onExpandGroup: (group, representative) => setActiveCategory(representative),
      onRefreshSite: refreshActiveSource,
      refreshingSite: state.refreshingSite
    });
    return layout;
  }

  function setActiveCategory(source) {
    if (!TimelineRender.CATEGORY_SOURCES.includes(source) || source === state.activeSource) return;
    state.activeSource = source;
    persistActiveSource(source);
    renderNow(); // 手动切站点即时反馈，不经去抖（内部会重画标签条）
  }

  /**
   * 跨弹窗开关记住上次看的站点（展开组由它推导，故只存这一个字段，
   * 不会出现「展开组」与「活动站点」互相矛盾的状态）。与设置页的分组
   * 固定项共用 siteTabPrefs 键，读改写保住对方的字段。
   */
  async function persistActiveSource(source) {
    try {
      const result = await chrome.storage.local.get(['siteTabPrefs']);
      const prefs = result.siteTabPrefs || {};
      if (prefs.activeSource === source) return;
      await chrome.storage.local.set({
        siteTabPrefs: Object.assign({}, prefs, { activeSource: source })
      });
    } catch (e) {
      // 存储失败只影响下次打开的落点，不打断当前浏览
      console.warn('[ShortScraping] 记忆活动站点失败:', e);
    }
  }

  // —— 每个站点各自的滚动位置（弹窗本次打开期间有效）。滚动容器是 main.content；
  // 时间线每次重渲染都整树重建，不记的话后台抓取一来就把正在看的位置弹回顶部。
  // 搜索结果的位置另外随搜索词写进 popupSearch，关了弹窗再打开也回得去（v1.8.22，见搜索段）——
  const scrollBySource = new Map();
  // 当前 DOM 里渲染的是哪个站点（搜索结果态记作 SEARCH_SCROLL_KEY）。切站时 state.activeSource 先于渲染改掉，
  // 存位置必须认这个「已渲染」的站点，否则会把上一站的位置记到新站头上
  let renderedSource = null;

  /** 当前该显示哪一页的滚动位置：搜索结果态共用一个键，否则按站点。 */
  function currentViewKey() {
    return isSearchActive() ? SEARCH_SCROLL_KEY : state.activeSource;
  }

  function rememberScroll() {
    if (renderedSource && elements.content) {
      scrollBySource.set(renderedSource, elements.content.scrollTop);
    }
  }

  function restoreScroll() {
    if (!elements.content) return;
    // 内容变短时浏览器会自动夹取，无需自行 clamp
    const key = currentViewKey();
    elements.content.scrollTop = key ? (scrollBySource.get(key) || 0) : 0;
    renderedSource = key;
    // 重开弹窗的首帧：按上次顶部那张卡对齐（只用一次）；钉住期间的重渲染同样重新对齐
    if (pendingSearchAnchor) {
      if (key === SEARCH_SCROLL_KEY) searchAnchorPin = pendingSearchAnchor;
      pendingSearchAnchor = null;
    }
    if (key === SEARCH_SCROLL_KEY) alignToSearchAnchor();
  }

  // —— onChanged 渲染去抖：trailing 250ms 合并变更风暴；首个挂起变更起算 1s
  // 强制渲染上限，保住抓取过程中「卡片渐进出现」的产品可见性 ——
  const RENDER_DEBOUNCE_MS = 250;
  const RENDER_MAX_DELAY_MS = 1000;
  let renderDebounceTimer = null;
  let renderFirstPendingAt = null;

  function scheduleRender() {
    const now = Date.now();
    if (renderFirstPendingAt === null) renderFirstPendingAt = now;
    if (renderDebounceTimer) {
      // 达到强制上限：让已挂起的定时器到点执行，不再顺延
      if (now - renderFirstPendingAt >= RENDER_MAX_DELAY_MS) return;
      clearTimeout(renderDebounceTimer);
    }
    renderDebounceTimer = setTimeout(() => {
      renderDebounceTimer = null;
      renderFirstPendingAt = null;
      renderTimeline();
      updateStats();
    }, RENDER_DEBOUNCE_MS);
  }

  /** 立即渲染（首帧/手动切换用），并吸收所有挂起的去抖变更。 */
  function renderNow() {
    if (renderDebounceTimer) {
      clearTimeout(renderDebounceTimer);
      renderDebounceTimer = null;
    }
    renderFirstPendingAt = null;
    renderTimeline();
    updateStats();
  }

  function renderTimeline() {
    // 整树重建会丢滚动位置，重建前后自存自取（同站点重渲染也保住位置）
    rememberScroll();
    // 活动站点必须落在已订阅集合内；为空或已退订由 SiteTabs 在此归正（可能为 null）
    renderCategoryTabs();

    // 搜索结果跨站混排：source 记作 'search'，不套任何站点专属版式（Steam 双列等）
    const searching = isSearchActive();
    const visible = getVisibleDramas();
    const hasData = TimelineRender.renderTimeline(elements.containers.timeline, visible, {
      source: searching ? 'search' : (state.activeSource || 'imdb'),
      readOnly: false,
      lang: state.lang,
      ...searchRenderOptions(),
      assetsBase: '../../assets/icons',
      onTranslate: translateSingleCard,
      // 不传回调＝卡片不渲染纸飞机（timeline-render 的双闸门）
      onLarkPush: state.larkPushReady ? pushCardToLark : undefined,
      onOpenPlatform: searchOnPlatform,
      onOpenUrl: (url) => chrome.tabs.create({ url })
    });
    // 整树重建把按钮全部重建成默认态，把进行中 / 终态的瞬态按 data-id 贴回去
    reapplyCardButtonStates();
    renderSearchChrome(visible.length);
    elements.states.empty.classList.toggle('hidden', hasData);
    restoreScroll();
  }

  // —— 显示语言（v1.8.12）：头部「中 / EN」切换卡片的标题、简介、内容标签只显示中文或英文，默认中文 ——
  let langRestored = false;

  function syncLangButton() {
    const label = TimelineRender.LANG_LABELS[state.lang];
    elements.buttons.lang.textContent = label.text;
    elements.buttons.lang.title = label.title;
  }

  function toggleLang() {
    state.lang = state.lang === 'zh' ? 'en' : 'zh';
    syncLangButton();
    persistLang();
    renderNow();
  }

  /** 写失败只影响下次打开，不打断当前浏览。 */
  async function persistLang() {
    try {
      await chrome.storage.local.set({ popupLang: state.lang });
    } catch (e) {
      console.warn('[ShortScraping] 保存显示语言失败:', e);
    }
  }

  // —— 搜索（v1.8.2）：头部放大镜 → 输入框顶替标签条 → 提交后内容区换成全库搜索结果。
  // 匹配判据在 shared/drama-search.js；结果沿用时间线卡片，按钮照常可用 ——
  const SEARCH_SCROLL_KEY = '__search__';
  const SEARCH_STORAGE_KEY = 'popupSearch';
  let searchRestored = false;

  // —— 搜索结果的位置跨弹窗开关保留（v1.8.22）：scrollBySource 只活到弹窗关闭，结果态另把位置随搜索词
  // 写进 popupSearch（{ query, scrollTop, anchorId, anchorOffset }），下次打开首帧恢复。弹窗开着时
  // 照旧以 scrollBySource 为准，popupSearch 里的只是它的落盘副本。在顶部不记位置，只留 query ——
  const SEARCH_SCROLL_SAVE_MS = 150;
  let searchScrollSaveTimer = null;
  // 上次写进 popupSearch 的位置（JSON 串），同值不重写；null＝不知道（本次打开还没写过）
  let savedSearchScroll = null;
  // 重开弹窗要对齐的卡 { id, offset }：restoreSearch 读出，首帧 restoreScroll 转成 searchAnchorPin
  let pendingSearchAnchor = null;
  // 钉住的卡：封面陆续加载、上面的卡变高时重新对齐到它，用户一动手（滚轮、触摸、按下、按键）就放开
  let searchAnchorPin = null;
  let searchAnchorFrame = null;

  function isSearchActive() {
    return Boolean(state.search.query);
  }

  function bindSearchEvents() {
    const { input, submit, cancel, close } = elements.search;
    elements.content.addEventListener('scroll', onContentScroll, { passive: true });
    ['wheel', 'touchstart', 'pointerdown'].forEach(type =>
      elements.content.addEventListener(type, releaseSearchAnchor, { passive: true }));
    document.addEventListener('keydown', releaseSearchAnchor);
    // 封面 load 不冒泡，在容器上捕获。捕获先于封面自己的 load 回调（timeline-render 在那里按海报高重排卡片），
    // 所以等到下一帧、这一批回调都跑完再对齐
    elements.containers.timeline.addEventListener('load', scheduleSearchAnchorAlign, true);
    // 弹窗关闭时把滚动停下还没到点写的位置立刻写下
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') saveSearchScroll();
    });
    elements.buttons.search.addEventListener('click', openSearchEditor);
    submit.addEventListener('click', submitSearch);
    cancel.addEventListener('click', cancelSearch);
    close.addEventListener('click', closeSearch);
    input.addEventListener('keydown', (e) => {
      // 中文输入法选字时的回车属于输入法，不是提交
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        submitSearch();
      } else if (e.key === 'Escape') {
        // type=search 的 Esc 默认清空输入框，这里接管成「取消」
        e.preventDefault();
        cancelSearch();
      }
    });
    // 还没搜过、输入框是空的就点到别处：当作取消，标签条回来
    input.addEventListener('blur', () => {
      if (state.search.editing && !isSearchActive() && !input.value.trim()) cancelSearch();
    });
  }

  /** 头部形态：编辑中或结果态时搜索条顶替标签条（CSS 按 .header.is-searching 切换）。 */
  function syncSearchHeader() {
    elements.header.classList.toggle('is-searching', state.search.editing || isSearchActive());
  }

  function openSearchEditor() {
    state.search.editing = true;
    elements.search.input.value = state.search.query;
    syncSearchHeader();
    elements.search.input.focus();
  }

  function submitSearch() {
    const query = String(elements.search.input.value || '').trim();
    if (!query) {
      // 清空了再按搜索＝不搜了
      if (isSearchActive()) closeSearch();
      else cancelSearch();
      return;
    }
    state.search.editing = false;
    if (query !== state.search.query) {
      state.search.query = query;
      forgetSearchScroll(); // 换了词从头看
      persistSearch(query);
    }
    elements.search.input.value = query;
    syncSearchHeader();
    renderNow();
  }

  /**
   * 取消（× / Esc）：
   * - 还没搜过：收起输入框，标签条回来；
   * - 结果态下改了一半的词：先退回当前词，结果不动（再按一次才关闭搜索）；
   * - 结果态、词没改：关闭搜索。
   */
  function cancelSearch() {
    const { input } = elements.search;
    if (isSearchActive()) {
      if (String(input.value || '').trim() !== state.search.query) {
        input.value = state.search.query;
        state.search.editing = false;
        return;
      }
      closeSearch();
      return;
    }
    state.search.editing = false;
    input.value = '';
    syncSearchHeader();
  }

  /** 关闭搜索：清掉保留的词，回到当前站点的时间线。 */
  function closeSearch() {
    state.search.query = '';
    state.search.editing = false;
    elements.search.input.value = '';
    forgetSearchScroll();
    persistSearch('');
    syncSearchHeader();
    renderNow();
  }

  /**
   * 丢掉搜索结果的滚动位置。DOM 里正显示着搜索结果时还要让下一次渲染别把当前位置存回去
   * （renderTimeline 先 rememberScroll 再重建），否则刚删的位置又被写回来
   */
  function forgetSearchScroll() {
    scrollBySource.delete(SEARCH_SCROLL_KEY);
    if (renderedSource === SEARCH_SCROLL_KEY) renderedSource = null;
    // 落盘副本跟着作废：紧接着 persistSearch 写的是不带位置的 { query } 或删键
    clearTimeout(searchScrollSaveTimer);
    searchScrollSaveTimer = null;
    savedSearchScroll = 'null';
    pendingSearchAnchor = null;
    searchAnchorPin = null;
  }

  /** 弹窗打开时恢复上次没关的搜索（只在首帧做一次），连同上次看到的位置。 */
  function restoreSearch(saved) {
    const query = saved && typeof saved.query === 'string' ? saved.query.trim() : '';
    if (!query) return;
    state.search.query = query;
    elements.search.input.value = query;
    syncSearchHeader();

    const scrollTop = Number(saved.scrollTop);
    if (!(scrollTop > 0)) return;
    // 像素值是兜底（上次顶部那张卡已不在结果里时用）；能找到那张卡就按卡对齐
    scrollBySource.set(SEARCH_SCROLL_KEY, scrollTop);
    const offset = Number(saved.anchorOffset);
    if (typeof saved.anchorId === 'string' && saved.anchorId && Number.isFinite(offset)) {
      pendingSearchAnchor = { id: saved.anchorId, offset };
    }
  }

  function onContentScroll() {
    if (renderedSource !== SEARCH_SCROLL_KEY) return;
    clearTimeout(searchScrollSaveTimer);
    searchScrollSaveTimer = setTimeout(saveSearchScroll, SEARCH_SCROLL_SAVE_MS);
  }

  /** 结果态的当前位置写进 popupSearch（滚动停下 150ms 后、弹窗关闭时），同值不重写。 */
  function saveSearchScroll() {
    clearTimeout(searchScrollSaveTimer);
    searchScrollSaveTimer = null;
    if (!isSearchActive() || renderedSource !== SEARCH_SCROLL_KEY || !elements.content) return;
    const position = searchScrollPosition();
    const json = JSON.stringify(position);
    if (json === savedSearchScroll) return;
    savedSearchScroll = json;
    persistSearch(state.search.query, position);
  }

  function searchCards() {
    return Array.from(elements.containers.timeline.querySelectorAll('.drama-card'));
  }

  /**
   * 当前位置：在顶部记 null；否则记像素值和顶部那张卡（卡片 id，卡片顶边在可视区顶边之上多少像素）。
   * 只记像素不够：重开弹窗的首帧封面多半还没加载，卡片比加载完矮（timeline-render 在封面 load 后
   * 才把上半区钉成海报高），同一个像素值会落到更靠后的卡上。钉住期间记的就是钉住的那张卡：
   * 这时卡片还没撑到最终高度，现量出来的「顶部那张卡」不准
   */
  function searchScrollPosition() {
    const content = elements.content;
    const scrollTop = Math.round(content.scrollTop);
    if (scrollTop <= 0) return null;
    if (searchAnchorPin) return { scrollTop, anchorId: searchAnchorPin.id, anchorOffset: searchAnchorPin.offset };
    const viewTop = content.getBoundingClientRect().top;
    const card = searchCards().find(el => el.getBoundingClientRect().bottom > viewTop);
    if (!card) return { scrollTop };
    return { scrollTop, anchorId: card.dataset.id, anchorOffset: Math.round(viewTop - card.getBoundingClientRect().top) };
  }

  /** 把钉住的卡对齐回上次的位置；那张卡已不在结果里就放开，保留按像素恢复的位置。 */
  function alignToSearchAnchor() {
    const pin = searchAnchorPin;
    if (!pin || renderedSource !== SEARCH_SCROLL_KEY || !elements.content) return;
    const card = searchCards().find(el => el.dataset.id === pin.id);
    if (!card) {
      searchAnchorPin = null;
      return;
    }
    const delta = card.getBoundingClientRect().top - elements.content.getBoundingClientRect().top + pin.offset;
    if (delta !== 0) elements.content.scrollTop += delta;
  }

  function scheduleSearchAnchorAlign() {
    if (!searchAnchorPin || searchAnchorFrame !== null) return;
    searchAnchorFrame = requestAnimationFrame(() => {
      searchAnchorFrame = null;
      alignToSearchAnchor();
    });
  }

  function releaseSearchAnchor() {
    searchAnchorPin = null;
  }

  /** 搜索词（结果态连同位置）跨弹窗开关保留；写失败只影响下次打开，不打断当前浏览。 */
  async function persistSearch(query, position = null) {
    try {
      if (query) await chrome.storage.local.set({ [SEARCH_STORAGE_KEY]: Object.assign({ query }, position) });
      else await chrome.storage.local.remove(SEARCH_STORAGE_KEY);
    } catch (e) {
      console.warn('[ShortScraping] 保存搜索词失败:', e);
    }
  }

  /**
   * 结果卡片的搜索选项：命中词高亮（标签经同义词、跨语言命中的整枚标亮，命中另一种语言时卡片改双语，
   * 都由 timeline-render 按词自己判断）、「已退订」标记（不在按订阅过滤后的 state.dramas 里的就是）。
   * 不在搜索态时全为 null，卡片与平时一致。
   */
  function searchRenderOptions() {
    if (!isSearchActive()) return { highlightTerms: null, isUnsubscribed: null };
    const terms = DramaSearch.parseQuery(state.search.query);
    const subscribed = new Set(state.dramas.map(d => d && d.id));
    return {
      highlightTerms: terms,
      isUnsubscribed: drama => !subscribed.has(drama.id)
    };
  }

  /** 结果条与空状态文案跟着搜索态切换。 */
  function renderSearchChrome(count) {
    const searching = isSearchActive();
    const { resultBar, resultText } = elements.search;
    resultBar.classList.toggle('hidden', !searching);
    if (searching) {
      resultText.textContent = `搜索“${state.search.query}” · 共 ${count.toLocaleString()} 部`;
      resultText.title = '全库搜索：标题、简介、标签与题材，中英文均可；多个词用空格隔开，须全部命中';
    }
    const { title, desc, defaults } = elements.emptyText;
    title.textContent = searching ? '没有找到匹配的条目' : defaults.title;
    desc.textContent = searching
      ? `全库没有同时包含「${DramaSearch.parseQuery(state.search.query).join('」「')}」的条目，换个词试试`
      : defaults.desc;
    elements.buttons.goScrape.classList.toggle('hidden', searching);
  }

  // 订阅 URL 清单单一真源在 src/shared/subscription-config.js（与后台同一份，按尾斜杠归一去重；v1.7.0 收拢）
  function getConfiguredScrapeUrls() {
    return SubscriptionConfig.configuredScrapeUrls(state.urlTags);
  }

  function filterDramasByConfiguredUrls(dramas) {
    // 与后台/同步服务同规则：尾斜杠归一后的精确等值，前缀匹配会让互为前缀的订阅串扰
    // （退订带参订阅后历史卡片仍显示）。归属判定只在 subscription-config.js 一处，零订阅得 []
    return SubscriptionConfig.dramasUnderUrls(dramas, getConfiguredScrapeUrls());
  }

  /**
   * 更新底栏：左侧全库条数与翻译状态（v1.8.0 起按全库统计，不再只算当前站点），抓取异常时多一枚警告图标。
   * 「抓取于 …」不常驻底栏，打开弹窗时在顶部提示条里弹一下（showLastUpdateToast）。
   */
  function updateStats() {
    const total = state.dramas.length;
    const translated = state.dramas.filter(d => d.status === 'trans').length;
    const pending = total - translated;

    elements.stats.total.textContent = `共 ${total.toLocaleString()} 部`;

    // 抓取异常（整轮全失败 / 有订阅抓到 0 条）：留一枚警告图标，悬停看明细、点一下再弹提示；异常清掉随之隐藏
    const summary = lastUpdateSummary();
    const alert = elements.stats.alert;
    alert.classList.toggle('hidden', summary.level === 'info');
    alert.classList.toggle('is-error', summary.level === 'error');
    alert.classList.toggle('is-warning', summary.level === 'warning');
    alert.title = summary.level === 'info' ? '' : `${summary.text}\n${summary.title}`;

    // 数据已是更新版本的布局：后台只读停摆（不入库、不推送、不翻译），翻译计数也已冻结不再变化，
    // 状态栏改成升级提示，免得用户以为扩展还在正常工作
    const ahead = state.dramasLayoutAhead;
    elements.stats.status.textContent = ahead
      ? DRAMAS_LAYOUT_AHEAD_HINT
      : (pending > 0
        ? `${pending.toLocaleString()} 部待翻译`
        : (total > 0 ? '全部已翻译' : '暂无数据'));
    elements.stats.status.title = ahead
      ? '本地数据已被更新版本的扩展升级为新的存储格式，当前版本只读：不再抓取入库、同步与翻译。请安装最新版扩展'
      : (pending > 0 ? `已翻译 ${translated.toLocaleString()} 部，待翻译 ${pending.toLocaleString()} 部` : '');
    elements.stats.status.classList.toggle('is-warning', ahead);
  }

  /**
   * 「抓取于 …」的文案、悬停明细与级别：info＝正常；error＝最近一轮全部失败（比最近一次成功更新）；
   * warning＝抓取成功却有订阅一条都没拿到（v1.7.0）。整轮全失败的提示优先，那时不另报 0 条告警。
   * 整轮全失败时后台不更新 lastScrape（断网/站点改版时定时抓取停摆），「抓取于」停在上次成功。
   */
  function lastUpdateSummary() {
    const failure = latestRoundFailure();
    const warnings = failure ? [] : currentScrapeWarnings();
    const text = (state.lastScrape
      ? `抓取于 ${TimelineRender.formatRelativeTime(state.lastScrape)}`
      : '未抓取') + (failure ? ' · 最近一轮全部失败' : (warnings.length ? ` · ${warnings.length} 个订阅抓到 0 条` : ''));
    const counts = failure && Number.isFinite(failure.total) ? ` ${failure.failed}/${failure.total} 个来源` : '';
    const title = failure
      ? `${TimelineRender.formatRelativeTime(failure.at)}那一轮${counts}全部失败：${failure.error || '未知错误'}`
      : (warnings.length ? scrapeWarningsTitle(warnings) : '');
    return { text, title, level: failure ? 'error' : (warnings.length ? 'warning' : 'info') };
  }

  /** 顶部提示条弹一下「抓取于 …」：正常 3 秒；有异常停 6 秒（明细看底栏警告图标的悬停）。 */
  function showLastUpdateToast() {
    const summary = lastUpdateSummary();
    showToast(summary.text, { type: summary.level, duration: summary.level === 'info' ? 3000 : 6000 });
  }

  // blocked / failed 是 v1.7.4 细分出来的（见后台 scrapeWarningOf / nextScrapeWarnings），detail 附在原因后面
  const SCRAPE_WARNING_REASONS = {
    unsubscribed: '打开后的页面不在订阅里（可能跳转了）',
    empty: '页面上没找到列表项（可能站点改版或页面未加载完整）',
    blocked: '站点拒绝访问（多为网络 / 地区拦截，检查代理节点）',
    failed: '打开或抓取失败'
  };

  /** 后台记下的「抓到 0 条」告警里仍在订阅中的那些（退订了的不再提示）；归属与卡片同一口径（按 sourceListUrl）。 */
  function currentScrapeWarnings() {
    const items = (Array.isArray(state.lastScrapeWarnings?.items) ? state.lastScrapeWarnings.items : [])
      .filter(item => item && item.url)
      .map(item => ({ ...item, sourceListUrl: item.url }));
    return SubscriptionConfig.dramasUnderUrls(items, getConfiguredScrapeUrls());
  }

  function scrapeWarningsTitle(warnings) {
    const lines = warnings.map(item => {
      const site = siteOfUrl(item.url);
      const name = (site && SiteRegistry.SOURCE_NAMES[site]) || '';
      const detail = typeof item.detail === 'string' && item.detail ? `，${item.detail}` : '';
      return `· ${name ? `${name} ` : ''}${item.url}：${SCRAPE_WARNING_REASONS[item.kind] || '一条都没拿到'}${detail}`;
    });
    return `最近一次抓取这些订阅一条都没拿到：\n${lines.join('\n')}`;
  }

  /** 比最近一次成功抓取更新的「整轮全失败」记录；没有或已被成功轮盖过时为 null。 */
  function latestRoundFailure() {
    const failure = state.lastScrapeFailure;
    if (!failure || !failure.at) return null;
    if (!state.lastScrape) return failure;
    // 两边都是 toISOString 写的 UTC 串，按时间戳比较以防格式细节差异
    return Date.parse(failure.at) > Date.parse(state.lastScrape) ? failure : null;
  }

  /**
   * 显示/隐藏加载状态
   */
  function showLoading(show) {
    elements.states.loading.classList.toggle('hidden', !show);
  }

  // 初始化
  document.addEventListener('DOMContentLoaded', init);
})();
