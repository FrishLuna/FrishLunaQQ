/*
 * frishluna-payload.c  —  FrishLuna 进程内载荷
 *
 * 思路：不逆 QQ 的 C++ ABI。只做一件事 —— 让 QQ 自己的 V8 线程上跑起一段 JS。
 *   DllMain -> 起线程 -> 在 napi_create_string_utf8 上装一次性 detour
 *   hook 触发时抓 napi_env -> 立刻恢复原函数 -> 注入 __fl_emit -> 执行 bridge.js
 *   bridge.js 产出的事件经队列 -> 独立线程写命名管道
 *
 * 管道：\\.\pipe\frishluna.<pid>.evt（事件上行）/ .cmd（命令下行）
 * 帧：  evt 为 uint32 小端长度 + UTF-8 JSON；cmd 为裸 JSON
 *
 * 设计边界：只借用宿主进程的 V8 线程执行 JS，不做 C++ 侧的协议实现，
 * 也不解析任何私有序列化格式；进程内 JS 桥负责与宿主自身的 JS 封装交互。
 */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

/* ---------------- N-API 最小声明（QQ.exe 导出 145 个 napi_* ） -------------- */
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value(__cdecl *napi_callback)(napi_env, napi_callback_info);
typedef int napi_status;

#define NAPI_AUTO_LENGTH ((size_t)-1)

typedef napi_status(__cdecl *p_create_string_utf8)(napi_env, const char *, size_t, napi_value *);
typedef napi_status(__cdecl *p_run_script)(napi_env, napi_value, napi_value *);
typedef napi_status(__cdecl *p_create_function)(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
typedef napi_status(__cdecl *p_get_global)(napi_env, napi_value *);
typedef napi_status(__cdecl *p_set_named_property)(napi_env, napi_value, const char *, napi_value);
typedef napi_status(__cdecl *p_get_cb_info)(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
typedef napi_status(__cdecl *p_get_value_string_utf8)(napi_env, napi_value, char *, size_t, size_t *);
typedef napi_status(__cdecl *p_unwrap)(napi_env, napi_value, void **);
typedef napi_status(__cdecl *p_create_bigint_uint64)(napi_env, uint64_t, napi_value *);
typedef napi_status(__cdecl *p_get_value_bigint_uint64)(napi_env, napi_value, uint64_t *, _Bool *);
typedef napi_status(__cdecl *p_create_array)(napi_env, napi_value *);
typedef napi_status(__cdecl *p_set_element)(napi_env, napi_value, uint32_t, napi_value);
typedef napi_status(__cdecl *p_get_value_double)(napi_env, napi_value, double *);
typedef void(__cdecl *napi_finalize_cb)(napi_env, void *, void *);
typedef napi_status(__cdecl *p_wrap)(napi_env, napi_value, void *, napi_finalize_cb, void *, void *);
typedef napi_status(__cdecl *p_remove_wrap)(napi_env, napi_value, void **);
typedef napi_status(__cdecl *p_call_function)(napi_env, napi_value, napi_value, size_t, const napi_value *, napi_value *);
typedef napi_status(__cdecl *p_get_named_property)(napi_env, napi_value, const char *, napi_value *);
typedef napi_status(__cdecl *p_get_value_uint32)(napi_env, napi_value, uint32_t *);
typedef napi_status(__cdecl *p_create_uint32)(napi_env, uint32_t, napi_value *);

static p_create_string_utf8 g_create_string;
static p_run_script         g_run_script;
static p_create_function    g_create_function;
static p_get_global         g_get_global;
static p_set_named_property g_set_named_property;
static p_get_cb_info        g_get_cb_info;
static p_get_value_string_utf8 g_get_value_string;
static p_unwrap             g_unwrap;
static p_create_bigint_uint64 g_bigint_new;
static p_get_value_bigint_uint64 g_bigint_get;
static p_create_array       g_array_new;
static p_set_element        g_set_element;
static p_get_value_double   g_num_get;
static p_wrap               g_wrap;
static p_remove_wrap        g_remove_wrap;
static p_call_function      g_call_function;
static p_get_named_property g_get_named_property;
static p_get_value_uint32   g_num_u32_get;
static p_create_uint32      g_u32_new;

/* ---------------- 全局状态 ---------------- */
#define HOOK_LEN 12
static HMODULE     g_self;
static napi_env    g_env;
static void       *g_target;
static BYTE        g_saved[HOOK_LEN];
static volatile LONG g_hook_state;   /* 0=已装未恢复 1=恢复中 2=已恢复 */
static volatile LONG g_booted;

/* 第二把钩子：napi_get_cb_info —— 任何 JS→native 调用都会经过它，
   渲染进程里根本没人调 napi_create_string_utf8，只能靠这把。
   持久 hook（trampoline）：本体每调一次 wrapper 方法都会
   进来，我们以「方法注册时的 data 指针」去重，把 this（通常是 session /
   service 实例）同步回调给 JS 的 __fl_catch —— bridge.js 据此抓本体活 session。
   热路径零开销：每个 data 只在第一次出现时回调 JS。 */
static void       *g2_target;
static BYTE        g2_saved[HOOK_LEN];
static volatile LONG g2_state;
static p_get_cb_info g2_orig;
static BYTE        g2_tramp[HOOK_LEN + 14];      /* saved 指令 + jmp 回原函数 */
static volatile LONG g2_persistent;              /* 1=持久 hook 已就位 */
static volatile LONG g2_inhook;                  /* 防重入（hook 里回调 JS） */
#define UW_MAX 128
static void       *g2_seen[UW_MAX];              /* 已回调过的 data 去重表 */
static volatile LONG g2_seen_n;

static HANDLE          g_pipe = INVALID_HANDLE_VALUE;
static CRITICAL_SECTION g_qcs;
static HANDLE          g_qevt;
static HANDLE          g_rebuild;

typedef struct qnode {
    struct qnode *next;
    char         *data;
    size_t        len;
} qnode;
static qnode *g_qhead, *g_qtail;
static int    g_qlen;
static volatile LONG g_qdrop;   /* 队列满丢弃计数；writer 直写过载告警给主机 */
#define Q_MAX 2048

/* ---------------- 调试日志（直接 Win32，不依赖 CRT 文件 API） ----------------
 * [FIX-CPU-IO] 默认关闭，只有 FL_DEBUG=1 才写盘。
 * 原因：dbg 是同步 CreateFile+WriteFile+CloseHandle，而 on_cmd 每次收到命令都会
 * 调一次 dbg("[cmd] recv ...")。面板稳态下每秒好几条 state/selfInfo，等于持续
 * 拿同步文件 IO 砸 QQ 主线程（主线程一旦被占用，点击事件就转发不到渲染进程，
 * 表现就是「窗口能点活、界面不响应」）。排查时设 FL_DEBUG=1 再开。 */
static volatile LONG g_dbg_on = -1;   /* -1 未探测 / 0 关 / 1 开 */
static int dbg_on(void) {
    LONG v = g_dbg_on;
    if (v < 0) {
        char b[16];
        DWORD n = GetEnvironmentVariableA("FL_DEBUG", b, (DWORD)sizeof(b));
        v = (n > 0 && n < sizeof(b) && b[0] != '0') ? 1 : 0;
        g_dbg_on = v;
    }
    return (int)v;
}

#include <stdarg.h>
static void dbg(const char *fmt, ...) {
    if (!dbg_on()) return;
    char path[MAX_PATH * 2];
    DWORD n = GetModuleFileNameA(g_self, path, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return;
    char *slash = strrchr(path, '\\');
    if (!slash) return;
    strcpy(slash + 1, "frishluna-debug.log");

    HANDLE h = CreateFileA(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                           NULL, OPEN_ALWAYS, 0, NULL);
    if (h == INVALID_HANDLE_VALUE) return;
    char buf[1024];
    va_list ap;
    va_start(ap, fmt);
    int len = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (len > 0) {
        DWORD w = 0;
        WriteFile(h, buf, (DWORD)len, &w, NULL);
    }
    CloseHandle(h);
}

/* ---------------- 事件队列（JS 线程只入队，绝不阻塞） ---------------- */
static void q_push(const char *data, size_t len) {
    qnode *n = (qnode *)malloc(sizeof(qnode));
    if (!n) return;
    n->data = (char *)malloc(len);
    if (!n->data) { free(n); return; }
    memcpy(n->data, data, len);
    n->len  = len;
    n->next = NULL;

    EnterCriticalSection(&g_qcs);
    if (g_qlen >= Q_MAX) {          /* 满则丢新来的，保留最早的探测结果 */
        LeaveCriticalSection(&g_qcs);
        free(n->data); free(n);
        InterlockedIncrement(&g_qdrop);
        return;
    }
    if (g_qtail) g_qtail->next = n; else g_qhead = n;
    g_qtail = n;
    g_qlen += 1;
    LeaveCriticalSection(&g_qcs);
    SetEvent(g_qevt);
}

static qnode *q_pop(void) {
    EnterCriticalSection(&g_qcs);
    qnode *n = g_qhead;
    if (n) {
        g_qhead = n->next;
        if (!g_qhead) g_qtail = NULL;
        g_qlen -= 1;
    }
    LeaveCriticalSection(&g_qcs);
    return n;
}

/* 写失败时把节点放回队头，等新客户端连上再发，事件不丢 */
static void q_push_front(qnode *n) {
    if (!n) return;
    n->next = NULL;
    EnterCriticalSection(&g_qcs);
    n->next = g_qhead;
    g_qhead = n;
    if (!g_qtail) g_qtail = n;
    g_qlen += 1;
    LeaveCriticalSection(&g_qcs);
}

static BOOL raw_write(HANDLE h, const char *data, size_t len) {
    uint32_t n32 = (uint32_t)len;
    DWORD wr = 0;
    if (!WriteFile(h, &n32, 4, &wr, NULL)) { dbg("[write] len fail err=%lu\n", GetLastError()); return FALSE; }
    if (len && !WriteFile(h, data, (DWORD)len, &wr, NULL)) { dbg("[write] body fail err=%lu\n", GetLastError()); return FALSE; }
    return TRUE;
}

/* ---------------- 管道写：4 字节长度前缀 + JSON ---------------- */
static DWORD WINAPI writer_thread(LPVOID unused) {
    (void)unused;
    dbg("[writer] start tid=%lu\n", (unsigned long)GetCurrentThreadId());
    for (;;) {
        WaitForSingleObject(g_qevt, 200);
        HANDLE h = (HANDLE)InterlockedCompareExchangePointer((PVOID volatile *)&g_pipe, NULL, NULL);
        if (h == INVALID_HANDLE_VALUE || h == NULL) continue;   /* 没客户端：保留队列，等连上再冲刷 */
        {   /* 过载告警直写管道，不入队（队列本身已满时告警也进不去） */
            LONG dropped = InterlockedExchange(&g_qdrop, 0);
            if (dropped > 0) {
                char ov[96];
                int on = snprintf(ov, sizeof(ov), "{\"evt\":\"q-overflow\",\"dropped\":%ld}", (long)dropped);
                if (on > 0 && !raw_write(h, ov, (size_t)on))
                    dbg("[writer] overflow notice write fail err=%lu\n", GetLastError());
            }
        }
        qnode *n;
        while ((n = q_pop()) != NULL) {
            if (!raw_write(h, n->data, n->len)) {
                dbg("[writer] write fail, request rebuild\n");
                InterlockedCompareExchangePointer((PVOID volatile *)&g_pipe, INVALID_HANDLE_VALUE, h);
                SetEvent(g_rebuild);
                q_push_front(n);       /* 这条没发出去，放回队头 */
                break;
            }
            free(n->data);
            free(n);
        }
    }
    return 0;
}

static void emit_json(const char *json) { q_push(json, strlen(json)); }
static void emit_kv(const char *key, const char *val, int is_str) {
    char buf[1024];
    if (is_str) snprintf(buf, sizeof(buf), "{\"evt\":\"%s\",\"v\":\"%s\"}", key, val);
    else        snprintf(buf, sizeof(buf), "{\"evt\":\"%s\",%s}", key, val);
    emit_json(buf);
}

/* ---------------- 命令队列：外部 cmd 管道 → JS 侧 __fl_poll ---------------- */
#define CMD_MAX 64
static CRITICAL_SECTION g_ccs;
static char  *g_cq[CMD_MAX];
static int    g_cqh, g_cqt;

static char *fl_strdup(const char *s) {
    size_t n = strlen(s) + 1;
    char *p = (char *)malloc(n);
    if (p) memcpy(p, s, n);
    return p;
}

static void cmd_push(const char *s) {
    EnterCriticalSection(&g_ccs);
    int next = (g_cqt + 1) % CMD_MAX;
    if (next != g_cqh) {
        g_cq[g_cqt] = fl_strdup(s);
        g_cqt = next;
    }
    LeaveCriticalSection(&g_ccs);
}

static char *cmd_pop(void) {
    char *r = NULL;
    EnterCriticalSection(&g_ccs);
    if (g_cqh != g_cqt) {
        r = g_cq[g_cqh];
        g_cq[g_cqh] = NULL;
        g_cqh = (g_cqh + 1) % CMD_MAX;
    }
    LeaveCriticalSection(&g_ccs);
    return r;
}

/* ---------------- 1C 封送层 ----------------
 * 纯函数层，不依赖本文件的日志/队列；cmd 管道里 {cmd:"kop"} 由它直接处理，
 * 结果按 evt 管道回 {evt:"kop-ok"|"kop-err", seq, ...}。
 * 详见 payload/marshal.c 头部铁律（重扫签名 / 内存预检 / 100 次闸门）。 */
#include "marshal.c"

/* ---------------- 注入给 JS 的 __fl_emit ---------------- */
static napi_value __cdecl emit_cb(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {0};
    if (!g_get_cb_info) return NULL;
    if (g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 1) return NULL;
    char buf[16384];
    size_t len = 0;
    if (g_get_value_string(env, argv[0], buf, sizeof(buf) - 1, &len) != 0) return NULL;
    buf[len] = 0;
    q_push(buf, len);
    return NULL;
}

/* ---------------- 注入给 JS 的 __fl_poll：JS 主动取命令 ---------------- */
static napi_value __cdecl poll_cb(napi_env env, napi_callback_info info) {
    (void)info;
    char *c = cmd_pop();
    if (!c) return NULL;                       /* undefined：没有待处理命令 */
    napi_value s = NULL;
    g_create_string(env, c, strlen(c), &s);
    free(c);
    return s;
}

/* ---------------- native 桥：解包 / 读内存 / 扫堆 / 跨层拷贝 ----------------
   为什么需要这层：
     QQ 9.9.36 的业务逻辑在 native 层（主进程 JS 从不调用 wrapper 的 session 方法），
     而 NodeIQQNTWrapperSession.getNTWrapperSession(name) 返回的是本线程注册过的
     缓存条目，多数情况下是未 init 的空壳（getMsgService() 为 null）。所以：
       1. __fl_unwrap(shell)      -> 拿到壳的 C++ this 指针
       2. __fl_read64(this, 0)    -> vtable 指针（同类实例共用）
       3. __fl_scan(vtable)       -> 扫私有堆里 vptr 相同的所有实例 = 全部 session
       4. __fl_graft(shell, live) -> 把活实例的内存搬进壳，壳的字段就变成活的
     之后调用仍走宿主自己的 napi 封装，不依赖任何 C++ 结构体布局。 */

static uint64_t get_u64_arg(napi_env env, napi_value v) {
    uint64_t out = 0;
    _Bool lossless = 0;
    if (g_bigint_get && g_bigint_get(env, v, &out, &lossless) == 0) return out;
    double d = 0;
    if (g_num_get && g_num_get(env, v, &d) == 0) return (uint64_t)d;   /* 也吃普通 Number */
    return 0;
}

/* __fl_unwrap(obj) -> BigInt  未包装则返回 0 */
static napi_value __cdecl unwrap_cb(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value argv[1] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 1) return NULL;
    void *p = NULL;
    if (!g_unwrap || g_unwrap(env, argv[0], &p) != 0) p = NULL;
    napi_value out = NULL;
    if (g_bigint_new && g_bigint_new(env, (uint64_t)(uintptr_t)p, &out) == 0) return out;
    return NULL;
}

/* __fl_read64(ptr, off) -> BigInt */
static napi_value __cdecl read64_cb(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 2) return NULL;
    uint64_t p = get_u64_arg(env, argv[0]);
    uint64_t off = get_u64_arg(env, argv[1]);
    uint64_t v = 0;
    if (p) v = *(uint64_t *)(uintptr_t)(p + off);
    napi_value out = NULL;
    if (g_bigint_new && g_bigint_new(env, v, &out) == 0) return out;
    return NULL;
}

/* __fl_rewrap(obj, ptr) -> 把 JS 对象的内部指针换成 ptr（不动内存，只改 napi_wrap 绑定）
   —— 等价于「让这个 JS 壳指向真正活着的 C++ 对象」，之后方法调用全部落到活对象上。 */
static napi_value __cdecl rewrap_cb(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 2) return NULL;
    uint64_t np = get_u64_arg(env, argv[1]);
    void *old = NULL;
    if (g_remove_wrap) g_remove_wrap(env, argv[0], &old);
    int st = -1;
    if (g_wrap && np) st = g_wrap(env, argv[0], (void *)(uintptr_t)np, NULL, NULL, NULL);
    dbg("[rewrap] new=%p old=%p status=%d\n", (void *)(uintptr_t)np, old, st);
    napi_value out = NULL;
    if (g_bigint_new && g_bigint_new(env, (uint64_t)(uintptr_t)old, &out) == 0) return out;
    return NULL;
}

/* __fl_write64(ptr, off, val) -> 写入并返回原值 */
static napi_value __cdecl write64_cb(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 3) return NULL;
    uint64_t p = get_u64_arg(env, argv[0]);
    uint64_t off = get_u64_arg(env, argv[1]);
    uint64_t val = get_u64_arg(env, argv[2]);
    uint64_t old = 0;
    if (p) {
        old = *(uint64_t *)(uintptr_t)(p + off);
        *(uint64_t *)(uintptr_t)(p + off) = val;
    }
    napi_value out = NULL;
    if (g_bigint_new && g_bigint_new(env, old, &out) == 0) return out;
    return NULL;
}

/* __fl_dump(ptr, n) -> 十六进制串（诊断对象布局用） */
static napi_value __cdecl dump_cb(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 2) return NULL;
    uint64_t p = get_u64_arg(env, argv[0]);
    uint64_t n = get_u64_arg(env, argv[1]);
    if (n > 2048) n = 2048;
    char buf[2048 * 2 + 16];
    size_t pos = 0;
    for (uint64_t i = 0; i < n; i++) {
        unsigned char b = p ? *(unsigned char *)(uintptr_t)(p + i) : 0;
        pos += (size_t)snprintf(buf + pos, sizeof(buf) - pos, "%02x", b);
    }
    buf[pos] = 0;
    napi_value s = NULL;
    if (g_create_string && g_create_string(env, buf, pos, &s) == 0) return s;
    return NULL;
}

/* __fl_graft(dstObj, srcPtr, n) -> 把 srcPtr 处的 n 字节搬进 dstObj 包装的 C++ 对象 */
static napi_value __cdecl graft_cb(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value argv[3] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 3) return NULL;
    void *dst = NULL;
    if (!g_unwrap || g_unwrap(env, argv[0], &dst) != 0) dst = NULL;
    uint64_t src = get_u64_arg(env, argv[1]);
    uint64_t n = get_u64_arg(env, argv[2]);
    if (n > 4096) n = 4096;
    if (dst && src && n) memcpy(dst, (void *)(uintptr_t)src, (size_t)n);
    napi_value out = NULL;
    if (g_bigint_new && g_bigint_new(env, (uint64_t)(uintptr_t)dst, &out) == 0) return out;
    return NULL;
}

/* __fl_scan(vtable [, max]) -> BigInt[]  扫私有可写堆，找 vptr == vtable 的对象起点 */
static napi_value __cdecl scan_cb(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value argv[2] = {0};
    if (!g_get_cb_info || g_get_cb_info(env, info, &argc, argv, NULL, NULL) != 0 || argc < 1) return NULL;
    uint64_t vt = get_u64_arg(env, argv[0]);
    uint64_t max = argc > 1 ? get_u64_arg(env, argv[1]) : 64;
    if (!max || max > 512) max = 64;
    napi_value arr = NULL;
    if (!g_array_new || !g_set_element || g_array_new(env, &arr) != 0) return NULL;
    if (!vt) return arr;

    uint32_t idx = 0;
    uintptr_t a = 0x10000;
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    uintptr_t hi = (uintptr_t)si.lpMaximumApplicationAddress;
    BYTE *buf = (BYTE *)malloc(0x10000);
    if (!buf) return arr;
    MEMORY_BASIC_INFORMATION mbi;
    int pages = 0;

    while (a < hi && idx < max) {
        if (VirtualQuery((LPCVOID)a, &mbi, sizeof(mbi)) == 0) break;
        uintptr_t base = (uintptr_t)mbi.BaseAddress;
        uintptr_t size = (uintptr_t)mbi.RegionSize;
        if (size == 0) { a += 0x1000; continue; }
        int ok = (mbi.State == MEM_COMMIT) && mbi.Type == MEM_PRIVATE &&
                 !(mbi.Protect & (PAGE_GUARD | PAGE_NOACCESS)) &&
                 (mbi.Protect & (PAGE_READWRITE | PAGE_EXECUTE_READWRITE | PAGE_WRITECOPY));
        if (ok && size < (256u << 20)) {
            uintptr_t off = 0;
            while (off < size && idx < max) {
                SIZE_T chunk = size - off;
                if (chunk > 0x10000) chunk = 0x10000;
                SIZE_T got = 0;
                if (ReadProcessMemory(GetCurrentProcess(), (LPCVOID)(base + off), buf, chunk, &got) && got == chunk) {
                    pages++;
                    for (SIZE_T i = 0; i + 8 <= got; i += 8) {
                        if (*(uint64_t *)(buf + i) == vt) {
                            napi_value bv = NULL;
                            if (g_bigint_new(env, (uint64_t)(base + off + i), &bv) == 0)
                                g_set_element(env, arr, idx++, bv);
                            if (idx >= max) break;
                        }
                    }
                }
                off += chunk;
            }
        }
        a = base + size;
    }
    free(buf);
    dbg("[scan] vt=%p hits=%u pages=%d\n", (void *)(uintptr_t)vt, (unsigned)idx, pages);
    return arr;
}

/* ---------------- 读 bridge.js ---------------- */
static char *read_bridge(size_t *out_len) {
    char path[MAX_PATH * 2];
    DWORD n = GetModuleFileNameA(g_self, path, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) return NULL;
    char *slash = strrchr(path, '\\');
    if (!slash) return NULL;
    strcpy(slash + 1, "bridge.js");

    HANDLE h = CreateFileA(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                           NULL, OPEN_EXISTING, 0, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        char e[512];
        snprintf(e, sizeof(e), "{\"evt\":\"error\",\"where\":\"open-bridge\",\"err\":%lu}", GetLastError());
        emit_json(e);
        return NULL;
    }
    DWORD sz = GetFileSize(h, NULL);
    if (sz == INVALID_FILE_SIZE || sz == 0) { CloseHandle(h); return NULL; }
    char *buf = (char *)malloc(sz + 1);
    if (!buf) { CloseHandle(h); return NULL; }
    DWORD rd = 0;
    if (!ReadFile(h, buf, sz, &rd, NULL)) { free(buf); CloseHandle(h); return NULL; }
    buf[rd] = 0;
    *out_len = rd;
    CloseHandle(h);
    return buf;
}

/* ---------------- 在 V8 线程上执行 bridge.js ---------------- */
static volatile LONG g_bridge_done;

static void run_bridge(napi_env env) {
    if (InterlockedExchange(&g_bridge_done, 1) != 0) return;   /* 每轮只跑一次 */
    dbg("[bridge] start\n");
    /* 桥脚本执行期间 C 钩子静默：bridge.js 顶层的 wrapper 调用也会进
       napi_get_cb_info 钩子，若此时再嵌套回调 JS（V8 还在 run_script 栈内）
       会直接把 QQ 干崩 —— 全程关闭 fire_catch。 */
    InterlockedExchange(&g2_inhook, 1);

    /* 1) 注入 __fl_emit / __fl_poll */
    napi_value fn = NULL, glob = NULL, pollfn = NULL;
    dbg("[bridge] s1: create_function __fl_emit\n");
    int st_fn = g_create_function(env, "__fl_emit", NAPI_AUTO_LENGTH, emit_cb, NULL, &fn);
    dbg("[bridge] s2: st_fn=%d\n", st_fn);
    int st_gl = g_get_global(env, &glob);
    int st_sp = (st_fn == 0 && st_gl == 0) ? g_set_named_property(env, glob, "__fl_emit", fn) : -1;
    int st_pf = g_create_function(env, "__fl_poll", NAPI_AUTO_LENGTH, poll_cb, NULL, &pollfn);
    int st_pp = (st_pf == 0 && st_gl == 0) ? g_set_named_property(env, glob, "__fl_poll", pollfn) : -1;

    dbg("[bridge] s3: before nbridge\n");
    /* native 桥：解包 / 读写内存 / 扫堆 / 跨层拷贝 */
    struct { const char *name; napi_callback cb; } nbridge[] = {
        {"__fl_unwrap",  unwrap_cb},
        {"__fl_read64",  read64_cb},
        {"__fl_write64", write64_cb},
        {"__fl_dump",    dump_cb},
        {"__fl_graft",   graft_cb},
        {"__fl_rewrap",  rewrap_cb},
        {"__fl_scan",    scan_cb},
    };
    int st_nb = 0;
    for (unsigned i = 0; i < sizeof(nbridge) / sizeof(nbridge[0]); i++) {
        napi_value f = NULL;
        if (g_create_function(env, nbridge[i].name, NAPI_AUTO_LENGTH, nbridge[i].cb, NULL, &f) == 0 && glob)
            if (g_set_named_property(env, glob, nbridge[i].name, f) == 0) st_nb += 1;
    }

    dbg("[bridge] s4: nbridge done st_nb=%d\n", st_nb);
    /* 把 dll 所在目录告诉 JS（UTF-8：先前用 ANSI 转出来中文路径会烂成 ???，reload 直接 ENOENT） */
    if (glob) {
        wchar_t wdir[MAX_PATH * 2];
        DWORD dn = GetModuleFileNameW(g_self, wdir, MAX_PATH);
        if (dn > 0 && dn < MAX_PATH) {
            wchar_t *sl = wcsrchr(wdir, L'\\');
            if (sl) *(sl + 1) = 0;
            char udir[MAX_PATH * 3];
            int un = WideCharToMultiByte(CP_UTF8, 0, wdir, -1, udir, sizeof(udir), NULL, NULL);
            if (un > 1) {
                napi_value sv = NULL;
                if (g_create_string(env, udir, (size_t)(un - 1), &sv) == 0)
                    g_set_named_property(env, glob, "__fl_dir", sv);
            }
        }
    }
    {
        char e[256];
        snprintf(e, sizeof(e),
                 "{\"evt\":\"napi-bind\",\"create_function\":%d,\"get_global\":%d,\"set_prop\":%d,\"poll\":%d}",
                 st_fn, st_gl, st_sp, st_pp);
        emit_json(e);
    }

    /* 2) 把 bridge.js 源码挂到 global，再用 setTimeout 投递 —— 绝不在 hook
       调用栈里同步执行大脚本：boot 阶段此处正压在 QQ engine 初始化的关键
       线程上，同步跑几百毫秒的 JS 会卡死启动看门狗，QQ 会静默退出。
       setTimeout(0) 让 bridge.js 交给事件循环，hook 栈立刻返回。 */
    {
        size_t jlen = 0;
        char *js = read_bridge(&jlen);
        if (!js) return;
        napi_value src = NULL, glob2 = NULL;
        if (g_create_string(env, js, jlen, &src) == 0 && g_get_global(env, &glob2) == 0 && glob2) {
            g_set_named_property(env, glob2, "__fl_bridge_src", src);
        }
        free(js);
        static const char boot_js[] =
            "(function(){try{var s=globalThis.__fl_bridge_src;delete globalThis.__fl_bridge_src;eval(s)}catch(e){try{__fl_emit(JSON.stringify({evt:'bridge-exec-err',e:String(e&&e.message||e)}))}catch(x){}}})()";
        napi_value script = NULL, result = NULL;
        if (g_create_string(env, boot_js, sizeof(boot_js) - 1, &script) != 0) {
            emit_json("{\"evt\":\"error\",\"where\":\"create-boot-string\"}");
            return;
        }
        dbg("[bridge] s5: run_script boot_js\n");
        napi_status st = g_run_script(env, script, &result);
        dbg("[bridge] s6: run_script returned %d\n", st);
        {
            char e[256];
            snprintf(e, sizeof(e), "{\"evt\":\"bridge-scheduled\",\"status\":%d}", st);
            emit_json(e);
        }
    }
    InterlockedExchange(&g2_inhook, 0);
}

/* ---------------- 一次性 detour ---------------- */
static void restore_once(void) {
    LONG prev = InterlockedCompareExchange(&g_hook_state, 1, 0);
    if (prev == 0) {
        DWORD old = 0;
        VirtualProtect(g_target, HOOK_LEN, PAGE_EXECUTE_READWRITE, &old);
        memcpy(g_target, g_saved, HOOK_LEN);
        VirtualProtect(g_target, HOOK_LEN, old, &old);
        FlushInstructionCache(GetCurrentProcess(), g_target, HOOK_LEN);
        InterlockedExchange(&g_hook_state, 2);
    } else if (prev == 1) {
        /* 别的线程正在恢复，等它写完再走原函数 */
        while (InterlockedCompareExchange(&g_hook_state, 2, 2) != 2) Sleep(0);
    }
}

static volatile DWORD g_v8_tid;

static void on_env(napi_env env) {
    if (g_env) return;
    g_env = env;
    g_v8_tid = GetCurrentThreadId();
    dbg("[hook] env captured=%p tid=%lu\n", (void *)env, (unsigned long)GetCurrentThreadId());
    emit_json("{\"evt\":\"env-captured\"}");
    run_bridge(env);                                     /* 就在 V8 线程上跑 */
}

static napi_status __cdecl hook_entry(napi_env env, const char *s, size_t len, napi_value *result) {
    restore_once();
    napi_status st = g_create_string(env, s, len, result);   /* 入口已恢复，等价原行为 */
    on_env(env);
    return st;
}

static void restore2(void) {
    /* 单发模式（trampoline 没建成时）才需要恢复；持久模式下永远不进来 */
    LONG prev = InterlockedCompareExchange(&g2_state, 1, 0);
    if (prev == 0) {
        DWORD old = 0;
        VirtualProtect(g2_target, HOOK_LEN, PAGE_EXECUTE_READWRITE, &old);
        memcpy(g2_target, g2_saved, HOOK_LEN);
        VirtualProtect(g2_target, HOOK_LEN, old, &old);
        FlushInstructionCache(GetCurrentProcess(), g2_target, HOOK_LEN);
        InterlockedExchange(&g2_state, 2);
    } else if (prev == 1) {
        while (InterlockedCompareExchange(&g2_state, 2, 2) != 2) Sleep(0);
    }
}

/* 持久捕获的 JS 回调：__fl_catch(thisValue)。必须永不抛异常（全 try-catch），
   否则会给本体留下 pending exception 直接炸掉 QQ。 */
static void fire_catch(napi_env env, napi_value this_val) {
    /* kernel 后台线程也会调 napi_get_cb_info —— 非 V8 线程回调 JS 会崩，直接跳过 */
    if (g_v8_tid && GetCurrentThreadId() != g_v8_tid) return;
    napi_value glob = NULL, fn = NULL, ret = NULL;
    if (g_get_global(env, &glob) != 0 || !glob) return;
    if (g_get_named_property(env, glob, "__fl_catch", &fn) != 0 || !fn) return;
    napi_status st = g_call_function(env, glob, fn, 1, &this_val, &ret);
    if (st != 0) {
        static volatile LONG fire_err_n;
        LONG n = InterlockedIncrement(&fire_err_n);
        if (n <= 5) dbg("[hook] __fl_catch call failed st=%d\n", st);
    }
}

static napi_status __cdecl hook_cb_info(napi_env env, napi_callback_info info, size_t *argc,
                                        napi_value *argv, napi_value *this_arg, void **data) {
    napi_status st = g2_orig(env, info, argc, argv, this_arg, data);
    if (!g2_persistent) {          /* 单发模式：抓 env 就撤 */
        restore2();
        on_env(env);
        return st;
    }
    /* [FIX-CPU-HOTPATH] 热路径必须尽快返回。
       原来这里无条件扫一遍 g2_seen（最多 128 项指针比较），而本函数是
       「任何 JS→native 调用」的必经之路，QQ 主进程每秒有几十万次 N-API 调用，
       实测让 main 进程常驻 40%~47% CPU（三个线程同入口 wrapper.node+0xd7ddcf），
       主进程被拖慢后点击事件转发不到 renderer —— 现象就是「窗口能被点活、
       但界面完全不响应」。下面两条过滤能干掉 99% 无效扫描：
         1) 非 V8 线程（kernel 后台线程）：fire_catch 内部本来就跳过，扫了白扫
         2) 去重表已满：原逻辑此时已不再 fire，扫描纯属空转 */
    if (g_v8_tid && GetCurrentThreadId() != g_v8_tid) return st;
    if (g2_seen_n >= UW_MAX) return st;
    /* 持久模式：每个新 data 只回调一次 JS，热路径就是一次数组扫描 */
    if (data && *data && this_arg && *this_arg && !g2_inhook
        && g_call_function && g_get_global && g_get_named_property) {
        void *d = *data;
        LONG n = g2_seen_n;
        int known = 0;
        for (LONG i = 0; i < n && i < UW_MAX; i++)
            if (g2_seen[i] == d) { known = 1; break; }
        if (!known && n < UW_MAX) {
            LONG slot = InterlockedCompareExchange(&g2_seen_n, n + 1, n);
            if (slot == n) {
                g2_seen[n] = d;
                InterlockedExchange(&g2_inhook, 1);
                fire_catch(env, *this_arg);
                InterlockedExchange(&g2_inhook, 0);
            }
        }
    }
    return st;
}

/* 往 target 前 12 字节写 mov rax,imm64; jmp rax */
static int install_detour(void *target, void *entry, BYTE *saved) {
    if (!target) return 0;
    memcpy(saved, target, HOOK_LEN);
    BYTE patch[HOOK_LEN];
    patch[0] = 0x48; patch[1] = 0xB8;
    *(uint64_t *)(patch + 2) = (uint64_t)(uintptr_t)entry;
    patch[10] = 0xFF; patch[11] = 0xE0;
    DWORD old = 0;
    if (!VirtualProtect(target, HOOK_LEN, PAGE_EXECUTE_READWRITE, &old)) return 0;
    memcpy(target, patch, HOOK_LEN);
    VirtualProtect(target, HOOK_LEN, old, &old);
    FlushInstructionCache(GetCurrentProcess(), target, HOOK_LEN);
    return 1;
}

/* 通过 IAT 挂钩 napi_get_cb_info：
   扫描进程内所有模块，凡是从 QQNT.dll 导入了 napi_get_cb_info 的（wrapper.node /
   qq-proton.node / ipc.node ...）全部改写其 IAT 槽位。
   只改 8 字节导入表数据，不修改任何代码字节：宿主在运行期有完整性校验，
   直接改写导出桩代码这类做法会被拦下。
   返回第一个被改写槽位的原值（多模块时全部记入 g_iat_origs）。 */
static void *g_iat_origs[8];
static int   g_iat_count;
static int   g_iat_done;

static void *iat_hook_napi(void) {
    if (g_iat_done) return g_iat_count ? g_iat_origs[0] : NULL;
    HMODULE k32 = GetModuleHandleA("kernel32.dll");
    if (!k32) return NULL;
    typedef BOOL (__stdcall *p_enum_mods)(HANDLE, HMODULE *, DWORD, LPDWORD);
    typedef DWORD (__stdcall *p_mod_name)(HANDLE, HMODULE, wchar_t *, DWORD);
    p_enum_mods enum_mods = (p_enum_mods)GetProcAddress(k32, "K32EnumProcessModules");
    p_mod_name mod_name = (p_mod_name)GetProcAddress(k32, "K32GetModuleFileNameExW");
    if (!enum_mods || !mod_name) { dbg("[hook] iat: k32 api missing"); return NULL; }
    HMODULE mods[1024];
    DWORD need = 0;
    HANDLE me = GetCurrentProcess();
    if (!enum_mods(me, mods, sizeof(mods), &need)) { dbg("[hook] iat: enum failed err=%lu", GetLastError()); return NULL; }
    int n = need / sizeof(HMODULE);
    if (n > 1024) n = 1024;
    for (int i = 0; i < n; i++) {
        wchar_t wpath[MAX_PATH * 2];
        if (!mod_name(me, mods[i], wpath, MAX_PATH * 2)) continue;
        char apath[MAX_PATH * 3];
        WideCharToMultiByte(CP_UTF8, 0, wpath, -1, apath, sizeof(apath), NULL, NULL);
        size_t plen = strlen(apath);
        /* 跳过自身和 QQNT.dll（实现方）与系统 DLL */
        if (plen < 6) continue;
        if (_stricmp(apath + plen - 9, "QQNT.dll") == 0) continue;
        if (_stricmp(apath + plen - 19, "frishluna-payload.dll") == 0) continue;
        uintptr_t base = (uintptr_t)mods[i];
        {
            /* 预检内存可读，避免 __try（clang 不支持 SEH） */
            MEMORY_BASIC_INFORMATION mbi;
            if (!VirtualQuery((LPCVOID)base, &mbi, sizeof(mbi))) continue;
            if (mbi.State != MEM_COMMIT || (mbi.Protect & PAGE_NOACCESS)) continue;
            if (mbi.RegionSize < 0x1000) continue;
            IMAGE_DOS_HEADER *dos = (IMAGE_DOS_HEADER *)base;
            if (dos->e_magic != IMAGE_DOS_SIGNATURE) continue;
            IMAGE_NT_HEADERS *nt = (IMAGE_NT_HEADERS *)(base + dos->e_lfanew);
            if (nt->Signature != IMAGE_NT_SIGNATURE) continue;
            IMAGE_DATA_DIRECTORY *impdir = &nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_IMPORT];
            if (!impdir->VirtualAddress) continue;
            IMAGE_IMPORT_DESCRIPTOR *desc = (IMAGE_IMPORT_DESCRIPTOR *)(base + impdir->VirtualAddress);
            for (; desc->Name; desc++) {
                const char *dll = (const char *)(base + desc->Name);
                if (_stricmp(dll, "QQNT.dll") != 0) continue;
                IMAGE_THUNK_DATA *int_thunk = (IMAGE_THUNK_DATA *)(base + desc->OriginalFirstThunk);
                IMAGE_THUNK_DATA *iat = (IMAGE_THUNK_DATA *)(base + desc->FirstThunk);
                for (int j = 0; int_thunk[j].u1.AddressOfData; j++) {
                    if (int_thunk[j].u1.Ordinal & IMAGE_ORDINAL_FLAG64) continue;
                    IMAGE_IMPORT_BY_NAME *nmentry =
                        (IMAGE_IMPORT_BY_NAME *)(base + int_thunk[j].u1.AddressOfData);
                    if (strcmp(nmentry->Name, "napi_get_cb_info") == 0) {
                        void **slot = (void **)&iat[j].u1.Function;
                        DWORD oldp = 0;
                        if (!VirtualProtect(slot, sizeof(void *), PAGE_READWRITE, &oldp)) continue;
                        void *orig = *slot;
                        if (orig == (void *)hook_cb_info) continue;   /* 已钩过 */
                        *slot = (void *)hook_cb_info;
                        VirtualProtect(slot, sizeof(void *), oldp, &oldp);
                        FlushInstructionCache(GetCurrentProcess(), slot, sizeof(void *));
                        if (g_iat_count < 8) g_iat_origs[g_iat_count++] = orig;
                        {
                            char tail[16];
                            size_t tl = strlen(apath);
                            for (int c = 0; c < 15 && c < (int)tl; c++) tail[c] = apath[tl - 15 + c >= 0 ? tl - 15 + c : 0];
                            tail[tl < 15 ? tl : 15] = 0;
                            dbg("[hook] #2 IAT hooked: %s orig=%p\n", tail, orig);
                        }
                        break;
                    }
                }
            }
        }
    }
    if (g_iat_count) g_iat_done = 1;   /* 一个都没钩到说明模块还没加载完，留给轮询重试 */
    dbg("[hook] #2 IAT pass done, hooked %d modules\n", g_iat_count);
    return g_iat_count ? g_iat_origs[0] : NULL;
}

static void install_hook(void) {
    /* napi 的真实实现在 QQNT.dll 里（major/wrapper/ipc.node 全部从它导入 napi_*），
       QQ.exe 上那份导出只是指向同一实现的转发；优先从 QQNT.dll 取。 */
    HMODULE qqnt = GetModuleHandleA("QQNT.dll");
    HMODULE src  = qqnt ? qqnt : GetModuleHandleA(NULL);
    dbg("[hook] source=%s base=%p\n", qqnt ? "QQNT.dll" : "QQ.exe", (void *)src);

#define RESOLVE(name) (void *)GetProcAddress(src, name)
    g_create_string      = (p_create_string_utf8)RESOLVE("napi_create_string_utf8");
    g_run_script         = (p_run_script)RESOLVE("napi_run_script");
    g_create_function    = (p_create_function)RESOLVE("napi_create_function");
    g_get_global         = (p_get_global)RESOLVE("napi_get_global");
    g_set_named_property = (p_set_named_property)RESOLVE("napi_set_named_property");
    g_get_cb_info        = (p_get_cb_info)RESOLVE("napi_get_cb_info");
    g_get_value_string   = (p_get_value_string_utf8)RESOLVE("napi_get_value_string_utf8");
    g_unwrap             = (p_unwrap)RESOLVE("napi_unwrap");
    g_bigint_new         = (p_create_bigint_uint64)RESOLVE("napi_create_bigint_uint64");
    g_bigint_get         = (p_get_value_bigint_uint64)RESOLVE("napi_get_value_bigint_uint64");
    g_array_new          = (p_create_array)RESOLVE("napi_create_array");
    g_set_element        = (p_set_element)RESOLVE("napi_set_element");
    g_num_get            = (p_get_value_double)RESOLVE("napi_get_value_double");
    g_wrap               = (p_wrap)RESOLVE("napi_wrap");
    g_remove_wrap        = (p_remove_wrap)RESOLVE("napi_remove_wrap");
    g_call_function      = (p_call_function)RESOLVE("napi_call_function");
    g_get_named_property = (p_get_named_property)RESOLVE("napi_get_named_property");
    g_num_u32_get        = (p_get_value_uint32)RESOLVE("napi_get_value_uint32");
    g_u32_new            = (p_create_uint32)RESOLVE("napi_create_uint32");
#undef RESOLVE
    if (!g_unwrap || !g_bigint_new || !g_bigint_get || !g_array_new || !g_set_element)
        dbg("[hook] native-bridge partial: unwrap=%d bgnew=%d bgget=%d arr=%d setel=%d\n",
            g_unwrap != 0, g_bigint_new != 0, g_bigint_get != 0, g_array_new != 0, g_set_element != 0);

    if (!g_create_string || !g_run_script || !g_create_function ||
        !g_get_global || !g_set_named_property || !g_get_cb_info || !g_get_value_string) {
        dbg("[hook] resolve failed cs=%d rs=%d cf=%d gg=%d sp=%d ci=%d gv=%d\n",
            g_create_string != 0, g_run_script != 0, g_create_function != 0,
            g_get_global != 0, g_set_named_property != 0, g_get_cb_info != 0,
            g_get_value_string != 0);
        char e[512];
        snprintf(e, sizeof(e),
                 "{\"evt\":\"error\",\"where\":\"resolve-napi\",\"cs\":%d,\"rs\":%d,\"cf\":%d,\"gg\":%d,\"sp\":%d,\"ci\":%d,\"gv\":%d}",
                 g_create_string != 0, g_run_script != 0, g_create_function != 0,
                 g_get_global != 0, g_set_named_property != 0, g_get_cb_info != 0,
                 g_get_value_string != 0);
        emit_json(e);
        return;
    }

    g_target = (void *)g_create_string;
    int ok1 = install_detour(g_target, (void *)hook_entry, g_saved);
    if (!ok1) {
        emit_json("{\"evt\":\"error\",\"where\":\"virtualprotect\"}");
        return;
    }
    dbg("[hook] #1 target=%p entry=%p\n", g_target, (void *)hook_entry);

    /* 第二把：napi_get_cb_info —— IAT 钩子（只改 wrapper.node 导入表 8 字节，
       不碰任何代码段，避开 QQ 的完整性扫描）。wrapper.node 还没加载时会失败，
       由外层轮询稍后重试。 */
    int ok2 = 0;
    if (g2_persistent) {
        ok2 = 1;
        dbg("[hook] #2 already persistent, skip\n");
    } else if (g_call_function && g_get_named_property && g_get_cb_info) {
        BYTE *fn = (BYTE *)g_get_cb_info;
        /* 防二次 arm：目标头两字节已是 jmp [rip+0]，说明本进程已经挂过；
           绝不能把 jmp 字节当原序言抄进 tramp（抄进去就是自跳自死循环）。 */
        if (fn[0] == 0xFF && fn[1] == 0x25) {
            dbg("[hook] #2 already detoured, skip\n");
            emit_json("{\"evt\":\"hook2-already-detoured\"}");
            return;
        }
        /* 9.9.36-53644 指纹：push r14/rsi/rdi/rbx + mov eax,1 + test rcx,rcx + je */
        static const BYTE sig[] = {0x41,0x56,0x56,0x57,0x53,0xB8,0x01,0x00,0x00,0x00,0x48,0x85,0xC9,0x74};
        if (memcmp(fn, sig, sizeof(sig)) != 0) {
            dbg("[hook] #2 impl prologue mismatch, abort\n");
            emit_json("{\"evt\":\"hook2-sig-mismatch\"}");
        } else {
            /* trampoline 必须落在可执行页：static 数组在 .data（RW），
               DEP 会把「jmp 进 tramp」判成 c0000005（docs/evidence/crash-1c-tramp.txt）。
               ⚠ 改这里之前先看 docs/evidence/ 里的 cdb 原文，别再加“优化”。 */
            static BYTE *tramp = NULL;
            if (!tramp) {
                tramp = (BYTE *)VirtualAlloc(NULL, 64, MEM_COMMIT | MEM_RESERVE,
                                             PAGE_EXECUTE_READWRITE);
                if (!tramp) {
                    dbg("[hook] #2 tramp VirtualAlloc failed\n");
                    emit_json("{\"evt\":\"hook2-tramp-alloc-fail\"}");
                }
            }
            /* 落盘自检：不是 EXECUTE 页就宁可不挂，也绝不让 QQ 崩 */
            int tramp_exec = 0;
            if (tramp) {
                MEMORY_BASIC_INFORMATION tm;
                if (VirtualQuery(tramp, &tm, sizeof(tm)))
                    tramp_exec = (tm.Protect & (PAGE_EXECUTE | PAGE_EXECUTE_READ |
                                                PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY)) ? 1 : 0;
            }
            if (!tramp_exec) {
                dbg("[hook] #2 tramp not executable, refuse to arm\n");
                emit_json("{\"evt\":\"hook2-tramp-not-exec\"}");
            } else {
            memcpy(tramp, fn, 15);
            /* je 目标从原字节算，不写死 0x65（写死会在 QQ 换版后静默跳错） */
            LONG64 je_target = (LONG64)(fn + 15 + (int8_t)fn[14]);
            LONG64 je_here   = (LONG64)(tramp + 13);
            LONG64 diff = je_target - (je_here + 2);
            tramp[13] = 0x74;
            tramp[14] = (BYTE)(diff & 0xFF);
            tramp[15] = 0xFF; tramp[16] = 0x25;
            *(uint32_t *)(tramp + 17) = 0;
            *(uint64_t *)(tramp + 21) = (uint64_t)(uintptr_t)(fn + 15);
            DWORD oldp = 0;
            BYTE det[14];
            det[0] = 0xFF; det[1] = 0x25;
            *(uint32_t *)(det + 2) = 0;
            *(uint64_t *)(det + 6) = (uint64_t)(uintptr_t)hook_cb_info;
            if (VirtualProtect(fn, 32, PAGE_EXECUTE_READWRITE, &oldp)) {
                memcpy(fn, det, 14);
                VirtualProtect(fn, 32, oldp, &oldp);
                FlushInstructionCache(GetCurrentProcess(), fn, 32);
                g2_orig = (p_get_cb_info)tramp;
                InterlockedExchange(&g2_persistent, 1);
                ok2 = 1;
                dbg("[hook] #2 impl detour armed fn=%p tramp=%p exec=%d\n", (void *)fn, (void *)tramp, tramp_exec);
            } else {
                dbg("[hook] #2 VirtualProtect failed\n");
            }
            /* 自检回执：tramp 必须是 EXECUTE 页（tools/dll-selfcheck.ps1 硬断言 exec==1） */
            {
                char sc[224];
                snprintf(sc, sizeof(sc),
                         "{\"evt\":\"hook-selfcheck\",\"tramp\":\"0x%llx\",\"vt\":\"0x%llx\",\"exec\":%d}",
                         (unsigned long long)(uintptr_t)tramp,
                         (unsigned long long)(uintptr_t)fn, tramp_exec);
                emit_json(sc);
                dbg("[hook] selfcheck tramp=%p vt=%p exec=%d\n", (void *)tramp, (void *)fn, tramp_exec);
            }
            }   /* ← 新增：闭合前面的 tramp_exec else */
        }
    }

    {
        char e[256];
        snprintf(e, sizeof(e), "{\"evt\":\"hook-installed\",\"h1\":%d,\"h2\":%d}", ok1, ok2);
        emit_json(e);
    }
}

/* ---------------- 管道：两条单向通道 ----------------
   evt = payload → 客户端（只写）；cmd = 客户端 → payload（只读）。
   单管道双工在同步模式下，"读阻塞"会让另一线程的写拿到 ERROR_PIPE_NOT_CONNECTED(233)。 */
/* Only a top-level string value of cmd participates in native routing. */
static int native_command(const char *json, size_t len) {
    size_t i = 0; int depth = 0, found = 0, result = 0;
    while (i < len) {
        char c = json[i++];
        if (c == '{' || c == '[') { depth++; continue; }
        if (c == '}' || c == ']') { depth--; continue; }
        if (c != '"') continue;
        size_t start = i; int escaped = 0;
        while (i < len && json[i] != '"') {
            if (json[i] == '\\') { escaped = 1; i++; if (i >= len) return 0; }
            i++;
        }
        if (i >= len) return 0;
        size_t end = i++;
        size_t j = i;
        while (j < len && (json[j] == ' ' || json[j] == '\t' || json[j] == '\r' || json[j] == '\n')) j++;
        if (depth != 1 || escaped || end - start != 3 || memcmp(json + start, "cmd", 3) || j >= len || json[j] != ':') continue;
        if (found++) return 0;
        j++;
        while (j < len && (json[j] == ' ' || json[j] == '\t' || json[j] == '\r' || json[j] == '\n')) j++;
        if (j >= len || json[j++] != '"') return 0;
        size_t v = j;
        while (j < len && json[j] != '"') { if (json[j] == '\\') return 0; j++; }
        if (j >= len) return 0;
        size_t n = j - v;
        if (n == 4 && !memcmp(json + v, "ping", 4)) result = 1;
        else if (n == 3 && !memcmp(json + v, "kop", 3)) result = 2;
        else if (n == 8 && !memcmp(json + v, "rebridge", 8)) result = 3;
    }
    return depth == 0 ? result : 0;
}

static void on_cmd(const char *json, DWORD len) {
    int command = native_command(json, len);
    dbg("[cmd] recv %.200s\n", json);
    if (command == 1) { emit_json("{\"evt\":\"pong\"}"); return; }
    /* 1C 封送请求：C 侧自己找实例、自己调、自己序列化，JS/host 只收发 JSON */
    if (command == 2) {
        jbuf out;
        if (jb_init(&out) == 0) {
            fl_marshal_dispatch(json, &out);
            if (!out.oom && out.s && out.n) q_push(out.s, out.n);
            else emit_json("{\"evt\":\"kop-err\",\"why\":\"oom\"}");
            jb_free(&out);
        } else {
            emit_json("{\"evt\":\"kop-err\",\"why\":\"oom\"}");
        }
        return;
    }
    if (command == 3) {
        /* 重新挂 hook，等下一次 napi 调用再执行一遍 bridge.js —— 改 JS 不用重启 QQ */
        if (InterlockedCompareExchange(&g_hook_state, 2, 2) == 2) {
            InterlockedExchange(&g_bridge_done, 0);
            g_env = NULL;
            emit_json("{\"evt\":\"rebridge-armed\"}");
            install_hook();
        } else {
            emit_json("{\"evt\":\"rebridge-busy\"}");
        }
        return;
    }
    char e[512];
    snprintf(e, sizeof(e), "{\"evt\":\"cmd-queued\",\"raw\":%.200s}", json);
    emit_json(e);
    cmd_push(json);            /* 交给常驻 JS，由 __fl_poll 取走 */
}

static DWORD WINAPI evt_server(LPVOID unused) {
    (void)unused;
    char name[160];
    snprintf(name, sizeof(name), "\\\\.\\pipe\\frishluna.%lu.evt", (unsigned long)GetCurrentProcessId());

    for (;;) {
        HANDLE h = CreateNamedPipeA(name, PIPE_ACCESS_DUPLEX,
                                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                                    PIPE_UNLIMITED_INSTANCES, 1 << 16, 1 << 16, 0, NULL);
        if (h == INVALID_HANDLE_VALUE) { dbg("[evt] create fail %lu\n", GetLastError()); Sleep(1000); continue; }

        BOOL connected = ConnectNamedPipe(h, NULL) ? TRUE : (GetLastError() == ERROR_PIPE_CONNECTED);
        dbg("[evt] h=%p connected=%d\n", (void *)h, (int)connected);
        if (!connected) { CloseHandle(h); continue; }

        InterlockedExchangePointer((PVOID volatile *)&g_pipe, h);
        {
            char hello[256];
            snprintf(hello, sizeof(hello),
                     "{\"evt\":\"hello\",\"v\":\"0.1\",\"pid\":%lu,\"arch\":\"x64\",\"pipe\":\"frishluna\"}",
                     (unsigned long)GetCurrentProcessId());
            raw_write(h, hello, strlen(hello));
            dbg("[evt] hello sent\n");
        }

        for (;;) {
            DWORD w = WaitForSingleObject(g_rebuild, 500);
            if (w == WAIT_OBJECT_0) break;                    /* writer 要求重建 */
            /* PeekNamedPipe 在客户端断开时返回 FALSE —— 比 FlushFileBuffers 可靠 */
            DWORD avail = 0;
            if (!PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL)) {
                dbg("[evt] peek fail %lu, rebuild\n", GetLastError());
                break;
            }
            if (avail > 0) {                                  /* 客户端乱发东西，读掉丢弃 */
                char junk[256];
                DWORD got = 0;
                ReadFile(h, junk, sizeof(junk), &got, NULL);
            }
        }
        InterlockedExchangePointer((PVOID volatile *)&g_pipe, INVALID_HANDLE_VALUE);
        DisconnectNamedPipe(h);
        CloseHandle(h);
        dbg("[evt] rebuilt\n");
    }
    return 0;
}

/* ---------------- 命令流累积（不依赖单次 ReadFile 边界） ----------------
 * 问题：ReadFile 一次最多读 sizeof(buf)-1，大脚本会被切成两半，JS 侧 JSON.parse 直接炸。
 * 做法：累积进动态缓冲，按 { } 配对（跳过字符串内与转义）切出完整对象再交付。
 * 上限 8MB，超了丢弃重置，防止被垃圾撑爆内存。
 */
#define CMD_STREAM_CAP (8u << 20)
static char  *g_cbuf;
static size_t g_clen, g_ccap;

static void cstream_reset(void) {
    g_clen = 0;
    if (g_cbuf && g_ccap) g_cbuf[0] = 0;
}

static int cstream_append(const char *d, size_t n) {
    if (!g_cbuf) {
        g_ccap = 1 << 16;
        g_cbuf = (char *)malloc(g_ccap);
        if (!g_cbuf) return -1;
        g_clen = 0;
    }
    if (g_clen + n + 1 > g_ccap) {
        size_t nc = g_ccap;
        while (nc < g_clen + n + 1) nc <<= 1;
        if (nc > CMD_STREAM_CAP) return -1;
        char *np = (char *)realloc(g_cbuf, nc);
        if (!np) return -1;
        g_cbuf = np;
        g_ccap = nc;
    }
    memcpy(g_cbuf + g_clen, d, n);
    g_clen += n;
    g_cbuf[g_clen] = 0;
    return 0;
}

/* 从缓冲头切一个完整 JSON 对象；返回长度，0 表示还不够 */
static size_t cstream_take(char *out, size_t outcap) {
    size_t i, start = 0, depth = 0;
    int in_str = 0, esc = 0;
    if (!g_cbuf || !g_clen) return 0;
    while (start < g_clen && g_cbuf[start] != '{') start++;
    if (start >= g_clen) { g_clen = 0; g_cbuf[0] = 0; return 0; }
    for (i = start; i < g_clen; i++) {
        char c = g_cbuf[i];
        if (in_str) {
            if (esc) esc = 0;
            else if (c == '\\') esc = 1;
            else if (c == '"') in_str = 0;
            continue;
        }
        if (c == '"') { in_str = 1; continue; }
        if (c == '{') { depth++; continue; }
        if (c == '}') {
            if (--depth) continue;
            size_t len = i - start + 1;
            if (len >= outcap) len = outcap - 1;
            memcpy(out, g_cbuf + start, len);
            out[len] = 0;
            memmove(g_cbuf, g_cbuf + i + 1, g_clen - (i + 1));
            g_clen -= (i + 1);
            g_cbuf[g_clen] = 0;
            return len;
        }
    }
    if (start > 0) {                        /* 丢掉前面的噪声 */
        memmove(g_cbuf, g_cbuf + start, g_clen - start);
        g_clen -= start;
        g_cbuf[g_clen] = 0;
    }
    return 0;
}

static DWORD WINAPI cmd_server(LPVOID unused) {
    (void)unused;
    char name[160];
    snprintf(name, sizeof(name), "\\\\.\\pipe\\frishluna.%lu.cmd", (unsigned long)GetCurrentProcessId());

    for (;;) {
        HANDLE h = CreateNamedPipeA(name, PIPE_ACCESS_DUPLEX,
                                    PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                                    PIPE_UNLIMITED_INSTANCES, 1 << 16, 1 << 16, 0, NULL);
        if (h == INVALID_HANDLE_VALUE) { Sleep(1000); continue; }
        BOOL connected = ConnectNamedPipe(h, NULL) ? TRUE : (GetLastError() == ERROR_PIPE_CONNECTED);
        if (!connected) { CloseHandle(h); continue; }
        dbg("[cmd] connected\n");
        char buf[8192];
        char *out = (char *)malloc(CMD_STREAM_CAP);
        if (!out) { CloseHandle(h); continue; }
        cstream_reset();
        for (;;) {
            DWORD got = 0;
            BOOL ok = ReadFile(h, buf, sizeof(buf), &got, NULL);
            if (!ok) { dbg("[cmd] read fail err=%lu\n", GetLastError()); break; }
            if (got == 0) { dbg("[cmd] read eof\n"); break; }
            if (cstream_append(buf, (size_t)got) != 0) { dbg("[cmd] stream overflow, reset\n"); cstream_reset(); continue; }
            size_t n;
            while ((n = cstream_take(out, CMD_STREAM_CAP)) > 0) on_cmd(out, n);
        }
        cstream_reset();
        free(out);
        dbg("[cmd] disconnected\n");
        DisconnectNamedPipe(h);
        CloseHandle(h);
    }
    return 0;
}

/* ---------------- 启动 ---------------- */
static DWORD WINAPI boot_thread(LPVOID unused) {
    (void)unused;
    dbg("=== boot pid=%lu self=%p ===\n", (unsigned long)GetCurrentProcessId(), (void *)g_self);
    CreateThread(NULL, 0, writer_thread, NULL, 0, NULL);
    CreateThread(NULL, 0, evt_server, NULL, 0, NULL);
    CreateThread(NULL, 0, cmd_server, NULL, 0, NULL);
    /* [BOOT-EARLY] 用 CreateProcess(SUSPENDED) 注入时，QQNT.dll 尚未加载，
       固定 Sleep 会装不上 hook。改成轮询等它就位，装失败也继续等（最多 60 秒），
       目的是抢在 QQ 本体 init engine 之前把 bridge 跑起来。 */
    for (int i = 0; i < 1200; i++) {
        if (!GetModuleHandleA("QQNT.dll")) { Sleep(100); continue; }
        if (!g_target) install_hook();
        else if (!g2_persistent && g_call_function && g_get_named_property) {
            /* QQNT.dll 就绪但 wrapper.node 还没加载：等它出现后补挂 IAT 钩子 */
            void *orig = iat_hook_napi();
            if (orig) {
                g2_orig = (p_get_cb_info)orig;
                InterlockedExchange(&g2_persistent, 1);
                dbg("[hook] #2 IAT hooked on retry, orig=%p\n", orig);
                emit_json("{\"evt\":\"hook-installed\",\"h1\":1,\"h2\":1,\"via\":\"iat-retry\"}");
                break;
            }
        } else if (g_target && g2_persistent) break;
        Sleep(100);
    }
    if (!g_target) dbg("[hook] give up waiting for QQNT.dll\n");
    return 0;
}

BOOL WINAPI DllMain(HMODULE mod, DWORD reason, LPVOID rsv) {
    (void)rsv;
    if (reason == DLL_PROCESS_ATTACH) {
        g_self = mod;
        DisableThreadLibraryCalls(mod);
        g_pipe = INVALID_HANDLE_VALUE;
        InitializeCriticalSection(&g_qcs);
        InitializeCriticalSection(&g_ccs);
        g_qevt    = CreateEventA(NULL, FALSE, FALSE, NULL);
        g_rebuild = CreateEventA(NULL, FALSE, FALSE, NULL);
        CreateThread(NULL, 0, boot_thread, NULL, 0, NULL);
    }
    return TRUE;
}
