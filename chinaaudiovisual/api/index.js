/**
 * Vercel Serverless handler — Stremio addon 入口（复用 lib/handler.js）。
 * 部署：把整个 stremio/ 目录作为 Vercel 项目根（vercel.json 同级）。
 * catalog.json 随项目打包，通过 fs 读取（Vercel 会把同目录文件一起上传）。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const core = require('../lib/cnav-core.js');
const { createHandler } = require('../lib/handler.js');

const ROOT = path.resolve(__dirname, '..');
let catalog = null;
function cat() {
  if (catalog) return catalog;
  // 优先采用构建期富化目录（含真实海报/简介/logo）；缺失则回退原始静态目录
  const enriched = path.join(ROOT, 'catalog.enriched.json');
  const plain = path.join(ROOT, 'catalog.json');
  try {
    const p = fs.existsSync(enriched) ? enriched : plain;
    catalog = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { catalog = { version: 2, counts: {}, catalogs: [], items: [] }; }
  return catalog;
}
let H = null;
function handler() {
  if (H) return H;
  H = createHandler({
    catalog: cat(),
    signVod: (base, ts) => core.vodStreamUrl(base, ts),
    signFile: (f, ts) => core.signFile(f, ts),
    liveStreamUrl: (code) => core.liveStreamUrl(code),
    expiryOf: (url) => core.expiryOf(url),
    streamUA: core.SAFE_UA,
    exitIp: async () => {
      try { const r = await fetch('https://ipinfo.io/json'); if (r.ok) return await r.text(); } catch (_) {}
      return '{"ip":"(unavailable)"}';
    },
  });
  return H;
}

function json(res, obj, status = 200) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  try {
    const result = await handler().route(u.pathname);
    if (result) return json(res, result.body, result.status);
    if (u.pathname === '/') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<h2>中国视听 Stremio Addon</h2><p>安装：<code>' + (u.origin || '') + '/manifest.json</code></p>');
      return;
    }
    return json(res, { error: 'Not found' }, 404);
  } catch (e) {
    return json(res, { error: e.message }, 500);
  }
}

module.exports = (req, res) => handle(req, res);
