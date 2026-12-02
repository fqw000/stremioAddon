/**
 * 线路 provider 分类与"官方源优先"排序。
 *
 * ★ 官方源 = tips 含"官方"的 parse_ 令牌型线路；其余 rym3u8 等是 catvod 资源站。
 *
 * ★ 数据完整性（用户实证 2026-12）：
 *   movie/detail 的 play_from 只返回"线路清单"，每条线路 list 多数为空；
 *   真正分集地址必须逐个 from_code 调 movie_addr/list 拉取（IPA / 网页 555k22.com 行为）。
 *   本模块 resolveAllProviders() 并发拉取全部线路，再按单集过滤/解析官方令牌。
 */

// official=true 表示"官方源"(parse_ 令牌型)；direct=true 表示 catvod 直连资源
export const PROVIDER_META = {
  // ===== 官方源（parse_ 令牌型，优先）=====
  bilibili:    { name: '哔哩哔哩·官方',   official: true,  direct: false },
  youku:       { name: '优酷·官方',       official: true,  direct: false },
  rrys:        { name: '人人影视·官方',   official: true,  direct: false },
  bytedance:   { name: '高清-官方线路B',  official: true,  direct: false },
  cloudflare:  { name: '官方线路-C',      official: true,  direct: false },
  'cloudflare-4k': { name: '4K-官方线路C', official: true, direct: false },
  'yun-1080':  { name: '1080P-官方Y',     official: true,  direct: false },
  Dong:        { name: '高清-官方线路D',  official: true,  direct: false },
  iqiyi:       { name: '爱奇艺·官方',     official: true,  direct: false },
  tx:          { name: '腾讯视频·官方',   official: true,  direct: false },
  mgtv:        { name: '芒果TV·官方',     official: true,  direct: false },
  lv5:         { name: '尊享4K·官方',     official: true,  direct: false },
  // ===== catvod 资源站直连（备选）=====
  rym3u8:      { name: '如意线路',   official: false, direct: true },
  dyttm3u8:    { name: '天堂线路',   official: false, direct: true },
  modum3u8:    { name: '魔都线路',   official: false, direct: true },
  bfzym3u8:    { name: '暴风线路',   official: false, direct: true },
  snm3u8:      { name: '索尼线路',   official: false, direct: true },
  lzm3u8:      { name: '量子线路',   official: false, direct: true },
  xiguam3u8:   { name: '西瓜线路',   official: false, direct: true },
  wsym3u8:     { name: '无水印线路', official: false, direct: true },
  mzm3u8:      { name: '魔爪线路',   official: false, direct: true },
  jsm3u8:      { name: '极速线路',   official: false, direct: true },
  subm3u8:     { name: '速播线路',   official: false, direct: true },
  xlm3u8:      { name: '新浪线路',   official: false, direct: true },
  hnm3u8:      { name: '红牛线路',   official: false, direct: true },
  ffm3u8:      { name: '非凡线路',   official: false, direct: true },
  rrmj:        { name: '4K-MJ',      official: false, direct: false },
};

/** 供 configure 页面展示的 provider 列表 */
export function allProviders() {
  return Object.entries(PROVIDER_META).map(([code, m]) => ({
    code, name: m.name, direct: m.direct, official: m.official,
  }));
}

/** 取 provider 元数据，未知 code 按规则推断（tips 含官方也算官方源） */
export function providerInfo(code, name = '', tips = '') {
  if (PROVIDER_META[code]) return { code, ...PROVIDER_META[code] };
  const official = /官方|official/i.test(`${name} ${tips}`);
  const direct = /m3u8/i.test(code || '') || /m3u8/i.test(name || '');
  return { code, name: name || code, official, direct };
}

/** play_url 是否为可直接播放的 http(s) m3u8/m3u/mp4 */
export function isDirectPlayUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url) && /\.(m3u8?|mp4)(\?|$)/i.test(url);
}

/**
 * HLS 去广告代理（用户指定）：把 catvod 的 m3u8 直链包一层代理再返回。
 *   例：https://v.lzcdn27.com/x/index.m3u8
 *     → https://hls.wangqifei.eu.org/hls?url=https://v.lzcdn27.com/x/index.m3u8
 * 只对 m3u8/m3u 生效（代理只处理 HLS 清单，mp4 直连保持原样）；
 * 已带代理前缀的不重复包装（幂等）。
 */
const HLS_PROXY = 'https://hls.wangqifei.eu.org/hls?url=';
export function proxyHlsUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return url;
  if (!/\.m3u8?(\?|$)/i.test(url)) return url;          // 仅 m3u8/m3u
  if (url.startsWith(HLS_PROXY)) return url;             // 幂等：不重复包
  return HLS_PROXY + url;
}

/** 是否为官方源 parse_ 令牌 */
export function isParseToken(url) {
  return typeof url === 'string' && url.startsWith('parse_');
}

import { addrList, parseAddr } from './dyls.js';
import { normalizeEpisode } from './ids.js';

// 解析缓存：token -> {url, ts}，直链 5 分钟有效期
const RESOLVE_CACHE = new Map();
const CACHE_TTL = 5 * 60 * 1000;
// 线路分集缓存：movieId|code -> {list, ts}，避免同一影片多集重复拉线路（5 分钟）
const LINE_CACHE = new Map();
const LINE_TTL = 5 * 60 * 1000;

async function resolveOfficial(token, code, log, reqId) {
  const hit = RESOLVE_CACHE.get(token);
  if (hit && Date.now() - hit.ts < CACHE_TTL && hit.url) return hit.url;
  log?.info('PROVIDER', reqId, '解析官方令牌', { code, token: token.slice(0, 24) });
  const url = await parseAddr(code, token);
  if (url) RESOLVE_CACHE.set(token, { url, ts: Date.now() });
  else log?.warn('PROVIDER', reqId, '官方令牌解析失败', { code });
  return url;
}

/**
 * 拉取指定线路的分集列表（带缓存）。detail.list 为空时走 movie_addr/list。
 */
async function getLineEpisodes(movieId, pf, log, reqId) {
  // 先复用 detail 已带数据的线路
  if ((pf.list || []).length) return pf.list;
  const key = `${movieId}|${pf.code}`;
  const hit = LINE_CACHE.get(key);
  if (hit && Date.now() - hit.ts < LINE_TTL) return hit.list;
  const list = await addrList(movieId, pf.code);
  if (list.length) LINE_CACHE.set(key, { list, ts: Date.now() });
  else if (log) log.warn('PROVIDER', reqId, 'movie_addr/list 空/失败', { code: pf.code });
  log?.info('PROVIDER', reqId, 'movie_addr/list', { code: pf.code, count: list.length });
  return list;
}

/**
 * 可用度权重（用户实证 2026-12，LZ65D 单集逐线路实测）：
 *   bytedance / cloudflare / cloudflare-4k / rrys 解析成功；lv5 / yun-1080 / qiyi 失败。
 *   权重越高越优先请求，目的是让"大概率能出可播直链"的线路排在前面，
 *   配合提前终止，用最少的两步请求（list→parse）凑够可播官方源。
 * 未在表中的官方源给默认权重 50，catvod 资源站统一排最后。
 */
const OFFICIAL_WEIGHT = {
  bytedance: 100, 'cloudflare-4k': 95, cloudflare: 90, rrys: 85,
  iqiyi: 70, qiyi: 70, tx: 65, mgtv: 65, youku: 60,
  Dong: 55, bilibili: 55, lv5: 40, 'yun-1080': 35,
};

/** 线路优先级：官方源（按实测权重）优先，catvod 资源站垫底 */
function linePriority(pf, info) {
  if (info.official || /官方/i.test(pf.tips || '')) return (OFFICIAL_WEIGHT[pf.code] ?? 50) + 1000;
  return info.direct ? 10 : 0;
}

/**
 * 把 detail 转成 Stremio stream 数组。
 *
 * ★ 单集铁律：一次请求只对应一集，绝不返回 parse_ 占位或整剧集。
 * ★ 提速策略（用户设计 2026-12）：
 *   1) 官方源前置 + 按可用度排序，先请求"大概率可播"的线路；
 *   2) 每条线路两步：movie_addr/list 拿分集 → (若 parse_) movie_addr/parse 换直链；
 *   3) 两条流水线并行推进：官方源流水线边拉边解析，catvod 流水线只拉 list；
 *   4) 提前终止：一旦累计可播官方源 >= targetOfficial，停止拉取后续线路，
 *      已发起的请求自然收敛，不再新增请求。
 *   保留 catvod 兜底：官方源不足阈值时把资源站直链一并返回。
 *
 * @param {object} detail   movie/detail 返回的 data
 * @param {string[]|null} enabledProviders  启用的 code；null=全部
 * @param {number|null} episode  指定集号；null=全部
 * @param {object} opts  { movieId, log, reqId, targetOfficial? }
 */
export async function detailToStreams(detail, enabledProviders = null, episode = null, opts = {}) {
  const { movieId, log, reqId } = opts;
  const targetOfficial = Number.isInteger(opts.targetOfficial) && opts.targetOfficial > 0
    ? opts.targetOfficial : 2; // 默认凑够 2 个可播官方源即提前终止
  const BATCH = 4; // 上游限流实测：全并发 20 路 17 个 502；分批 4 路 0 失败
  const pfs = detail?.play_from || [];

  // 只保留启用线路并排序：官方源（高权重在前）→ catvod
  const chosen = pfs
    .filter(pf => !enabledProviders || enabledProviders.includes(pf.code))
    .map(pf => ({ pf, info: providerInfo(pf.code, pf.name, pf.tips) }))
    .sort((a, b) => linePriority(b.pf, b.info) - linePriority(a.pf, a.info));

  const official = [];   // 已解析成可播直链的官方源
  const catvod = [];     // 资源站直连
  let officialOk = 0;
  let usedLines = 0;
  let stoppedEarly = false;

  // ★ 单一流水线，按优先级顺序推进：每批先 list 拿分集，
  //   官方源的 parse_ 立即解析。累计够 targetOfficial 就停止拉后续线路。
  for (let i = 0; i < chosen.length; i += BATCH) {
    if (officialOk >= targetOfficial) { stoppedEarly = true; break; }
    const batch = chosen.slice(i, i + BATCH);
    const partial = await Promise.all(batch.map(async ({ pf, info }) => {
      const eps = await getLineEpisodes(movieId || detail.id, pf, log, reqId);
      return { pf, info, eps };
    }));
    usedLines += batch.length;

    // 收集本批当前集的候选（含官方 parse_ 与 catvod 直连），再并发解析官方令牌
    const parseTasks = [];
    for (const { pf, info, eps } of partial) {
      for (const ep of (eps || [])) {
        if (episode !== null) {
          const epNum = normalizeEpisode(ep.episode_name ?? ep.episode);
          if (epNum !== episode) continue;
        }
        const url = ep.play_url || '';
        const label = `${pf.name || info.name}${ep.episode_name ? ' · ' + ep.episode_name : ''}`;
        if (isParseToken(url)) {
          const gov = info.official || /官方/i.test(pf.tips || '');
          const stream = {
            name: `${gov ? '⭐ ' : ''}${label}`,
            title: `${label}｜解析中`,
            url,
            behaviorHints: { notWebReady: false, bingeGroup: pf.code },
            _official: gov, _ok: false,
          };
          parseTasks.push({ stream, token: url, code: pf.code, label });
        } else if (isDirectPlayUrl(url)) {
          catvod.push({
            name: label,
            title: `${label}｜资源站`,
            url: proxyHlsUrl(url), // catvod m3u8 统一走 HLS 去广告代理
            behaviorHints: { notWebReady: false, bingeGroup: pf.code },
          });
        }
      }
    }

    // 本批官方令牌并发解析（两步的第二步），解析成功即计入可播数
    await Promise.all(parseTasks.map(async ({ stream, token, code, label }) => {
      const playable = await resolveOfficial(token, code, log, reqId);
      if (playable) {
        stream.url = playable;
        stream.title = `${label}｜官方源`;
        stream._ok = true;
        official.push(stream);
        officialOk++;
      }
    }));
  }

  const all = [
    ...official.filter(s => s._ok && /^https?:\/\//i.test(s.url)),
    ...catvod,
  ].map(({ _official, _ok, ...s }) => s);
  log?.info('PROVIDER', reqId, 'stream 汇总', {
    official: officialOk, catvod: catvod.length, linesUsed: usedLines,
    targetOfficial, stoppedEarly, totalLines: chosen.length,
  });
  return all.filter(s => typeof s.url === 'string' && /^https?:\/\//i.test(s.url));
}
