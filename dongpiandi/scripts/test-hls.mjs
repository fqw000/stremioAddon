/**
 * dongpiandi HLS 去广告验证
 *
 * 覆盖：
 *   1. 核心 filterPlaylist 对 m3u8-adfilter 全部 fixtures 的判定
 *   2. buildCleanUrl 线路改写
 *   3. /hls 路由端到端（去广告 / 绝对化 / master 重写 / fetch 失败 307）
 *   4. /debug/hls-clean 诊断输出
 *   5. Edge 兼容：HLS 模块不得出现 node:fs / node:path 导入
 *
 * 运行：node scripts/test-hls.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { filterPlaylist } from '../src/hls/filter-playlist.js';
import { buildCleanUrl, countSegments } from '../src/hls/cleaner.js';
import { handleRequest } from '../src/handler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.resolve(ROOT, '../m3u8-adfilter/fixtures');

let passed = 0;
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? '  →  ' + detail : ''}`);
  }
}

// 相对 URI + adjump 广告块，专门验证绝对化
const REL_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:0
${Array.from({ length: 6 }, (_, i) => `#EXTINF:10.000,\nseg${i}.ts`).join('\n')}
${Array.from({ length: 4 }, (_, i) => `#EXTINF:6.000,\n/video/adjump/time/${1000 + i}.ts`).join('\n')}
${Array.from({ length: 6 }, (_, i) => `#EXTINF:10.000,\nseg${i + 6}.ts`).join('\n')}
#EXT-X-ENDLIST
`;
const MASTER_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720
high/index.m3u8
`;

async function main() {
  console.log('\n=== 1. 核心算法：m3u8-adfilter fixtures ===');
  const expects = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'expect.json'), 'utf8'));
  for (const e of expects) {
    const text = fs.readFileSync(path.join(FIXTURES, e.file), 'utf8');
    const r = filterPlaylist(text, `https://vod.example.com/${e.file}`, {});
    const verdict = r.changed ? 'CHANGED' : r.report.verdict === 'SKIP' ? 'SKIP' : 'CLEAN';
    const removed = r.report.summary?.removedCount || 0;
    ok(`${e.file} (${e.desc})`, verdict === e.verdict && removed === e.removed,
      `got ${verdict}/${removed}, want ${e.verdict}/${e.removed}`);
  }

  console.log('\n=== 2. buildCleanUrl 线路改写 ===');
  const clean = buildCleanUrl('https://addon.example.com/', 'https://src.example.com/v.m3u8?token=abc', 'dpd');
  const parsed = new URL(clean);
  ok('基址末尾斜杠被规范化', clean.startsWith('https://addon.example.com/hls?'), clean);
  ok('原始 url 完整编码保留', parsed.searchParams.get('url') === 'https://src.example.com/v.m3u8?token=abc');
  ok('src 参数保留', parsed.searchParams.get('src') === 'dpd');

  console.log('\n=== 3. Edge 兼容性（无 node:fs / node:path）===');
  for (const f of ['cleaner.js', 'fetchManifest.js', 'filter-playlist.js', 'master.js', 'rules.js', 'rules-data.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'src/hls', f), 'utf8');
    ok(`src/hls/${f} 无 fs/path 导入`, !/from\s+['"]node:(fs|path)['"]|require\(['"](fs|path)['"]\)/.test(src));
  }

  console.log('\n=== 4. /hls 路由端到端 ===');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/rel.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(REL_PLAYLIST);
    }
    if (u.pathname === '/master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(MASTER_PLAYLIST);
    }
    if (u.pathname === '/bad') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html>not an m3u8</html>');
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const mkReq = (p) => new Request(base + p);

  try {
    // 4.1 去广告 + 绝对化
    const target = encodeURIComponent(base + '/rel.m3u8');
    const res = await handleRequest(mkReq(`/hls?url=${target}&src=dpd`), {}, {});
    const body = await res.text();
    ok('/hls 返回 200', res.status === 200, `status=${res.status}`);
    ok('/hls 内容类型 m3u8', (res.headers.get('content-type') || '').includes('mpegurl'));
    ok('/hls 删除 adjump 广告分片', !body.includes('adjump'), body.slice(0, 200));
    ok('/hls 绝对化相对 URI', body.includes(`${base}/seg0.ts`), body.slice(0, 300));
    ok('/hls 保留正片分片数', countSegments(body) === 12, `segments=${countSegments(body)}`);
    ok('/hls 无降级标记', !res.headers.get('X-HLS-Degraded'));

    // 4.2 master 重写
    const mRes = await handleRequest(mkReq(`/hls?url=${encodeURIComponent(base + '/master.m3u8')}&src=dpd`), {}, {});
    const mBody = await mRes.text();
    ok('/hls master 返回 200', mRes.status === 200);
    ok('/hls master 子清单改写为 /hls', mBody.includes(`${base}/hls?url=`), mBody.slice(0, 300));
    ok('/hls master 保留 src', mBody.includes('src=dpd'));

    // 4.3 fetch 失败 → 307
    const bRes = await handleRequest(mkReq(`/hls?url=${encodeURIComponent(base + '/bad')}&src=dpd`), {}, {});
    ok('/hls 非 m3u8 内容 307 降级', bRes.status === 307, `status=${bRes.status}`);
    ok('/hls 307 Location 指向原始 URL', bRes.headers.get('Location') === base + '/bad');
    ok('/hls 307 带降级标记', bRes.headers.get('X-HLS-Degraded') === '1');

    // 4.4 缺少 url 参数 → 400
    const nRes = await handleRequest(mkReq('/hls'), {}, {});
    ok('/hls 缺少 url 返回 400', nRes.status === 400);

    // 4.5 诊断接口
    const dRes = await handleRequest(mkReq(`/debug/hls-clean?url=${target}&src=dpd`), {}, {});
    const d = await dRes.json();
    ok('/debug/hls-clean 返回 ok JSON', d.type === 'media' && Array.isArray(d.hits));
    ok('/debug/hls-clean 记录删除命中', d.hits.length > 0, `hits=${d.hits.length}`);
    ok('/debug/hls-clean 记录 fetchAttempts', Array.isArray(d.fetchAttempts) && d.fetchAttempts.length > 0);
    ok('/debug/hls-clean 分片数下降', d.cleanedSegments < d.originalSegments,
      `${d.cleanedSegments}/${d.originalSegments}`);
  } finally {
    server.close();
  }

  console.log(`\n=== 结果：${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('测试异常:', e);
  process.exitCode = 1;
});
