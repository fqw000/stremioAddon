#!/usr/bin/env python3.11
# 反汇编指定 Mach-O 地址处的函数
import struct,sys
from capstone import *
from capstone.arm64 import *

BIN='ipa/Payload/fuelCalculation.app/fuelCalculation'
d=open(BIN,'rb').read()
def u32(o): return struct.unpack_from('<I',d,o)[0]
def u64(o): return struct.unpack_from('<Q',d,o)[0]
ncmds=u32(16); o=32; segs=[]
for i in range(ncmds):
    cmd,sz=u32(o),u32(o+4)
    if cmd==0x19:
        va=u64(o+24); vs=u64(o+32); fo=u64(o+40); fs=u64(o+48)
        segs.append((va,vs,fo,fs))
    o+=sz
def v2f(a):
    for va,vs,fo,fs in segs:
        if va<=a<va+vs: return fo+(a-va)
    return None

md=Cs(CS_ARCH_ARM64,CS_MODE_LITTLE_ENDIAN)
md.detail=True

def disasm(addr, maxbytes=0x900, stop_ret=True):
    f=v2f(addr)
    if f is None: return
    code=d[f:f+maxbytes]
    cnt=0
    for ins in md.disasm(code,addr):
        mn=ins.mnemonic; op=ins.op_str
        # 高亮关键指令
        mark=''
        if mn in ('ret','retab'): mark=' <<< RET'
        if 'ldr' in mn and ('#0x' in op): mark+=' [literal]'
        if mn in ('bl','blr'): mark+=' CALL'
        print(f'  0x{ins.address:x}: {mn:8s} {op}{mark}')
        cnt+=1
        if stop_ret and mn in ('ret','retab') and cnt>3: break

if __name__=='__main__':
    for a in sys.argv[1:]:
        addr=int(a,16)
        print(f'\n========== 0x{addr:x} ==========')
        disasm(addr)
