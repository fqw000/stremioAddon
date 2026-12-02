/** configure 配置页 HTML（勾选 catalog 与 provider + 官方源解析服务） */
import { CATALOGS } from './catalog.js';
import { allProviders } from './providers.js';

const catalogList = Object.entries(CATALOGS).map(([id, c]) => ({ id, name: c.name }));
const providerList = allProviders();

export const CONFIGURE_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>电影猎手 Dyls · Stremio Addon 配置</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#0e1117;color:#e6e6e6;padding:24px;max-width:860px;margin:auto}
h1{font-size:22px}h2{font-size:16px;margin-top:28px;color:#8ab4f8}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:8px}
label{display:flex;align-items:center;gap:8px;padding:9px 12px;background:#1a1f2b;border:1px solid #2a3140;border-radius:8px;cursor:pointer;font-size:14px}
label:hover{border-color:#8ab4f8}
label input{accent-color:#8ab4f8;width:16px;height:16px}
.badge{font-size:11px;padding:1px 6px;border-radius:10px;background:#2a3140;color:#9aa7bd;margin-left:auto}
.badge.off{background:#3a2a2a;color:#e0a0a0}
.badge.gov{background:#1d3a2a;color:#8fe0a0}
button{margin-top:24px;padding:12px 22px;font-size:15px;font-weight:600;border:0;border-radius:8px;background:#8ab4f8;color:#0e1117;cursor:pointer}
button:hover{background:#a8c7fa}
input[type=text]{width:100%;margin-top:8px;padding:10px 12px;background:#1a1f2b;border:1px solid #2a3140;border-radius:8px;color:#e6e6e6;font-size:13px}
#result{margin-top:20px;padding:14px;background:#161b26;border:1px solid #2a3140;border-radius:8px;word-break:break-all;font-size:13px;line-height:1.7}
a{color:#8ab4f8}
.hint{color:#9aa7bd;font-size:13px;line-height:1.7}
.warn{background:#2a2015;border:1px solid #5a4520;color:#e8c98a;padding:10px 12px;border-radius:8px;font-size:13px;line-height:1.6}
code{background:#1a1f2b;padding:1px 5px;border-radius:4px}
</style></head><body>
<h1>🎬 电影猎手 Dyls · Stremio Addon</h1>
<p class="hint">站内 ID 与 IMDb <code>tt</code> ID 均兼容；<strong>官方源（bilibili/优酷/人人影视等）永远优先返回</strong>，catvod 资源站作为备选。</p>

<div class="warn">✅ 官方源（⭐）已内置解析：<code>parse_</code> 令牌会通过 <code>movie_addr/parse</code> 自动换成可播直链（如 bilibili 官方源），并优先返回。catvod 资源站源作为备选。</div>

<h2>① 选择目录 Catalog</h2>
<div class="grid" id="catalogs"></div>

<h2>② 选择官方源 Provider（优先返回 ⭐）</h2>
<div class="grid" id="officials"></div>

<h2>③ 选择 catvod 资源站 Provider（备选）</h2>
<div class="grid" id="catvods"></div>
<p class="hint">不勾选任何线路 = 启用全部。播放时逐线路补齐分集，与 IPA / 网页版一致。</p>

<h2>④ IMDb 多语言匹配（可选）</h2>
<input type="text" id="tmdbKey" placeholder="TMDB API Key（选填，用于 ttid 匹配中文名）">
<p class="hint">填写你自己的 TMDB API Key 后，用 tt 开头的 IMDb ID 时能搜中文别名匹配到本站资源（如 Forrest Gump → 阿甘正传）。不填则只用英文原名匹配。Key 会编码进安装链接，仅你本人使用。</p>

<h2>⑤ 调试日志（默认关闭）</h2>
<label><input type="checkbox" id="logSwitch"> 开启日志 <span class="badge off">默认关</span></label>
<p class="hint">仅在排查异常时打开：开关会编码进安装链接，Vercel 函数日志中可看到路由/目录/搜索/分集补齐/官方源解析/异常分类打点（不含鉴权参数）。</p>

<div class="hint" style="margin-top:24px">▶ 播放时按「一集一请求」处理：点开某一集，只解析这一集的全部线路官方源为可播直链，不留无法播放的令牌。</div>

<button onclick="gen()">生成安装链接</button>
<div id="result"></div>

<script>
const CATALOGS = ${JSON.stringify(catalogList)};
const PROVIDERS = ${JSON.stringify(providerList)};
const cBox = document.getElementById('catalogs');
const oBox = document.getElementById('officials');
const vBox = document.getElementById('catvods');
CATALOGS.forEach(c=>{
  const l=document.createElement('label');
  l.innerHTML='<input type="checkbox" checked value="'+c.id+'"> '+c.name;
  cBox.appendChild(l);
});
PROVIDERS.forEach(p=>{
  const l=document.createElement('label');
  const badge = p.official
    ? '<span class="badge gov">⭐官方源</span>'
    : '<span class="badge">catvod</span>';
  l.innerHTML='<input type="checkbox" checked value="'+p.code+'"> '+p.name+badge;
  (p.official?oBox:vBox).appendChild(l);
});
function b64url(s){return btoa(unescape(encodeURIComponent(s))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');}
function gen(){
  const cats=[...cBox.querySelectorAll('input:checked')].map(x=>x.value);
  const provs=[...oBox.querySelectorAll('input:checked'),...vBox.querySelectorAll('input:checked')].map(x=>x.value);
  const logOn=document.getElementById('logSwitch').checked;
  const tk=document.getElementById('tmdbKey').value.trim();
  const cfg=b64url(JSON.stringify({catalogs:cats,providers:provs,log:logOn,tk:tk}));
  const base=location.origin;
  const manifestUrl=base+'/'+cfg+'/manifest.json';
  const installUrl='stremio://'+location.host+'/'+cfg+'/manifest.json';
  document.getElementById('result').innerHTML=
    '<strong>Install Link：</strong><br><a href="'+installUrl+'">'+installUrl+'</a><br><br>'+
    '<strong>Manifest URL：</strong><br>'+manifestUrl+'<br><br>'+
    '<span class="hint">复制 Install Link 到浏览器地址栏，或粘贴到 Stremio 的 Add-on 安装框。</span>';
}
</script></body></html>`;
