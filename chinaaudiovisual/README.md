# Stremio Addon · 中国视听（四模块版）

> 完整权威文档见 **[`docs/08-Stremio-Addon-完整使用说明.md`](../docs/08-Stremio-Addon-完整使用说明.md)**（设计评估 / 四模块 API / 字段表 / 部署 / 验证清单）。
> 背景：[`docs/07`](../docs/07-Stremio-Addon-现签方案.md)（出口 IP 实测）｜[`docs/06`](../docs/06-认证时效与免刷新机制.md)｜[`docs/05`](../docs/05-直播403诊断与App抓包协作.md)（直播 UA）。

状态：**可运行**。四模块（catalog / search / meta / stream）全部实现；本地端到端验证：影视现签 `206 video/mp4`、直播现取带**新 auth_key**、search 命中、meta 分集；离线自检 **35/35** 通过。真实海报/简介等 meta 富化为可选增强，见 [docs/09](../docs/09-Meta富化方案-IMDb与TMDB.md)。

## 核心原理

静态 `out/*.m3u8` 会过期（直播 auth_key 几十分钟、vod sign 数小时）。addon 把 App 的「开播现取」逻辑搬到服务端，在用户点播那一刻现签/现取：

| 类型 | 点播时 addon 做什么 | 网络 |
| --- | --- | --- |
| 影视 VOD | 拿 baseUrl 现算 `?sign=` | **零网络**（纯 AES） |
| 直播 | 拿 code 现调 `/storage/geHuaLive` → 302 到新 auth_key m3u8 | 仅 `api.chinaaudiovisual.cn` |

关键点：**addon 自己从不拉流**，视频由 Stremio 从用户自己的 IP 拉——云端部署只需 API 域名可达。详见 [07](../docs/07-Stremio-Addon-现签方案.md)。

> **直播排障**：若直播提示「现取失败」或播放器 403，先在你部署 addon 的机器上跑 `node stremio/diagnose-live.js`（一键诊断出口 IP / 现取 / UA 三层）。最新结论（含「点播正常但直播 403」的三层根因、auth_key 为何过期、UA 白名单的作用边界）见 **[docs/10](../docs/10-直播现取403根因与UA真相.md)**。简短版：① 直播现取走 `api.chinaaudiovisual.cn/storage/geHuaLive`，其 WAF 会挡**云机房 IP（腾讯云/阿里云）与海外 IP**，需大陆家宽/移动原生 IP；② CDN 拉流的 UA 黑名单已按官方规范用 `behaviorHints.proxyHeaders.request.User-Agent`（值 `VLC/3.0.20 LibVLC/3.0.20`）自动注入解决，`notWebReady:true`，用户无需手动配 UA（Web 版 Stremio 需改用桌面/移动客户端）；③ VOD 是纯签名零网络，故任何出口都正常。

## 目录分层（v3：9 catalog，直播 movie 平铺 + 影视展开）

```
侧边栏 9 个 catalog
├─ 电视直播  [movie] → 132 频道各自独立 movie，直接平铺；板块（总台/超高清/卫视/地面/教育台）为 genre 标签
├─ 影视剧    [series] → 1183 剧名 series + 76 单集（西游记 30 集…）
├─ 动画片    [series] → 29 series（122 影片）
├─ 纪录片    [series] → 532 series（1005 影片）
├─ 文化      [series] → 217 series（735 影片）
├─ 历史      [series] → 41 series（136 影片）
├─ 体育      [series] → 895 series（1853 影片）
├─ 流金岁月  [series] → 35 series（37 影片）
└─ 光影岁月  [series] → 45 专题 series（73 影片）
```

**v3 改动**：① 直播每频道改为独立 movie 平铺（原为 5 板块 series）；② 单集栏目从「整个栏目 1 个巨型 series」改为「有专题按专题聚成 series、单集影片各自独立 series」（体育 1→895）。专题来自 `--probe` 里影视列表的 `group` 字段；构建用 `node stremio/build-catalog.js --probe cnav-probe-full.json`。列表做成 series（不是 catalog）以避免上千剧名撑爆侧边栏。完整评估见 [docs/08 §1~2](../docs/08-Stremio-Addon-完整使用说明.md)。

## 四模块 API 速查

| 模块 | 路由 | 返回 |
| --- | --- | --- |
| catalog | `/catalog/series/{id}.json` | `{metas:[...]}` |
| **search** | `/catalog/series/{id}/search={词}.json` | `{metas:[...]}`（catalog extra） |
| meta | `/meta/series/{seriesId}.json` | `{meta:{...,videos:[...]}}` |
| stream | `/stream/series/{seriesId}/{season}/{episode}.json` | `{streams:[{url,title,name,description,behaviorHints}]}` |

meta 补全：默认补 `description`（自动生成）、`poster`（SVG 占位）、`videos` 分集，不编造剧情与演职员。**真实 meta 富化（已生成并随包交付）** 走四步流水线：① `build-catalog.js` 出基础目录；② `enrich-meta.js` 用 TMDB 中文接口补简介/年份/评分/logo（置信度过滤，内置公开 key 仅测试）；③ `fetch-covers.js` 重放列表接口从底层**全量**抓真实封面（videoId+片名双索引，含直播台标）；④ `apply-covers.js` 注入 `item.poster`。最终 **3182/3185 item 有真实图片**（直播台标 + 底层封面），TMDB 图仅末位兜底；运行时零外部请求。电视直播按**单集 movie** 处理，meta 不输出 videos。详见 [docs/09](../docs/09-Meta富化方案-IMDb与TMDB.md) 与 [docs/08 §6](../docs/08-Stremio-Addon-完整使用说明.md)。

## 快速开始

```bash
cd china-audiovisual-protocol
# 日常使用：直接启动（自动加载随包交付的 catalog.enriched.json，含真实封面）
node stremio/addon.js 7000
# Stremio → Addons → 自定义地址 → http://127.0.0.1:7000/manifest.json

# 重新构建富化目录（可选，需 token + TMDB key）：
node stremio/build-catalog.js --probe /workspace/cnav-probe-full.json --token TOK --fetch-codes
TMDB_API_KEY=你的key node stremio/enrich-meta.js
node stremio/fetch-covers.js --probe /workspace/cnav-probe-full.json   # 大栏目若500: --only 27,29 --size 50 --merge
node stremio/apply-covers.js
node stremio/selftest.js                    # 35/35
```

部署 Vercel：`cd stremio && vercel`；CF Workers：`cd stremio && npx wrangler deploy`。三入口共用 `lib/handler.js`，四模块行为一致。

## 目录结构

```
stremio/
├── addon.js              本地服务器（Node）
├── api/index.js          Vercel serverless 入口
├── cf-worker.js          Cloudflare Workers（纯 JS AES）
├── lib/handler.js        ★ 共享四模块路由（catalog/search/meta/stream）
├── lib/cnav-core.js      签名+调度（Node:crypto）
├── lib/aes-js.js         纯 JS AES-256-ECB（Workers；已校验逐字节一致）
├── build-catalog.js      从 out/*.m3u8 生成分层 catalog.json（v3）
├── catalog.json          9 栏目 / 3185 items（直播132 movie+影视3053 series）/ 9945 视频
├── enrich-meta.js        构建期文字富化（TMDB 中文简介/年份/评分/logo + 置信度过滤）
├── fetch-covers.js       ★ 全量底层封面抓取（重放17栏目列表接口，videoId+片名双索引，含直播台标）
├── apply-covers.js       ★ 封面注入（底层真实图→item.poster；TMDB 图末位兜底）
├── native-covers.json    底层全量封面索引（11290 videoId / 12059 片名 / 200 台标）
├── meta-cache.json       文字富化缓存（生成物，可删重跑）
├── catalog.enriched.json 最终富化目录（3182/3185 真实图；存在则入口优先加载）
├── selftest.js           离线自检（35/35）
├── vercel.json / wrangler.toml
└── README.md             本文件
```

## 合规

仅用于协议兼容性与客户端技术研究，不用于绕过鉴权、批量爬取或未授权访问。
