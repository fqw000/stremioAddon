/**
 * 站内 id / Stremio content id / 集号 统一规范化工具。
 *
 * 背景（用户实证）：
 *  - 站内 id 是 5 位短码（如 LZ65D），必须加统一前缀 dyls: 才能与 ttid 区分，
 *    并让 manifest 的 idPrefixes 不含空字符串（空前缀会匹配所有请求，徒增 addon 负担）。
 *  - detail 返回的 episode_name 是「第01集」这类中文格式，parseInt 会得到 NaN，
 *    必须先规范化成纯数字，meta 生成 videos 与 stream 回匹配必须用同一套规则。
 */

/** 站内 content id 统一前缀 */
export const SITE_PREFIX = 'dyls:';

/** Stremio content id -> 站内裸短码（兼容旧裸码链接） */
export function toSiteId(rawId) {
  let s = decodeURIComponent(String(rawId ?? '')).replace(/\.json$/, '').trim();
  if (s.startsWith(SITE_PREFIX)) s = s.slice(SITE_PREFIX.length);
  return s;
}

/** 站内裸短码 -> Stremio content id；ttid 原样返回 */
export function toStremioId(siteId) {
  const s = String(siteId ?? '').trim();
  if (!s) return s;
  if (s.startsWith(SITE_PREFIX) || /^tt\d+$/i.test(s)) return s;
  return SITE_PREFIX + s;
}

/**
 * episode_name -> 纯数字集号。
 *   "第01集"/"第1集" -> 1 ;  "1"/"01" -> 1 ;  "20250515先导片" -> 20250515
 *   无数字（如 "HD中字"）-> null，由调用方用序号兜底。
 */
export function normalizeEpisode(name) {
  const s = String(name ?? '').trim();
  if (!s) return null;
  let m = s.match(/第\s*(\d+)\s*集?/);
  if (m) return parseInt(m[1], 10);
  m = s.match(/^(\d+)/);
  if (m) return parseInt(m[1], 10);
  return null;
}

/** 从 stream id 解析 {baseId, season, episode}；兼容 dyls:XXX:1:3 与裸短码 */
export function parseVideoId(rawId) {
  const m = String(rawId ?? '').match(/^(.+?):(\d+):(\d+)$/);
  if (m) return { baseId: m[1], season: parseInt(m[2], 10), episode: parseInt(m[3], 10) };
  return { baseId: String(rawId ?? ''), season: null, episode: null };
}
