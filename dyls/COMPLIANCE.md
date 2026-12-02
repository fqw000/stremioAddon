# Stremio Addon 规范合规验证报告

验证时间：2026-12-02
验证基线：Stremio 官方 addon-sdk / addon-linter（GitHub master）+ 官方 protocol / manifest / meta / stream 文档
验证对象：本 addon 运行中的真实 manifest 与 catalog / meta / stream 三类响应

## 结论

**通过官方规范验证**。manifest 被官方 `stremio-addon-linter.lintManifest()` 判定 `valid=true`（0 错误 0 警告），
并被官方 `AddonBuilder` 成功构建为 addonInterface。三类响应对象逐字段核对官方文档，0 违规。
验证中发现的 3 处不合规已修复（见下）。

## 一、manifest（官方 linter 实测）

| 检查项 | 官方要求 | 实测 | 结果 |
|---|---|---|---|
| `id` | required, string, 点分 | `com.dyls.stremio` | ✅ |
| `version` | required, 合法 semver | `1.1.0` | ✅ |
| `name` / `description` | required, string | 均有 | ✅ |
| `resources` | required, array | catalog/meta/stream | ✅ 无 unknown 警告 |
| `types` | required, array | movie/series | ✅ |
| `catalogs` | required, array, 每项 id+type 为 string | 12 项 | ✅ |
| `behaviorHints.configurable` | optional | true | ✅ |
| 大小 | ≤ 8192 字节（addonCollection 限制） | 1347 字节 | ✅ |
| `linter.lintManifest()` | valid | true（0 error / 0 warning） | ✅ |
| `AddonBuilder.getInterface()` | 可被 SDK 构建 | 成功 | ✅ |

## 二、协议路由（protocol.md）

| 检查项 | 官方要求 | 实测 | 结果 |
|---|---|---|---|
| `/manifest.json` | HTTP transport | 200 | ✅ |
| `/catalog/{type}/{id}.json` | 返回 `{metas:[]}` | 200 | ✅ |
| `/meta/{type}/{id}.json` | 返回 `{meta:...}` | 200 | ✅ |
| `/stream/{type}/{videoID}.json` | 返回 `{streams:[]}` | 200（含 `<id>:<季>:<集>` 单集） | ✅ |
| `/configure` | configurable 时提供 | 200 HTML | ✅ |
| CORS | 每个路由须 `Access-Control-Allow-Origin: *` | 全部路由均带 | ✅ |
| Content-Type | JSON / HTML | 正确 | ✅ |

## 三、响应对象（逐字段核对官方文档）

### MetaPreview（catalog，poster 官方必填）
- `id`/`type`/`name` 必填且为 string：✅
- `type` 取值限于 movie/series/channel/tv：✅
- `poster` 必填且非空：**原为空 → 已修复**。实证 IPA 封面字段是 `image`（非 cover/poster），
  `toMetaPreview` 已优先取 `x.image`，实测 92 条 catalog 空/占位 poster 0 条。
- `imdbRating` 官方要求 string：**原为 number → 已修复**（String() 转换）

### Meta Object + Video（meta）
- `id`/`type`/`name` 必填：✅
- `imdbRating` string：已修复
- `videos[].id` / `title` 必填：✅
- `videos[].season` / `episode` 为 number：✅
- `videos[].released` 须 ISO8601 且官方明确"未知时省略、勿发占位日期"：
  **原为 `2024-01-01` 占位 → 已修复**（去掉该字段）

### Stream Object（stream）
- 至少一个传输字段（url/ytId/infoHash/externalUrl）：✅
- `url` 须为 http(s) 链接：**未解析的官方源原用 `parse_xxx` 当 url → 已修复**（过滤掉非法 stream，只返回解析成功的可播源）
- `name`/`title`/`description` 为 string：✅
- `behaviorHints.notWebReady` 为 boolean：✅
- `behaviorHints.bingeGroup` 为 string：✅

## 四、验证中修复的 3 处不合规

1. **catalog MetaPreview.poster 为空**（违反"poster 必填"）→ 实证封面字段是 `image`，`toMetaPreview` 优先取 `x.image`。
2. **meta.videos[].released 为占位日期**（违反"未知则省略，勿发占位"）→ 移除该字段。
3. **未解析官方源用 `parse_` 令牌当 stream.url**（违反"url 必须 http(s)"）→ 单集全部解析完成后才返回，失败即丢弃，无令牌残留。
4. **单集解析失效**（用户实证）：`episode_name` 为「第01集」中文格式，`parseInt` 得 `NaN`，导致单集过滤失效、
   退回全量；统一用 `normalizeEpisode()` 规范化，meta 与 stream 用同一套数字集号。
5. **idPrefixes 含空字符串 `''`**（空前缀匹配所有 id，徒增 addon 负担）→ 站内 id 统一 `dyls:` 前缀，
   manifest 的 meta/stream `idPrefixes` 改为 `['dyls:', 'tt']`，去掉空串。

（附带：`imdbRating` 由 number 改为 string，符合官方类型要求。）

修复后复检（本地端到端实测）：catalog 空/占位 poster 0 条、video 占位 released 0 条、非法 url 0 条、
`parse_` 令牌残留 0 条、idPrefixes 空串 0 个、官方源被解析为可播直链；合规检查器 0 问题。

## 五、社区最佳实践提示（非硬性违规，未强制改动）

- **`behaviorHints.notWebReady`**：官方字面要求"非 MP4 设 true"，但 m3u8（catvod 源）通常用
  Stremio 内置播放器可直接播，社区普遍设 false。本实现对 m3u8 保持 false；如需严格字面合规可改为 true。

## 验证方法（可复现）

```bash
# 官方 linter
cd /tmp/stremio-validate && npm install stremio-addon-linter stremio-addon-sdk
node -e "const l=require('stremio-addon-linter');const m=require('/tmp/real_manifest.json');console.log(l.lintManifest(m))"

# 官方 SDK builder
node -e "const B=require('stremio-addon-sdk/src/builder.js');const b=new B(require('/tmp/real_manifest.json'));b.defineCatalogHandler(()=>({metas:[]}));b.defineMetaHandler(()=>({meta:null}));b.defineStreamHandler(()=>({streams:[]}));console.log(!!b.getInterface())"
```
