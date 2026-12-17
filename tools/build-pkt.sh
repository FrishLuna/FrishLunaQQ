#!/usr/bin/env sh
# 构建 SSO hook 模块 payload/native/frishluna-pkt.node
#
# 导出与 QQ 自带 wrapper.node 同名的接口（initHook），
# 不依赖任何第三方二进制（实现细节见 payload/native/pkt.c 头注释）。
#
# 用法：sh tools/build-pkt.sh
# zig 查找顺序：环境变量 ZIG → toolchain/zig-x86_64-windows-0.17.1/zig.exe → PATH 里的 zig
set -e

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SRC="$ROOT/payload/native/pkt.c"
OUT="$ROOT/payload/native/frishluna-pkt.node"

if [ -n "${ZIG:-}" ] && [ -x "$ZIG" ]; then :
elif [ -x "$ROOT/toolchain/zig-x86_64-windows-0.17.1/zig.exe" ]; then ZIG="$ROOT/toolchain/zig-x86_64-windows-0.17.1/zig.exe"
elif command -v zig >/dev/null 2>&1; then ZIG=zig
else
  echo "zig not found：设置 ZIG、装到 toolchain/zig-x86_64-windows-0.17.1/，或把 zig 加进 PATH" >&2
  exit 1
fi

echo "[build] $SRC -> $OUT"
"$ZIG" cc -target x86_64-windows-gnu -O2 -shared -g -gcodeview \
  "$SRC" -o "$OUT"

if [ ! -f "$OUT" ]; then
  echo "[build] 没有产出 $OUT" >&2
  exit 1
fi
SIZE=$(wc -c < "$OUT" | tr -d ' ')
echo "[build] ok: payload/native/frishluna-pkt.node = ${SIZE} B"

# 导出自检：必须有 napi_register_module_v1（需要 python + pefile，缺了只警告）
if command -v python >/dev/null 2>&1; then
  python - "$OUT" <<'EOF' || true
import sys
for _s in (sys.stdout, sys.stderr):
    try: _s.reconfigure(encoding='utf-8', errors='replace')
    except Exception: pass
try:
    import pefile
except ImportError:
    print('[check] 跳过：未安装 pefile')
    sys.exit(0)
pe = pefile.PE(sys.argv[1], fast_load=True)
try:
    pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY['IMAGE_DIRECTORY_ENTRY_EXPORT']])
except Exception:
    pass
names = [e.name.decode() for e in (pe.DIRECTORY_ENTRY_EXPORT.symbols if hasattr(pe, 'DIRECTORY_ENTRY_EXPORT') else [])]
need = {'napi_register_module_v1', 'node_api_module_get_api_version_v1'}
missing = need - set(names)
print('[check] exports:', names)
if missing:
    print('[check] 缺少导出:', missing)
    sys.exit(1)
print('[check] 导出齐备')
EOF
fi
