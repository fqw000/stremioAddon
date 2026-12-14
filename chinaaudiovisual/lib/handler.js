/**
 * handler.js — Stremio addon 共享核心（catalog / meta / stream / search 四模块）
 *
 * 零依赖，Node 18+ / Vercel / Cloudflare Workers 通用。
 * 设计：目录是静态的（catalog.json），但签名函数由宿主注入——因为
 *   · Node/Vercel 用 node:crypto（core.js）；
 *   · CF Workers 无 node:crypto，用纯 JS AES（aes-js.js）。
 * 这样三个入口共用同一套路由与元数据构建逻辑，不会彼此漂移。
 *
 * 用法：
 *   const route = createHandler({ catalog, signVod, signFile, liveStreamUrl, expiryOf, exitIp });
 *   const { status, body } = await route(pathname);   // body 已是可 JSON.stringify 的对象
 */
'use strict';

const VOD_TTL_MS = 6 * 3600 * 1000;

/**
 * 直播拉流用的 UA：gehua CDN 对含 mozilla/chrome/lavf/tivimate 等的 UA 返回
 * 403 UA ACL blacklist。按 Stremio 官方 Stream 规范，用 behaviorHints.proxyHeaders.request
 * 注入 User-Agent，让 Stremio 自带的 streaming server 代理该 url 时带上白名单 UA。
 * 官方文档：https://stremio.github.io/stremio-addon-sdk/api/responses/stream.html
 *   "proxyHeaders: ... object containing request and response which include the headers
 *    that should be used for the stream (example: { "request": { "User-Agent": "Stremio" } })"
 *   "When using this property, you must also set notWebReady: true"
 * 可用覆盖：createHandler({ streamUA })；三个入口默认都用这个值。
 */
const DEFAULT_STREAM_UA = 'VLC/3.0.20 LibVLC/3.0.20';

/** 清晰度排名：数值越大越清晰，用于把高清档排在 stream 列表前面 */
const QUALITY_RANK = { OD: 5, UHD: 5, '4K': 5, '2160P': 5, HQ: 4.5, HD: 4, '1080P': 4, SQ: 4, SD: 3, '720P': 3, LD: 2, '540P': 2, '480P': 2 };
const qualityRank = (q) => {
  const def = String((q && q.definition) || '').toUpperCase();
  if (QUALITY_RANK[def]) return QUALITY_RANK[def];
  const h = Number((q && q.height) || 0);
  return h >= 2160 ? 5 : h >= 1080 ? 4 : h >= 720 ? 3 : h >= 480 ? 2 : 1;
};
/** 清晰度档位的展示名，如 "HD 1080p · 3013kbps" */
function qualityLabel(q) {
  const def = String((q && q.definition) || '').toUpperCase() || 'SD';
  const res = q && q.height ? `${q.height}p` : (q && q.width ? `${q.width}×${q.height}` : '');
  const br = q && q.bitrate ? ` · ${Math.round(q.bitrate)}kbps` : '';
  return `${def}${res ? ' ' + res : ''}${br}`;
}

/**
 * 按 Stremio 官方规范构造 stream.behaviorHints。
 * @param {string} url        流地址
 * @param {object} opt
 *   - proxyUA: 需要注入的 User-Agent；给出则生成 proxyHeaders.request 并强制 notWebReady:true
 *   - forceWebReady: 显式覆盖（默认按 URL 判定：非 https 或非 mp4 → true）
 */
function behaviorHintsFor(url, opt = {}) {
  const { proxyUA = '', forceWebReady } = opt;
  const isHttps = /^https:/i.test(String(url || ''));
  const isMp4 = /\.mp4(?:$|[?#])/i.test(String(url || ''));
  // 官方规范：URL 不支持 https 或不是 MP4 → notWebReady 必须 true（m3u8/HLS 即属此类）
  let notWebReady = !isHttps || !isMp4;
  if (typeof forceWebReady === 'boolean') notWebReady = !forceWebReady;
  const hints = {};
  // 官方规范：使用 proxyHeaders 时必须同时 notWebReady:true
  if (proxyUA) {
    notWebReady = true;
    hints.proxyHeaders = { request: { 'User-Agent': proxyUA } };
  }
  hints.notWebReady = notWebReady;
  return hints;
}

/** 稳定的小写哈希（用于占位封面配色），避免依赖 crypto */
function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < String(s).length; i++) { h ^= String(s).charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0);
}
/** 数据源无真实海报 → 生成 SVG 占位封面（data URI，Stremio 可直接显示） */
function posterFor(name, sub) {
  const hue = hash(name || 'x') % 360;
  const label = String(name || '视听').replace(/[&<>"']/g, '').slice(0, 6);
  const sub2 = String(sub || '中国视听').replace(/[&<>"']/g, '').slice(0, 10);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${hue},58%,32%)"/><stop offset="1" stop-color="hsl(${(hue + 42) % 360},62%,14%)"/>` +
    `</linearGradient></defs><rect width="400" height="600" fill="url(#g)"/>` +
    `<circle cx="200" cy="230" r="92" fill="rgba(255,255,255,.08)"/>` +
    `<text x="200" y="250" font-size="72" text-anchor="middle" fill="#fff" font-family="sans-serif" font-weight="bold">${label}</text>` +
    `<text x="200" y="520" font-size="26" text-anchor="middle" fill="rgba(255,255,255,.82)" font-family="sans-serif">${sub2}</text>` +
    `</svg>`;
  // btoa 在 Node 18+ 与 Workers 均可用；SVG 为 ASCII（中文已转义? 否）——用 encodeURIComponent 形式更安全
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

const esc = (s) => String(s == null ? '' : s);

function createHandler(deps) {
  const {
    catalog, signVod, signFile, liveStreamUrl, expiryOf, exitIp,
    streamUA = DEFAULT_STREAM_UA,
    name = '中国视听 (CNTV)', version = '2.0.0',
  } = deps;

  // ── 索引：O(1) 查找 ──
  const itemById = new Map();
  const videoById = new Map();     // 播放 id / catalog 原始 id -> { item, video }
  for (const item of (catalog.items || [])) {
    itemById.set(item.id, item);
    for (const v of (item.videos || [])) {
      const hit = { item, video: v };
      const playId = `${item.id}__s${v.season || 1}e${v.episode}`;
      videoById.set(playId, hit);
      // 同时接受 catalog 里的原始 id（chl:/vod:），便于直接定位与调试
      if (v.id && !videoById.has(v.id)) videoById.set(v.id, hit);
    }
  }

  function manifest() {
    return {
      id: 'org.chinaaudiovisual.stremio',
      version,
      name,
      description: '国家广播电视总局「中国视听」直播与影视；点播时现签鉴权地址，规避静态链接过期。',
      resources: ['catalog', 'meta', 'stream'],
      types: ['movie', 'series'],
      catalogs: (catalog.catalogs || []).map((c) => ({
        type: c.type || 'series',
        id: c.id,
        name: c.name,
        extra: [
          { name: 'search', isRequired: false },
          { name: 'genre', isRequired: false, options: c.genres || [] },
        ],
      })),
      behaviorHints: { configurable: false },
    };
  }

  /**
   * 构建期富化数据（item.enrich，由 enrich-meta.js 生成）→ Stremio 标准字段。
   * 只在 catalog.enriched.json 被采用时存在；缺省时全部回退到占位/原描述。
   * 设计原则：富化只补「展示层」字段，绝不改动 id/type/videos 与 stream 逻辑。
   */
  function enrichedFields(item) {
    const e = item.enrich;
    if (!e || !e.confidence) return {};
    const out = {};
    // 海报 / 背景：优先 TMDB/IMDb 真实图，缺失回退由 metaPreview 的占位处理
    if (e.poster) out.poster = e.poster;
    if (e.backdrop) out.background = e.backdrop;
    // 中文简介 / 年份 / 评分 / 类型
    if (e.overview) out.description = e.overview;
    if (e.year) out.releaseInfo = String(e.year);
    const rating = e.voteAverage != null ? e.voteAverage : e.imdbRating;
    if (rating != null && rating !== '') out.imdbRating = String(rating);
    if (Array.isArray(e.genres) && e.genres.length) out.genres = e.genres;
    // 外链：IMDb / TMDB 深链，方便用户在 Stremio 内跳转核对
    const links = [];
    if (e.imdbId) links.push({ name: 'IMDb', category: 'IMDb', url: `https://www.imdb.com/title/${e.imdbId}/` });
    if (e.tmdbId) links.push({ name: 'TMDB', category: 'TMDB', url: `https://www.themoviedb.org/${e.mediaType === 'tv' ? 'tv' : 'movie'}/${e.tmdbId}` });
    if (links.length) out.links = links;
    // logo（TMDB images.logos，通常英文/图形标）：放进 background 之外不破坏布局
    if (e.logos && e.logos.length) out.logo = e.logos[0].url;
    return out;
  }

  /** meta preview（catalog 列表项）；直播 item.type='movie'，影视 item.type='series'
   *  图片优先级：底层接口真实封面/台标(item.poster, 由 apply-covers.js 注入)
   *    > TMDB/IMDb 富化图(en.poster) > SVG 占位。用户要求「图片用底层接口的」。 */
  function metaPreview(item) {
    const t = item.type === 'movie' ? 'movie' : 'series';
    const en = enrichedFields(item);
    const nativePoster = item.poster || null;
    return {
      id: item.id,
      type: t,
      name: item.name,
      poster: nativePoster || en.poster || posterFor(item.name, item.genre),
      background: en.background || nativePoster || posterFor(item.name, item.genre),
      description: en.description || item.description || '',
      releaseInfo: en.releaseInfo || item.genre || '',
      ...(en.imdbRating ? { imdbRating: en.imdbRating } : {}),
      ...(en.genres ? { genres: en.genres } : {}),
      ...(en.logo ? { logo: en.logo } : {}),
      links: en.links || [{ name: item.genre || '中国视听', category: 'Genres', url: `stremio:///discover/${t}/${item.catalog}/genre=${encodeURIComponent(item.genre || '')}` }],
    };
  }

  /** 完整 meta（含 videos = episodes） */
  function metaDetail(item) {
    const en = enrichedFields(item);
    // movie（电视直播频道）= 单集内容，不输出 videos，避免 Stremio 显示成「1 集 series」。
    // stream 仍走 /stream/movie/{itemId}.json，streamHandler 按 itemId 取 videos[0]，不受影响。
    if (item.type === 'movie') return { meta: { ...metaPreview(item), videos: [] } };
    // 逐集缩略图：仅当富化数据提供且 key 形如 s{season}e{episode} 时映射，缺失留 null
    const stills = (item.enrich && item.enrich.episodeStills) || {};
    const videos = (item.videos || []).map((v) => {
      const s = v.season || 1;
      return {
        id: `${item.id}__s${s}e${v.episode}`,
        title: v.title || `${item.name} 第${v.episode}集`,
        season: s,
        episode: v.episode,
        overview: [v.dur ? '时长 ' + v.dur : '', v.size ? '大小 ' + v.size : ''].filter(Boolean).join(' · '),
        thumbnail: stills[`s${s}e${v.episode}`] || stills[String(v.episode)] || null,
      };
    });
    return {
      meta: {
        ...metaPreview(item),
        videos,
      },
    };
  }

  /**
   * catalog 处理：支持 search= 与 genre= extras
   * extraStr 形如 'search=西游记' 或 'genre=体育'，多项以 / 分隔
   */
  function catalogHandler(catalogId, extraStr) {
    const extras = {};
    if (extraStr) {
      for (const part of String(extraStr).split('/')) {
        const i = part.indexOf('=');
        if (i > 0) extras[decodeURIComponent(part.slice(0, i))] = decodeURIComponent(part.slice(i + 1));
      }
    }
    let list = (catalog.items || []).filter((x) => x.catalog === catalogId);
    if (extras.genre) list = list.filter((x) => (x.genre || '') === extras.genre);
    if (extras.search) {
      const q = String(extras.search).toLowerCase();
      list = list.filter((x) =>
        String(x.name).toLowerCase().includes(q) ||
        String(x.description || '').toLowerCase().includes(q) ||
        (x.videos || []).some((v) => String(v.title || '').toLowerCase().includes(q)));
    }
    return { metas: list.map(metaPreview) };
  }

  /** stream 处理：影视现签 / 直播现取，返回完整字段 */
  async function streamHandler(type, id, season, episode) {
    let item = null, video = null;
    // 路径形式 /stream/series/{seriesId}/{season}/{episode}.json
    if (season != null && episode != null) {
      const hit = videoById.get(`${id}__s${season}e${episode}`) || videoById.get(`${id}__s1e${episode}`);
      if (hit) { item = hit.item; video = hit.video; }
    }
    // 路径形式 /stream/series/{videoId}.json
    if (!item) {
      const hit = videoById.get(id);
      if (hit) { item = hit.item; video = hit.video; }
      else item = itemById.get(id);
    }
    if (!item) return { streams: [] };

    const now = Date.now();
    const isLive = item.catalog === 'cnav.live';
    const epLabel = video ? `第${video.episode}集${video.title ? ' · ' + video.title : ''}` : '';

    if (isLive) {
      const ch = video || (item.videos || [])[0];
      let r = null;
      if (ch && ch.code) {
        r = await liveStreamUrl(ch.code);
        if (r && r.url && r.status >= 200 && r.status < 400) {
          const exp = expiryOf ? expiryOf(r.url) : 0;
          return { streams: [{
            url: r.url,
            title: '中国视听 · 直播（现取）',
            name: `${ch.title || item.name}${exp ? ' · ' + fmtClock(exp) + ' 到期' : ''}`,
            description: `${item.name} · code=${ch.code} · 点播时现取新鉴权地址 · 已按规范注入白名单 UA`,
            behaviorHints: behaviorHintsFor(r.url, { proxyUA: streamUA }),
          }] };
        }
      }
      if (ch && ch.fallbackUrl) {
        // 现取失败：把真实原因透出，避免误导为"链接过期"。fallback 是构建期快照，
        // 其 auth_key 通常已过期，这里明确标注，并给出两条可操作方向。
        const reason = (r && (r.reason || r.error)) || '现取接口不可用';
        const hint = (r && r.hint) || '检查 addon 出口 IP 是否为大陆家宽/移动原生 IP（云机房 IP 也会被挡）';
        return { streams: [{
          url: ch.fallbackUrl,
          title: '中国视听 · 直播（构建期快照，多半已失效）',
          name: `${ch.title || item.name} · 现取失败：${reason}`,
          description: `${hint}。此静态地址是构建时抓取的快照，auth_key 有效期约 2 小时，通常已过期；已按规范注入白名单 UA，但仍需地址本身未过期才能过 CDN。`,
          behaviorHints: behaviorHintsFor(ch.fallbackUrl, { proxyUA: streamUA }),
        }] };
      }
      return { streams: [] };
    }

    // 影视：纯签名，零网络。若构建期注入了 qualities（aliVodInfo.playInfos 全档），
    // 则为每个清晰度各出一 stream，高清排前；否则回退单条 baseUrl（旧行为）。
    const v = video || (item.videos || [])[0];
    if (!v) return { streams: [] };
    const qualities = Array.isArray(v.qualities) && v.qualities.length
      ? v.qualities.slice().sort((a, b) => qualityRank(b) - qualityRank(a))
      : null;
    const metaLine = `${item.genre || ''} · ${[v.dur ? '时长 ' + v.dur : '', v.size ? '大小 ' + v.size : ''].filter(Boolean).join(' · ')}`.trim();
    if (qualities) {
      const baseLabel = epLabel || item.name;
      return { streams: qualities.map((q, i) => {
        const u = signVod(q.url, now);
        return {
          url: u,
          title: `中国视听 · ${qualityLabel(q)}`,
          name: `${baseLabel} · ${qualityLabel(q)}${i === 0 ? ' · 高清优先' : ''}`,
          description: metaLine,
          behaviorHints: behaviorHintsFor(u),
        };
      }) };
    }
    const base = v.baseUrl;
    if (!base) return { streams: [] };
    const url = signVod(base, now);
    return { streams: [{
      url,
      title: '中国视听 · 现签',
      name: epLabel ? `${epLabel} · 现签` : `${item.name} · 现签`,
      description: metaLine,
      // VOD 为 https mp4，按规范 notWebReady:false 即可；无需注入 UA（VOD 无 UA 限制）
      behaviorHints: behaviorHintsFor(url),
    }] };
  }

  function fmtClock(ms) {
    try { return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }); } catch (_) { return ''; }
  }

  /** 主路由：返回 { status, body } | null(未匹配) */
  async function route(pathname) {
    const p = decodeURIComponent(String(pathname || '/'));
    if (p === '/manifest.json' || p.endsWith('/manifest.json')) return { status: 200, body: manifest() };
    if (p === '/health' || p.endsWith('/health')) {
      let ip = '{}';
      if (exitIp) { try { ip = await exitIp(); } catch (_) {} }
      return { status: 200, body: { ok: true, time: new Date().toISOString(), exitIp: ip, counts: catalog.counts } };
    }
    let m;
    if ((m = p.match(/^\/catalog\/([^/]+)\/([^/]+?)(?:\/(.+))?\.json$/))) {
      return { status: 200, body: catalogHandler(decodeURIComponent(m[2]), m[3] ? decodeURIComponent(m[3]) : '') };
    }
    if ((m = p.match(/^\/meta\/([^/]+)\/([^/]+)\.json$/))) {
      const item = itemById.get(decodeURIComponent(m[2]));
      return { status: 200, body: item ? metaDetail(item) : { meta: null } };
    }
    if ((m = p.match(/^\/stream\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\.json$/))) {
      return { status: 200, body: await streamHandler(decodeURIComponent(m[1]), decodeURIComponent(m[2]), Number(m[3]), Number(m[4])) };
    }
    if ((m = p.match(/^\/stream\/([^/]+)\/([^/]+)\.json$/))) {
      return { status: 200, body: await streamHandler(decodeURIComponent(m[1]), decodeURIComponent(m[2])) };
    }
    return null;
  }

  return { route, manifest, catalogHandler, metaDetail, streamHandler, posterFor, itemById, videoById };
}

module.exports = { createHandler, posterFor, behaviorHintsFor, DEFAULT_STREAM_UA, qualityRank, QUALITY_RANK };
