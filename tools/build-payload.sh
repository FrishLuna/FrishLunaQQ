#!/usr/bin/env sh
# 构建旁挂载荷 payload/frishluna-payload.dll（+ 同名 .pdb）
#
# 用法：
#   sh tools/build-payload.sh            # 编译 + 离线自检
#   sh tools/build-payload.sh --no-check # 只编译（QQ 正在跑、要热替换时用）
#
# zig 查找顺序：环境变量 ZIG → toolchain/zig-x86_64-windows-0.17.1/zig.exe → PATH 里的 zig
# 交叉依赖：payload.c 里 #include "marshal.c"，只编译 payload.c 即可。
set -e

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="$ROOT/payload/payload.c"
OUT="$ROOT/payload/frishluna-payload.dll"
PDB="$ROOT/payload/frishluna-payload.pdb"
CHECK=1

for arg in "$@"; do
  case "$arg" in
    --no-check) CHECK=0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

if [ -n "${ZIG:-}" ] && [ -x "$ZIG" ]; then :
elif [ -x "$ROOT/toolchain/zig-x86_64-windows-0.17.1/zig.exe" ]; then ZIG="$ROOT/toolchain/zig-x86_64-windows-0.17.1/zig.exe"
elif command -v zig >/dev/null 2>&1; then ZIG=zig
else
  echo "zig not found：设置 ZIG、装到 toolchain/zig-x86_64-windows-0.17.1/，或把 zig 加进 PATH" >&2
  exit 1
fi
if [ ! -f "$SRC" ]; then
  echo "源码不存在: $SRC" >&2
  exit 1
fi

# 参数与部署版一致：windows-gnu 目标（不依赖系统 MSVC）、-O2、-g + gcodeview 出 PDB
echo "[build] $SRC -> $OUT"
"$ZIG" cc -target x86_64-windows-gnu -O2 -shared -g -gcodeview \
  "$SRC" -o "$OUT"

if [ ! -f "$OUT" ]; then
  echo "编译没有产出 $OUT" >&2
  exit 1
fi
if [ ! -f "$PDB" ]; then
  echo "警告：没有产出 PDB，下次崩溃将无法定位（检查 -g -gcodeview 是否被改动）" >&2
fi

SIZE=$(wc -c < "$OUT" | tr -d ' ')
echo "[build] ok: payload/frishluna-payload.dll = ${SIZE} B"
echo "[build] pdb: payload/frishluna-payload.pdb（DLL 内嵌调试名与之一致，崩溃时拷进 cdb 搜索路径）"

if [ "$CHECK" = "0" ]; then
  echo "[build] --no-check：跳过离线自检"
  exit 0
fi

# 离线自检：把 dll LoadLibrary 进一次性 PowerShell 进程，走 kop 管道往返。
if command -v powershell >/dev/null 2>&1; then
  echo "[check] dll-selfcheck.ps1 ..."
  powershell -NoProfile -ExecutionPolicy Bypass -File "$ROOT/tools/dll-selfcheck.ps1" "$OUT"
else
  echo "[check] 跳过：没找到 powershell（非 Windows 环境）"
fi
