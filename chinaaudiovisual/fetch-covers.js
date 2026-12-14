#!/usr/bin/env node
'use strict';
/**
 * fetch-covers.js — 从底层接口「全量」拉取真实封面，生成 native-covers.json
 *
 * 为什么需要它：
 *   探针 cnav-probe.js 写 JSON 时把 respBody 截断到 4000 字符（txt.slice(0,4000)），
 *   导致历史探针文件里的封面只覆盖极少数影片。但列表接口本身每次返回是完整的，
 *   mediaAsset / subject.mediaAssets[] 里每部影片都带 cover 字段。本脚本复用
 *   cnav-core 的签名逻辑，重新遍历探针采集过的全部栏目，拿完整响应提取封面，
 *   用 videoId（最可靠）+ 片名归一化双索引关联到 catalog。
 *
 * 数据来源（完全复用，不重新发明遍历逻辑）：
 *   - 栏目 id：从探针 JSON 的 api records 里提取实际请求过的 (path, columnId/subjectId)
 *   - 直播台标：从探针 addrs[].note 里的「封面 URL」提取（实测 132/132 全覆盖）
 *   - catalog：拿所有片名与 videoId 做匹配目标
 *
 * 用法：
 *   node stremio/fetch-covers.js --probe /workspace/cnav-probe-full.json
 *   node stremio/fetch-covers.js --probe X.json --out stremio/native-covers.json --size 100 --delay 200
 *
 * 产物 native-covers.json：
 *   { meta, byVideoId: {vid:url}, byName: {归一片名:url}, liveLogo: {频道名:url},
 *     map: {片名:url}  // 旧格式兼容，供 enrich-meta.js 继续用
 *   }
 */

const fs = require('fs');
const path = require('path');
const core = require('./lib/cnav-core.js');

const DIR = __dirname;
function arg(name, def = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const has = (f) => process.argv.includes(f);

const PROBE = arg('--probe', path.join(DIR, '..', '..', 'cnav-probe-full.json'));
const CATALOG = arg('--catalog', path.join(DIR, 'catalog.json'));
const OUT = arg('--out', path.join(DIR, 'native-covers.json'));
const TOKEN = arg('--token', (() => { try { return JSON.parse(fs.readFileSync(require('os').homedir() + '/.cnav_token.json', 'utf8')).token; } catch (_) { return ''; } })());
const SIZE = Math.min(200, Math.max(20, parseInt(arg('--size', '100'), 10) || 100));
const DELAY = Math.max(0, parseInt(arg('--delay', '200'), 10) || 200);
const TIMEOUT = Math.max(3000, parseInt(arg('--timeout', '15000'), 10) || 15000);
const LIMIT_PAGES = parseInt(arg('--max-pages', '200'), 10) || 200;
const ONLY = arg('--only', '').split(',').map((x) => x.trim()).filter(Boolean); // 只跑指定 id
const MERGE = has('--merge'); // 合并已有 native-covers.json（补跑用）

/** 读已有产物用于合并 */
function readExisting() {
  if (!MERGE || !fs.existsSync(OUT)) return null;
  try { return JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch (_) { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 自实现业务接口请求：新版列表接口返回 success:true（无 code 字段），core.apiCall 只认 code===0，
 *  故这里放宽成功判定，其余签名/canon 全部复用 core。 */
async function apiGet(params, pathName) {
  const pairs = Object.entries(params);
  if (TOKEN) pairs.push(['token', TOKEN]);
  const body = core.canon(pairs);
  const url = core.API + pathName;
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT);
    try {
      const res = await fetch(url, {
        method: 'POST', signal: ac.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
          Accept: '*/*', 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) cnav/7.2.5',
          headers: '7.2.5', sign: core.signApi(url, body),
        },
        body,
      });
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch (_) {}
      const ok = res.status === 200 && json && (json.success === true || json.code === 0) && json.success !== false;
      if (ok) return { json, text };
      last = { status: res.status, json, error: `HTTP ${res.status} / ${json ? (json.msg || 'success=' + json.success) : 'no-json'}` };
    } catch (e) {
      last = { status: 0, error: e.name === 'AbortError' ? 'timeout' : (e.cause?.code || e.message) };
    } finally { clearTimeout(timer); }
    if (attempt < 3) await sleep(400 * attempt);
  }
  return last || { status: 0, error: 'unknown' };
}
function norm(s) {
  return String(s || '').replace(/[\s　]+/g, '').replace(/[《》「」"'“”'’··\-—_!！?？:：|丨]/g, '').toLowerCase();
}
const IMG = /https:\/\/api\.chinaaudiovisual\.cn\/storage\/\d+\*\d+\*[0-9a-f]+\.(?:jpg|png|jpeg)/i;

/** 递归提取对象里的封面，返回 [{title,videoId,id,cover,type}] */
function collectAssets(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) { for (const x of obj) collectAssets(x, out); return out; }
  const cover = obj.cover;
  const videoId = obj.videoId || (obj.aliVodInfo && obj.aliVodInfo.videoId) || '';
  const title = obj.title || (obj.aliVodInfo && obj.aliVodInfo.mezzanine && obj.aliVodInfo.mezzanine.fileName) || '';
  if (typeof cover === 'string' && IMG.test(cover) && title && typeof title === 'string') {
    out.push({ title: title.trim(), videoId: String(videoId), id: obj.id != null ? String(obj.id) : '', cover, type: obj.type });
  }
  for (const v of Object.values(obj)) collectAssets(v, out);
  return out;
}

/** 从探针记录提取唯一栏目组合 + 直播台标 */
function readProbe() {
  const d = JSON.parse(fs.readFileSync(PROBE, 'utf8'));
  const recs = d.records || [];
  const combos = new Map();
  const liveLogo = {};
  for (const r of recs) {
    if (r.phase === 'api' && (r.path === '/column/getColumnAllPager' || r.path === '/subject/getSubjectPager')) {
      const rb = r.reqBody || '';
      const m = rb.match(/(columnId|subjectId)=(\d+)/);
      if (m) {
        const key = m[1] + '=' + m[2];
        if (!combos.has(key)) combos.set(key, { path: r.path, param: m[1], id: m[2], purpose: r.purpose || '' });
      }
    }
    // 直播台标：addrs[].note 里的「封面 URL」（完整保存，不受截断）
    for (const a of (r.addrs || [])) {
      if (!a || a.kind !== 'live') continue;
      let note = a.note || '';
      if (Array.isArray(note)) note = note.join(' ');
      const im = IMG.exec(String(note));
      if (im && a.label) liveLogo[a.label.trim()] = im[0];
    }
  }
  return { combos: [...combos.values()], liveLogo };
}

/** 拉单个栏目全部页，累计封面对象 */
async function fetchColumn(combo, stats) {
  const pathName = combo.path;
  const all = [];
  let cursor = 0;
  const seenCursor = new Set();
  for (let page = 0; page < LIMIT_PAGES; page++) {
    const params = { [combo.param]: combo.id, cursor, size: SIZE };
    const res = await apiGet(params, pathName);
    stats.requests++;
    if (!res.json || (res.json.success !== true && res.json.code !== 0)) {
      stats.failed++;
      console.log(`  [!] ${combo.param}=${combo.id} cursor=${cursor} 失败: ${res.error || res.json?.msg || '?'}`);
      break;
    }
    const j = res.json;
    const assets = collectAssets(j.data);
    all.push(...assets);
    // 翻页：nextCursor 为 0 / 空 / 重复 则停止
    const next = j.nextCursor;
    if (next == null || next === '' || String(next) === '0' || seenCursor.has(String(next))) break;
    seenCursor.add(String(next));
    cursor = next;
    await sleep(DELAY);
  }
  return all;
}

(async () => {
  console.log('=== fetch-covers：底层接口全量封面抓取 ===');
  if (!TOKEN) { console.error('无 token（~/.cnav_token.json），请用 --token 指定'); process.exit(2); }
  console.log(`栏目 size=${SIZE} delay=${DELAY}ms  timeout=${TIMEOUT}ms`);

  let { combos, liveLogo } = readProbe();
  if (ONLY.length) combos = combos.filter((c) => ONLY.includes(c.id));
  console.log(`栏目组合 ${combos.length} 个${ONLY.length ? ' (--only ' + ONLY.join(',') + ')' : ''} | 直播台标 ${Object.keys(liveLogo).length} 个 | merge=${MERGE}`);
  if (!fs.existsSync(PROBE)) { console.error('探针文件不存在:', PROBE); process.exit(2); }

  const existing = readExisting();
  const stats = { requests: 0, failed: 0 };
  const assets = [];
  for (let i = 0; i < combos.length; i++) {
    const c = combos[i];
    const got = await fetchColumn(c, stats);
    assets.push(...got);
    console.log(`  [${i + 1}/${combos.length}] ${c.param}=${c.id} (${c.purpose || c.path}) → ${got.length} 封面`);
    await sleep(DELAY);
  }

  // 建立索引。优先 videoId，其次片名；同一 key 取更大尺寸（更清晰）
  const byVideoId = {};
  const byName = {};
  const map = {}; // 旧格式：原片名 -> url
  function dim(url) { const m = String(url).match(/\/storage\/(\d+)\*(\d+)\*/); return m ? Number(m[1]) * Number(m[2]) : 0; }
  // 合并已有产物（补跑时保留之前抓到的栏目封面）
  if (existing) {
    for (const [k, v] of Object.entries(existing.byVideoId || {})) byVideoId[k] = v;
    for (const [k, v] of Object.entries(existing.byName || {})) byName[k] = v;
    for (const [k, v] of Object.entries(existing.map || {})) map[k] = v;
    liveLogo = { ...(existing.liveLogo || {}), ...liveLogo };
    console.log(`已合并既有索引: byVideoId ${Object.keys(existing.byVideoId || {}).length}, byName ${Object.keys(existing.byName || {}).length}`);
  }
  for (const a of assets) {
    if (a.videoId) {
      if (!byVideoId[a.videoId] || dim(a.cover) > dim(byVideoId[a.videoId])) byVideoId[a.videoId] = a.cover;
    }
    const n = norm(a.title);
    if (n) {
      if (!byName[n] || dim(a.cover) > dim(byName[n])) byName[n] = a.cover;
      if (!map[a.title] || dim(a.cover) > dim(map[a.title])) map[a.title] = a.cover;
    }
  }

  // 匹配 catalog：统计命中
  const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  let vidHit = 0, nameHit = 0, totalVid = 0;
  const coveredNames = new Set();
  for (const it of catalog.items) {
    if (it.catalog === 'cnav.live') continue;
    const nn = norm(it.name);
    if (byName[nn]) { nameHit++; coveredNames.add(it.name); }
    for (const v of (it.videos || [])) {
      totalVid++;
      const m = /vod\.chinaaudiovisual\.cn\/([0-9a-f]{20,40})\//.exec(v.baseUrl || '');
      if (m && byVideoId[m[1]]) vidHit++;
    }
  }

  const out = {
    meta: {
      source: 'chinaaudiovisual 列表接口 mediaAsset.cover（全量抓取）',
      fetchedAt: new Date().toISOString(),
      tokenDate: 'see ~/.cnav_token.json',
      columns: combos.length,
      rawAssets: assets.length,
      byVideoIdCount: Object.keys(byVideoId).length,
      byNameCount: Object.keys(byName).length,
      liveLogoCount: Object.keys(liveLogo).length,
      catalogMatch: { videoId: vidHit, totalVideo: totalVid, name: nameHit },
      stats,
    },
    byVideoId, byName, liveLogo, map,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`\n=== 完成 ===`);
  console.log(`原始封面对象 ${assets.length} | byVideoId ${Object.keys(byVideoId).length} | byName ${Object.keys(byName).length} | 台标 ${Object.keys(liveLogo).length}`);
  console.log(`catalog 匹配: videoId ${vidHit}/${totalVid} | 片名 ${nameHit}`);
  console.log(`请求 ${stats.requests} 失败 ${stats.failed} → ${OUT}`);
})();
