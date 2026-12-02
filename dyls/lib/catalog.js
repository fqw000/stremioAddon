/**
 * Catalog 生成：把站内板块/热搜转成 Stremio MetaPreview 数组。
 *
 * 可用 catalog（id -> 说明）：
 *   dyls_all / dyls_movie / dyls_series / dyls_anime / dyls_variety / dyls_new / dyls_hot
 *   dyls_search  搜索专用（manifest 里带 search extra）
 *
 * ★ 数据完整性（用户实证）：index_recommend 每板块只给 9 条、且条目几乎不带 type/年份；
 *   板块标题才是可靠的类型来源（近期热门电影/剧/动漫/综艺）。toMetaPreview 接受
 *   sectionTitle 参数补全 type，避免电影被误判为剧集。
 */
import { recommend, ranking, search, screenList } from './dyls.js';
import { toStremioId } from './ids.js';

/** 站内 type_name / 板块标题 -> Stremio type */
export function toStremioType(typeName, sectionTitle = '') {
  const t = `${typeName || ''} ${sectionTitle || ''}`;
  if (/动漫|anime/i.test(t)) return 'series';
  if (/综艺|variety|纪录/i.test(t)) return 'series';
  if (/电影|movie|Netflix/i.test(t)) return 'movie';
  if (/剧|series|drama/i.test(t)) return 'series';
  return 'series';
}

// 官方规范要求 MetaPreview.poster 必填且非空；真正没封面时才用占位图兜底。
const FALLBACK_POSTER = 'https://via.placeholder.com/300x450.png?text=Dyls';

/** 站内影片条目 -> MetaPreview（id 统一加 dyls: 前缀，sectionTitle 补类型） */
export function toMetaPreview(x, sectionTitle = '', forceType = null) {
  const sid = x.id || x.click || '';
  const id = toStremioId(sid);
  const name = x.name || x.title || '';
  const type = forceType || toStremioType(x.type_name || x.type || '', sectionTitle || x.section || '');
  // 封面字段优先级：image（实测主字段）> cover > poster > cover_url > img
  const poster = x.image || x.cover || x.poster || x.cover_url || x.img || FALLBACK_POSTER;
  const imdbRating = x.score && x.score !== '0.0' ? String(x.score) : undefined;
  return {
    id, type, name, poster,
    description: x.content || x.blurb || x.sub_title || x.dynamic || '',
    releaseInfo: String(x.year || ''),
    ...(imdbRating ? { imdbRating } : {}),
    links: [],
    behaviorHints: { defaultVideoId: id },
  };
}

/** 板块标题 -> catalog 分类 */
function sectionGroup(title) {
  const t = String(title || '');
  if (/电影|Netflix/i.test(t)) return 'movie';
  if (/动漫/i.test(t)) return 'anime';
  if (/综艺|纪录/i.test(t)) return 'variety';
  if (/剧/i.test(t)) return 'series';
  if (/最新上线|carousel/i.test(t)) return 'new';
  return 'other';
}

/** 汇总推荐板块，按 group 过滤（透传板块标题补类型） */
async function collectByGroup(groupFilter) {
  const sections = await recommend();
  const seen = new Set();
  const out = [];
  for (const sec of sections) {
    const g = sec.layout === 'index_recommend_carousel' ? 'new' : sectionGroup(sec.title);
    if (groupFilter && groupFilter !== 'all' && g !== groupFilter) continue;
    for (const x of (sec.list || [])) {
      let id = x.id || x.click;
      // 轮播广告位 click 是外链 URL，跳过
      if (!id || /^https?:\/\//i.test(String(id))) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(toMetaPreview({ ...x, section: sec.title || '' }));
    }
  }
  return out;
}

// 每个 catalog 的懒加载分类（movie/screen/list 的 class 字段，实测有效值）。
// 电影/综艺的具体 class 名用通用标签（动作/喜剧/真人秀/脱口秀），total 均 1000，
// 与 IPA 分类页"查看更多"一致。
const LAZY_CLASSES = {
  dyls_all:    ['电视剧', '动作', '动漫', '真人秀', '喜剧', '纪录'],
  dyls_movie:  ['动作', '喜剧', '科幻', '爱情', '剧情', '院线'],
  dyls_series: ['电视剧', '剧集', '连续剧'],
  dyls_anime:  ['动漫', '动画'],
  dyls_variety:['真人秀', '脱口秀', '娱乐', '访谈'],
  dyls_new:    ['电视剧', '动作', '动漫'],
};

export const CATALOGS = {
  dyls_all:    { name: '电影猎手·全部推荐', group: 'all' },
  dyls_movie:  { name: '电影猎手·电影',     group: 'movie' },
  dyls_series: { name: '电影猎手·剧集',     group: 'series' },
  dyls_anime:  { name: '电影猎手·动漫',     group: 'anime' },
  dyls_variety:{ name: '电影猎手·综艺',     group: 'variety' },
  dyls_new:    { name: '电影猎手·最新上线', group: 'new' },
  dyls_hot:    { name: '电影猎手·热搜',     group: 'hot' },
  dyls_search: { name: '电影猎手·搜索',     group: 'search' },
};

/**
 * 生成指定 catalog id 的 MetaPreview 列表。
 * ★ 懒加载（用户 IPA 抓包实证）：skip>0 时用 movie/screen/list 按 class+page 拉全量，
 *   与 IPA "查看更多"一致；skip=0 仍用 index_recommend 精选板块（首屏更快）。
 * @param {object} opts  { query, skip, log, reqId }
 */
export async function buildCatalog(catalogId, opts = {}) {
  const conf = CATALOGS[catalogId];
  if (!conf) return [];
  if (conf.group === 'hot') return buildHotCatalog();
  if (conf.group === 'search') return opts.query ? buildSearch(opts.query) : [];

  const skip = Math.max(0, parseInt(opts.skip, 10) || 0);
  if (skip > 0) return buildLazyCatalog(catalogId, skip, opts);
  return collectByGroup(conf.group);
}

/** 分类懒加载：把 skip 换算成 (class, page)，拉一页（30 条） */
async function buildLazyCatalog(catalogId, skip, opts = {}) {
  const classes = LAZY_CLASSES[catalogId] || LAZY_CLASSES.dyls_all;
  const PAGE_SIZE = 30;
  // class 轮换：每 30 条换一个分类，同一分类翻页递增
  const batchIndex = Math.floor(skip / PAGE_SIZE);
  const className = classes[batchIndex % classes.length];
  const page = Math.floor(batchIndex / classes.length) + 1;
  opts.log?.info('CATALOG', opts.reqId, '懒加载 screen/list', { catalogId, className, page, skip });
  const res = await screenList(className, page, PAGE_SIZE);
  // screen/list 条目不带 type_name，按目录 group 强制类型（电影目录=movie，其余=series）
  const forceType = CATALOGS[catalogId]?.group === 'movie' ? 'movie'
    : (catalogId === 'dyls_movie' ? 'movie' : 'series');
  const seen = new Set();
  const out = [];
  for (const x of (res.list || [])) {
    const id = x.id || x.click;
    if (!id || /^https?:\/\//i.test(String(id)) || seen.has(id)) continue;
    seen.add(id);
    out.push(toMetaPreview({ ...x, section: className }, className, forceType));
  }
  return out;
}

/** 搜索：用 movie/search 全量结果（字段完整），去重 */
export async function buildSearch(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const list = await search(q, 4, 12000);
  const seen = new Set();
  const out = [];
  for (const x of (list || [])) {
    const id = x.id || x.click;
    if (!id || /^https?:\/\//i.test(String(id)) || seen.has(id)) continue;
    seen.add(id);
    out.push(toMetaPreview(x));
  }
  return out;
}

/** 热搜：热搜词 -> 逐词搜索取首条（限 12 个，控制耗时） */
async function buildHotCatalog() {
  const data = await ranking();
  const sections = Array.isArray(data) ? data : (data.data || []);
  const words = [];
  for (const sec of sections) for (const x of (sec.list || [])) {
    if (x.word) words.push(x.word);
  }
  const picked = words.slice(0, 12);
  const results = await Promise.all(picked.map(async (w) => {
    try {
      const list = await search(w, 2, 8000);
      return list.length ? toMetaPreview(list[0]) : null;
    } catch { return null; }
  }));
  const seen = new Set();
  return results.filter(x => x && x.id && !seen.has(x.id) && seen.add(x.id));
}
