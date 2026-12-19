/**
 * ShortScraping Lark（飞书）推送模块
 *
 * 路径：多维表格工作流「接收到 webhook 时」触发器——扩展把卡片数据组装成
 * 扁平 JSON POST 到用户配置的 webhook 地址；「新增记录」「发送群消息」与
 * 消息模板全部在飞书侧工作流里配置，扩展零凭据、不感知后续动作。
 * 封面在此路径下只能以链接形式传递（外链图变飞书内真图需开放平台应用
 * 凭据上传，平台限制；将来若切自建应用路径，只需替换本文件效果层）。
 *
 * 分层纪律：
 * - 纯函数层（DEFAULT_CONFIG / normalizeConfig / configReadiness / buildPayload）
 *   三端可用：后台 importScripts / 设置页 <script> 标签 / 同步服务 require；
 * - 多维表格自动同步（v1.8.3）的写表逻辑在 lark-bitable.js、由同步服务调用；本模块只出它的配置字段。
 * - 效果层（pushDrama 等带 fetch 的函数）只允许在后台 service worker 调用：
 *   弹窗关闭后请求仍需完成，且设置页「发送测试」也走后台消息，测试路径=真实路径。
 *   请求一律经 fetch-util.js 的 FetchUtil.fetchWithDeadline（期限连正文一起算，v1.7.0 审查 H1）。
 *
 * payload 键集合必须稳定（空值发空串、绝不省略键）：飞书触发器按首次收到的
 * 样例捕获参数结构，键忽隐忽现会导致工作流引用不到参数。
 */
(function (global) {
  'use strict';

  const DEFAULT_CONFIG = {
    webhookUrl: '',
    // 群机器人（自定义机器人 webhook）：与上面的多维表格工作流触发器是两条独立
    // 通道。机器人免费、无每月运行次数额度（只有频率限流），用于「有新内容实时
    // 知道」；工作流那条按「1 条记录＝1 次运行」计费，用于把数据写进表。
    botWebhookUrl: '',
    botEnabled: false,
    // 飞书开放平台自建应用凭据，**只用于上传封面拿 img_key，不是第二条推送通道**。
    // 推送目标由上面的 botWebhookUrl 决定（本项目用户填的是 Lark 国际版群机器人）：
    // img_key 跨云可用——飞书租户上传的图推到 Lark 群里能正常渲染（2026-09-12 实测）。
    // 两个字段即开关：都填才带图，缺一就发无图卡。
    feishuAppId: '',
    feishuAppSecret: '',
    requestTimeoutSec: 15,
    // 多维表格自动同步（v1.8.3）：同步服务每次收到 /sync 后，把「已翻译、表里还没有」的条目追加进
    // 这张表（只追加不更新）。凭据单独一组：封面用的 feishuApp* 是飞书租户应用，表可能在 Lark 租户
    // （本项目用户就是），跨云的应用进不了对方租户的表。OpenAPI 域名按表格链接的域名自动选
    bitableEnabled: false,
    bitableUrl: '',
    bitableAppId: '',
    bitableAppSecret: '',
    bitableFields: null // null＝全部用 DEFAULT_BITABLE_FIELDS；normalizeConfig 输出完整对象
  };

  // 多维表格的列名映射：键是条目字段，值是表里的列名；值为空串＝不写这一列。
  // 默认值是本项目用户自己那张「数据总表」的列名（2026-10-21 用户定），别人的表按需在
  // config/lark.json 的 bitableFields 里改。uid 是去重依据，不能关
  const DEFAULT_BITABLE_FIELDS = Object.freeze({
    uid: 'uid',
    title: 'title0',
    description: 'des0',
    genres: 'tag0',
    titleZh: '标题',
    descriptionZh: '简介',
    platform: '平台',
    tags: '来源标签',
    contentTags: '内容标签',
    poster: '海报链接',
    url: '跳转链接',
    scrapedAt: '抓取时间',
    playUrl: 'IMDB跳转播放'
  });

  const FEISHU_TOKEN_API = 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal';
  const FEISHU_IMAGE_API = 'https://open.feishu.cn/open-apis/im/v1/images';

  // 站点显示名单一真源在 site-registry.js（本模块 buildPayload 的 source_name 取自它）。
  // 页面、后台与同步服务都直接用 SiteRegistry.SOURCE_NAMES；本模块不再转手导出（v1.7.0 删）
  const SOURCE_NAMES = (typeof module !== 'undefined' && module.exports)
    ? require('./site-registry.js').SOURCE_NAMES
    : global.SiteRegistry.SOURCE_NAMES;

  // 标题文案（「中文（英文）」，同名只留一个）单一真源在 translate-config.js，
  // 与弹窗/共享页卡片共用一份——本模块的 title_display 与机器人卡片标题都走它
  const composeTitle = (typeof module !== 'undefined' && module.exports)
    ? require('./translate-config.js').titleDisplay
    : global.TranslateConfig.titleDisplay;

  // 列序/字段白名单同样不另立真源，取自 timeline-csv.js（后台 importScripts 与
  // 设置页 <script> 都已把它排在本模块之前）
  const TimelineCsv = (typeof module !== 'undefined' && module.exports)
    ? require('./timeline-csv.js')
    : global.TimelineCsv;

  // 带期限的 fetch 单一实现（fetch-util.js；后台 importScripts 与设置页 <script> 都排在本模块之前）
  const FetchUtil = (typeof module !== 'undefined' && module.exports)
    ? require('./fetch-util.js')
    : global.FetchUtil;

  // 机器人卡片的标题栏模板色按站点取（v1.8.5），取自站点注册表
  const larkHeaderOf = (typeof module !== 'undefined' && module.exports)
    ? require('./site-registry.js').larkHeaderOf
    : global.SiteRegistry.larkHeaderOf;

  // 中文类型标签体系（v1.8.5，后台 importScripts 与设置页 <script> 都排在本模块之前）：机器人卡片的「标签 / TAGs」两行
  const GenreTaxonomy = (typeof module !== 'undefined' && module.exports)
    ? require('./genre-taxonomy.js')
    : global.GenreTaxonomy;

  /** 列名映射归一：只认 DEFAULT_BITABLE_FIELDS 里的键，值 trim；缺的键用默认列名，显式空串保留（＝关掉这一列） */
  function normalizeBitableFields(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const fields = {};
    for (const [key, fallback] of Object.entries(DEFAULT_BITABLE_FIELDS)) {
      fields[key] = typeof source[key] === 'string' ? source[key].trim() : fallback;
    }
    return fields;
  }

  function normalizeConfig(rawConfig) {
    const config = { ...DEFAULT_CONFIG, ...(rawConfig || {}) };
    const timeout = Number(config.requestTimeoutSec);

    return {
      webhookUrl: String(config.webhookUrl || '').trim(),
      botWebhookUrl: String(config.botWebhookUrl || '').trim(),
      botEnabled: Boolean(config.botEnabled),
      feishuAppId: String(config.feishuAppId || '').trim(),
      feishuAppSecret: String(config.feishuAppSecret || '').trim(),
      requestTimeoutSec: Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_CONFIG.requestTimeoutSec,
      bitableEnabled: Boolean(config.bitableEnabled),
      bitableUrl: String(config.bitableUrl || '').trim(),
      bitableAppId: String(config.bitableAppId || '').trim(),
      bitableAppSecret: String(config.bitableAppSecret || '').trim(),
      bitableFields: normalizeBitableFields(config.bitableFields)
    };
  }

  // 推送就绪闸门：webhook 地址必须是 http(s)。后台推送与设置页测试共用。
  function configReadiness(rawConfig) {
    const config = normalizeConfig(rawConfig);
    if (!/^https?:\/\//i.test(config.webhookUrl)) {
      return { ok: false, missing: ['webhookUrl'] };
    }
    return { ok: true, missing: [] };
  }

  // 机器人就绪闸门：地址合法 **且** 开关打开（自动推送要能一键停，不能只靠清地址）
  function botReadiness(rawConfig) {
    const config = normalizeConfig(rawConfig);
    const missing = [];
    if (!/^https?:\/\//i.test(config.botWebhookUrl)) missing.push('botWebhookUrl');
    if (!config.botEnabled) missing.push('botEnabled');
    return { ok: missing.length === 0, missing };
  }

  // 图床就绪闸门：两个凭据都填才带封面图。刻意不另设勾选框——botEnabled 已是推送总开关，
  // 再加一个会让「关的是图还是推送」变模糊；字段本身即开关。
  function imageReadiness(rawConfig) {
    const config = normalizeConfig(rawConfig);
    const missing = [];
    if (!config.feishuAppId) missing.push('feishuAppId');
    if (!config.feishuAppSecret) missing.push('feishuAppSecret');
    return { ok: missing.length === 0, missing };
  }

  function asText(value) {
    if (typeof value === 'string') return value.trim();
    return value === null || value === undefined ? '' : String(value).trim();
  }

  /**
   * 推送专用封面形态适配（不改扩展内部数据/CSV/弹窗展示）：
   * 采集存的是榜单页自用的缩略图 URL（弹窗小卡片够用且省流量），推送时按站点
   * 改写成原图形态（2026-07-25 逐站实测）。
   *
   * **两个消费方共用这一份**：多维表格 payload/导出（缩略图链接转出来的附件糊，
   * 且官方捷径解析不了含逗号/百分号编码的 URL）与群机器人卡片（img 满宽渲染，
   * IMDB 的 90×133 缩略图被放大 5 倍以上）。v1.6.0~v1.6.3 期间机器人那条路
   * 绕开了本函数，用户报「群里图太模糊」，v1.6.4 归位——别再拆成两套。
   *
   * - dramashorts：_next/image 优化端点（?url=https%3A%2F%2F…）→ 原始 CDN 直链
   *   （官方捷径也解析不了其百分号编码查询串；原图约 1.5MB vs 优化图 72KB）；
   * - IMDB：去掉 _V1_ 变换链（90×133 缩略 ~4KB → 原图 ~290KB）。变换段含英文
   *   逗号（CR5,0,90,133）——正是捷径解析不了的字符；去掉后附件可正常转换。
   *   （@ 实测无害：新旧形态都含 @、仅逗号有无之差；先前「@ 是死结」为实验
   *   混淆——%40 试验行同时含逗号。真正致死字符＝英文逗号/百分号编码。）
   * - MyDrama：convert 端点去掉 width/height 尺寸参数（189×283 ~7KB → 原尺寸 ~64KB）。
   * - AppleTV：尾段尺寸码提到 1200×1800（v1.6.4；400×600 73KB → 393KB）。mzstatic
   *   按请求尺寸裁切，同为 2:3 故构图不变，22/22 条存量实测 200（2026-09-15）。
   * - FlickReels：去掉 OSS 缩放参数 ?x-oss-process=image/resize,w_600,image/format,webp
   *   （v1.6.5；600×780 webp ≈60KB → 1000×1300 jpg ≈400KB），参数本身含英文逗号。
   * - Higgsfield：站点缩放代理 images.higgs.ai 的 384 宽档（url 参数百分号编码）→ 同一代理的 1080 宽档、
   *   url 参数不编码（v1.7.2；≈40KB → 55~617KB，与站点 _optimized.webp 同宽）。刻意**不解包成
   *   CloudFront 原图**：没有优化档的作品原图是最大近 10MB 的 png，CloudFront 慢时 15 秒读不完。
   * 保持现状的站点（2026-09-15 复测，均已在各自上限）：Steam（460×215；同哈希目录下
   * capsule_616x353 / library_600x900 / library_hero / hero_capsule 逐个实测全 404，
   * 3 个 app 一致）、RoyalRoad（covers-large 400×600，已比 covers-full 大）、
   * ReelShort（现状已是原图级 ~116KB）、NetShort（651×868，tplv 模板不可去）、
   * Netflix（storyArt 1200×675）。MyDrama fandom 子域的新卡 v1.8.19 起封面取主站 /convert/（同上）；
   * 只有主站详情取不到时才留 fandom 的 /covers/ 缩略图（浏览器按 srcset 选的档，最大 600 宽）。
   */
  function posterForPayload(poster) {
    const raw = asText(poster);
    if (/^https:\/\/dramashorts\.io\/_next\/image\?/i.test(raw)) {
      try {
        const inner = new URL(raw).searchParams.get('url') || '';
        if (/^https?:\/\//i.test(inner)) return inner;
      } catch (e) {
        // 解析失败原样透传
      }
      return raw;
    }
    if (/^https:\/\/m\.media-amazon\.com\//i.test(raw)) {
      return raw.replace(/\._V1_[^.]*\./, '._V1_.');
    }
    if (/^https:\/\/static\.my-drama\.com\/convert\//i.test(raw)) {
      try {
        const u = new URL(raw);
        u.searchParams.delete('width');
        u.searchParams.delete('height');
        // 路径段里的 %20 / %3A 换成捷径能解析的等价字符：该 CDN 对
        // `%20`↔`+`、`%3A`↔`:` 两种形态返回同一字节（2026-09-12 逐例 curl 实测
        // 200 且 size 完全一致）。%20 只能换 `+` 不能解成裸空格——裸空格的 URL
        // 直接失效。只改 pathname，不动查询串。
        u.pathname = u.pathname.replace(/%20/gi, '+').replace(/%3A/gi, ':');
        return u.toString();
      } catch (e) {
        // 解析失败原样透传
      }
    }
    if (/^https:\/\/[a-z0-9-]+\.farsunpteltd\.com\//i.test(raw)) {
      // FlickReels：采集存站内卡片同款 OSS 缩放形态（?x-oss-process=image/resize,w_600,image/format,webp，
      // 600×780 webp ≈60KB），参数里的英文逗号正是捷径解析不了的字符。只删这一个参数而非清空
      // 查询串（CDN 日后加缓存参数不受波及），删空后 URL 序列化不带尾部 '?'；剥掉即原图
      // 1000×1300 jpg ≈400KB（2026-09-16 实测 200），与 dramashorts 解包 _next/image 同理。
      // 与 content.js 的 FLICKREELS_POSTER_SUFFIX 成对：采集侧加参数、推送侧去参数。
      try {
        const u = new URL(raw);
        u.searchParams.delete('x-oss-process');
        return u.toString();
      } catch (e) {
        // 解析失败原样透传
      }
      return raw;
    }
    if (/^https:\/\/[a-z0-9-]+\.shorttv\.live\//i.test(raw)) {
      // ShortMax：采集存站内卡片同款形态（?process=mediagate&x-oss-process=m_fill,w_293,h_390，
      // 293×390 ≈65KB），x-oss-process 里的英文逗号正是捷径解析不了的字符。只删这一个参数、
      // 保留 process=mediagate（实测两种形态都回同一张原图 ≈651KB），同 FlickReels 范式。
      // 与 content.js 的 SHORTMAX_POSTER_SUFFIX 成对：采集侧加参数、推送侧去参数。
      try {
        const u = new URL(raw);
        u.searchParams.delete('x-oss-process');
        return u.toString();
      } catch (e) {
        // 解析失败原样透传
      }
      return raw;
    }
    if (/^https:\/\/[a-z0-9-]+\.goodshort\.com\//i.test(raw)) {
      // GoodShort：采集存 ?w=293&h=412（≈28KB），剥掉即原图（≈271KB）。这两个参数不含
      // 逗号/百分号，两种形态捷径都能转附件——改写纯粹为了 v1.6.4 定的「库里存小图、
      // 推出去放大」。与 content.js 的 GOODSHORT_POSTER_SUFFIX 成对。
      try {
        const u = new URL(raw);
        u.searchParams.delete('w');
        u.searchParams.delete('h');
        return u.toString();
      } catch (e) {
        // 解析失败原样透传
      }
      return raw;
    }
    if (/^https:\/\/[a-z0-9-]+\.dramaboxdb\.com\//i.test(raw)) {
      // DramaBox（两站共用这个封面 CDN）：采集存站点自己给的缩略图形态
      // `…/<bookId>.jpg@w=240&h=400`（240×320 ≈24KB），剥掉尾段即原图 600×800 ≈99KB。
      // URL 不含逗号/百分号，两种形态捷径都能转附件——改写纯为 v1.6.4 定的「库里存小图、
      // 推出去放大」，同 GoodShort。
      // 尾段在 **pathname** 里（整个 URL 没有 '?'），所以不能用 searchParams.delete；
      // 且**按形状匹配 `@键=数字(&键=数字)*`**、不写死 '@w=240&h=400'——详情页用的就是
      // '@w=360&h=640'，站点随时可能换尺寸（同 AppleTV 尾段尺寸码的教训）。
      return raw.replace(/@[a-z]+=\d+(?:&[a-z]+=\d+)*$/i, '');
    }
    if (/^https:\/\/v\.pinedrama\.com\//i.test(raw)) {
      // PinesDramas：采集存站点卡片同款缩略图 `…<hash>.webp!15491.webp`（200×270 ≈7.8KB），
      // 剥掉尾缀即原图 960×1478 ≈213KB。URL 不含逗号/百分号，两种形态捷径都能转附件——
      // 改写纯为 v1.6.4 定的「库里存小图、推出去放大」，同 GoodShort / DramaBox。
      // 尾缀在 **pathname** 里（整个 URL 没有 '?'），且**按形状匹配 `!<数字>.webp`**、
      // 不写死 '!15491.webp'（同 AppleTV 尺寸码、DramaBox @ 尾段的教训）。
      return raw.replace(/!\d+\.webp$/i, '');
    }
    if (/^https:\/\/images\.higgs\.ai\//i.test(raw)) {
      // Higgsfield：采集存站内卡片同款缩放代理 `images.higgs.ai/?default=1&output=webp&url=<竖版海报>&w=384&q=85`
      // （≈40KB），推送换同一代理的 1080 宽档（与站点 _optimized.webp 同宽，29 部实测 55~617KB）。
      // **不解包成 CloudFront 原图**：没有优化档的作品原图是 3.9~9.7MB 的 png，CloudFront 慢时（实测 ≈330KB/s）
      // 15 秒读不完，10MB 还顶到飞书图片上传上限——2026-09-27 实推 29 条，有 3 条因此退回了 384 宽小图。
      // url 参数放最后且**不编码**（代理对两种形态回同一字节，实测），整个 URL 不含逗号/百分号，捷径能转附件；
      // 内层地址自带 ? & # % 逗号或空白时没法裸拼，退回解包直链。与 content.js 的 higgsfieldThumb 成对。
      try {
        const inner = new URL(raw).searchParams.get('url') || '';
        if (!/^https?:\/\//i.test(inner)) return raw;
        if (/[?&#%,\s]/.test(inner)) return inner;
        return `https://images.higgs.ai/?default=1&output=webp&w=1080&q=85&url=${inner}`;
      } catch (e) {
        // 解析失败原样透传
      }
      return raw;
    }
    if (/^https:\/\/[a-z0-9-]+\.mzstatic\.com\/image\/thumb\//i.test(raw)) {
      // 尾段形如 `<w>x<h><裁切码>.<扩展名>`。**按形状匹配数字**、不写死 '400x600nr'：
      // 裁切码取自站点自己的 artwork.template（content.js 的 appleArtUrl 只替换
      // {w}/{h}/{f} 三个占位符），当前存量恰好全是 nr，sr/bb 等随时可能出现。
      // 前瞻限定在最后一段，避免改到路径中间形似尺寸的片段。
      return raw.replace(/\/\d+x\d+(?=[^/]*$)/, '/1200x1800');
    }
    return raw;
  }

  /**
   * 组装 webhook payload：扁平 JSON、全字符串值（工作流参数映射最稳）。
   * title_display / summary 是刻意的冗余列——工作流字段映射只能整参数引用，
   * 预拼好让用户免配公式。
   */
  function buildPayload(drama) {
    const d = drama || {};
    const title = asText(d.title);
    const titleZh = asText(d.titleZh);
    const description = asText(d.description);
    const descriptionZh = asText(d.descriptionZh);
    const tags = (Array.isArray(d.tags) ? d.tags : []).map(asText).filter(Boolean);
    const genres = (Array.isArray(d.genres) ? d.genres : []).map(asText).filter(Boolean);

    return {
      // 全站点统一条目 ID（值＝内部去重字段 itemId，与 CSV 的 itemId 列一致）：IMDB=tt…、
      // Steam=appId、RoyalRoad=rr…、MyDrama=md…、ReelShort=rs…、DramaShorts=ds…、NetShort=ns…、
      // Netflix=nf…、AppleTV=at…、FlickReels=fr…、GoodShort=gs…、Shortical=sc…、ShortMax=sm…、
      // DramaBox=db…、PinesDramas=pdd…（短剧）/ pdn…（小说）、Higgsfield=hf…；前缀由 content.js 各适配器生成
      item_id: asText(d.itemId),
      title,
      title_zh: titleZh,
      title_display: composeTitle(d),
      description,
      description_zh: descriptionZh,
      summary: descriptionZh || description,
      source: asText(d.source),
      source_name: SOURCE_NAMES[d.source] || asText(d.source),
      tags: tags.join(','),
      // 站点原生内容类型标签（英文原值，v1.5.3 第 15 键；已在用的工作流需重发
      // 测试样例让触发器重新捕获才能引用，不重捕获则照常运行只是用不了此参数）
      genres: genres.join(','),
      url: asText(d.url),
      poster: posterForPayload(d.poster),
      scraped_at: asText(d.scrapedAt),
      pushed_at: new Date().toISOString()
    };
  }

  /* ——— 多维表格导出投影层 ———————————————————————————————————————
   * webhook 触发器按「1 条记录＝1 次工作流运行」计费，存量 3453 条与每月约
   * 1400 条的增量都远超免费额度，故批量走「导出文件/剪贴板 → Base 导入或粘贴」。
   *
   * 与 TimelineCsv 的刻意分歧（勿「统一口径」改回去，unit-lark-table 守着）：
   * poster 一律经 posterForPayload 改写——官方「链接转附件」捷径解析不了含
   * 英文逗号/百分号编码的 URL。2026-09-12 全量实测：不改写有 601 条转不出图，
   * 改写后只剩 5 条（1 条 netshort 与 1 条 mydrama 的逗号在 CDN 路径里、
   * 3 条 mydrama 标题带 %E2%80%99 右单引号），无解部分是站点数据本身的形态。
   *
   * CSV 与 TSV 只差传输形态、表头与公式前缀：
   * - CSV 给「导入」建表——表头即字段名，固定中文（2026-09-12 用户定）；它是落盘的
   *   .csv，双击默认用 Excel/WPS 打开，所以与 db/timeline.csv 同样经 TimelineCsv.neutralizeFormula
   *   给 = + - @ 开头的单元格加撇号（2026-09-25 审计 D5）。代价：直接导入 Base 时那几条以
   *   - / + 开头的正常简介（全量实测 4 条）会多出撇号——确定不经表格软件的，用 toCsv 的 raw 关掉；
   * - TSV 给剪贴板粘贴追加——**不带表头、不加公式前缀**。Base 文本字段不执行公式，撇号会
   *   原样显示；Base 粘贴也不会把首行认成字段名，带上表头只会在表末平白多出一行垃圾记录。
   */
  const CSV_BOM = TimelineCsv.CSV_BOM;
  const TABLE_COLUMNS = TimelineCsv.CSV_COLUMNS;
  // 与 TABLE_COLUMNS 同序一一对应；改列必须同步改这里（unit-lark-table T1b 守着）
  const TABLE_HEADERS = [
    '记录ID', '条目ID', '标题', '中文标题', '来源标签',
    '简介', '中文简介', '站点', '翻译状态',
    '条目链接', '订阅来源', '封面链接', '抓取时间', '翻译时间', '内容类型'
  ];

  /** 单元格归一：数组英文逗号连接（v1.5.13 由竖线改，与 payload 的 tags/genres 同口径）、
   *  制表符/换行折成空格（TSV 粘贴不错位的前提；CSV 侧靠引号包裹，逗号不拆列）。 */
  function tableCell(value) {
    const text = Array.isArray(value) ? value.join(',')
      : (value === null || value === undefined ? '' : String(value));
    return text.replace(/[\t\r\n]+/g, ' ');
  }

  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const strictText = (value) => (typeof value === 'string' ? value.trim() : '');

  /** 行/条目的去重键：直接用 TimelineCsv.rowKey（itemId||id，旧字段名 imdbId 兼容），与 CSV 同一真源。 */
  const tableRowKey = TimelineCsv.rowKey;

  /**
   * 增量导出拿来与水位线比较的时刻：入库时间 savedAt 优先，旧条目（无 savedAt）退回 scrapedAt。
   * 不直接用 scrapedAt：它是内容脚本提取列表时写的，要等详情请求回来才入库（秒级），
   * 复制恰好落在这个窗口里的卡，下次会因 scrapedAt 早于水位线被永久漏掉。
   * savedAt 只由后台 saveDramaRecord 在新卡入库时写；导入恢复刻意不写——补回的旧条目
   * 多半已在 Base 里，按旧 scrapedAt 留在水位线之前，不当增量重导。
   */
  function exportStamp(drama) {
    const d = drama || {};
    return strictText(d.savedAt) || strictText(d.scrapedAt);
  }

  /**
   * 条目数组 → 表格行数组（15 键，键序即 TABLE_COLUMNS）。
   * 先按 since/sources 过滤再去重：seen 只记真正产出的行，避免范围外的重复
   * 条目把范围内的同 itemId 条目挤掉。
   *
   * @param {object[]} dramas
   * @param {{since?: string, sinceBySource?: Object<string, string>, excludeKeys?: string[],
   *          sources?: string[]}} [options]
   *        since 为 ISO 时间戳，取 `(savedAt || scrapedAt) >= since`（含边界，见 exportStamp）；
   *        sinceBySource 为按站点的水位线，命中的站点以它代替 since（设置页只勾部分站点复制时记下的）；
   *        excludeKeys 为已导出、不再重导的去重键（水位线安全余量造成的重叠窗口，见 nextExportState）；
   *        sources 为站点白名单，空/缺省＝全部。
   */
  function buildTableRows(dramas, options) {
    const opts = options || {};
    const since = asText(opts.since);
    const sinceBySource = opts.sinceBySource && typeof opts.sinceBySource === 'object' ? opts.sinceBySource : {};
    const exclude = new Set(Array.isArray(opts.excludeKeys) ? opts.excludeKeys : []);
    const sources = Array.isArray(opts.sources) && opts.sources.length ? new Set(opts.sources) : null;
    const seen = new Set();
    const rows = [];

    for (const drama of dramas || []) {
      const normalized = TimelineCsv.normalizeDrama(drama);
      const key = normalized.itemId || normalized.id;
      if (!key) continue;
      if (sources && !sources.has(normalized.source)) continue;
      const floor = (hasOwn(sinceBySource, normalized.source) && strictText(sinceBySource[normalized.source])) || since;
      // 两个时刻都没有的条目带 since 条件时保守排除（与按条件清理的日期谓词同向）
      const stamp = exportStamp(drama);
      if (floor && !(stamp && stamp >= floor)) continue;
      if (exclude.has(key)) continue;
      if (seen.has(key)) continue;
      seen.add(key);

      rows.push({ ...normalized, poster: posterForPayload(normalized.poster) });
    }

    return rows;
  }

  /* ——— 增量复制的水位线（设置页「复制为表格格式」，存 storage 的 larkExportState）———
   * { lastCopiedAt, sites, overlapKeys, previous }
   * - lastCopiedAt：上次「全部站点」复制的时刻（ISO）；
   * - sites：{ [站点]: ISO }，只勾部分站点复制时各站自己的水位线，优先于 lastCopiedAt；
   *   全站复制一次就清空（各站都追平了）。曾经只有一条全局水位线、不管勾了哪些站都推进：
   *   只勾 Steam 复制一次，其余站点在上一段区间里的新条目就永远导不出去。也不取「部分复制
   *   不推进」这个更省事的办法：按站点分表粘贴的用法，每次复制同一站都会把上一批再导一遍，
   *   Base 不去重，重复即多出行。
   * - overlapKeys：已导出、但入库时刻不早于当前水位线的条目键。设置页把水位线取在读库之前
   *   再退一个安全余量（读库与后台入库并发时，快照之后才落库的卡 savedAt 可能略早于读库时刻），
   *   余量窗口里已导出的条目靠它排除，下次不重导；
   * - previous：「撤销上次复制」退回的状态（同形、不再嵌套），恰好让下一次留空日期的复制
   *   重来上一批。
   * 旧版只存 { lastCopiedAt, previousCopiedAt } 两个字符串，按「无分站水位线、无重叠」读入。
   */
  function normalizeExportMark(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const sites = r.sites && typeof r.sites === 'object' && !Array.isArray(r.sites)
      ? Object.fromEntries(Object.entries(r.sites)
        .map(([site, at]) => [site, strictText(at)])
        .filter(([site, at]) => site && at))
      : {};
    const overlapKeys = Array.isArray(r.overlapKeys)
      ? [...new Set(r.overlapKeys.map(strictText).filter(Boolean))]
      : [];
    return { lastCopiedAt: strictText(r.lastCopiedAt), sites, overlapKeys };
  }

  function normalizeExportState(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const previous = r.previous && typeof r.previous === 'object'
      ? normalizeExportMark(r.previous)
      : normalizeExportMark({ lastCopiedAt: r.previousCopiedAt });
    return { ...normalizeExportMark(r), previous };
  }

  /** 该站点当前生效的水位线（分站优先、退回全局；'' 表示从未复制过＝导出全部）。 */
  function exportSinceFor(mark, source) {
    const m = mark || {};
    const sites = m.sites && typeof m.sites === 'object' ? m.sites : {};
    return (hasOwn(sites, source) && strictText(sites[source])) || strictText(m.lastCopiedAt);
  }

  /**
   * 复制成功后的下一份水位线状态（纯函数；调用方只在剪贴板确实写入后才落盘）。
   *
   * @param {object} state 复制前的 larkExportState（任意形态，先归一）
   * @param {{dramas: object[], rows: object[], sites?: string[], copiedAt: string, since?: string}} batch
   *        dramas 为本次读到的全库快照、rows 为本次复制出的行；sites 为勾选的站点（空＝全部）；
   *        copiedAt 为新水位线（已含安全余量）；since 为日期框的显式起点（留空＝按水位线复制的）。
   */
  function nextExportState(state, batch) {
    const current = normalizeExportState(state);
    const b = batch || {};
    const copiedAt = strictText(b.copiedAt);
    const explicitSince = strictText(b.since);
    const selected = [...new Set((Array.isArray(b.sites) ? b.sites : []).map(strictText).filter(Boolean))];
    const partial = selected.length > 0;
    const stampSelected = (at) => Object.fromEntries(selected.map(site => [site, at]));

    const mark = partial
      ? { lastCopiedAt: current.lastCopiedAt, sites: { ...current.sites, ...stampSelected(copiedAt) } }
      : { lastCopiedAt: copiedAt, sites: {} };

    // 重叠窗口：本批与更早批次导出过、且入库时刻不早于新水位线的条目——下一次留空日期的
    // 复制仍会被水位线放进来，记下来排除。其余已导出的条目都在水位线之前，不必再记
    const batchKeys = new Set((b.rows || []).map(tableRowKey).filter(Boolean));
    const exported = new Set([...current.overlapKeys, ...batchKeys]);
    const overlap = new Set();
    for (const drama of b.dramas || []) {
      const key = tableRowKey(drama);
      if (!key || !exported.has(key)) continue;
      const floor = exportSinceFor(mark, TimelineCsv.normalizeDrama(drama).source);
      const stamp = exportStamp(drama);
      if (floor && stamp && stamp >= floor) overlap.add(key);
    }

    // 撤销＝退回到「能重来这一批」的状态：日期框显式起点复制的，退回到那个起点
    let previous;
    if (!explicitSince) previous = { lastCopiedAt: current.lastCopiedAt, sites: current.sites };
    else if (partial) previous = { lastCopiedAt: current.lastCopiedAt, sites: { ...current.sites, ...stampSelected(explicitSince) } };
    else previous = { lastCopiedAt: explicitSince, sites: {} };
    // 本批导出的条目不能再被排除，否则撤销后重来会少掉它们
    previous.overlapKeys = current.overlapKeys.filter(key => !batchKeys.has(key));

    return { ...mark, overlapKeys: [...overlap], previous };
  }

  /** 行数组 → 制表符分隔文本（剪贴板粘贴追加用：无表头、无 BOM、无引号包裹、无公式前缀）。 */
  function toTsv(rows) {
    return (rows || [])
      .map(row => TABLE_COLUMNS.map(column => tableCell(row[column])).join('\t'))
      .join('\n');
  }

  /**
   * 行数组 → CSV 文本（导入建表用：BOM + CRLF + 中文表头，与 TimelineCsv 同款引号转义与公式前缀）。
   * @param {{raw?: boolean}} [options] raw 关掉公式前缀，只给「直接导入 Base、不经表格软件打开」
   *        的场合（export-lark --raw）；默认开着，因为落盘的 .csv 随时可能被双击打开。
   */
  function toCsv(rows, options) {
    const guard = options && options.raw ? (text => text) : TimelineCsv.neutralizeFormula;
    const quote = (text) => `"${text.replace(/"/g, '""')}"`;
    const body = (rows || []).map(row => TABLE_COLUMNS
      .map(column => quote(guard(tableCell(row[column])))).join(','));
    return CSV_BOM + [TABLE_HEADERS.map(quote).join(','), ...body].join('\r\n') + '\r\n';
  }

  /* ——— 群机器人卡片 ———————————————————————————————————————————
   * 自定义机器人 webhook 的消息体，与 Base 工作流那条的扁平 payload 完全不同形态。
   *
   * **图片只能经 img_key 进卡，URL 进不去**：2026-09-12 实测拿外链 URL 当 img_key
   * 会被整条拒收——`ErrCode: 11310; the card contains images but no imagekey is
   * passed in`。当晚翻案了一半：11310 的语义是「你没给真 img_key」而不是「机器人
   * 不许放图」，用自建应用上传拿到的 img_key 塞进来能正常渲染，且**跨云可用**
   * （飞书租户上传 → Lark 国际版群里照样显示）。故 buildBotCard 接受可选 imgKey：
   * 拿到了就带图，拿不到就照旧发无图卡。unit-lark-bot C8/I 组守着。
   *
   * 版式（v1.8.5，2026-10-22 用户定）：来源 → 简介 → 标签（中文）/ TAGs（英文） → 按钮 → **封面图**，
   * 标题栏按站点换模板色。之前（2026-09-12 定稿）是简介 → 来源/类别 → 按钮 → 图、标题栏一律蓝色。
   * 图满宽原样、不裁不缩（用户在满宽/60%靠左/60%居中/左图右文/裁横版五选一后定），
   * 位置恒在最底（初版在最上方，中间试过「文字之后、按钮之前」，都是看过实卡后改的）。
   */
  // 简介上限：2026-09-12 三轮验收 160 → 240 → 200 → 240，2026-10-22 用户改回 200（v1.8.5）
  const BOT_SUMMARY_LIMIT = 200;

  function clipText(value, limit) {
    const text = asText(value).replace(/\s+/g, ' ');
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  }

  // 卡片右下的一个按钮（占 column_set 里的一列）
  function buttonColumn(content, url, type) {
    return {
      tag: 'column',
      width: 'auto',
      vertical_align: 'top',
      elements: [{
        tag: 'button',
        text: { tag: 'plain_text', content },
        behaviors: [{ type: 'open_url', default_url: url }],
        type
      }]
    };
  }

  function buildBotCard(drama, options) {
    const d = drama || {};
    const imgKey = asText(options && options.imgKey);
    const tags = (Array.isArray(d.tags) ? d.tags : []).map(asText).filter(Boolean);
    // 中文标签按体系对照（没归类的英文标签不出中文）；英文原样，只滤掉 ReelShort 混进来的演员名
    const zhTags = GenreTaxonomy.zhTagsOf(d.genres);
    const genres = GenreTaxonomy.displayGenres(d.genres);
    // 只出一段简介，中文优先（2026-09-12 用户定：去掉原先那段斜体英文原文）。
    // 中文缺失时回退英文而不是留空——机器人只在翻译完成后才推，理论上都有中文，
    // 但半成品收口（MAX_PARTIAL_TRANSLATE_ATTEMPTS 用尽）的卡可能没有，不能给张空卡。
    const summary = asText(d.descriptionZh) ? clipText(d.descriptionZh, BOT_SUMMARY_LIMIT)
      : clipText(d.description, BOT_SUMMARY_LIMIT);
    const url = asText(d.url);

    // 标题栏＝中文译名（英文原名）；缺哪边就只留另一边，两边其实是同一个名字
    // （中文开发商的 Steam 英文档名本身就是中文）时也只留一个，不写成「X（X）」
    const heading = composeTitle(d) || '（无标题）';

    // 每段是一个独立 markdown 元素，天然与上下文隔开一行；标签段的两行要贴在一起，放进同一个元素。
    // tags 自带平台名，不再另外拼 SOURCE_NAMES，否则「NetShort · NetShort」重复。
    // 冒号必须放在 ** 外面：v2 的 markdown 走严格 CommonMark，`**来源：**RoyalRoad` 里闭合 ** 前是
    // 标点「：」、后面紧跟字母，右侧界定符判定不通过 → 不当作加粗结束 → 星号原样漏在卡片上（v1 的
    // lark_md 是飞书自家宽松解析器，同样写法没问题，切 v2 后才暴露）。`**来源**：` 闭合 ** 前是汉字，
    // 怎么接都合法。unit-lark-bot C6f 守着。
    const elements = [];
    if (tags.length) elements.push({ tag: 'markdown', content: `**来源**：${tags.join(' / ')}` });
    if (summary) elements.push({ tag: 'markdown', content: summary });

    const labels = [];
    if (zhTags.length) labels.push(`**标签**：${zhTags.join(' / ')}`);
    if (genres.length) labels.push(`**TAGs**: ${genres.join(' / ')}`);
    if (labels.length) elements.push({ tag: 'markdown', content: labels.join('\n') });

    // 按钮靠右只有这一种走法（2026-09-12 逐个实测）：v1 的 column 不收 action
    // （`action components are not allowed in the column`）、v2 的 button 不认
    // `horizontal_align`（`unknown property`），只有 **v2 的 column_set 带
    // horizontal_align:'right'、里面直接放 button** 被接受。别再试别的。
    // IMDb 平台卡在「去瞅瞅」左边多一个「搜 X」（v1.7.3，2026-09-28 用户定）：同一个 column_set 里
    // 每个按钮各占一列，不加任何新属性；链接由后台推送前解析（background.js botPlatformLink），
    // 唯一同名是平台播放页、否则是平台搜索结果页。次要按钮用 default，主按钮仍是「去瞅瞅」
    const platformLink = options && options.platformLink;
    const platformName = asText(platformLink && platformLink.name);
    const platformUrl = asText(platformLink && platformLink.url);
    const columns = [];
    if (platformName && /^https?:\/\//i.test(platformUrl)) columns.push(buttonColumn(`搜 ${platformName}`, platformUrl, 'default'));
    if (/^https?:\/\//i.test(url)) columns.push(buttonColumn('去瞅瞅', url, 'primary'));
    if (columns.length) {
      elements.push({ tag: 'column_set', horizontal_align: 'right', flex_mode: 'none', columns });
    }

    // 封面真图垫在整张卡最底下、按钮在它上方（2026-09-12 用户看过实卡后定；
    // 初版在最上方，中间还试过「文字之后、按钮之前」）。满宽原样，不给
    // size/scale_type——那会把竖版海报裁掉大半。unit-lark-bot I3/I3b 守着。
    if (imgKey) elements.push({ tag: 'img', img_key: imgKey, alt: { tag: 'plain_text', content: '封面' } });

    return {
      msg_type: 'interactive',
      card: {
        // schema 2.0 是当前最新（实测 2.1 / 3.0 均回 `unknown schema`）。
        // 切它唯一的理由就是上面那个靠右按钮——v1 做不到。结构随之全变：
        // 顶层 elements → body.elements、div+text.lark_md → markdown、
        // action+actions[] → 直接 button + behaviors。
        schema: '2.0',
        config: { wide_screen_mode: true },
        // 标题栏模板色按站点取（v1.8.5）：模板同时决定底色和标题文字色，没法分开设
        header: { template: larkHeaderOf(d.source), title: { tag: 'plain_text', content: heading } },
        body: { elements }
      }
    };
  }

  /**
   * 带超时的 fetch，期限**连响应正文一起算**（FetchUtil.fetchWithDeadline，与 translator.js 同一实现）。
   * 以前拿到响应头就清掉计时器，之后读正文（readJsonBody / 封面 blob()）没有期限：飞书或封面 CDN
   * 回了头却不发完正文时，推送卡在后台翻译线里（审查 H1，v1.7.0）。超时文案不变。
   */
  function fetchWithTimeout(url, options = {}, timeoutSec = 15) {
    const timeoutMs = Math.max(5, Number(timeoutSec) || 15) * 1000;
    return FetchUtil.fetchWithDeadline(url, options, {
      timeoutMs,
      timeoutMessage: `请求超时（${Math.round(timeoutMs / 1000)}秒）`
    });
  }

  /**
   * 从飞书响应体中提取业务错误：带非 0 code/errcode 时返回错误详情，
   * 否则返回空串（视为成功）。额度用尽/触发器停用等由飞书侧返回，原样透传。
   */
  function extractErrorDetail(body) {
    if (!body || typeof body !== 'object') return '';
    const code = body.code !== undefined ? body.code : body.errcode;
    if (code === undefined || code === null || Number(code) === 0) return '';
    const msg = asText(body.msg || body.message || body.error) || '未知错误';
    return `[${code}] ${msg}`;
  }

  /* ——— 封面图上传（飞书自建应用当图床） —————————————————————————
   * 卡片里的图必须是 img_key，只能经开放平台上传接口拿。本层把「拉封面 → 上传」
   * 封装成一个**绝不抛异常**的函数：任何一步失败都返回 null，调用方降级发无图卡。
   * 推送本身比封面重要得多，图挂了不能把整条推送带走。
   *
   * token 缓存刻意只放模块内存、不落 chrome.storage：本文件至今零 chrome API
   * 依赖（纯函数 + fetch 两层，四端共用），为省一次约 200ms 的请求去破这个边界
   * 不划算；SW 重启后重取一次即可，token 接口限额宽松。
   */
  let tokenCache = null;   // { appId, token, expiresAt }

  function __resetTokenCache() {
    tokenCache = null;
  }

  async function readJsonBody(response) {
    const text = await response.text().catch(() => '');
    try {
      return text ? JSON.parse(text) : null;
    } catch (e) {
      return null;   // 非 JSON 响应交给调用方按 HTTP 状态判定
    }
  }

  async function getTenantAccessToken(config) {
    const now = Date.now();
    if (tokenCache && tokenCache.appId === config.feishuAppId && tokenCache.expiresAt > now) {
      return tokenCache.token;
    }

    const response = await fetchWithTimeout(FEISHU_TOKEN_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: config.feishuAppId, app_secret: config.feishuAppSecret })
    }, config.requestTimeoutSec);

    const body = await readJsonBody(response);
    if (!response.ok || extractErrorDetail(body) || !body || !body.tenant_access_token) return null;

    // 提前 5 分钟过期，避免卡在边界上拿到刚失效的 token
    const ttl = Math.max(60, Number(body.expire) || 7200) - 300;
    tokenCache = { appId: config.feishuAppId, token: body.tenant_access_token, expiresAt: now + ttl * 1000 };
    return tokenCache.token;
  }

  /**
   * 拉封面并上传到飞书，返回 image_key；任一步失败返回 null（不抛）。
   * **给什么 URL 就传什么**，形态由调用方决定（同 buildPayload / buildTableRows
   * 的范式：改写发生在值的发出处）。v1.6.0 曾在此断言「取 drama.poster 原值即可，
   * posterForPayload 那是为链接转附件放大的形态、卡片显示用不着」——实测推翻：
   * 库里存的本就是榜单缩略图，IMDB 只有 90×133，满宽卡片上放大 5 倍以上，
   * 正是用户报的「群里图太模糊」（v1.6.4 订正，见 pushBotCard）。
   */
  async function uploadCoverImage(rawConfig, posterUrl) {
    const config = normalizeConfig(rawConfig);
    if (!imageReadiness(config).ok) return null;
    if (!/^https?:\/\//i.test(asText(posterUrl))) return null;

    try {
      const token = await getTenantAccessToken(config);
      if (!token) return null;

      const imageResponse = await fetchWithTimeout(posterUrl, {}, config.requestTimeoutSec);
      if (!imageResponse.ok) return null;

      const form = new FormData();
      form.append('image_type', 'message');
      form.append('image', await imageResponse.blob(), 'cover.jpg');

      // 不手动设 Content-Type：multipart 的 boundary 要由 fetch 自己生成
      const response = await fetchWithTimeout(FEISHU_IMAGE_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: form
      }, config.requestTimeoutSec);

      const body = await readJsonBody(response);
      if (!response.ok || extractErrorDetail(body)) return null;
      return (body && body.data && body.data.image_key) || null;
    } catch (e) {
      return null;   // 网络异常/超时同样降级，不向上抛
    }
  }

  /**
   * 推送一条卡片到飞书工作流 webhook。成功返回 {success:true}；
   * 失败抛 Error（文案面向用户），未配置时错误对象带 notConfigured 标记。
   */
  async function pushDrama(rawConfig, drama) {
    const config = normalizeConfig(rawConfig);
    if (!configReadiness(config).ok) {
      const error = new Error('Lark 推送未配置 webhook 地址');
      error.notConfigured = true;
      throw error;
    }

    const response = await fetchWithTimeout(config.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(drama))
    }, config.requestTimeoutSec);

    const bodyText = await response.text().catch(() => '');
    let body = null;
    try {
      body = bodyText ? JSON.parse(bodyText) : null;
    } catch (e) {
      // 非 JSON 响应按 HTTP 状态判定
    }

    if (!response.ok) {
      const detail = extractErrorDetail(body) || asText(bodyText).slice(0, 120);
      throw new Error(`推送失败（HTTP ${response.status}${detail ? `：${detail}` : ''}）`);
    }

    const detail = extractErrorDetail(body);
    if (detail) {
      throw new Error(`飞书工作流返回错误：${detail}`);
    }

    return { success: true };
  }

  /**
   * 推送一张卡片到群机器人。与 pushDrama 同为效果层、只允许在后台 SW 调用。
   * 成功返回 {success:true}；失败抛 Error（文案面向用户），未就绪时带
   * notConfigured 标记。机器人响应形如 {"StatusCode":0,"code":0,"msg":"success"}，
   * 业务错误照 extractErrorDetail 透传（如 11310 图片无 img_key、9499 频率限流）。
   */
  async function pushBotCard(rawConfig, drama, options = {}) {
    const config = normalizeConfig(rawConfig);
    if (!botReadiness(config).ok) {
      const error = new Error('群机器人未配置或未启用');
      error.notConfigured = true;
      throw error;
    }

    // 封面上传对调用方不可见：拿到 img_key 就带图，拿不到就发无图卡。
    // 先试 posterForPayload 的高清形态（库里存的是榜单缩略图，IMDB 实测 90×133、4KB，
    // 卡片满宽渲染会放大 5 倍以上）；拉不到或上传超时（DramaShorts 原图 729KB~1.5MB，
    // 默认超时 15 秒）再退回缩略图——保底不能从「模糊」退化成「没图」（2026-09-15 用户定）。
    // 无凭据/无封面时 uploadCoverImage 零请求返回 null，回退那次同样零成本。
    const rawPoster = asText(drama && drama.poster);
    const sharpPoster = posterForPayload(rawPoster);
    let imgKey = await uploadCoverImage(config, sharpPoster);
    if (!imgKey && sharpPoster !== rawPoster) imgKey = await uploadCoverImage(config, rawPoster);

    const platformLink = options && options.platformLink ? options.platformLink : null;
    try {
      return await postBotCard(config, buildBotCard(drama, { imgKey, platformLink }));
    } catch (e) {
      // 带「搜 X」按钮的卡被飞书以业务错误拒收时去掉按钮重发一次（v1.7.3）：按钮是锦上添花，不能因为它
      // 整张卡推不出去、一路掉进重试队列。只认飞书明确回了拒收的情况——超时 / 网络错误时第一张可能
      // 其实已送达，再发会重复；频率限流（9499）立刻重发也是白发
      if (!platformLink || !e.botRejected) throw e;
      console.warn('[ShortScraping] 带「搜平台」按钮的卡被群机器人拒收，去掉按钮重发:', e.message);
      return postBotCard(config, buildBotCard(drama, { imgKey }));
    }
  }

  // 发一张卡到群机器人；飞书回了业务错误（HTTP 400 或 code 非 0，限流除外）时错误带 botRejected
  async function postBotCard(config, card) {
    const response = await fetchWithTimeout(config.botWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(card)
    }, config.requestTimeoutSec);

    const bodyText = await response.text().catch(() => '');
    let body = null;
    try {
      body = bodyText ? JSON.parse(bodyText) : null;
    } catch (e) {
      // 非 JSON 响应按 HTTP 状态判定
    }

    const code = body && typeof body === 'object' ? Number(body.code !== undefined ? body.code : body.errcode) : NaN;
    if (!response.ok) {
      const detail = extractErrorDetail(body) || asText(bodyText).slice(0, 120);
      const error = new Error(`群机器人推送失败（HTTP ${response.status}${detail ? `：${detail}` : ''}）`);
      if (response.status === 400 && code !== 9499) error.botRejected = true;
      throw error;
    }

    const detail = extractErrorDetail(body);
    if (detail) {
      const error = new Error(`群机器人返回错误：${detail}`);
      if (code !== 9499) error.botRejected = true;
      throw error;
    }

    return { success: true };
  }

  const api = {
    DEFAULT_CONFIG,
    DEFAULT_BITABLE_FIELDS,
    TABLE_COLUMNS,
    TABLE_HEADERS,
    normalizeConfig,
    normalizeBitableFields,
    configReadiness,
    botReadiness,
    imageReadiness,
    posterForPayload,
    buildPayload,
    buildBotCard,
    uploadCoverImage,
    pushBotCard,
    __resetTokenCache,
    exportStamp,
    buildTableRows,
    normalizeExportState,
    exportSinceFor,
    nextExportState,
    toTsv,
    toCsv,
    pushDrama
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.Lark = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
