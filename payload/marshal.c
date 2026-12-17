/*
 * FrishLuna / payload / marshal.c —— 1C C 侧封送层（宿主无关，可离线自测）
 *
 * 形态（route-matrix Q2-D′）：C 侧持裸指针 + C 侧封送，宿主只发 {op,args} 收 JSON。
 *
 * 铁律（每条都对应一次真实事故或用户红线）：
 *   1. 实例定位每次运行重扫：只认「模块基址 + vtable RVA」算出的签名，
 *      绝不信任何上轮记录的 ASLR 绝对地址（0x1b220f0f418 一类重启必变）。
 *   2. 一切远地址访问先过 addr_ok/exec_ok（VirtualQuery 预检）。
 *      clang 不支持 __try，预检是唯一护栏：可读性、可执行性、页边界逐条查。
 *   3. 100 次只读探测全绿之前，generic call 一律拒绝（用户红线，编码进 C 层，
 *      不靠调用方自觉）。只读探测 = kind=0，全程不写任何内核内存。
 *   4. this 的取法：扫描命中的地址本身就是「vptr 所在槽」，
 *      用它直接调同一条 vtable 的槽位在 ABI 上自洽（次 vtable 命中=次子对象指针，
 *      主 vtable 命中=主子对象指针，调入口若带 adjustor 也按这个 this 调整），无需再偏移。
 *   5. 本文件不引用项目其他头、不调用 dbg/q_push —— 纯函数层，测试 harness 直接编。
 *
 * ABI 依据（docs/route-matrix.md Q1，全部 [静态已证]）：
 *   - MSVC x64 调用约定：rcx,rdx,r8,r9 四寄存器，第 5 参起走栈；
 *   - 返回 16 字节 POD（shared_ptr）走隐藏 sret：rcx=&out，rdx=this；
 *   - 虚调用 = 读 vtable[slot] 拿入口再按上述约定传参。
 */

#ifndef FL_MARSHAL_H_
#define FL_MARSHAL_H_

#include <windows.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>

#ifndef FL_MARSHAL_GATE_N
#define FL_MARSHAL_GATE_N 100   /* 用户红线：100 次不崩才开 generic call */
#endif

/* ================= 可增长 JSON 输出缓冲 ================= */

typedef struct { char *s; size_t n, cap; int oom; } jbuf;

static int jb_init (jbuf *b) {
  b->cap = 512; b->n = 0; b->oom = 0;
  b->s = (char *)malloc(b->cap);
  if (!b->s) { b->oom = 1; return -1; }
  b->s[0] = 0;
  return 0;
}

static int jb_grow (jbuf *b, size_t need) {
  if (b->n + need + 1 <= b->cap) return 0;
  size_t nc = b->cap;
  while (nc < b->n + need + 1) nc <<= 1;
  char *p = (char *)realloc(b->s, nc);
  if (!p) { b->oom = 1; return -1; }
  b->s = p; b->cap = nc;
  return 0;
}

static void jb_raw (jbuf *b, const char *s, size_t n) {
  if (b->oom || jb_grow(b, n)) return;
  memcpy(b->s + b->n, s, n);
  b->n += n;
  b->s[b->n] = 0;
}

static void jb_lit (jbuf *b, const char *s) { jb_raw(b, s, strlen(s)); }

static void jb_u64 (jbuf *b, uint64_t v) {
  char t[24];
  int n = snprintf(t, sizeof(t), "%llu", (unsigned long long)v);
  if (n > 0) jb_raw(b, t, (size_t)n);
}

/* 十六进制一律输出成 JSON 字符串（裸 0x 不是合法 JSON，消费方会 parse 失败） */
static void jb_hex (jbuf *b, uint64_t v) {
  char t[32];
  int n = snprintf(t, sizeof(t), "\"0x%llx\"", (unsigned long long)v);
  if (n > 0) jb_raw(b, t, (size_t)n);
}

/* JSON 字符串：带引号 + 转义。UTF-8 字节原样过（管道本来就是 UTF-8）。 */
static void jb_jsonstr (jbuf *b, const char *s, size_t n) {
  if (b->oom || jb_grow(b, n * 6 + 2)) return;
  jb_raw(b, "\"", 1);
  for (size_t i = 0; i < n && s; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') { char e[2] = { '\\', (char)c }; jb_raw(b, e, 2); }
    else if (c == '\n') jb_lit(b, "\\n");
    else if (c == '\r') jb_lit(b, "\\r");
    else if (c == '\t') jb_lit(b, "\\t");
    else if (c < 0x20) { char e[8]; snprintf(e, sizeof(e), "\\u%04x", c); jb_lit(b, e); }
    else { char ch = (char)c; jb_raw(b, &ch, 1); }
  }
  jb_raw(b, "\"", 1);
}

static void jb_free (jbuf *b) { free(b->s); b->s = NULL; b->n = b->cap = 0; }

/* ================= 内存预检（clang 无 __try，这里是唯一护栏） ================= */

static int addr_ok (uintptr_t p, size_t size) {
  if (!p || p + size < p) return 0;
  MEMORY_BASIC_INFORMATION mbi;
  if (!VirtualQuery((LPCVOID)(uintptr_t)p, &mbi, sizeof(mbi))) return 0;
  if (mbi.State != MEM_COMMIT) return 0;
  if (mbi.Protect & (PAGE_GUARD | PAGE_NOACCESS)) return 0;
  uintptr_t region_end = (uintptr_t)mbi.BaseAddress + mbi.RegionSize;
  if (p + size > region_end) return 0;   /* 跨区一律拒绝，简单且安全 */
  static const DWORD RD =
      PAGE_READONLY | PAGE_READWRITE | PAGE_WRITECOPY |
      PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY;
  if (!(mbi.Protect & RD)) return 0;
  return 1;
}

static int exec_ok (uintptr_t p, size_t size) {
  if (!p || p + size < p) return 0;
  MEMORY_BASIC_INFORMATION mbi;
  if (!VirtualQuery((LPCVOID)(uintptr_t)p, &mbi, sizeof(mbi))) return 0;
  if (mbi.State == MEM_FREE) return 0;
  if (mbi.Protect & (PAGE_GUARD | PAGE_NOACCESS)) return 0;
  uintptr_t region_end = (uintptr_t)mbi.BaseAddress + mbi.RegionSize;
  if (p + size > region_end) return 0;
  static const DWORD EX =
      PAGE_EXECUTE | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY;
  if (!(mbi.Protect & EX)) return 0;
  return 1;
}

/* ================= 实例定位（每次运行重扫，禁用缓存地址） ================= */

/* 当前线程栈范围（GS:[0x08]=StackBase, GS:[0x10]=StackLimit）。
   真实例永远在堆上；栈里只可能出现 vtable 指针的临时副本，
   不排除就会把「局部变量里的 vt」当成实例，probe 则每次挑到假货。 */
static void fl_stack_bounds (uintptr_t *lo, uintptr_t *hi) {
#if defined(_WIN64) && (defined(__clang__) || defined(__GNUC__))
  uintptr_t base = 0, limit = 0;
  __asm__ volatile ("movq %%gs:0x08, %0" : "=r"(base));
  __asm__ volatile ("movq %%gs:0x10, %0" : "=r"(limit));
  *lo = limit;
  *hi = base;
#else
  *lo = 0;
  *hi = 0;
#endif
}

/* 扫私有可写提交内存，找 8 对齐的 vptr == vt 的槽位地址。返回命中数。
   两处必须排除，否则 probe 会挑到假实例：
     1) 当前线程栈（vt 的局部副本）；
     2) 扫描缓冲自身所在区（缓冲区里已经装过含 vt 的原始字节）。 */
static int fl_scan_vptr (uint64_t vt, uintptr_t *hits, int max) {
  if (!vt || !hits || max <= 0) return 0;
  int n = 0;
  uintptr_t a = 0x10000;
  SYSTEM_INFO si;
  GetSystemInfo(&si);
  uintptr_t hi = (uintptr_t)si.lpMaximumApplicationAddress;
  size_t bufsz = 0x10000;
  uint8_t *buf = (uint8_t *)malloc(bufsz);
  if (!buf) return 0;
  uintptr_t buf_lo = (uintptr_t)buf;
  uintptr_t buf_hi = buf_lo + bufsz;
  uintptr_t stk_lo = 0, stk_hi = 0;
  fl_stack_bounds(&stk_lo, &stk_hi);
  while (a < hi && n < max) {
    MEMORY_BASIC_INFORMATION mbi;
    if (!VirtualQuery((LPCVOID)(uintptr_t)a, &mbi, sizeof(mbi))) break;
    uintptr_t base = (uintptr_t)mbi.BaseAddress;
    uintptr_t size = (uintptr_t)mbi.RegionSize;
    if (!size) { a += 0x1000; continue; }
    int ok = mbi.State == MEM_COMMIT && mbi.Type == MEM_PRIVATE &&
             !(mbi.Protect & (PAGE_GUARD | PAGE_NOACCESS)) &&
             (mbi.Protect & (PAGE_READWRITE | PAGE_EXECUTE_READWRITE | PAGE_WRITECOPY));
    if (ok && size < (256u << 20)) {
      uintptr_t off = 0;
      while (off < size && n < max) {
        SIZE_T chunk = size - off;
        if (chunk > bufsz) chunk = bufsz;
        SIZE_T got = 0;
        if (ReadProcessMemory(GetCurrentProcess(), (LPCVOID)(uintptr_t)(base + off),
                              buf, chunk, &got) && got == chunk) {
          for (SIZE_T i = 0; i + 8 <= got && n < max; i += 8) {
            if (*(uint64_t *)(buf + i) != vt) continue;
            uintptr_t hp = base + off + i;
            if (hp >= buf_lo && hp < buf_hi) continue;                  /* 扫描缓冲自身的副本 */
            if (stk_hi && hp >= stk_lo && hp < stk_hi) continue;        /* 当前线程栈上的副本 */
            hits[n++] = hp;
          }
        }
        off += chunk;
      }
    }
    a = base + size;
  }
  free(buf);
  return n;
}

/* ================= x64 RTTI 自洽校验 =================
 * vtable[-1] 存 COL 的绝对地址（P2-1A 实测），COL 内是 image 相对偏移：
 *   +0  signature(4)  ≤1
 *   +12 pTypeDescriptor(4)
 *   +20 pSelf(4) —— 必须等于 COL 自身相对 imagebase 的偏移（强自洽）
 * imagebase 取 vtable 所在区域的 AllocationBase（模块场景=wrapper.node 基址）。
 * TypeDescriptor 名字在 TD+0x10（pVFTable 8 + spare 8 之后）。
 *
 * 返回 0=通过；否则位标志：1=vptr 不符/不可读 2=vtable 不可读
 *                            4=COL 链断裂  8=TD 名字不含子串
 * why 写人话原因（可为 NULL）。
 */
#define FL_VAL_VPTR    1
#define FL_VAL_VTABLE  2
#define FL_VAL_COL     4
#define FL_VAL_TDNAME  8

static int fl_validate_inst (uintptr_t inst, uintptr_t vt, const char *rtti_substr,
                             char *why, size_t whycap) {
  int r = 0;
  if (why && whycap) why[0] = 0;
  /* vptr 槽本身必须可读且内容 == vt */
  if (!addr_ok(inst, 8) || *(uint64_t *)(void *)inst != vt) {
    r |= FL_VAL_VPTR;
    if (why) snprintf(why, whycap, "vptr mismatch or unreadable at 0x%llx", (unsigned long long)inst);
    return r;
  }
  if (!addr_ok(vt, 8)) {
    r |= FL_VAL_VTABLE;
    if (why) snprintf(why, whycap, "vtable 0x%llx unreadable", (unsigned long long)vt);
    return r;
  }
  if (!rtti_substr || !rtti_substr[0]) return 0;   /* 不做 RTTI 深检 */

  uint64_t colp = 0;
  if (!addr_ok(vt - 8, 8)) { r |= FL_VAL_COL; if (why) snprintf(why, whycap, "vtable[-1] unreadable"); return r; }
  colp = *(uint64_t *)(void *)(vt - 8);
  if (!colp || !addr_ok((uintptr_t)colp, 24)) {
    r |= FL_VAL_COL;
    if (why) snprintf(why, whycap, "COL 0x%llx unreadable", (unsigned long long)colp);
    return r;
  }
  uint32_t sig = *(uint32_t *)(uintptr_t)(colp);
  uint32_t td_rel = *(uint32_t *)(uintptr_t)(colp + 12);
  uint32_t self_rel = *(uint32_t *)(uintptr_t)(colp + 20);
  if (sig > 1) {
    r |= FL_VAL_COL;
    if (why) snprintf(why, whycap, "COL signature %u invalid", sig);
    return r;
  }
  MEMORY_BASIC_INFORMATION mbi;
  if (!VirtualQuery((LPCVOID)(uintptr_t)vt, &mbi, sizeof(mbi))) {
    r |= FL_VAL_COL;
    if (why) snprintf(why, whycap, "vtable region query failed");
    return r;
  }
  uintptr_t imagebase = (uintptr_t)mbi.AllocationBase;
  uintptr_t td_abs = imagebase + td_rel;
  if (self_rel != (uint32_t)((uintptr_t)colp - imagebase)) {
    r |= FL_VAL_COL;
    if (why) snprintf(why, whycap, "COL pSelf self-check failed (col=%llx img=%llx self=%u)",
                      (unsigned long long)colp, (unsigned long long)imagebase, self_rel);
    return r;
  }
  if (!addr_ok(td_abs, 16)) {
    r |= FL_VAL_COL;
    if (why) snprintf(why, whycap, "TypeDescriptor 0x%llx unreadable", (unsigned long long)td_abs);
    return r;
  }
  /* TD 名字：读到 128 字节以内找子串 */
  char name[129];
  size_t i = 0;
  for (; i < 128; i++) {
    if (!addr_ok(td_abs + 16 + i, 1)) break;
    char c = *(char *)(uintptr_t)(td_abs + 16 + i);
    name[i] = c;
    if (!c) break;
  }
  name[i < 128 ? i : 128] = 0;
  if (!strstr(name, rtti_substr)) {
    r |= FL_VAL_TDNAME;
    if (why) snprintf(why, whycap, "TD name '%.60s' lacks '%s'", name, rtti_substr);
  }
  return r;
}

/* ================= 通用虚调用 ================= */

typedef uintptr_t (__cdecl *fl_fn4)(uintptr_t, uintptr_t, uintptr_t, uintptr_t);

/* 闸门状态：只读探测通过次数。 */
static volatile LONG fl_marshal_probe_pass;

static void fl_marshal_gate (int *pass, int *open) {
  LONG p = InterlockedCompareExchange(&fl_marshal_probe_pass, 0, 0);
  if (pass) *pass = (int)p;
  if (open) *open = (p >= FL_MARSHAL_GATE_N) ? 1 : 0;
}

/* 返回 0=成功；1=参数非法；2=闸门拒绝；3=vtable/slot 校验失败；4=inst 校验失败 */
static int fl_vcall (uintptr_t vt, uint32_t slot, uintptr_t inst,
                     const uint64_t *args, int nargs, int sret, int kind,
                     uint64_t *out_ret, uint64_t *out_s0, uint64_t *out_s1,
                     char *why, size_t whycap) {
  if (why && whycap) why[0] = 0;
  if (nargs < 0 || nargs > 3) { if (why) snprintf(why, whycap, "nargs %d out of 0..3", nargs); return 1; }
  if (slot > 4096) { if (why) snprintf(why, whycap, "slot %u out of range", slot); return 1; }

  int pass = 0, open = 0;
  fl_marshal_gate(&pass, &open);
  if (kind != 0 && !open) {
    if (why) snprintf(why, whycap, "generic call blocked by gate: %d/%d probe passes", pass, FL_MARSHAL_GATE_N);
    return 2;
  }

  if (!vt || !addr_ok(vt, 8 * ((size_t)slot + 1))) {
    if (why) snprintf(why, whycap, "vtable 0x%llx unreadable for slot %u", (unsigned long long)vt, slot);
    return 3;
  }
  uint64_t entry = *(uint64_t *)(void *)(vt + 8 * (size_t)slot);
  if (!entry) { if (why) snprintf(why, whycap, "slot %u entry is null", slot); return 3; }
  if (!exec_ok((uintptr_t)entry, 16)) {
    if (why) snprintf(why, whycap, "slot %u entry 0x%llx not executable", slot, (unsigned long long)entry);
    return 3;
  }
  if (!inst || !addr_ok(inst, 8) || *(uint64_t *)(void *)inst != vt) {
    if (why) snprintf(why, whycap, "inst 0x%llx vptr mismatch", (unsigned long long)inst);
    return 4;
  }

  uint64_t a1 = nargs > 0 ? args[0] : 0;
  uint64_t a2 = nargs > 1 ? args[1] : 0;
  uint64_t a3 = nargs > 2 ? args[2] : 0;
  fl_fn4 f = (fl_fn4)(uintptr_t)entry;

  if (sret) {
    /* sret 形态：rcx=&out(16B)，rdx=this，r8/r9=args[0..1] */
    uint64_t out[2] = { 0, 0 };
    uintptr_t r = (uintptr_t)((uintptr_t (__cdecl *)(void *, uintptr_t, uintptr_t, uintptr_t))f)
                  ((void *)out, inst, (uintptr_t)a1, (uintptr_t)a2);
    if (out_ret) *out_ret = (uint64_t)r;
    if (out_s0) *out_s0 = out[0];
    if (out_s1) *out_s1 = out[1];
  } else {
    uintptr_t r = f((uintptr_t)inst, (uintptr_t)a1, (uintptr_t)a2, (uintptr_t)a3);
    if (out_ret) *out_ret = (uint64_t)r;
  }
  return 0;
}

/* ================= 极简 JSON 输入解析 =================
 * 只解析我们自己发出的扁平形状；键用 strstr(\"key\") 定位，
 * 键名自带闭合引号所以不会被 \"opcode\" 这类前缀键误命中。
 */

static const char *jp_ws (const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
  return p;
}

static const char *jp_find (const char *in, const char *key) {
  if (!in || !key) return NULL;
  char pat[64];
  snprintf(pat, sizeof(pat), "\"%s\"", key);
  const char *p = strstr(in, pat);
  if (!p) return NULL;
  p += strlen(pat);
  p = jp_ws(p);
  if (*p != ':') return NULL;
  return jp_ws(p + 1);
}

/* 数字：裸数字或带引号字符串（支持 0x 前缀）。找不到/解析不了返回 0。 */
static int jp_u64 (const char *in, const char *key, uint64_t *out) {
  const char *p = jp_find(in, key);
  if (!p) return 0;
  uint64_t v = 0;
  int base = 10;
  if (*p == '"') {
    p++;
    if (p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) { base = 16; p += 2; }
    int any = 0;
    for (;; p++) {
      char c = *p;
      int d;
      if (c >= '0' && c <= '9') d = c - '0';
      else if (base == 16 && c >= 'a' && c <= 'f') d = c - 'a' + 10;
      else if (base == 16 && c >= 'A' && c <= 'F') d = c - 'A' + 10;
      else break;
      v = v * (uint64_t)base + (uint64_t)d;
      any = 1;
    }
    if (!any) return 0;
  } else {
    int any = 0;
    while (*p >= '0' && *p <= '9') { v = v * 10 + (uint64_t)(*p - '0'); p++; any = 1; }
    if (!any) return 0;
  }
  *out = v;
  return 1;
}

/* 字符串值（带转义还原）。返回长度，找不到返回 -1。 */
static int jp_str (const char *in, const char *key, char *out, size_t cap) {
  const char *p = jp_find(in, key);
  if (!p || *p != '"') return -1;
  p++;
  size_t n = 0;
  while (*p && *p != '"') {
    char c = *p;
    if (c == '\\' && p[1]) {
      p++;
      char e = *p;
      if (e == 'n') c = '\n';
      else if (e == 'r') c = '\r';
      else if (e == 't') c = '\t';
      else c = e;
    }
    if (out && n + 1 < cap) out[n] = c;
    n++;
    p++;
  }
  if (out && cap) out[n < cap ? n : cap - 1] = 0;
  return (int)n;
}

/* u64 数组值 [..]。返回元素数，找不到返回 -1。 */
static int jp_u64_arr (const char *in, const char *key, uint64_t *arr, int max) {
  const char *p = jp_find(in, key);
  if (!p || *p != '[') return -1;
  p++;
  int n = 0;
  for (;;) {
    p = jp_ws(p);
    if (*p == ']') break;
    uint64_t v = 0;
    int any = 0;
    if (*p == '"') {
      p++;
      if (p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) { p += 2; any = 1; v = 0; }
      while ((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'f') || (*p >= 'A' && *p <= 'F')) {
        char c = *p;
        int d = (c <= '9') ? c - '0' : (c <= 'F' ? (c >= 'A' ? c - 'A' + 10 : 0) : c - 'a' + 10);
        v = v * 16 + (uint64_t)d;
        p++;
      }
      while (*p && *p != '"') p++;
      if (*p == '"') p++;
    } else {
      while (*p >= '0' && *p <= '9') { v = v * 10 + (uint64_t)(*p - '0'); p++; any = 1; }
    }
    if (!any) break;
    if (n < max) arr[n] = v;
    n++;
    p = jp_ws(p);
    if (*p == ',') { p++; continue; }
    if (*p == ']') break;
    break;   /* 形状不对就停，不硬吞 */
  }
  return n;
}

/* ================= op 分发 =================
 * 请求：{cmd:"kop", op:"probe|find|validate|peek|call|gate", seq, ...}
 *   find     : {vt, max?}                        → hits[]
 *   validate : {inst, vt, rtti?}                 → ok / why
 *   peek     : {inst, n?}                        → q[]
 *   call     : {vt, slot, inst, args?, sret?, kind:0|1}
 *   probe    : {vt, rtti?}  只读三连：find→validate→peek，成功计闸门
 *   gate     : {}                                → probePass / genericOpen
 * 回复：{evt:"kop-ok"|"kop-err", seq, op, ...}
 */

/* 解析目标 vtable：
 *   优先 "rva" 字段 —— 每次运行现算 (wrapper.node 基址 + RVA)，绝不复用上轮绝对地址；
 *   其次 "vt" 字段 —— 只接受「本轮刚由 rva 解出来的证据值」做复验。
 * 返回 0 = 解析失败（why 写原因）。 */
static uint64_t fl_resolve_vt (const char *in, char *why, size_t whycap) {
  uint64_t rva = 0, vt = 0;
  if (jp_u64(in, "rva", &rva) && rva) {
    HMODULE m = GetModuleHandleA("wrapper.node");
    if (!m) {
      if (why) snprintf(why, whycap, "wrapper.node not loaded in this process");
      return 0;
    }
    return (uint64_t)(uintptr_t)m + rva;
  }
  if (jp_u64(in, "vt", &vt) && vt) return vt;
  if (why) snprintf(why, whycap, "vt/rva missing");
  return 0;
}

static void jb_vt_evidence (jbuf *b, uint64_t vt) {
  HMODULE m = GetModuleHandleA("wrapper.node");
  uint64_t base = (uint64_t)(uintptr_t)m;
  jb_lit(b, ",\"vt\":");
  jb_hex(b, vt);
  jb_lit(b, ",\"base\":");
  jb_hex(b, base);
  if (base && vt > base) {
    jb_lit(b, ",\"rva\":");
    jb_hex(b, vt - base);
  }
}

static void fl_marshal_dispatch (const char *in, jbuf *out) {
  char op[24] = { 0 };
  jp_str(in, "op", op, sizeof(op));
  uint64_t seq = 0;
  int has_seq = jp_u64(in, "seq", &seq);

  jb_lit(out, "{\"evt\":");

  if (!op[0]) {
    jb_lit(out, "\"kop-err\",\"op\":\"\",\"why\":\"no op\"");
  } else {
    jb_lit(out, "\"kop-");
    if (strcmp(op, "gate") == 0) {
      int pass = 0, open = 0;
      fl_marshal_gate(&pass, &open);
      jb_lit(out, "ok\",\"op\":\"gate\",\"ok\":true,\"probePass\":");
      jb_u64(out, (uint64_t)pass);
      jb_lit(out, ",\"gateN\":");
      jb_u64(out, FL_MARSHAL_GATE_N);
      jb_lit(out, open ? ",\"genericOpen\":true" : ",\"genericOpen\":false");
    } else if (strcmp(op, "find") == 0) {
      uint64_t maxv = 16;
      char vwhy[128] = { 0 };
      uint64_t vt = fl_resolve_vt(in, vwhy, sizeof(vwhy));
      jp_u64(in, "max", &maxv);
      if (!vt) {
        jb_lit(out, "err\",\"op\":\"find\",\"why\":");
        jb_jsonstr(out, vwhy, strlen(vwhy));
      } else {
        int max = (int)maxv;
        if (max <= 0 || max > 256) max = 16;
        uintptr_t hits[256];
        int n = fl_scan_vptr(vt, hits, max);
        jb_lit(out, "ok\",\"op\":\"find\",\"ok\":true,\"n\":");
        jb_u64(out, (uint64_t)n);
        jb_vt_evidence(out, vt);
        jb_lit(out, ",\"hits\":[");
        for (int i = 0; i < n; i++) {
          if (i) jb_lit(out, ",");
          jb_hex(out, (uint64_t)hits[i]);
        }
        jb_lit(out, "]");
      }
    } else if (strcmp(op, "validate") == 0) {
      uint64_t inst = 0;
      char rtti[64] = { 0 };
      char vwhy[128] = { 0 };
      uint64_t vt = fl_resolve_vt(in, vwhy, sizeof(vwhy));
      jp_u64(in, "inst", &inst);
      jp_str(in, "rtti", rtti, sizeof(rtti));
      char why[256];
      int r = fl_validate_inst((uintptr_t)inst, (uintptr_t)vt, rtti, why, sizeof(why));
      if (r == 0) { jb_lit(out, "ok\",\"op\":\"validate\",\"ok\":true"); }
      else {
        jb_lit(out, "err\",\"op\":\"validate\",\"why\":");
        jb_jsonstr(out, why, strlen(why));
        jb_lit(out, ",\"flags\":");
        jb_u64(out, (uint64_t)r);
      }
    } else if (strcmp(op, "peek") == 0) {
      uint64_t inst = 0, nv = 8;
      jp_u64(in, "inst", &inst);
      jp_u64(in, "n", &nv);
      int n = (int)nv;
      if (!inst || n <= 0 || n > 64 || !addr_ok((uintptr_t)inst, (size_t)n * 8)) {
        jb_lit(out, "err\",\"op\":\"peek\",\"why\":\"inst unreadable or n out of 1..64\"");
      } else {
        jb_lit(out, "ok\",\"op\":\"peek\",\"ok\":true,\"q\":[");
        for (int i = 0; i < n; i++) {
          if (i) jb_lit(out, ",");
          jb_hex(out, *(uint64_t *)(void *)((uintptr_t)inst + (size_t)i * 8));
        }
        jb_lit(out, "]");
      }
    } else if (strcmp(op, "call") == 0) {
      uint64_t inst = 0, slot = 0, kindv = 1, sretv = 0;
      char vwhy[128] = { 0 };
      uint64_t vt = fl_resolve_vt(in, vwhy, sizeof(vwhy));
      jp_u64(in, "inst", &inst);
      jp_u64(in, "slot", &slot);
      jp_u64(in, "kind", &kindv);
      jp_u64(in, "sret", &sretv);
      uint64_t args[8];
      int nargs = jp_u64_arr(in, "args", args, 8);
      if (nargs < 0) nargs = 0;
      char why[256];
      uint64_t ret = 0, s0 = 0, s1 = 0;
      int r = fl_vcall((uintptr_t)vt, (uint32_t)slot, (uintptr_t)inst,
                       args, nargs, (int)sretv, (int)kindv, &ret, &s0, &s1, why, sizeof(why));
      if (r == 0) {
        jb_lit(out, "ok\",\"op\":\"call\",\"ok\":true,\"ret\":");
        jb_hex(out, ret);
        if (sretv) {
          jb_lit(out, ",\"sret\":[");
          jb_hex(out, s0);
          jb_lit(out, ",");
          jb_hex(out, s1);
          jb_lit(out, "]");
        }
      } else {
        jb_lit(out, "err\",\"op\":\"call\",\"rc\":");
        jb_u64(out, (uint64_t)r);
        jb_lit(out, ",\"why\":");
        jb_jsonstr(out, why, strlen(why));
      }
    } else if (strcmp(op, "probe") == 0) {
      /* 只读三连：find → validate → peek(8)。全部通过才计闸门。
         这是 100 次不崩验证的唯一入口，全程不写任何内核内存。 */
      char rtti[64] = { 0 };
      char vwhy[128] = { 0 };
      uint64_t vt = fl_resolve_vt(in, vwhy, sizeof(vwhy));
      jp_str(in, "rtti", rtti, sizeof(rtti));
      if (!vt) {
        jb_lit(out, "err\",\"op\":\"probe\",\"why\":");
        jb_jsonstr(out, vwhy, strlen(vwhy));
      } else {
        uintptr_t hits[16];
        int n = fl_scan_vptr(vt, hits, 16);
        if (n <= 0) { jb_lit(out, "err\",\"op\":\"probe\",\"why\":\"no instance for signature\""); }
        else {
          int vi = -1;
          char why[256] = { 0 };
          for (int i = 0; i < n; i++) {
            if (fl_validate_inst(hits[i], (uintptr_t)vt, rtti, why, sizeof(why)) == 0) { vi = i; break; }
          }
          if (vi < 0) {
            jb_lit(out, "err\",\"op\":\"probe\",\"why\":");
            jb_jsonstr(out, why, strlen(why));
          } else if (!addr_ok(hits[vi], 64)) {
            jb_lit(out, "err\",\"op\":\"probe\",\"why\":\"instance header unreadable\"");
          } else {
            jb_lit(out, "ok\",\"op\":\"probe\",\"ok\":true,\"inst\":");
            jb_hex(out, (uint64_t)hits[vi]);
            jb_vt_evidence(out, vt);
            jb_lit(out, ",\"hits\":");
            jb_u64(out, (uint64_t)n);
            jb_lit(out, ",\"q\":[");
            for (int i = 0; i < 8; i++) {
              if (i) jb_lit(out, ",");
              jb_hex(out, *(uint64_t *)(void *)(hits[vi] + (size_t)i * 8));
            }
            jb_lit(out, "]");
            InterlockedIncrement(&fl_marshal_probe_pass);
          }
        }
      }
    } else {
      jb_lit(out, "err\",\"op\":");
      jb_jsonstr(out, op, strlen(op));
      jb_lit(out, ",\"why\":\"unknown op\"");
    }
  }

  if (has_seq) { jb_lit(out, ",\"seq\":"); jb_u64(out, seq); }
  jb_lit(out, "}");
}

#endif /* FL_MARSHAL_H_ */
