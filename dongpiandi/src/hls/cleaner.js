// src/hls/cleaner.js —— Edge 兼容版
//
// 对外签名与返回结构与 catvod/src/hls/cleaner.js 完全一致：
//   cleanHls(url, sourceId, { addonBaseUrl, hlsConfig, sourceCfg })
//
// 唯一差异：规则来源改为内嵌数据（rules.js），无 node:fs 依赖。

import { filterPlaylist, DEFAULT_RULES } from './filter-playlist.js';
import { findSourceGroup, compileRule, getRules } from './rules.js';
import { fetchManifestWithMeta } from './fetchManifest.js';
import { isMasterPlaylist, rewriteMaster } from './master.js';
import { createLogger } from '../logger.js';

const log = createLogger('HLS');

export const DEFAULT_HLS_CONFIG = {
  maxReduction: 0.3,
  maxHits: 50,
  enableAdDomains: true,
};

/** ---------- 规则适配器：cleaner 规则 → 核心 DEFAULT_RULES 格式 ---------- */
function adaptCleanerRules(sourceId, url) {
  const cleanerRules = getRules();
  const group = findSourceGroup(url, sourceId);

  const adapted = {
    globalRegex: [...DEFAULT_RULES.globalRegex],
    globalKeywords: [...DEFAULT_RULES.globalKeywords],
    hostRules: [...DEFAULT_RULES.hostRules],
  };

  // 1. 全局 ads 域名黑名单 → 转为 globalKeywords
  if (cleanerRules.ads?.length) {
    adapted.globalKeywords.push(...cleanerRules.ads);
  }

  // 2. 源分组规则 → 转为 hostRules
  if (group) {
    const host = new URL(url).hostname;
    const hostRule = { host, keywords: [], regex: [] };
    for (const raw of group.regex || group.rule || []) {
      try {
        const re = compileRule(raw);
        if (re) hostRule.regex.push(re);
      } catch { /* ignore */ }
    }
    if (hostRule.keywords.length || hostRule.regex.length) {
      adapted.hostRules.push(hostRule);
    }
  }

  return adapted;
}

/** ---------- 主清洗入口 ---------- */
export async function cleanHls(url, sourceId, { addonBaseUrl, hlsConfig = {}, sourceCfg = {} }) {
  const cfg = { ...DEFAULT_HLS_CONFIG, ...hlsConfig };

  // ===== fetch 阶段 =====
  let text, fetchAttempts = [];
  try {
    const r = await fetchManifestWithMeta(url, {
      ua: sourceCfg.ua, referer: sourceCfg.referer, timeoutMs: sourceCfg.timeoutMs,
      retries: sourceCfg.retries, srcId: sourceId,
    });
    fetchAttempts = r.attempts;
    if (!r.ok) {
      const last = r.attempts[r.attempts.length - 1];
      const reasonText = last?.error ? `${last.error.name}: ${last.error.message}` : `HTTP ${last?.response?.status}`;
      log.error(`[hls] fetch failed ${url}: ${reasonText}`);
      return { type: 'error', original: '', cleaned: '', hits: [], risk: 'high', degraded: true, reason: `fetch-failed: ${reasonText}`, fetchAttempts };
    }
    text = r.text;
  } catch (e) {
    log.error(`[hls] fetch failed ${url}: ${e.message}`);
    return { type: 'error', original: '', cleaned: '', hits: [], risk: 'high', degraded: true, reason: `fetch-failed: ${e.message}`, fetchAttempts };
  }

  // ===== Master 清单：仅重写，不去广告 =====
  if (isMasterPlaylist(text)) {
    return {
      type: 'master',
      original: text,
      cleaned: rewriteMaster(text, url, sourceId, addonBaseUrl),
      hits: [], risk: 'low', fetchAttempts,
    };
  }

  // ===== Media 清单：调用核心算法 =====
  const adaptedRules = adaptCleanerRules(sourceId, url);
  const coreResult = filterPlaylist(text, url, { rules: adaptedRules });

  // ===== 结果映射回 cleaner 返回结构 =====
  const hits = coreResult.report.removed.map(r => ({
    rule: r.reasons[0] || 'unknown',
    matched: r.uri,
    removed: 1,
  }));

  // 复用原 detectRisk 做最后一道熔断
  const riskInfo = detectRisk(text, coreResult.body, hits, cfg);

  if (riskInfo.risk === 'high') {
    log.warn(`[hls] high risk (${riskInfo.reason}), degrade to original`);
    return {
      type: 'media',
      original: text,
      cleaned: absolutizeUris(text, url),
      hits, risk: 'high', degraded: true, reason: riskInfo.reason, fetchAttempts,
    };
  }

  return {
    type: 'media',
    original: text,
    cleaned: absolutizeUris(coreResult.body, url),
    hits,
    risk: riskInfo.risk,
    fetchAttempts,
  };
}

/* ===== 工具函数 ===== */

/** 把原始 m3u8 线路改写成走本 addon 的清洗地址（与 catvod buildCleanUrl 一致） */
export function buildCleanUrl(base, m3u8Url, srcId) {
  const p = new URLSearchParams({ url: m3u8Url });
  if (srcId) p.set('src', srcId);
  return `${String(base).replace(/\/$/, '')}/hls?${p.toString()}`;
}

export function countSegments(text) {
  let n = 0;
  for (const line of text.split('\n')) if (line.startsWith('#EXTINF')) n++;
  return n;
}

/** ads 黑名单行级删除 */
export function removeAdSegments(text, adList) {
  if (!adList?.length) return { text, hits: [] };
  const out = [];
  const hits = [];
  for (const line of text.split('\n')) {
    const m = line.match(/URI="([^"]+)"/);
    if (m && adList.some((ad) => m[1].includes(ad))) {
      hits.push(m[1]);
      continue;
    }
    if (!line.startsWith('#') && line.trim() && adList.some((ad) => line.includes(ad))) {
      hits.push(line);
      if (out.length && out[out.length - 1].startsWith('#EXTINF')) out.pop();
      continue;
    }
    out.push(line);
  }
  return { text: out.join('\n'), hits };
}

/** 媒体 URI 绝对化（含 #EXT-X-KEY 的 URI 属性） */
export function absolutizeUris(text, baseUrl) {
  const base = (() => { try { return new URL(baseUrl); } catch { return null; } })();
  if (!base) return text;
  const out = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) {
      const m = line.match(/URI="([^"]+)"/);
      if (m) {
        try {
          const abs = new URL(m[1], base).href;
          out.push(line.replace(`"${m[1]}"`, `"${abs}"`));
          continue;
        } catch {}
      }
      out.push(line);
    } else if (line.trim()) {
      try { out.push(new URL(line.trim(), base).href); }
      catch { out.push(line); }
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

export function detectRisk(original, cleaned, hits, config) {
  const before = countSegments(original);
  const after = countSegments(cleaned);
  if (before === 0) return { risk: 'low', reason: 'no-segments' };
  if (after === 0) return { risk: 'high', reason: 'all-removed', before, after };
  const reduction = (before - after) / before;
  if (reduction > config.maxReduction) {
    return { risk: 'high', reason: `reduction=${(reduction * 100).toFixed(1)}%`, before, after };
  }
  if (hits.length > config.maxHits) {
    return { risk: 'medium', reason: `hits=${hits.length}` };
  }
  return { risk: 'low', before, after };
}
