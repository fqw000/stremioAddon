// src/hls/rules.js —— Edge 兼容版（无 node:fs）
//
// 与 catvod/src/hls/rules.js 行为一致，差异仅在于规则来源：
//   catvod     : 运行时 fs.readFileSync(config/adRules.json)
//   dongpiandi : 构建期内嵌 rules-data.js（Edge Runtime 无文件系统）
//
// 对外 API 保持不变：getRules / findSourceGroup / compileRule / invalidateSourceMap

import { createLogger } from '../logger.js';
import { AD_RULES_DATA } from './rules-data.js';

const log = createLogger('HLS:Rules');

let _rulesCache = null;
let _sourceGroupMap = null;

/**
 * 加载规则（内存版）
 * @returns {{ rules: any[], ads: string[] }}
 */
export function loadRules() {
  _rulesCache = {
    rules: Array.isArray(AD_RULES_DATA.rules) ? AD_RULES_DATA.rules : [],
    ads: Array.isArray(AD_RULES_DATA.ads) ? AD_RULES_DATA.ads : [],
  };
  log.info(`[rules] loaded ${_rulesCache.rules.length} groups, ${_rulesCache.ads.length} ad domains (embedded)`);
  return _rulesCache;
}

export function getRules() {
  return _rulesCache || loadRules();
}

/**
 * 源 → 规则组映射。
 * dongpiandi 是单源 addon，暂无 sources.json 的 adRuleGroup 概念；
 * 保留接口以便将来扩展，当前返回空映射，走 host 匹配 fallback。
 */
function loadSourceGroupMap() {
  if (_sourceGroupMap) return _sourceGroupMap;
  _sourceGroupMap = {};
  return _sourceGroupMap;
}

export function invalidateSourceMap() {
  _sourceGroupMap = null;
}

/**
 * host 匹配：
 *   - 含 "/" 的模式（如 "shturl.cc/kw314KJ"）→ 整体字符串 includes
 *   - 纯 host 模式 → 精确 / 后缀 / 包含匹配
 */
function matchHost(url, hostPattern) {
  if (hostPattern.includes('/')) {
    return url.includes(hostPattern);
  }
  try {
    const hostname = new URL(url).hostname;
    return (
      hostname === hostPattern ||
      hostname.endsWith('.' + hostPattern) ||
      hostname.includes(hostPattern)
    );
  } catch {
    return false;
  }
}

/**
 * 查找命中的规则组
 * 1. sourceId → adRuleGroup（当前为空，预留）
 * 2. host 匹配 fallback
 */
export function findSourceGroup(url, sourceId) {
  const rules = getRules();

  if (sourceId) {
    const groupName = loadSourceGroupMap()[sourceId];
    if (groupName) {
      const g = rules.rules.find((r) => r.name === groupName);
      if (g) return g;
      log.warn(`[rules] 指定 ${sourceId} → "${groupName}"，但规则库无此组`);
    }
  }

  for (const g of rules.rules) {
    const hosts = g.hosts || (g.host ? [g.host] : []);
    for (const h of hosts) {
      if (matchHost(url, h)) return g;
    }
  }

  return null;
}

/**
 * 编译单条规则为正则
 *   - 纯数字（"17.19"）→ 整段删除
 *   - 含 "#" 或正则元字符 → 视为正则
 *   - 纯字面量（"更多"）→ #EXTINF 行含关键词的片段整段删除
 */
export function compileRule(raw) {
  const s = String(raw).trim();
  if (!s) return null;

  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const esc = s.replace(/\./g, '\\.');
    return new RegExp(`#EXTINF:\\s*${esc}[^\\n]*\\n[^\\n]*(?:\\n|$)`, 'g');
  }

  if (s.startsWith('#') || /[\\*+?()[\]{}|^$]/.test(s)) {
    try {
      return new RegExp(s, 'g');
    } catch (e) {
      log.warn(`[rules] invalid regex "${s}": ${e.message}`);
      return null;
    }
  }

  const esc = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`#EXTINF[^\\n]*${esc}[^\\n]*\\n[^\\n]*(?:\\n|$)`, 'g');
}
