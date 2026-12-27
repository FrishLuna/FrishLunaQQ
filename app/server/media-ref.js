/*
 * media-ref.js — 出站媒体引用物化
 * 把 base64://、data:、http(s)://、file:// 统一落成 payload 可读的本地路径。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { fetchBuffer } from './net.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.join(__dirname, '..', 'data', 'tmp', 'outbound')

export function isRemoteRef (v) {
  return /^(?:base64:\/\/|data:[^,]*;base64,|https?:\/\/|file:\/\/)/i.test(String(v ?? '').trim())
}

function sniffExt (buf) {
  if (!buf || !buf.length) return 'bin'
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  if (buf.length > 6 && buf.toString('ascii', 0, 3) === 'GIF') return 'gif'
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp'
  if (buf.length > 12 && buf.toString('ascii', 4, 8) === 'ftyp') return 'mp4'
  if (buf.length > 4 && buf.toString('ascii', 0, 5) === '#!AMR') return 'amr'
  if (buf.length > 4 && buf.toString('ascii', 0, 5) === '#!SIL') return 'silk'
  if (buf.length > 5 && buf[0] === 0x02 && buf.toString('ascii', 1, 6) === '#!SIL') return 'silk'
  if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'OggS') return 'ogg'
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'wav'
  if (buf.length > 3 && buf.toString('ascii', 0, 3) === 'ID3') return 'mp3'
  if (buf.length > 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3'
  return 'bin'
}

function writeTemp (buf) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const name = Date.now() + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.' + sniffExt(buf)
  const fp = path.join(OUT_DIR, name)
  fs.writeFileSync(fp, buf)
  return fp
}

export async function materializeMedia (ref, { label = '媒体', maxBytes = 0, timeoutMs = 60000 } = {}) {
  const raw = String(ref ?? '').trim()
  if (!raw) return { path: '', temp: false }
  if (/^file:\/\//i.test(raw)) {
    let s = raw.replace(/^file:\/\//i, '')
    try { s = decodeURIComponent(s) } catch {}
    s = s.replace(/^\/([A-Za-z]:)/, '$1')
    return { path: s, temp: false }
  }
  if (/^base64:\/\//i.test(raw) || /^data:[^,]*;base64,/i.test(raw)) {
    let b64 = raw.replace(/^base64:\/\//i, '').replace(/^data:[^,]*;base64,/i, '')
    b64 = b64.replace(/\s+/g, '')
    if (!b64) throw new Error(label + ' base64 内容为空')
    let buf
    try { buf = Buffer.from(b64, 'base64') } catch { throw new Error(label + ' base64 解码失败') }
    if (!buf || !buf.length) throw new Error(label + ' base64 解码结果为空')
    if (maxBytes && buf.length > maxBytes) throw new Error(`${label}体积超过上限（${Math.round(maxBytes / 1024 / 1024)}MB）`)
    return { path: writeTemp(buf), temp: true }
  }
  if (/^https?:\/\//i.test(raw)) {
    let buf
    try {
      buf = await fetchBuffer(raw, { timeoutMs, maxBytes })
    } catch (e) {
      const msg = (e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || String(e)
      throw new Error(`下载${label}失败：${msg}`)
    }
    if (!buf || !buf.length) throw new Error(`下载${label}失败：返回内容为空`)
    return { path: writeTemp(buf), temp: true }
  }
  return { path: raw, temp: false }
}

export function cleanupTempFiles (files) {
  for (const f of files || []) {
    try { fs.unlinkSync(f) } catch {}
  }
}
