#!/usr/bin/env bash
# 在 macOS 上编译进程内 hook 模块（.node）。产物不入库，发布包由 tools/package.py 带上。
# 需要 Xcode Command Line Tools（clang）。
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT="$ROOT/payload/native/frishluna-pkt-macos.node"

CC="${CC:-clang}"
# 默认打 Intel + Apple Silicon 通用二进制；只想编本机架构时可以覆盖，例如 ARCHS="-arch arm64"
ARCHS="${ARCHS:---arch arm64 -arch x86_64}"

echo "[1/2] 检查编译器：$($CC --version | head -1)"
echo "[2/2] 编译 $OUT"
# shellcheck disable=SC2086
$CC $ARCHS -O2 -fPIC -fvisibility=hidden -Wall -Wextra -Wno-unused-parameter \
  -dynamiclib -Wl,-undefined,dynamic_lookup \
  -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=0 \
  -o "$OUT" "$HERE/pkt_macos.c"

echo "[ok] 完成：$OUT（可选原生模块：SSO 原始字节通道 / 推送 hook / 读内存）"
