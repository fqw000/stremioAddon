/**
 * 电影猎手 / 55App 接口客户端（Node 版，零第三方依赖）
 *
 * 已逆向的鉴权协议（详见 /workspace/接口加密体系完全攻破.md）：
 *   pack      = RSA-2048 公钥加密(PKCS1 v1.5) {timestamp, ...params} -> base64 -> URL编码
 *   signature = HMAC-MD5(key, pack 的 base64 字符串)
 * 响应 index_recommend/search/detail 等为明文 JSON。
 */
import crypto from 'crypto';
import { getCache, setCache } from './cache.js';

const BASE = 'https://app-v1.ecoliving168.com';
const HMAC_KEY = '635a580fcb5dc6e60caa39c31a7bde48';
// 规范化后的 SPKI 公钥（原 IPA 提取的 PKCS#1 裸 key 缺 SPKI 包装，Node 需标准 SPKI）
const RSA_PUB_SPKI_B64 =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA02F/kPg5A2NX4qZ5JSns+bjhVMCC6JbTiTKpbgNgiXU+Kkorg6Dj76gS68gB8llhbUKCXjIdygnHPrxVHWfzmzisq9P9awmXBkCk74Skglx2LKHa/mNz9ivg6YzQ5pQFUEWS0DfomGBXVtqvBlOXMCRxp69oWaMsnfjnBV+0J7vHbXzUIkqBLdXSNfM9Ag5qdRDrJC3CqB65EJ3ARWVzZTTcXSdMW9i3qzEZPawPNPe5yPYbMZIoXLcrqvEZnRK1oak67/ihf7iwPJqdc+68ZYEmmdqwunOvRdjq89fQMVelmqcRD9RYe08v+xDxG9Co9z7hcXGTsUquMxkh29uNawIDAQAB';

const PUB = crypto.createPublicKey({
  key: Buffer.from(RSA_PUB_SPKI_B64, 'base64'),
  format: 'der',
  type: 'spki',
});

const HEADERS = {
  'X-Client-Version': '3092',
  'Accept': 'application/prs.55App.v2+json',
  'x-client-uuid': JSON.stringify({
    brand: 'Apple',
    device_id: '2AB8BC2A-6798-4B45-A1EC-E15832703437',
    model: 'iPhone 14 Pro Max',
    sdk_version: '3092',
    system_version: '16.2',
    type: 2,
  }),
  'X-Client-Setting': '{"pure-mode":true}',
  'User-Agent': 'fuelCalculation/1.0 (com.recording.fuelCalculation; build:2; iOS 16.2.0) Alamofire/5.6.4',
  'Accept-Language': 'zh-Hans-US;q=1.0, en-US;q=0.9',
  'Accept-Encoding': 'gzip',
};

/** 构造 pack + signature */
export function buildPack(params = {}) {
  const d = { timestamp: Date.now(), ...params };
  const plain = JSON.stringify(d);
  const enc = crypto.publicEncrypt(
    { key: PUB, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(plain, 'utf8'),
  );
  const b64 = enc.toString('base64');
  const pack = encodeURIComponent(b64);
  const sig = crypto.createHmac('md5', HMAC_KEY).update(b64).digest('hex');
  return { pack, sig };
}

/** 调用 /api/v1/<path>，返回解析后的 JSON；失败抛错 */
export async function call(path, params = {}, retry = 4, timeoutMs = 12000) {
  const { pack, sig } = buildPack(params);
  const url = `${BASE}/api/v1/${path}?pack=${pack}&signature=${sig}`;
  let lastErr;
  for (let i = 0; i < retry; i++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 502 || r.status === 504) { lastErr = new Error(`HTTP ${r.status}`); continue; }
      const text = await r.text();
      if (!text) { lastErr = new Error('empty body'); continue; }
      try { return JSON.parse(text); }
      catch { lastErr = new Error('non-json: ' + text.slice(0, 60)); }
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('request failed');
}

// ---------- 业务接口 ----------

/**
 * 首页推荐：返回板块数组。
 * ★ 加缓存（用户实证 2026-12）：catalog 首屏走这里，原先每次都回源上游，
 *   实测回源 0.6–0.9s。内容更新频率低，缓存 5 分钟即可。
 */
export async function recommend() {
  const hit = await getCache('recommend', 'index');
  if (hit) return hit;
  const j = await call('movie/index_recommend');
  const data = j?.data || [];
  if (data.length) setCache('recommend', 'index', data, 300); // 5 分钟
  return data;
}

/** 搜索：返回影片列表 */
export async function search(keyword, retry = 4, timeoutMs = 12000) {
  const hit = await getCache('search', keyword);
  if (hit) return hit;
  const j = await call('movie/search', { keyword }, retry, timeoutMs);
  const list = j?.data?.list || [];
  if (list.length) setCache('search', keyword, list, 600); // 10 分钟
  return list;
}

/** 详情：返回 data 对象（含 play_from 线路清单，但每条线路 list 可能为空） */
export async function detail(id) {
  const hit = await getCache('detail', id);
  if (hit) return hit;
  const j = await call('movie/detail', { id });
  const data = j?.data || null;
  if (data) setCache('detail', id, data, 1800); // 30 分钟
  return data;
}

/**
 * ★ 拉某条线路的全部分集（用户实证 2026-12）。
 * detail 的 play_from 只给"线路清单"，每条线路 list 多数为空/只有一条；
 * 真正的分集地址必须按 movie_id + from_code 逐线路请求 movie_addr/list。
 * 这正是 IPA 与网页 555k22.com 切换线路时的行为。
 * @param {string} movieId  站内短码 id
 * @param {string} fromCode 线路 code（pf.code）
 * @returns {Promise<Array>} 集数组 [{episode_id, episode_name, play_url, ...}]
 */
export async function addrList(movieId, fromCode, retry = 3, timeoutMs = 9000) {
  if (!movieId || !fromCode) return [];
  const key = `${movieId}|${fromCode}`;
  const hit = await getCache('addr', key);
  if (hit) return hit;
  for (let i = 0; i < retry; i++) {
    try {
      const j = await call('movie_addr/list', { movie_id: movieId, from_code: fromCode }, 2, timeoutMs);
      const d = j?.data;
      if (Array.isArray(d)) { setCache('addr', key, d, 1800); return d; } // 30 分钟
    } catch { /* 重试 */ }
  }
  return [];
}

/**
 * ★ 分类懒加载（用户 IPA 抓包实证 2026-12）：GET /api/v1/movie/screen/list
 *   pack 明文含 class（分类名字符串）+ page + pageSize；返回 {list,total,page,pageSize}。
 *   pageSize 实测 10/20/30 有效，>30 服务端拒绝。这是 index_recommend 每板块 9 条之外的
 *   "查看更多"全量数据接口，与 IPA 分类页一致。
 * @param {string} className  分类名（如 电影/电视剧/综艺/动漫/动作/喜剧/netflix）
 * @param {number} page  页码，从 1 开始
 * @param {number} pageSize  每页条数（10/20/30）
 */
export async function screenList(className, page = 1, pageSize = 30, retry = 3, timeoutMs = 10000) {
  if (!className) return { list: [], total: 0, page, pageSize };
  for (let i = 0; i < retry; i++) {
    try {
      const j = await call('movie/screen/list', { class: className, page, pageSize }, 2, timeoutMs);
      const d = j?.data;
      if (d && Array.isArray(d.list)) return d;
    } catch { /* 重试 */ }
  }
  return { list: [], total: 0, page, pageSize };
}

/** 热搜榜（加 5 分钟缓存，避免每次回源） */
export async function ranking() {
  const hit = await getCache('ranking', 'hot');
  if (hit) return hit;
  const j = await call('movie/search_ranking');
  const data = j?.data || {};
  if (data && Object.keys(data).length) setCache('ranking', 'hot', data, 300);
  return data;
}

/**
 * ★ 官方源解析：把 parse_<hex> 令牌换成可播直链。
 * 实证（用户抓包 2026-12）：POST/GET /api/v1/movie_addr/parse
 *   pack 明文 = {timestamp, from_code, play_url}  → data.url = 可播 mp4/m3u8
 * @param {string} from_code  线路 code（如 bilibili / bytedance / cloudflare）
 * @param {string} playUrl    detail 返回的 parse_<hex> 令牌
 * @returns {Promise<string|null>} 可播 URL 或 null
 */
export async function parseAddr(from_code, playUrl, retry = 3) {
  if (!from_code || !playUrl) return null;
  const key = `${from_code}|${playUrl}`;
  const hit = await getCache('parse', key);
  if (hit) return hit;
  for (let i = 0; i < retry; i++) {
    try {
      const j = await call('movie_addr/parse', { from_code, play_url: playUrl }, 2, 10000);
      const url = j?.data?.url;
      if (url && /^https?:\/\//i.test(url)) {
        setCache('parse', key, url, 180); // 直链含 verify 时间戳，保守 3 分钟
        return url;
      }
    } catch { /* 重试 */ }
  }
  return null;
}
