/* pkt_linux.c — Linux wrapper.node SSO / 推送 hook
 *
 * 目标与 pkt.c 相同：
 *   send = JS 参数转换器 (out24B, env, value)；参数是 Buffer 时绕过 napi_coerce_to_string
 *          直写 QQ 自己的 24 字节字符串，避免二进制被 UTF-8 有损替换（OIDB 145 invalid pkg）
 *   recv = NodeISendSsoCmdReqCallback 的适配体 (self, result, errMsg, rspStruct)；
 *          回执在 rspStruct 里是无损的 {cap, size, data*}，这里 memcpy 出来供 JS 取走
 *   push = 推送处理函数 hook（SysV 前 4 参 RDI/RSI/RDX/RCX），记录参数与返回后快照
 *   readMem = 读任意可读内存（hex），交互式追查结构体
 *
 * 与 pkt.c 的差异：
 *   - 不需要 QQ 的 resize 偏移：24 字节结构按反汇编布局自建（_Znwm 分配）
 *   - detour 用 mprotect + mov rax,imm64 / jmp rax；push hook 按指令边界扫描序言
 *   - napi_* 全部 dlsym 解析，不依赖 node 头文件与链接期符号
 *   - 可读性校验走 process_vm_readv，非法地址返错不崩
 *
 * 版本 RVA（wrapper.node，3.2.32-52194）：
 *   send = 0x6C45D20   recv = 0x393D700
 *
 * JS 接口：initHook(sendRva, recvRva) → boolean；lastError()；takeRsp()；takeRecv()
 *          initPushHook(rva) → boolean；takePush(lastSeq?)；takePushPost()；readMem(addr, len)
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <link.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/uio.h>
#include <unistd.h>

typedef void *napi_env;
typedef void *napi_value;
typedef int napi_status;

#define napi_ok 0
#define NAPI_AUTO_LENGTH ((size_t)-1)
#define CAP_MAX (1024 * 1024)

#ifndef FL_MODULE_NAME
#define FL_MODULE_NAME "wrapper.node"
#endif

typedef napi_status (*pfn_is_buffer)(napi_env, napi_value, bool *);
typedef napi_status (*pfn_get_buffer_info)(napi_env, napi_value, void **, size_t *);
typedef napi_status (*pfn_create_buffer_copy)(napi_env, size_t, const void *, void **, napi_value *);
typedef napi_status (*pfn_create_string_latin1)(napi_env, const char *, size_t, napi_value *);
typedef napi_status (*pfn_create_string_utf8)(napi_env, const char *, size_t, napi_value *);
typedef napi_status (*pfn_create_function)(napi_env, const char *, size_t, void *, void *, napi_value);
typedef napi_status (*pfn_set_named_property)(napi_env, napi_value, const char *, napi_value);
typedef napi_status (*pfn_get_boolean)(napi_env, bool, napi_value *);
typedef napi_status (*pfn_get_null)(napi_env, napi_value *);
typedef napi_status (*pfn_get_cb_info)(napi_env, void *, size_t *, napi_value *, void *, void *);
typedef napi_status (*pfn_get_value_string_utf8)(napi_env, napi_value, char *, size_t, size_t *);

static struct {
  pfn_is_buffer             is_buffer;
  pfn_get_buffer_info       get_buffer_info;
  pfn_create_buffer_copy    create_buffer_copy;
  pfn_create_string_latin1  create_string_latin1;
  pfn_create_string_utf8    create_string_utf8;
  pfn_create_function       create_function;
  pfn_set_named_property    set_named_property;
  pfn_get_boolean           get_boolean;
  pfn_get_null              get_null;
  pfn_get_cb_info           get_cb_info;
  pfn_get_value_string_utf8 get_value_string_utf8;
} N;

static int resolve_napi(void) {
  N.is_buffer = (pfn_is_buffer)dlsym(RTLD_DEFAULT, "napi_is_buffer");
  N.get_buffer_info = (pfn_get_buffer_info)dlsym(RTLD_DEFAULT, "napi_get_buffer_info");
  N.create_buffer_copy = (pfn_create_buffer_copy)dlsym(RTLD_DEFAULT, "napi_create_buffer_copy");
  N.create_string_latin1 = (pfn_create_string_latin1)dlsym(RTLD_DEFAULT, "napi_create_string_latin1");
  N.create_string_utf8 = (pfn_create_string_utf8)dlsym(RTLD_DEFAULT, "napi_create_string_utf8");
  N.create_function = (pfn_create_function)dlsym(RTLD_DEFAULT, "napi_create_function");
  N.set_named_property = (pfn_set_named_property)dlsym(RTLD_DEFAULT, "napi_set_named_property");
  N.get_boolean = (pfn_get_boolean)dlsym(RTLD_DEFAULT, "napi_get_boolean");
  N.get_null = (pfn_get_null)dlsym(RTLD_DEFAULT, "napi_get_null");
  N.get_cb_info = (pfn_get_cb_info)dlsym(RTLD_DEFAULT, "napi_get_cb_info");
  N.get_value_string_utf8 = (pfn_get_value_string_utf8)dlsym(RTLD_DEFAULT, "napi_get_value_string_utf8");
  return N.is_buffer && N.get_buffer_info && N.create_buffer_copy && N.create_string_latin1 &&
         N.create_function && N.set_named_property && N.get_boolean && N.get_null &&
         N.get_cb_info && N.get_value_string_utf8;
}

/* ---------------- 状态 ---------------- */

static int g_installed = 0;
static char g_err[256];
static uintptr_t g_base = 0, g_size = 0;
static void *g_send_tgt, *g_recv_tgt, *g_send_orig, *g_recv_orig;
static void *(*g_znwm)(size_t);

static unsigned char g_cap[CAP_MAX];
static size_t g_caplen = 0;
static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;

static void seterr(const char *m) { snprintf(g_err, sizeof(g_err), "%s", m ? m : ""); }

static int cb_phdr(struct dl_phdr_info *info, size_t sz, void *data) {
  (void)sz; (void)data;
  const char *name = info->dlpi_name ? info->dlpi_name : "";
  size_t n = strlen(name), m = strlen(FL_MODULE_NAME);
  if (n < m || strcmp(name + n - m, FL_MODULE_NAME) != 0) return 0;
  g_base = (uintptr_t)info->dlpi_addr;
  size_t hi = 0;
  for (int i = 0; i < info->dlpi_phnum; i++) {
    if (info->dlpi_phdr[i].p_type != PT_LOAD) continue;
    size_t end = info->dlpi_phdr[i].p_vaddr + info->dlpi_phdr[i].p_memsz;
    if (end > hi) hi = end;
  }
  g_size = hi;
  return 1;
}

/* 装 N 字节绝对跳转，返回含被搬移序言的 trampoline */
static void *install_jump(void *target, void *handler, size_t n) {
  long pg = sysconf(_SC_PAGESIZE);
  uintptr_t start = (uintptr_t)target & ~(uintptr_t)(pg - 1);
  uintptr_t end = ((uintptr_t)target + n + pg - 1) & ~(uintptr_t)(pg - 1);
  if (mprotect((void *)start, end - start, PROT_READ | PROT_WRITE | PROT_EXEC) != 0) {
    seterr("mprotect 失败");
    return NULL;
  }
  unsigned char *tramp = mmap(NULL, 128, PROT_READ | PROT_WRITE | PROT_EXEC,
                              MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (tramp == MAP_FAILED) { seterr("mmap 失败"); return NULL; }
  memcpy(tramp, target, n);
  /* 回跳用 jmp [rip+0] + 内嵌绝对地址：不占任何寄存器，避免破坏被搬移序言的活跃值 */
  tramp[n] = 0xFF; tramp[n + 1] = 0x25;
  *(uint32_t *)(tramp + n + 2) = 0;
  *(uint64_t *)(tramp + n + 6) = (uintptr_t)target + n;

  unsigned char *p = (unsigned char *)target;
  p[0] = 0x48; p[1] = 0xB8;
  *(uint64_t *)(p + 2) = (uintptr_t)handler;
  p[10] = 0xFF; p[11] = 0xE0;
  for (size_t i = 12; i < n; i++) p[i] = 0x90;
  __builtin___clear_cache((char *)target, (char *)target + n);
  return tramp;
}

/* 24 字节 QQ 字符串：byte0 低位=长串标志；短串 data=+1 len=flag>>1；长串 len=+8 ptr=+0x10 */
static void build_qstr(void *out, const void *data, size_t len) {
  unsigned char *o = (unsigned char *)out;
  if (!o) return;
  if (len < 0x17) {
    o[0] = (unsigned char)(len * 2);
    if (len) memcpy(o + 1, data, len);
    o[1 + len] = 0;
    return;
  }
  size_t alloc = (len + 0x10) & ~(size_t)0xF;
  void *p = g_znwm ? g_znwm(alloc) : NULL;
  if (!p) return;
  *(void **)(o + 0x10) = p;
  *(uint64_t *)(o + 0) = (uint64_t)alloc | 1;
  *(uint64_t *)(o + 8) = (uint64_t)len;
  memset(p, 0, len);
  memcpy(p, data, len);
  ((char *)p)[len] = 0;
}

static void *send_detour(void *out, napi_env env, napi_value value) {
  bool isbuf = false;
  if (env && value && N.is_buffer(env, value, &isbuf) == napi_ok && isbuf) {
    void *data = NULL;
    size_t len = 0;
    if (N.get_buffer_info(env, value, &data, &len) == napi_ok && data) {
      build_qstr(out, data, len);
      return out;
    }
  }
  return ((void *(*)(void *, napi_env, napi_value))g_send_orig)(out, env, value);
}

static void *recv_detour(void *self, int result, void *errmsg, void *rsp) {
  (void)errmsg;
  /* rsp = {cap, size, data*}；只有成功回执才抓，且对 size/指针做范围校验 */
  if (result == 0 && rsp) {
    size_t sz = ((size_t *)rsp)[1];
    void *dp = *(void **)((char *)rsp + 16);
    uintptr_t p = (uintptr_t)dp;
    if (dp && sz > 0 && sz <= CAP_MAX && p > 0x10000 && (p >> 47) == 0) {
      pthread_mutex_lock(&g_lock);
      memcpy(g_cap, dp, sz);
      g_caplen = sz;
      pthread_mutex_unlock(&g_lock);
    }
  }
  return ((void *(*)(void *, int, void *, void *))g_recv_orig)(self, result, errmsg, rsp);
}

/* 读自身可读内存：process_vm_readv 遇非法地址返 -1 EFAULT，不会崩 */
static int safe_read(void *dst, const void *src, size_t n) {
  struct iovec li, ri;
  ssize_t r;
  if (!dst || !src || n == 0) return 0;
  li.iov_base = dst; li.iov_len = n;
  ri.iov_base = (void *)src; ri.iov_len = n;
  r = process_vm_readv(getpid(), &li, 1, &ri, 1, 0);
  return r == (ssize_t)n;
}

/* ---------------- 位置无关序言扫描 ----------------
 * 返回一条指令字节数；0 = 不认识（拒绝 hook）。
 * 白名单：endbr64、push r32/r12-15、sub rsp,imm8/32、mov reg,reg、
 *         lea reg,[rsp+disp]、mov [rsp/rbp+disp],reg、mov reg,imm64、xor reg,reg、nop。 */

static size_t pi_insn_len(const unsigned char *p) {
  /* endbr64 */
  if (p[0] == 0xF3 && p[1] == 0x0F && p[2] == 0x1E && p[3] == 0xFA)
    return 4;
  /* nop */
  if (*p == 0x90)
    return 1;
  /* push r32 / push rbp */
  if (*p >= 0x50 && *p <= 0x57)
    return 1;
  /* REX.B push r12-r15 */
  if (*p == 0x41 && p[1] >= 0x50 && p[1] <= 0x57)
    return 2;
  /* sub rsp, imm8 / imm32 */
  if (*p == 0x48 && p[1] == 0x83 && p[2] == 0xEC)
    return 4;
  if (*p == 0x48 && p[1] == 0x81 && p[2] == 0xEC)
    return 7;
  /* mov r64, r/m64 与 mov r/m64, r64（mod=11，纯寄存器搬移） */
  if (((*p & 0xF8) == 0x48) && (p[1] == 0x89 || p[1] == 0x8B) && (p[2] & 0xC0) == 0xC0)
    return 3;
  /* mov r32, r/m32 与 mov r/m32, r32（mod=11） */
  if ((p[0] == 0x89 || p[0] == 0x8B) && (p[1] & 0xC0) == 0xC0)
    return 2;
  /* mov reg, fs:0x28（栈保护读 canary，fs 段相对位置无关） */
  if (p[0] == 0x64 && (p[1] == 0x48 || p[1] == 0x49 || p[1] == 0x4C || p[1] == 0x4D) &&
      p[2] == 0x8B && (p[3] & 0xC7) == 0x04 && p[4] == 0x25)
    return 9;
  /* mov r64, imm32（符号扩展） */
  if (*p == 0x48 && p[1] == 0xC7 && (p[2] & 0xF8) == 0xC0)
    return 7;
  /* xor reg, reg */
  if ((*p == 0x31) && (p[1] & 0xC0) == 0xC0)
    return 2;
  if (((*p & 0xF8) == 0x48) && p[1] == 0x31 && (p[2] & 0xC0) == 0xC0)
    return 3;
  /* lea reg, [rsp+disp8] */
  if (*p == 0x48 && p[1] == 0x8D && (p[2] & 0xC7) == 0x44 && p[3] == 0x24)
    return 5;
  /* lea reg, [rsp+disp32] */
  if (*p == 0x48 && p[1] == 0x8D && (p[2] & 0xC7) == 0x84 && p[3] == 0x24)
    return 8;
  /* mov [rsp+disp8], r64 / r32 */
  if (*p == 0x48 && p[1] == 0x89 && (p[2] & 0xC7) == 0x44 && p[3] == 0x24)
    return 5;
  if (*p == 0x89 && (p[1] & 0xC7) == 0x44 && p[2] == 0x24)
    return 4;
  /* mov [rbp+disp8], r64 / r32 */
  if (*p == 0x48 && p[1] == 0x89 && (p[2] & 0xC7) == 0x45)
    return 4;
  if (*p == 0x89 && (p[1] & 0xC7) == 0x45)
    return 3;
  /* mov qword [rsp/rbp+disp], imm32 */
  if (*p == 0x48 && p[1] == 0xC7 && (p[2] & 0xC7) == 0x45)
    return 8;
  if (*p == 0x48 && p[1] == 0xC7 && (p[2] & 0xC7) == 0x85)
    return 11;
  if (*p == 0x48 && p[1] == 0xC7 && (p[2] & 0xC7) == 0x44 && p[3] == 0x24)
    return 8;
  if (*p == 0x48 && p[1] == 0xC7 && (p[2] & 0xC7) == 0x84 && p[3] == 0x24)
    return 11;
  /* mov r64, imm64 */
  if (*p == 0x48 && (p[1] & 0xF8) == 0xB8)
    return 10;
  return 0;
}

static size_t pi_consume(const unsigned char *p, size_t need) {
  size_t off = 0;
  while (off < need) {
    size_t l = pi_insn_len(p + off);
    if (!l) return 0;
    off += l;
  }
  return off;
}

/* ---------------- 推送处理函数 hook ----------------
 * 前 4 参在 RDI/RSI/RDX/RCX（SysV），detour 记录参数值与返回后快照，
 * 完整转发给 trampoline，返回值透传。 */

#define PUSH_MAX 8
#define PUSH_LOG_MAX 64
#define PUSH_DUMP_LEN 192
#define PUSH_VEC_LEN 2048
#define PUSH_POST_MAX 8
#define PUSH_POST_LEN 512

typedef void *(*push_fn_t)(void *, void *, void *, void *);

static struct {
  unsigned long seq;
  int idx;
  uintptr_t a, b, c, d;
  unsigned char dump[4][PUSH_DUMP_LEN];
  unsigned short dlen[4];
  unsigned char vec[PUSH_VEC_LEN];
  unsigned short veclen;
  uintptr_t vecaddr;
} g_push_log[PUSH_LOG_MAX];
static unsigned long g_push_n = 0;

static struct {
  unsigned long seq;
  int idx;
  unsigned short plen[4];
  unsigned char pdump[4][PUSH_POST_LEN];
} g_push_post[PUSH_POST_MAX];
static unsigned long g_push_post_n = 0;

static push_fn_t g_orig_push[PUSH_MAX];
static int g_push_used[PUSH_MAX];
static uintptr_t g_push_rva[PUSH_MAX];
static pthread_mutex_t g_push_lock = PTHREAD_MUTEX_INITIALIZER;

static void push_record(int idx, void *a, void *b, void *c, void *d) {
  void *args[4];
  int i;
  unsigned long slot;
  args[0] = a; args[1] = b; args[2] = c; args[3] = d;
  pthread_mutex_lock(&g_push_lock);
  slot = g_push_n % PUSH_LOG_MAX;
  g_push_n++;
  g_push_log[slot].seq = g_push_n;
  g_push_log[slot].idx = idx;
  g_push_log[slot].a = (uintptr_t)a;
  g_push_log[slot].b = (uintptr_t)b;
  g_push_log[slot].c = (uintptr_t)c;
  g_push_log[slot].d = (uintptr_t)d;
  g_push_log[slot].veclen = 0;
  g_push_log[slot].vecaddr = 0;
  for (i = 0; i < 4; i++) {
    uintptr_t v = (uintptr_t)args[i];
    g_push_log[slot].dlen[i] = 0;
    if (v > 0x10000 && safe_read(g_push_log[slot].dump[i], args[i], PUSH_DUMP_LEN))
      g_push_log[slot].dlen[i] = PUSH_DUMP_LEN;
    /* 识别 std::vector<uint8_t>：前 24 字节是 begin/end/cap 且单调递增；i==0 是 this */
    if (i == 0 || g_push_log[slot].veclen || v <= 0x10000) continue;
    {
      uint64_t hdr[3] = {0, 0, 0};
      uint64_t n;
      if (!safe_read(hdr, args[i], sizeof(hdr))) continue;
      if (hdr[0] <= 0x10000 || hdr[0] >= hdr[1] || hdr[1] > hdr[2]) continue;
      n = hdr[1] - hdr[0];
      if (n == 0 || n > PUSH_VEC_LEN) continue;
      if (!safe_read(g_push_log[slot].vec, (void *)(uintptr_t)hdr[0], (size_t)n)) continue;
      g_push_log[slot].veclen = (unsigned short)n;
      g_push_log[slot].vecaddr = (uintptr_t)hdr[0];
    }
  }
  pthread_mutex_unlock(&g_push_lock);
}

static void push_record_post(int idx, void *a, void *b, void *c, void *d) {
  void *args[4];
  int i;
  unsigned long slot;
  args[0] = a; args[1] = b; args[2] = c; args[3] = d;
  pthread_mutex_lock(&g_push_lock);
  slot = g_push_post_n % PUSH_POST_MAX;
  g_push_post_n++;
  g_push_post[slot].seq = g_push_post_n;
  g_push_post[slot].idx = idx;
  for (i = 0; i < 4; i++) {
    uintptr_t v = (uintptr_t)args[i];
    g_push_post[slot].plen[i] = 0;
    if (v > 0x10000 && safe_read(g_push_post[slot].pdump[i], args[i], PUSH_POST_LEN))
      g_push_post[slot].plen[i] = PUSH_POST_LEN;
  }
  pthread_mutex_unlock(&g_push_lock);
}

#define DEF_PUSH_DETOUR(N)                                                    \
  static void *push_detour##N(void *a, void *b, void *c, void *d) {           \
    void *r;                                                                  \
    push_record(N, a, b, c, d);                                               \
    r = g_orig_push[N](a, b, c, d);                                           \
    push_record_post(N, a, b, c, d);                                          \
    return r;                                                                 \
  }
DEF_PUSH_DETOUR(0)
DEF_PUSH_DETOUR(1)
DEF_PUSH_DETOUR(2)
DEF_PUSH_DETOUR(3)
DEF_PUSH_DETOUR(4)
DEF_PUSH_DETOUR(5)
DEF_PUSH_DETOUR(6)
DEF_PUSH_DETOUR(7)

static void *const g_push_detours[PUSH_MAX] = {
  (void *)push_detour0, (void *)push_detour1, (void *)push_detour2, (void *)push_detour3,
  (void *)push_detour4, (void *)push_detour5, (void *)push_detour6, (void *)push_detour7
};

/* 十进制解析（不依赖 strtoul，免新 glibc 的 __isoc23_strtoul 符号） */
static unsigned long parse_dec(const char *s) {
  unsigned long v = 0;
  if (!s) return 0;
  while (*s >= '0' && *s <= '9') { v = v * 10 + (unsigned long)(*s - '0'); s++; }
  return v;
}

static uintptr_t parse_hex(const char *s) {
  uintptr_t v = 0;
  for (; *s; s++) {
    int d = (*s >= '0' && *s <= '9') ? *s - '0'
          : (*s >= 'a' && *s <= 'f') ? *s - 'a' + 10
          : (*s >= 'A' && *s <= 'F') ? *s - 'A' + 10 : -1;
    if (d < 0) break;
    v = (v << 4) | (uintptr_t)d;
  }
  return v;
}

/* 安全追加：snprintf 截断时返回想写的长度，直接累加会让 cap-off 下溢 */
static void js_app(char *buf, size_t cap, size_t *off, const char *fmt, ...) {
  va_list ap;
  int w;
  if (*off + 1 >= cap) return;
  va_start(ap, fmt);
  w = vsnprintf(buf + *off, cap - *off, fmt, ap);
  va_end(ap);
  if (w < 0) { *off = cap - 1; return; }
  if ((size_t)w >= cap - *off) { *off = cap - 1; return; }
  *off += (size_t)w;
}

static napi_value cb_inithook(napi_env env, void *info) {
  napi_value argv[2], out;
  size_t argc = 2;
  char buf[2][32] = {{0}};

  if (!N.get_cb_info || N.get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    seterr("initHook 需要 send_rva 和 recv_rva 两个十六进制字符串");
    goto out;
  }
  for (int i = 0; i < 2; i++) {
    size_t n = 0;
    if (N.get_value_string_utf8(env, argv[i], buf[i], sizeof(buf[i]), &n) != napi_ok || n == 0) {
      seterr("参数不是十六进制字符串");
      goto out;
    }
  }
  if (g_installed) { N.get_boolean(env, true, &out); return out; }

  dl_iterate_phdr(cb_phdr, NULL);
  if (!g_base) { seterr("未找到已加载的 wrapper.node"); goto out; }
  g_znwm = (void *(*)(size_t))dlsym(RTLD_DEFAULT, "_Znwm");

  {
    uintptr_t s = parse_hex(buf[0]), r = parse_hex(buf[1]);
    if (!s || !r) { seterr("RVA 解析失败"); goto out; }
    g_send_tgt = (void *)(g_base + s);
    g_recv_tgt = (void *)(g_base + r);
  }

  g_send_orig = install_jump(g_send_tgt, (void *)send_detour, 12);
  if (!g_send_orig) goto out;
  g_recv_orig = install_jump(g_recv_tgt, (void *)recv_detour, 15);
  if (!g_recv_orig) goto out;
  g_installed = 1;

out:
  N.get_boolean(env, g_installed != 0, &out);
  return out;
}

static napi_value cb_lasterror(napi_env env, void *info) {
  (void)info;
  napi_value s = NULL;
  N.create_string_utf8(env, g_err, strlen(g_err), &s);
  return s;
}

static napi_value cb_takersp(napi_env env, void *info) {
  (void)info;
  napi_value s = NULL;
  pthread_mutex_lock(&g_lock);
  if (g_caplen) {
    N.create_string_latin1(env, (const char *)g_cap, g_caplen, &s);
    g_caplen = 0;
  }
  pthread_mutex_unlock(&g_lock);
  if (!s) N.get_null(env, &s);
  return s;
}

static napi_value cb_takerecv(napi_env env, void *info) {
  (void)info;
  napi_value b = NULL;
  pthread_mutex_lock(&g_lock);
  if (g_caplen) {
    N.create_buffer_copy(env, g_caplen, g_cap, NULL, &b);
    g_caplen = 0;
  }
  pthread_mutex_unlock(&g_lock);
  if (!b) N.get_null(env, &b);
  return b;
}

/* initPushHook(rva)：挂推送处理函数。同 RVA 幂等，最多 8 个槽位 */
static napi_value cb_initpush(napi_env env, void *info) {
  napi_value ret = NULL;
  bool ok = false;
  char rvaBuf[32] = {0};
  uintptr_t rva, target;
  size_t n = 0;
  size_t argc = 1;
  napi_value argv[1];
  int slot, empty = -1, steal;
  void *tramp;

  if (N.get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    seterr("initPushHook 需要 1 个参数: rva (hex)");
    goto out;
  }
  if (N.get_value_string_utf8(env, argv[0], NULL, 0, &n) != napi_ok || n == 0 || n >= sizeof(rvaBuf)) {
    seterr("参数不是十六进制字符串");
    goto out;
  }
  N.get_value_string_utf8(env, argv[0], rvaBuf, sizeof(rvaBuf), NULL);
  rva = parse_hex(rvaBuf);
  if (!rva) { seterr("RVA 解析失败"); goto out; }

  if (!g_base) dl_iterate_phdr(cb_phdr, NULL);
  if (!g_base) { seterr("未找到已加载的 wrapper.node"); goto out; }
  target = g_base + rva;

  pthread_mutex_lock(&g_push_lock);
  for (slot = 0; slot < PUSH_MAX; slot++) {
    if (g_push_used[slot] && g_push_rva[slot] == rva) {
      pthread_mutex_unlock(&g_push_lock);
      g_err[0] = 0;
      ok = true;
      goto out;
    }
    if (!g_push_used[slot] && empty < 0) empty = slot;
  }
  if (empty < 0) {
    pthread_mutex_unlock(&g_push_lock);
    seterr("推送 hook 槽位已满（最多 8 个）");
    goto out;
  }
  slot = empty;

  steal = (int)pi_consume((const unsigned char *)target, 14);
  if (!steal) {
    pthread_mutex_unlock(&g_push_lock);
    seterr("序言校验失败：函数头不是可搬移指令");
    goto out;
  }
  tramp = install_jump((void *)target, (void *)g_push_detours[slot], (size_t)steal);
  if (!tramp) {
    pthread_mutex_unlock(&g_push_lock);
    goto out;
  }
  g_orig_push[slot] = (push_fn_t)tramp;
  g_push_rva[slot] = rva;
  g_push_used[slot] = 1;
  pthread_mutex_unlock(&g_push_lock);
  g_err[0] = 0;
  ok = true;

out:
  N.get_boolean(env, ok, &ret);
  return ret;
}

/* takePush([lastSeq]) → JSON 数组；环形缓冲按 seq 升序，增量模式返回 lastSeq 之后的记录 */
static napi_value cb_takepush(napi_env env, void *info) {
  napi_value v = NULL;
  char *json;
  size_t cap, off = 0;
  unsigned long since = 0, maxseq = 0;
  int order[PUSH_LOG_MAX], oc = 0, a, b2;

  {
    size_t argc = 1;
    napi_value argv[1];
    if (N.get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1) {
      char sbuf[24] = {0};
      size_t sn = 0;
      if (N.get_value_string_utf8(env, argv[0], NULL, 0, &sn) == napi_ok && sn > 0 && sn < sizeof(sbuf)) {
        N.get_value_string_utf8(env, argv[0], sbuf, sizeof(sbuf), NULL);
        since = parse_dec(sbuf);
      }
    }
  }

  pthread_mutex_lock(&g_push_lock);
  for (a = 0; a < PUSH_LOG_MAX; a++) {
    if (g_push_log[a].seq == 0) continue;
    if (since && g_push_log[a].seq <= since) continue;
    order[oc++] = a;
    if (g_push_log[a].seq > maxseq) maxseq = g_push_log[a].seq;
  }
  if (!since && oc > 5) {
    unsigned long lo = maxseq > 4 ? maxseq - 4 : 1;
    oc = 0;
    for (a = 0; a < PUSH_LOG_MAX; a++) {
      if (g_push_log[a].seq >= lo) order[oc++] = a;
    }
  }
  if (since && oc > 16) {
    for (a = 0; a < oc; a++)
      for (b2 = a + 1; b2 < oc; b2++)
        if (g_push_log[order[b2]].seq < g_push_log[order[a]].seq) {
          int t = order[a]; order[a] = order[b2]; order[b2] = t;
        }
    for (a = 0; a < 16; a++) order[a] = order[oc - 16 + a];
    oc = 16;
  }
  for (a = 0; a < oc; a++)
    for (b2 = a + 1; b2 < oc; b2++)
      if (g_push_log[order[b2]].seq < g_push_log[order[a]].seq) {
        int t = order[a]; order[a] = order[b2]; order[b2] = t;
      }

  cap = (size_t)oc * 6200 + 256;
  json = (char *)malloc(cap);
  if (!json) {
    pthread_mutex_unlock(&g_push_lock);
    if (N.create_string_utf8) N.create_string_utf8(env, "[]", 2, &v);
    return v;
  }
  js_app(json, cap, &off, "[");
  for (a = 0; a < oc; a++) {
    int i = order[a], k;
    js_app(json, cap, &off, "%s{\"seq\":%lu,\"i\":%d,\"a\":\"%llx\",\"b\":\"%llx\",\"c\":\"%llx\",\"d\":\"%llx\"",
      a ? "," : "",
      g_push_log[i].seq,
      g_push_log[i].idx,
      (unsigned long long)g_push_log[i].a,
      (unsigned long long)g_push_log[i].b,
      (unsigned long long)g_push_log[i].c,
      (unsigned long long)g_push_log[i].d);
    for (k = 1; k < 4; k++) {
      int j;
      if (!g_push_log[i].dlen[k]) continue;
      js_app(json, cap, &off, ",\"d%d\":\"", k);
      for (j = 0; j < g_push_log[i].dlen[k] && off + 3 < cap; j++)
        js_app(json, cap, &off, "%02x", g_push_log[i].dump[k][j]);
      js_app(json, cap, &off, "\"");
    }
    if (g_push_log[i].veclen && off + (size_t)g_push_log[i].veclen * 2 + 64 < cap) {
      int j;
      js_app(json, cap, &off, ",\"vn\":%u,\"va\":\"%llx\",\"v\":\"",
        (unsigned)g_push_log[i].veclen,
        (unsigned long long)g_push_log[i].vecaddr);
      for (j = 0; j < g_push_log[i].veclen; j++)
        js_app(json, cap, &off, "%02x", g_push_log[i].vec[j]);
      js_app(json, cap, &off, "\"");
    }
    js_app(json, cap, &off, "}");
    if (off + 6300 >= cap) break;
  }
  js_app(json, cap, &off, "]");
  pthread_mutex_unlock(&g_push_lock);
  if (N.create_string_utf8) N.create_string_utf8(env, json, off, &v);
  free(json);
  return v;
}

/* takePushPost() → 返回后快照 JSON（p1..p4） */
static napi_value cb_takepushpost(napi_env env, void *info) {
  napi_value v = NULL;
  char *json;
  size_t cap, off = 0;
  unsigned long cnt;
  int i, k;
  (void)info;

  pthread_mutex_lock(&g_push_lock);
  cnt = g_push_post_n < PUSH_POST_MAX ? g_push_post_n : PUSH_POST_MAX;
  cap = (size_t)cnt * 4400 + 256;
  json = (char *)malloc(cap);
  if (!json) {
    pthread_mutex_unlock(&g_push_lock);
    if (N.create_string_utf8) N.create_string_utf8(env, "[]", 2, &v);
    return v;
  }
  js_app(json, cap, &off, "[");
  for (i = 0; i < (int)cnt; i++) {
    js_app(json, cap, &off, "%s{\"seq\":%lu,\"i\":%d", i ? "," : "",
      g_push_post[i].seq, g_push_post[i].idx);
    for (k = 0; k < 4; k++) {
      int j;
      if (!g_push_post[i].plen[k]) continue;
      js_app(json, cap, &off, ",\"p%d\":\"", k + 1);
      for (j = 0; j < g_push_post[i].plen[k] && off + 3 < cap; j++)
        js_app(json, cap, &off, "%02x", g_push_post[i].pdump[k][j]);
      js_app(json, cap, &off, "\"");
    }
    js_app(json, cap, &off, "}");
  }
  js_app(json, cap, &off, "]");
  pthread_mutex_unlock(&g_push_lock);
  if (N.create_string_utf8) N.create_string_utf8(env, json, off, &v);
  free(json);
  return v;
}

/* readMem(addrHex, lenStr) → hex 字符串；不可读返回空串并写 lastError */
static napi_value cb_readmem(napi_env env, void *info) {
  napi_value v = NULL;
  size_t argc = 2;
  napi_value argv[2];
  char abuf[32] = {0}, lbuf[16] = {0};
  uintptr_t addr;
  size_t len, i;
  unsigned char *buf;
  char *hex;

  if (!N.get_cb_info || N.get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    seterr("readMem 需要 2 个参数: addr(hex), len");
    if (N.create_string_utf8) N.create_string_utf8(env, "", 0, &v);
    return v;
  }
  N.get_value_string_utf8(env, argv[0], abuf, sizeof(abuf), NULL);
  N.get_value_string_utf8(env, argv[1], lbuf, sizeof(lbuf), NULL);
  addr = parse_hex(abuf);
  len = (size_t)parse_dec(lbuf);
  if (!addr || !len || len > 4096) {
    seterr("参数非法: addr/len（len 上限 4096）");
    if (N.create_string_utf8) N.create_string_utf8(env, "", 0, &v);
    return v;
  }
  buf = (unsigned char *)malloc(len);
  hex = (char *)malloc(len * 2 + 1);
  if (!buf || !hex) {
    free(buf); free(hex);
    if (N.create_string_utf8) N.create_string_utf8(env, "", 0, &v);
    return v;
  }
  if (!safe_read(buf, (const void *)addr, len)) {
    seterr("地址不可读");
    free(buf); free(hex);
    if (N.create_string_utf8) N.create_string_utf8(env, "", 0, &v);
    return v;
  }
  for (i = 0; i < len; i++) {
    hex[i * 2] = "0123456789abcdef"[buf[i] >> 4];
    hex[i * 2 + 1] = "0123456789abcdef"[buf[i] & 0xF];
  }
  hex[len * 2] = 0;
  g_err[0] = 0;
  if (N.create_string_utf8) N.create_string_utf8(env, hex, len * 2, &v);
  free(buf);
  free(hex);
  return v;
}

__attribute__((visibility("default")))
napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value fn = NULL;
  if (!resolve_napi()) {
    seterr("napi 符号解析失败");
    return exports;
  }
  if (N.create_function(env, "initHook", NAPI_AUTO_LENGTH, (void *)cb_inithook, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "initHook", fn);
  if (N.create_function(env, "lastError", NAPI_AUTO_LENGTH, (void *)cb_lasterror, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "lastError", fn);
  if (N.create_function(env, "takeRsp", NAPI_AUTO_LENGTH, (void *)cb_takersp, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "takeRsp", fn);
  if (N.create_function(env, "takeRecv", NAPI_AUTO_LENGTH, (void *)cb_takerecv, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "takeRecv", fn);
  if (N.create_function(env, "initPushHook", NAPI_AUTO_LENGTH, (void *)cb_initpush, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "initPushHook", fn);
  if (N.create_function(env, "takePush", NAPI_AUTO_LENGTH, (void *)cb_takepush, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "takePush", fn);
  if (N.create_function(env, "takePushPost", NAPI_AUTO_LENGTH, (void *)cb_takepushpost, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "takePushPost", fn);
  if (N.create_function(env, "readMem", NAPI_AUTO_LENGTH, (void *)cb_readmem, NULL, &fn) == napi_ok)
    N.set_named_property(env, exports, "readMem", fn);
  return exports;
}

__attribute__((visibility("default")))
int node_api_module_get_api_version_v1(void) {
  return 8;
}
