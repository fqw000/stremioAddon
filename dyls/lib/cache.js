/**
 * 三级缓存：L1 内存 → L2 Upstash Redis → L3 CDN(s-maxage，由 handler 设置头部)
 *
 * 借鉴 jpyy555 的前缀设计：所有 key 带 APP_PREFIX（环境变量，默认 dyls），
 * 多个 addon 项目共用一个 Upstash Redis 数据库时靠前缀隔离，互不污染。
 *   key = `${APP_PREFIX}:${namespace}:${id}`
 *   例：dyls:detail:LZ65D / dyls:addr:LZ65D|rym3u8 / dyls:parse:<token>
 *
 * 零第三方依赖：Upstash REST 用原生 fetch。Redis 未配置或报错时静默降级到 L1，
 * 不影响业务。Edge/Node 通用（只用 Web Standard API）。
 */

const APP_PREFIX = (typeof process !== 'undefined' && process.env?.APP_PREFIX) || 'dyls';
const UPSTASH_URL = (typeof process !== 'undefined' && process.env?.UPSTASH_REDIS_REST_URL) || '';
const UPSTASH_TOKEN = (typeof process !== 'undefined' && process.env?.UPSTASH_REDIS_REST_TOKEN) || '';

const mem = new Map();            // key -> { value, expireAt }
const inflight = new Map();       // 并发去重：同 key 的 L2 读取只发一次
const MAX_MEM = 500;

function now() { return Date.now(); }
function fullKey(ns, id) { return `${APP_PREFIX}:${ns}:${id}`; }

function memGet(key) {
  const e = mem.get(key);
  if (!e) return undefined;
  if (e.expireAt && now() > e.expireAt) { mem.delete(key); return undefined; }
  return e.value;
}
function memSet(key, value, ttlSec) {
  if (mem.size >= MAX_MEM) { // 简单 FIFO 淘汰
    const first = mem.keys().next().value;
    if (first) mem.delete(first);
  }
  mem.set(key, { value, expireAt: ttlSec > 0 ? now() + ttlSec * 1000 : 0 });
}

async function redisCmd(...args) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return null;
  try {
    const r = await fetch(`${UPSTASH_URL}/pipeline`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args.map(a => Array.isArray(a) ? a : [a])),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } // 静默降级
}

/** 读缓存：L1 命中直接返回；否则 L2（并发去重），回填 L1。未命中返回 undefined。 */
export async function getCache(ns, id) {
  const key = fullKey(ns, id);
  const v1 = memGet(key);
  if (v1 !== undefined) return v1;
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return undefined;

  // 并发去重：同 key 只发一次 Redis 请求
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    const res = await redisCmd(['GET', key]);
    const raw = res?.[0]?.result;
    if (raw == null) return undefined;
    try {
      const val = JSON.parse(raw);
      memSet(key, val, 0); // L1 不设过期，TTL 由 L2 保证；进程内复用
      return val;
    } catch { return undefined; }
  })();
  inflight.set(key, p);
  try { return await p; } finally { inflight.delete(key); }
}

/**
 * 写缓存：同时写 L1 和 L2。L2 用 SET EX（秒级 TTL），不阻塞主流程可 fire-and-forget。
 * @param ttlSec  <=0 表示不写 L2
 */
export function setCache(ns, id, value, ttlSec = 300) {
  const key = fullKey(ns, id);
  memSet(key, value, ttlSec);
  if (ttlSec > 0 && UPSTASH_URL && UPSTASH_TOKEN) {
    // 不 await：日志/缓存写入不拖慢响应
    redisCmd(['SET', key, JSON.stringify(value), 'EX', String(Math.floor(ttlSec))]).catch(() => {});
  }
}

/** 缓存统计（调试用） */
export function cacheStats() {
  return {
    prefix: APP_PREFIX,
    l1Entries: mem.size,
    redis: UPSTASH_URL && UPSTASH_TOKEN ? 'upstash' : 'memory-only',
  };
}

export { APP_PREFIX };
