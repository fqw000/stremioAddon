/**
 * Stremio Addon 主入口（Vercel Serverless Function / 本地 Node 均可用）
 *
 * 路由：
 *   /manifest.json                              默认 manifest（无配置）
 *   /<config>/manifest.json                     带配置 manifest
 *   /<config>/catalog/<type>/<catalogId>.json   目录
 *   /<config>/catalog/<type>/dyls_search/search/<query>.json  搜索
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

/** 从 URL 解析出 {config, parts[]} */
function parsePath(pathname) {
  const parts = pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (!parts.length) return { config: DEFAULT_CONFIG, parts: [] };
  const first = parts[0];
  let config = DEFAULT_CONFIG, rest = parts;
  if (/^[A-Za-z0-9_-]+$/.test(first) && first.length > 8) {
    config = decodeConfig(first);
    rest = parts.slice(1);
  }
  return { config, parts: rest };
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

  const { config, parts } = parsePath(pathname);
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

  // catalog/<type>/<id>.json  或  catalog/<type>/dyls_search/search/<query>.json
  if (parts[0] === 'catalog' && parts.length >= 3) {
    const type = parts[1];
    const catalogId = parts[2].replace(/\.json$/, '');
    const isSearch = parts[3] === 'search' && parts.length >= 5;
    let query = null;
    if (isSearch) {
      query = parts.slice(4).join('/').replace(/\.json$/, '');
      log.info('CATALOG', reqId, '搜索', { type, catalogId, query });
    } else {
      log.info('CATALOG', reqId, '目录', { type, catalogId });
    }
    // 普通目录需校验是否启用；搜索目录始终可用
    if (!isSearch && !(config.catalogs || []).includes(catalogId)) return json(res, { metas: [] });
    const skip = url.searchParams.get('skip');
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
