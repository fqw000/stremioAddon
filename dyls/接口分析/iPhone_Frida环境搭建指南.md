# iPhone 上搭建 Frida 环境（TrollStore 路线）—— 实操指南

> 目标：在 iPhone 上跑起 Frida，Hook `fuelCalculation`（电影猎手）以 dump 出
> `app/config` 密文的明文、真实域名和签名算法。
> 整理时间：2026-12-02；版本状态已核对官方仓库。

---

## 〇、先纠正一个重要事实（关于你手上的 IPA）

我之前说过"这个 IPA 自带 FridaGadget，可直接 Hook"——**这个说法不准确，现予纠正**。

实测确认：
- IPA 里**只有** `FridaGadget.config`（listen 127.0.0.1:27042, on_load: wait）
- **没有** `FridaGadget.dylib` 本体
- 主程序 Mach-O 的 118 个 load command 里**没有** `LC_LOAD_DYLIB` 指向 FridaGadget

**结论**：配置是原分析者留下的"壳"，dylib 已被移除。这个 IPA 本身**不能**直接提供 Frida 环境。
所以要么走「重装带 Frida 的 IPA」，要么走「系统级 frida-server」。下面给完整路线。

---

## 一、先判断你的 iOS 版本能不能装 TrollStore（决定性前提）

TrollStore 利用 CoreTrust 签名漏洞，**漏洞已在后续系统修复，装不了就是装不了**。

| iOS 版本 | 能否装 TrollStore 2 |
|---|---|
| 14.0 beta2 – 16.6.1 | ✅ 支持（含 16.7 RC / 20H18） |
| 17.0 正式版 | ✅ 支持（最后一个支持的版本） |
| **16.7.x（RC 除外）/ 17.0.1 及以上（17.1/18.x）** | ❌ **永久不支持**（漏洞已修复） |

> 数据来源：opa334/TrollStore 官方 README。
> 若你的设备是 iOS 17.0.1+，**TrollStore 路线走不通**，只能走传统越狱（checkra1n/unc0ver，仅 A11 及以下老机型）或放弃真机 Hook。

**请先告诉我/确认你的 iOS 版本**，这决定后面的路线。

---

## 二、路线 A：TrollStore + frida-server（推荐，最通用）

TrollStore 装完相当于"永久签名 + 半越狱"，可以安装 frida-server 并提权运行。

### 步骤 1：安装 TrollStore

按官方指南 `https://ios.cfw.guide/installing-trollstore`，按 iOS 版本选安装器：

| 系统 | 安装器 |
|---|---|
| iOS 14.0–15.6.1 | `TrollHelperOTA` / `TrollHelper` |
| iOS 15.7–16.6.1 / 17.0 | `TrollInstallerX`（或 `TrollInstallerMDC`、`Misaka`） |

要点：
1. 用爱思/自签把安装器 IPA 装进手机（个人 Apple ID 签名，7 天有效，装完 TrollStore 后无所谓）。
2. 设置 → 通用 → VPN与设备管理 → 信任开发者；iOS 16+ 还需开「开发者模式」。
3. 打开安装器 → 选一个系统 App（通常选 **Tips/提示**）作为持久化助手 → 点安装。
4. 打开生成的 TrollStore → 点 **Install TrollStore** → 装完在设置里确认 **ldid 已安装**，并开启 **URL Scheme** 选项。
5. 重要：在 TrollStore 设置里安装 **Persistence Helper**，否则图标缓存重建后 App 会失效。

### 步骤 2：安装 frida-server

方式一（推荐，Sileo 源）：
1. 通过 TrollStore 装 **Sileo**（或直接用越狱包管理器）。
2. 添加源，搜索安装 `frida-server`（版本与你电脑端 frida 客户端一致）。

方式二（手动 deb）：
1. 从 `https://github.com/frida/frida/releases` 下载 `frida_<版本>_iphoneos-arm64.deb`。
2. 用 TrollStore 装一个能装 deb 的工具（如 `TrollStore` + `deb` 双击），或用 Filza 安装。
3. 装完赋予执行权限并运行。

### 步骤 3：电脑端准备

```bash
# 电脑装 frida 客户端（版本必须和手机 frida-server 一致）
pip3 install frida-tools

# 用 iproxy 转发手机 27042 端口到电脑
iproxy 27042 27042        # mac: brew install libimobiledevice
```

### 步骤 4：跑 Hook

```bash
# 确认能连上
frida-ps -H 127.0.0.1:27042 | grep fuel

# spawn 模式 Hook（on_load 关键，能抓到启动时的配置解密）
frida -H 127.0.0.1:27042 -f com.recording.fuelCalculation -l hook_dyls_interfaces.js

# 或 attach 已运行的 App
frida -H 127.0.0.1:27042 com.recording.fuelCalculation -l hook_dyls_interfaces.js
```

---

## 三、路线 B：重装带 FridaGadget 的 IPA（更干净，无需 frida-server）

适合：TrollStore 已装好，但不想折腾 frida-server 提权。

1. 把 FridaGadget.dylib 注入 IPA（用 `azule` / `Sideloadly` 的 Frida 选项 / `frida-gadget` 重签名）。
2. 保留 `FridaGadget.config`（listen 127.0.0.1:27042, on_load: wait）。
3. 用 **TrollStore 安装**这个注入后的 IPA（永久签名，不会 7 天过期）。
4. 电脑 `iproxy 27042 27042` 后，用 `frida -H 127.0.0.1:27042` 连接。

> 注意 on_load: wait 会让 App 启动暂停等待 Frida 连接——所以**必须**用 `-f` spawn 模式先连上再放行。

---

## 四、完整越狱路线（如果你的 iOS 不被 TrollStore 支持）

仅适合 A11 及以下（iPhone X / 8 / 7 等）：
1. checkra1n / unc0ver / dopamine（多巴胺，rootless）越狱。
2. Sileo/Cydia 添加源 `https://build.frida.re`，安装 frida（版本与电脑端一致）。
3. rootless 越狱（多巴胺）需把 deb 用 **RootHide Patcher / ElleKit** 转换后安装。
4. 电脑 `iproxy` 后按上面步骤 4 跑 Hook。

> 参考实战流程（含版本细节）：微信公众号「安服提升」iOS 安全测试机刷机一文提到 frida 16.1.4 + RootHide Patcher 转换。

---

## 五、跑起来之后如何拿到 app/config 明文（最终目标）

1. 用 `-f` spawn 启动 App（on_load wait 会暂停，Frida 连上后继续）。
2. 加载 `hook_dyls_interfaces.js`，它会 Hook：
   - `decryptData:` / `decryptString:` / `MIUAESDecrypt:` → 打印 `★PLAINTEXT★`
   - `formatParams` / `getSign` → 签名算法
   - `NSURLSession dataTaskWithRequest:` → 真实 URL + 头
3. 等 App 启动后，日志里搜 `app/config` 相关的 `★PLAINTEXT★` 行 → 那就是 4480 字节密文解密后的明文配置（含真实域名/备用域名）。
4. 把 dump 结果贴给我，我据此补全接口文档的"域名配置"章节。

---

## 六、关键避坑清单

| 坑 | 说明 |
|---|---|
| frida 客户端/服务端版本不一致 | 必须完全一致，否则连接失败或注入崩溃 |
| iOS 版本不支持 TrollStore | 17.0.1+ 无解，只能换机或老机型越狱 |
| 图标缓存重建后 App 失效 | 装 Persistence Helper（选 Tips） |
| on_load: wait 卡启动 | 用 `-f` spawn 模式，先连后放行 |
| 越狱检测 | App 可能检测越狱，用 RootHide / FlyJB 隐藏，必要时卸掉 OpenSSH/Filza/frida 图标试试 |
| A12+ 无法装某些 tweak | 需 TrollStore 的 enable-jit 或 rootless 适配 |

---

## 七、我需要你提供的信息（决定用哪条路线）

1. **iPhone 型号 + iOS 版本**（如 iPhone 14 Pro / iOS 16.2）——决定能否装 TrollStore。
2. 电脑系统（macOS / Windows / Linux）——决定 iproxy/frida 工具装法。
3. 是否已越狱 / 是否已有 TrollStore。

给我这三点，我可以把步骤精确到"点哪个按钮、执行哪条命令"。
