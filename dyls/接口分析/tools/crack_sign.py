#!/usr/bin/env python3.11
# 用两组已知 (pack, signature) 爆破签名算法
import hashlib, hmac, urllib.parse, base64, itertools

pack1='gklIia6IDiA8kY8MkOMxufnTXQWLO9dcY9nUyXxId%2BzZ4obs1MEGZVFwwkjKeFeIrCugk4A%2B9kmkH%2B0YnXvBkPLk%2B%2BBtFbRBebkxBscwaO/OEWYgZ6FgNZS2X9x8iET5ib0WrzIJkednpUVFpsMgrDusr55qAWs317xVll%2BzWnZv6K%2Bv%2BkmwcQdLK51iBnuQSDdcnz2T6rWHLAvtcssnPh9XTXgcbBvuo7gfZ2FuwL%2BM3Py4Doz9II0s0D3cTkTaYZiczxvmlZgC3xu54Xxux5SBrWVcluMqWqQGChvYWbKfIk%2BBNBjIr/c49nVncUnKCvIclT05rB0X5XeLT6Hyfw%3D%3D'
sig1='4e9070ed3316903a407730f19ed71b78'

pack2='rTGMU3cbLOsQzqmvCnQiP7RRKygTeVl5jFLXfQxXkraCgw/mdtOWmT%2BT/5eAklJ7hrNEIgov2vSrOo7JowB78A1iXeuZHRWsyC/sq0SoMdYBcHPta%2BMOm0LYWXb1yfKXm1zgnetVGG1wPOX0QDJv12AqJbEjSkefAdakexdhqhksoFQ%2B6GkSMgn4gBwk5z1SDQb3utUFGXE1jVzUZI3GcFtWnbcq3uA60t3xtsxBD8tD5k7ZfhKHUqRz%2BPreuEG5mNDpCwjh6XGHFtr%2BqJHQfEF7bH7xOhmb6bvzI0ponk6q0wc2eMlsnWv4uIUqBKgBZXeEf/HrQ5wml/IR8mjh5w%3D%3D'
sig2='a98d85e23c7277f6ffe94c36387d15cf'

PUB='MIIBCgKCAQEA02F/kPg5A2NX4qZ5JSns+bjhVMCC6JbTiTKpbgNgiXU+Kkorg6Dj76gS68gB8llhbUKCXjIdygnHPrxVHWfzmzisq9P9awmXBkCk74Skglx2LKHa/mNz9ivg6YzQ5pQFUEWS0DfomGBXVtqvBlOXMCRxp69oWaMsnfjnBV+0J7vHbXzUIkqBLdXSNfM9Ag5qdRDrJC3CqB65EJ3ARWVzZTTcXSdMW9i3qzEZPawPNPe5yPYbMZIoXLcrqvEZnRK1oak67/ihf7iwPJqdc+68ZYEmmdqwunOvRdjq89fQMVelmqcRD9RYe08v+xDxG9Co9z7hcXGTsUquMxkh29uNawIDAQAB'

secrets={
 'S1': '635a580fcb5dc6e60caa39c31a7bde48',
 'S2': '1eb463780e91dbb1a610a9df9e49ea59',
 'PUB': PUB,
 'app': '55App',
 'appname': 'fuelCalculation',
 'bundle': 'com.recording.fuelCalculation',
 'prs': 'application/prs.55App.v2+json',
 'ecoliving': 'ecoliving168.com',
 'v3092': '3092',
 'empty':'',
}

# pack 的多种表示
def reps(pack):
    dec=urllib.parse.unquote(pack)
    raw=base64.b64decode(dec)
    return {
      'pack_enc':pack.encode(),
      'pack_dec':dec.encode(),
      'raw':raw,
      'raw_hex':raw.hex().encode(),
      'raw_hexupper':raw.hex().upper().encode(),
      'raw_b64':base64.b64encode(raw),
      'pack_enc_nopct':pack.replace('%2B','+').replace('%2F','/').replace('%3D','=').encode(),
    }

def md5(x): return hashlib.md5(x).hexdigest()

# 生成候选函数：f(secret, packrep) -> hex
def candidates(sec, r):
    s=sec.encode() if isinstance(sec,str) else sec
    out={}
    # 直接拼接
    out[f'md5(s+r)']=md5(s+r)
    out[f'md5(r+s)']=md5(r+s)
    out[f'md5(s+r+s)']=md5(s+r+s)
    # HMAC
    out[f'hmac_md5(s,r)']=hmac.new(s,r,hashlib.md5).hexdigest()
    out[f'hmac_md5(r,s)']=hmac.new(r,s,hashlib.md5).hexdigest()
    # 双重 md5
    out[f'md5(md5(s)+r)']=md5(md5(s).encode()+r)
    out[f'md5(r+md5(s))']=md5(r+md5(s).encode())
    out[f'md5(s+md5(r))']=md5(s+md5(r).encode())
    out[f'md5(md5(r)+s)']=md5(md5(r).encode()+s)
    # md5 原始字节 key
    if len(s) in (16,24,32):
        try:
            out[f'hmac_md5(keybytes,r)']=hmac.new(s,r,hashlib.md5).hexdigest()
        except: pass
    return out

r1=reps(pack1); r2=reps(pack2)
found=[]
for sname,sec in secrets.items():
    for rname in r1:
        c1=candidates(sec,r1[rname])
        c2=candidates(sec,r2[rname])
        for k in c1:
            if c1[k]==sig1 and c2.get(k)==sig2:
                found.append((sname,rname,k))
                print(f'*** MATCH BOTH: secret={sname} rep={rname} algo={k} => {c1[k]}')

if not found:
    print('两组样本未同时命中。尝试单样本匹配（可能签名的不含 pack 全量，或含路径）：')
    # 加入路径维度
    paths=['index_recommend','app/config','/api/v1/movie/index_recommend','/api/v1/app/config']
    for sname,sec in secrets.items():
        s=sec.encode() if isinstance(sec,str) else sec
        for rname in r1:
            for p in paths:
                for tmpl in ['md5(s+p+r)','md5(p+r+s)','md5(s+r+p)','md5(p+s+r)','md5(r+s+p)','md5(r+p+s)',
                             'md5(s+p+p+r)','md5(p+r)','md5(r+p)','md5(s+r)','md5(r+s)','md5(p)']:
                    pe=p.encode()
                    r=r1[rname]
                    if tmpl=='md5(s+p+r)': v=md5(s+pe+r)
                    elif tmpl=='md5(p+r+s)': v=md5(pe+r+s)
                    elif tmpl=='md5(s+r+p)': v=md5(s+r+pe)
                    elif tmpl=='md5(p+s+r)': v=md5(pe+s+r)
                    elif tmpl=='md5(r+s+p)': v=md5(r+s+pe)
                    elif tmpl=='md5(r+p+s)': v=md5(r+pe+s)
                    elif tmpl=='md5(s+p+p+r)': v=md5(s+pe+pe+r)
                    elif tmpl=='md5(p+r)': v=md5(pe+r)
                    elif tmpl=='md5(r+p)': v=md5(r+pe)
                    elif tmpl=='md5(s+r)': v=md5(s+r)
                    elif tmpl=='md5(r+s)': v=md5(r+s)
                    else: v=md5(pe)
                    if v==sig1:
                        print(f'  sample1 hit: secret={sname} rep={rname} path={p} tmpl={tmpl}')
print('完成')
