'use strict';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const logger = require('./logger');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

// 央视 vdn.apps.cntv.cn 使用旧版 SSL 重协商，Node 17+（OpenSSL 3）默认拒绝，
// 必须显式开启 SSL_OP_LEGACY_SERVER_CONNECT 才能稳定连接。
const LEGACY_SSL_OPTS = crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT || 0;

// 央视部分接口（尤其 vdn.apps.cntv.cn 播放 API）使用旧版 SSL 重协商，
// Node 内置 fetch(undici) 会报 ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED，
// 而 Node 的 https 模块可以正常访问。fetch 失败时用它兜底。
function httpsGetFallback(url, { timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (e) { return reject(e); }
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.get(url, {
      secureOptions: LEGACY_SSL_OPTS,
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' }
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => req.destroy(new Error('https-fallback-timeout')));
    req.on('error', reject);
  });
}

// 简单的内存缓存：key -> { value, expireAt }
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (hit && hit.expireAt > Date.now()) return hit.value;
  if (hit) cache.delete(key);
  return null;
}

function cacheSet(key, value, ttlMs) {
  cache.set(key, { value, expireAt: Date.now() + ttlMs });
}

async function httpGet(url, options = {}) {
  // 网络级错误（fetch failed / SSL 重协商抖动 / 超时）重试 1 次；
  // HTTP 4xx/5xx 不重试（404 多为节目下线，重试无意义）。
  // noRetry: stream 路径等对延迟敏感的场景可关闭重试，避免超时翻倍拖垮函数。
  try {
    return await httpGetOnce(url, options);
  } catch (e) {
    if (options.noRetry || /^HTTP \d+/.test(e.message || '')) throw e;
    logger.warn('UPSTREAM', '← 网络异常，重试 1 次', { upstreamUrl: url, error: e.message });
    return httpGetOnce(url, options);
  }
}

async function httpGetOnce(url, { timeout = 15000, ttl = 0 } = {}) {
  if (ttl > 0) {
    const cached = cacheGet('http:' + url);
    if (cached) {
      logger.debug('UPSTREAM', '← 缓存命中（未请求源站）', { upstreamUrl: url, cacheTtlMs: ttl });
      return cached;
    }
  }

  const started = Date.now();
  // 央视系域名（播放 API、h5e 加密源、稳定源）普遍使用旧版 SSL 重协商，
  // undici/fetch 会报 ERR_SSL_UNSAFE_LEGACY_RENEGOTIATION_DISABLED 并白等一次超时。
  // 直接用 https 模块 + SSL_OP_LEGACY_SERVER_CONNECT，是 Vercel 海外节点
  // stream 超时与 h5e 加密源丢失的根治手段。
  //
  // 覆盖范围（实测均需 legacy SSL，且 https+SSL_OP 返回 200）：
  //   vdn.apps.cntv.cn / dh5ws01.v.cntv.cn / dhls.cntv.lxdns.com
  //   dh5.cntv.cdn20.com / dh5wx.cntv.kfcbest.com / hls.cntv.lxdns.com
  // 用 host 判断而非整串匹配，避免查询参数里的域名误判。
  let host = '';
  try { host = new URL(url).hostname; } catch (e) { /* 非标准 URL，走 fetch */ }
  const isCctvHost = /(^|\.)(cntv\.cn|cntv\.com|cctv\.com|(?:cntv\.)?(?:cdn20|kfcbest|lxdns|qcloudcdn)\.com)$/.test(host);
  if (isCctvHost) {
    try {
      const text = await httpsGetFallback(url, { timeout });
      if (ttl > 0) cacheSet('http:' + url, text, ttl);
      logger.info('UPSTREAM', `← https 直连 ${url}`, {
        upstreamUrl: url, bytes: Buffer.byteLength(text), durationMs: Date.now() - started
      });
      return text;
    } catch (e) {
      // https 直连失败再尝试 fetch（少数 CDN 节点 fetch 反而可用）
      logger.warn('UPSTREAM', '← https 直连失败，回退 fetch', { upstreamUrl: url, error: e.message });
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  logger.debug('UPSTREAM', '→ 请求源站', { upstreamUrl: url, method: 'GET', timeoutMs: timeout, cache: ttl > 0 });
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
      signal: controller.signal
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} for ${url}`);
      logger.error('UPSTREAM', `← HTTP ${res.status}（失败） ${url}`, {
        upstreamUrl: url, status: res.status, durationMs: Date.now() - started
      });
      throw err;
    }
    const text = await res.text();
    if (ttl > 0) cacheSet('http:' + url, text, ttl);
    logger.info('UPSTREAM', `← HTTP ${res.status} ${url}`, {
      upstreamUrl: url,
      status: res.status,
      bytes: Buffer.byteLength(text),
      durationMs: Date.now() - started,
      contentType: res.headers.get('content-type') || ''
    });
    return text;
  } catch (e) {
    // SSL 重协商错误：undici/fetch 拒绝，用 https 模块兜底（央视接口常见）。
    const sslIssue = /SSL|UNSAFE_LEGACY_RENEGOTIATION|socket hang up|fetch failed/i.test(e.message || '');
    if (sslIssue && !/^HTTP \d+/.test(e.message)) {
      try {
        logger.warn('UPSTREAM', '← fetch 失败，启用 https 模块兜底', { upstreamUrl: url, error: e.message });
        const text = await httpsGetFallback(url, { timeout });
        if (ttl > 0) cacheSet('http:' + url, text, ttl);
        logger.info('UPSTREAM', `← https 兜底成功 ${url}`, {
          upstreamUrl: url, bytes: Buffer.byteLength(text), durationMs: Date.now() - started
        });
        return text;
      } catch (fe) {
        logger.error('UPSTREAM', `← https 兜底失败 ${url}: ${fe.message}`, { upstreamUrl: url, error: fe.message });
        throw fe;
      }
    }
    if (!/^HTTP \d+/.test(e.message)) {
      logger.error('UPSTREAM', `← 请求异常 ${url}: ${e.message}`, {
        upstreamUrl: url, error: e.message, durationMs: Date.now() - started
      });
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function httpGetJson(url, options) {
  const text = await httpGet(url, options);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON from ${url}: ${text.slice(0, 120)}`);
  }
}

// 央视部分老旧分集 URL（日期路径过期）不会返回 HTTP 3xx，而是返回一个只有
// window.location.href='...' 的极小 HTML 跳转桩页。fetch() 不会执行 JS，
// 于是页面里既没有 guid 也没有 meta，stream 解析会静默返回 0 条。
// 这里只对「轻量跳转桩页」做跟随，避免误伤正文页里条件性的 location 赋值。
function extractRedirectTarget(html, baseUrl) {
  if (!html || html.length > 4000) return null;
  const patterns = [
    /window\s*\.\s*location\s*\.\s*href\s*=\s*['"]([^'"]+)['"]/i,
    /\blocation\s*\.\s*href\s*=\s*['"]([^'"]+)['"]/i,
    /\blocation\s*\.\s*replace\s*\(\s*['"]([^'"]+)['"]/i,
    /window\s*\.\s*location\s*=\s*['"]([^'"]+)['"]/i,
    /<meta[^>]*http-equiv=["']refresh["'][^>]*content=["'][^"']*?\burl\s*=\s*([^;"'\s>]+)/i
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (!m || !m[1]) continue;
    try {
      const target = new URL(m[1], baseUrl).href;
      return target === baseUrl ? null : target;
    } catch (e) { return null; }
  }
  return null;
}

// 抓取 HTML 页面并跟随 JS / meta-refresh 跳转，返回最终页面与跳转链。
async function httpGetPage(url, { timeout = 15000, ttl = 0, maxRedirects = 5, noRetry = false } = {}) {
  let current = url;
  const redirects = [];
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const html = await httpGet(current, { timeout, ttl, noRetry });
    const target = extractRedirectTarget(html, current);
    if (!target) return { html, finalUrl: current, redirects };
    redirects.push({ from: current, to: target });
    logger.info('REDIRECT', `← 页面 JS 跳转 ${redirects.length}/${maxRedirects}: ${current} → ${target}`, {
      from: current, to: target, hop: redirects.length, upstreamUrl: current
    });
    current = target;
  }
  throw new Error(`页面 JS 跳转超过 ${maxRedirects} 次: ${url}`);
}

// 简易并发池：按并发上限执行任务，返回与输入顺序一致的结果
async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const i = cursor++;
      if (i >= items.length) break;
      try {
        results[i] = await mapper(items[i], i);
      } catch (e) {
        results[i] = { __error: true, message: e.message };
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

module.exports = { httpGet, httpGetJson, httpGetPage, extractRedirectTarget, cacheGet, cacheSet, mapLimit, UA };
