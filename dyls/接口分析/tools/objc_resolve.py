#!/usr/bin/env python3.11
# 解析 Mach-O ObjC metadata，定位目标方法的 IMP 地址
import struct, sys

BIN = 'ipa/Payload/fuelCalculation.app/fuelCalculation'
d = open(BIN, 'rb').read()

def u32(o): return struct.unpack_from('<I', d, o)[0]
def u64(o): return struct.unpack_from('<Q', d, o)[0]
def i32(o): return struct.unpack_from('<i', d, o)[0]
def cstr(o):
    if o<=0 or o>=len(d): return ''
    e=d.find(b'\x00',o)
    return d[o:e].decode('utf-8','ignore')

# ---- 解析 segments 得到 vmaddr->fileoff 映射 ----
magic=u32(0)
assert magic==0xfeedfacf, hex(magic)
ncmds=u32(16)
o=32
segs=[]
sections={}
for i in range(ncmds):
    cmd,sz=u32(o),u32(o+4)
    if cmd==0x19: # LC_SEGMENT_64
        segname=d[o+8:o+24].rstrip(b'\x00').decode()
        vmaddr=u64(o+24); vmsize=u64(o+32); fileoff=u64(o+40); filesize=u64(o+48)
        nsects=u32(o+64)
        segs.append((segname,vmaddr,vmsize,fileoff,filesize))
        so=o+72
        for j in range(nsects):
            sectname=d[so:so+16].rstrip(b'\x00').decode()
            seg2=d[so+16:so+32].rstrip(b'\x00').decode()
            addr=u64(so+32); size=u64(so+40); offset=u32(so+48)
            sections[(seg2,sectname)]=(addr,size,offset)
            so+=80
    o+=sz

def v2f(addr):
    for name,va,vs,fo,fs in segs:
        if va<=addr<va+vs:
            return fo+(addr-va)
    return None

def sect(name):
    for (seg2,sn),(addr,size,off) in sections.items():
        if sn==name: return addr,size,off
    return None

print('segments:',[(s[0],hex(s[1])) for s in segs])
for k in ['__objc_classlist','__objc_catlist','__objc_classname','__objc_methname','__objc_selrefs','__objc_const']:
    print('sect',k,sect(k))

# ---- 收集所有类和分类的 method list ----
def parse_methodlist(ml_addr, owner):
    """返回 [(selname, imp_vmaddr, types)]"""
    res=[]
    f=v2f(ml_addr)
    if f is None: return res
    entsize=u32(f); count=u32(f+4)
    relative=bool(entsize & 0x80000000)
    esize=entsize & 0xffff
    # 若 entsize 高位没置位但值是12，也当 relative
    if esize==12: relative=True
    cur=f+8
    for k in range(count):
        try:
            if relative:
                name_rel=i32(cur); types_rel=i32(cur+4); imp_rel=i32(cur+8)
                # 相对偏移基于各自字段地址
                seladdr=cur+name_rel
                impaddr=cur+8+imp_rel
                sel=cstr(v2f(seladdr)) if v2f(seladdr) else ''
            else:
                selptr=u64(cur); imp=u64(cur+16)
                sel=cstr(v2f(selptr)) if v2f(selptr) else ''
                impaddr=imp
            res.append((sel,impaddr,owner))
        except Exception as ex:
            pass
        cur+= esize if esize in (12,24) else 24
    return res

all_methods=[]

# classlist
cl=sect('__objc_classlist')
if cl:
    addr,size,off=cl
    n=size//8
    for i in range(n):
        cls_ptr=u64(off+i*8)
        cf=v2f(cls_ptr)
        if cf is None: continue
        # bits at offset 32 -> class_ro_t ptr (mask low bits)
        bits=u64(cf+32)
        ro=bits & 0x00007ffffffffff8
        rof=v2f(ro)
        if rof is None: continue
        nameptr=u64(rof+24)
        clsname=cstr(v2f(nameptr)) if v2f(nameptr) else '?'
        base_methods=u64(rof+32)
        if base_methods:
            all_methods+=parse_methodlist(base_methods, clsname)

# catlist (分类方法)
cat=sect('__objc_catlist')
if cat:
    addr,size,off=cat
    n=size//8
    for i in range(n):
        cat_ptr=u64(off+i*8)
        # category_t: name(8) cls(8) instanceMethods(8) classMethods(8) protocols(8) ivars(8) properties(8)
        catf=v2f(cat_ptr)
        if catf is None: continue
        catname=cstr(v2f(u64(catf))) if v2f(u64(catf)) else '?'
        inst_m=u64(catf+16); cls_m=u64(catf+24)
        if inst_m: all_methods+=parse_methodlist(inst_m, 'CAT:'+catname)
        if cls_m: all_methods+=parse_methodlist(cls_m, 'CAT:'+catname)

print('\n总方法数:',len(all_methods))

# ---- 目标方法 ----
TARGETS=['decryptData','decryptString','decryptStringByRsa','MIUAESDecrypt','AES256EncryptWithKey',
         'formatParams','getSign','feedEventWithSign','baseURL','domain','AESKeyFilepathWithURL',
         'AESKeyFilepathWithName','sign','encrypt','aes','rsa','shortVideo','roomGateway']
print('\n=== 命中的目标方法 ===')
hits=[]
for sel,imp,owner in all_methods:
    if any(t.lower() in sel.lower() for t in TARGETS):
        hits.append((sel,imp,owner))
        print(f'{sel:45s} IMP=0x{imp:x}  owner={owner}')

import json
json.dump([{'sel':s,'imp':hex(i),'owner':o} for s,i,o in all_methods], open('objc_methods.json','w'))
json.dump([{'sel':s,'imp':hex(i),'owner':o} for s,i,o in hits], open('objc_hits.json','w'))
print('\n已保存 objc_methods.json / objc_hits.json')
