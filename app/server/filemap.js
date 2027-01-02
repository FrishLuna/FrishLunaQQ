/*
 * FrishLuna / app / server / filemap.js
 *
 * OneBot v12 的文件 ID 登记表。
 *
 * v12 把「文件」抽象成 file_id：upload_file 拿到 ID，之后 get_file 用它取回，
 * 消息段里的 image / voice / video / file 也都只带 file_id。QQ 这边没有这种
 * 通用句柄（图片是 URL、语音是 silk、群文件是 fileUuid），所以由本表在中间做一层
 * 「短 ID ↔ 本地副本 / 原始 URL」的映射。
 *
 * 约束：
 *   · 纯内存 LRU，重启即失效（v12 客户端拿到旧 ID 会收到「未知的 file_id」，
 *     不会静默发错文件）；
 *   · 落盘副本放在 data/tmp/upload/，按 7 天清理（每小时最多检查一次），登记表只存路径；
 *   · 不做任何网络请求，下载/落盘由调用方（onebot-server 的 upload_file）负责。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const UPLOAD_DIR = path.join(HERE, '..', 'data', 'tmp', 'upload')

/** 与 msgid 的 LRU 同量级：4000 条足够覆盖一轮对话里的媒体 */
const MAX = 4096

/** id -> { path, url, name, sha256, size, at } */
const map = new Map()

/** 上次清理上传目录的时间：上传是低频动作，没必要每次都遍历目录 */
let lastPrune = 0

/** 上传目录：调用方 mkdir + 落盘用 */
export function uploadDir () {
  return UPLOAD_DIR
}

/** 生成一个短 ID（16 位十六进制，前缀 fl_ 便于和 QQ 自己的 fileUuid 区分） */
export function newId () {
  return 'fl_' + crypto.randomBytes(8).toString('hex')
}

/** 登记一条记录：同 ID 覆盖（上传重试时不必新增条目） */
export function put (id, rec) {
  const key = String(id || '')
  if (!key || !rec || typeof rec !== 'object') return ''
  map.delete(key)
  map.set(key, {
    path: String(rec.path || ''),
    url: String(rec.url || ''),
    name: String(rec.name || ''),
    sha256: String(rec.sha256 || ''),
    size: Number(rec.size) || 0,
    at: Date.now()
  })
  /* 超上限淘汰最旧（Map 的插入顺序就是 LRU 顺序，读的时候会重新插入） */
  while (map.size > MAX) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  return key
}

/** 查一条记录；命中就刷新 LRU 位置。查不到返回 null（绝不编造路径） */
export function get (id) {
  const key = String(id || '')
  if (!key) return null
  const rec = map.get(key)
  if (!rec) return null
  map.delete(key)
  map.set(key, rec)
  return { ...rec }
}

/** 解析成 v11 消息段可用的文件引用：本地路径优先，其次原始 URL */
export function resolve (id) {
  const rec = get(id)
  if (!rec) return null
  if (rec.path) return { file: rec.path, url: rec.url, name: rec.name }
  if (rec.url) return { file: rec.url, url: rec.url, name: rec.name }
  return null
}

/**
 * 清理上传目录里超过 keepDays 天的副本。
 * 与 media-dl 的 clean_cache 各管各的目录：那边清 data/media，这边清 data/tmp/upload。
 * @returns {number} 删掉的文件数
 */
export function pruneUploads (keepDays = 7) {
  const now = Date.now()
  if (now - lastPrune < 3600000) return 0
  lastPrune = now
  let removed = 0
  try {
    for (const name of fs.readdirSync(UPLOAD_DIR)) {
      const fp = path.join(UPLOAD_DIR, name)
      try {
        const st = fs.statSync(fp)
        if (!st.isFile() || st.mtimeMs >= now - Math.max(1, keepDays) * 86400000) continue
        fs.unlinkSync(fp)
        removed++
      } catch { /* 单个文件失败不中断整批 */ }
    }
  } catch { /* 目录不存在视为没有可清的 */ }
  return removed
}

export function size () {
  return map.size
}

/** 清空（自检 / 配置重置用） */
export function reset () {
  map.clear()
}
