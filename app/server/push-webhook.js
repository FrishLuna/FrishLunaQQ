/* 事件主动推送：env 驱动的自定义 webhook。
 *
 * 与网络矩阵的 httpClients 是两套：
 *   - httpClients：OneBot 标准事件 + Authorization: Bearer
 *   - 本模块：{type, data, ts} + X-Secret，env 直接配置，不需要在面板里配连接
 *
 * 配置（环境变量，进程启动时读）：
 *   FRISH_PUSH_URL     目标地址（http/https，留空=关闭）
 *   FRISH_PUSH_SECRET  X-Secret 头（可空）
 *   FRISH_PUSH_TYPES   只推这些 type，逗号分隔（如 message,notice；留空=全部）
 *   FRISH_PUSH_HEARTBEAT=1  连 meta_event 心跳也推（默认不推，省带宽）
 *
 * 零依赖（node:http/https），串行发送 + 有限重试（3 次指数退避），
 * 队列有上限（满了丢最旧），绝不无限重试堆积。
 */

import http from 'node:http'
import https from 'node:https'
import * as bus from './bus.js'

const TIMEOUT_MS = 5000
const MAX_RETRY = 3
const MAX_QUEUE = 200

let pushUrl = ''
let pushSecret = ''
let allowTypes = null
let wantHeartbeat = false
let on = false

const queue = []
let pumping = false
const stat = { sent: 0, failed: 0, dropped: 0 }

const maskUrl = (u) => String(u || '').replace(/access_token=[^&]+/i, 'access_token=***')

function loadEnv () {
  pushUrl = String(process.env.FRISH_PUSH_URL || '').trim()
  pushSecret = String(process.env.FRISH_PUSH_SECRET || '').trim()
  const t = String(process.env.FRISH_PUSH_TYPES || '').trim()
  allowTypes = t ? new Set(t.split(',').map((s) => s.trim()).filter(Boolean)) : null
  wantHeartbeat = String(process.env.FRISH_PUSH_HEARTBEAT || '') === '1'
  on = /^https?:\/\//i.test(pushUrl)
}

loadEnv()

/** 启动时打一条明示，方便运维确认开没开 */
export function announce () {
  if (pushUrl && !on) bus.warn('push', 'FRISH_PUSH_URL 不是 http(s) 地址，已忽略')
  else if (on) bus.ok('push', '事件推送已开启 → ' + maskUrl(pushUrl) + (allowTypes ? '（仅 ' + [...allowTypes].join('/') + '）' : ''))
  return on
}

export function isOn () { return on }

/** 推一条事件。type 一般就是 OneBot 的 post_type。 */
export function push (type, data) {
  if (!on) return
  const t = String(type || 'event')
  if (allowTypes && !allowTypes.has(t)) return
  /* 心跳每 30s 一条，默认当噪音挡掉 */
  if (!wantHeartbeat && t === 'meta_event' && data && data.meta_event_type === 'heartbeat') return
  if (queue.length >= MAX_QUEUE) { queue.shift(); stat.dropped++ }
  queue.push({ t, d: data })
  pump()
}

function post (body) {
  return new Promise((resolve) => {
    let u
    try { u = new URL(pushUrl) } catch { return resolve(false) }
    const isHttps = u.protocol === 'https:'
    const mod = isHttps ? https : http
    const payload = Buffer.from(body, 'utf8')
    const headers = { 'Content-Type': 'application/json', 'Content-Length': payload.length }
    if (pushSecret) headers['X-Secret'] = pushSecret
    let req
    try {
      req = mod.request({
        hostname: u.hostname,
        port: Number(u.port) || (isHttps ? 443 : 80),
        path: (u.pathname || '/') + (u.search || ''),
        method: 'POST',
        headers,
        timeout: TIMEOUT_MS
      }, (res) => {
        res.resume()
        resolve(res.statusCode >= 200 && res.statusCode < 300)
      })
    } catch { return resolve(false) }
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => resolve(false))
    req.end(payload)
  })
}

async function pump () {
  if (pumping) return
  pumping = true
  try {
    while (queue.length) {
      const item = queue.shift()
      let body
      try { body = JSON.stringify({ type: item.t, data: item.d, ts: Date.now() }) } catch { stat.dropped++; continue }
      let ok = false
      for (let i = 0; i < MAX_RETRY; i++) {
        ok = await post(body)
        if (ok) break
        await new Promise((r) => setTimeout(r, 500 * (1 << i)))
      }
      if (ok) stat.sent++
      else stat.failed++   /* 重试用尽就丢，绝不无限重试 */
    }
  } finally {
    pumping = false
  }
  if (queue.length) pump()
}

export function status () {
  return {
    enabled: on,
    url: on ? maskUrl(pushUrl) : '',
    hasSecret: !!pushSecret,
    types: allowTypes ? [...allowTypes] : null,
    heartbeat: wantHeartbeat,
    queue: queue.length,
    sent: stat.sent,
    failed: stat.failed,
    dropped: stat.dropped
  }
}
