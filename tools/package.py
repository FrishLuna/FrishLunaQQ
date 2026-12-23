#!/usr/bin/env python3
"""发布打包：把仓库文件 + 不入库的编译产物打成平台专用 zip。

为什么不用 git archive：它按 .gitattributes 做行尾转换，
UTF-16 的 .vbs 会被写坏（用户拿到手 VBScript 直接解析报错）。
这里直接读工作区字节，未提交改动会被拒绝，保证打出来的就是当前 HEAD。

用法：
  python tools/package.py --platform windows-x64
  python tools/package.py --platform linux-x64 --version 0.1.0
"""
import argparse
import json
import os
import subprocess
import sys
import zipfile

# Windows 英文控制台默认 cp1252，打印中文提示会直接抛 UnicodeEncodeError
for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 各平台必须随包分发的编译产物（源码库不入库，但用户不能自己去编译）
# macOS 走 CDP 注入，没有原生载荷，因此不需要产物。
EXTRAS = {
    'windows-x64': [
        'payload/frishluna-payload.dll',
        'payload/native/frishluna-pkt.node',
    ],
    'linux-x64': [
        'payload/libfrishluna-payload.so',
        'payload/native/frishluna-pkt-linux.node',
    ],
    'macos-x64': [],
    'macos-arm64': [],
}

# 可选编译产物：存在就进包，不存在不挡打包（macOS 原生 pkt 模块按需构建）
EXTRAS_OPTIONAL = {
    'macos-x64': ['payload/native/frishluna-pkt-macos.node'],
    'macos-arm64': ['payload/native/frishluna-pkt-macos.node'],
}

# 源码里有、但发布包里不要的（开发辅助，用户用不上）
# 平台专属的启动器/注入器：别把别的平台的塞进来
_SKIP_WIN_LAUNCHERS = [
    'app/启动 FrishLuna.vbs',
    'app/前台运行.cmd',
    'app/停止面板.cmd',
]
_SKIP_UNIX_LAUNCHERS = [
    'app/start.sh',
    'app/stop.sh',
    'app/start.command',
]
SKIP_BY_PLATFORM = {
    'linux-x64': _SKIP_WIN_LAUNCHERS + [
        'app/start.command',
        'injector/macos/inject.mjs',
        'injector/macos/launch.command',
    ],
    'windows-x64': _SKIP_UNIX_LAUNCHERS + [
        'injector/linux/inject.py',
        'injector/macos/inject.mjs',
        'injector/macos/launch.command',
    ],
    'macos-x64': _SKIP_WIN_LAUNCHERS + [
        'injector/inject.py',
        'injector/launch.py',
        'injector/linux/inject.py',
    ],
    'macos-arm64': _SKIP_WIN_LAUNCHERS + [
        'injector/inject.py',
        'injector/launch.py',
        'injector/linux/inject.py',
    ],
}

# 解压即用：这些文件必须带可执行位。Windows 文件系统上读不到权限位，
# 所以按名单强制给，不能依赖 os.stat
EXEC_ALWAYS = {
    'app/start.sh',
    'app/stop.sh',
    'app/start.command',
    'injector/linux/inject.py',
    'injector/macos/launch.command',
    'payload/native/build_linux.sh',
    'payload/native/build_macos.sh',
}

SKIP = [
    'injector/msf.js',
    'injector/online2.js',
    'injector/probe-access.py',
    'injector/check-iat.py',
    'injector/test-debugprocess.mjs',
]


def git(*args):
    return subprocess.run(['git'] + list(args), cwd=ROOT, capture_output=True, check=True).stdout


def tracked_files():
    out = git('ls-files', '-z').decode('utf-8')
    return [p for p in out.split('\0') if p]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--platform', required=True, choices=sorted(EXTRAS))
    ap.add_argument('--version', default='')
    ap.add_argument('--out-dir', default=os.path.join(ROOT, '..', 'tmp', 'release'))
    ap.add_argument('--bin-dir', default=os.environ.get('FL_BIN_DIR', ROOT),
                    help='编译产物所在目录（默认本仓库；产物不入库时指向实际构建树）')
    ap.add_argument('--allow-dirty', action='store_true')
    a = ap.parse_args()

    ver = a.version
    if not ver:
        with open(os.path.join(ROOT, 'package.json'), encoding='utf-8') as f:
            ver = json.load(f)['version']

    dirty = git('status', '--porcelain').decode('utf-8').strip()
    if dirty and not a.allow_dirty:
        print('[!!] 工作区有未提交改动，先提交再打包（或用 --allow-dirty）：')
        print(dirty[:2000])
        return 2

    name = f'FrishLuna-{ver}-{a.platform}'
    os.makedirs(a.out_dir, exist_ok=True)
    out = os.path.join(a.out_dir, name + '.zip')

    drop = set(SKIP) | set(SKIP_BY_PLATFORM.get(a.platform, []))
    files = [p for p in tracked_files() if p not in drop]
    bin_dir = os.path.abspath(a.bin_dir)
    missing = []
    for extra in EXTRAS[a.platform]:
        if os.path.isfile(os.path.join(bin_dir, extra.replace('/', os.sep))):
            files.append(extra)
        else:
            missing.append(extra)
    for extra in EXTRAS_OPTIONAL.get(a.platform, []):
        if os.path.isfile(os.path.join(bin_dir, extra.replace('/', os.sep))):
            files.append(extra)
    if missing:
        print('[!!] 缺少编译产物（在 %s 下找）：' % bin_dir)
        for m in missing:
            print('   ', m)
        print('   先编译；产物不在本仓库时用 --bin-dir 指过去')
        return 3

    seen = set()
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for rel in sorted(files):
            if rel in seen:
                continue
            seen.add(rel)
            src = os.path.join(ROOT, rel.replace('/', os.sep))
            if not os.path.isfile(src):
                src = os.path.join(bin_dir, rel.replace('/', os.sep))
            if not os.path.isfile(src):
                continue
            # 可执行位必须保留：Linux 下的 .sh / inject.py
            st = os.stat(src)
            mode = 0o755 if (rel in EXEC_ALWAYS or (st.st_mode & 0o111)) else 0o644
            info = zipfile.ZipInfo(f'{name}/{rel}', date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            # create_system 必须标成 Unix(3)：在 Windows 上打包默认写 0(MS-DOS)，
            # Linux 的 unzip 会因此忽略权限位，解压出来的 .sh 全是 644
            info.create_system = 3
            info.external_attr = (0o100000 | mode) << 16
            with open(src, 'rb') as f:
                z.writestr(info, f.read())

    size = os.path.getsize(out)
    print(f'[ok] {out}  ({size / 1048576:.2f} MB, {len(seen)} 个文件)')
    return 0


if __name__ == '__main__':
    sys.exit(main())
