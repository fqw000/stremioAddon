/* 央视片库 Addon 配置页交互。
   与 configure.html / configure.css 分离，便于缓存与维护。 */
var CATALOGS = [
  { id: 'cctv_doc', name: '央视纪录片', hint: 'jishi.cctv.com，支持 genre 子分类' },
  { id: 'cctv_tv', name: '央视电视剧', hint: 'yxg 接口，支持地区筛选' },
  { id: 'cctv_animation', name: '央视动画片', hint: 'yxg 接口，支持地区筛选' },
  { id: 'cctv_special', name: '央视特别节目', hint: 'yxg 接口，支持类型筛选' },
  { id: 'cctv_4k_tv', name: '电视剧4K', hint: '4K 专区，真 1080P' },
  { id: 'cctv_4k_doc', name: '纪录片4K', hint: '4K 专区，真 1080P' },
  { id: 'cctv_4k_science', name: '科教4K', hint: '4K 专区，真 1080P' },
  { id: 'cctv_search', name: '央视片库搜索', hint: '全库关键词搜索' }
];
var QUALITIES = [
  { id: 'stable_1080', name: '稳定源 · 真 1080P [4000]', hint: '直连；4K 专区常见' },
  { id: 'stable_360', name: '稳定源 · 标清 640x360 [850]', hint: '直连；兼容性最好' },
  { id: 'stable_270', name: '稳定源 · 流畅 480x270 [2000/1200/450]', hint: '直连；档位号虚标' },
  { id: 'h5e_1080', name: '网页源 · 真 1080P（加密 URL）', hint: '需解密后播放；最高画质' },
  { id: 'h5e_720', name: '网页源 · 真 720P（加密 URL）', hint: '需解密后播放；推荐电视端' },
  { id: 'h5e_sd', name: '网页源 · 480P 及以下（加密 URL）', hint: '需解密后播放；备用' }
];
var $ = function (id) { return document.getElementById(id); };

function decodeCfg(s) {
  if (!s) return null;
  try {
    var t = String(s).trim();
    if (!/^[\[{]/.test(t)) {
      t = decodeURIComponent(t);
      if (!/^[\[{]/.test(t)) {
        var b = t.replace(/-/g, '+').replace(/_/g, '/');
        b += '='.repeat((4 - (b.length % 4)) % 4);
        t = new TextDecoder().decode(Uint8Array.from(atob(b), function (c) { return c.charCodeAt(0); }));
      }
    } else if (t.charAt(0) === '%') {
      t = decodeURIComponent(t);
    }
    return JSON.parse(t);
  } catch (e) { return null; }
}

function initialCfg() {
  var q = new URLSearchParams(location.search).get('cfg');
  if (!q) {
    var parts = location.pathname.split('/').filter(Boolean);
    if (parts.length && parts[0] !== 'configure') q = parts[0];
  }
  return decodeCfg(q) || {};
}

function render(containerId, defs, selected) {
  var html = '';
  defs.forEach(function (d) {
    var checked = !selected || selected[d.id] !== false;
    html += '<label class="opt"><input type="checkbox" data-kind="' + containerId +
      '" value="' + d.id + '"' + (checked ? ' checked' : '') + '>' +
      '<span><strong>' + d.name + '</strong><span class="hint">' + d.hint + '</span></span></label>';
  });
  $(containerId).innerHTML = html;
}

function values(kind) {
  var out = {};
  document.querySelectorAll('input[data-kind="' + kind + '"]').forEach(function (el) {
    out[el.value] = el.checked;
  });
  return out;
}

function setAll(kind, on) {
  document.querySelectorAll('input[data-kind="' + kind + '"]').forEach(function (el) { el.checked = on; });
}

function syncProxyState() {
  var enabled = $('encryptedUrl').checked && $('streamEnabled').checked;
  $('decryptProxy').disabled = !enabled;
  $('proxyRow').classList.toggle('disabled', !enabled);
  $('proxyHint').textContent = enabled
    ? '仅在上面开启加密 URL 时生效。默认关闭：返回原始 asp/h5e/ 地址，由电视端原生解密层处理，服务器零视频流量。开启：加密源改写为 addon 的代理地址，视频分片经过服务器解密，任何播放器都能直接看（仅在客户端没有原生解密层时才需要）。'
    : '当前加密 URL 或 addon stream 总开关已关闭，加密源不会出现，代理选项无意义。请先开启上面的开关。';
}

var pre = initialCfg();
render('catalogBox', CATALOGS, pre.catalogs);
render('qualityBox', QUALITIES, pre.qualities);
$('debug').checked = pre.debug === true;
$('streamEnabled').checked = pre.streamEnabled !== false;
// 快速回源默认开启：仅当配置显式为 false 时才取消勾选。
$('fastReturn').checked = pre.fastReturn !== false;
$('encryptedUrl').checked = pre.encryptedUrl !== false;
// 默认不解密：只有配置显式为 true 时才勾选，交给客户端原生解密层处理。
$('decryptProxy').checked = pre.decryptProxy === true;
$('streamEnabled').addEventListener('change', syncProxyState);
$('encryptedUrl').addEventListener('change', syncProxyState);
syncProxyState();

$('catAll').onclick = function () { setAll('catalogBox', true); };
$('catNone').onclick = function () { setAll('catalogBox', false); };
$('qAll').onclick = function () { setAll('qualityBox', true); };
$('qNone').onclick = function () { setAll('qualityBox', false); };
$('qRecommend').onclick = function () {
  setAll('qualityBox', false);
  ['stable_1080', 'stable_360', 'h5e_1080', 'h5e_720'].forEach(function (id) {
    var el = document.querySelector('input[data-kind="qualityBox"][value="' + id + '"]');
    if (el) el.checked = true;
  });
};

$('form').addEventListener('submit', function (e) {
  e.preventDefault();
  var cfg = {
    version: 3,
    catalogs: values('catalogBox'),
    qualities: values('qualityBox'),
    streamEnabled: $('streamEnabled').checked,
    fastReturn: $('fastReturn').checked,
    encryptedUrl: $('encryptedUrl').checked,
    decryptProxy: $('decryptProxy').checked,
    debug: $('debug').checked
  };
  var encoded = encodeURIComponent(JSON.stringify(cfg));
  var manifestUrl = location.origin + '/' + encoded + '/manifest.json';
  $('install').href = 'stremio://' + manifestUrl.replace(/^https?:\/\//, '');
  $('urlText').textContent = manifestUrl;
  // 日志链接不再放到显性区域：只在隐藏区通过按钮按需打开。
  $('cfgText').textContent = JSON.stringify(cfg, null, 2);
  $('out').classList.add('show');
});

/* 复制安装链接：navigator.clipboard 只在安全上下文（https / localhost）可用。
   局域网 http://192.168.x.x:3000 下该 API 不存在，必须回退到 execCommand。 */
function copyText(text) {
  return new Promise(function (resolve, reject) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(resolve).catch(function () {
        fallbackCopy(text) ? resolve() : reject(new Error('clipboard denied'));
      });
      return;
    }
    fallbackCopy(text) ? resolve() : reject(new Error('clipboard unavailable'));
  });
}

function fallbackCopy(text) {
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, ta.value.length);
  var ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

$('copy').onclick = function () {
  var url = $('urlText').textContent;
  if (!url) return;
  copyText(url).then(function () {
    $('copy').textContent = '已复制';
  }).catch(function () {
    // 最后手段：选中文本让用户手动复制，不要静默失败。
    var range = document.createRange();
    range.selectNodeContents($('urlText'));
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    $('copy').textContent = '请手动复制';
  }).then(function () {
    setTimeout(function () { $('copy').textContent = '复制链接'; }, 1800);
  });
};

/* 隐藏入口：连点页脚访客徽章 4 次才显示「运行日志」区块与日志链接。
   日志开关不再作为显性配置项暴露在表单里。 */
(function () {
  var clicks = 0;
  $('visitorBadge').addEventListener('click', function (e) {
    e.preventDefault();
    clicks += 1;
    if (clicks >= 4 && $('secretLogs').hidden) {
      $('secretLogs').hidden = false;
      $('secretLogs').scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
  $('openLogsBtn').addEventListener('click', function () {
    // 用当前表单配置构造日志 URL；debug 未勾选时日志页会显示「已关闭」提示。
    var cfg = {
      version: 3,
      catalogs: values('catalogBox'),
      qualities: values('qualityBox'),
      streamEnabled: $('streamEnabled').checked,
      fastReturn: $('fastReturn').checked,
      encryptedUrl: $('encryptedUrl').checked,
      decryptProxy: $('decryptProxy').checked,
      debug: $('debug').checked
    };
    var encoded = encodeURIComponent(JSON.stringify(cfg));
    window.open(location.origin + '/' + encoded + '/api/logs?format=html', '_blank', 'noopener');
  });
})();
