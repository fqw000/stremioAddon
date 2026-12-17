/**
 * Stremio Addon 主处理
 *
 * 路由：
 *   GET /manifest.json[?cfg=...]
 *   GET /catalog/:type/:id[/<extras>].json[?cfg=...]
 *   GET /meta/:type/:id.json[?cfg=...]
 *   GET /stream/:type/:id.json[?cfg=...]
 *   GET /hls?url=<encoded>&src=<srcId>       （HLS 去广告清洗，供播放器拉取）
 *   GET /debug/hls-clean?url=...&src=...     （HLS 清洗诊断）
 *   GET /debug/cache
 *   GET /debug/version
 *
 * ID 格式：
 *   dpd_{vodId}            → 影片级（电影，或剧集默认 S1E1）
 *   dpd_{vodId}:1:5        → 集级（剧集第 1 季第 5 集）
 *   tt0109830              → IMDb 影片级
 *   tt0109830:1:5          → IMDb 集级
 */

import { createLogger, setLogLevel, resetLogLevel, getLogLevel } from './logger.js';
import { CONFIG, getConfig } from './config.js';
import { generateManifest } from './manifest.js';
import { fetchCatalog, fetchDetail, fetchEpisodes, resolveStream, searchVideos, CATALOG_MAP } from './adapter.js';
import { getCacheStats } from './cache.js';
import { decodeBase64Url } from './helper.js';
import { resolveImdbToVod } from './imdb-resolver.js';
import { cleanHls, buildCleanUrl } from './hls/cleaner.js';


const log = createLogger('Handler');

// ==========================================
// 入口
// ==========================================

export async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const pathname = url.pathname;

  // ===== 请求级日志级别控制 =====
  if (url.searchParams.get('debug') === '1') setLogLevel('debug');

  try {
    // ===== 用户配置注入 =====
    applyUserConfig(url);

    log.info(`${request.method} ${pathname}${url.search ? ' ' + url.search.slice(0, 120) : ''}`);

    // ===== 路由 =====
    if (pathname=== '/' | pathname === '/manifest.json') return handleManifest();

    const catalogMatch = pathname.match(/^\/catalog\/(movie|series)\/([^/]+?)(?:\/([^/]+))?\.json$/);
    if (catalogMatch) return await handleCatalog(catalogMatch[1], catalogMatch[2], catalogMatch[3], url);

    const metaMatch = pathname.match(/^\/meta\/(movie|series)\/([^/]+)\.json$/);
    if (metaMatch) return await handleMeta(metaMatch[1], metaMatch[2]);

    const streamMatch = pathname.match(/^\/stream\/(movie|series)\/([^/]+)\.json$/);
    if (streamMatch) return await handleStream(streamMatch[1], streamMatch[2], request);

    // ===== HLS 去广告（必须在通用 404 之前）=====
    if (pathname === '/hls') return await handleHls(url, request);
    if (pathname === '/debug/hls-clean') return await handleDebugHlsClean(url, request);

    // ===== Debug =====
    if (pathname === '/debug/cache') return jsonResponse(getCacheStats());
    if (pathname === '/debug/version') return jsonResponse({ version: '1.0.0', logLevel: getLogLevel() });
    if (pathname === '/debug/config') return jsonResponse(redactConfig(getConfig()));

    log.warn(`404 ${pathname}`);
    return new Response('Not Found', { status: 404 });
  } finally {
    resetLogLevel();
  }
}

export default { fetch: handleRequest };

// ==========================================
// 用户配置
// ==========================================

function applyUserConfig(url) {
  const cfgB64 = url.searchParams.get('cfg');
  if (!cfgB64) {
    globalThis.__USER_CONFIG = {};
    return;
  }
  try {
    const json = decodeBase64Url(cfgB64);
    const cfg = JSON.parse(json);
    globalThis.__USER_CONFIG = cfg;
    log.info('user config loaded', cfg);
    // 如果用户配置了 debug，也可以打开
    if (cfg.debug === true) setLogLevel('debug');
  } catch (err) {
    log.warn('cfg parse failed', err.message);
    globalThis.__USER_CONFIG = {};
  }
}

// ==========================================
// Manifest
// ==========================================

function handleManifest() {
  const manifest = generateManifest({
    enabledCategories: CONFIG.ENABLED_CATEGORIES,
    enableStream: CONFIG.ENABLE_STREAM !== false,
  });
  return jsonResponse(manifest, 0);
}

// ==========================================
// Catalog
// ==========================================

async function handleCatalog(routeType, catalogId, extraPath, url) {
  const extras = parseExtras(extraPath, url);
  log.info(`catalog routeType=${routeType} catalogId=${catalogId} extras=${JSON.stringify(extras)}`);

  // 搜索走独立分支
  if (extras.search) {
    return await handleCatalogSearch(routeType, catalogId, extras.search);
  }

  const skip = extras.skip ? parseInt(extras.skip, 10) || 0 : 0;
  const items = await fetchCatalog(catalogId, skip, {
    genre: extras.genre,
    year: extras.year,
    sort: extras.sort,
  });

  const meta = CATALOG_MAP[catalogId];
  const isMovieCatalog = meta?.stremioType === 'movie';

  const metas = items.map(item => {
    // catalog 已声明类型，不需要再靠 totalEpisodeCount 猜
    const isSeries = !isMovieCatalog;
    const id = isSeries ? `dpd_${item.vodId}:1:1` : `dpd_${item.vodId}`;
    return {
      id,
      type: isSeries ? 'series' : 'movie',
      name: item.vodName,
      poster: item.vodPic || '',
      releaseInfo: item.year || '',
      description: item.vodRemarks || '',
      genres: item.genres || [],
    };
  });

  log.info(`catalog ok: ${metas.length} metas, skip=${skip}`);
  return jsonResponse({ metas }, 300);
}

/**
 * 处理 catalog 内的搜索请求
 *
 * 直接调懂片帝的 query_mode=fast_v3 一步搜索，按 catalogId 推导 kind 过滤。
 * 服务端已按 kind 过滤，返回的 cards 类型精确，无需再在本地过滤。
 *
 * @param {string} routeType - 'movie' | 'series'（来自 URL，仅用于日志）
 * @param {string} catalogId - catalog id（如 dpd-movie）
 * @param {string} query - 搜索关键词
 */
async function handleCatalogSearch(routeType, catalogId, query) {
  const catMeta = CATALOG_MAP[catalogId];
  const kind = catMeta?.kind || '';

  const results = await searchVideos(query, kind, 1);

  const metas = results.map(item => ({
    // 电影用影片级 id，其他类型用集级 id（Stremio series 规范）
    id: item.isMovie ? `dpd_${item.vodId}` : `dpd_${item.vodId}:1:1`,
    type: item.isMovie ? 'movie' : 'series',
    name: item.vodName,
    poster: item.vodPic || '',
    releaseInfo: item.vodYear || '',
    description: item.vodRemarks || '',
  }));

  log.info(`search ok: "${query}" kind=${kind || 'all'} → ${metas.length} metas`);
  return jsonResponse({ metas }, 300);
}



// ==========================================
// Meta
// ==========================================

async function handleMeta(routeType, rawEncodedId) {
  const parsed = parseId(rawEncodedId);
  log.info(`meta source=${parsed.source} vodId=${parsed.vodId || parsed.imdbId}`);


  // ===== IMDb → vodId =====
  let resolvedMeta = null;
  if (parsed.source === 'imdb') {
    if (CONFIG.ENABLE_IMDB === false) {
      log.info('IMDb 解析已禁用');
      return jsonResponse({ meta: null });
    }
    resolvedMeta = await resolveImdbToVod(parsed.imdbId, routeType, parsed.season);
    if (!resolvedMeta) {
      log.warn(`IMDb 解析失败: ${parsed.imdbId}`);
      return jsonResponse({ meta: null });
    }
    parsed.vodId = resolvedMeta.vodId;
    log.info(`IMDb → vodId: ${parsed.imdbId} → ${parsed.vodId}`);
  }

  // ===== 拉详情 =====
  const detail = await fetchDetail(parsed.vodId);
  if (!detail) {
    log.warn(`详情为空: ${parsed.vodId}`);
    return jsonResponse({ meta: null });
  }


  // 懂片帝对电影也返回 total_episode_count=1，无法用此区分
  // Stremio 路由类型（movie/series）是更可靠的判断依据
  const isSeries = routeType === 'series';
  const metaId = parsed.source === 'imdb' ? parsed.imdbId : `dpd_${parsed.vodId}`;

  const meta = {
    id: metaId,
    type: isSeries ? 'series' : 'movie',
    name: detail.vodName,
    description: detail.vodContent || '暂无描述',
    poster: detail.vodPic || '',
    background: detail.vodPic || '',
    year: detail.vodYear || '',
    releaseInfo: detail.vodYear || '',
    genres: detail.vodGenres || [],
    director: detail.vodDirectors || [],
    cast: (detail.vodActors || []).slice(0, 10),
    runtime: detail.vodRemarks || '',
  };

  if (!isSeries) {
    meta.videos = [{
      id: metaId,
      title: detail.vodName,
      thumbnail: detail.vodPic || '',
    }];
    log.info(`meta ok (movie): "${meta.name}"`);
    return jsonResponse({ meta }, 600);
  }

  // 剧集：拉选集
  const episodes = await fetchEpisodes(parsed.vodId);
  if (episodes.length > 0) {
    const fallbackThumb = detail.vodPic || '';

    // video id 前缀必须与 meta.id 同源，否则 Stremio 客户端
    // 从 meta 页面点第 N 集时，会拿 dpd_ 前缀去请求 stream 接口，
    // 与 IMDb 缓存、跨 Addon 协作都脱节。
    const isImdb = parsed.source === 'imdb';
    const videoIdPrefix = isImdb
      ? `${parsed.imdbId}:${parsed.season || 1}`
      : `dpd_${parsed.vodId}:1`;
    const videoSeason = isImdb ? (parsed.season || 1) : 1;

    meta.videos = episodes.map((ep, idx) => ({
      id: `${videoIdPrefix}:${idx + 1}`,
      season: videoSeason,
      episode: idx + 1,
      title: ep.title || `第${idx + 1}集`,
      thumbnail: fallbackThumb,
      released: new Date().toISOString(),
    }));
    // 关键：videos 之后再设置 defaultVideoId
    meta.behaviorHints = { defaultVideoId: meta.videos[0].id };
  } else {
    meta.videos = [];
  }

  log.info(`meta ok (series): "${meta.name}", videos=${meta.videos.length}`);
  return jsonResponse({ meta }, 600);
}

// ==========================================
// Stream
// ==========================================
/**
 * 生成一条"诊断 stream"
 *
 * 用途：所有异常/空结果场景统一返回它，让用户长按复制 url 拿到诊断信息。
 * url 直接放原文（不编码），便于用户复制阅读。
 *
 * 用户操作：Stremio 里长按这条 stream → 复制 URL → 粘贴到记事本查看。
 */
function debugStream(parsed, routeType, reason, extra = {}) {
  const sourceKind = parsed.originalSource || parsed.source || 'unknown';
  const sourcePrefix = sourceKind === 'imdb' ? 'tt' : (sourceKind === 'dpd' ? 'dpd' : 'unk');
  // const idValue = parsed.imdbId || parsed.vodId || 'unknown';
  // 关键：优先用"用户原始请求的 ID"
  // - originalSource=imdb → 用户输入的是 tt0109830，诊断应显示 tt0109830
  // - originalSource=dpd  → 用户输入的是 dpd_av_xxx，诊断应显示 av_xxx
  const idValue = sourceKind === 'imdb'
    ? (parsed.imdbId || '?')
    : (parsed.vodId || '?');
  const season = parsed.season != null ? parsed.season : 1;
  const episode = parsed.episode != null ? parsed.episode : 1;

  const parts = [
    `${sourcePrefix}|${idValue}`,
    routeType,
    `S${season}E${episode}`,
    reason,
  ];
  if (Object.keys(extra).length > 0) {
    parts.push(JSON.stringify(extra));
  }
  const debugInfo = parts.join(' | ');

  log.warn(`[DebugStream] ${debugInfo}`);

  return {
    name: '懂片帝 · 诊断',
    title: '⚠️ 无可用线路（长按复制 URL 查看详情）',
    url: debugInfo,
  };
}


// ==========================================
// HLS 去广告
// ==========================================

/** addon 对外基址：优先环境变量，否则用本次请求的 origin */
function addonBase(request) {
  if (typeof process !== 'undefined' && process.env?.ADDON_BASE_URL) {
    return String(process.env.ADDON_BASE_URL).replace(/\/$/, '');
  }
  return new URL(request.url).origin;
}

/** 懂片帝单源配置：UA / Referer / 超时 / 重试 */
function hlsSourceCfg() {
  return {
    ua: CONFIG.USER_AGENT,
    referer: `https://${CONFIG.BASE_DOMAIN}/`,
    timeoutMs: CONFIG.REQUEST_TIMEOUT,
    retries: 1,
  };
}

/**
 * GET /hls?url=<encoded>&src=<srcId>
 * 与 catvod 一致：fetch 失败时 307 重定向到原始 URL（宁可看到广告，也不能播不了）
 */
async function handleHls(url, request) {
  const target = url.searchParams.get('url');
  if (!target) {
    return new Response('#EXTM3U\n# error: url required', {
      status: 400,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
    });
  }
  const src = url.searchParams.get('src') || 'dpd';

  try {
    const r = await cleanHls(String(target), src, {
      addonBaseUrl: addonBase(request),
      sourceCfg: hlsSourceCfg(),
    });

    if (r.type === 'error') {
      log.warn(`[hls] fetch failed, redirect to original URL (未过滤广告): ${target}`);
      return new Response(null, {
        status: 307,
        headers: {
          'Location': String(target),
          'X-HLS-Degraded': '1',
          'X-HLS-Error': String(r.reason || 'fetch-failed').slice(0, 200),
          'Access-Control-Allow-Origin': '*',
        },
      });
    }

    const headers = {
      'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    };
    if (r.degraded) {
      headers['X-HLS-Degraded'] = '1';
      if (r.reason) headers['X-HLS-Reason'] = String(r.reason).slice(0, 200);
    }
    log.info(`[hls] ${src} type=${r.type} risk=${r.risk || '-'} hits=${r.hits.length} degraded=${!!r.degraded}`);
    return new Response(r.cleaned || '#EXTM3U\n', { headers });
  } catch (e) {
    log.error(`[hls] /hls uncaught: ${e.message}`);
    return new Response(null, {
      status: 307,
      headers: { 'Location': String(target), 'X-HLS-Degraded': '1', 'Access-Control-Allow-Origin': '*' },
    });
  }
}

/** GET /debug/hls-clean?url=...&src=... —— 诊断用，返回 JSON */
async function handleDebugHlsClean(url, request) {
  const target = url.searchParams.get('url');
  if (!target) return jsonResponse({ error: 'url required' });
  const src = url.searchParams.get('src') || 'dpd';

  const r = await cleanHls(String(target), src, {
    addonBaseUrl: addonBase(request),
    sourceCfg: hlsSourceCfg(),
  });

  return jsonResponse({
    url: target,
    src,
    type: r.type,
    risk: r.risk,
    degraded: !!r.degraded,
    reason: r.reason || null,
    hits: r.hits,
    originalLength: r.original.length,
    cleanedLength: r.cleaned.length,
    originalSegments: (r.original.match(/^#EXTINF/gm) || []).length,
    cleanedSegments: (r.cleaned.match(/^#EXTINF/gm) || []).length,
    originalHead: r.original.slice(0, 800),
    cleanedHead: r.cleaned.slice(0, 800),
    fetchAttempts: r.fetchAttempts || [],
  });
}

async function handleStream(routeType, rawEncodedId, request) {
  if (CONFIG.ENABLE_STREAM === false) {
    log.info('stream disabled by config');
    return jsonResponse({ streams: [] });
  }

  const parsed = parseId(rawEncodedId);
  log.info(`stream source=${parsed.source} id=${parsed.vodId || parsed.imdbId} ep=${parsed.episode}`);

  // ===== IMDb → vodId =====
  if (parsed.source === 'imdb') {
    if (CONFIG.ENABLE_IMDB === false) {
      return jsonResponse({ streams: [debugStream(parsed, routeType, 'IMDb 解析已禁用')] });
    }

    const resolved = await resolveImdbToVod(parsed.imdbId, routeType, parsed.season);
    if (!resolved) {
      log.warn(`IMDb 解析失败: ${parsed.imdbId}`);
      return jsonResponse({ streams: [debugStream(parsed, routeType, 'IMDb 无法映射到站内 ID')] });
    }

    parsed.vodId = resolved.vodId;
    // 关键：IMDb 已解析出 vodId，source 改成 dpd 以通过后续流程
    parsed.source = 'dpd';
  }

  if (parsed.source !== 'dpd') {
    log.warn(`stream source=${parsed.source} not implemented yet`);
    return jsonResponse({ streams: [debugStream(parsed, routeType, `未知 source: ${parsed.source}`)] });
  }

  // ===== 1. 拿选集列表 =====
  const episodes = await fetchEpisodes(parsed.vodId);
  if (episodes.length === 0) {
    log.warn(`stream no episodes for vodId=${parsed.vodId}`);
    return jsonResponse({ streams: [debugStream(parsed, routeType, 'episodes 为空', { vodId: parsed.vodId })] });
  }

  // ===== 2. 定位目标集 =====
  let targetEp = null;
  if (parsed.hasSeasonEpisode && parsed.episode > 0) {
    targetEp = episodes.find((_, i) => i + 1 === parsed.episode);
    if (!targetEp) {
      log.warn(`episode ${parsed.episode} out of range, using ep1`);
      targetEp = episodes[0];
    }
  } else {
    targetEp = episodes[0];
  }

  if (!targetEp || !targetEp.token) {
    log.warn('no valid token');
    return jsonResponse({ streams: [debugStream(parsed, routeType, '无有效 token', { epCount: episodes.length })] });
  }

  // ===== 3. 解析线路 =====
  const lines = await resolveStream(targetEp.token);
  if (lines.length === 0) {
    log.warn('no playable lines (all resolve_required)');
    return jsonResponse({ streams: [debugStream(parsed, routeType, '无可用线路', { hasCookie: !!CONFIG.SESSION_COOKIE })] });
  }

  // ===== 4. 影片名（用于 stream.name）=====
  const detail = await fetchDetail(parsed.vodId);
  const movieName = detail?.vodName || '懂片帝';

  // ===== 5. 组装 Stremio streams =====
  // 保险过滤：只让 http(s) 开头的 url 通过，避免脏数据传给播放器
  const validLines = lines.filter(line => {
    if (!line.url || !/^https?:\/\//.test(line.url)) {
      log.warn(`剔除非法 url: ${String(line.url).slice(0, 60)}`);
      return false;
    }
    return true;
  });

  const cleanBase = addonBase(request);
  const streams = validLines.map(line => {
    const isHls = /\.m3u8(\?|$)/i.test(line.url);
    // HLS 线路统一走 /hls 清洗；非 m3u8（如 resolve 出的 mp4 直链）保持原样
    const playUrl = isHls ? buildCleanUrl(cleanBase, line.url, 'dpd') : line.url;
    return {
      name: movieName,
      title: line.name,
      url: playUrl,
      behaviorHints: {
        notWebReady: false,
        bingeGroup: `dpd-${parsed.vodId}-${line.playFrom || line.name}`,
      },
      ...(isHls ? { type: 'hls' } : {}),
    };
  });

  if (cleanBase) {
    log.info(`[hls] ${streams.filter(s => s.type === 'hls').length}/${streams.length} 条线路接入去广告清洗 (base=${cleanBase})`);
  }

  // 根据 URL 域名判断实际模式
  let mode = CONFIG.SESSION_COOKIE ? 'Cookie' : '匿名';
  if (streams.length > 0) {
    const u = streams[0].url;
    if (/byteimg|toutiaovod|heycan/.test(u)) mode += '·官方';
    else if (/\.m3u8/.test(u)) mode += '·m3u8回退';
  } else {
    mode += '·无结果';
  }
  log.info(`stream ok: ${streams.length} 条线路返回（${mode}）`);

  return jsonResponse({ streams }, 60);
}

// ==========================================
// ID 解析
// ==========================================

function parseId(rawEncodedId) {
  const rawId = decodeURIComponent(rawEncodedId);

  // ===== IMDb =====
  if (rawId.startsWith('tt')) {
    const parts = rawId.split(':');
    return {
      source: 'imdb',
      originalSource: 'imdb',
      imdbId: parts[0],
      season: parts[1] !== undefined ? (parseInt(parts[1], 10) || 1) : 1,
      episode: parts[2] !== undefined ? (parseInt(parts[2], 10) || 1) : 1,
      hasSeasonEpisode: parts.length >= 3,
      rawId,
    };
  }

  // ===== 懂片帝 =====
  if (rawId.startsWith('dpd_')) {
    const rest = rawId.slice(4);
    const parts = rest.split(':');
    return {
      source: 'dpd',
      originalSource: 'dpd',
      vodId: parts[0],
      season: parts[1] !== undefined ? (parseInt(parts[1], 10) || 1) : 1,
      episode: parts[2] !== undefined ? (parseInt(parts[2], 10) || 1) : 1,
      hasSeasonEpisode: parts.length >= 3,
      rawId,
    };
  }

  return { source: 'unknown', rawId };
}

// ==========================================
// Extras 解析
// ==========================================

/**
 * 支持两种形式：
 *   /catalog/movie/dpd-movie/skip=20&genre=动作.json
 *   /catalog/movie/dpd-movie.json?skip=20&genre=动作
 */
function parseExtras(extraPath, url) {
  const extras = {};
  if (extraPath) {
    for (const part of extraPath.split('&')) {
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const k = part.slice(0, eq);
      const v = decodeURIComponent(part.slice(eq + 1));
      extras[k] = v;
    }
  }
  for (const key of ['skip', 'search', 'genre', 'year', 'sort']) {
    const qv = url.searchParams.get(key);
    if (qv !== null && extras[key] === undefined) extras[key] = qv;
  }
  return extras;
}

// ==========================================
// 响应
// ==========================================

function jsonResponse(data, cacheSeconds = 0) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  };
  if (cacheSeconds > 0) {
    headers['Cache-Control'] = `public, s-maxage=${cacheSeconds}, stale-while-revalidate=${cacheSeconds * 2}`;
  } else {
    headers['Cache-Control'] = 'public';
  }
  return new Response(JSON.stringify(data, null, 2), { headers });
}

/** 脱敏配置，仅用于 debug 输出 */
function redactConfig(cfg) {
  const out = { ...cfg };
  if (out.API_KEY) out.API_KEY = out.API_KEY.slice(0, 8) + '***';
  if (out.TMDB_API_KEY) out.TMDB_API_KEY = out.TMDB_API_KEY.slice(0, 8) + '***';
  if (out.SESSION_COOKIE) {
    out.SESSION_COOKIE = out.SESSION_COOKIE.slice(0, 8) + '***(len=' + out.SESSION_COOKIE.length + ')';
  } else {
    out.SESSION_COOKIE = '(empty)';
  }
  return out;
}
