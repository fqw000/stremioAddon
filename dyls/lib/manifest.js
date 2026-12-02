/** 根据配置生成 Stremio manifest */
import { CATALOGS } from './catalog.js';

export function buildManifest(config, addonHost) {
  // ★ 每个目录只注册一次（movie 类型入口）：同一 id 若同时注册 movie+series，
  //   Stremio 会显示成两个目录、搜索结果也重复（用户实证）。
  //   metaPreview 自带 type，点开后指向正确的 movie/series meta。
  // ★ extra.skip：Stremio 滚动到底部会带 skip=<n> 请求下一批，实现分类懒加载。
  const catalogs = (config.catalogs || [])
    .filter(id => CATALOGS[id])
    .map(id => ({ type: 'movie', id, name: CATALOGS[id].name, extra: [{ name: 'skip' }] }));

  // ★ 专用搜索目录：带 search/isRequired 的 catalog 不会出现在普通浏览列表，
  //   只在用户搜索时激活。搜索只走这一个目录，结果由 addon 去重，不会重复。
  catalogs.push({
    type: 'movie',
    id: 'dyls_search',
    name: '电影猎手·搜索',
    extra: [{ name: 'search', isRequired: true }],
  });

  const resources = [
    // catalog 的 idPrefixes 指目录 id（dyls_all / dyls_search），不含空串
    { name: 'catalog', types: ['movie', 'series'], idPrefixes: ['dyls_'] },
    // meta/stream 只服务 dyls: 与 tt 前缀，禁止空串
    { name: 'meta',    types: ['movie', 'series'], idPrefixes: ['dyls:', 'tt'] },
    { name: 'stream',  types: ['movie', 'series'], idPrefixes: ['dyls:', 'tt'] },
  ];

  return {
    id: 'com.dyls.stremio',
    version: '1.2.0',
    name: '电影猎手 Dyls',
    description: '电影猎手直播源 Stremio Addon — 站内ID/IMDb ttid，官方源优先，全线路补齐',
    logo: 'https://via.placeholder.com/256x256.png?text=Dyls',
    background: 'https://via.placeholder.com/1280x720.png?text=Dyls',
    types: ['movie', 'series'],
    catalogs,
    resources,
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  };
}
