/**
 * Stremio Addon Manifest
 */

/**
 * 目录定义（完整版）
 */
const ALL_CATALOGS = [
  { type: 'movie', id: 'jinpai-movie', name: 'jpyy - 电影', key: 'movie' },
  { type: 'series', id: 'jinpai-series', name: 'jpyy - 电视剧', key: 'series' },
  { type: 'series', id: 'jinpai-variety', name: 'jpyy - 综艺', key: 'variety' },
  { type: 'series', id: 'jinpai-anime', name: 'jpyy - 动漫', key: 'anime' },
  { type: 'series', id: 'jinpai-short', name: 'jpyy - 短剧', key: 'short' },
];

/**
 * 生成 Manifest（根据用户配置动态生成）
 *
 * @param {string[]} enabledCategories - 启用的类型
 * @param {Object} options - 选项
 * @param {boolean} [options.enableStream=true] - 是否启用 stream 功能
 * @param {boolean} [options.enableJpyy=true] - 是否启用 jpyy 源
 * @returns {Object}
 */
export function generateManifest(enabledCategories, options = {}) {
  const {
    enableStream = true,
    enableJpyy = true,
  } = options;

  const jpyyEnabled = enabledCategories || ['movie', 'series', 'variety', 'anime', 'short'];

  const catalogs = enableJpyy
    ? ALL_CATALOGS
        .filter(c => jpyyEnabled.includes(c.key))
        .map(({ key, ...rest }) => ({
          ...rest,
          extra: [
            { name: 'search', isRequired: false },
            { name: 'skip', isRequired: false },
          ],
        }))
    : [];

  const resources = ['catalog', 'meta', 'stream'];

  const idPrefixes = [];
  if (enableJpyy) idPrefixes.push('tt', 'jp');

  return {
    id: 'com.local.jinpai',          // 保持不变，避免已安装用户需重新安装
    version: '1.1.0',
    name: enableJpyy ? 'jpyy' : '无源',
    description: enableJpyy
      ? '金牌影视（支持 IMDb 映射、搜索）。仅供学习、演示使用！'
      : '无可用源。仅供学习、演示使用！',
    logo: 'https://obs.3688baihuo.com/upload/site_ico/20260531-1/92da5ddc802c076de628be1b70e6fb90_180x180.png',

    resources,
    types: ['movie', 'series'],
    catalogs,
    idPrefixes,

    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },

    config: [
      { key: 'bd',     title: '金牌影视域名',  type: 'text',    required: false },
      { key: 'tk',     title: 'TMDB API Key', type: 'text',    required: false },
      { key: 'stream', title: '启用 Stream',  type: 'boolean', required: false },
    ],
  };
}

/**
 * 默认 Manifest（全类型）
 */
export const MANIFEST = generateManifest();
