'use strict';

// ============================================================
// ttid → cctvid 映射
//
// 用途：Stremio 用一个 ID 向所有 addon 广播 stream 请求。本 addon 的
// manifest.idPrefixes 增加 'tt' 后，会收到来自 Cinemeta/其他 addon 的
// IMDB ID 请求。这里把它解析成 cctv 内部 ID，再交给原有 stream 链路。
//
// 方向：ttid → cctvid（以 IMDB 为准，避免把央视自制节目错配到无关影片）
//   1. 取 ttid 的权威中文片名（三源主备）：
//      a) nuvio catalog meta（zh-CN，最稳定）
//      b) TMDB 代理 find（zh-CN）
//      c) Cinemeta aliases 中文别名
//   2. 中文片名 → cctv searchCatalog 找候选节目
//   3. 名称清洗 + 相似度 + 年份校验，选出最匹配的 cctv 节目
//   4. 返回 encodeSeriesId(节目URL) 或 encode4KSeriesId(节目URL)
//
// 准确性优先：宁可返回 null（无源），也不错配到别的影片。
// ============================================================

const { httpGetJson, cacheGet, cacheSet, mapLimit } = require('./fetch');
const { searchCatalog, encodeSeriesId, encode4KSeriesId } = require('./cctv');
const logger = require('./logger');

const CINEMETA_HOST = 'https://v3-cinemeta.strem.io';
const TMDB_PROXY = 'https://tmdb.demojameson.de5.net';
const TMDB_KEY = 'e5c3c7269a147fee368c3649ddd98875';
// nuvio catalog（TMDB 数据 + zh-CN 配置），提供稳定的 ttid → 中文片名
const NUVIO_CATALOG = 'https://catalog.nuvio.tv/' +
  encodeURIComponent(JSON.stringify({ language: 'zh-CN', region: 'US' }));

const META_TTL = 7 * 24 * 3600 * 1000;
const MAP_TTL = 24 * 3600 * 1000;

// 独立缓存 Map：避免与 fetch.cacheGet 的 null 语义混淆
// 命中 = 有 key（value 可为 '' 表示确认无中文名）；未命中 = 无 key
const titleCache = new Map();

function cacheStringGet(key) {
  const hit = titleCache.get(key);
  if (!hit) return undefined;
  if (hit.expireAt <= Date.now()) { titleCache.delete(key); return undefined; }
  return hit.value;
}
function cacheStringSet(key, value, ttl) {
  titleCache.set(key, { value, expireAt: Date.now() + ttl });
}

// ---------------- 名称清洗与相似度 ----------------

// cctv 节目标题常见噪声：书名号、栏目前缀、集数后缀、结局/预告标记、4K 标记
const PREFIX_NOISE = [
  '4K专区', '电视剧', '纪录片', '动画片', '特别节目', '科教', '央视',
  ' cctv', 'CCTV', '高清', '完整版'
];
const SUFFIX_PATTERNS = [
  /第\s*[0-9一二三四五六七八九十百千]+\s*[集期]/g,
  /[（(]\s*(大结局|结局|完结|上集|下集|预告|片头|片尾)\s*[)）]/g,
  /(大结局|完结|预告|片头|片尾)$/g,
  /[（(][^)）]{0,8}[)）]\s*$/g   // 末尾短括号注释
];
const INNER_NOISE = [
  '国语', '粤语', '英语', '双语', '原声', '普通话', '中字', '中文字幕',
  '简体', '繁体', '高清', '超清', '蓝光', '完整版', '未删减', '加长版',
  '导演剪辑版', '精编版', '4K', '1080P', '720P'
];

/**
 * 名称清洗：针对 cctv 的脏标题
 * 例："《走向大西南》 第23集（大结局）" → "走向大西南"
 *     "电视剧《人民的选择》"            → "人民的选择"
 *     "《加油！小茉》"                  → "加油小茉"
 */
function cleanTitle(title) {
  if (!title) return '';
  let s = String(title);

  // 全角转半角（保留中文标点用于后续清理）
  s = s.replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

  // 提取书名号内内容（最可信的片名）
  const quoted = s.match(/[《<]([^》>]+)[》>]/);
  if (quoted && quoted[1].trim()) {
    s = quoted[1];
  } else {
    // 无书名号：去前后缀噪声
    for (const p of PREFIX_NOISE) {
      if (s.startsWith(p)) s = s.slice(p.length);
    }
    for (const re of SUFFIX_PATTERNS) s = s.replace(re, ' ');
  }

  // 去内部噪声词
  for (const w of INNER_NOISE) s = s.split(w).join(' ');

  // 只保留中文/英文字母/数字，其余（标点、空格）分隔
  s = s.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

/** 归一化用于比较：小写 + 去空格（中文按字，英文按词） */
function normalizeTitle(title) {
  const c = cleanTitle(title);
  return c.toLowerCase().replace(/\s+/g, '');
}

function bigrams(s) {
  const out = new Set();
  if (!s) return out;
  if (s.length === 1) { out.add(s); return out; }
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 标题相似度：0~1
 * - 清洗后完全相等 → 1.0
 * - 包含关系 → 高相似
 * - 中文 bigram Jaccard
 */
function titleSimilarity(a, b) {
  const na = normalizeTitle(a), nb = normalizeTitle(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    const short = na.length < nb.length ? na : nb;
    const long = na.length >= nb.length ? na : nb;
    return Math.max(0.85 * (short.length / long.length) + 0.15, 0.72);
  }
  return jaccard(bigrams(na), bigrams(nb));
}

function bestSimilarity(titles, candidate) {
  let best = 0;
  for (const t of titles || []) {
    const s = titleSimilarity(t, candidate);
    if (s > best) best = s;
  }
  return best;
}

// ---------------- ttid 中文片名（三源主备） ----------------

function isTtid(id) {
  return typeof id === 'string' && /^tt\d+$/.test(id.trim());
}

async function fetchCinemetaMeta(ttid) {
  const key = 'imdb:cinemeta:' + ttid;
  const hit = cacheStringGet(key);
  if (hit !== undefined) {
    if (!hit) return null;
    try { return JSON.parse(hit); } catch (e) { /* ignore */ }
  }

  for (const type of ['series', 'movie']) {
    try {
      const data = await httpGetJson(`${CINEMETA_HOST}/meta/${type}/${ttid}.json`, {
        timeout: 8000, ttl: 0
      });
      const meta = data && data.meta;
      if (!meta || !meta.name) continue;
      const out = {
        imdbId: ttid,
        type,
        name: meta.name,
        year: meta.year ? parseInt(meta.year, 10) : null,
        aliases: Array.isArray(meta.aliases) ? meta.aliases : [],
        cast: Array.isArray(meta.cast) ? meta.cast.slice(0, 15) : [],
        director: meta.director || null
      };
      cacheStringSet(key, JSON.stringify(out), META_TTL);
      return out;
    } catch (e) { /* 试下一个 type */ }
  }
  cacheStringSet(key, '', META_TTL);
  return null;
}

/** 主源：nuvio catalog meta（zh-CN），直接返回中文片名 */
async function fetchNuvioChineseTitle(ttid, meta) {
  const key = 'imdb:nuvio:' + ttid;
  const hit = cacheStringGet(key);
  if (hit !== undefined) return hit || null;

  let title = '';
  try {
    const type = meta && meta.type === 'movie' ? 'movie' : 'series';
    const data = await httpGetJson(`${NUVIO_CATALOG}/meta/${type}/${ttid}.json`, {
      timeout: 8000, ttl: 0
    });
    const m = data && data.meta;
    title = m ? (m.name || '') : '';
  } catch (e) { /* 失败走备源 */ }
  cacheStringSet(key, title, META_TTL);
  return title || null;
}

/** 备源：TMDB 代理（zh-CN） */
async function fetchTmdbChineseTitle(ttid) {
  const key = 'imdb:tmdb:' + ttid;
  const hit = cacheStringGet(key);
  if (hit !== undefined) return hit || null;

  let title = '';
  try {
    const data = await httpGetJson(
      `${TMDB_PROXY}/3/find/${ttid}?api_key=${TMDB_KEY}&external_source=imdb_id&language=zh-CN`,
      { timeout: 8000, ttl: 0 }
    );
    const r = (data && (data.movie_results || [])[0]) ||
              (data && (data.tv_results || [])[0]);
    title = r ? (r.title || r.name || '') : '';
  } catch (e) { /* 网络失败按无中文名处理 */ }
  cacheStringSet(key, title, META_TTL);
  return title || null;
}

/** 汇总 ttid 的所有候选片名（中文优先） */
async function collectTitles(ttid, meta) {
  const [nuvioTitle, tmdbTitle] = await Promise.all([
    fetchNuvioChineseTitle(ttid, meta),
    fetchTmdbChineseTitle(ttid)
  ]);

  const titles = [];
  const add = t => {
    const c = cleanTitle(t);
    if (c && !titles.some(x => normalizeTitle(x) === normalizeTitle(c))) titles.push(c);
  };
  // 中文源优先
  for (const a of (meta && meta.aliases) || []) {
    if (typeof a === 'string' && /[\u4e00-\u9fa5]/.test(a)) add(a);
  }
  add(nuvioTitle);
  add(tmdbTitle);
  // 英文名兜底（cctv 库多为中文，命中率低，但保留给外语节目）
  if (meta && meta.name) add(meta.name);
  return titles;
}

// ---------------- 核心：ttid → cctvid ----------------

async function resolveTtid(ttid, { timeout = 20000 } = {}) {
  const id = String(ttid || '').trim();
  if (!isTtid(id)) return null;

  const cacheKey = 'imdb:map:' + id;
  const cached = cacheGet(cacheKey);
  if (cached) {
    logger.info('IDMAP', 'ttid 映射缓存命中', { ttid: id, cctvId: cached });
    return cached;
  }

  const started = Date.now();
  const work = (async () => {
    // 1) IMDB 元数据
    const meta = await fetchCinemetaMeta(id);
    if (!meta) {
      logger.warn('IDMAP', 'Cinemeta 无此 ttid 元数据', { ttid: id });
      return null;
    }

    // 2) 候选片名（中文优先）
    const titles = await collectTitles(id, meta);
    logger.info('IDMAP', 'ttid 元数据就绪', {
      ttid: id, name: meta.name, year: meta.year, type: meta.type, titles
    });
    if (!titles.length) return null;

    // 3) 在 cctv 片库搜索（用清洗后的中文标题）
    const probes = titles.slice(0, 3);
    const searchResults = await mapLimit(probes, 3, async term => {
      try { return (await searchCatalog(term, 80)) || []; }
      catch (e) { return []; }
    });

    // 4) 合并候选 + 打分
    const seen = new Set();
    const candidates = [];
    for (const list of searchResults) {
      for (const al of list) {
        if (!al.url || seen.has(al.url)) continue;
        seen.add(al.url);
        const sim = bestSimilarity(titles, al.title);
        const candYear = al.year ? parseInt(al.year, 10) : null;
        let yearScore = 0;
        if (meta.year && candYear) {
          const diff = Math.abs(meta.year - candYear);
          yearScore = diff === 0 ? 0.2 : diff === 1 ? 0.1 : diff <= 3 ? 0.03 : -0.15;
        }
        candidates.push({ album: al, sim, yearScore, score: sim + yearScore });
      }
    }

    // 5) 严格阈值：标题相似度 >= 0.68（清洗后）
    const MIN_SIM = 0.68;
    candidates.sort((a, b) => b.score - a.score);
    const winner = candidates.find(c => c.sim >= MIN_SIM);

    if (!winner) {
      logger.warn('IDMAP', 'ttid 未在 cctv 片库找到高相似节目', {
        ttid: id, titles, candidates: candidates.slice(0, 6).map(c => ({
          title: c.album.title, clean: cleanTitle(c.album.title),
          sim: +c.sim.toFixed(2), score: +c.score.toFixed(2)
        }))
      });
      return null;
    }

    // 4K 专区节目用 4k 前缀（get4KCatalog 返回带 fc 字段）
    const is4K = !!winner.album.fc || /4K专区/.test(winner.album.description || '');
    const cctvId = is4K
      ? encode4KSeriesId(winner.album.url)
      : encodeSeriesId(winner.album.url);

    logger.info('IDMAP', 'ttid → cctvid 映射成功', {
      ttid: id, rawTitle: winner.album.title,
      matchedTitle: cleanTitle(winner.album.title),
      sim: +winner.sim.toFixed(2), score: +winner.score.toFixed(2), cctvId,
      durationMs: Date.now() - started
    });
    return cctvId;
  })();

  const result = await Promise.race([
    work,
    new Promise(resolve => setTimeout(() => resolve(null), timeout))
  ]);
  if (result) cacheSet(cacheKey, result, MAP_TTL);
  return result;
}

module.exports = {
  isTtid,
  resolveTtid,
  fetchCinemetaMeta,
  fetchNuvioChineseTitle,
  fetchTmdbChineseTitle,
  collectTitles,
  cleanTitle,
  normalizeTitle,
  titleSimilarity
};
