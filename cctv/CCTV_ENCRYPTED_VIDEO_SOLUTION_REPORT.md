# 央视加密视频（H5e）完整解决方案报告

> **报告范围**：从问题发现、根因定位到两条解密路径的完整技术记录
> **目标设备**：MiTV4A（Android 6.0 / API 23 / armeabi-v7a 32 位）
> **报告日期**：2026-11-30
> **当前状态**：
> - Addon 现运行版本 **v3.6.1**（目录 `~/Documents/stremio/stremioAddon/cctv/`），健康检查 **48 PASS / 0 FAIL**
> - NuvioTV 原生解密层**已提交**：commit `414fb2562`（`mitv4a-porting` 分支，已同步到 `fork` 远端跟踪分支 `fqw000/NuvioTV`）
> - **完整 Gradle 编译与真机验证尚未由本人执行**（本机无 Android SDK/NDK），CI 结果需核实

---

## 一、执行摘要

央视网页端比第三方播放器清晰，根因不是码率差异，而是**两条不同的分发路径**：

| 路径 | URL 特征 | 真实画质 | 第三方播放器（VLC/ffmpeg/Stremio） |
|------|----------|----------|-----------------------------------|
| 稳定源 | `hls.cntv.lxdns.com/asp/hls/{code}/` | 普通内容 480×270，4K 内容 1920×1080 | 正常播放 |
| 网页源 | `dh5ws*.v.cntv.cn/asp/h5e/hls/{code}/` | **真 1280×720 / 1920×1080** | **花屏**（`non-existing SPS 0` / `error while decoding MB`） |

网页源的花屏不是码流损坏，而是**央视自研的 H5e 加密**：wasm 模块按 NALU 单元改写 TS 分片载荷，TS 容器结构（0x47 同步字节、188 字节包长、SPS/PPS）保持完整，但视频数据在 NALU 层被变换。标准播放器不做逆变换，因此解出灰屏/马赛克；官方网页播放器内嵌 wasm 解密器，所以画面正常。

**解决方案演进为两条互补路径**：

- **路径 A（服务端代理）**：在 addon（VPS）内嵌官方 wasm 解密器，把 m3u8 与 TS 分片透明代理并解密。兼容性最好，但**视频字节流经 VPS**，流量与延迟高。
- **路径 B（电视端原生）**：把 MyTVB 验证过的 wasm2c 纯 C 解密层移植进 NuvioTV，在 MiTV4A 本机解密。VPS **只传 JSON、零视频字节**，是最终目标形态。

两条路径由 addon 的三个配置开关解耦，可单独启用、共存或切换。

---

## 二、问题定义与技术本质

### 2.1 现象链条

1. 用户发现"网页超清/高清比 addon 的更清晰"；
2. ffprobe 实测确认：稳定路径的 2000/1200 档标称 720P，实际只有 **480×270**（虚标）；网页 h5e 路径的 1200 档是**真 1280×720**；
3. 直接把 h5e 的 m3u8 交给 VLC/Stremio：画面花屏、全灰，ffmpeg 报 `non-existing SPS 0` / `error while decoding MB`；
4. 同一分片在央视网页播放器中正常——说明数据可解，只是需要解密步骤。

### 2.2 加密本质（关键结论）

- **不是标准 HLS 加密**：m3u8 中没有 `#EXT-X-KEY`，不是 AES-128，没有可提取的明文 key。
- **是自定义 NALU 变换**：wasm 模块内有状态机——每个 NALU 前调用 `_CNTV_UpdatePlayer` 刷新 token，再调 `_CNTV_jsdecVOD8` 就地改写 NALU payload。TS 头、起始码、NALU header 都不动。
- **加密范围**：m3u8 播放列表**明文**，只有 TS 分片被改写。
- **算法不可纯 Kotlin 重写**：规则封装在 3.2 MB bundle 内嵌的 wasm 二进制里，JS 层只能看到接口。因此必须在 wasm（Node/VPS）或 wasm2c 转译后的 C（Android 原生）中执行。

### 2.3 档位号虚标实测数据

| 档位号（标称码率） | master 声明 | 稳定路径实测 | 网页 h5e 路径实测 |
|---|---|---|---|
| 2000 | 1280×720 / 2048kbps | **480×270** | — |
| 1200 | 1280×720 / 1229kbps | **480×270** | **1280×720** |
| 850 | 640×360 / 870kbps | 640×360 | — |
| 450 | 480×270 / 461kbps | 480×270 | — |
| 4000（4K 内容） | 1920×1080 / 4096kbps | **1920×1080（真实）** | 1920×1080 |

结论：档位号是标称码率，不代表分辨率；画质标签一律按 ffprobe 实测修订，不再按档位号推断。

---

## 三、诊断与演进历程

| 版本 | 与加密/画质相关的关键动作 |
|------|--------------------------|
| v3.0.1 | 修正虚标 1080P：ffprobe 逐档验证，改用真实分辨率标注 |
| v3.2.0 | `asp/enc/hls/` 路径码流损坏（HTTP 200 但解码报错），全部切到 `hls.cntv.lxdns.com/asp/hls/` 稳定路径并逐档探测 |
| **v3.3.0** | **定位花屏根因为 H5e 加密**；内嵌官方 wasm bundle，新增本地解密代理；首次实现"真画质 + 不花屏" |
| v3.4.0 | 新增 `/configure`、日志系统、健康检查；具备按开关控制解密行为的基础 |
| v3.5.0 | 新增 stream 总开关；独立 NuvioTV provider（电视本地解析，规避 IP 校验）；修复过期日期 URL 的 JS 跳转 |
| **v3.6.0** | **三开关解耦**：加密 URL 开关（父）+ 解密代理开关（子）；代理关闭时输出原始 `asp/h5e/` URL + `h5eEncrypted=true` 标记，为电视端原生解密铺路 |
| v3.6.1 | 画质过滤降级兜底、4K meta 崩溃修复；48 项健康检查 |
| **NuvioTV 原生层** | wasm2c 纯 C 解密移植进 NuvioTV；commit `414fb2562` |

---

## 四、方案总览与两条路径对比

```
                        ┌─────────────────────────────┐
                        │  央视源站 (cntv.cn)          │
                        │  hls/ 明文   |  h5e/ 加密     │
                        └──────┬──────────────┬────────┘
                               │              │
              ┌────────────────┘              └────────────────┐
              ▼                                                 ▼
   ┌─────────────────────┐                          ┌──────────────────────┐
   │ Addon / VPS         │                          │ 电视端 NuvioTV        │
   │ 路径 A: wasm 代理    │                          │ 路径 B: wasm2c 原生    │
   │ /h5e/m3u8 + /h5e/ts │                          │ CctvH5eDataSource     │
   └──────────┬──────────┘                          └──────────┬───────────┘
              │ 解密后视频字节                                  │ 仅 JSON，原始加密 URL
              ▼                                                 ▼
        Stremio 播放器                                    ExoPlayer 播放列表
                                                          └─ 本机解密 TS 分片
```

| 维度 | 路径 A：VPS 解密代理 | 路径 B：电视端原生解密 |
|------|---------------------|------------------------|
| 解密位置 | addon Node.js 进程（wasm） | MiTV4A 本机（wasm2c C + JNI） |
| VPS 流量 | **高**：每个 TS 分片过服务器 | **零视频字节**：仅 JSON |
| 延迟 | 双跳（VPS 下载 + 转发） | 直连央视 CDN |
| 客户端要求 | 支持标准 HLS 即可 | 需定制版 NuvioTV（含 native so） |
| 兼容性 | 最好，Stremio/任何播放器可用 | 仅 NuvioTV |
| 服务端复杂度 | 需保持 wasm 会话、串行队列 | 无 |
| 当前状态 | **已上线可用**（v3.3.0 起） | **已提交，待 CI/真机验证** |

---

## 五、路径 A：服务端 wasm 解密代理

### 5.1 组成

| 组件 | 作用 |
|------|------|
| `lib/vendor/h5e_bundle.js` | 官方 wasm 解密模块封装（3.2 MB，data URI 内嵌 `H5player.json`，无外部网络依赖） |
| `lib/h5e-decryptor.js` | `beginSession()` 建会话；`decryptSegment(b64)` 解密；**Promise 队列串行化**（wasm 全局 session 不允许并发）；失败可重试 |
| `index.js` 的 `/h5e/m3u8/:encoded` | 下载原始 m3u8，把每个分片 URL 改写为 `/h5e/ts/<base64url>` |
| `index.js` 的 `/h5e/ts/:encoded` | 下载加密 TS → wasm 解密 → 返回 `video/mp2t`；响应头 `X-CCTV-Decrypt: ok` 或 `fallback` |
| 代理 host 推导 | 取最近一次非 localhost 请求的 Host 头，可用 `ADDON_HOST` 环境变量显式指定 |

### 5.2 数据流

```
播放器 → /h5e/m3u8/<b64(原始m3u8 URL)> → 下载明文清单，分片 URL 改写为本地代理
播放器 → /h5e/ts/<b64(原始TS URL)>     → 下载加密 TS → wasm 解密 → 返回 video/mp2t
```

### 5.3 实测验证

- 花屏分片解密前：ffprobe **6 个解码错误**、抽帧纯灰；
- 解密后：**0 错误**、1280×720 清晰画面；
- 4K 内容 1080P 分片解密后：1920×1080、0 错误；
- 5 分片并发请求全部 200。

### 5.4 已知约束

- wasm 会话是**全局单例 + 有状态**，所有 `decryptSegment` 必须串行；高并发播放会排队。
- 视频字节全部过 VPS，家庭长期使用流量与成本显著。
- 这是"兼容性兜底"路径，不是最终形态。

---

## 六、路径 B：NuvioTV 电视端原生解密层

### 6.1 设计原则

**默认关闭**：只有 stream 带 `behaviorHints.h5eEncrypted=true` 时才加载 native 库、注入解密 DataSource。普通流完全不触碰这套代码，避免影响其他 addon。

### 6.2 Native 层

- **来源**：`github.com/qianxuntudou-ops/MyTVB` 的 `app/src/main/cpp/cctv_h5e/`（已在 MiTV4A 同代设备真机验证）。
- **组成**：JNI 封装 `cctv_h5e_decryptor.c`（1348 行）+ wasm2c 自动生成产物（约 6.4 万行）+ 官方 wasm-rt 运行时。
- **唯一手工改动**：6 个 JNI 函数名从 `Java_com_mytvb_feature_cctv_h5e_CctvH5eDecryptor_*` 改为 `Java_com_nuvio_tv_core_cctv_CctvH5eDecryptor_*`。
- **剔除**：CMake 中的 CMG 直播库引用（本场景只需要点播）。
- **编译参数**：`-O3 -DNDEBUG -std=c99 -DWASM_RT_USE_MMAP=0 -fvisibility=hidden`，链接 `log m`。

**JNI 接口**：

| 函数 | 用途 |
|------|------|
| `decryptVodTransportStream(ByteArray): ByteArray?` | **点播解密主入口**（唯一使用） |
| `decryptTransportStream` | 直播入口，保留仅为符号对齐 |
| `setSpsCompatibilityMode` | 老解码器 SPS 兼容开关 |
| `cancelPendingDecrypts` | 停止播放时取消 |
| `releaseThreadContext` | 释放调用线程的 wasm 上下文 |
| `lastDecryptFailureReason` | 解密失败原因诊断 |

### 6.3 构建配置

- 新增 `CCTV_H5E_DECRYPT_ENABLED` 开关（**默认 true**，可由 `local.properties` 设为 false 彻底关闭）；
- `externalNativeBuild.cmake.path` 从 DOVI 条件块移出为无条件挂载——否则 `DOVI_NATIVE_ENABLED=false` 会连带挡住 h5e 编译；
- DOVI 的 cmake arguments 仍在原条件块内，两者互不影响。

### 6.4 Kotlin 层

- `CctvH5eDecryptor.kt`：`object` + `System.loadLibrary("cctv_h5e")` + 6 个 `external fun`（方法名与 C 侧 JNI 符号**精确一致，不可重命名**）。
- `CctvH5eDataSource.kt`：包装上游 HTTP DataSource，`open()` 整段读入，识别 TS（首字节 `0x47` + 188 字节对齐）则解密后回放，m3u8 清单与非 TS 原样透传。含失败计数（同段连续 3 次确定性失败 → 抛非 IOException 触发播放器回退）、响应头快照（避免上游 close 后 headers 清空）、换集时 `resetTrapFailures()` 清零。

### 6.5 标记传递链（最易出错的部分）

```
插件 JS 返回 JSON (behaviorHints.h5eEncrypted)
  → PluginRuntime.parseJsonResults (Gson Map 手工解析)
  → LocalScraperResult.h5eEncrypted
  → StreamRepositoryImpl.toPluginStream
  → Stream.behaviorHints.h5eEncrypted
  → StreamScreenViewModel.getStreamForPlayback → StreamPlaybackInfo
  → Screen.Player.createRoute → URL 参数 &h5eEncrypted=true/false
  → NuvioNavHost navArgument → PlayerNavigationArgs.from
  → PlayerRuntimeController.currentH5eEncrypted
  → applySelectedStreamState → 3 处 createMediaSource(h5eEncrypted=...)
  → PlayerMediaSourceFactory 注入 CctvH5eDataSource.Factory
```

旁路同步闭环：播放器内换集（`playerStreamRouteValues`）、链接缓存复用（`StreamLinkCacheDataStore` 4 处）、服务端/种子会话重置标记、`forcesInternalPlayer` 纳入 h5eEncrypted（防止加密流被路由到外部播放器）。

### 6.6 工厂端注入点

```kotlin
val useCctvH5e = isHls && h5eEncrypted && BuildConfig.CCTV_H5E_DECRYPT_ENABLED
val adaptiveFactory = DefaultDataSource.Factory(context, createHttpDataSourceFactory(...))
val decryptFactory = if (useCctvH5e) CctvH5eDataSource.Factory(adaptiveFactory) else adaptiveFactory
// 顺序：网络 → Default → CctvH5e(解密) → HlsParamInit → HlsMediaSource
if (isHls) HlsParameterSetInitDataSource.Factory(decryptFactory) else decryptFactory
```

**已知边界**：stream 带 sidecar 外挂字幕时走 `DefaultMediaSourceFactory` 分支，不经过解密链。央视 h5e 源字幕内嵌在 TS 中、不带 sidecar，正常路径不受影响。

### 6.7 改动规模

23 个修改文件 + 2 个新增目录；native 新增约 6.7 万行（其中 6.4 万行为自动生成产物）。完整清单见 `NuvioTV/H5E_NATIVE_PORT_REVIEW.md` §2.1。

---

## 七、配置语义与部署矩阵

### 7.1 三个开关（优先级由高到低）

| 开关 | 作用 |
|------|------|
| `streamEnabled` | 总开关。关闭后 addon 不返回任何 stream、manifest 移除 stream 资源，交给本地 provider |
| `encryptedUrl` | **父开关**。关闭后所有 h5e 加密源整体移除，代理开关随之失效 |
| `decryptProxy` | **子开关**。仅在 `encryptedUrl` 开启时生效：开 → h5e URL 改写为 VPS 代理地址；关 → 保留原始 `asp/h5e/` URL，带 `h5eEncrypted=true` 交电视端原生解密 |

### 7.2 部署组合

| 场景 | stream | encryptedUrl | decryptProxy | 视频字节 | 适用 |
|------|--------|--------------|--------------|----------|------|
| **VPS + 原生层（推荐终态）** | 开 | 开 | **关** | **零** | NuvioTV 含原生解密层 |
| VPS 兜底代理 | 开 | 开 | 开 | 全部过 VPS | 普通 Stremio 客户端 |
| 不提供加密源 | 开 | **关** | 任意（置灰） | 零 | 只想要稳定源 |
| 完全交给本地 provider | **关** | 任意 | 任意 | 零 | provider 自行解析 |

### 7.3 画质过滤降级

用户只勾选高画质档位（如仅 1080P）而该集实际无 1080P 源时，addon 返回该集**最高可用画质档位**并记 WARN，避免 `before:8→after:0` 导致无法播放。

---

## 八、API 23 兼容性审查

这是降级移植项目的核心约束。逐项核对结论：**新代码未使用任何高于 API 23 的平台 API**。

### 8.1 Native 层

| 项 | 结论 | 依据 |
|----|------|------|
| `__thread` TLS（30+ 变量） | 支持 | minSdk 23 时 Clang 走模拟 TLS（emutls，compiler-rt 提供） |
| pthread key/once/getspecific | 支持 | bionic API 1 起；NDK r23+ 已并入 libc |
| `__sync_add_and_fetch` 原子 | 支持 | 均为 32 位，ARMv7 编译为 ldrex/strex，无需 libatomic |
| `gettimeofday` | 支持 | API 1；未用 clock_gettime |
| 高版本 libc 函数 | 未使用 | 全目录扫描 memmem/strlcpy/reallocarray/getrandom 无命中 |
| mmap / 信号处理器 | 条件关闭 | `-DWASM_RT_USE_MMAP=0`；32 位自动启用 bounds check，不装 signal handler |
| clz/ctz 内建 | 支持 | ARMv7 有 CLZ 指令；`__builtin_clzll` 由 compiler-rt 提供 |
| **NDK r29 + minSdk 23** | **可行** | r26 起最低支持 API 21，r29 未提高；16KiB 页对齐默认只对 64 位架构生效 |

### 8.2 Kotlin 层

`System.loadLibrary`、`Log`、`SystemClock.elapsedRealtime`、`AtomicInteger`、`ByteArrayOutputStream`、`JSONObject.optBoolean` 均为 API 1；`minOf`/`runCatching`/`synchronized` 为 Kotlin stdlib。Java 8 的 `Map.merge` **已改写**为显式 get/put，不依赖脱糖。

### 8.3 一项需真机验证的提示（非阻塞）

`cctv_h5e_decryptor.c` 用 `pthread_key_create` 注册线程退出析构器；API 23 上 `__thread` 是模拟 TLS，理论上存在"emutls 析构与本项目析构顺序不确定"的极小概率竞态。

**保留原样的理由**：该 C 代码与 MyTVB 在 MiTV4A（同为 API 23）真机验证版逐字节一致（仅改 JNI 函数名）；本机无 SDK/NDK/真机，重构 1300 行 native 内存管理代码的风险高于收益。

**验证方法**：CI 通过后，在 MiTV4A 上反复进出台/切集，观察 logcat 中 `h5e thread context released` 前后是否崩溃。

**资源占用提示**：VOD 会话会把 wasm 堆一次预扩到 96 MiB（每个解密线程一份），MiTV4A 小内存设备上多并发加载线程会累加 RSS——这是资源问题，非 API 兼容问题。

---

## 九、验证状态与风险台账

| 验证项 | 结果 |
|--------|------|
| Addon 健康检查 | **48 PASS / 0 FAIL / 0 SKIP** |
| wasm2c 产物 gcc 语法检查（`-fsyntax-only`，无需 NDK） | 3 个核心 C 文件全部 SYNTAX OK |
| JNI 符号 ↔ Kotlin external 名 | 6/6 匹配 |
| `h5eEncrypted` 全链路引用一致性 | 28 处，无断点 |
| 静态编译正确性审查（A–H） | 通过；发现并修复 5 个问题 |
| API 23 专项审查 | 全部函数调用支持；1 项真机验证提示 |
| **NuvioTV 完整 Gradle 编译** | **未执行**（本机无 Android SDK/NDK）→ 待 CI |
| **MiTV4A 真机播放验证** | **未执行** → 待用户 |

**已发现并修复的问题**：

1. `NuvioNavHost` 第二处 `createRoute`（自动选源）漏传 `h5eEncrypted`；
2. `CctvH5eDataSource` 的 `getResponseHeaders()` 委托给已 close 的上游 → 改为响应头快照；
3. `resetTrapFailures()` 定义但未调用 → 工厂注入时清零；
4. `Map.merge`（Java 8）→ 显式 get/put；
5. Kotlin external 方法名曾写成 `nativeXxx`，与 C 侧 JNI 符号不匹配 → 改为精确一致。

---

## 十、操作指南与后续步骤

### 10.1 Addon 侧

- 配置入口：Stremio 插件页点击该 addon 的 Configure 图标（走 `/<配置JSON>/configure`，表单自动回填），或直接访问 `/configure`；
- 生成新配置链接后需**卸载并重新安装** addon 才生效；
- 实时日志：默认关闭，按需开启（`/api/logs?enable=1` 或配置页 debug 开关）；日志页 `/api/logs?format=html`。

### 10.2 NuvioTV 侧（待用户执行）

1. 审核 commit `414fb2562`（自动生成产物 `generated/`、`wasm-rt/` 可跳过逐行审阅）；
2. 确认已推送到 `fqw000/NuvioTV` 的 `mitv4a-porting` 分支并触发在线 CI（`pr-full-debug-build.yml` / `android-release.yml`）；
3. CI 通过后，MiTV4A 安装该构建，addon 配置保持「**stream 开 + 加密 URL 开 + 解密代理关**」；
4. 播放一个 h5e 网页源，确认不再花屏；
5. 反复切集，验证 §8.3 的 TLS 提示项无崩溃。

### 10.3 回滚路径

- 若原生层真机异常：addon 把 `decryptProxy` 打开即可切回路径 A（VPS 代理），无需改 NuvioTV；
- 若连 VPS 代理也异常：关闭 `encryptedUrl`，只保留稳定源（普通内容 480×270，4K 内容真 1080P）。

---

## 附录 A：关键接口

| 接口 | 说明 |
|------|------|
| `GET /manifest.json` | 默认全量 manifest |
| `GET /<config>/manifest.json` | 按配置动态过滤（v3.6.1） |
| `GET /configure`、`GET /<config>/configure` | 配置页（后者为 Stremio 配置图标入口） |
| `GET /stream/series/cctv.e.<b64>.<index>.json` | 分集流列表 |
| `GET /h5e/m3u8/<b64>` | 解密代理播放列表 |
| `GET /h5e/ts/<b64>` | 解密代理 TS 分片 |
| `GET /api/logs?format=html` | 实时日志页 |
| `GET /_diagnostics` | 自检报告 |

## 附录 B：主要文件位置

| 组件 | 路径 |
|------|------|
| Addon（运行目录） | `~/Documents/stremio/stremioAddon/cctv/` |
| Addon（工作区副本） | `~/WorkBuddy/2026-11-27-18-01-22/cctv-doc-addon/` |
| 项目总报告 | `cctv-doc-addon/PROJECT_REPORT.md` |
| 接口文档 | `cctv-doc-addon/CCTV_API_REFERENCE.md` |
| wasm 解密封装 | `cctv-doc-addon/lib/h5e-decryptor.js`、`lib/vendor/h5e_bundle.js` |
| NuvioTV provider | `~/Documents/stremio/nuvioProvider/providers/cctv.js` |
| NuvioTV 移植审核报告 | `~/Documents/stremio/NuvioTV/H5E_NATIVE_PORT_REVIEW.md` |
| NuvioTV native 层 | `NuvioTV/app/src/main/cpp/cctv_h5e/` |
| NuvioTV Kotlin 层 | `NuvioTV/app/src/main/java/com/nuvio/tv/core/cctv/` |

---

## 结语

央视加密视频问题已从"无法解释的花屏"定位为"可复现、可验证、可解决的 NALU 层自定义加密"，并建立两条互补的解密路径。**Addon 代理路径已在生产运行；电视端原生路径已完成代码移植并提交，剩余工作集中在 CI 编译与 MiTV4A 真机验证**。原生层通过后，家庭观看形态可达到"VPS 零视频字节 + 真 720P/1080P 网页源"的目标。
