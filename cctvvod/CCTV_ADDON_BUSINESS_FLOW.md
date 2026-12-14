# 央视片库 Addon 完整业务流程与解密机制

> 本文基于 addon 运行目录 `/Users/wangqifei/Documents/stremio/stremioAddon/cctv/` 的实际代码逐行分析，并辅以本机实测抓取的真实请求/响应数据。所有接口字段、URL、日志片段均来自真实运行结果，非概念推测。
>
> 生成日期：2026-12-01　|　Addon 版本：3.7.0（`lib/config.js:buildManifest`）

---

## 目录

1. [整体架构](#1-整体架构)
2. [请求路由与配置解析](#2-请求路由与配置解析)
3. [四级发现链路总览](#3-四级发现链路总览)
4. [环节一：manifest](#4-环节一manifest)
5. [环节二：catalog](#5-环节二catalog)
6. [环节三：meta](#6-环节三meta)
7. [环节四：stream](#7-环节四stream)
8. [播放阶段：H5E 解密代理](#8-播放阶段h5e-解密代理)
9. [H5E 解密原理](#9-h5e-解密原理)
10. [为什么解密后的切片需要代理](#10-为什么解密后的切片需要代理)
11. [配置开关的完整语义](#11-配置开关的完整语义)
12. [缓存与并发控制](#12-缓存与并发控制)
13. [本地文件索引](#13-本地文件索引)

---

## 1. 整体架构

### 1.1 三层结构

```
┌──────────────────────────────────────────────────────────────┐
│ 播放客户端层                                                  │
│ Stremio / NuvioTV(MiTV4A)                                    │
│   - 发起 catalog/meta/stream 请求                            │
│   - 播放 m3u8；原生解密层(可选)拦截加密 ts                    │
└───────────────────────────┬──────────────────────────────────┘
                            │ HTTP
┌───────────────────────────▼──────────────────────────────────┐
│ Addon 层（Express + stremio-addon-sdk）                      │
│   index.js      路由 / handler / 代理                        │
│   lib/cctv.js   央视接口抓取、ID 编解码、画质重建             │
│   lib/fetch.js  HTTP 缓存、JS 跳转跟随、并发池                │
│   lib/config.js 配置归一化、开关过滤、动态 manifest          │
│   lib/h5e-decryptor.js + vendor/h5e_bundle.js  wasm 解密     │
└───────────────────────────┬──────────────────────────────────┘
                            │ HTTPS
┌───────────────────────────▼──────────────────────────────────┐
│ 央视源站层                                                    │
│   jishi.cctv.com        纪录片栏目页                         │
│   api.cntv.cn           电视剧/4K 片单、分集展开             │
│   vdn.apps.cntv.cn      播放 API（guid → 流地址）            │
│   hls.cntv.lxdns.com    稳定 HLS（明文，可播）               │
│   dh5ws*.v.cntv.cn      h5e HLS（加密，需解密）              │
└──────────────────────────────────────────────────────────────┘
```

Addon 本身是一个 Express 应用（`index.js:471`），两种运行模式：

- `node index.js`：直接监听端口（默认 7120），局域网长驻进程；
- Vercel Serverless：`api/index.js` require 本文件复用 `app`，平台接管请求。导出 `module.exports = app`（`index.js:822`）。

### 1.2 两条解密路径（互斥，非叠加）

stream handler 返回 h5e 加密源后，`decryptProxy` 开关决定视频字节由谁处理：

| 维度 | `decryptProxy=false`（默认） | `decryptProxy=true` |
|---|---|---|
| stream URL | 原始 `asp/h5e/` 地址 | `/h5e/m3u8/<base64url>` |
| 行为标记 | `behaviorHints.h5eEncrypted=true` | 普通 URL |
| 解密位置 | 电视端 NuvioTV 原生 wasm2c/JNI | VPS 上的 Node wasm |
| 视频字节 | 不经过 VPS（零字节） | 全部经过 VPS |
| 客户端要求 | 需定制播放器 DataSource | 任意播放器可用 |
| 源名称后缀 | `网页源·加密原址` | `网页源·已解密` |

**关键点**：默认关闭代理，把解密交给电视端，VPS 只处理元数据；只有显式开启才走 addon 代理。二者是部署形态的取舍，不是同时启用。

---

## 2. 请求路由与配置解析

### 2.1 配置编码

配置以 Stremio 标准形式写在 URL 路径第一段：

```
http://<host>/<encodeURIComponent(JSON.stringify(cfg))>/manifest.json
```

同时兼容 hyperTV 风格 `?cfg=<base64url(JSON)>`。`lib/config.js:parseMaybeJson` 依次尝试：`decodeURIComponent` → base64url 解码 → `JSON.parse`。中间件（`index.js:484-517`）解析后写入 `req.__cfg`，并通过 `AsyncLocalStorage` 传递本次请求的 `proxyHost / proxyProto`，供 stream handler 生成绝对代理 URL，避免并发请求间串 host。

### 2.2 路由注册顺序

```
1. CORS 中间件
2. 配置解析中间件 + ALS 上下文
3. requestLogger（debug 开启时记录完整请求/响应摘要）
4. 静态页：/、/configure、/configure.html、/:config/configure、/configure.css、/configure.js
5. 日志：/api/logs、/:config/api/logs、/logs
6. manifest：/manifest.json、/:config/manifest.json
7. 自检：/_diagnostics
8. H5E 代理：/h5e/m3u8/:encoded、/h5e/ts/:encoded
9. SDK router（最后挂载）：getRouter(builder.getInterface())
```

> 历史问题：Stremio 点击配置图标时请求 `/<config>/configure`，早期只注册了 `/configure`，导致 404。现已补齐带前缀路由。CSS/JS 也必须显式注册，因为 Vercel rewrites 会把静态资源转到 API。

---

## 3. 四级发现链路总览

Stremio 遵循固定的四级发现流程，每一级的输出即下一级的输入：

| 级别 | 资源 | 客户端得到 | 本 addon 输出 |
|---|---|---|---|
| 1 | manifest | catalog id 列表 | 按配置裁剪后的 catalog 定义 |
| 2 | catalog | `cctv.s.<base64url(专辑URL)>` | 节目列表（分页 100） |
| 3 | meta | `cctv.e.<base64url(分集URL)>.<序号>` | 专辑详情 + 完整分集 |
| 4 | stream | m3u8 URL | 多档播放源（含加密标记） |

ID 编码规则（`lib/cctv.js:143-175`）：

- 专辑：`cctv.s.<base64url(url)>`
- 4K 专辑：`cctv.4k.<base64url(url)>`（独立前缀，触发完整分集 API 展开）
- 分集：`cctv.e.<base64url(url)>.<index>`

ID 即 URL 的可逆编码，服务端无需会话状态——这是 addon 可无状态部署在 Serverless 上的前提。

---

## 4. 环节一：manifest

### 请求

```
GET /%7B%22catalogs%22%3A%7B%22cctv_doc%22%3Atrue%2C...%7D%2C%22decryptProxy%22%3Afalse%2C%22debug%22%3Afalse%7D/manifest.json
```

无配置时：`GET /manifest.json`。

### addon 层处理

`index.js:596-601` → `configLib.buildManifest(manifest, req.__cfg)`：

- 过滤掉被用户关闭的 catalog；
- `streamEnabled=false` 时从 `resources` 中移除 `stream`——Stremio 将不再向 addon 请求流，交给本地 provider 接管；
- 版本号固定输出 `3.7.0`；
- `config` 字段保留一个占位 text，使 Stremio 显示「Configure」按钮，真实配置页由 `/configure` 提供。

### 响应（实测结构）

```json
{
  "id": "org.workbuddy.cctvdoc",
  "version": "3.7.0",
  "name": "央视片库",
  "description": "央视网纪录片、电视剧、动画片、特别节目，以及 4K 专区...",
  "resources": ["catalog", "meta", "stream"],
  "types": ["series"],
  "idPrefixes": ["cctv.s.", "cctv.4k.", "cctv.e."],
  "behaviorHints": { "configurable": true, "configurationRequired": false },
  "config": [{ "key": "configure", "type": "text", "title": "详细配置请在配置页完成", "default": "" }],
  "catalogs": [
    {
      "type": "series", "id": "cctv_doc", "name": "央视纪录片",
      "extra": [
        { "name": "genre", "isRequired": false, "options": ["全部","人文历史","人物","军事",...], "optionsLimit": 1 },
        { "name": "skip", "isRequired": false }
      ]
    },
    { "type": "series", "id": "cctv_tv", "name": "央视电视剧",
      "extra": [{ "name": "地区", "options": ["全部","内地（大陆）","港澳台","欧美","其他"], ... }, {"name":"skip"}] },
    { "type": "series", "id": "cctv_animation", "name": "央视动画片", ... },
    { "type": "series", "id": "cctv_special", "name": "央视特别节目", ... },
    { "type": "series", "id": "cctv_4k_tv", "name": "电视剧4K", ... },
    { "type": "series", "id": "cctv_4k_doc", "name": "纪录片4K", ... },
    { "type": "series", "id": "cctv_4k_science", "name": "科教4K", ... },
    { "type": "series", "id": "cctv_search", "name": "央视片库搜索",
      "extra": [{ "name": "search", "isRequired": true }, { "name": "skip" }] }
  ]
}
```

---

## 5. 环节二：catalog

### 请求

```
GET /<config>/catalog/series/cctv_doc/genre=military/skip=0.json
GET /<config>/catalog/series/cctv_tv/地区=内地（大陆）/skip=0.json
GET /<config>/catalog/series/cctv_search/search=海洋/skip=0.json
```

`skip` 分页，每页由 `CATALOG_PAGE_SIZE` 控制（默认 100）。

### addon 层处理

`index.js:149-201` → `loadAlbumsForCatalog(args.id, extra, logId)` 按 id 分派：

| catalog id | 底层函数 | 子分类参数 |
|---|---|---|
| `cctv_doc` | `getCatalog(category)` | `genre` 映射到 `CATEGORIES[].id` |
| `cctv_tv` / `cctv_animation` / `cctv_special` | `getYxgCatalog(id, filter, 6)` | 地区用 `area`，特别节目用 `sc` |
| `cctv_4k_tv/doc/science` | `get4KCatalog(id)` | 内部按 `fc` 严格过滤 |
| `cctv_search` | `searchCatalog(kw)` | 并发拉全库后本地匹配 |

### 底层请求

**纪录片**（`lib/cctv.js:210`）——抓取 `jishi.cctv.com` 真实栏目页：

```
GET https://jishi.cctv.com/doc/list/lx/military/index.shtml
GET https://jishi.cctv.com/doc/list/lx/xzaj/index.shtml
```

`parseAlbumList` 用正则抠 `<li>` 块中 `href="https://tv.cctv.com/.../VIDA....shtml"`、标题、`img` 海报，按 URL 去重。多个栏目页通过 `mapLimit(urls, 6, ...)` 并发拉取。

**电视剧/动画片/特别节目**（`lib/cctv.js:244`）：

```
GET https://api.cntv.cn/list/getVideoAlbumList?channelid=CHAL1460955853485115
    &area=&sc=&fc=电视剧&year=&letter=&p=1&n=24&serviceId=tvcctv&topv=1&t=json
```

> 坑点：源站把「全部」当作空字符串，传 `area=全部` 返回 0 条；代码用 `allKey` 判断后置空。单集内容（`count===1`）改用 API 给出的 `video.url`（VIDE 页）作为条目 URL，保证 meta/stream 链路可解析。

**4K 专区**（`lib/cctv.js:322`）：

```
GET https://api.cntv.cn/NewVideo/getLastVideoList4K?serviceId=cctv4k&cid=CHAL1558416868484111&p=1&n=100&t=json
```

取每条的 `last_video.url`（VIDE），因为 4K 列表给出的 `VIDA` 专辑页实测全部 404。

**搜索**（`lib/cctv.js:383`）：并发调用上述全部 loader（纪录片、电视剧、动画片、特别节目、4K），按标题/简介/主演/地区/年份做小写包含匹配，去重后截取前 300 条。

### 响应（实测：纪录片 2018 条，本页 100 条）

```json
{
  "metas": [
    {
      "id": "cctv.s.aHR0cHM6Ly90di5jY3R2LmNvbS8yMDE3LzExLzA3L1ZJREFydzhXQXd4aDkzTW1rdTRV...",
      "type": "series",
      "name": "纪录片《将改革进行到底》",
      "poster": "https://p.cntv.cn/...jpg",
      "posterShape": "poster",
      "description": "央视网节目"
    },
    { "id": "cctv.s.aHR0cHM6Ly90di5jY3R2LmNvbS8yMDEyLzEyLzE1L1ZJREExMzU1NTg2Njc2MTM3NDU3...",
      "name": "《鸭绿江》", "...": "..." }
  ]
}
```

日志实测摘要：

```
[CATALOG] 步骤 1/3 纪录片栏目读取完成  {category:"all", count:2018}
[CATALOG] 步骤 2/3 生成 Stremio meta 列表 {total:2018, noPoster:2}
[CATALOG] 步骤 3/3 分页输出 {totalCount:2018, skip:0, sentCount:100, hasMore:true, duplicateIds:0}
```

---

## 6. 环节三：meta

### 请求

```
GET /<config>/meta/series/cctv.s.aHR0cHM6Ly90di5jY3R2LmNvbS8yMDE0LzAyLzIxL1ZJREExMzkyOTc5NTMwMTU5NTcxLnNodG1s.json
```

解码后：`https://tv.cctv.com/2014/02/21/VIDA1392979530159571.shtml`。

### addon 层处理

`index.js:204-256`：识别 `cctv.4k.` 前缀决定用 `get4KAlbumMeta` 还是 `getAlbumMeta`；将 `info.episodes` 映射为 Stremio videos（含 `season=1`、`episode=i+1`、`thumbnail`）。

### 底层处理（`lib/cctv.js:548`）

**分支 A — VIDA 专辑页**：

1. `httpGetPage(url)` 抓 HTML。老旧 URL 返回的是 JS 跳转桩页（`window.location.href='...'`），`lib/fetch.js:extractRedirectTarget` 识别并跟随，最多 5 跳——这是「旧日期 URL stream=0」问题的根治。
2. 从 HTML 取 `<title>`、`og:image`、`<meta name=description>`。
3. `parseEpisodes` 用三组正则提取分集：
   - `<a href="...VIDE....shtml" title="...">`
   - JS 数组对象 `{title:'...', url:'...VIDE....shtml'}`
   - 兜底：散落的绝对 VIDE URL（仅匹配含完整域名和日期路径的地址，避免误补裸文件名）

**分支 B — VIDE 单集页作为条目**（搜索/4K/特别节目常见）：

页面本身不列出其它集，必须用 API 展开（`expandAlbumFromApi`，`lib/cctv.js:484`）：

```
GET https://api.cntv.cn/video/videoinfoByGuid?serviceId=cctv4k&guid=<32位hex>&t=json
  → 得到 album_id

GET https://api.cntv.cn/NewVideo/getVideoListByAlbumIdNew?id=<album_id>
    &serviceId=cctv4k&p=1&n=12&sort=asc&mode=0&pub=2&t=json
  → 分页（最多 10 页）拉取全部分集，每集含 image 缩略图、guid、brief、length
```

4K 专辑强制走此路径（`get4KAlbumMeta`），详情用 `vset_title`/`vset_brief` 而非单集页 `<title>`。

### 响应（实测：《风云战场 金门之战（精编版）》8 集）

```json
{
  "meta": {
    "id": "cctv.s.aHR0c...",
    "type": "series",
    "name": "《风云战场 金门之战（精编版）》",
    "poster": "https://...",
    "description": "...",
    "releaseInfo": "8 集",
    "videos": [
      { "id": "cctv.e.aHR0cHM6Ly90di5jY3R2LmNvbS8yMDE0LzAyLzE5L1ZJREUxMzkyNzQxMTg5MjY5NTM4...1",
        "title": "第 1 集", "season": 1, "episode": 1, "thumbnail": "https://..." },
      { "...": "其余 7 集" }
    ],
    "links": []
  }
}
```

日志实测：

```
[META] 步骤 1/3 ID 解码完成 {is4K:false, seriesUrl:"https://tv.cctv.com/2014/02/21/VIDA1392979530159571.shtml"}
[UPSTREAM] ← HTTP 200 ...shtml {bytes:131910, durationMs:91}
[META] 步骤 2/3 专辑详情与分集解析完成 {title:"《风云战场 金门之战（精编版）》", episodes:8, descLen:233}
[META] 步骤 3/3 输出 meta {videos:8, durationMs:96}
```

---

## 7. 环节四：stream

### 请求

```
GET /<config>/stream/series/cctv.e.aHR0c....1.json
```

### addon 层处理（`index.js:259-389`）

1. `decodeVideoId` 得到 `episodeUrl` 与 `index`；失败时回退到 `cctv.s.` 系列 ID（取第一集或作为单集处理）。
2. `getStreamsForEpisode(episodeUrl)` 获取原始流列表。
3. `configLib.filterStreams` 按画质与 `encryptedUrl` 过滤；若勾选档位全部不存在，降级到最高可用档位，避免「无法播放」。
4. 按 `decryptProxy` 决定加密源 URL 形态（见第 1.2 节表格）。
5. 输出前剥离 `_` 内部字段，仅保留 `url` / `name` / `behaviorHints`。

### 底层处理（`lib/cctv.js:847`）

**步骤 A**：`resolveEpisodePage(url)` 从分集页正则取 `var guid = "<32位hex>"`。

**步骤 B**：调用播放 API：

```
GET https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?pid=<guid>
```

实测响应关键字段（guid `8715ff408b95435cbc3a18be4f1bb01a`）：

```
顶层字段: ack, status, title, image, video, hls_url, manifest, tip_msg, ...
title       : [风云战场-金门之战]危机来临 未被重视的隐患
hls_url     : https://hls.cntv.lxdns.com/asp/hls/main/0303000a/3/default/<guid>/main.m3u8?maxbr=2048
manifest.hls_h5e_url : https://dh5qq01.v.cntv.cn/asp/h5e/hls/main/.../main.m3u8?maxbr=2048&contentid=15120519184043
manifest.hls_enc_url : https://dhlsqqwx01.v.cntv.cn/asp/enc/hls/main/.../main.m3u8?maxbr=2048&contentid=18120319242338
manifest.hls_enc2_url: https://dhls2.cntv.cdn20.com/asp/enc2/hls/main/...
```

h5e master m3u8 实测原文：

```
#EXTM3U
#EXT-X-STREAM-INF:PROGRAM-ID=1, BANDWIDTH=460800, RESOLUTION=480x360
/asp/h5e/hls/450/0303000a/3/default/<guid>/450.m3u8
#EXT-X-STREAM-INF:PROGRAM-ID=1, BANDWIDTH=870400, RESOLUTION=480x360
/asp/h5e/hls/850/0303000a/3/default/<guid>/850.m3u8
```

**步骤 C**：`buildQualityStreams`

- 从 master 的 `BANDWIDTH`/`RESOLUTION` 提取档位码；
- 用**稳定域名**重建 URL：`https://hls.cntv.lxdns.com/asp/hls/<code>/0303000a/3/default/<guid>/<code>.m3u8`；
- 逐档 `tierAvailable()` 探测（只读 m3u8 头，不下载分片）；
- 按**实测真实分辨率**命名，不再虚标：`2000`/`1200`/`450` 实测均为 480x270，`850` 为 640x360，`4000` 为 1920x1080。
- 原因：`manifest.hls_enc_url` 分片虽 HTTP 200，但 H264 码流实际损坏（ffprobe 大量 `error while decoding MB`），故稳定路径只用于普通内容。

**步骤 D**：`buildHdStreams`

- 从 `hls_h5e_url` / `hls_enc_url` / `hls_enc2_url` 解析真 720P/1080P 档；
- URL 保持 `dh5ws*.v.cntv.cn/asp/h5e/` 原址，标记 `_needsDecrypt=true`；
- 名称用中性标签「网页源·加密流」，最终后缀由 `index.js` 按开关决定。

**步骤 E**：`compareStreamQuality` 按真实高度 → 宽度 → 带宽降序，同画质稳定源优先。

### 响应（实测：同一集 4 条源，已降序）

```json
{
  "streams": [
    { "url": "https://hls.cntv.lxdns.com/asp/hls/850/0303000a/3/default/8715ff408b95435cbc3a18be4f1bb01a/850.m3u8",
      "name": "流畅 640x360 [850]", "behaviorHints": { "notWebReady": false } },
    { "url": "https://dh5ws01.v.cntv.cn/asp/h5e/hls/850/.../850.m3u8",
      "name": "原画 480x360 [850] 网页源·加密流", "_needsDecrypt": true },
    { "url": "https://dh5ws01.v.cntv.cn/asp/h5e/hls/450/.../450.m3u8",
      "name": "原画 480x360 [450] 网页源·加密流", "_needsDecrypt": true },
    { "url": "https://hls.cntv.lxdns.com/asp/hls/450/.../450.m3u8",
      "name": "流畅 480x270 [450]", "behaviorHints": { "notWebReady": false } }
  ]
}
```

`decryptProxy=false` 时实际输出的 h5e 流：

```json
{
  "url": "https://dh5ws01.v.cntv.cn/asp/h5e/hls/850/.../850.m3u8",
  "name": "原画 480x360 [850] 网页源·加密原址",
  "behaviorHints": { "notWebReady": false, "h5eEncrypted": true }
}
```

`decryptProxy=true` 时：

```json
{
  "url": "http://<proxy-host>/h5e/m3u8/aHR0cHM6Ly9kaDV3czAxLnYuY250di5jbi9hc3AvaDVlL2hscy84NTAv...",
  "name": "原画 480x360 [850] 网页源·已解密",
  "behaviorHints": { "notWebReady": false }
}
```

> 代理 host 来自 `x-forwarded-host`（Vercel 内部 launcher 会改写 Host 头），协议来自 `x-forwarded-proto`，本地来自本次请求的 `Host`。

---

## 8. 播放阶段：H5E 解密代理

仅当 `decryptProxy=true` 时启用。玩家拿到代理 m3u8 后发生两次请求。

### 8.1 播放列表改写

**请求**：

```
GET /h5e/m3u8/<base64url(原始h5e m3u8 URL)>
```

**addon 处理**（`index.js:744-770`）：

1. base64url 解码得原始 URL；
2. `fetchBinary` 带回 `Referer: https://tv.cctv.com/` 抓原始 m3u8；
3. 逐行扫描：非 `#` 开头的 ts 行解析成绝对 URL，替换为：
   `<proxyBase>/ts/<base64url(ts绝对地址)>`；
4. 返回改写后的 m3u8，`Content-Type: application/vnd.apple.mpegurl`，缓存 1800 秒。

**响应示例**：

```
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXTINF:10.000,
http://<proxy-host>/h5e/ts/aHR0cHM6Ly9kaDV3czAxLnYuY250di5jbi9hc3AvaDVlL2hscy84NTAv...
#EXTINF:10.000,
http://<proxy-host>/h5e/ts/aHR0cHM6Ly9kaDV3czAxLnYuY250di5jbi9hc3AvaDVlL2hscy84NTAv...
```

### 8.2 分片解密

**请求**：

```
GET /h5e/ts/<base64url(ts绝对地址)>
```

**addon 处理**（`index.js:772-802`）：

1. 解码 URL，带回 Referer 抓加密分片；
2. `h5e.decryptSegment(encrypted)` → wasm 解密；
3. 失败则回退原始分片（老片源可能未加密），并置响应头 `X-CCTV-Decrypt: fallback`；
4. 成功返回明文 `video/mp2t`，缓存 3600 秒，`X-CCTV-Decrypt: ok`。

**实测日志片段**（解密成功）：

```
[H5EPROXY] → 下载加密分片/播放列表 {upstreamUrl:"https://dh5ws01...ts", timeoutMs:20000}
[H5EPROXY] ← HTTP 200 https://dh5ws01...ts {bytes:510234, durationMs:112}
[H5EPROXY] 步骤 2/2 wasm 解密成功 {inBytes:510234, outBytes:509998, durationMs:58}
```

早期验证时曾对比抽帧：原始分片抽帧约 1.4KB 纯灰屏，代理解密后抽帧约 195KB 正常画面——证实了解密链路的有效性。

---

## 9. H5E 解密原理

### 9.1 不是标准 AES

央视 h5e 加密**不是标准 HLS AES-128**。无法用 `ffmpeg -aes_key` 或播放器内置 AES 解开。它是一套基于 WebAssembly 的**私有、有状态、逐 NALU 就地变换**，来自腾讯视频 H5 播放器（MyTVB 项目移植）。

### 9.2 调用链（`lib/vendor/h5e_bundle.js`）

1. **会话初始化**：`beginSession()` → `new Decrypter()` → `CNTV_InitPlayer()`。wasm 内维护全局可变状态 `vmpTag`，每次 `UpdatePlayer()` 都会变化。

2. **bundle 自包含**：原始代码会请求 `https://tv.cctv.com/Library/H5player.json`，bundle 里被替换为内嵌 data URI：

   ```
   data:application/json;base64,eyJoNXBsYXllciI6eyJ2ZXIiOjIwMTkwOTA0LCJtZDUiOiJjN2VkNWA3MWRiZTRkZWUxYTJiYTE3MWY2NjBlZTk4ZCIsIkJUaW1lIjoiMjAxOS0wOS0wNC0yMDoyNToxMCJ9fQ==
   ```

   即 `{"h5player":{"ver":20190904,"md5":"c7ed5a71dbe4dee1a2ba171f660ee98d","BTime":"2019-09-04-20:25:10"}}`，**无外部网络依赖**。

3. **TS 包解剖**：`decryptTsBuffer()` 取 PID 256 的视频 PES，按 H.264 Annex-B 起始码切成 NALU。

4. **逐 NALU 变换**（`decryptNALU`）：

   - `UpdatePlayer()` 刷新 `vmpTag`；
   - **type 25（SEI 私有标记）**：`shouldDecrypt = payload[0] === 1`，作为「后续 NALU 是否加密」的开关标志；
   - **type 1/5（I/P 帧）**：仅当 `shouldDecrypt` 为真才处理，其它类型直接放行；
   - 把 NALU 字节写入 wasm 堆内存，同时写入媒体标识 `player_container_player` 和页面域 `https://tv.cctv.com` 作为运算输入；
   - 调用 `_CNTV_jsdecVOD8(addr2, addr, len, hostLen)`（以及根据 tag 字符触发的 `_CNTV_jsdecVOD0`~`7`）执行就地变换；
   - `reloadData()` 把结果写回 NALU，重组回 TS 包；不足 188 字节处用 adaptation field 填充 0xFF。

5. **实测日志证据**：

   ```
   [TAGLOG] type=25 tag=7ec77ba7
   [NALIN]  len=12830 hash=6588410015fffef4a3f814d26c4430df tag=7ec77ba7
   [NALOUT] len=12827 hash=0000016588410015fffef4a3f814d26c
   ```

   `00 00 01` 是 H.264 合法起始码。未解密时播放器找不到 SPS/PPS，即表现为花屏——VLC/ffmpeg 报 `non-existing SPS`、`error while decoding MB`。

### 9.3 串行化约束

wasm 运行时状态是**全局单例**（`H5EBridge` + `session`）。`lib/h5e-decryptor.js:24` 用 Promise 队列把所有 `decryptSegment` 调用强制串行：

```js
const task = queue.then(async () => {
  const b = await ensureSession();
  const out = await b.decryptSegment(tsBuffer.toString('base64'));
  return Buffer.from(out, 'base64');
});
queue = task.catch(() => {});  // 单次失败不中断队列
```

否则并发分片请求会互相污染 `vmpTag` 和 wasm 内存，导致解密失败或输出错乱。

### 9.4 电视端原生路径

`decryptProxy=false` 时，同样的 wasm 算法被 wasm2c 转成 C，通过 JNI 封装成 `com.nuvio.tv.core.cctv.CctvH5eDecryptor`，由 `CctvH5eDataSource` 在 Media3/ExoPlayer 的 DataSource 层拦截 ts 分片解密。全链路通过 `behaviorHints.h5eEncrypted=true` 传递标记，并受 `BuildConfig.CCTV_H5E_DECRYPT_ENABLED` 控制。该实现要求 API 23 / armeabi-v7a / NDK r29 兼容，已做过静态审查，真机验证仍列为待办项。

---

## 10. 为什么解密后的切片需要代理

核心事实：**HLS 的 m3u8 只是索引，真正的视频字节在 `.ts` 分片里**。播放器拿到 m3u8 后会自行逐个请求分片，addon 无法干预这些后续请求。因此要让播放器拿到明文，必须同时解决两件事：

### 10.1 改写播放列表，劫持后续请求

`/h5e/m3u8/:encoded` 把每一行 ts 地址改写成 `/h5e/ts/<base64url>`。这样玩家的每一次分片请求都打到 addon，而不是央视加密源站。这是「代理」的第一层含义——**控制流劫持**。

### 10.2 拦截并解密分片

`/h5e/ts/:encoded` 带回 Referer 抓取加密分片，调用 wasm 解密后返回明文 `video/mp2t`。这是第二层含义——**数据流解密**。

若不代理，玩家会直连 `dh5ws*.v.cntv.cn` 拿到加密 TS，然后花屏。这正是之前用 VLC 打开 h5e 链接看到的现象。

### 10.3 代理的代价与收益

| 维度 | 代理方案（decryptProxy=true） | 原生方案（默认） |
|---|---|---|
| 带宽 | 全部视频字节过 VPS | VPS 零视频字节 |
| 延迟 | 每分片多一跳 | 直连源站 |
| 单点 | VPS 故障即不可播 | 无单点 |
| 客户端 | 零改动，任意播放器 | 需定制 NuvioTV |
| 串行瓶颈 | wasm 全局状态，分片串行解密 | 端上同等约束，但无网络往返 |

代理的本质是**在玩家与源站之间插入一个解密中间人**。它把端上必须实现的复杂 wasm 逻辑集中到 VPS，换取客户端兼容性；默认关闭则是把这部分工作交还电视端，让 VPS 回归纯元数据服务。

---

## 11. 配置开关的完整语义

三个开关有明确的优先级（`lib/config.js:81-103`）：

1. **`streamEnabled`（总开关，默认 true）**
   - 关闭：addon 不返回任何 stream，manifest 中移除 `stream` 资源，玩家不会向 addon 请求流，交给本地 provider。

2. **`encryptedUrl`（加密 URL 父开关，默认 true）**
   - 关闭：`filterStreams` 移除所有 h5e 源；此时代理开关无意义。

3. **`decryptProxy`（解密代理开关，默认 false）**
   - 仅在 `encryptedUrl=true` 时生效；
   - `isDecryptProxyEnabled()` = `encryptedUrl !== false && decryptProxy === true`；
   - 开启：h5e 源改写为 `/h5e/m3u8/` 代理 URL；
   - 关闭：保留原始 `asp/h5e/` URL + `h5eEncrypted=true` 标记。

**画质档位**（按真实分辨率，非央视标称码率）：

| id | 含义 | 对应源 |
|---|---|---|
| `stable_1080` | 真 1080P [4000] | 直连稳定源 |
| `stable_360` | 640x360 [850] | 直连稳定源 |
| `stable_270` | 480x270 [2000/1200/450] | 直连稳定源 |
| `h5e_1080` | 真 1080P 加密 | h5e |
| `h5e_720` | 真 720P 加密 | h5e |
| `h5e_sd` | 480P 及以下加密 | h5e |

> 坑点：若只勾了 1080P 而该集只有 720P/360P，过滤后为 0 会「无法播放」。代码在 `index.js:318-333` 加入降级兜底：取源中最高画质档位返回。用户若确实想禁用加密源，应关闭 `encryptedUrl`，而不是靠不勾 h5e 画质。

---

## 12. 缓存与并发控制

| 缓存项 | TTL | 位置 |
|---|---|---|
| 栏目片单 catalog | 6 小时 | `lib/cctv.js:CATALOG_TTL` |
| 专辑详情/分集 | 12 小时 | `lib/cctv.js:VIDEO_TTL` |
| 流列表 | 30 分钟 | `lib/cctv.js:STREAM_TTL` |
| 原始 HTTP 文本 | 按调用传入 | `lib/fetch.js:httpGet` |
| m3u8 代理输出 | 30 分钟 | `index.js:765` |
| ts 明文分片 | 60 分钟 | `index.js:795` |

缓存是内存 Map，进程隔离。**Vercel Serverless 每请求独立实例，内存日志与缓存不共享**——这是日志必须用 `LOG_ENABLED=1` 写 `logs/addon.log` 才能持久的原因。

并发控制：`mapLimit(items, limit, mapper)` 提供带上限的并发池，用于栏目页抓取、档位探测、分集分页等；wasm 解密则用单独的 Promise 队列串行化。

---

## 13. 本地文件索引

| 文件 | 职责 |
|---|---|
| `index.js` | Express 应用、全部路由、SDK handler、H5E 代理 |
| `lib/cctv.js` | 央视接口抓取、ID 编解码、画质重建、分集展开 |
| `lib/fetch.js` | HTTP 缓存、JS 跳转跟随、并发池 |
| `lib/config.js` | 配置归一化、开关过滤、动态 manifest |
| `lib/h5e-decryptor.js` | wasm 会话管理与串行解密队列 |
| `lib/vendor/h5e_bundle.js` | 3.2MB 自包含 wasm 解密模块 |
| `lib/logger.js` / `lib/log-page.js` | 日志系统、实时日志页 |
| `public/configure.html/css/js` | 三文件分离的配置页；日志区隐藏，页脚访客徽章连点 4 次显示 |
| `health.js` | 健康检查脚本，48 项检查全通过 |
| `vercel.json` | 平台 rewrite 配置 |
| `CCTV_API_REFERENCE.md` | 央视接口参考文档 |
| `PROJECT_REPORT.md` | 项目整体报告 |
| `H5E_NATIVE_PORT_REVIEW.md` | NuvioTV 原生解密移植审查报告 |
| `CCTV_ENCRYPTED_VIDEO_SOLUTION_REPORT.md` | 加密视频解决方案报告 |

---

## 附：一次完整的端到端调用序列

```
1. 用户安装 addon → GET /<cfg>/manifest.json
2. Stremio 读 catalogs → GET /<cfg>/catalog/series/cctv_doc/skip=0.json
3. 用户点节目 → GET /<cfg>/meta/series/cctv.s.<b64>.json
4. 用户点分集 → GET /<cfg>/stream/series/cctv.e.<b64>.<n>.json
5a. decryptProxy=false → 玩家直连 dh5ws*.v.cntv.cn/asp/h5e/...
    → 原生 DataSource 解密 ts → ExoPlayer 播放
5b. decryptProxy=true → 玩家请求 /h5e/m3u8/<b64>
    → addon 改写 ts 地址 → 玩家逐个请求 /h5e/ts/<b64>
    → addon wasm 解密 → 明文 TS → 播放器播放
```
