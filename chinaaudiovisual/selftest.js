#!/usr/bin/env node
/** 离线自检：签名/现签/分层目录/四模块路由。node stremio/selftest.js */
'use strict';
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const core = require('./lib/cnav-core.js');
const { createHandler, behaviorHintsFor, DEFAULT_STREAM_UA, qualityRank } = require('./lib/handler.js');

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  (cond ? pass++ : fail++);
  console.log(`${cond ? '✔' : '✘'} ${name}${detail ? '  ' + detail : ''}`);
};

// 1) 签名明文结构
const sf = core.signFile('geHuaLive', 1796981091234);
const KEY = Buffer.from('01234567890123450123456789012345', 'ascii');
const dec = (b64) => {
  const d = crypto.createDecipheriv('aes-256-ecb', KEY, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(Buffer.from(b64, 'base64')), d.final()]).toString('utf8');
};
ok('signFile 明文 time 为字符串', dec(sf) === '{"time":"1796981091234","file":"geHuaLive"}');
ok('signVod 明文三字段', dec(core.signVod('x-hd.mp4', '', 1796981091234)) === '{"time":"1796981091234","ip":"","vodFile":"x-hd.mp4"}');

// 2) VOD 现签
const base = 'https://vod.chinaaudiovisual.cn/abc/def-hd.mp4';
const u1 = core.vodStreamUrl(base, 1000), u2 = core.vodStreamUrl(base, 2000);
ok('VOD 现签每次不同', u1 !== u2);
ok('VOD 现签去旧 sign', (u1.match(/sign=/g) || []).length === 1);
ok('VOD 现签 time 递增', /"time":"2000"/.test(dec(new URL(u2).searchParams.get('sign'))));
ok('双问号规范化', core.normalizeUrl('http://h/x?code=1?t=y') === 'http://h/x?code=1&t=y');
ok('auth_key 到期解析(签发+2h)', core.expiryOf('http://h/x?auth_key=1797063590-0-0-abc') === (1797063590 + 7200) * 1000);

// 3) 分层目录 + 四模块路由
(async () => {
  const catPath = path.join(__dirname, 'catalog.json');
  if (fs.existsSync(catPath)) {
    const catalog = JSON.parse(fs.readFileSync(catPath, 'utf8'));
    ok('catalog v3 展开结构', catalog.version === 3 && Array.isArray(catalog.items));
    ok('9 个栏目 catalog', (catalog.catalogs || []).length === 9, `${(catalog.catalogs || []).length} 个`);
    ok('直播=独立movie(catalog声明)', (catalog.catalogs || []).find((c) => c.id === 'cnav.live')?.type === 'movie');
    ok('直播每频道一个movie', catalog.items.filter((x) => x.catalog === 'cnav.live').length > 100 && catalog.items.filter((x) => x.catalog === 'cnav.live').every((x) => x.type === 'movie'));
    ok('影视剧名 series 多集', catalog.items.some((x) => x.catalog === 'cnav.tvseries' && x.videos.length > 5));
    ok('单集栏目已展开(不再1个巨型series)', (catalog.items.filter((x) => x.catalog === 'cnav.sports').length > 50), `${catalog.items.filter((x) => x.catalog === 'cnav.sports').length} 个series`);
    ok('直播有 code', catalog.items.filter((x) => x.catalog === 'cnav.live').some((x) => x.videos.some((v) => v.code)));

    const H = createHandler({
      catalog,
      signVod: (b, ts) => core.vodStreamUrl(b, ts),
      signFile: (f, ts) => core.signFile(f, ts),
      liveStreamUrl: async () => ({ status: 0, error: 'selftest-no-net' }),
      expiryOf: core.expiryOf,
    });
    const mf = H.manifest();
    ok('manifest 声明三资源', ['catalog', 'meta', 'stream'].every((r) => mf.resources.includes(r)), mf.resources.join(','));
    ok('manifest catalog 带 search extra', mf.catalogs.every((c) => c.extra.some((e) => e.name === 'search')));
    const cat = H.catalogHandler('cnav.tvseries', '');
    ok('catalog 返回 metas', Array.isArray(cat.metas) && cat.metas.length > 0, `${cat.metas.length} 条`);
    const srch = H.catalogHandler('cnav.tvseries', 'search=' + encodeURIComponent('西游记'));
    ok('search 命中剧名', srch.metas.some((x) => x.name.includes('西游记')));
    const ser = catalog.items.find((x) => x.catalog === 'cnav.tvseries' && x.videos.length > 5);
    const md = H.metaDetail(ser).meta;
    ok('meta 含 videos 分集', Array.isArray(md.videos) && md.videos.length === ser.videos.length, `${md.videos.length} 集`);
    ok('meta poster 为 data URI', String(md.poster).startsWith('data:image/svg+xml'));
    const vid = md.videos[0];
    const st = await H.streamHandler('series', vid.id);
    ok('stream 返回 url/title/name', !!(st.streams[0] && st.streams[0].url && st.streams[0].title && st.streams[0].name));
    ok('stream url 带新 sign', /[?&]sign=/.test(st.streams[0].url));

    ok('manifest types 含 movie', mf.types.includes('movie'), mf.types.join(','));
    const liveMovie = catalog.items.find((x) => x.catalog === 'cnav.live' && x.videos.some((v) => v.code));
    const liveSt = await H.streamHandler('movie', liveMovie.videos[0].id);
    ok('直播 movie stream 有回退', liveSt.streams.length >= 1 && !!liveSt.streams[0].url);
    // 官方 Stream 规范：proxyHeaders 必须配合 notWebReady:true，且注入 User-Agent
    const lh = liveSt.streams[0].behaviorHints || {};
    ok('直播流 notWebReady=true(规范)', lh.notWebReady === true);
    ok('直播流 proxyHeaders.request.User-Agent', !!(lh.proxyHeaders && lh.proxyHeaders.request && lh.proxyHeaders.request['User-Agent']),
      (lh.proxyHeaders && lh.proxyHeaders.request && lh.proxyHeaders.request['User-Agent']) || '无');
    ok('默认 UA 为白名单 VLC', /VLC\/3\.0\.20/.test(DEFAULT_STREAM_UA));
    const vh = st.streams[0].behaviorHints || {};
    ok('VOD(https mp4) notWebReady=false', vh.notWebReady === false);
    ok('VOD 不注入 proxyHeaders', !vh.proxyHeaders);
    ok('behaviorHintsFor 非mp4自动True', behaviorHintsFor('https://x/a.m3u8').notWebReady === true);
    ok('behaviorHintsFor https mp4为False', behaviorHintsFor('https://x/a.mp4').notWebReady === false);
    // 直播频道=单集 movie：meta 不输出 videos（不显示成 1 集 series），但 stream 仍可用
    const lmMeta = H.metaDetail(liveMovie).meta;
    ok('直播 movie meta 无 videos', Array.isArray(lmMeta.videos) && lmMeta.videos.length === 0);
    // 底层真实海报(item.poster) 优先于 TMDB enrich 图
    const postItem = JSON.parse(JSON.stringify(ser));
    postItem.poster = 'https://api.chinaaudiovisual.cn/storage/900*600*abc.jpg';
    postItem.enrich = { source: 'tmdb', confidence: 0.9, poster: 'https://image.tmdb.org/t/p/w500/t.jpg' };
    ok('底层真实海报优先TMDB', H.metaDetail(postItem).meta.poster === postItem.poster);

    const r1 = await H.route('/catalog/series/cnav.cartoon.json');
    const r2 = await H.route('/meta/series/' + ser.id + '.json');
    const r3 = await H.route('/stream/series/' + ser.id + '/1/1.json');
    const r4 = await H.route('/catalog/movie/cnav.live.json');
    const r5 = await H.route('/stream/movie/' + liveMovie.id + '.json');
    ok('route catalog/meta/stream 均 200', r1.status === 200 && r2.status === 200 && r3.status === 200);
    ok('movie 路由(直播catalog+stream) 200', r4.status === 200 && r5.status === 200 && (r4.body.metas || []).some((m) => m.type === 'movie'));

    // meta 富化字段消费（mock enrich，验证优先使用 + 外链 + 逐集缩略图）
    const enrichedItem = JSON.parse(JSON.stringify(ser));
    enrichedItem.enrich = {
      source: 'tmdb', confidence: 0.97,
      poster: 'https://image.tmdb.org/t/p/w500/x.jpg',
      backdrop: 'https://image.tmdb.org/t/p/w780/y.jpg',
      overview: '中文简介测试', year: '2020', imdbRating: '8.5',
      genres: ['剧情'], imdbId: 'tt1234567', tmdbId: 999,
      mediaType: 'tv', logo: 'https://image.tmdb.org/t/p/original/z.png',
      episodeStills: { 's1e1': 'https://image.tmdb.org/t/p/w500/still.jpg' },
    };
    const em = H.metaDetail(enrichedItem).meta;
    ok('enrich 海报/背景优先真实图', em.poster === enrichedItem.enrich.poster && em.background === enrichedItem.enrich.backdrop);
    ok('enrich 简介/年份/评分/类型', em.description === '中文简介测试' && em.releaseInfo === '2020' && em.imdbRating === '8.5' && em.genres[0] === '剧情');
    ok('enrich IMDb/TMDB 外链', em.links.some((l) => l.url.includes('imdb.com/title/tt1234567')) && em.links.some((l) => l.url.includes('themoviedb.org/tv/999')));
    ok('enrich 逐集缩略图映射', em.videos[0].thumbnail === 'https://image.tmdb.org/t/p/w500/still.jpg' && em.videos[1].thumbnail === null);
    // native 兜底（只有底层真实封面、无文字 meta）：图片用原生、简介回退原描述
    const nativeItem = JSON.parse(JSON.stringify(ser));
    nativeItem.enrich = { source: 'native', confidence: 0.5, poster: 'https://api.chinaaudiovisual.cn/storage/x.png', backdrop: 'https://api.chinaaudiovisual.cn/storage/x.png', nativeCover: true };
    const nm = H.metaDetail(nativeItem).meta;
    ok('native 兜底用真实封面图', nm.poster === 'https://api.chinaaudiovisual.cn/storage/x.png');
    ok('native 无简介回退原描述', nm.description === nativeItem.description);
    // 无 enrich 时回退占位（回归保护）
    ok('无 enrich 回退 SVG 占位', String(md.poster).startsWith('data:image/svg+xml'));
  } else {
    console.log('· catalog.json 不存在，跳过目录自检');
  }

  // 3) 多清晰度：自制 catalog，验证全档返回 + 高清排前 + 各档独立现签
  {
    const qcat = {
      items: [{
        id: 'm1', type: 'series', catalog: 'cnav.test', name: '多档测试', genre: '测试',
        videos: [{ id: 'm1e1', season: 1, episode: 1, title: '第1集', baseUrl: 'https://vod.chinaaudiovisual.cn/x/a-hd.mp4',
          qualities: [
            { definition: 'LD', url: 'https://vod.chinaaudiovisual.cn/x/a-ld.mp4', height: 540, bitrate: 900 },
            { definition: 'HD', url: 'https://vod.chinaaudiovisual.cn/x/a-hd.mp4', height: 1080, bitrate: 3000 },
            { definition: 'SD', url: 'https://vod.chinaaudiovisual.cn/x/a-sd.mp4', height: 720, bitrate: 1500 },
          ] }],
      }],
    };
    const QH = createHandler({ catalog: qcat, signVod: (b, ts) => require('./lib/cnav-core.js').vodStreamUrl(b, ts), signFile: () => '', liveStreamUrl: async () => ({ status: 0 }), expiryOf: () => 0 });
    const qst = await QH.streamHandler('series', 'm1__s1e1');
    ok('多清晰度: 返回3条stream', qst.streams.length === 3, `${qst.streams.length} 条`);
    ok('多清晰度: 高清排第一', /HD/.test(qst.streams[0].title) && /1080p/.test(qst.streams[0].title), qst.streams[0].title);
    ok('多清晰度: 顺序HD>SD>LD', /HD/.test(qst.streams[0].title) && /SD/.test(qst.streams[1].title) && /LD/.test(qst.streams[2].title), qst.streams.map(s=>s.title).join(' | '));
    ok('多清晰度: 各档URL不同且带sign', new Set(qst.streams.map(s=>s.url.split('?')[0])).size === 3 && qst.streams.every(s=>/[?&]sign=/.test(s.url)));
    ok('qualityRank HD>SD>LD', qualityRank({definition:'HD'}) > qualityRank({definition:'SD'}) && qualityRank({definition:'SD'}) > qualityRank({definition:'LD'}));
  }

  console.log(`\n自检 ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})();
