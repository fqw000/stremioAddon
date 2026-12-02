/**
 * Stremio Addon 主入口（Vercel Serverless Function / 本地 Node 均可用）
 *
 * 路由：
 *   /manifest.json                              默认 manifest（无配置）
 *   /<config>/manifest.json                     带配置 manifest
 *   /<config>/catalog/<type>/<catalogId>.json   目录
 *   /<config>/catalog/<type>/<catalogId>/<extraArgs>.json  目录/搜索（extraArgs 为路径段）
 *     extraArgs 遵循 Stremio 协议：skip=30 / search=命 / search=命&skip=0
 *     ★ 不是 query string，也不是 search/命 两段式（见 addon-sdk protocol.md）
 *   /<config>/meta/<type>/<id>.json             分集元数据
 *   /<config>/stream/<type>/<id>.json           流
 *   /configure                                  配置页
 * config = base64url(JSON)（见 lib/config.js）
 */
import { detail } from '../lib/dyls.js';
import { decodeConfig, DEFAULT_CONFIG } from '../lib/config.js';
import { resolveId } from '../lib/ttid.js';
import { buildCatalog } from '../lib/catalog.js';
import { detailToStreams } from '../lib/providers.js';
import { buildManifest } from '../lib/manifest.js';
import { buildMeta, parseVideoId } from '../lib/meta.js';
import { CONFIGURE_HTML } from '../lib/configure-html.js';
import { createLogger, logEnabled, newReqId } from '../lib/logger.js';

/**
 * 统一响应。L3 = Vercel/CDN 缓存（s-maxage）：
 *   manifest 5min / catalog 5min / meta 10min / stream 1min（直链含时效，保守）。
 * 浏览器端 max-age 统一较短，避免用户端缓存过久拿不到更新。
 */
function json(res, obj, status = 200, extraHeaders = {}, smaxage = 300) {
  const cc = smaxage > 0
    ? `public, max-age=60, s-maxage=${smaxage}, stale-while-revalidate=${smaxage * 2}`
    : 'no-store';
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': cc,
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

/**
 * 从 URL 解析出 {config, parts[], rawParts[]}。
 * ★ parts 为解码后的段（路由匹配用）；rawParts 保留原始百分号编码，
 *   专供 extraArgs 用 URLSearchParams 解析——避免搜索词里的 & / % 被提前解码破坏。
 */
function parsePath(pathname) {
  const rawParts = pathname.split('/').filter(Boolean);
  const parts = rawParts.map(decodeURIComponent);
  if (!parts.length) return { config: DEFAULT_CONFIG, parts: [], rawParts: [] };
  const first = parts[0];
  let config = DEFAULT_CONFIG, rest = parts, rawRest = rawParts;
  if (/^[A-Za-z0-9_-]+$/.test(first) && first.length > 8) {
    config = decodeConfig(first);
    rest = parts.slice(1);
    rawRest = rawParts.slice(1);
  }
  return { config, parts: rest, rawParts: rawRest };
}

/**
 * 解析 catalog 的 extraArgs（Stremio 协议：路径段中的 "search=命&skip=30"）。
 * 注意 parts[3] 可能带 .json 后缀（末段），要先去掉。
 */
function parseExtra(seg) {
  const out = { skip: null, query: null, isSearch: false };
  if (!seg || typeof seg !== 'string') return out;
  // 保留原始编码交给 URLSearchParams 解码，避免搜索词含 & 时被误拆为多个参数
  const cleaned = seg.replace(/\.json$/, '');
  const params = new URLSearchParams(cleaned);
  for (const [k, v] of params.entries()) {
    if (k === 'skip') out.skip = v;
    else if (k === 'search') { out.query = v; out.isSearch = true; }
  }
  return out;
}

async function handle(req, res) {
  let rawUrl = req.url || '/';
  const orig = req.headers['x-original-url'] || req.headers['x-vercel-original-url'];
  if (orig) rawUrl = orig;
  else if (req.headers['x-forwarded-proto'] && req.headers['x-forwarded-host']) {
    rawUrl = `${req.headers['x-forwarded-proto']}://${req.headers['x-forwarded-host']}${req.url}`;
  }
  const url = new URL(rawUrl, 'http://localhost');
  const injected = url.searchParams.get('__path');
  const pathname = injected || url.pathname;

  // configure 页面
  if (pathname === '/configure') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(CONFIGURE_HTML);
    return;
  }
  if (pathname === '/' || pathname === '') {
    res.writeHead(302, { Location: '/configure' });
    res.end();
    return;
  }

  const { config, parts, rawParts } = parsePath(pathname);
  // ★ 注入用户配置的 TMDB key（ttid 多语言别名匹配用），不硬编码第三方 key
  if (config.tk) globalThis.__TMDB_API_KEY = config.tk;
  const log = createLogger(logEnabled(config));
  const reqId = newReqId();
  log.info('ROUTE', reqId, '请求', { path: pathname, method: req.method });

  // ★ 默认 manifest：/manifest.json（无配置段），与 /<config>/manifest.json 均可
  if (parts[0] === 'manifest.json') {
    const host = `${url.protocol}//${req.headers.host || 'localhost'}`;
    log.info('ROUTE', reqId, '默认 manifest', { host });
    return json(res, buildManifest(config, host));
  }

  // catalog/<type>/<id>.json  或  catalog/<type>/dyls_search/search=<query>.json
  if (parts[0] === 'catalog' && parts.length >= 3) {
    const type = parts[1];
    const catalogId = parts[2].replace(/\.json$/, '');
    // ★ extraArgs 是路径段（rawParts[3] 保留原始编码），形如 "search=命&skip=30"，不是 query string
    const { skip, query, isSearch } = parseExtra(rawParts[3]);
    if (isSearch) {
      log.info('CATALOG', reqId, '搜索', { type, catalogId, query });
    } else {
      log.info('CATALOG', reqId, '目录', { type, catalogId, skip });
    }
    // 普通目录需校验是否启用；搜索目录始终可用
    if (!isSearch && !(config.catalogs || []).includes(catalogId)) return json(res, { metas: [] });
    try {
      const metas = await buildCatalog(catalogId, { query, skip, log, reqId });
      log.info('CATALOG', reqId, '返回 metas', { count: metas.length });
      return json(res, { metas }, 200, {}, 300); // catalog CDN 5 分钟
    } catch (e) {
      log.error('CATALOG', reqId, '目录异常', e.message);
      return json(res, { metas: [], error: String(e.message || e) });
    }
  }

  // meta/<type>/<id>.json —— 剧集分集列表
  if (parts[0] === 'meta' && parts.length >= 3) {
    const type = parts[1];
    const rawId = parts[2].replace(/\.json$/, '');
    log.info('META', reqId, 'meta 请求', { type, rawId });
    try {
      const resolved = await resolveId(rawId);
      if (!resolved.id) { log.warn('META', reqId, 'id 解析失败', { rawId }); return json(res, { meta: null }); }
      const meta = await buildMeta(type === 'movie' ? 'movie' : 'series', resolved.id);
      log.info('META', reqId, 'meta 返回', { id: meta?.id, videos: meta?.videos?.length || 0 });
      return json(res, { meta }, 200, {}, 600); // meta CDN 10 分钟
    } catch (e) {
      log.error('META', reqId, 'meta 异常', e.message);
      return json(res, { meta: null, error: String(e.message || e) });
    }
  }

  // stream/<type>/<id>.json —— id 可带 :<season>:<episode>，只解析当前集
  if (parts[0] === 'stream' && parts.length >= 3) {
    const rawId = parts[2].replace(/\.json$/, '');
    const { baseId, episode } = parseVideoId(rawId);
    log.info('STREAM', reqId, 'stream 请求', { rawId, baseId, episode });
    try {
      const resolved = await resolveId(baseId);
      if (!resolved.id) { log.warn('STREAM', reqId, 'id 解析失败', { baseId }); return json(res, { streams: [] }); }
      const d = await detail(resolved.id);
      if (!d) { log.warn('STREAM', reqId, 'detail 为空', { id: resolved.id }); return json(res, { streams: [] }); }
      const providers = config.providers && config.providers.length ? config.providers : null;
      const t0 = Date.now();
      const streams = await detailToStreams(d, providers, episode, { movieId: resolved.id, log, reqId });
      log.info('STREAM', reqId, 'stream 返回', { count: streams.length, ms: Date.now() - t0 });
      return json(res, { streams }, 200, {}, 60); // stream 直链含时效，CDN 保守 1 分钟
    } catch (e) {
      log.error('STREAM', reqId, 'stream 异常', e.message);
      return json(res, { streams: [], error: String(e.message || e) });
    }
  }

  log.warn('ROUTE', reqId, '未匹配路由', { path: pathname });
  return json(res, { error: 'not found', path: pathname }, 404);
}

// Vercel handler
export default async function handler(req, res) {
  try { await handle(req, res); }
  catch (e) {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
}
