#!/usr/bin/env node
/**
 * macOS 注入：经 CDP 把载荷送进 QQ 主进程。
 *
 * 与 Windows/Linux 的差别：那边靠自己编的 dll/so 拿 napi_env 再跑 bridge.js；
 * macOS 直接把一段 JS eval 进主进程全局作用域，由这段 JS 自己建 unix socket、
 * 提供 __fl_emit / __fl_poll，再 eval bridge.js。因此不需要 Mach-O 编译产物，
 * Intel / Apple Silicon 通用。
 *
 * 前置条件：QQ 带调试端口启动（--inspect=9239）。正常双击启动的 QQ 没开这个口，
 * 用 injector/macos/launch.command 或面板的「启动 QQ」按钮。
 *
 * 用法：
 *   node inject.mjs --pid 1234 --dir ../../payload --port 9239
 *   node inject.mjs --port 9239 --dry-run
 */
import process from 'node:process'
import { attachPort } from '../cdp.mjs'

const DEFAULT_PORT = 9239

function parseArgs (argv) {
  const o = { port: DEFAULT_PORT, pid: 0, dir: '', dryRun: false, timeout: 30000 }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--pid') o.pid = Number(argv[++i]) || 0
    else if (a === '--dir') o.dir = String(argv[++i] || '')
    else if (a === '--port') o.port = Number(argv[++i]) || DEFAULT_PORT
    else if (a === '--timeout') o.timeout = Number(argv[++i]) || 30000
    else if (a === '--dry-run') o.dryRun = true
    else if (a === '--force') o.force = true
    else if (a === '--help' || a === '-h') o.help = true
  }
  return o
}

/**
 * 在主进程里执行的引导代码。
 * 注意：这里只能依赖标准库与原子的 JS 语法 —— 目标进程是 Electron 主进程，
 * 不是我们的 Node，eval 上下文里没有模块作用域，require 要按顺序找。
 */
export function buildBootstrap (dir, force) {
  return `(async function () {
  var DIR = ${JSON.stringify(String(dir))}
  var FORCE = ${force ? 'true' : 'false'}
  if (globalThis.__fl_shim && !FORCE) return 'already:' + globalThis.__fl_shim.dir

  /* require 的获取顺序：模块作用域 → 全局 → mainModule（Electron 老版本）→
     createRequire（Node 22 / Electron 新版把前面几条都拿掉时只剩这条） */
  var req = null, how = ''
  try { if (typeof require === 'function') { req = require; how = 'scope' } } catch (e) {}
  if (!req) { try { if (typeof globalThis.require === 'function') { req = globalThis.require; how = 'global' } } catch (e) {} }
  if (!req) {
    try {
      if (process.mainModule && typeof process.mainModule.require === 'function') {
        req = process.mainModule.require.bind(process.mainModule); how = 'mainModule'
      }
    } catch (e) {}
  }
  if (!req) {
    try {
      var m = await import('module')
      var cr = m.createRequire || (m.default && m.default.createRequire)
      if (typeof cr === 'function') { req = cr(process.execPath); how = 'createRequire' }
    } catch (e) {}
  }
  if (!req) return 'no-require: 主进程没有暴露 require（DevTools 控制台里能 require 时才可用）'

  try { globalThis.__fl_require = req } catch (e) {}
  var fs = req('fs'), net = req('net'), os = req('os'), path = req('path')
  var pid = process.pid
  var rt = process.env.FL_RUNTIME_DIR
  if (!rt) rt = path.join(process.env.TMPDIR || os.tmpdir(), 'frishluna-' + (process.getuid ? process.getuid() : 0))
  try { fs.mkdirSync(rt, { recursive: true, mode: 0o700 }) } catch (e) {}

  /* 清掉已死进程留下的 socket */
  try {
    fs.readdirSync(rt).forEach(function (n) {
      var m = /^frishluna-(\\d+)\\./.exec(n)
      if (!m) return
      var q = parseInt(m[1], 10)
      if (!q || q === pid) return
      var alive = true
      try { process.kill(q, 0) } catch (e) { alive = false }
      if (!alive) { try { fs.unlinkSync(path.join(rt, n)) } catch (e) {} }
    })
  } catch (e) {}

  var evtC = null, evtQ = [], cmdQ = []
  var EVT_MAX = 2048, CMD_MAX = 64

  function pack (buf) {
    var h = Buffer.allocUnsafe(4)
    h.writeUInt32LE(buf.length, 0)
    return Buffer.concat([h, buf])
  }
  function flush () {
    while (evtC && evtQ.length) {
      var b = evtQ.shift()
      try { evtC.write(pack(b)) } catch (e) { try { evtC.destroy() } catch (x) {} evtC = null }
    }
  }
  function emit (s) {
    if (typeof s !== 'string') s = String(s)
    if (evtQ.length >= EVT_MAX) evtQ.shift()   /* 队列满：丢最旧的，别拖住宿主线程 */
    evtQ.push(Buffer.from(s, 'utf8'))
    flush()
  }

  globalThis.__fl_emit = emit
  globalThis.__fl_poll = function () { return cmdQ.length ? cmdQ.shift() : null }
  globalThis.__fl_dir = DIR
  globalThis.__fl_shim = { dir: DIR, rt: rt, pid: pid, at: Date.now(), how: how }

  var evtSock = path.join(rt, 'frishluna-' + pid + '.evt.sock')
  var cmdSock = path.join(rt, 'frishluna-' + pid + '.cmd.sock')
  try { fs.unlinkSync(evtSock) } catch (e) {}
  try { fs.unlinkSync(cmdSock) } catch (e) {}

  /* 上行：面板连进来读事件；只留最新的一个客户端 */
  var evtSrv = net.createServer(function (c) {
    evtC = c
    c.on('data', function () {})
    c.on('error', function () { if (evtC === c) evtC = null })
    c.on('close', function () { if (evtC === c) evtC = null })
    flush()
  })
  evtSrv.on('error', function (e) {
    var m = String((e && e.message) || e)
    emit(JSON.stringify({ evt: 'error', where: 'evt-listen', err: m }))
    try { console.error('[frishluna] evt socket: ' + m) } catch (x) {}
  })
  evtSrv.listen(evtSock, function () { try { fs.chmodSync(evtSock, 0o600) } catch (e) {} })

  /* 下行：面板写命令，4 字节小端长度 + JSON，和 Linux 载荷同格式 */
  var cmdSrv = net.createServer(function (c) {
    var buf = Buffer.alloc(0)
    c.on('data', function (d) {
      buf = Buffer.concat([buf, d])
      for (;;) {
        if (buf.length < 4) break
        var n = buf.readUInt32LE(0)
        if (n === 0 || n > (16 << 20)) { buf = Buffer.alloc(0); break }
        if (buf.length < 4 + n) break
        var s = buf.slice(4, 4 + n).toString('utf8')
        buf = buf.slice(4 + n)
        if (cmdQ.length >= CMD_MAX) cmdQ.shift()
        cmdQ.push(s)
      }
    })
    c.on('error', function () {})
  })
  cmdSrv.on('error', function (e) {
    var m = String((e && e.message) || e)
    emit(JSON.stringify({ evt: 'error', where: 'cmd-listen', err: m }))
    try { console.error('[frishluna] cmd socket: ' + m) } catch (x) {}
  })
  cmdSrv.listen(cmdSock, function () { try { fs.chmodSync(cmdSock, 0o600) } catch (e) {} })

  emit(JSON.stringify({ evt: 'listen-ok', pid: pid, runtime: rt, evt: evtSock, cmd: cmdSock, via: 'cdp', req: how }))

  /* 交给 bridge.js：它会把 ops/media/inbound 等按需从 __fl_dir 读进来 */
  try {
    var js = fs.readFileSync(path.join(DIR, 'bridge.js'), 'utf8')
    ;(0, eval)(js)
  } catch (e) {
    emit(JSON.stringify({ evt: 'error', where: 'load-bridge', err: String((e && e.message) || e) }))
    return 'bridge-fail: ' + String((e && e.message) || e)
  }
  return 'ok:' + how
})()`
}

async function waitPort (port, timeoutMs) {
  const t0 = Date.now()
  let lastErr = ''
  while (Date.now() - t0 < timeoutMs) {
    try {
      return await attachPort(port)
    } catch (e) {
      lastErr = String((e && e.message) || e)
      await new Promise((r) => setTimeout(r, 700))
    }
  }
  throw new Error(`连不上 127.0.0.1:${port} 的调试端口（${lastErr}）；确认 QQ 是用 --inspect=${port} 启动的`)
}

async function main () {
  const a = parseArgs(process.argv)
  if (a.help) {
    process.stdout.write('用法: node inject.mjs --pid <pid> --dir <payload 目录> --port 9239 [--dry-run] [--force]\n')
    return 0
  }
  if (!a.dir) {
    process.stderr.write('[!!] 缺 --dir（payload 目录，里面有 bridge.js）\n')
    return 2
  }
  if (a.pid) {
    try { process.kill(a.pid, 0) } catch (e) {
      process.stderr.write(`[!!] pid ${a.pid} 不存在或没有权限（${e.code || e.message}）\n`)
      return 3
    }
  }

  let cdp
  try {
    cdp = await waitPort(a.port, a.timeout)
  } catch (e) {
    process.stderr.write('[!!] ' + String((e && e.message) || e) + '\n')
    return 4
  }

  if (a.dryRun) {
    process.stdout.write(`[ok] 调试端口 ${a.port} 可达，target=${cdp.target && (cdp.target.title || cdp.target.url || cdp.target.id)}\n`)
    cdp.close()
    return 0
  }

  let ret
  try {
    ret = await cdp.evaluate(buildBootstrap(a.dir, !!a.force))
  } catch (e) {
    process.stderr.write('[!!] 执行引导脚本失败：' + String((e && e.message) || e) + '\n')
    cdp.close()
    return 5
  }
  cdp.close()

  const s = String(ret === undefined || ret === null ? '' : ret)
  if (s.startsWith('ok:') || s.startsWith('already:')) {
    process.stdout.write('[ok] ' + (s.startsWith('already:') ? '已经注入过，跳过（' + s.slice(8) + '）' : '注入完成（require 来源 ' + s.slice(3) + '）') + '\n')
    return 0
  }
  process.stderr.write('[!!] 注入未完成：' + s + '\n')
  return 6
}

/* 直接运行时才进 main：被单测 import 时不执行 */
if (process.argv[1] && /inject\.mjs$/.test(process.argv[1])) {
  main().then((code) => process.exit(code)).catch((e) => {
    process.stderr.write('[!!] 未捕获异常：' + String((e && e.stack) || e) + '\n')
    process.exit(9)
  })
}
