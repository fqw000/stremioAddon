/**
 * 日志系统（默认关闭）。
 *
 * 设计原则（对齐用户《日志系统规范》）：
 *  - 默认关闭：只有 configure 页显式打开（config.log=true）才输出，生产零噪音。
 *  - 分类清晰：ROUTE / CATALOG / META / STREAM / PROVIDER / API / ERROR。
 *  - 便于调试：每次请求带唯一 reqId，格式化 [时间][级别][分类][reqId] 消息。
 *  - 不泄露敏感信息：pack/signature 等鉴权参数一律不打印。
 *
 * 用法：
 *   const log = createLogger(config.log);
 *   log.info('STREAM', reqId, '解析当前集', { id, episode });
 *   log.error('API', reqId, '接口失败', e.message);
 *   return { headers: logHeaders(config.log) };  // 可选：响应头回显开关状态
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let seq = 0;

/** 生成短请求 id（同一请求链路复用） */
export function newReqId(prefix = 'r') {
  seq = (seq + 1) % 100000;
  return `${prefix}${Date.now().toString(36)}${seq.toString(36)}`;
}

/** 从 config 读取日志开关，默认 false */
export function logEnabled(config) {
  return !!(config && config.log === true);
}

/**
 * 创建 logger。enabled=false 时所有方法都是空操作（零开销、零输出）。
 */
export function createLogger(enabled = false) {
  const noop = () => {};
  if (!enabled) {
    return { enabled: false, debug: noop, info: noop, warn: noop, error: noop };
  }
  const emit = (level, category, reqId, msg, extra) => {
    if (LEVELS[level] < LEVELS.info && level === 'debug' && !process.env.DYLS_LOG_DEBUG) return;
    const ts = new Date().toISOString();
    const tail = extra === undefined ? '' : ' ' + (typeof extra === 'string' ? extra : safeJson(extra));
    // 输出到 stderr，不污染 stdout / HTTP 响应
    process.stderr.write(`[${ts}][${level.toUpperCase()}][${category}][${reqId || '-'}] ${msg}${tail}\n`);
  };
  return {
    enabled: true,
    debug: (c, r, m, e) => emit('debug', c, r, m, e),
    info:  (c, r, m, e) => emit('info',  c, r, m, e),
    warn:  (c, r, m, e) => emit('warn',  c, r, m, e),
    error: (c, r, m, e) => emit('error', c, r, m, e),
  };
}

function safeJson(o) {
  try {
    const s = JSON.stringify(o);
    return s.length > 1500 ? s.slice(0, 1500) + '…' : s;
  } catch { return String(o); }
}
