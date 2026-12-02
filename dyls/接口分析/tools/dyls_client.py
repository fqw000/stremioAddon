#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
电影猎手（dyls / 55App）当前运行接口 —— 通用客户端

完整逆向的加密体系（无需 Frida / 无需 iOS 设备 / 无需私钥）：
  pack       = RSA-2048 公钥加密(PKCS1 v1.5) { "timestamp": <13位毫秒>, ...业务参数 }
               再 base64 标准编码 → URL 编码
  signature  = HMAC-MD5(key="635a580fcb5dc6e60caa39c31a7bde48", msg=pack 的 base64 字符串)
  响应        = index_recommend/search/detail 等返回明文 JSON；app/config 返回 AES 密文（密钥未解）

依赖: pip install requests pycryptodome
用法:
  python dyls_client.py recommend                 # 首页推荐
  python dyls_client.py search 牧神记              # 搜索
  python dyls_client.py complete 牧神记            # 搜索联想
  python dyls_client.py rank                      # 热搜榜
  python dyls_client.py detail <id>               # 影片详情（含播放地址）
  python dyls_client.py play <id>                 # 列出全部线路（标注直连/解析型）
  python dyls_client.py best <id> [verify]        # 自动挑直连可播线路(verify=实测首集)
  python dyls_client.py official <id> [limit]     # ★官方源解析成可播直链(limit=只解析前N集)
  python dyls_client.py api <路径> '{"参数":值}'   # 调用任意接口
"""
import sys, json, time, hashlib, hmac, urllib.parse, base64, warnings
warnings.filterwarnings("ignore")

try:
    import requests
    from Crypto.PublicKey import RSA
    from Crypto.Cipher import PKCS1_v1_5
except ImportError:
    sys.exit("请先安装依赖: pip install requests pycryptodome")

# ---------- 逆向得到的密钥/常量 ----------
HMAC_KEY = "635a580fcb5dc6e60caa39c31a7bde48"       # HMAC-MD5 签名密钥
RSA_PUB_B64 = (
    "MIIBCgKCAQEA02F/kPg5A2NX4qZ5JSns+bjhVMCC6JbTiTKpbgNgiXU+Kkorg6Dj76gS68g"
    "B8llhbUKCXjIdygnHPrxVHWfzmzisq9P9awmXBkCk74Skglx2LKHa/mNz9ivg6YzQ5pQFUE"
    "WS0DfomGBXVtqvBlOXMCRxp69oWaMsnfjnBV+0J7vHbXzUIkqBLdXSNfM9Ag5qdRDrJC3CqB"
    "65EJ3ARWVzZTTcXSdMW9i3qzEZPawPNPe5yPYbMZIoXLcrqvEZnRK1oak67/ihf7iwPJqdc+"
    "68ZYEmmdqwunOvRdjq89fQMVelmqcRD9RYe08v+xDxG9Co9z7hcXGTsUquMxkh29uNawIDAQAB"
)
BASE = "https://app-v1.ecoliving168.com"
CLIENT_VERSION = "3092"
PUBKEY = RSA.import_key(base64.b64decode(RSA_PUB_B64))

HEADERS_BASE = {
    "Host": "app-v1.ecoliving168.com",
    "X-Client-Version": CLIENT_VERSION,
    "Accept": "application/prs.55App.v2+json",
    "x-client-uuid": json.dumps({
        "brand": "Apple",
        "device_id": "2AB8BC2A-6798-4B45-A1EC-E15832703437",
        "model": "iPhone 14 Pro Max",
        "sdk_version": "3092", "system_version": "16.2", "type": 2
    }, separators=(",", ":")),
    "X-Client-Setting": '{"pure-mode":true}',
    "User-Agent": "fuelCalculation/1.0 (com.recording.fuelCalculation; build:2; iOS 16.2.0) Alamofire/5.6.4",
    "Accept-Language": "zh-Hans-US;q=1.0, en-US;q=0.9",
    "Accept-Encoding": "gzip",
    "Connection": "keep-alive",
}


def build_pack(params: dict) -> tuple:
    """返回 (pack_url_encoded, signature)"""
    d = {"timestamp": int(time.time() * 1000)}
    d.update(params)
    plain = json.dumps(d, ensure_ascii=False, separators=(",", ":")).encode()
    # RSA-2048 PKCS1 v1.5 加密
    cipher = PKCS1_v1_5.new(PUBKEY).encrypt(plain)
    pack_b64 = base64.b64encode(cipher).decode()          # 标准 base64（+ / =）
    pack_enc = urllib.parse.quote(pack_b64, safe="")       # URL 编码
    # HMAC-MD5 签名（msg = base64 字符串，非 URL 编码后）
    sig = hmac.new(HMAC_KEY.encode(), pack_b64.encode(), hashlib.md5).hexdigest()
    return pack_enc, sig


def call(path: str, params: dict = None, retry: int = 4):
    """调用 /api/v1/<path> 接口，返回解析后的 JSON"""
    pack_enc, sig = build_pack(params or {})
    url = f"{BASE}/api/v1/{path}?pack={pack_enc}&signature={sig}"
    last = None
    for _ in range(retry):
        try:
            r = requests.get(url, headers=HEADERS_BASE, timeout=15, verify=False)
            if r.status_code == 502:      # CDN 偶发抖动，重试
                continue
            try:
                return r.status_code, r.json()
            except Exception:
                return r.status_code, r.text
        except Exception as e:
            last = e
    return None, f"请求失败: {last}"


def is_direct_url(url: str) -> bool:
    """play_url 是否为可直接播放的 m3u8/mp4（否则是 parse_ 官方源解析令牌）"""
    return bool(url) and url.startswith("http")


def is_parse_token(url: str) -> bool:
    """是否为官方源 parse_<hex> 令牌"""
    return bool(url) and url.startswith("parse_")


def parse_addr(from_code: str, play_url: str):
    """把官方源 parse_ 令牌解析成可播直链（用户 2026-12 抓包攻破）。
    GET /api/v1/movie_addr/parse, pack={timestamp, from_code, play_url} → data.url
    返回可播 URL 或 None。"""
    code, data = call("movie_addr/parse", {"from_code": from_code, "play_url": play_url})
    if code == 200 and isinstance(data, dict):
        url = (data.get("data") or {}).get("url", "")
        if url and url.startswith("http"):
            return url
    return None


def get_detail(movie_id: str):
    """取详情，返回 (code, data dict)"""
    return call("movie/detail", {"id": movie_id})


def get_official_streams(movie_id: str, limit: int = 0):
    """解析影片的全部官方源（parse_ 令牌）为可播直链。limit=0 表示全部。"""
    code, data = get_detail(movie_id)
    if code != 200 or not isinstance(data, dict):
        return [f"详情请求失败 HTTP{code}: {data}"]
    d = data.get("data", {})
    out = []
    for pf in d.get("play_from", []):
        eps = pf.get("list", [])
        if not eps or not is_parse_token(eps[0].get("play_url", "")):
            continue
        for i, ep in enumerate(eps):
            if limit and i >= limit:
                out.append(f"  ⭐ {pf['name']} · {ep.get('episode_name')}: [未解析·超上限]")
                continue
            url = parse_addr(pf["code"], ep["play_url"])
            out.append(f"  ⭐ {pf['name']} · {ep.get('episode_name')}: {url or '[解析失败]'}")
    return [f"影片: {d.get('name')} 官方源解析（{'全部' if not limit else '前'+str(limit)+'集'}）"] + out or [f"影片 {d.get('name')} 无官方源"]


def get_play_urls(movie_id: str):
    """取影片的全部线路，标注直连/解析型。服务端对每部影片通常只下发一条主线路的真实 URL，
    其余线路 list 为空或为 parse_ 令牌（由客户端 ImgoTV SDK 本地二次解析，无法在服务端接口层复现）。"""
    code, data = get_detail(movie_id)
    if code != 200 or not isinstance(data, dict):
        return f"详情请求失败 HTTP{code}: {data}"
    d = data.get("data", {})
    lines = []
    for pf in d.get("play_from", []):
        eps = pf.get("list", [])
        if not eps:
            lines.append(f"\n线路: {pf['name']} ({pf['code']}) [空线路·服务端未下发地址]")
            continue
        sample = eps[0].get("play_url", "")
        if is_direct_url(sample):
            lines.append(f"\n线路: {pf['name']} ({pf['code']}) ✅直连 共{len(eps)}集")
            for ep in eps:
                lines.append(f"  {ep.get('episode_name')}: {ep.get('play_url')}")
        else:
            lines.append(f"\n线路: {pf['name']} ({pf['code']}) ⚠解析型 共{len(eps)}集 "
                         f"[play_url={sample[:24]}… 需客户端SDK二次解析]")
    return f"影片: {d.get('name')}  ({len(d.get('play_from', []))} 条线路)\n" + "\n".join(lines)


def get_best(movie_id: str, verify: bool = False):
    """自动挑选直连可播的线路并返回其 m3u8 列表。verify=True 时用 HTTP 请求实测首个地址。"""
    code, data = get_detail(movie_id)
    if code != 200 or not isinstance(data, dict):
        return f"详情请求失败 HTTP{code}: {data}"
    d = data.get("data", {})
    for pf in d.get("play_from", []):
        eps = pf.get("list", [])
        if eps and is_direct_url(eps[0].get("play_url", "")):
            out = [f"✅ 选中线路: {pf['name']} ({pf['code']}) — {len(eps)}集"]
            for ep in eps:
                out.append(f"  {ep.get('episode_name')}: {ep.get('play_url')}")
            if verify:
                try:
                    r = requests.get(eps[0]["play_url"], headers={"User-Agent": "Mozilla/5.0"},
                                     timeout=12, verify=False, stream=True)
                    ok = r.status_code == 200 and "#EXTM3U" in r.text[:100]
                    out.insert(1, f"实测首集: HTTP {r.status_code} {'可播' if ok else '异常'}")
                except Exception as e:
                    out.insert(1, f"实测首集: 失败 {e}")
            return "\n".join(out)
    return f"影片 {d.get('name')} 无直连线路（全部为客户端解析型或空线路）"


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return
    cmd = sys.argv[1]
    if cmd == "recommend":
        code, data = call("movie/index_recommend")
        if code == 200:
            for sec in data.get("data", []):
                title = sec.get("title", "")
                lst = sec.get("list", [])
                if lst:
                    print(f"\n[{sec.get('layout')}] {title} ({len(lst)}条)")
                    for x in lst[:3]:
                        print(f"   {x.get('title')} / {x.get('sub_title','')} id={x.get('click')}")
        else:
            print(f"HTTP{code}: {data}")
    elif cmd == "search":
        kw = sys.argv[2] if len(sys.argv) > 2 else "牧神记"
        code, data = call("movie/search", {"keyword": kw})
        print(f"HTTP{code}:")
        if code == 200:
            for x in data.get("data", {}).get("list", []):
                print(f"  {x.get('name')} [{x.get('type_name')}] {x.get('dynamic')} id={x.get('id')}")
        else:
            print(data)
    elif cmd == "complete":
        kw = sys.argv[2] if len(sys.argv) > 2 else "牧神记"
        code, data = call("movie/search_complete", {"keyword": kw})
        print(f"HTTP{code}: {json.dumps(data, ensure_ascii=False)[:800]}")
    elif cmd == "rank":
        code, data = call("movie/search_ranking")
        print(f"HTTP{code}: {json.dumps(data, ensure_ascii=False)[:800]}")
    elif cmd == "detail":
        if len(sys.argv) < 3:
            sys.exit("用法: detail <id>")
        code, data = call("movie/detail", {"id": sys.argv[2]})
        print(f"HTTP{code}: {json.dumps(data, ensure_ascii=False, indent=2)[:3000]}")
    elif cmd == "play":
        if len(sys.argv) < 3:
            sys.exit("用法: play <id>  (id 来自 search)")
        print(get_play_urls(sys.argv[2]))
    elif cmd == "best":
        if len(sys.argv) < 3:
            sys.exit("用法: best <id> [verify]  (id 来自 search; verify=实测可播)")
        verify = len(sys.argv) > 3 and sys.argv[3].lower() == "verify"
        print(get_best(sys.argv[2], verify=verify))
    elif cmd == "official":
        if len(sys.argv) < 3:
            sys.exit("用法: official <id> [limit]  (官方源解析成可播直链; limit=只解析前N集)")
        limit = int(sys.argv[3]) if len(sys.argv) > 3 else 0
        print("\n".join(get_official_streams(sys.argv[2], limit=limit)))
    elif cmd == "api":
        path = sys.argv[2] if len(sys.argv) > 2 else "movie/index_recommend"
        params = json.loads(sys.argv[3]) if len(sys.argv) > 3 else {}
        code, data = call(path, params)
        print(f"HTTP{code}: {json.dumps(data, ensure_ascii=False, indent=2)[:4000]}")
    else:
        print("未知命令。", __doc__)


if __name__ == "__main__":
    main()
