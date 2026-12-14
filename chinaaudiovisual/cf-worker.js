/**
 * cf-worker.js — Cloudflare Workers 版 Stremio addon（ES module）
 *
 * 与本地/Vercel 版共用 lib/handler.js 的四模块路由；区别：
 *   · Workers 无 node:crypto → 签名用纯 JS AES（lib/aes-js.js）；
 *   · 注入纯 JS 的 signVod / signFile，其余逻辑完全一致。
 *
 * 部署：wrangler.toml 指定 main = "cf-worker.js"，wrangler 用 esbuild 把
 *   handler.js / aes-js.js / catalog.enriched.json 打包进单文件。
 * 目录来源：默认 import './catalog.enriched.json'（含 TMDB 文字 + 底层真实封面/台标，
 *   由 enrich-meta.js → fetch-covers.js → apply-covers.js 流水线生成）。
 *   若未跑富化流水线，可把下方 import 源改回 './catalog.json'（SVG 占位图）。
 */
import { aesEcbBase64 } from './lib/aes-js.js';
import { createHandler as createHandlerRaw } from './lib/handler.js';
import catalog from './catalog.enriched.json';

// esbuild CJS interop：module.exports 可能挂在 default 上
const createHandler = (typeof createHandlerRaw === 'function')
  ? createHandlerRaw
  : (createHandlerRaw && createHandlerRaw.default) || createHandlerRaw;

const KEY = Uint8Array.from('01234567890123450123456789012345'.split('').map((c) => c.charCodeAt(0)));
const API = 'https://api.chinaaudiovisual.cn';
const SAFE_UA = 'VLC/3.0.20 LibVLC/3.0.20';

const signFile = (file, ts = Date.now()) =>
  aesEcbBase64(`{"time":"${ts}","file":${JSON.stringify(file)}}`, KEY);
const signVod = (file, ts = Date.now()) =>
  aesEcbBase64(`{"time":"${ts}","ip":"","vodFile":${JSON.stringify(file)}}`, KEY);
const baseName = (u) => String(u || '').split('?')[0].split('/').pop() || 'x';
const vodSign = (base, ts = Date.now()) => base.split('?')[0] + '?sign=' + encodeURIComponent(signVod(baseName(base), ts));
const expiryOf = (url) => {
  // gehua auth_key 首字段是【签发时刻】，实测有效期 ≈ +2h（不是到期时刻）
  try { const ak = new URL(url).searchParams.get('auth_key'); if (ak) { const t = Number(ak.split('-')[0]); if (t > 1e9) return (t + 7200) * 1000; } } catch (_) {}
  try { const tx = new URL(url).searchParams.get('txTime'); if (tx) { const t = parseInt(tx, 16); if (t > 1e9) return t * 1000; } } catch (_) {}
  return 0;
};
async function liveStreamUrl(code) {
  const url = `${API}/storage/geHuaLive?code=${encodeURIComponent(String(code))}`;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': SAFE_UA, sign: signFile('geHuaLive'), version: '1.1.4' }, redirect: 'follow' });
    const body = await r.text();
    return (r.ok && /#EXTM3U/.test(body)) ? { url: r.url, status: r.status } : { status: r.status, error: body.slice(0, 100) };
  } catch (e) { return { status: 0, error: e.message }; }
}

const H = createHandler({
  catalog,
  signVod: vodSign,
  signFile,
  liveStreamUrl,
  expiryOf,
  streamUA: SAFE_UA,
  exitIp: async () => {
    try { return await (await fetch('https://ipinfo.io/json')).text(); } catch (_) { return '{"ip":"(unavailable)"}'; }
  },
});

const J = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
});

export default {
  async fetch(request) {
    try {
      const u = new URL(request.url);
      const result = await H.route(u.pathname);
      if (result) return J(result.body, result.status);
      if (u.pathname === '/') return new Response('<h2>中国视听 Stremio Addon</h2><p>安装：<code>' + u.origin + '/manifest.json</code></p>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
      return J({ error: 'Not found' }, 404);
    } catch (e) {
      return J({ error: e.message }, 500);
    }
  },
};
