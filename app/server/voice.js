/*
 * voice.js — 语音转码（任意音频 → QQ SILK）
 *   - 已是 silk：原样返回，时长 getDuration
 *   - wav：silk-wasm 直接编码（自动采样率）
 *   - 其它（mp3/ogg/m4a/amr/...）：ffmpeg 解码 24k 单声道 pcm → silk-wasm 编码
 *   - 无 ffmpeg 且非 wav/silk：明确报错
 * 输出文件落在 data/tmp/outbound，随出站临时文件一起清理。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as silk from './vendor/silk-wasm/index.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.join(__dirname, '..', 'data', 'tmp', 'outbound')
const SILK_RATE = 24000

export function isSilkBuf (buf) {
  try { return silk.isSilk(buf) } catch { return false }
}

function writeTemp (buf) {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const name = Date.now() + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.silk'
  const fp = path.join(OUT_DIR, name)
  fs.writeFileSync(fp, buf)
  return fp
}

function durSec (ms) {
  return Math.max(1, Math.round(Number(ms || 0) / 1000))
}

/* ffmpeg 解码为 s16le 单声道 */
function ffmpegDecode (filePath, rate) {
  return new Promise((resolve, reject) => {
    const bin = process.env.FL_FFMPEG || 'ffmpeg'
    const args = ['-v', 'error', '-i', filePath, '-f', 's16le', '-ac', '1', '-ar', String(rate), '-']
    let p
    try {
      p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      return reject(new Error('语音转码组件不可用：' + (e && e.message ? e.message : e)))
    }
    const chunks = []
    let err = ''
    p.stdout.on('data', (d) => chunks.push(d))
    p.stderr.on('data', (d) => { if (err.length < 4000) err += String(d) })
    p.on('error', (e) => {
      if (e && e.code === 'ENOENT') reject(new Error('未安装 ffmpeg，mp3/ogg/amr 等音频无法转成语音；请直接提供 silk 或 wav'))
      else reject(new Error('ffmpeg 运行失败：' + ((e && e.message) || e)))
    })
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg 解码失败：' + (err.trim().slice(0, 300) || ('exit ' + code))))
      const out = Buffer.concat(chunks)
      if (!out.length) return reject(new Error('ffmpeg 解码结果为空'))
      resolve(out)
    })
  })
}

/** 任意音频 → SILK。返回 { path, duration(秒), converted, size } */
export async function transcodeToSilk (filePath) {
  const src = String(filePath || '')
  if (!src) throw new Error('语音文件路径为空')
  let buf
  try { buf = fs.readFileSync(src) } catch { throw new Error('语音文件不存在：' + src) }
  if (!buf.length) throw new Error('语音文件是空的')

  if (isSilkBuf(buf)) {
    return { path: src, duration: durSec(silk.getDuration(buf)), converted: false, size: buf.length }
  }

  /* wav 先让 silk-wasm 自己编（不依赖 ffmpeg）；采样率不支持时退回 ffmpeg */
  if (silk.isWav(buf)) {
    try {
      const r = await silk.encode(buf, 0)
      return { path: writeTemp(Buffer.from(r.data)), duration: durSec(r.duration), converted: true, size: r.data.length }
    } catch { /* 走 ffmpeg */ }
  }

  const pcm = await ffmpegDecode(src, SILK_RATE)
  const r = await silk.encode(pcm, SILK_RATE)
  return { path: writeTemp(Buffer.from(r.data)), duration: durSec(r.duration), converted: true, size: r.data.length }
}

/** SILK → WAV（收侧：get_record format=wav/mp3） */
export async function silkToWav (silkBuf, rate = SILK_RATE) {
  const v = await silk.decode(silkBuf, rate)
  const pcm = Buffer.from(v.data)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

/** SILK 文件 → wav 临时文件（temp 由调用方清理） */
export async function silkFileToWav (filePath) {
  const buf = fs.readFileSync(filePath)
  const wav = await silkToWav(buf)
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const fp = path.join(OUT_DIR, Date.now() + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.wav')
  fs.writeFileSync(fp, wav)
  return fp
}

/** SILK → mp3（ffmpeg 编码；无 ffmpeg 时抛错） */
export function wavToMp3 (wavPath) {
  return new Promise((resolve, reject) => {
    const bin = process.env.FL_FFMPEG || 'ffmpeg'
    const out = path.join(OUT_DIR, Date.now() + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.mp3')
    fs.mkdirSync(OUT_DIR, { recursive: true })
    let err = ''
    let p
    try {
      p = spawn(bin, ['-v', 'error', '-y', '-i', wavPath, '-codec:a', 'libmp3lame', '-q:a', '5', out], { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (e) { return reject(new Error('语音转码组件不可用：' + ((e && e.message) || e))) }
    p.stderr.on('data', (d) => { if (err.length < 4000) err += String(d) })
    p.on('error', (e) => reject(new Error(e && e.code === 'ENOENT' ? '未安装 ffmpeg，无法输出 mp3' : 'ffmpeg 运行失败：' + ((e && e.message) || e))))
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg 编码 mp3 失败：' + (err.trim().slice(0, 300) || ('exit ' + code))))
      resolve(out)
    })
  })
}
