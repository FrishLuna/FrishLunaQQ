/*
 * FrishLuna / app / server / plugins.js
 * 插件管理：目录扫描、加载/卸载、配置、扩展路由与插件市场安装。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { ROOT, DATA_DIR, load } from './config.js'
import * as bus from './bus.js'
import * as net from './net.js'
import * as kernel from './kernel.js'
import * as obServer from './onebot-server.js'

export const PLUGINS_DIR = path.join(ROOT, 'plugins')
const STATE_FILE = path.join(DATA_DIR, 'plugins.json')
const DATA_ROOT = path.join(DATA_DIR, 'plugins')
const MAX_PLUGIN_ZIP = 20 * 1024 * 1024
const INDEX_TTL = 5 * 60 * 1000

const registry = new Map()
let state = {}
let initialized = false
let indexCache = { at: 0, data: null, source: '' }

function ensureDirs () {
  for (const d of [PLUGINS_DIR, DATA_ROOT]) {
    try { fs.mkdirSync(d, { recursive: true }) } catch {}
  }
}

function loadState () {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    state = raw && typeof raw === 'object' ? raw : {}
  } catch { state = {} }
}

function saveState () {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8')
  } catch (e) {
    bus.warn('plugin', '保存插件状态失败: ' + e.message)
  }
}

function readPkg (dir) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    if (!p || !p.name) return null
    return p
  } catch { return null }
}

function entryFile (dir, pkg) {
  const main = String((pkg && pkg.main) || 'index.mjs')
  const abs = path.join(dir, main)
  return fs.existsSync(abs) ? abs : null
}

function validId (id) {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(String(id || ''))
}

function pluginDataDir (id) {
  return path.join(DATA_ROOT, id)
}

function readConfig (id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pluginDataDir(id), 'config.json'), 'utf8')) || {}
  } catch { return {} }
}

function writeConfig (id, obj) {
  const dir = pluginDataDir(id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(obj, null, 2), 'utf8')
}

function configValues (entry) {
  const saved = readConfig(entry.id)
  const out = {}
  for (const item of entry.schema || []) {
    if (!item || !item.key) continue
    out[item.key] = item.key in saved ? saved[item.key] : item.default
  }
  for (const k of Object.keys(saved)) if (!(k in out)) out[k] = saved[k]
  return out
}

/* ---------------- 插件上下文 ---------------- */
function createContext (entry) {
  const { id, dir, pkg } = entry
  const dataPath = pluginDataDir(id)
  try { fs.mkdirSync(dataPath, { recursive: true }) } catch {}
  const log = (level, args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : (a && a.stack) ? a.stack : JSON.stringify(a))).join(' ')
    bus.log(level, 'plugin:' + id, text)
  }
  const ctx = {
    pluginName: id,
    pluginPath: dir,
    dataPath,
    configPath: path.join(dataPath, 'config.json'),
    logger: {
      debug: (...a) => log('debug', a),
      info: (...a) => log('info', a),
      warn: (...a) => log('warn', a),
      error: (...a) => log('error', a)
    },
    actions: {
      call: async (action, params) => {
        const r = await kernel.call(String(action || ''), params || {})
        if (!r || !r.ok) throw new Error((r && r.err) || '调用失败')
        const ret = r.ret
        if (typeof ret === 'string') {
          try { return JSON.parse(ret) } catch { return ret }
        }
        return ret
      }
    },
    router: {
      get: (p, fn) => entry.routes.push({ method: 'GET', path: normalizeRoute(p), fn }),
      post: (p, fn) => entry.routes.push({ method: 'POST', path: normalizeRoute(p), fn }),
      put: (p, fn) => entry.routes.push({ method: 'PUT', path: normalizeRoute(p), fn }),
      delete: (p, fn) => entry.routes.push({ method: 'DELETE', path: normalizeRoute(p), fn }),
      page: (opt) => {
        if (!opt || !opt.path) return
        entry.pages.push({
          path: String(opt.path),
          title: String(opt.title || opt.path),
          icon: String(opt.icon || ''),
          description: String(opt.description || ''),
          htmlFile: String(opt.htmlFile || '')
        })
      }
    },
    config: {
      setSchema: (items) => {
        entry.schema = normalizeSchema(items)
      },
      get: () => configValues(entry),
      set: (patch) => {
        const cur = configValues(entry)
        const next = Object.assign({}, cur, patch || {})
        writeConfig(id, next)
        return next
      }
    },
    events: {
      on: (name, fn) => {
        if (!entry.listeners[name]) entry.listeners[name] = []
        entry.listeners[name].push(fn)
      }
    },
    getPluginExports: (other) => {
      const e = registry.get(String(other))
      return e && e.loaded ? e.exports : null
    },
    webui: {
      inject: (spec) => {
        if (!spec) return
        const clean = (v) => (Array.isArray(v) ? v : (v ? [v] : []))
          .map((x) => String(x || '').replace(/^\/+/, ''))
          .filter((x) => x && !x.split('/').includes('..'))
        if (!entry.webui) entry.webui = { css: [], js: [] }
        for (const rel of clean(spec.css)) if (!entry.webui.css.includes(rel)) entry.webui.css.push(rel)
        for (const rel of clean(spec.js)) if (!entry.webui.js.includes(rel)) entry.webui.js.push(rel)
      }
    }
  }
  ctx.NapCatConfig = {
    text: (key, label, def, desc) => ({ key, label, type: 'text', default: def, description: desc }),
    number: (key, label, def, desc) => ({ key, label, type: 'number', default: def, description: desc }),
    boolean: (key, label, def, desc) => ({ key, label, type: 'boolean', default: def, description: desc }),
    select: (key, label, options, def, desc) => ({ key, label, type: 'select', options: options || [], default: def, description: desc }),
    plainText: (content) => ({ type: 'note', content: String(content || '') }),
    combine: (...items) => items.flat().filter(Boolean)
  }
  return ctx
}

function normalizeRoute (p) {
  let s = String(p || '/').split('?')[0]
  if (!s.startsWith('/')) s = '/' + s
  return s
}

function normalizeSchema (items) {
  if (!Array.isArray(items)) return []
  return items.filter(Boolean).map((it) => ({
    key: String(it.key || ''),
    label: String(it.label || it.key || ''),
    type: ['text', 'number', 'boolean', 'select', 'textarea', 'note'].includes(it.type) ? it.type : 'text',
    default: it.default,
    description: it.description ? String(it.description) : '',
    options: Array.isArray(it.options) ? it.options : [],
    reactive: !!it.reactive,
    content: it.content ? String(it.content) : ''
  })).filter((it) => it.type === 'note' || it.key)
}

/* ---------------- 加载 / 卸载 ---------------- */
async function loadEntry (entry, reason) {
  if (entry.loaded) return
  const file = entryFile(entry.dir, entry.pkg)
  if (!file) throw new Error('找不到入口文件 ' + ((entry.pkg && entry.pkg.main) || 'index.mjs'))
  const url = pathToFileURL(file).href + '?t=' + Date.now()
  const mod = await import(url)
  entry.exports = mod
  entry.routes = []
  entry.pages = []
  entry.schema = []
  entry.listeners = {}
  entry.webui = { css: [], js: [] }
  entry.ctx = createContext(entry)
  if (typeof mod.plugin_init === 'function') await mod.plugin_init(entry.ctx)
  entry.loaded = true
  entry.error = ''
  bus.ok('plugin', `已加载插件 ${entry.id}${entry.pkg.version ? ' v' + entry.pkg.version : ''}${reason ? '（' + reason + '）' : ''}`)
}

async function unloadEntry (entry) {
  if (!entry.loaded) return
  try {
    if (typeof entry.exports.plugin_cleanup === 'function') await entry.exports.plugin_cleanup(entry.ctx)
  } catch (e) {
    bus.warn('plugin', `插件 ${entry.id} 卸载清理出错: ${e.message}`)
  }
  entry.loaded = false
  entry.routes = []
  entry.pages = []
  entry.listeners = {}
  entry.webui = { css: [], js: [] }
  entry.exports = null
}

function discover () {
  ensureDirs()
  const seen = new Set()
  for (const name of fs.readdirSync(PLUGINS_DIR)) {
    const dir = path.join(PLUGINS_DIR, name)
    let st
    try { st = fs.statSync(dir) } catch { continue }
    if (!st.isDirectory()) continue
    const pkg = readPkg(dir)
    if (!pkg) continue
    const id = String(pkg.name)
    if (!validId(id)) {
      bus.warn('plugin', `跳过插件目录 ${name}：package.json 的 name 不合法`)
      continue
    }
    seen.add(id)
    let entry = registry.get(id)
    if (!entry) {
      entry = { id, dir, pkg, loaded: false, error: '', routes: [], pages: [], schema: [], listeners: {}, webui: { css: [], js: [] }, ctx: null, exports: null }
      registry.set(id, entry)
    } else {
      entry.dir = dir
      entry.pkg = pkg
    }
  }
  for (const id of Array.from(registry.keys())) {
    if (!seen.has(id)) registry.delete(id)
  }
}

function isEnabled (id) {
  return !(state[id] && state[id].enabled === false)
}

export async function init () {
  if (initialized) return
  initialized = true
  loadState()
  discover()
  for (const entry of registry.values()) {
    if (!isEnabled(entry.id)) continue
    try { await loadEntry(entry, '启动') } catch (e) {
      entry.error = String((e && e.message) || e)
      bus.error('plugin', `插件 ${entry.id} 加载失败: ${entry.error}`)
    }
  }
  obServer.events.on('event', (ev) => dispatchEvent(ev))
  kernel.events.on('message', (ev) => dispatchEvent(ev))
  kernel.events.on('notice', (ev) => dispatchEvent(ev))
}

const dispatched = new WeakSet()
async function dispatchEvent (ev) {
  if (!ev || typeof ev !== 'object') return
  if (dispatched.has(ev)) return
  dispatched.add(ev)
  for (const entry of registry.values()) {
    if (!entry.loaded || !entry.exports) continue
    const mod = entry.exports
    const isMsg = ev.post_type === 'message' || ev.post_type === 'message_sent'
    try {
      if (isMsg && typeof mod.plugin_onmessage === 'function') await mod.plugin_onmessage(entry.ctx, ev)
      if (typeof mod.plugin_onevent === 'function') await mod.plugin_onevent(entry.ctx, ev)
      const ls = entry.listeners[ev.post_type] || []
      for (const fn of ls) await fn(ev)
    } catch (e) {
      bus.error('plugin', `插件 ${entry.id} 处理事件出错: ${(e && e.message) || e}`)
    }
  }
}

/* ---------------- 对外管理接口 ---------------- */
export function list () {
  const items = []
  for (const entry of registry.values()) {
    const pkg = entry.pkg || {}
    items.push({
      id: entry.id,
      name: String(pkg.displayName || pkg.name || entry.id),
      version: String(pkg.version || '0.0.0'),
      description: String(pkg.description || ''),
      author: String(pkg.author || ''),
      homepage: String(pkg.homepage || ''),
      icon: String(pkg.icon || ''),
      enabled: isEnabled(entry.id),
      loaded: !!entry.loaded,
      error: entry.error || '',
      hasConfig: !!(entry.schema && entry.schema.length),
      schema: entry.schema || [],
      config: entry.schema && entry.schema.length ? configValues(entry) : {},
      pages: entry.pages || []
    })
  }
  items.sort((a, b) => a.id.localeCompare(b.id))
  return items
}

export async function rescan () {
  discover()
  for (const entry of registry.values()) {
    if (isEnabled(entry.id) && !entry.loaded) {
      try { await loadEntry(entry, '扫描') } catch (e) {
        entry.error = String((e && e.message) || e)
        bus.error('plugin', `插件 ${entry.id} 加载失败: ${entry.error}`)
      }
    }
  }
  return list()
}

export async function enable (id) {
  const entry = registry.get(String(id))
  if (!entry) throw new Error('插件不存在')
  state[entry.id] = Object.assign({}, state[entry.id], { enabled: true })
  saveState()
  try { await loadEntry(entry) } catch (e) {
    entry.error = String((e && e.message) || e)
    throw e
  }
  return list()
}

export async function disable (id) {
  const entry = registry.get(String(id))
  if (!entry) throw new Error('插件不存在')
  state[entry.id] = Object.assign({}, state[entry.id], { enabled: false })
  saveState()
  await unloadEntry(entry)
  return list()
}

export async function reload (id) {
  const entry = registry.get(String(id))
  if (!entry) throw new Error('插件不存在')
  await unloadEntry(entry)
  entry.pkg = readPkg(entry.dir) || entry.pkg
  if (isEnabled(entry.id)) {
    try { await loadEntry(entry, '重载') } catch (e) {
      entry.error = String((e && e.message) || e)
      throw e
    }
  }
  return list()
}

export async function uninstall (id) {
  const entry = registry.get(String(id))
  if (!entry) throw new Error('插件不存在')
  await unloadEntry(entry)
  try { fs.rmSync(entry.dir, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(pluginDataDir(entry.id), { recursive: true, force: true }) } catch {}
  registry.delete(entry.id)
  delete state[entry.id]
  saveState()
  return list()
}

export async function savePluginConfig (id, patch) {
  const entry = registry.get(String(id))
  if (!entry) throw new Error('插件不存在')
  const cur = configValues(entry)
  const next = Object.assign({}, cur)
  const keys = new Set((entry.schema || []).map((s) => s.key).filter(Boolean))
  for (const k of Object.keys(patch || {})) {
    if (keys.size && !keys.has(k)) continue
    next[k] = patch[k]
  }
  writeConfig(entry.id, next)
  if (entry.loaded && entry.exports && typeof entry.exports.plugin_on_config_change === 'function') {
    for (const k of Object.keys(patch || {})) {
      try { await entry.exports.plugin_on_config_change(entry.ctx, k, next[k], next) } catch (e) {
        bus.warn('plugin', `插件 ${entry.id} 配置变更回调出错: ${e.message}`)
      }
    }
  }
  return next
}

/* WebUI 注入资源：已启用插件声明的样式与脚本 */
export function webuiAssets () {
  const out = []
  for (const entry of registry.values()) {
    if (!entry.loaded || !isEnabled(entry.id)) continue
    const w = entry.webui || {}
    const toUrl = (rel) => `/plugin/${encodeURIComponent(entry.id)}/files/${rel.split('/').map(encodeURIComponent).join('/')}`
    const css = (w.css || []).map(toUrl)
    const js = (w.js || []).map(toUrl)
    if (css.length || js.length) out.push({ id: entry.id, css, js })
  }
  return out
}

/* 扩展 API：/api/plugins/ext/<id>/<path> */
export async function handleExt (req, res, urlPath, body) {
  const rest = urlPath.slice('/api/plugins/ext/'.length)
  const slash = rest.indexOf('/')
  const id = slash < 0 ? rest : rest.slice(0, slash)
  const sub = slash < 0 ? '/' : rest.slice(slash)
  let pid
  try { pid = decodeURIComponent(id) } catch { return { code: 400, body: { ok: false, error: '插件 ID 编码不合法' } } }
  const entry = registry.get(pid)
  if (!entry || !entry.loaded) return { code: 404, body: { ok: false, error: '插件未加载' } }
  const method = req.method || 'GET'
  const hit = (entry.routes || []).find((r) => r.method === method && r.path === sub)
  if (!hit) return { code: 404, body: { ok: false, error: '接口不存在' } }
  const u = new URL(req.url || '/', 'http://127.0.0.1')
  const reply = { code: 200, body: undefined }
  const shim = {
    status (code) { reply.code = code; return shim },
    json (obj) { reply.body = obj; return shim },
    send (obj) { reply.body = obj; return shim }
  }
  try {
    const ret = await hit.fn({
      method,
      query: Object.fromEntries(u.searchParams.entries()),
      body: body || {},
      plugin: entry.ctx
    }, shim)
    if (reply.body === undefined) reply.body = ret === undefined ? { ok: true } : ret
  } catch (e) {
    return { code: 500, body: { ok: false, error: String((e && e.message) || e) } }
  }
  return reply
}

/* 扩展页面 / 静态资源：/plugin/<id>/page/*、/plugin/<id>/files/* */
export function serveAsset (res, urlPath) {
  if (!urlPath.startsWith('/plugin/')) return false
  const bad = () => { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('bad request'); return true }
  const rest = urlPath.slice('/plugin/'.length)
  const parts = rest.split('/')
  let id
  try { id = decodeURIComponent(parts[0] || '') } catch { return bad() }
  const kind = parts[1]
  const entry = registry.get(id)
  if (!entry || !entry.loaded) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return true }
  if (kind === 'page') {
    let pagePath
    try { pagePath = decodeURIComponent(parts.slice(2).join('/')) } catch { return bad() }
    const page = (entry.pages || []).find((p) => p.path === pagePath)
    if (!page || !page.htmlFile) { res.writeHead(404); res.end('not found'); return true }
    const abs = path.join(entry.dir, page.htmlFile)
    if (path.relative(entry.dir, abs).startsWith('..')) { res.writeHead(403); res.end('forbidden'); return true }
    fs.readFile(abs, (err, data) => {
      if (err) { res.writeHead(404); return res.end('not found') }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(data)
    })
    return true
  }
  if (kind === 'files') {
    let rel
    try { rel = decodeURIComponent(parts.slice(2).join('/')) } catch { return bad() }
    const abs = path.join(entry.dir, rel)
    if (path.relative(entry.dir, abs).split(path.sep).includes('..')) { res.writeHead(403); res.end('forbidden'); return true }
    fs.readFile(abs, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found'); return true }
      const ext = path.extname(abs).toLowerCase()
      const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] || 'application/octet-stream'
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' })
      res.end(data)
    })
    return true
  }
  res.writeHead(404); res.end('not found')
  return true
}

/* ---------------- 插件市场 ---------------- */
const INDEX_URLS = () => {
  const cfg = load()
  const custom = String(cfg.pluginsMarketUrl || '').trim()
  if (custom) return [custom]
  const base = 'FrishLuna/FrishLuna-Plugins/main/index.json'
  return [
    'https://raw.githubusercontent.com/' + base,
    'https://cdn.jsdelivr.net/gh/' + base,
    'https://fastly.jsdelivr.net/gh/' + base
  ]
}

function fetchBuf (url, timeoutMs = 60000, onProgress) {
  return net.fetchBuffer(url, { timeoutMs, maxBytes: MAX_PLUGIN_ZIP * 2, onProgress })
}

export async function fetchIndex (force) {
  if (!force && indexCache.data && Date.now() - indexCache.at < INDEX_TTL) return { ok: true, data: indexCache.data, source: indexCache.source }
  const errs = []
  for (const url of INDEX_URLS()) {
    try {
      const buf = await fetchBuf(url, 15000)
      const data = JSON.parse(buf.toString('utf8'))
      if (!data || !Array.isArray(data.plugins)) throw new Error('索引格式不正确')
      indexCache = { at: Date.now(), data, source: url }
      return { ok: true, data, source: url }
    } catch (e) { errs.push(url + ' → ' + ((e && e.message) || e)) }
  }
  return { ok: false, error: '获取插件索引失败', detail: errs }
}

function unzip (buf, destDir) {
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件')
  const count = buf.readUInt16LE(eocd + 10)
  let off = buf.readUInt32LE(eocd + 16)
  let total = 0
  let files = 0
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('zip 目录损坏')
    const method = buf.readUInt16LE(off + 10)
    const compSize = buf.readUInt32LE(off + 20)
    const nameLen = buf.readUInt16LE(off + 28)
    const extraLen = buf.readUInt16LE(off + 30)
    const commentLen = buf.readUInt16LE(off + 32)
    const lhOff = buf.readUInt32LE(off + 42)
    const rawName = buf.slice(off + 46, off + 46 + nameLen).toString('utf8')
    off += 46 + nameLen + extraLen + commentLen
    if (!rawName || rawName.endsWith('/')) continue
    const name = path.posix.normalize(rawName.replace(/\\/g, '/'))
    if (name.startsWith('/') || name === '..' || name.startsWith('../') || name.includes('/../') || /^[a-zA-Z]:/.test(name)) {
      throw new Error('压缩包包含非法路径: ' + rawName)
    }
    if (lhOff + 30 > buf.length || buf.readUInt32LE(lhOff) !== 0x04034b50) throw new Error('zip 文件头损坏')
    const lNameLen = buf.readUInt16LE(lhOff + 26)
    const lExtraLen = buf.readUInt16LE(lhOff + 28)
    const start = lhOff + 30 + lNameLen + lExtraLen
    const comp = buf.slice(start, start + compSize)
    let data
    if (method === 0) data = comp
    else if (method === 8) data = zlib.inflateRawSync(comp)
    else throw new Error('不支持的压缩方式: ' + method)
    total += data.length
    files += 1
    if (total > MAX_PLUGIN_ZIP * 2) throw new Error('解压后体积过大')
    if (files > 3000) throw new Error('压缩包文件数量过多')
    const abs = path.join(destDir, name)
    if (!abs.startsWith(destDir + path.sep)) throw new Error('压缩包路径越界')
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, data)
  }
}

function copyDir (src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name)
    const d = path.join(dst, ent.name)
    if (ent.isDirectory()) copyDir(s, d)
    else if (ent.isFile()) fs.copyFileSync(s, d)
  }
}

function findPkgRoot (dir) {
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())
  if (entries.length === 1) {
    const sub = path.join(dir, entries[0].name)
    if (fs.existsSync(path.join(sub, 'package.json'))) return sub
  }
  return null
}

function emitProgress (payload) {
  bus.broadcast('plugin-install', payload)
}

export async function installFromMarket (id) {
  const targetId = String(id || '')
  if (!validId(targetId)) return { ok: false, error: '插件标识不合法' }
  const idx = await fetchIndex(false)
  if (!idx.ok) return idx
  const meta = idx.data.plugins.find((p) => String(p.id) === targetId)
  if (!meta) return { ok: false, error: '索引里没有这个插件' }
  let downloadUrl = String(meta.downloadUrl || '')
  if (!/^https?:\/\//.test(downloadUrl)) return { ok: false, error: '插件下载地址不合法' }
  downloadUrl += (downloadUrl.includes('?') ? '&' : '?') + 't=' + Date.now()
  bus.info('plugin', `开始安装插件 ${targetId}`)
  emitProgress({ id: targetId, stage: 'download', percent: 0, message: '准备下载' })
  let zipBuf
  try {
    zipBuf = await fetchBuf(downloadUrl, 120000, (got, total) => {
      const percent = total ? Math.min(95, Math.round((got / total) * 90)) : 10
      emitProgress({ id: targetId, stage: 'download', percent, message: total ? `下载中 ${Math.round(got / 1024)} / ${Math.round(total / 1024)} KB` : `已下载 ${Math.round(got / 1024)} KB` })
    })
  } catch (e) {
    emitProgress({ id: targetId, stage: 'error', percent: 0, message: '下载失败' })
    return { ok: false, error: '下载失败: ' + ((e && e.message) || e) }
  }
  if (zipBuf.length > MAX_PLUGIN_ZIP) {
    emitProgress({ id: targetId, stage: 'error', percent: 0, message: '安装包过大' })
    return { ok: false, error: '安装包过大' }
  }
  emitProgress({ id: targetId, stage: 'extract', percent: 92, message: '解压中' })
  const tmpDir = path.join(DATA_DIR, '.plugin-tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8))
  try {
    fs.mkdirSync(tmpDir, { recursive: true })
    unzip(zipBuf, tmpDir)
    const root = findPkgRoot(tmpDir)
    if (!root) throw new Error('安装包里没有 package.json')
    const pkg = readPkg(root)
    if (!pkg || !validId(pkg.name)) throw new Error('package.json 缺少合法的 name')
    if (!entryFile(root, pkg)) throw new Error('安装包里缺少入口文件')
    const finalId = String(pkg.name)
    if (finalId !== targetId) throw new Error(`安装包标识不一致（索引 ${targetId}，包内 ${finalId}）`)
    const existing = registry.get(finalId)
    if (existing) await unloadEntry(existing)
    const targetDir = path.join(PLUGINS_DIR, finalId)
    try { fs.rmSync(targetDir, { recursive: true, force: true }) } catch {}
    copyDir(root, targetDir)
    state[finalId] = { enabled: true }
    saveState()
    discover()
    const entry = registry.get(finalId)
    try {
      await loadEntry(entry, '市场安装')
    } catch (e) {
      entry.error = String((e && e.message) || e)
      bus.error('plugin', `插件 ${finalId} 安装后加载失败: ${entry.error}`)
      emitProgress({ id: finalId, stage: 'error', percent: 100, message: '已解压但加载失败' })
      return { ok: false, error: '已安装但加载失败: ' + entry.error }
    }
    bus.ok('plugin', `插件 ${finalId} 安装完成`)
    emitProgress({ id: finalId, stage: 'done', percent: 100, message: '安装完成' })
    return { ok: true, plugin: list().find((p) => p.id === finalId) }
  } catch (e) {
    emitProgress({ id: targetId, stage: 'error', percent: 0, message: '安装失败' })
    bus.error('plugin', `插件 ${targetId} 安装失败: ${(e && e.message) || e}`)
    return { ok: false, error: String((e && e.message) || e) }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}
