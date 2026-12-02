# 电影猎手 Dyls · Stremio Addon

把已攻破的电影猎手接口封装成 Stremio Addon，部署到 Vercel 即可在 Stremio 里搜索/播放。

> 规范合规：已通过官方 addon-linter / addon-sdk 验证，逐字段核对 catalog/meta/stream 响应，0 违规。详见 `COMPLIANCE.md`。

## 特性

- ✅ **双 ID 兼容 + 多语言别名**：站内 5 位短码（`nrzmR`）+ IMDb `tt` ID；配置自己的 TMDB API Key 后，用中文别名匹配（实测 `tt0109830` Forrest Gump → 「阿甘正传」命中站内 `OPLN`）
- ✅ **官方源优先且可播**：`parse_` 令牌型官方源（bilibili/youku/官方线路等）经内置 `movie_addr/parse` 解析成可播直链，⭐ 置顶；catvod 资源站作备选
- ✅ **可配置**：configure 页面勾选启用哪些 catalog 和哪些线路 provider
- ✅ **搜索**：`/catalog/movie/dyls_search/search/<关键词>.json`，单一搜索目录、结果去重（不重复）
- ✅ **分类懒加载**：目录支持 `?skip=N` 滚动加载，走 IPA 同款 `movie/screen/list`（按 class 分类 + page 分页，每页 30 条），首屏用 index_recommend 精选、滚动补全全量
- ✅ **全线路补齐 + 分批并发**：`movie/detail` 只给线路清单，addon 逐线路调 `movie_addr/list` 补齐分集。**分批并行（每批 4 路）**——实测 20 条线路全并发会触发上游 502（17/20 失败），分批后 0 失败。与 IPA/网页 555k22.com 一致
- ✅ **三级缓存**：L1 内存 → L2 Upstash Redis（可选，key 带 `APP_PREFIX` 前缀默认 `dyls:`，多项目共用一库不冲突）→ L3 CDN `s-maxage`（catalog 5min / meta 10min / stream 1min）。Redis 未配置时静默降级内存，零依赖
- ✅ **调试日志**：configure 可开日志（默认关闭），分类打点 ROUTE/CATALOG/META/STREAM/PROVIDER/ERROR，Vercel 函数日志可见
- ✅ **默认 manifest**：`/manifest.json` 与 `/<config>/manifest.json` 均可访问
- ✅ **零依赖**：纯 Node 内置 `crypto` + `fetch`，`npm install` 都不需要
- ✅ **Vercel 原生**：`vercel.json` 已配好 rewrite + CORS

> 目录只按 movie 单类型注册一次（避免 Stremio 里重复显示），metaPreview 自带正确 type。
> 站内 id 统一 `dyls:` 前缀，manifest 的 `idPrefixes` 不含空字符串。

## 本地测试

```bash
cd dyls-stremio-addon
node server.mjs
# 打开 http://localhost:3000/configure
```

无需安装任何依赖。Node ≥ 18。

## 部署到 Vercel

```bash
cd dyls-stremio-addon
npx vercel login          # 首次需登录（或用 VERCEL_TOKEN 环境变量）
npx vercel --prod
```

部署完成后得到形如 `https://xxx.vercel.app` 的地址：

1. 打开 `https://xxx.vercel.app/configure` 勾选 catalog / provider
2. 点「生成安装链接」，复制 `stremio://...` 到浏览器打开，或粘贴 Manifest URL 到 Stremio 的 Add-on 安装框

> 也可以用 GitHub 导入：把本目录推到仓库，Vercel 「Import Project」→ Framework 选 **Other**，根目录设为 `dyls-stremio-addon`，直接 Deploy。

### 可选环境变量（Vercel Project Settings → Environment Variables）

| 变量 | 作用 | 不填时 |
|---|---|---|
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | L2 跨实例缓存 | 仅用内存缓存，功能不受影响 |
| `APP_PREFIX` | Redis key 前缀（默认 `dyls`） | 多个 addon 共用一个 Redis 时各自改前缀即可隔离 |
| `TMDB_API_KEY` | 全局 TMDB key（IMDb 中文别名匹配） | 用户可在 configure 页填自己的 key（推荐） |

> TMDB key 优先读 configure 页填入的 `tk`（写进安装链接，仅本人用），其次是环境变量。项目**不硬编码任何第三方 key**。

## 路由说明

| 路径 | 作用 |
|---|---|
| `/configure` | 配置页 |
| `/<config>/manifest.json` | manifest（config = base64url JSON） |
| `/<config>/catalog/<type>/<catalogId>.json` | 目录 |
| `/<config>/meta/<type>/<id>.json` | **剧集分集列表**（videos[]，让 Stremio 显示选集） |
| `/<config>/stream/<type>/<id>.json` | 播放源；剧集 id 形如 `<id>:<季>:<集>`，只解析当前集 |
| `/<config>/stream/<type>/<id>.json` | 裸 id（无季集）= 返回全部集（向后兼容） |

`vercel.json` 把 `/:path*` 重写到 `/api/index.js?__path=/:path*`，handler 从 `__path` 读取权威原始路径，避免 rewrite 后路径丢失。

## ★ 单集按需解析（不再全量解析）

剧集走标准 Stremio 模型：`meta` 返回 `videos[]`（每项 id=`<站内id>:1:<集号>`），Stremio 选中某集后
才请求 `stream/series/<id>:1:<集号>.json`，addon **只解析这一集的 `parse_` 令牌**（1 次 `movie_addr/parse`
请求），而非把整部剧几十上百集全部解析。

实测 `N98MD`（14 集）：单集请求 `N98MD:1:3` 只返回第 3 集 1 条官方源直链、耗时 ~2.6s；
裸 id 请求仍返回全部 14 集（兼容旧配置）。集数越多，按需解析的优势越大（全量解析会触发 serverless 超时）。

## 可用 Catalog

`dyls_all` 全部推荐 / `dyls_movie` 电影 / `dyls_series` 剧集 / `dyls_anime` 动漫 / `dyls_variety` 综艺 / `dyls_new` 最新上线 / `dyls_hot` 热搜。每个 catalog 同时注册 movie 和 series 两种 type。

## 官方源优先机制（核心）★ 已完全攻破

**官方源 = `parse_` 令牌型线路**（tips 标注「官方源/原画体验/流畅观影」），code 为
`bilibili` / `youku` / `rrys` / `bydance` / `cloudflare` / `yun-1080` / `Dong` 等。
其余 rym3u8 / modum3u8 等直连 m3u8 都是 **catvod 资源站资源**。

- stream 列表里**官方源永远排在 catvod 源之前**，带 ⭐ 标记。
- **官方源已内置解析、可直接播放**（用户 2026-12 抓包攻破）：
  ```
  GET /api/v1/movie_addr/parse
  pack 明文 = { timestamp, from_code, play_url }   // play_url 即 parse_<hex> 令牌
  signature = HMAC-MD5(635a580f..., pack_b64)
  → data.url = 可播直链（如 bilibili 官方 upos: https://*.bilivideo.com/...mp4）
  ```
  由 `lib/dyls.js` 的 `parseAddr()` 实现。`detailToStreams()` 把**当前请求这一集**的官方源令牌
  全部解析成可播直链，并发 6 路 + 5 分钟缓存；一集只有几条源，秒级完成。
- **一集一请求，绝不返回未解析令牌**：点开某集时，只解析这一集的全部官方源，解析成功才返回可播直链；
  解析失败的那条源直接丢弃，不会留下 `parse_xxx` 占位、也没有「未解析·超上限/超时」状态。
  已移除旧的 `maxResolve` 上限配置（单集模式不再需要）。
- **集号规范化**：`episode_name` 是「第01集」中文格式，`lib/ids.js` 的 `normalizeEpisode()` 统一转成
  数字集号，meta 的 `videos[].id`（`dyls:<id>:1:<集号>`）与 stream 回匹配用同一套规则。
- **站内 id 统一前缀**：目录/meta/stream 的站内 id 均为 `dyls:<短码>`；manifest 的 `idPrefixes`
  只含 `dyls:` 与 `tt`，**不含空字符串**（空串会匹配所有 id，徒增 addon 负担）。
- 实测：`N98MD`（牧神记）14 集官方源全部解析为 `*.bilivideo.com` 直链，
  HEAD 验证 `HTTP 206 + video/mp4`，真实可播。

## 约束（诚实说明）

- **官方源直链有有效期**：`movie_addr/parse` 返回的 URL 带鉴权参数会过期（缓存 5 分钟），
  过期后重新请求 stream 端点即可拿到新直链。
- **ttid 匹配依赖标题**：Cinemeta 拿标题 → 站内搜索匹配，冷门/译名差异大的片子可能匹配不准。
- 接口来自逆向，上游可能变更导致失效；pack/signature 算法见 `/workspace/接口加密体系完全攻破.md`。

## 性能优化（2026-12-02）

- **manifest 静态化**：默认 `/manifest.json` 落为根目录静态文件，Vercel 边缘直接分发，
  绕过 serverless 冷启动（实测首次 2.07s → 静态直出）；带配置的 `/<config>/manifest.json`
  仍走函数。`vercel.json` 为静态 manifest 设 1 天 s-maxage。
- **recommend/ranking 加缓存**：`lib/dyls.js` 的 `recommend()`（catalog 首屏）与 `ranking()`
  （热搜）接入 5 分钟缓存，消除 catalog 每次回源 0.6–0.9s 的开销。
- **stream 提前终止**：`lib/providers.js` 的 `detailToStreams()` 重构为「官方源前置 +
  可用度权重排序 + list→parse 两步流水线 + 提前终止」。按实测可用度排序
  （bytedance > cloudflare-4k > cloudflare > rrys > …），累计可播官方源达到
  `targetOfficial`（默认 2）即停止拉取后续线路，不再拉用不上的 catvod。
  - 冷缓存 A/B 实测：LZ65D 首集 stream **6.9s/5.3s → 2.0s/2.2s（提速约 3×）**，
    4 个可用官方源全部保留，仅省掉 13 条冗余 catvod。
  - 兜底保留：官方源不足阈值时继续拉完全部线路（如 mqp 仅 1 官方源，仍返回
    1 官方 + 8 catvod），不会因提前终止丢结果。
  - 可用官方源权重表在 `OFFICIAL_WEIGHT`，可按后续实测调整。

## HLS 去广告代理（2026-12-02）

- **catvod 源 m3u8 统一走代理**：`lib/providers.js` 的 `proxyHlsUrl()` 把 catvod 资源站的
  m3u8 直链包装成 `https://hls.wangqifei.eu.org/hls?url=<原始m3u8>` 再返回，用于去广告。
  例：`https://v.lzcdn27.com/20261105/21433_ca9a3c01/index.m3u8` →
      `https://hls.wangqifei.eu.org/hls?url=https://v.lzcdn27.com/20261105/21433_ca9a3c01/index.m3u8`
- 仅对 m3u8/m3u 生效（HLS 代理只处理清单），mp4 直连保持原样；已带代理前缀的不重复包装（幂等）。
- **官方源（parse_ 解析出的直链）不走代理**，保持原始可播直链。
- 实测：mqp 首集 8 条 catvod 全部包上代理，官方源 0 误加。
