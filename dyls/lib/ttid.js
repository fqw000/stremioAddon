/**
 * Stremio ttid (IMDb, tt#######) 兼容 —— 多语言别名匹配（借鉴 jpyy555）
 *
 * 链路：
 *   ttid → Cinemeta 拿原名/年份 → TMDB find 拿中文名 → TMDB alternative_titles 拿别名
 *        → 候选标题并发 search() 站内 → 按「中文优先 + 标题相似度 + 年份」选最佳站内 id
 *
 * 解决"英文原名匹配不到中文资源站"的核心问题：如 tt0109830 英文 Forrest Gump，
 * 站内是中文「阿甘正传」，直接搜英文名必然落空。
 *
 * ★ 红线：这里只做「ttid → 站内 id」的元数据解析，不取任何流；取流全在 stream 路由。
 *
 * TMDB key 来源（按优先级，绝不硬编码第三方 key）：
 *   1. globalThis.__TMDB_API_KEY（运行时注入）
 *   2. process.env.TMDB_API_KEY（configure 可让用户填，写进配置串 tk 字段）
 * 无 key 时降级为只用 Cinemeta 原名（旧行为），不报错。
 */
import { search } from './dyls.js';
import { toSiteId } from './ids.js';
import { getCache, setCache } from './cache.js';

const CINEMETA = 'https://v3-cinemeta.strem.io/meta';
const TMDB = 'https://tmdb.demojameson.de5.net/3'; // 社区公共反代；可换官方 api.themoviedb.org/3

function tmdbKey() {
  return (typeof globalThis !== 'undefined' && globalThis.__TMDB_API_KEY)
    || (typeof process !== 'undefined' && process.env?.TMDB_API_KEY)
    || '';
}

/** 规范化标题：小写、去非字母数字（保留中日韩字符） */
function norm(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
}
/** 中文字符占比优先级：纯中文 3 / 中文过半 2 / 其他 0 */
function titlePriority(t) {
  if (!t) return -1;
  const cn = (String(t).match(/[\u4e00-\u9fff]/g) || []).length;
  if (!cn) return 0;
  if (cn === String(t).length) return 3;
  return cn / String(t).length > 0.5 ? 2 : 0;
}

/** 从 Cinemeta 取 ttid 元数据，依次尝试 movie / series */
async function cinemetaMeta(ttid) {
  for (const type of ['movie', 'series']) {
    try {
      const r = await fetch(`${CINEMETA}/${type}/${ttid}.json`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (j?.meta?.name) return j.meta;
    } catch { /* next */ }
  }
  return null;
}

/** TMDB find：imdb_id → 中文标题 + tmdbId；失败返回 null（不影响降级） */
async function tmdbFind(ttid) {
  const key = tmdbKey();
  if (!key) return null;
  try {
    const r = await fetch(`${TMDB}/find/${ttid}?api_key=${key}&external_source=imdb_id&language=zh-CN`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    const m = j.movie_results?.[0] || j.tv_results?.[0];
    return m ? { title: m.title || m.name, tmdbId: m.id, media: j.movie_results?.[0] ? 'movie' : 'tv' } : null;
  } catch { return null; }
}

/** TMDB alternative_titles：拿全部别名（含中文/外文） */
async function tmdbAltTitles(tmdbId, media) {
  const key = tmdbKey();
  if (!key || !tmdbId) return [];
  try {
    const r = await fetch(`${TMDB}/${media}/${tmdbId}/alternative_titles?api_key=${key}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return [];
    const j = await r.json();
    const titles = j.titles || j.results || [];
    return [...new Set(titles.map(t => (t.title || '').trim()).filter(Boolean))];
  } catch { return []; }
}

/** 组装候选标题：中文优先，主标题保底，限量 6 个 */
function buildCandidates(mainTitle, originalTitle, alts) {
  const set = new Set();
  if (mainTitle) set.add(String(mainTitle).trim());
  if (originalTitle && originalTitle !== mainTitle) set.add(String(originalTitle).trim());
  for (const a of alts || []) if (a && a.trim()) set.add(a.trim());
  const sorted = [...set].sort((a, b) => titlePriority(b) - titlePriority(a));
  const limited = sorted.slice(0, 6);
  if (mainTitle && !limited.includes(String(mainTitle).trim())) limited.unshift(String(mainTitle).trim());
  return limited.slice(0, 6);
}

/**
 * 解析任意 id 为站内 id。
 * @returns { id, via: 'site'|'ttid'|'fail', title?, matched? }
 */
export async function resolveId(id) {
  if (!id) return { id: null, via: 'fail' };
  id = toSiteId(id);
  if (!/^tt\d+$/i.test(id)) return { id, via: 'site' }; // 站内短码，直接用

  const ck = `ttid:${id}`;
  const cached = await getCache('ttid', id);
  if (cached) return { ...cached, via: 'ttid', cached: true };

  const meta = await cinemetaMeta(id);
  if (!meta) return { id: null, via: 'fail', title: null };

  const originalTitle = meta.name;
  const year = String(meta.year || '').slice(0, 4);

  // 主标题 + 别名并行拉取（TMDB find → alt 有依赖，串行；与 Cinemeta 已并行不了，但两者整体只一次）
  const found = await tmdbFind(id);
  const mainTitle = found?.title || originalTitle;
  let alts = found?.tmdbId ? await tmdbAltTitles(found.tmdbId, found.media) : [];
  // Cinemeta aliases 若含中文也纳入（部分资源有）
  if (Array.isArray(meta.aliases)) {
    for (const a of meta.aliases) if (typeof a === 'string' && /[\u4e00-\u9fff]/.test(a)) alts.push(a);
  }

  const candidates = buildCandidates(mainTitle, originalTitle, alts);
  // 候选标题并发搜索，合并去重（同 id 只留一次）
  const resultsArrays = await Promise.all(candidates.map(t => search(t).catch(() => [])));
  const byId = new Map();
  for (const arr of resultsArrays) for (const x of arr) if (x?.id && !byId.has(x.id)) byId.set(x.id, x);
  const list = [...byId.values()];
  if (!list.length) return { id: null, via: 'fail', title: mainTitle };

  // 打分：标题精确/包含 + 中文候选命中加权 + 年份 + 站点评分
  const targetTitles = candidates.map(norm).filter(Boolean);
  let best = null, bestScore = -1;
  for (const x of list) {
    const nx = norm(x.name || x.title || '');
    let score = 0;
    if (targetTitles.includes(nx)) score += 120;          // 命中任一候选标题（含中文别名）
    else if (nx && targetTitles.some(t => t.includes(nx) || nx.includes(t))) score += 60;
    if (year && String(x.year || '').slice(0, 4) === year) score += 30;
    if (typeof x.score !== 'undefined' && !isNaN(parseFloat(x.score))) score += parseFloat(x.score);
    if (score > bestScore) { bestScore = score; best = x; }
  }
  if (!best) return { id: null, via: 'fail', title: mainTitle };

  const result = { id: best.id, via: 'ttid', title: mainTitle, matched: best.name, score: bestScore };
  setCache('ttid', id, { id: result.id, title: result.title, matched: result.matched }, 86400); // 24h
  return result;
}
