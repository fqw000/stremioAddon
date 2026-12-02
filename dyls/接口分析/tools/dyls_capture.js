/*
 * 电影猎手 / 55App 抓包脚本 —— Surge / Loon / Quantumult X 通用
 * ------------------------------------------------------------------
 * 作用：抓取 app-v1.ecoliving168.com 的所有请求，把完整 URL（含
 *       pack + signature）、请求头、响应体写入持久化存储并输出日志。
 *
 * 安装（把 script-path 换成你的实际地址，本地文件用 file:///...）：
 *
 *   [Script]  (Surge)
 *   http-request ^https://app-v1\.ecoliving168\.com script-path=https://YOUR/dyls_capture.js,tag=dyls-req,requires-body=true
 *   http-response ^https://app-v1\.ecoliving168\.com script-path=https://YOUR/dyls_capture.js,tag=dyls-res,requires-body=true
 *
 *   (Loon 语法基本一致，正则写成 ^https?://app-v1\.ecoliving168\.com)
 *   (Quantumult X 用 [task_local]，写法同理)
 *
 * 用法：装好后打开 App 刷一遍各页面（首页/搜索/详情/播放），
 *       然后运行 dyls_export.js 导出全部抓到的请求。
 *
 * 注意：本脚本只能看到【加密后的 pack + signature】和请求头，
 *       看不到 pack 的明文参数，也拿不到密钥——那是 App 进程内的事，
 *       网络层代理天然看不到。要拿明文/密钥请用 Frida Hook（见文档）。
 */

var HOST = "app-v1.ecoliving168.com";
var KEY = "dyls_cap_v1";

function log(o) {
  try { console.log(typeof o === "string" ? o : JSON.stringify(o)); } catch (e) {}
}
function storeRead() {
  try { var s = $persistentStore.read(KEY); return s ? JSON.parse(s) : []; }
  catch (e) { return []; }
}
function storeWrite(arr) {
  try { $persistentStore.write(JSON.stringify(arr.slice(-200)), KEY); }
  catch (e) { log("store write err: " + e); }
}
function done() { try { $done({}); } catch (e) {} }
function hostMatch(u) { return String(u || "").indexOf(HOST) >= 0; }

var hasReq = (typeof $request !== "undefined") && $request && $request.url;
var hasRes = (typeof $response !== "undefined") && $response;

// ---------- Response Script：记录响应 ----------
if (hasRes && hasReq && hostMatch($request.url)) {
  var body = $response.body;
  var bodyStr = "";
  try { bodyStr = body ? (typeof body === "string" ? body : new TextDecoder().decode(body)) : ""; }
  catch (e) { bodyStr = body ? String(body) : ""; }

  // 识别响应形态：明文JSON / base64url密文（x-app-data-encrypt）
  var isB64url = /^[A-Za-z0-9_\-]+$/.test(bodyStr) && bodyStr.length > 64;
  var bodyKind = "json";
  try { JSON.parse(bodyStr); bodyKind = "json"; }
  catch (e) { if (isB64url) bodyKind = "base64url-cipher"; }

  var rec = {
    t: new Date().toISOString(),
    phase: "RESP",
    url: $request.url,
    status: $response.status,
    bodyLen: bodyStr.length,
    bodyKind: bodyKind,
    body: bodyStr.slice(0, 4000)
  };
  var arr = storeRead();
  arr.push(rec);
  storeWrite(arr);

  log({ phase: "RESP", status: rec.status, bodyLen: rec.bodyLen,
        bodyKind: bodyKind, url: rec.url.slice(0, 160) });
  done();

// ---------- Request Script：记录请求 ----------
} else if (hasReq && hostMatch($request.url)) {
  var url = $request.url;
  var qidx = url.indexOf("?");
  var path = qidx >= 0 ? url.substring(0, qidx) : url;
  var query = qidx >= 0 ? url.substring(qidx + 1) : "";

  var pack = "", sig = "";
  var mp = query.match(/(?:^|&)pack=([^&]*)/);  if (mp) pack = mp[1];
  var ms = query.match(/(?:^|&)signature=([^&]*)/); if (ms) sig = ms[1];

  var rec2 = {
    t: new Date().toISOString(),
    phase: "REQ",
    url: url,
    path: path.replace("https://" + HOST, ""),
    pack: pack,
    signature: sig,
    headers: Object.assign({}, $request.headers || {})
  };
  var arr2 = storeRead();
  arr2.push(rec2);
  storeWrite(arr2);

  log({ phase: "REQ", path: rec2.path,
        packLen: pack.length, signature: sig,
        ua: rec2.headers["User-Agent"] || rec2.headers["user-agent"] });
  done();

// ---------- 未命中目标域名：放行 ----------
} else {
  done();
}
