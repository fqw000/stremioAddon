/**
 * Stremio meta 端点：为剧集生成带 videos[] 的完整元数据，
 * 让 Stremio 显示"选集"列表，并用 <id>:<season>:<episode> 逐集请求 stream。
 * 这样 addon 每次只解析当前集的 parse_ 令牌，不再全量解析。
 *
 * ★ 单集规范化：detail 的 episode_name 是「第01集」中文格式，
 *   必须先用 normalizeEpisode 转成纯数字，videos.id 与 stream 回匹配才能对上。
 */
import { detail } from './dyls.js';
import { toStremioId, toSiteId, normalizeEpisode, parseVideoId } from './ids.js';

/** 从 detail 的 play_from 汇总所有集（按规范集号去重，优先取有播放地址的） */
function collectEpisodes(d) {
  const byNum = new Map();
  let seq = 0;
  for (const pf of (d?.play_from || [])) {
    for (const ep of (pf.list || [])) {
      let num = normalizeEpisode(ep.episode_name ?? ep.episode);
      if (num === null) {
        // "HD中字" 等无集号：单集内容，按出现顺序给稳定序号
        num = ++seq;
      }
      // 同一集号，优先保留有真实 play_url 的
      const prev = byNum.get(num);
      if (!prev || (!prev.play_url && ep.play_url)) {
        byNum.set(num, { num, ...ep, from_code: pf.code });
      }
    }
  }
  return [...byNum.values()].sort((a, b) => a.num - b.num);
}

/**
 * 生成 meta。<type> 为 movie/series，<id> 为站内短码（可能带 dyls: 前缀）。
 * movie：无 videos（单集，stream 用裸 id）
 * series：videos[] 每项 id = `<dyls:站内id>:1:<数字集号>`
 */
export async function buildMeta(type, id) {
  const siteId = toSiteId(id); // 站内裸 id（查 detail 用）
  const sid = toStremioId(id); // 统一带前缀的 Stremio id（返回给 Stremio 用）
  const d = await detail(siteId);
  if (!d) return null;
  const meta = {
    id: sid,
    type,
    name: d.name || '',
    poster: d.cover || d.image || '',
    background: d.cover || d.image || '',
    description: d.content || d.dynamic || '',
    releaseInfo: String(d.year || ''),
    imdbRating: d.score && d.score !== '0.0' ? String(d.score) : undefined, // 官方要求 string
    links: [],
  };

  const eps = collectEpisodes(d);
  if (type === 'series' && eps.length) {
    // 官方规范：released 必须是 ISO8601 且"日期未知时省略，不要发占位日期"。
    // 站内只有年份、无各集确切播出日期，故 video 不设 released。
    meta.videos = eps.map((ep) => ({
      id: `${sid}:1:${ep.num}`,
      title: `第 ${ep.num} 集`,
      season: 1,
      episode: ep.num,
    }));
  }
  return meta;
}

export { parseVideoId };
