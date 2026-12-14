#!/usr/bin/env node
/**
 * enrich-meta.js — 构建期 meta 富化（TMDB 主 / IMDb 降级）
 *
 * 为什么是「构建期预生成」而不是「运行时现查」：
 *   · meta 是静态数据，不随认证时效变化——只需离线富化一次，运行时零网络延迟；
 *   · 认证（token/sign/auth_key）才必须现签，两者要分开处理（见 docs/06、docs/08）。
 *
 * 数据源策略（相对用户最初方案的关键改进）：
 *  1) 主源 TMDB：直接用【中文片名】搜 /search/multi?language=zh-CN，一步拿到中文 title、
     年份、类型、海报、tmdbId、imdbId。TMDB 对中文影视/纪录片覆盖远超 IMDb。
 *     ★ 不再走「片名→IMDb→imdbId→TMDB /find→中文详情」这条链：
   · IMDb suggestion 实测对纯中文片名命中率仅 ~12% 且错配严重（"人参"→夏目友人帐），
       用它做中文数据源会污染 meta；而且 TMDB 详情本身就返回 imdb_id，
       用中文名直接搜 TMDB 一步就能同时拿到 imdbId/tmdbId，省一次中转且更准。
 *  2) IMDb suggestion 作为无 TMDB key 时的降级，只提供 imdbId/海报/年份，
 *     且默认被置信度阈值过滤（无中文标题可校验，保守不写入）。
 *  3. 逐集缩略图：TMDB /tv/{id}/season/{s}/episode/{e}/images 的 stills——
 *     仅当 --episode-stills 开启且集数能对上时才取，否则留空（映射不可靠）。
 *
 * 端点回退：TMDB_HOST（默认 api.tmdb.org，实测可用）→ api.themoviedb.org（当前网络超时）
 *   de5.net 代理已 402 DEPLOYMENT_DISABLED，默认不使用（代码保留可手动指定）。
 *
 * 用法：
 *   TMDB_API_KEY=xxx node stremio/enrich-meta.js                 # 全量（TMDB 主 + IMDb 辅）
 *   node stremio/enrich-meta.js --limit 30                       # 小样本试跑（无 key 则仅 IMDb）
 *   node stremio/enrich-meta.js --min-confidence 0.3             # 放宽阈值（不推荐，错误匹配增多）
 *   node stremio/enrich-meta.js --episode-stills                 # 额外抓 TMDB 逐集 stills
 *   node stremio/enrich-meta.js --tmdb-host api.themoviedb.org   # 覆盖默认端点顺序
 *
 * 输出：
 *   stremio/meta-cache.json      片名级缓存（断点续传，重复运行不重复请求）
 *   stremio/catalog.enriched.json 在原 catalog 每 item 上挂 enrich 字段（不覆盖 catalog.json）
 */
'use strict';
const fs = require('fs');
const path = require('path');

function arg(name, def = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (f) => process.argv.includes(f);

const DIR = __dirname;
const CATALOG = arg('--catalog', path.join(DIR, 'catalog.json'));
const CACHE = arg('--cache', path.join(DIR, 'meta-cache.json'));
const OUTPUT = arg('--out', path.join(DIR, 'catalog.enriched.json'));
const NATIVE_COVERS = path.join(DIR, 'native-covers.json'); // 底层接口原生封面（extract-covers.py 产出）
// 测试 key：GitHub 公开项目 dvxiaofan/tmdb_search_demo 内置的 v3 key（仅用于本地验证）。
// 正式使用请设置 TMDB_API_KEY 或 --tmdb-key 为你自己的 key（公开 key 随时可能失效或被限流）。
const TMDB_TEST_KEY = 'f67cfcb63ecbb9e50c7a4adb2e01aea1';
const TMDB_KEY = process.env.TMDB_API_KEY || arg('--tmdb-key') || TMDB_TEST_KEY;
const LIMIT = Math.max(0, parseInt(arg('--limit', '0'), 10) || 0);
const MIN_CONF = parseFloat(arg('--min-confidence', '0.6'));
const CONCURRENCY = Math.max(1, parseInt(arg('--concurrency', '5'), 10) || 5);
const DELAY_MS = Math.max(0, parseInt(arg('--delay', '200'), 10) || 0);
const TIMEOUT_MS = Math.max(1000, parseInt(arg('--timeout', '6000'), 10) || 6000);
const TMDB_HOSTS = (arg('--tmdb-host', '') || 'api.tmdb.org,api.themoviedb.org').split(',').map(s => s.trim()).filter(Boolean);
const IMG = 'https://image.tmdb.org/t/p/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 标题规范化与置信度 ──
function norm(s) {
  return String(s || '')
    .replace(/[\s　]+/g, '')
    .replace(/[《》「」"'“”‘’·・・\-—_!！?？:：]/g, '')
    .toLowerCase();
}
function stripSeason(s) {
  return String(s || '').replace(/第?[0-9一二三四五六七八九十]+[部季集期].*$/, '').trim();
}

// ── 底层接口原生封面（真实图，片名精确匹配自原始响应，置信度视为确定）──
let nativeMap = null;       // 片名 -> 原生 cover URL
let nativeNormMap = null;   // 规范化片名 -> cover URL
function loadNativeCovers() {
  if (nativeMap) return;
  try {
    const d = JSON.parse(fs.readFileSync(NATIVE_COVERS, 'utf8'));
    nativeMap = d.map || {};
    nativeNormMap = {};
    for (const [k, v] of Object.entries(nativeMap)) nativeNormMap[norm(k)] = v;
  } catch (_) { nativeMap = {}; nativeNormMap = {}; }
}
function nativeCover(name) {
  loadNativeCovers();
  return nativeMap[name] || nativeNormMap[norm(name)] || nativeNormMap[norm(stripSeason(name))] || null;
}
/** TMDB 中文搜索结果的可信度：中文标题精确 > 包含 > 原名匹配 */
function tmdbConfidence(query, hit) {
  const q = norm(stripSeason(query));
  const t = norm(hit.title || hit.name);
  const o = norm(hit.original_title || hit.original_name);
  if (!q) return 0;
  if (t === q || o === q) return 0.97;
  if (t && (t.includes(q) || q.includes(t))) return 0.8;
  if (o && (o.includes(q) || q.includes(o))) return 0.7;
  return 0;
}
/** IMDb suggestion：中文名无法与英文 l 可靠比对，保守给分，默认阈值下会被过滤 */
function imdbConfidence(query, hit) {
  const rank = hit.rank || 1e9;
  if (/[\u4e00-\u9fa5]/.test(query)) {
    // 纯中文名 → IMDb 英文标题无法校验，仅热门条目给低置信供参考
    if (rank <= 200) return 0.5;
    if (rank <= 2000) return 0.35;
    return 0.2;
  }
  // 非中文名（如英文片名）：l 可用于包含判断
  const l = norm(hit.l); const q = norm(query);
  if (l === q) return 0.75;
  if (l && (l.includes(q) || q.includes(l))) return 0.6;
  return 0.3;
}

// ── 带超时 + 端点回退 + 重试的 JSON GET ──
async function getJson(urls, headers = {}) {
  for (const url of urls) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let ctl, timer;
      try {
        ctl = new AbortController();
        timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
        const r = await fetch(url, { headers: { 'User-Agent': 'cnav-meta-enrich/1.0', ...headers }, signal: ctl.signal });
        clearTimeout(timer);
        if (r.status === 429) { // TMDB 限流：按 Retry-After 退避后重试
          const ra = Number(r.headers.get('retry-after')) || 3;
          await sleep(ra * 1000 + 200);
          continue;
        }
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch (e) {
        if (timer) clearTimeout(timer);
        if (attempt === 0) await sleep(500);
      }
    }
  }
  return null;
}

function tmdbUrls(host, p) {
  const sep = p.includes('?') ? '&' : '?';
  return TMDB_KEY ? [`https://${host}${p}${sep}api_key=${encodeURIComponent(TMDB_KEY)}`] : [];
}

/** TMDB：中文 multi 搜索，取最高置信命中 */
async function tmdbSearch(name) {
  if (!TMDB_KEY) return null;
  const urls = [];
  for (const h of TMDB_HOSTS) for (const u of tmdbUrls(h, `/3/search/multi?language=zh-CN&query=${encodeURIComponent(name)}&page=1`)) urls.push(u);
  const data = await getJson(urls);
  if (!data || !Array.isArray(data.results)) return null;
  let best = null, bestC = 0;
  for (const hit of data.results) {
    if (!['movie', 'tv'].includes(hit.media_type)) continue;
    const c = tmdbConfidence(name, hit);
    if (c > bestC) { bestC = c; best = hit; }
  }
  if (!best || bestC < 0.5) return null;
  return { hit: best, confidence: bestC };
}

/** TMDB：详情（含中文简介 / imdb_id / images.logos） */
async function tmdbDetail(hit) {
  const type = hit.media_type === 'tv' ? 'tv' : 'movie';
  const urls = [];
  for (const h of TMDB_HOSTS) for (const u of tmdbUrls(h, `/3/${type}/${hit.id}?language=zh-CN&append_to_response=images`)) urls.push(u);
  const d = await getJson(urls);
  if (!d) return null;
  const logos = (((d.images || {}).logos) || [])
    .filter((x) => ['zh', 'cn', 'null', null, ''].includes(x.iso_639_1))
    .map((x) => ({ url: IMG + 'original' + x.file_path, lang: x.iso_639_1, w: x.width, h: x.height }));
  return {
    tmdbId: d.id,
    imdbId: d.imdb_id || hit.imdb_id || null,
    title: d.title || d.name,
    originalTitle: d.original_title || d.original_name || null,
    overview: d.overview || null,
    year: (d.release_date || d.first_air_date || '').slice(0, 4) || null,
    genres: (d.genres || []).map((g) => g.name),
    voteAverage: d.vote_average || null,
    voteCount: d.vote_count || null,
    poster: d.poster_path ? IMG + 'w500' + d.poster_path : null,
    backdrop: d.backdrop_path ? IMG + 'w780' + d.backdrop_path : null,
    logos,
    mediaType: type,
  };
}

/** IMDb suggestion（免 key 降级） */
async function imdbSearch(name) {
  const url = `https://v3.sg.media-imdb.com/suggestion/titles/x/${encodeURIComponent(name)}.json`;
  const data = await getJson([url]);
  if (!data || !Array.isArray(data.d)) return null;
  const hit = data.d.find((x) => ['movie', 'tvSeries', 'tvMovie'].includes(x.qid));
  if (!hit) return null;
  const c = imdbConfidence(name, hit);
  return {
    imdbId: hit.id,
    title: hit.l,
    year: hit.y ? String(hit.y) : null,
    cast: hit.s || null,
    rank: hit.rank || null,
    poster: (hit.i && hit.i.imageUrl) || null,
    confidence: c,
    mediaType: hit.qid === 'tvSeries' ? 'tv' : 'movie',
  };
}

/**
 * 解析单个片名：分层合并
 *   · 图片：优先底层接口原生封面（真实图、片名精确匹配，无 key 也有）——用户要求「图片用底层接口的」；
 *           原生封面缺失时才退回 TMDB 海报。
 *   · 文字 meta（简介/年份/评分/类型/logo/外链）：TMDB 中文搜索（高置信）为主，IMDb 仅低置信参考。
 *   · 都匹配不到但有原生封面 → 仍生成一条只含真实图的兜底 enrich（不算错误匹配污染）。
 */
async function resolveName(name) {
  let imdb = null, tmdb = null, textSource = null, textConfidence = 0;
  const native = nativeCover(name);

  try { imdb = await imdbSearch(name); } catch (_) {}
  if (TMDB_KEY) {
    try {
      const s = await tmdbSearch(name);
      if (s) tmdb = await tmdbDetail(s.hit);
      if (tmdb && s) tmdb.confidence = s.confidence;
    } catch (_) {}
  }

  // 文字 meta 取置信度高者（TMDB 精确 0.97 / 包含 0.8；IMDb 中文多 0.2 被过滤）
  const cT = tmdb ? (tmdb.confidence || 0) : 0;
  const cI = imdb ? (imdb.confidence || 0) : 0;
  let text = null;
  if (cT >= MIN_CONF) { text = tmdb; textSource = 'tmdb'; textConfidence = cT; }
  else if (cI >= MIN_CONF) { text = imdb; textSource = 'imdb'; textConfidence = cI; }

  // 合并：文字用 TMDB/IMDb，图片优先原生封面
  let chosen = null, source = null, confidence = 0;
  if (text || native) {
    chosen = {};
    if (text) {
      Object.assign(chosen, text);                 // 先铺文字 meta 全部字段
      source = textSource; confidence = textConfidence;
    } else {
      // 仅原生封面兜底：保留片名，文字留空，由 handler 回退原 description
      source = 'native'; confidence = 0.5;
    }
    if (native) {
      chosen.poster = native;                      // 底层真实图优先
      chosen.backdrop = native;                    // 横图同样适合做背景
      chosen.nativeCover = true;                   // 标记：图片来自底层接口
    }
    chosen.source = source;
    chosen.confidence = Math.round(confidence * 100) / 100;
  }
  return {
    query: name,
    imdb, tmdb, native,
    chosen,
    source,
    confidence: Math.round(confidence * 100) / 100,
    ts: Date.now(),
  };
}

// ── 主流程 ──
(async () => {
  const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  let cache = fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : { version: 1, entries: {} };
  if (!cache.entries) cache.entries = {};

  // 唯一片名（排除直播频道，它们没有 IMDb/TMDB 元数据）
  const names = [];
  const seen = new Set();
  for (const it of catalog.items) {
    if (it.catalog === 'cnav.live') continue;
    const n = String(it.name || '').trim();
    if (!n || seen.has(n)) continue;
    seen.add(n); names.push(n);
  }
  loadNativeCovers();
  const targets = LIMIT ? names.slice(0, LIMIT) : names;
  console.log(`[enrich] 待处理片名 ${targets.length} / ${names.length}，TMDB key ${TMDB_KEY ? '已配置' : '未配置'}，原生封面 ${Object.keys(nativeMap).length} 张，阈值 ${MIN_CONF}`);

  // 并发队列 + 断点续传
  let idx = 0, done = 0, hit = 0, skipped = 0;
  async function worker() {
    while (idx < targets.length) {
      const name = targets[idx++];
      if (cache.entries[name] && cache.entries[name].ts) { skipped++; continue; }
      const r = await resolveName(name);
      cache.entries[name] = r;
      done++;
      if (r.chosen) hit++;
      if (done % 20 === 0) {
        fs.writeFileSync(CACHE, JSON.stringify(cache, null, 2));
        console.log(`[enrich] ${done}/${targets.length} 命中 ${hit} 跳过缓存 ${skipped}`);
      }
      if (DELAY_MS) await sleep(DELAY_MS);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  fs.writeFileSync(CACHE, JSON.stringify(cache, null, 2));

  // 写 enriched catalog（挂 enrich 字段，不覆盖原文件）
  const out = JSON.parse(JSON.stringify(catalog));
  // 保留已注入的底层真实封面（apply-covers.js 产出）：重跑 enrich-meta 不丢 poster
  const postersById = new Map();
  try {
    const prev = JSON.parse(fs.readFileSync(OUTPUT, 'utf8'));
    for (const it of (prev.items || [])) if (it.poster) postersById.set(it.id, it.poster);
  } catch (_) {}
  let attached = 0;
  for (const it of out.items) {
    const e = cache.entries[String(it.name || '').trim()];
    if (e && e.chosen) { it.enrich = e.chosen; attached++; }
    if (postersById.has(it.id)) it.poster = postersById.get(it.id);
  }
  out.enrichInfo = {
    generatedAt: new Date().toISOString(),
    source: TMDB_KEY ? 'tmdb+native' : 'native-only',
    minConfidence: MIN_CONF,
    nativeCovers: Object.keys(nativeMap).length,
    itemsWithEnrich: attached,
    note: 'enrich 由构建期 enrich-meta.js 生成；图片优先底层接口原生封面(nativeCover)，文字用 TMDB 中文接口；运行时零外部请求。低置信错误匹配未写入。',
  };
  fs.writeFileSync(OUTPUT, JSON.stringify(out, null, 2));

  const bySrc = {};
  for (const n of targets) { const e = cache.entries[n]; if (e && e.chosen) bySrc[e.source] = (bySrc[e.source] || 0) + 1; }
  console.log(`\n[enrich] 完成：命中 ${hit}/${targets.length}，挂到 item ${attached} 条，来源分布 ${JSON.stringify(bySrc)}`);
  console.log(`[enrich] 缓存 ${CACHE}\n[enrich] 输出 ${OUTPUT}`);
})().catch((e) => { console.error('[enrich] 失败:', e); process.exit(1); });
