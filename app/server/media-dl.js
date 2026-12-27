import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as kernel from './kernel.js'
import * as uidmap from './uidmap.js'
import { pv, pb, ps, rd, hexToBuf, cat, oidb } from './flash.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MEDIA_DIR = path.join(__dirname, '..', 'data', 'media')

const RKEY = {
  cache: new Map(),          // type -> { value, expiresAt }
  lastAttempt: 0,
  inflight: null,
  lastErr: ''
}
const SKEW = 60             // 提前 60s 视为过期
const COOLDOWN_OK = 30      // 有可用 rkey 时的刷新冷却
const COOLDOWN_EMPTY = 10   // 没有 rkey 时的积极重试
const TIMEOUT_MS = 5000

const T_PRIVATE_IMG = 10
const T_GROUP_IMG = 20
const T_FALLBACK = 2

/** clean_cache 用：删掉 MEDIA_DIR 里超过 keepDays 的下载缓存，rkey 缓存作废。
 *  只碰本目录自己的文件，不动其它任何位置。 */
export async function cleanCache (keepDays = 7) {
  let removed = 0
  let freed = 0
  const cutoff = Date.now() - Math.max(1, Number(keepDays) || 7) * 86400000
  try {
    for (const name of fs.readdirSync(MEDIA_DIR)) {
      const fp = path.join(MEDIA_DIR, name)
      try {
        const st = fs.statSync(fp)
        if (!st.isFile() || st.mtimeMs >= cutoff) continue
        freed += st.size
        fs.unlinkSync(fp)
        removed++
      } catch { /* 单个文件失败不中断整批 */ }
    }
  } catch { /* 目录不存在视为没有可清的 */ }
  RKEY.cache.clear()
  RKEY.lastAttempt = 0
  return { media_files_removed: removed, freed_bytes: freed, rkey_cache_cleared: true }
}

function findInCache (primary) {
  const now = Math.floor(Date.now() / 1000)
  const tryFind = (t) => {
    const c = RKEY.cache.get(t)
    if (!c || !c.value) return null
    if (c.expiresAt && now + SKEW >= c.expiresAt) return null
    return c.value
  }
  return tryFind(primary) ?? tryFind(T_FALLBACK)
}

function updateCache (buf) {
  const top = rd(buf)
  const f4 = top.f(4)
  if (!f4) throw new Error('rkey 响应没有 f4(downloadRkey)')
  const inner = rd(f4)
  const now = Math.floor(Date.now() / 1000)
  const out = []
  for (const raw of inner.all(1)) {
    const e = rd(raw)
    const value = e.str(1)
    const type = e.num(5)
    const ttl = e.num(2) || 3600
    const createTime = e.num(4) || now
    if (!value || !type) continue
    RKEY.cache.set(type, { value, expiresAt: createTime + ttl })
    out.push({ type, ttl, len: value.length })
  }
  if (!out.length) throw new Error('rkey 响应里一条可用 rkey 都没有')
  return out
}

async function runRefresh () {
  /* 请求体（字段号）：
     1: reqHead{ 1: common{1:requestId=1, 2:command=202}, 2: scene{101:2,102:1,200:0}, 3: client{1:2} }
     4: downloadRkey{ 1: repeated [10,20,2] } */
  try {
    /* flash.js 的 pv/pb 是原地写、不返回值，必须先建数组再逐字段写 */
    const common = []; pv(common, 1, 1); pv(common, 2, 202)
    const scene = []; pv(scene, 101, 2); pv(scene, 102, 1); pv(scene, 200, 0, true)
    const client = []; pv(client, 1, 2)
    const reqHead = []; pb(reqHead, 1, Buffer.from(common)); pb(reqHead, 2, Buffer.from(scene)); pb(reqHead, 3, Buffer.from(client))
    const dlrk = []; pv(dlrk, 1, T_PRIVATE_IMG); pv(dlrk, 1, T_GROUP_IMG); pv(dlrk, 1, T_FALLBACK)
    const body = []; pb(body, 1, Buffer.from(reqHead)); pb(body, 4, Buffer.from(dlrk))
    const buf = await oidb(0x9067, 202, Buffer.from(body), true)
    const out = updateCache(buf)
    RKEY.lastErr = ''
    return out
  } catch (e) {
    RKEY.lastErr = String(e.message || e)
    throw e
  }
}

async function ensureFresh () {
  if (!RKEY.inflight) {
    const now = Math.floor(Date.now() / 1000)
    const hasUsable = findInCache(T_GROUP_IMG) || findInCache(T_PRIVATE_IMG)
    const cooldown = hasUsable ? COOLDOWN_OK : COOLDOWN_EMPTY
    if (now - RKEY.lastAttempt < cooldown) return
    RKEY.lastAttempt = now
    RKEY.inflight = runRefresh()
      .catch(() => {})
      .finally(() => { RKEY.inflight = null })
  }
  await Promise.race([RKEY.inflight, new Promise((r) => setTimeout(r, TIMEOUT_MS))])
}

export async function rkey (force = false) {
  if (force) {
    RKEY.cache.clear()
    RKEY.lastAttempt = 0
  }
  const cached = findInCache(T_GROUP_IMG) || findInCache(T_PRIVATE_IMG)
  if (!cached) await ensureFresh()
  const got = findInCache(T_GROUP_IMG) || findInCache(T_PRIVATE_IMG)
  if (!got) throw new Error('rkey 拉不到（0x9067_202 无可用响应）')
  return got
}

export async function rkeyInfo () {
  const out = { lastErr: RKEY.lastErr || '', ntv2Err: NTV2_LAST || '' }
  for (const [t, c] of RKEY.cache) out['type' + t] = { len: c.value.length, expiresAt: c.expiresAt, left: Math.max(0, c.expiresAt - Math.floor(Date.now() / 1000)) }
  return out
}

/** 给 get_rkey 用：把缓存里的真实 rkey 值透出（10 私聊图 / 20 群图，2 兜底）。 */
export async function rkeyValues () {
  const now = Math.floor(Date.now() / 1000)
  const pick = (t) => {
    const c = RKEY.cache.get(t)
    if (!c || !c.value) return ''
    if (c.expiresAt && now + SKEW >= c.expiresAt) return ''
    return c.value
  }
  const priv = pick(T_PRIVATE_IMG) || pick(T_FALLBACK)
  const grp = pick(T_GROUP_IMG) || pick(T_FALLBACK)
  const rkey = grp || priv
  if (!rkey) await ensureFresh()
  const priv2 = priv || pick(T_PRIVATE_IMG) || pick(T_FALLBACK)
  const grp2 = grp || pick(T_GROUP_IMG) || pick(T_FALLBACK)
  /* 只统计未过期条目：cache 里残留的过期项会把 expires_at 拉到过去，误导调用方 */
  const live = [...RKEY.cache.values()].filter((c) => c.expiresAt && c.expiresAt > now + SKEW)
  const exp = live.length ? Math.min(...live.map((c) => c.expiresAt)) : 0
  return {
    rkey: grp2 || priv2,
    rkey_private: priv2,
    rkey_group: grp2,
    expires_at: exp || 0
  }
}

const APPID_TYPE = { 1406: T_PRIVATE_IMG, 1407: T_GROUP_IMG }

function stripPrefix (rkey) {
  for (const p of ['&rkey=', '?rkey=']) if (rkey.startsWith(p)) return rkey.slice(p.length)
  return rkey
}

/* 只认 QQ 自己的媒体域名：解析 hostname 再判断，不能靠字符串含 /download 就加凭据，
   否则下载任意站点文件时会把媒体 rkey 一起送出去 */
const RKEY_HOST = /(^|\.)(nt\.qq\.com\.cn|qpic\.cn)$/i

/** 是否 QQ 自己的媒体域名（能否携带/刷新 rkey 只看这个） */
function isQQMediaHost (url) {
  let u
  try { u = new URL(url) } catch { return false }
  if (u.protocol !== 'https:') return false
  const host = u.hostname.toLowerCase()
  if (!RKEY_HOST.test(host)) return false
  if (/^gchat\.qpic\.cn$/i.test(host)) return false   /* 图片直链本身不带 rkey */
  return true
}

/** 是否还需要补签名；已带 rkey 的返 false，过期刷新要用 isQQMediaHost 判断 */
function urlNeedsRkey (url) {
  if (!url || url.includes('rkey=')) return false
  return isQQMediaHost(url)
}

function primaryTypeFor (url, kind, isGroup) {
  const m = url && url.match(/[?&]appid=(\d+)/)
  if (m && APPID_TYPE[m[1]]) return APPID_TYPE[m[1]]
  if (kind === 'video') return isGroup ? 22 : 12
  if (kind === 'record') return isGroup ? 24 : 14
  return isGroup ? T_GROUP_IMG : T_PRIVATE_IMG
}

/** 签名一条媒体 URL。kind: image|video|record；isGroup 决定默认 rkey 类型。 */
export async function signUrl (rawUrl, { kind = 'image', isGroup = true } = {}) {
  let url = String(rawUrl || '')
  if (!url) throw new Error('URL 为空')
  if (url.startsWith('/')) url = 'https://multimedia.nt.qq.com.cn' + url
  if (!urlNeedsRkey(url)) return url
  let rkeyVal = findInCache(primaryTypeFor(url, kind, isGroup))
  if (!rkeyVal) {
    await ensureFresh()
    rkeyVal = findInCache(primaryTypeFor(url, kind, isGroup))
  }
  if (!rkeyVal) return url   /* 签不了就给裸链，让调用方拿到 CDN 明确报错 */
  const sep = url.includes('?') ? '&rkey=' : '?rkey='
  return url + sep + encodeURIComponent(stripPrefix(rkeyVal))
}

function extOf (url, fallback) {
  const m = String(url || '').match(/\.(jpe?g|png|gif|webp|bmp|mp4|amr|silk|slk|mp3|sil|wav)(?:[?&]|$)/i)
  return m ? m[1].toLowerCase() : fallback
}

/* 魔数嗅探：URL 没带扩展名时从文件头认类型 */
function sniffExt (buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'jpg'
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50) return 'png'
  if (buf.length > 6 && buf.toString('ascii', 0, 3) === 'GIF') return 'gif'
  if (buf.length > 12 && buf.toString('ascii', 4, 8) === 'ftyp') return 'mp4'
  if (buf.length > 4 && buf.toString('ascii', 0, 5) === '#!AMR') return 'amr'
  if (buf.length > 4 && buf.toString('ascii', 0, 5) === '#!SIL') return 'sil'
  if (buf.length > 5 && buf[0] === 0x02 && buf.toString('ascii', 1, 6) === '#!SIL') return 'sil'
  return ''
}

/* 从扩展名/URL 推断媒体种类：rkey 类型跟种类走，猜错就刷新也救不回来
   （视频用图片 rkey → 恒 403）。kind 参数优先，其次显式 ext，最后 URL 后缀。 */
function kindOf (url, ext) {
  const e = String(ext || extOf(url, '') || '').toLowerCase()
  if (e === 'mp4') return 'video'
  if (e === 'amr' || e === 'silk' || e === 'slk' || e === 'sil' || e === 'mp3' || e === 'wav') return 'record'
  return 'image'
}

/** 下载到本地。url 已签名或无需签名；name 可选（缺省按内容 md5 命名）。
 *  kind 只在 rkey 失效重签时用到，调用方知道类型就传，省得瞎猜。 */
export async function downloadTo (signedUrl, { name, ext, kind, isGroup = true } = {}) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true })
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    let res
    try {
      res = await fetch(signedUrl, { signal: AbortSignal.timeout(60000) })
    } catch (e) {
      lastErr = new Error('HTTP 请求失败：' + (e.message || e))
      continue
    }
    /* invalid rkey → 强刷一次重签（自愈逻辑） */
    /* 只有 QQ 媒体域名才可能是 rkey 失效：普通 HTTP 的 403/404 要保留原始状态码，
       别用「rkey 拉不到」把真实错误盖掉 */
    if (!res.ok && attempt === 0) {
      const text = await res.text().catch(() => '')
      const mayBeRkey = isQQMediaHost(signedUrl) &&
        (res.status === 403 || res.status === 404 || /invalid rkey|retcode.*-5503010/i.test(text))
      if (mayBeRkey) {
        try {
          await rkey(true)
          signedUrl = await signUrl(signedUrl.split('&rkey=')[0].split('?rkey=')[0], { kind: kind || kindOf(signedUrl, ext), isGroup })
        } catch (e) {
          throw new Error(`HTTP ${res.status}（刷新媒体凭据也失败：${e && e.message ? e.message : e}）`)
        }
        continue
      }
      throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`)
    }
    if (!res.ok) throw new Error(`CDN HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length) throw new Error('CDN 返回空 body')
    const ext2 = ext || extOf(signedUrl, '') || sniffExt(buf) || 'bin'
    const fname = (name ? String(name).replace(/[\\/:*?"<>|]/g, '_') : createHash('md5').update(buf).digest('hex')) + '.' + ext2
    const fp = path.join(MEDIA_DIR, fname)
    fs.writeFileSync(fp, buf)
    return { path: fp, size: buf.length }
  }
  throw lastErr || new Error('下载失败')
}

/* NTV2 下载四命令（语音 0x126E/0x126D、视频 0x11EA/0x11E9，sub=200）
 * RPC：get-group-ptt-url / get-private-ptt-url / get-group-video-url；
 * 请求 scene 差异（requestType/businessType/sceneType + group/c2c），
 * 响应 f3{1: rKeyParam, 3: info{1: domain, 2: urlPath}} → https://domain+urlPath+rKeyParam */
const NTV2_CMD = { record: { group: 0x126e, private: 0x126d }, video: { group: 0x11ea, private: 0x11e9 } }
let NTV2_LAST = ''

async function ntv2DownloadUrl ({ kind, isGroup, groupUin, selfUid, node }) {
  const cmd = (NTV2_CMD[kind] || NTV2_CMD.record)[isGroup ? 'group' : 'private']
  const reqType = kind === 'video' ? 2 : 1
  const bizType = kind === 'video' ? 2 : 3
  const sceneType = isGroup ? 2 : 1

  const common = []; pv(common, 1, 1); pv(common, 2, 200)
  const scene = []; pv(scene, 101, reqType); pv(scene, 102, bizType); pv(scene, 200, sceneType)
  if (isGroup) { const g = []; pv(g, 1, Number(groupUin) || 0); pb(scene, 202, Buffer.from(g)) }
  else { const c = []; pv(c, 1, 2); ps(c, 2, String(selfUid || '')); pb(scene, 201, Buffer.from(c)) }
  const client = []; pv(client, 1, 2)
  const reqHead = []; pb(reqHead, 1, Buffer.from(common)); pb(reqHead, 2, Buffer.from(scene)); pb(reqHead, 3, Buffer.from(client))

  /* node：info{fileSize/fileHash/fileName/type} + fileUuid + storeId（pttElement.storeID=1） */
  const info = node.info || {}
  const typeBlk = []
  if (info.voiceFormat != null) pv(typeBlk, 4, Number(info.voiceFormat))
  if (info.videoFormat != null) pv(typeBlk, 3, Number(info.videoFormat))
  const infobuf = []
  pv(infobuf, 1, Number(info.fileSize) || 0)
  ps(infobuf, 2, String(info.fileHash || ''))
  ps(infobuf, 4, String(info.fileName || ''))
  pb(infobuf, 5, Buffer.from(typeBlk))
  const nodebuf = []
  pb(nodebuf, 1, Buffer.from(infobuf))
  ps(nodebuf, 2, String(node.fileUuid || ''))
  pv(nodebuf, 3, Number(node.storeId) || 0)
  const dl = []
  pv(dl, 1, 0); pv(dl, 2, 0)
  const dlbuf = []
  pb(dlbuf, 1, Buffer.from(nodebuf))
  pb(dlbuf, 2, Buffer.from(dl))
  const body = []
  pb(body, 1, Buffer.from(reqHead))
  pb(body, 3, Buffer.from(dlbuf))

  const buf = await oidb(cmd, 200, Buffer.from(body), true)
  const top = rd(buf)
  const f3 = top.f(3)
  if (!f3) throw new Error(`NTV2 0x${cmd.toString(16)}_200 响应没有 f3(download)`)
  const d = rd(f3)
  const rkeyParam = d.str(1)
  const infoBlk = d.f(3)
  if (!infoBlk) throw new Error(`NTV2 0x${cmd.toString(16)}_200 响应没有 info`)
  const i = rd(infoBlk)
  const domain = i.str(1)
  const urlPath = i.str(2)
  if (!domain || !urlPath) throw new Error(`NTV2 0x${cmd.toString(16)}_200 响应缺 domain/urlPath`)
  return { url: 'https://' + domain + urlPath + rkeyParam, cmd }
}

/** 从元素元信息构造 NTV2 下载直链（语音/视频专用）。 */
export async function ntv2UrlFor (meta, { kind, isGroup, groupUin, selfUid }) {
  return ntv2DownloadUrl({
    kind, isGroup, groupUin, selfUid,
    node: {
      info: {
        fileSize: meta.size || 0,
        fileHash: meta.md5 || '',
        fileName: meta.name || '',
        voiceFormat: meta.formatType,
        videoFormat: meta.videoFormat
      },
      fileUuid: meta.fileUuid || '',
      storeId: meta.storeID != null ? meta.storeID : 1
    }
  })
}

/** 从元素字段里挖出可下载的 URL/path + 元信息（pic/ptt/video/file 通吃）。
 *  语音/视频元素没有 url 字段，靠 NTV2 四命令现取直链。 */
export function extractMedia (elements, kind) {
  if (typeof elements === 'string') {
    try { elements = JSON.parse(elements) } catch { return null }
  }
  if (!Array.isArray(elements)) return null
  for (const e of elements || []) {
    if (!e) continue
    if (kind === 'image' && e.picElement) {
      const p = e.picElement
      return { url: p.originImageUrl || p.picUrl || '', fileUuid: p.fileUuid || '', sourcePath: p.sourcePath || '', md5: p.md5HexStr || '', name: p.fileName || '', size: Number(p.fileSize) || 0, storeID: 1 }
    }
    if (kind === 'record' && e.pttElement) {
      const p = e.pttElement
      /* duration 在 NT 的 FileInfo 里叫 time；语音编码在 type.voiceFormat 里；
         uuid 可能挂在 index/fileUuid 两处（SnowLuma rich-body-decoder 的映射口径） */
      const vf = (p.type && Number(p.type.voiceFormat)) || Number(p.voiceFormat) || Number(p.formatType) || 0
      return { url: p.url || '', fileUuid: p.fileUuid || p.fileId || '', sourcePath: p.sourcePath || p.filePath || '', md5: p.md5HexStr || p.fileMd5 || p.fileHash || '', name: p.fileName || '', size: Number(p.fileSize) || 0, duration: Number(p.time) || Number(p.duration) || 0, voiceFormat: vf, formatType: vf, storeID: p.storeID }
    }
    if ((kind === 'video' || kind === 'file') && e.videoElement) {
      const p = e.videoElement
      /* 视频的 md5 字段是 videoMd5（实测），不是 pic 族的 md5HexStr：取错会让 NTV2 请求 fileHash 为空 */
      /* url 可能是服务端塞进来的文件名，不是真地址：只认真 http(s) 或 /download */
      const vu = /^(https?:|\/download)/.test(String(p.url || '')) ? String(p.url) : ''
      return { kind: 'video', url: vu, fileUuid: p.fileUuid || '', sourcePath: p.sourcePath || p.filePath || '', md5: p.videoMd5 || p.md5HexStr || p.fileMd5 || p.originVideoMd5 || '', name: p.fileName || '', size: Number(p.fileSize) || 0, duration: Number(p.fileTime) || 0, videoFormat: p.videoFormat, storeID: p.storeID }
    }
    if (kind === 'file' && e.fileElement) {
      const p = e.fileElement
      return { url: p.url || '', fileUuid: p.fileUuid || '', sourcePath: p.sourcePath || p.filePath || '', md5: p.fileMd5 || p.md5HexStr || '', name: p.fileName || '', size: Number(p.fileSize) || 0, fileId: String(p.fileId ?? p.fileUuid ?? '') }
    }
  }
  return null
}

/** get_image / get_record / get_file 主入口。
 *  src: { file, url, msg_id?, group_id?, kind, isGroup? }
 *  file/url 传 originImageUrl 相对路径或完整 URL；msg_id 用于反查元素（语音/视频必需）。 */
export async function getMedia ({ file, url, msg_id, group_id, user_id, file_id, kind = 'image', isGroup = true, no_local = false } = {}) {
  let raw = String(url || file || '')
  let meta = { url: raw, sourcePath: '', md5: '', name: '', size: 0 }
  const looksUrl = (t) => /^https?:/.test(t) || t.startsWith('/download')
  /* OneBot v11 的 get_file/get_image/get_record 标准入参是 file_id：
     它只是文件 UUID，没有 md5，视频/语音的直链必须靠元素里的 md5 现签，所以要配 msg_id；
     图片族可以直接拿 fileid 拼 /download，单独给也能取 */
  const wantUuid = String(file_id ?? '').trim()

  /* 反查条件：给了 msg_id 且没有可直连的 URL。以前还要求先给一个非 URL 的 file，
     只传 message_id 的调用会直接掉到「没有可下载的 URL」 */
  if (msg_id && !looksUrl(raw)) {
    const g = await kernel.call('get_msg', { message_id: String(msg_id), group_id, user_id: user_id }, 15000)
    if (!g.ok) throw new Error('get_msg 失败：' + (g.err || g.msg))
    const gm = typeof g.ret === 'string' ? JSON.parse(g.ret) : g.ret
    const els = (gm && (gm.elements || gm.message)) || []
    const m = extractMedia(typeof els === 'string' ? JSON.parse(els) : els, kind)
    if (!m) throw new Error('消息里没有 ' + kind + ' 元素')
    meta = m
    /* get_file 拿到的消息里可能是视频：元素实际类型决定取址方式，不能被 action 名钉死 */
    const ekind = m.kind || kind
    /* 本地已落盘且允许本地读取时不再取直链：网络失败不该把本地缓存一起挡掉 */
    const canLocal = !no_local && meta.sourcePath && fs.existsSync(meta.sourcePath)
    if (!canLocal) {
      /* 语音/视频：URL 优先级 = 元素自带 url > NTV2 四命令现取直链 > fileUuid 拼 appid（图片同族才有效） */
      if (meta.url) {
        raw = meta.url
      } else if (ekind === 'record' || ekind === 'video') {
        try {
          /* c2c 场景块的 uid 字段不能恒空：私聊取直链必须带对方 uid（以前恒传 ''，
             群聊验过、私聊这条路等于没通过）。解析不到维持空串，行为不比之前差 */
          let peerUid = ''
          if (!isGroup && user_id) {
            try { const rr = uidmap.resolve(String(user_id)); if (rr && rr.ok) peerUid = rr.uid } catch { /* 保持空 */ }
          }
          const ntv = await ntv2UrlFor(meta, { kind: ekind, isGroup, groupUin: group_id, selfUid: peerUid })
          meta.signedUrl = ntv.url
          raw = ntv.url
          NTV2_LAST = ''
        } catch (e) {
          NTV2_LAST = String(e.message || e)
          /* 1406/1407 是图片族 appid，语音/视频拿去拼会被回 appid is not match，
             拿它兜底只会把真实原因（元素缺 md5/fileUuid）盖掉 */
          if (ekind !== 'image') throw new Error('NTV2 取直链失败（' + ekind + '）：' + NTV2_LAST)
          if (!meta.fileUuid) throw new Error('NTV2 取直链失败：' + NTV2_LAST)
          raw = '/download?appid=' + (isGroup ? 1407 : 1406) + '&fileid=' + encodeURIComponent(meta.fileUuid)
        }
        meta.ntv2 = true
      } else {
        raw = m.url || (m.fileUuid ? '/download?appid=' + (isGroup ? 1407 : 1406) + '&fileid=' + encodeURIComponent(m.fileUuid) : '') || m.sourcePath
      }
    }
    if (!meta.kind) meta.kind = ekind
  } else if (!raw && wantUuid) {
    /* 只给 file_id（图片族可拼 /download 现签）；视频/语音缺 md5 拼不出直链，直接说清楚 */
    if (kind !== 'image') {
      throw new Error('file_id 单独取不到' + kind + '：直链要拿元素里的 md5 现签，请同时传 message_id（事件里的 message_id，不是 file_id）')
    }
    meta = { url: '', sourcePath: '', md5: '', name: '', size: 0, fileUuid: wantUuid, storeID: 1 }
    raw = '/download?appid=' + (isGroup ? 1407 : 1406) + '&fileid=' + encodeURIComponent(wantUuid)
  } else if (raw && !looksUrl(raw)) {
    throw new Error('file 参数不是 URL/path 形态（' + raw.slice(0, 60) + '），请改传消息里对应段的 url 字段、单独传 file_id（图片），或同时传 msg_id')
  }
  const hasLocal = !no_local && meta.sourcePath && fs.existsSync(meta.sourcePath)
  if (!raw && !hasLocal) throw new Error('没有可下载的 URL（元素缺 url 且无 fileUuid 可拼）')

  /* 双路：QQ 本地已落盘的直接拷（零网络开销）；no_local=true 强制走 CDN */
  if (hasLocal) {
    fs.mkdirSync(MEDIA_DIR, { recursive: true })
    const srcExt = path.extname(meta.sourcePath)
    const srcBase = String(meta.md5 || path.basename(meta.sourcePath, srcExt) || 'media').replace(/[\\/:*?"<>|]/g, '_')
    const fname = (srcBase + srcExt) || 'media.bin'
    const fp = path.join(MEDIA_DIR, fname)
    fs.copyFileSync(meta.sourcePath, fp)
    const signed = raw
      ? (raw.startsWith('/download') ? await signUrl(raw, { kind: meta.kind || kind, isGroup }) : (urlNeedsRkey(raw) ? await signUrl(raw, { kind: meta.kind || kind, isGroup }) : raw))
      : ''
    return { file: fp, url: signed, file_size: fs.statSync(fp).size, via: 'local' }
  }

  const effKind = meta.kind || kind
  /* 签名/重签都按元素真实类型走：get_file 拿到视频时 kind 还是 'file'，
     用它会签成图片族 rkey，rkey 一过期就永远刷不回来 */
  const signed = await signUrl(raw, { kind: effKind, isGroup })
  /* 语音不一定 .amr（silk 常见），ext 算不准就让 downloadTo 按 kind 走 */
  const ext = effKind === 'record' && /\.amr$/i.test(meta.name || '') ? 'amr'
    : (effKind === 'video' ? 'mp4' : undefined)
  const d = await downloadTo(signed, { name: meta.md5 || undefined, ext, kind: effKind, isGroup })
  return { file: d.path, url: signed, file_size: d.size, via: 'cdn', md5: meta.md5, file_name: meta.name }
}

/** download_file（OneBot）：下载任意签名 URL 到 data/media。 */
export async function downloadFile ({ url } = {}) {
  if (!url) throw new Error('缺 url')
  /* 任意 URL：从后缀猜种类，视频/语音也签对 rkey，否则失效后重签永远签错类型 */
  const kind = kindOf(url)
  const signed = urlNeedsRkey(url) ? await signUrl(url, { kind }) : url
  const d = await downloadTo(signed, { kind })
  return { file: d.path, file_size: d.size, url: signed }
}
