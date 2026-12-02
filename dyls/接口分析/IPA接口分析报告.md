# 电影猎手（555电影）老版 IPA 接口分析报告

> 分析对象：`https://github.com/fqw000/apkandipa/releases/download/ipa/555.-1.0.ipa`
> 分析时间：2026-12-02
> 结论先行：**这个 IPA 比 APK 容易非常多**——它已砸壳（未加密），核心接口全部明文硬编码，可直接静态提取。

---

## 一、为什么 IPA 比 APK 容易？（核心结论）

| 对比维度 | 新版 APK (3.1.2.4) | 老版 IPA (555 - 1.0) |
|---|---|---|
| 加密/加固状态 | **商业二次加固**，业务逻辑全在 native 库 | **已砸壳**，`LC_ENCRYPTION_INFO.cryptid = 0` |
| 可见 DEX/代码 | 仅 1 个 126KB 壳 DEX，业务代码被抽走 | 主程序 Mach-O 3.8MB，ObjC/Swift 符号完整保留 |
| 明文接口 | 0 个（资源、字符串表全部搜不到 URL） | **直接提取到 10+ 个明文接口**，含 IP、端口、路径 |
| 类/方法信息 | 全部是混淆壳类（`com.a6acvmi2e950ca41e...`） | ObjC 类名/方法名全部可见（`@objc_classname`、`@objc_methname` 段完整） |
| 动态调试门槛 | 需要 root/模拟器 + 脱壳 | **已注入 FridaGadget**，监听 127.0.0.1:27042，可直接 Hook |
| 静态分析工具 | 需先脱壳，再 jadx | macholib / llvm-objdump 直接解析 |

**一句话**：APK 要先对抗加固（脱壳）才能看到业务代码；IPA 直接就是"裸奔"状态，接口、类名、方法名、加密函数一应俱全，还自带 Frida 注入点。难度差距是数量级的。

---

## 二、IPA 基本信息

| 项 | 值 |
|---|---|
| Bundle ID | `com.recording.fuelCalculation`（伪装成"燃油计算"） |
| 显示名 | 燃油计算 |
| 版本 | 1.0 (build 2) |
| 主程序 | `Payload/fuelCalculation.app/fuelCalculation`（3.8MB，arm64） |
| ATS 配置 | `NSAllowsArbitraryLoads = true`（允许任意 HTTP 明文，与接口用 HTTP/自定义端口吻合） |
| 内置 Frida | `FridaGadget.config` → listen 127.0.0.1:27042，`on_load: wait` |
| 附带文件 | `.Dump_GBLW.txt`（作者水印：X @bswbw / Telegram @gblwjb） |
| 依赖 Framework | 38 个（Alamofire、SwiftyJSON、CryptoSwift、SwiftyRSA、Starscream、YYModel、QMUIKit、SJVideoPlayer 等） |

**说明**：这是一个第三方已砸壳并注入 Frida 的分析样本，不是官方原始包。

---

## 三、提取到的内部接口清单（实证）

以下命令在主程序 Mach-O 中扫描 `https?://` 得到，均已实锤存在：

### 3.1 业务核心接口（电影猎手自有）

| 接口 | 用途推断 |
|---|---|
| `http://45.248.11.124:4399/api/v1/video/display` | 视频播放/展示主接口（`/api/v1/video/display`） |
| `http://45.248.11.124:8823/` | 同 IP 的另一服务（疑似备用 API/资源根） |
| `https://run.api.qyfxgd.cn:9313/api/` | 主 API 域名（`qyfxgd` = 企鹅/fxgd 拼音缩写），`/api/` 前缀 |
| `https://run.json.qyfxgd.cn:9312/captcha.html` | 验证码接口 |
| `https://mdisk.oss-cn-hangzhou.aliyuncs.com/domain_v3.json` | **域名配置下发**（备用域名列表，防封），OSS 私有 bucket，需鉴权 |
| `https://nsc1m8e2k9.feishu.cn/docx/Lw0tdVydEopAdRx1e6zcJi1Knig` | 飞书文档（疑似公告/配置说明） |
| `https://error.com/index.m3u8` | 播放错误占位流 |

> **重要更正（用户实测反馈）**：该 IPA 目前运行良好，影片资源、播放地址、播放功能均正常。因此以上接口并非"下线"。
> 从境外沙箱裸 `curl` 这些境内 IP/端口超时、OSS 返回 403，是**沙箱网络位置 + 缺失鉴权参数**导致的，不能据此判定接口失效。
> App 之所以能正常播放，是因为它走的是**动态域名配置 + 请求加密**机制（见 3.5）。

### 3.2 基础设施 / 第三方 SDK 接口

| 接口 | 归属 |
|---|---|
| `https://113914.alidns.com/dns-query` | 阿里 DoH（DNS over HTTPS），用于防 DNS 劫持 |
| `https://dxp.baidu.com/autoTracker`、`/circleConfig`、`/vizParser` | 百度移动统计 |
| `https://hmma.baidu.com/app.gif`、`/auto.gif` | 百度统计打点 |
| `https://%@.sharetrace.com` | SharetraceSDK（渠道归因/邀请追踪） |
| `https://qmuiteam.com/analytics/usageReport` | QMUIKit 统计 |
| `http://127.0.0.1:7676/ws`、`http://127.0.0.1:%d` | **本地 HTTP/WebSocket 服务**（投屏/本地代理，配合 KTVCocoaHTTPServer、CocoaAsyncSocket） |

### 3.3 关键方法与加密线索（ObjC selector）

从 `@objc_methname` 段提取：

- `AESKeyFilepathWithURL:` / `AESKeyFilepathWithName:` —— **AES 密钥文件路径**，说明有 AES 加密的本地配置/资源
- `formatParams`、`getSign`、`getUrlParameters`、`postUrl`、`baseURL`、`domain` —— 请求参数格式化与签名体系
- `feedEventWithSign:` —— 带签名的事件上报
- `getIntegralDetails`、`getIntegralRules`、`getInviteList`、`getInviteRules`、`failInvite` —— **积分/邀请体系**（对应新版 APK 里的 `IntegralVideoDetailActivity`、`InvitedDetailActivity`）
- `configInfo`、`doConfig`、`matchConfigWithHierarchy:` —— 配置下发与匹配
- `createSearch`、`movieDetail`、`index_recommend_playback`、`content_playerunlock` —— 业务接口语义

### 3.4 参数 / JSON Key 命名体系

提取到的业务参数名：`domain`、`channelId`、`contentId`、`episodeId`、`feedId`、`groupId`、`event_id`、`device_id`、`device_info`、`appId`、`appKey`、`appVersion`、`getSign`、`timestamp`(推测)、`avatar_url`、`customKey` 等。

---

## 三点五、动态域名与加密体系（App 为何仍能正常播放）★关键

在主程序 `0x276dc0` 附近完整还原出 `UserNetwork`（Swift 类）的配置块：

```
_TtC15fuelCalculation11UserNetwork      ← 网络核心类
https://mdisk.oss-cn-hangzhou.aliyuncs.com/domain_v3.json   ← 域名配置源
short_video_service                     ← 配置 key：短视频/播放服务域名
room_gateway_websocket_url              ← 配置 key：IM/聊天室 WebSocket 网关
635a580fcb5dc6e60caa39c31a7bde48        ← 32 位密钥（疑似配置解密 AES-128 key 的 MD5）
X-Client-Setting                        ← 自定义请求头
X-Client-Version                        ← 自定义请求头
x-app-data-encrypt                      ← 响应/请求体加密开关头
```

配套解密方法（从 `@objc_methname` 提取）：
`decryptData:`、`decryptString:`、`decryptStringByRsa:`、`MIUAESDecrypt`、`MIUAESEncrypt`、`AES256EncryptWithKey:`、`AESKeyFilepathWithURL:`、`AESKeyFilepathWithName:`

**这解释了矛盾**：硬编码的 `45.248.11.124` / `qyfxgd.cn` 只是备用或历史域名；App 启动时会拉取 `domain_v3.json`，用内置密钥解密出**当前真实可用的域名**（`short_video_service` 等 key），再叠加 `X-Client-*` 头和签名发起请求。所以：
- 沙箱裸请求超时/403 ≠ 接口失效
- 用户设备实测能播 = 动态域名 + 加密请求链路正常工作

其他 API 路径（从字符串提取）：
- `v1/app/config` —— App 配置
- `v1/advert/config` —— 广告配置

## 四、架构判断

1. **域名分发机制**：`domain_v3.json`（OSS 托管，私有 bucket）下发加密的备用域名 → App 内 `AES/MIUAESDecrypt` 解密 → 取 `short_video_service` 等 key → 拼接 `/api/v1/...` 业务路径。典型的"域名可切换 + 配置加密"防封架构。
2. **签名/加密体系**：`formatParams` + `getSign` + `feedEventWithSign:` + `x-app-data-encrypt`，配合 CryptoSwift/SwiftyRSA，请求带签名、响应体加密。
3. **本地服务**：`127.0.0.1:7676/ws` + KTVCocoaHTTPServer/CocoaAsyncSocket，用于本地播放代理或投屏。
4. **邀请/积分**：与新版 APK 的 Activity（`InvitedDetailActivity`、`IntegralVideoDetailActivity`）完全对应，说明老版 IPA 和新版 APK 是同一产品线的不同阶段。
5. **马甲伪装**：Bundle ID 伪装成"燃油计算"、`doc.html` 伪装成油耗计算器文档，用 Apple Team ID `663JCU34U7` 签名，规避审核与检测。

---

## 五、如果要"端对端"完整还原（建议路径）

这个 IPA 已经是最好的分析入口——**它已砸壳并注入 FridaGadget**（127.0.0.1:27042，on_load: wait）。我已在 `/workspace/hook_dyls_interfaces.js` 写好抓取脚本，可直接用。

1. **动态 Hook dump 真实接口**（推荐）：
   ```bash
   frida -H 127.0.0.1:27042 -l hook_dyls_interfaces.js -f com.recording.fuelCalculation
   ```
   脚本会 Hook `NSURLRequest` / `NSURLSession dataTask` / `decryptData:` / `decryptString:` / `MIUAESDecrypt` 等，打印出：运行时真实 URL、请求头（`X-Client-Setting`/`X-Client-Version`/`x-app-data-encrypt`）、解密后的 `domain_v3.json` 明文域名。
2. **拿当前真实域名**：App 运行时 Hook `decryptString:` / `MIUAESDecrypt:` 的返回值，即可拿到 `short_video_service` 对应的可用域名——这是用户能正常播放的那一层。
3. **抓包验证**：配合 Charles/ mitmproxy 操作各页面，记录 `/api/v1/*` 全部路径与参数（注意 App 有响应体加密，需结合 Hook 解密函数看明文）。
4. **对照新版**：把老版接口结构与新版 APK（Activity/Service 名已还原）对应，推断接口演进。

---

## 六、附：新版 APK 加固情况（背景对照）

- 包名：`beistream3nr.jingviewscw.xingplane14ss`，版本 3.1.2.4
- 官网 `dyls.app` 是 SPA，`data.json`（base64）下发下载链接；`/download` 302 到 CDN APK
- APK 用商业壳：壳 DEX 仅 181 个混淆类，核心加载靠 `libs5ee8f175ba94.so`（JNI_OnLoad hook libart.so），57 个加密块熵 7.999（运行时解密）
- 静态无法拿到业务接口，需动态脱壳

**因此，用这个老版 IPA 做接口分析是明显更优的选择。**
