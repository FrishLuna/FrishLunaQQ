/*
 * FrishLuna / app / server / net.js
 * 对外网络请求：代理解析（系统 / 不使用 / 自定义）与带代理的缓冲请求。
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { execFileSync } from 'node:child_process'
import { load } from './config.js'

export function proxyMode () {
  const cfg = load()
  const m = String(cfg.proxyMode || '').trim()
  if (m === 'system' || m === 'none' || m === 'custom') return m
  if (String(cfg.httpProxy || '').trim()) return 'custom'
  return 'system'
}

export function normalizeProxy (raw) {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (/^[a-z0-9]+=/.test(s) && s.includes(';')) {
    const parts = {}
    for (const seg of s.split(';')) {
      const i = seg.indexOf('=')
      if (i > 0) parts[seg.slice(0, i).trim().toLowerCase()] = seg.slice(i + 1).trim()
    }
    s = parts.https || parts.http || ''
  }
  if (!s) return ''
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'http://' + s
  return s
}

function systemProxy () {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 3000, windowsHide: true })
      const en = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out)
      const srv = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(out)
      if (en && parseInt(en[1], 16) && srv) {
        const p = normalizeProxy(srv[1])
        if (p) return p
      }
    } catch {}
  }
  return normalizeProxy(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy || '')
}

export function resolveProxy () {
  const mode = proxyMode()
  if (mode === 'none') return ''
  if (mode === 'custom') return normalizeProxy(load().httpProxy || '')
  return systemProxy()
}

function proxyConnect (proxy, host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    let p
    try { p = new URL(proxy) } catch { return reject(new Error('代理地址不合法')) }
    if (p.protocol !== 'http:') return reject(new Error('仅支持 http:// 代理'))
    const req = http.request({
      host: p.hostname,
      port: Number(p.port) || 80,
      method: 'CONNECT',
      path: host + ':' + port,
      headers: { Host: host + ':' + port }
    })
    const timer = setTimeout(() => req.destroy(new Error('连接代理超时')), timeoutMs)
    req.on('connect', (res, socket) => {
      clearTimeout(timer)
      if (res.statusCode !== 200) { socket.destroy(); return reject(new Error('代理 CONNECT 失败 HTTP ' + res.statusCode)) }
      resolve(socket)
    })
    req.on('error', (e) => { clearTimeout(timer); reject(e) })
    req.end()
  })
}

async function proxyRequest (proxy, targetUrl, timeoutMs, headers) {
  const u = new URL(targetUrl)
  if (u.protocol === 'http:') {
    let p
    try { p = new URL(proxy) } catch { throw new Error('代理地址不合法') }
    if (p.protocol !== 'http:') throw new Error('仅支持 http:// 代理')
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: p.hostname,
        port: Number(p.port) || 80,
        method: 'GET',
        path: targetUrl,
        headers: Object.assign({ Host: u.host, 'User-Agent': 'FrishLuna', Accept: '*/*' }, headers || {})
      }, resolve)
      req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')))
      req.on('error', reject)
      req.end()
    })
  }
  if (u.protocol !== 'https:') throw new Error('仅支持 http/https 地址')
  const host = u.hostname
  const port = Number(u.port) || 443
  const socket = await proxyConnect(proxy, host, port, timeoutMs)
  const tlsSock = tls.connect({ socket, servername: host })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TLS 握手超时')), timeoutMs)
    tlsSock.once('secureConnect', () => { clearTimeout(timer); resolve() })
    tlsSock.once('error', (e) => { clearTimeout(timer); reject(e) })
  })
  const agent = new https.Agent({ keepAlive: false })
  agent.createConnection = () => tlsSock
  return new Promise((resolve, reject) => {
    const req = https.request({
      host,
      port,
      path: u.pathname + u.search,
      method: 'GET',
      headers: Object.assign({ Host: u.host, 'User-Agent': 'FrishLuna', Accept: '*/*' }, headers || {}),
      agent
    }, resolve)
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')))
    req.on('error', (e) => { try { tlsSock.destroy() } catch {} reject(e) })
    req.end()
  })
}

async function fetchViaProxy (url, proxy, timeoutMs, headers) {
  let cur = url
  for (let i = 0; i < 6; i++) {
    const res = await proxyRequest(proxy, cur, timeoutMs, headers)
    const st = res.statusCode || 0
    if ([301, 302, 303, 307, 308].includes(st) && res.headers.location) {
      res.resume()
      cur = new URL(res.headers.location, cur).href
      continue
    }
    return res
  }
  throw new Error('重定向次数过多')
}

async function viaProxy (url, proxy, timeoutMs, maxBytes, onProgress, headers) {
  const res = await fetchViaProxy(url, proxy, timeoutMs, headers)
  const st = res.statusCode || 0
  if (st < 200 || st >= 300) { res.resume(); throw new Error('HTTP ' + st) }
  const total = Number(res.headers['content-length'] || 0)
  return await new Promise((resolve, reject) => {
    const chunks = []
    let got = 0
    res.on('data', (c) => {
      chunks.push(c)
      got += c.length
      if (maxBytes && got > maxBytes) { res.destroy(); reject(new Error('文件过大')); return }
      if (onProgress) onProgress(got, total)
    })
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', reject)
  })
}

export async function fetchBuffer (url, opt = {}) {
  const { timeoutMs = 60000, maxBytes = 0, onProgress = null, headers = null } = opt
  let loopback = false
  try { const h = new URL(url).hostname; loopback = h === 'localhost' || h === '127.0.0.1' || h === '::1' } catch {}
  const proxy = loopback ? '' : resolveProxy()
  if (proxy) return viaProxy(url, proxy, timeoutMs, maxBytes, onProgress, headers)
  const res = await fetch(url, { redirect: 'follow', headers: headers || undefined, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  const total = Number(res.headers.get('content-length') || 0)
  if (!res.body || !res.body.getReader) {
    const ab = Buffer.from(await res.arrayBuffer())
    if (maxBytes && ab.length > maxBytes) throw new Error('文件过大')
    if (onProgress) onProgress(ab.length, total)
    return ab
  }
  const reader = res.body.getReader()
  const chunks = []
  let got = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(Buffer.from(value))
    got += value.length
    if (maxBytes && got > maxBytes) throw new Error('文件过大')
    if (onProgress) onProgress(got, total)
  }
  return Buffer.concat(chunks)
}
