#!/usr/bin/env node
'use strict';
/**
 * apply-covers.js — 把底层接口全量真实封面注入最终目录（构建期，一步到位）
 *
 * 图片来源与优先级（用户要求「图片用底层接口返回的封面」）：
 *   直播频道 → native-covers.liveLogo[频道名]（216×216 台标，真实）
 *   影视     → native-covers.byVideoId[videoId]（取该 series 首个命中集）
 *              缺失时 → byName[归一片名] → 已有 TMDB enrich.poster → 无
 *   文字 meta（简介/年份/评分/logo）继续用 catalog.enriched.json 的 TMDB 富化。
 *
 * 输入：
 *   catalog.json            基础目录（静态，含 videos）
 *   catalog.enriched.json   TMDB 富化（可选；存在则保留其 enrich 字段）
 *   native-covers.json      fetch-covers.js 产出的全量封面索引
 * 输出：
 *   catalog.enriched.json   （覆盖）每条 item 增加 poster(真实URL) + 保留 enrich
 *
 * 用法：node stremio/apply-covers.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const DIR = __dirname;
const arg = (n, d = '') => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d; };

const BASE = arg('--catalog', path.join(DIR, 'catalog.json'));
const ENRICHED = arg('--enriched', path.join(DIR, 'catalog.enriched.json'));
const COVERS = arg('--covers', path.join(DIR, 'native-covers.json'));
const OUT = arg('--out', ENRICHED);

function norm(s) {
  return String(s || '').replace(/[\s　]+/g, '').replace(/[《》「」"'“”'’··\-—_!！?？:：|丨]/g, '').toLowerCase();
}
const VID_RE = /vod\.chinaaudiovisual\.cn\/([0-9a-f]{20,40})\//;

(async () => {
  console.log('=== apply-covers：注入底层真实封面 ===');
  const base = JSON.parse(fs.readFileSync(BASE, 'utf8'));
  const covers = JSON.parse(fs.readFileSync(COVERS, 'utf8'));
  let enriched = null;
  try { enriched = JSON.parse(fs.readFileSync(ENRICHED, 'utf8')); } catch (_) {}
  // 用 enrich 里的 enrich 字段按 id 建索引（TMDB 文字富化）
  const enrichById = new Map();
  if (enriched) for (const it of (enriched.items || [])) if (it.enrich) enrichById.set(it.id, it.enrich);

  const byVideoId = covers.byVideoId || {};
  const byName = covers.byName || {};
  const liveLogo = covers.liveLogo || {};
  const map = covers.map || {};

  const counts = { live: 0, videoId: 0, name: 0, tmdbFallback: 0, placeholder: 0 };
  const items = (base.items || []).map((src) => {
    const it = { ...src };
    const e = enrichById.get(it.id);
    if (e) it.enrich = e;

    if (it.catalog === 'cnav.live') {
      // 直播：台标（先精确名，再归一化）
      const logo = liveLogo[it.name] || liveLogo[norm(it.name)] || null;
      if (logo) { it.poster = logo; counts.live++; }
      else if (e && e.poster) { it.poster = e.poster; counts.tmdbFallback++; }
      else { delete it.poster; counts.placeholder++; }
      return it;
    }

    // 影视：优先按 videoId（首个命中集），再按片名，再 TMDB，再占位
    let cover = null;
    for (const v of (it.videos || [])) {
      const m = VID_RE.exec(v.baseUrl || '');
      if (m && byVideoId[m[1]]) { cover = byVideoId[m[1]]; counts.videoId++; break; }
    }
    if (!cover) {
      const n = norm(it.name);
      cover = byName[n] || map[it.name] || null;
      if (cover) counts.name++;
    }
    if (cover) it.poster = cover;
    else if (e && e.poster) { it.poster = e.poster; counts.tmdbFallback++; }
    else { delete it.poster; counts.placeholder++; }
    return it;
  });

  const out = {
    ...base,
    items,
    enrichInfo: {
      generatedAt: new Date().toISOString(),
      pipeline: 'build-catalog → enrich-meta(TMDB文字) → fetch-covers(底层全量封面) → apply-covers(注入)',
      imageSource: '底层接口 mediaAsset.cover（真实）/ liveLogo（台标），TMDB 仅文字补充与图片末位兜底',
      coverCounts: counts,
      coversMeta: covers.meta || null,
      note: '每条 item.poster 为底层接口真实封面 URL（跟随 302 自动重签，长期稳定）。运行时零外部请求。',
    },
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\n=== 完成 → ${OUT} ===`);
  console.log(`真实封面注入: 直播台标 ${counts.live} | videoId ${counts.videoId} | 片名 ${counts.name} | TMDB兜底 ${counts.tmdbFallback} | 占位 ${counts.placeholder}`);
  console.log(`合计有真实底层图: ${counts.live + counts.videoId + counts.name} / ${items.length}`);
})();
