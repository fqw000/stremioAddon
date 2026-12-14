#!/usr/bin/env node
/**
 * apply-qualities.js — 把全量多清晰度索引注入目录
 *
 *   node stremio/apply-qualities.js
 *
 * 读 stremio/qualities.json（by videoId 的 LD/SD/HD 全档），按 video.baseUrl 里的
 * videoId 匹配，给每个 video 注入 qualities:[{definition,url,format,width,height,bitrate}]。
 * 写回 catalog.enriched.json（原地更新，不破坏已注入的 poster/enrich）。
 * streamHandler 会为每个清晰度出一 stream，高清排前。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname);
const CATALOG = path.join(ROOT, 'catalog.enriched.json');
const QFILE = path.join(ROOT, 'qualities.json');

const videoIdOf = (url) => {
  const m = String(url || '').match(/vod\.chinaaudiovisual\.cn\/([0-9a-f]+)\//i);
  return m ? m[1] : '';
};

if (!fs.existsSync(QFILE)) {
  console.error('缺 qualities.json，先跑 node stremio/collect-qualities.js');
  process.exit(1);
}
const q = JSON.parse(fs.readFileSync(QFILE, 'utf8'));
const idx = q.qualities || {};
const cat = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));

let total = 0, matched = 0, changed = 0, liveSkipped = 0;
for (const item of cat.items || []) {
  if (item.catalog === 'cnav.live') { liveSkipped += (item.videos || []).length; continue; }
  for (const v of item.videos || []) {
    total++;
    const vid = videoIdOf(v.baseUrl) || videoIdOf((v.qualities || [])[0] && v.qualities[0].url);
    if (!vid || !idx[vid]) continue;
    matched++;
    const qs = Object.values(idx[vid]).map((x) => ({ ...x }));
    if (qs.length < 2) continue; // 只有一档不值得铺开
    const before = JSON.stringify(v.qualities || []);
    v.qualities = qs;
    if (before !== JSON.stringify(qs)) changed++;
  }
}

cat.qualityInfo = {
  generated: q.generated,
  source: q.reqs ? `${q.reqs} 接口请求 / ${q.fails} 失败` : 'collect-qualities.js',
  indexedVideoIds: Object.keys(idx).length,
  catalogVideos: total,
  matchedVideos: matched,
  videosWithMultiQuality: changed,
};
fs.writeFileSync(CATALOG, JSON.stringify(cat));
console.log(`目录视频 ${total} · 匹配到多档索引 ${matched} · 注入≥2档 ${changed} · 直播跳过 ${liveSkipped}`);
console.log(`索引 videoId ${Object.keys(idx).length} · 写回 ${CATALOG}`);
