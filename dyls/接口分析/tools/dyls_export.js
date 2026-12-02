/*
 * 电影猎手 / 55App —— 抓包结果导出脚本（Surge / Loon / Quantumult X 通用）
 * ------------------------------------------------------------------
 * 用法：在 Surge/Loon 里以【手动/generic 脚本】方式运行本文件，
 *       它会把 dyls_capture.js 抓到的所有请求导出到剪贴板 + 通知 + 日志。
 *       导出后把剪贴板内容贴给我即可，我据此枚举全部接口和参数。
 *
 * Surge 配置示例：
 *   [Script]
 *   dyls-export = type=generic,script-path=https://YOUR/dyls_export.js
 *
 * Loon 配置示例：
 *   dyls-export = tag=dyls-export,script-path=https://YOUR/dyls_export.js
 */

var KEY = "dyls_cap_v1";
var HOST = "app-v1.ecoliving168.com";

function log(o) {
  try { console.log(typeof o === "string" ? o : JSON.stringify(o)); } catch (e) {}
}
function read() {
  try { var s = $persistentStore.read(KEY); return s ? JSON.parse(s) : []; }
  catch (e) { return []; }
}

var arr = read();
var lines = [];
lines.push("=== 电影猎手抓包导出 共 " + arr.length + " 条 ===");
for (var i = 0; i < arr.length; i++) {
  var r = arr[i];
  if (r.phase === "REQ") {
    lines.push("[" + i + "] REQ " + r.t + " " + r.path);
    lines.push("  signature=" + r.signature);
    lines.push("  pack=" + r.pack);
    lines.push("  UA=" + (r.headers["User-Agent"] || r.headers["user-agent"] || ""));
  } else {
    lines.push("[" + i + "] RESP " + r.t + " status=" + r.status + " len=" + r.bodyLen
      + " kind=" + (r.bodyKind || "?"));
    lines.push("  body=" + (r.body || "").slice(0, 500));
  }
}
var text = lines.join("\n");

// 写剪贴板（各工具 API 不同，逐个兼容）
try {
  if (typeof $clipboard !== "undefined" && $clipboard.set) $clipboard.set(text);
  else if (typeof $pasteboard !== "undefined" && $pasteboard.set) $pasteboard.set(text);
} catch (e) { log("clipboard err: " + e); }

// 通知
try {
  if (typeof $notification !== "undefined" && $notification.post) {
    $notification.post("抓包导出 " + arr.length + " 条", HOST,
      text.length > 180 ? text.slice(0, 180) + "…" : text);
  }
} catch (e) { log("notify err: " + e); }

log(text);
try { $done(); } catch (e) {}
