#!/usr/bin/env python3
"""QQ NT 内核函数偏移提取：从旧 QQNT.dll 的函数签名在新 DLL 中定位同构函数。

用法：
  python tools/qq-offsets.py --old <旧QQNT.dll> --new <新QQNT.dll> \
         --rva send=C5927F,recv=24CC2B5,resize=78F800 --key 9.9.38-55173-x64 --patch

仅依赖标准库。定位策略：函数起点起取 3 段 16 字节指纹，要求三段在新文件中
相对间隔一致且各自命中次数有限，取唯一解。
"""
import argparse
import re
import struct
import sys

SEG = 16
SEG_OFFS = (0, 16, 32)
MAX_HITS = 4


class PE:
    def __init__(self, path):
        with open(path, 'rb') as f:
            self.data = f.read()
        d = self.data
        if d[:2] != b'MZ':
            raise SystemExit('%s: 不是 PE 文件' % path)
        e = struct.unpack_from('<I', d, 0x3C)[0]
        if d[e:e + 4] != b'PE\0\0':
            raise SystemExit('%s: PE 头异常' % path)
        coff = e + 4
        nsec = struct.unpack_from('<H', d, coff + 2)[0]
        optsz = struct.unpack_from('<H', d, coff + 16)[0]
        opt = coff + 20
        magic = struct.unpack_from('<H', d, opt)[0]
        self.pe64 = magic == 0x20B
        self.base = struct.unpack_from('<Q', d, opt + 24)[0] if self.pe64 else struct.unpack_from('<I', d, opt + 28)[0]
        self.sections = []
        sh = opt + optsz
        for i in range(nsec):
            o = sh + i * 40
            name = d[o:o + 8].rstrip(b'\0').decode('latin1')
            vsize, vaddr, rsize, roff = struct.unpack_from('<IIII', d, o + 8)
            self.sections.append((name, vaddr, vsize, roff, rsize))

    def rva2off(self, rva):
        for _, vaddr, vsize, roff, rsize in self.sections:
            if vaddr <= rva < vaddr + max(vsize, rsize):
                delta = rva - vaddr
                return roff + delta if delta < rsize else None
        return None

    def off2rva(self, off):
        for _, vaddr, vsize, roff, rsize in self.sections:
            if roff <= off < roff + rsize:
                return off - roff + vaddr
        return None

    def read(self, off, n):
        return self.data[off:off + n]

    def find(self, needle):
        out = []
        i = self.data.find(needle)
        while i != -1:
            out.append(i)
            i = self.data.find(needle, i + 1)
        return out


def locate(old, new, rva):
    off = old.rva2off(rva)
    if off is None:
        raise SystemExit('旧文件 RVA 0x%X 不在任何节内' % rva)
    segs = [old.read(off + s, SEG) for s in SEG_OFFS]
    hits = [new.find(s) for s in segs]
    if not all(hits):
        return None, '指纹段在新文件中未命中（段命中数 %s）' % [len(h) for h in hits]
    first = hits[0]
    cands = []
    for p in first:
        if all((p + s) in hits[i] for i, s in enumerate(SEG_OFFS)):
            cands.append(p)
    if len(cands) == 1:
        return new.off2rva(cands[0]), None
    if not cands:
        return None, '三段指纹不在同一位置闭合（各段命中数 %s）' % [len(h) for h in hits]
    return None, '候选 %d 处不唯一：%s' % (len(cands), ['0x%X' % new.off2rva(c) for c in cands])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--old', required=True)
    ap.add_argument('--new', required=True)
    ap.add_argument('--rva', required=True, help='name=RVA,name=RVA')
    ap.add_argument('--key', help='新版本键，如 9.9.38-55173-x64')
    ap.add_argument('--patch', action='store_true', help='把结果写进 payload/ops.js 偏移表')
    ap.add_argument('--ops', default='payload/ops.js')
    args = ap.parse_args()

    old, new = PE(args.old), PE(args.new)
    print('old: %s (base 0x%X)' % (args.old, old.base))
    print('new: %s (base 0x%X)' % (args.new, new.base))

    want = {}
    for item in args.rva.split(','):
        n, v = item.split('=')
        want[n.strip()] = int(v.strip(), 16)

    result = {}
    failed = []
    for name, rva in want.items():
        nrva, err = locate(old, new, rva)
        if nrva is None:
            print('  %-7s 0x%-8X -> FAIL  %s' % (name, rva, err))
            failed.append(name)
        else:
            print('  %-7s 0x%-8X -> 0x%X  (off 0x%X)' % (name, rva, nrva, new.rva2off(nrva)))
            result[name] = nrva

    if failed:
        print('\n未全部定位，需人工处理：%s' % ','.join(failed))
        return 1

    line = "    '%s': { send: '%X', recv: '%X', resize: '%s' }," % (
        args.key, result['send'], result['recv'], ('%X' % result['resize']) if result.get('resize') else '')
    print('\n表项：\n' + line)

    if args.patch and args.key:
        with open(args.ops, encoding='utf-8') as f:
            src = f.read()
        if "'%s'" % args.key in src:
            print('\n%s 已存在该版本键，未写入' % args.ops)
            return 0
        anchor = re.search(r"var WRAPPER_OFFSETS = \{\n", src)
        if not anchor:
            print('\n未找到 WRAPPER_OFFSETS，未写入')
            return 1
        pos = anchor.end()
        src = src[:pos] + line + '\n' + src[pos:]
        with open(args.ops, 'w', encoding='utf-8') as f:
            f.write(src)
        print('\n已写入 %s' % args.ops)
    return 0


if __name__ == '__main__':
    sys.exit(main())
