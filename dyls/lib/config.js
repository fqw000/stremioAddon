/**
 * Stremio addon 配置：编码进 URL path，形如 /<b64url>/manifest.json
 * b64url = base64url(JSON)，包含：
 *   catalogs:   启用的 catalog id 列表
 *   providers:  启用的线路 code 列表；空数组/null = 全部线路
 *   log:        日志开关，默认 false（configure 页可打开调试）
 *   tk:         TMDB API key（可选，用于 IMDb 多语言别名匹配；无则只用 Cinemeta 原名）
 *
 * 注：maxResolve（解析集数上限）已移除——单集模式下一次只解析当前一集的
 * 全部官方源。旧配置串里残留的 maxResolve 会被忽略。
 */
export const DEFAULT_CONFIG = {
  catalogs: ['dyls_all', 'dyls_movie', 'dyls_series', 'dyls_anime', 'dyls_variety', 'dyls_hot'],
  providers: [],      // 空 = 全部线路
  log: false,         // 日志默认关闭
  tk: '',             // TMDB API key（可选）
};

export function encodeConfig(obj) {
  return Buffer.from(JSON.stringify(obj || DEFAULT_CONFIG), 'utf8').toString('base64url');
}

export function decodeConfig(s) {
  if (!s) return { ...DEFAULT_CONFIG };
  try {
    const o = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    return {
      catalogs: Array.isArray(o.catalogs) ? o.catalogs : [...DEFAULT_CONFIG.catalogs],
      providers: Array.isArray(o.providers) ? o.providers : [],
      log: o.log === true,
      tk: typeof o.tk === 'string' ? o.tk : '',
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
