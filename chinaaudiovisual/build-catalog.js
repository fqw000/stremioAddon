#!/usr/bin/env node
/**
 * build-catalog.js v3 — 从 out/*.m3u8 + 探针 JSON 构建 Stremio 目录 catalog.json
 *
 * 设计（见 docs/08）：
 *   · 侧边栏固定 9 个 catalog（栏目），不随条目数膨胀——Stremio 硬约束；
 *   · 电视直播：每个频道是一个独立 movie meta，直接平铺在「电视直播」catalog，
 *     不再按 总台/超高清/卫视/地面/教育 分板块 series（板块降级为 genre 标签）；
 *   · 电影类栏目（动画片/纪录片/文化/历史/体育/流金岁月/光影岁月）：
 *       有列表名(专题)的影片 → 一个列表 = 一个 series，列表内影片为 episodes；
 *       无列表名的影片        → 每部影片独立成一个单集 series；
 *     不再把整栏目塞进一个巨型 series（旧 v2 的体育 1871 集问题）。
 *   · 电视剧栏目：每部剧一个 series，集数为 episodes（保持）。
 *
 * 用法：
 *   node stremio/build-catalog.js                            # 只用 out/*.m3u8（离线）
 *   node stremio/build-catalog.js --probe /workspace/cnav-probe-full.json
 *                                                            # 附：还原列表层级 + dur/size/eps + 直播code
 *   node stremio/build-catalog.js --token <t> --fetch-codes  # 附：调 API 拉直播频道 code
 *
 * 输出 catalog.json：
 *   { version:3, generatedAt, counts, catalogs, items }
 *   catalog = { id, type, name, genres }
 *   item(series) = { id, type:'series', catalog, genre, name, description, videos:[
 *       { id, title, season, episode, baseUrl|code|fallbackUrl, dur, size } ] }
 *   item(movie)  = { id, type:'movie', catalog, genre, name, description,
 *                    videos:[{...单个频道...}] }   // 直播专用，videos 仅 1 条便于统一 stream 处理
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./lib/cnav-core.js');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'out');
const TARGET = path.join(__dirname, 'catalog.json');

function arg(name, def = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (f) => process.argv.includes(f);
const hid = (s, n = 12) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, n);

// ── 栏目目录（固定 9 个 catalog）──
const COLUMNS = [
  { id: 'cnav.live', name: '电视直播', type: 'movie', match: (g) => g === '__LIVE__' },
  { id: 'cnav.cartoon', name: '动画片', match: (g) => g === '电影/动画片' },
  { id: 'cnav.tvseries', name: '影视剧', match: (g) => g.startsWith('电视剧/') || g === '电影/影视剧' },
  { id: 'cnav.documentary', name: '纪录片', match: (g) => g === '电影/纪录片' },
  { id: 'cnav.culture', name: '文化', match: (g) => g === '电影/文化' },
  { id: 'cnav.history', name: '历史', match: (g) => g === '电影/历史' },
  { id: 'cnav.sports', name: '体育', match: (g) => g === '电影/体育' },
  { id: 'cnav.liujin', name: '流金岁月', match: (g) => g === '电影/流金岁月' },
  { id: 'cnav.guangying', name: '光影岁月', match: (g) => /^电影\/(儿时记忆|英雄儿女|烽火岁月|光影留声|其他)/.test(g) },
];
function columnOf(group) {
  for (const c of COLUMNS) if (c.match(group)) return c;
  return COLUMNS[COLUMNS.length - 1];
}
const LIVE_COL = COLUMNS[0];

// ── 解析 m3u8 ──
function parseM3u8(file) {
  const txt = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const out = [];
  let group = '', title = '';
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTGRP:')) { group = line.slice(8).trim(); continue; }
    if (line.startsWith('#EXTINF:')) { title = line.replace(/^#EXTINF:[^,]*,/, '').trim(); continue; }
    if (/^https?:\/\//i.test(line)) { out.push({ group, title, url: line }); title = ''; }
  }
  return out;
}

/**
 * 从探针 JSON 构建增强表：
 *   nameMap: 纯片名 -> { group(列表名), dur, size, eps, kind, sub(子栏目) }
 *   codes:   频道名 -> code
 */
function buildEnrich(file) {
  const nameMap = new Map();
  const codes = new Map();
  if (!file || !fs.existsSync(file)) return { nameMap, codes };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const r of (j.records || [])) {
      // 影视列表项
      const p = String(r.purpose || '');
      if (p.includes('影视列表')) {
        const sub = p.includes('›') ? p.split('›').pop().split('第')[0].trim() : '';
        for (const it of (r.list || [])) {
          const n = String(it.name || it.title || '').replace(/…$/, '').trim();
          if (!n) continue;
          const prev = nameMap.get(n) || {};
          nameMap.set(n, {
            dur: it.dur || prev.dur || '',
            size: it.size || prev.size || '',
            eps: it.eps || prev.eps || '',
            kind: it.kind || prev.kind || '',
            group: (it.group && it.group !== '—' ? String(it.group).replace(/…$/, '').trim() : '') || prev.group || '',
            sub: sub || prev.sub || '',
          });
        }
      }
      // 直播 code：note 与 addrs
      const note = String(r.note || '');
      const code = note.match(/code=(\d+)/)?.[1];
      if (code && r.title) codes.set(String(r.title).trim(), code);
      for (const a of (r.addrs || [])) {
        const txt = String(Array.isArray(a.note) ? a.note[0] : (a.note || ''));
        const c = txt.match(/code=(\d+)/)?.[1];
        if (c && a.label) codes.set(String(a.label).replace(/…$/, '').trim(), c);
      }
    }
  } catch (e) { console.warn('[enrich] 探针 JSON 解析失败：' + e.message); }
  return { nameMap, codes };
}

async function fetchCodes(token) {
  const m = new Map();
  const tree = await core.apiCall(token, '/column/getAllList', { pid: 0, section: 1 });
  const tvCols = (tree.json?.data || []).filter((c) => c.type === 1);
  const kids = [];
  for (const c of tvCols) {
    for (const sec of [1, 2, 3]) {
      const r = await core.apiCall(token, '/column/getAllList', { pid: c.id, section: sec });
      (r.json?.data || []).forEach((k) => kids.push({ ...k, parent: c.title }));
    }
  }
  const seen = new Set();
  for (const k of kids) {
    if (seen.has(k.id)) continue;
    seen.add(k.id);
    let cursor = 0, page = 0;
    for (;;) {
      const r = await core.apiCall(token, '/column/getColumnAllPager', { columnId: k.id, cursor, size: 18 });
      const data = r.json?.data || [];
      for (const it of data) {
        const media = it.mediaAsset || {};
        const code = String(media.url || '').match(/[?&]code=([^&?]+)/)?.[1];
        const name = media.title || it.title || '';
        if (code && name) m.set(String(name).trim(), code);
      }
      if (++page >= 60) break;
      const next = r.json?.nextCursor;
      if (!next || String(next) === '0' || String(next) === String(cursor) || !data.length) break;
      cursor = next;
    }
  }
  return m;
}

/** 从 EXTINF title 提取纯片名：去掉 " · 电影"、剧名前缀、清晰度后缀 */
function pureName(title, group) {
  let x = String(title || '').trim();
  x = x.replace(/\s*·\s*(电影|电视剧|剧集)\s*$/, '');
  x = x.replace(/\s*·\s*第\d+集.*$/, '');
  if (group.startsWith('电视剧/')) {
    const drama = group.slice('电视剧/'.length);
    x = x.replace(new RegExp('^' + drama.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*·\\s*'), '');
  }
  return x.trim();
}

function description(col, name, nVideos, kind) {
  if (kind === 'live') return `中国视听 · 电视直播 · ${name}。点播时现取新鉴权地址（UA 限制见 docs/05）。`;
  const tail = `播放地址在您点播时现签生成，规避静态链接过期（见 docs/07）。`;
  if (kind === 'list') return `中国视听 · ${col.name}「${name}」专题 · 共 ${nVideos} 集。${tail}`;
  return `中国视听 · ${col.name} · ${name}。${tail}`;
}

async function main() {
  const liveRaw = parseM3u8(path.join(OUT, 'live.m3u8'));
  const vodRaw = parseM3u8(path.join(OUT, 'vod.m3u8'));
  if (!liveRaw.length && !vodRaw.length) {
    console.error('out/ 下无 live.m3u8 / vod.m3u8，先跑 node src/cnav-probe.js --export out');
    process.exit(1);
  }
  const probeFile = arg('--probe', '');
  const { nameMap, codes: probeCodes } = buildEnrich(probeFile);

  let codeMap = probeCodes;
  const token = arg('--token', process.env.CNAV_TOKEN || '');
  if (has('--fetch-codes')) {
    if (!token) { console.error('--fetch-codes 需 --token 或 CNAV_TOKEN'); process.exit(1); }
    console.error('从 API 拉取直播频道 code…');
    codeMap = await fetchCodes(token);
  }

  const items = [];

  // ── 直播：每个频道 = 一个独立 movie，直接平铺在 cnav.live ──
  let liveWithCode = 0;
  for (const x of liveRaw) {
    const parts = String(x.title || '').split('·').map((s) => s.trim());
    const board = parts.length > 1 ? parts[0] : '其他频道';
    const name = parts.length > 1 ? parts.slice(1).join('·') : parts[0];
    const clean = name || '未命名频道';
    const code = codeMap.get(clean) || codeMap.get(x.title) || '';
    if (code) liveWithCode++;
    const baseUrl = x.url.split('?')[0];
    items.push({
      id: 'chl:' + hid(x.url),
      type: 'movie',
      catalog: LIVE_COL.id,
      genre: board,                       // 板块降级为 genre 标签（仍可按板块筛选）
      name: clean,
      description: description(LIVE_COL, `${clean}（${board}）`, 1, 'live'),
      posterHint: clean,
      videos: [{
        id: 'chlv:' + hid(x.url),
        title: clean,
        season: 1,
        episode: 1,
        board,
        code,
        fallbackUrl: x.url,
        baseUrl,
      }],
    });
  }

  // ── 影视：按 EXTGRP 归类 ──
  //   电视剧/* → 每剧一个 series（episodes=集）
  //   电影/*   → 有列表名(探针)的聚成 series，无列表名的每片独立 series
  const dramaGroups = new Map();   // 电视剧剧名 -> videos
  const filmListGroups = new Map(); // key=栏目|列表名 -> {col,name,videos}
  const soloFilms = new Map();      // key=栏目|片名 -> {col,name,video}

  for (const x of vodRaw) {
    const group = String(x.group || '').trim() || '电影/其他';
    const col = columnOf(group);
    const isDrama = group.startsWith('电视剧/');

    if (isDrama) {
      const drama = group.slice('电视剧/'.length);
      if (!dramaGroups.has(drama)) dramaGroups.set(drama, { col, name: drama, videos: [] });
      const arr = dramaGroups.get(drama).videos;
      const baseUrl = x.url.split('?')[0];
      const nm = pureName(x.title, group);
      arr.push({
        id: 'vod:' + hid(baseUrl),
        title: nm || `第${arr.length + 1}集`,
        season: 1, episode: arr.length + 1, baseUrl,
        dur: '', size: '',
      });
      continue;
    }

    // 电影类：用探针还原列表名
    const nm = pureName(x.title, group);
    const en = nameMap.get(nm) || {};
    const listName = en.group || '';       // 专题/列表名（可能为空）
    const baseUrl = x.url.split('?')[0];
    const video = {
      id: 'vod:' + hid(baseUrl),
      title: nm || x.title || '影片',
      season: 1, episode: 1, baseUrl,
      dur: en.dur || '', size: en.size || '',
    };
    if (listName) {
      const key = col.id + '|' + listName;
      if (!filmListGroups.has(key)) filmListGroups.set(key, { col, name: listName, videos: [] });
      const g = filmListGroups.get(key);
      video.episode = g.videos.length + 1;
      video.title = nm || `第${video.episode}集`;
      g.videos.push(video);
    } else {
      const key = col.id + '|' + (nm || baseUrl);
      if (!soloFilms.has(key)) soloFilms.set(key, { col, name: nm || '未命名影片', video });
    }
  }

  // 电视剧 series
  for (const [name, g] of dramaGroups) {
    items.push({
      id: 'ser:' + hid(g.col.id + '|电视剧|' + name),
      type: 'series', catalog: g.col.id, genre: g.col.name,
      name, description: description(g.col, name, g.videos.length, 'list'), videos: g.videos,
    });
  }
  // 电影专题 series（列表）
  for (const [key, g] of filmListGroups) {
    items.push({
      id: 'ser:' + hid(key), type: 'series', catalog: g.col.id, genre: g.col.name,
      name: g.name, description: description(g.col, g.name, g.videos.length, 'list'), videos: g.videos,
    });
  }
  // 电影单集：每部影片独立 series（1 集）
  for (const [key, g] of soloFilms) {
    items.push({
      id: 'ser:' + hid(key), type: 'series', catalog: g.col.id, genre: g.col.name,
      name: g.name, description: description(g.col, g.name, 1, 'solo'), videos: [g.video],
    });
  }

  const catalogs = COLUMNS.map((c) => {
    const genres = [...new Set(items.filter((x) => x.catalog === c.id).map((x) => x.genre))]
      .sort((a, b) => a.localeCompare(b, 'zh'));
    return { id: c.id, type: c.type || 'series', name: c.name, genres };
  });
  const counts = {
    catalogs: catalogs.length,
    items: items.length,
    liveChannels: liveRaw.length,
    liveWithCode,
    dramaSeries: dramaGroups.size,
    filmListSeries: filmListGroups.size,
    filmSoloSeries: soloFilms.size,
    videos: items.reduce((s, x) => s + x.videos.length, 0),
  };
  const catalog = {
    version: 3,
    generatedAt: new Date().toISOString(),
    source: 'out/*.m3u8' + (probeFile ? ' + probe(group/enrich)' : '') + (codeMap.size ? ' + codes' : ''),
    counts, catalogs, items,
  };
  fs.writeFileSync(TARGET, JSON.stringify(catalog));

  console.log(`catalog.json v3 已生成：` +
    `${catalogs.length} 栏目 · ${items.length} items ` +
    `(直播 ${liveRaw.length} movie / 电视剧 ${dramaGroups.size} / 专题 ${filmListGroups.size} / 单集影片 ${soloFilms.size}) · ${counts.videos} 视频`);
  console.log('→ ' + TARGET + '  (' + (fs.statSync(TARGET).size / 1048576).toFixed(2) + ' MB)');
  if (!liveWithCode) console.warn('提示：直播无 code，/stream 回退到带 auth_key 的旧直链（会过期）。用 --token --fetch-codes 或 --probe 补齐。');
}
main().catch((e) => { console.error(e); process.exit(1); });
