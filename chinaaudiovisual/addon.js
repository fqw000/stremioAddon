#!/usr/bin/env node
/**
 * addon.js — 中国视听 Stremio Addon 本地入口（零依赖，Node 18+）
 *
 * 四模块：catalog（含 search/genre extras） / meta（含 videos 分集） / stream / health
 * 全部路由逻辑在 lib/handler.js；本文件只负责加载目录、注入 Node 版签名、起 HTTP 服务。
 *
 * 运行： node stremio/addon.js [port]
 *   PORT 环境变量或第一个参数，默认 7000；CATALOG 环境变量可指定 catalog.json 路径。
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const core = require('./lib/cnav-core.js');
const { createHandler } = require('./lib/handler.js');

const PORT = Number(process.argv[2] || process.env.PORT || 7000);
const ROOT = __dirname;
// 默认优先富化目录（enrich-meta.js 产出），可用 CATALOG 环境变量覆盖
const enrichedPath = path.join(ROOT, 'catalog.enriched.json');
const catalogPath = process.env.CATALOG || (fs.existsSync(enrichedPath) ? enrichedPath : path.join(ROOT, 'catalog.json'));

let catalog = { version: 2, counts: {}, catalogs: [], items: [] };
function loadCatalog() {
  try {
    catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    let en = ' · 未富化(占位图)';
    if (catalog.enrichInfo) {
      const ei = catalog.enrichInfo;
      if (ei.coverCounts) {
        const c = ei.coverCounts;
        en = ` · 真实封面 ${c.live + c.videoId + c.name} 条(直播台标${c.live}/影视${c.videoId + c.name})`;
      } else if (ei.itemsWithEnrich != null) {
        en = ` · 富化 ${ei.itemsWithEnrich} 条(${ei.source || ''})`;
      }
    }
    console.log(`[catalog] v${catalog.version} 载入 ${catalog.counts.items} items / ${catalog.counts.videos} 视频 · ${catalog.counts.catalogs} 栏目${en}`);
  } catch (e) {
    console.error(`[catalog] 载入失败 ${catalogPath}: ${e.message}；请先跑 build-catalog.js`);
  }
}
loadCatalog();

let _ipCache = null;
async function exitIp() {
  if (_ipCache) return _ipCache;
  for (const u of ['https://ipinfo.io/json', 'https://api.ipify.org?format=json']) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 6000);
      const r = await fetch(u, { signal: ac.signal });
      clearTimeout(t);
      if (r.ok) { _ipCache = await r.text(); return _ipCache; }
    } catch (_) { /* 下一个 */ }
  }
  return '{"ip":"(unavailable)"}';
}

const H = createHandler({
  catalog,
  signVod: (base, ts) => core.vodStreamUrl(base, ts),
  signFile: (f, ts) => core.signFile(f, ts),
  liveStreamUrl: (code) => core.liveStreamUrl(code),
  expiryOf: (url) => core.expiryOf(url),
  streamUA: core.SAFE_UA,
  exitIp,
});

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const result = await H.route(u.pathname);
    if (result) return sendJson(res, result.body, result.status);
    if (u.pathname === '/' || u.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>中国视听 Stremio Addon</title>
        <h2>中国视听 Stremio Addon</h2>
        <p>安装地址：<code>${req.headers.host}/manifest.json</code></p>
        <p>四模块：catalog（栏目/搜索/筛选） · meta（剧集与分集） · stream（现签现取） · health。</p>
        <p><a href="/manifest.json">manifest.json</a> · <a href="/health">/health</a></p>`);
    }
    sendJson(res, { error: 'not found', path: u.pathname }, 404);
  } catch (e) {
    sendJson(res, { error: e.message }, 500);
  }
});

server.listen(PORT, () => {
  console.log(`中国视听 Stremio Addon 运行于 http://localhost:${PORT}`);
  console.log(`manifest: http://localhost:${PORT}/manifest.json`);
  console.log(`health:   http://localhost:${PORT}/health`);
});
