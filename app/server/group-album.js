/* 群相册（QunAlbum trpc，走客户端原生 SSO 通道，不用网页 cookie）
   命令名来自 QQ 客户端 AlbumService：QunAlbum.trpc.qzone.webapp_qun_media.* / webapp_qun_operation.* / webapp_qun_feeds.*
   实测：sendSsoCmdReqByContend 可直接发这些命令并拿到 protobuf 回包。 */
import * as kernel from './kernel.js'
import { pv, pb, ps, rd, hexToBuf } from './flash.js'

const CMD = {
  albumList: 'QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.GetAlbumList',
  mediaList: 'QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.GetMediaList',
  deleteMedias: 'QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.DeleteMedias',
  doLike: 'QunAlbum.trpc.qzone.webapp_qun_operation.FeedsWriter.DoQunLike',
  doComment: 'QunAlbum.trpc.qzone.webapp_qun_operation.FeedsWriter.DoQunComment',
  feedDetail: 'QunAlbum.trpc.qzone.webapp_qun_feeds.FeedsReader.GetQunFeedDetail'
}

function traceId () { return '_' + Date.now() + '_' + Math.floor(Math.random() * 100000) }
function extMapBuf () {
  const e = []
  ps(e, 1, 'fc-appid', true)
  ps(e, 2, '100', true)
  return Buffer.from(e)
}

/* 通用信封：1=seq, 2/3=空 bytes, 4=body, 5=traceId, 10=extMap */
function envelope (seq, bodyBuf, trace) {
  const out = []
  pv(out, 1, seq, true)
  pb(out, 2, Buffer.alloc(0), true)
  pb(out, 3, Buffer.alloc(0), true)
  pb(out, 4, bodyBuf)
  ps(out, 5, trace || traceId(), true)
  pb(out, 10, extMapBuf())
  return Buffer.from(out)
}

async function send (cmd, buf) {
  const r = await kernel.call('sso_raw', { cmd, body_hex: buf.toString('hex') }, 30000)
  if (!r.ok) throw new Error(cmd + ' 通道失败：' + (r.err || r.msg || '未知'))
  const d = typeof r.ret === 'string' ? JSON.parse(r.ret || '{}') : (r.ret || {})
  const raw = String(d.rawHex || '')
  if (!raw) throw new Error(cmd + ' 没有回包')
  return hexToBuf(raw)
}

function sub (buf, n) {
  if (!buf) return null
  const m = rd(buf)
  const v = m.f(n)
  return v ? rd(v) : null
}

function decodeUrl (buf) {
  if (!buf) return null
  const m = rd(buf)
  return { url: m.str(1), width: m.num(2), height: m.num(3) }
}

function decodePhotoUrls (buf, field) {
  if (!buf) return []
  return rd(buf).all(field).map((b) => {
    const m = rd(b)
    return { spec: m.num(1), url: m.f(2) ? decodeUrl(m.f(2)) : null }
  })
}

function decodeImage (buf) {
  if (!buf) return null
  const m = rd(buf)
  return {
    name: m.str(1),
    sloc: m.str(2),
    lloc: m.str(3),
    photoUrls: m.all(4).map((b) => {
      const p = rd(b)
      return { spec: p.num(1), url: p.f(2) ? decodeUrl(p.f(2)) : null }
    }),
    defaultUrl: m.f(5) ? decodeUrl(m.f(5)) : null,
    isGif: !!m.num(6),
    hasRaw: !!m.num(7)
  }
}

function decodeMedia (buf) {
  if (!buf) return null
  const m = rd(buf)
  const videoBuf = m.f(3)
  const imageBuf = m.f(2)
  return {
    type: m.num(1),
    image: imageBuf ? decodeImage(imageBuf) : null,
    video: videoBuf ? (() => {
      const v = rd(videoBuf)
      return {
        id: v.str(1),
        url: v.str(2),
        cover: v.f(3) ? decodeImage(v.f(3)) : null,
        width: v.num(4),
        height: v.num(5),
        videoTime: v.num(6),
        videoUrls: v.all(7).map((b) => {
          const p = rd(b)
          return { spec: p.num(1), url: p.f(2) ? decodeUrl(p.f(2)) : null }
        })
      }
    })() : null,
    uploader: m.str(6),
    batchId: m.str(7),
    uploadTime: m.str(8)
  }
}

function decodeCreator (buf) {
  if (!buf) return null
  const c = rd(buf)
  return {
    uid: c.str(1),
    nick: c.str(2),
    isSweet: !!c.num(5),
    isSpecial: !!c.num(6),
    isSuperLike: !!c.num(7),
    customId: c.str(8),
    polyId: c.str(9),
    portrait: c.str(10),
    canFollow: c.num(11),
    isFollowed: c.num(12),
    uin: c.str(13),
    dittoUin: c.str(14)
  }
}

function decodeAlbum (buf) {
  const m = rd(buf)
  const creator = m.f(10) ? decodeCreator(m.f(10)) : null
  return {
    album_id: m.str(1),
    owner: m.str(2),
    name: m.str(3),
    desc: m.str(4),
    create_time: m.str(5),
    modify_time: m.str(6),
    last_upload_time: m.str(7),
    upload_number: m.str(8),
    cover: m.f(9) ? decodeMedia(m.f(9)) : null,
    creator: creator,
    top_flag: m.str(11),
    busi_type: m.num(12),
    status: m.num(13),
    allow_share: !!m.num(15),
    is_subscribe: !!m.num(16),
    bitmap: m.str(17),
    is_share_album: !!m.num(18),
    qz_album_type: m.num(20),
    cover_type: m.num(23),
    default_desc: m.str(26),
    sort_type: m.num(30)
  }
}

/* 群相册列表：{ albums: [...], attachInfo, hasMore } */
export async function albumList ({ group, attach_info: attachInfo = '' } = {}) {
  const g = String(group || '').trim()
  if (!/^\d+$/.test(g)) throw new Error('群号无效')
  const data = []
  ps(data, 1, g, true)
  ps(data, 2, String(attachInfo || ''), true)
  const resp = rd(await send(CMD.albumList, envelope(3331, Buffer.from(data))))
  const code = resp.snum(2)
  if (code !== 0) throw new Error('读取群相册失败（' + code + '）：' + resp.str(3))
  const d = resp.f(4) ? rd(resp.f(4)) : null
  const albums = d ? d.all(1).map(decodeAlbum) : []
  return {
    albums,
    attachInfo: d ? d.str(2) : '',
    hasMore: d ? !!d.num(3) : false
  }
}

/* 相册内媒体列表：{ mediaList: [...], nextAttachInfo } */
export async function mediaList ({ group, albumId, attachInfo = '' } = {}) {
  const g = String(group || '').trim()
  const a = String(albumId || '').trim()
  if (!/^\d+$/.test(g)) throw new Error('群号无效')
  if (!a) throw new Error('缺少 album_id')
  const req = []
  ps(req, 1, g, true)
  ps(req, 2, a, true)
  pv(req, 3, 0, true)
  ps(req, 4, '', true)
  ps(req, 5, String(attachInfo || ''), true)
  const resp = rd(await send(CMD.mediaList, envelope(0, Buffer.from(req))))
  const code = resp.snum(1)
  if (code !== 0) throw new Error('读取相册媒体失败（' + code + '）')
  const d = resp.f(4) ? rd(resp.f(4)) : null
  return {
    mediaList: d ? d.all(3).map(decodeMedia) : [],
    nextAttachInfo: d ? d.str(5) : ''
  }
}

function findMedia (list, key) {
  for (const item of list || []) {
    if (item.image && item.image.lloc === key) return item
    if (item.video && (item.video.id === key || (item.video.cover && item.video.cover.lloc === key))) return item
  }
  return null
}

async function resolveMedia (group, albumId, key) {
  let attach = ''
  const seen = new Set()
  for (let i = 0; i < 20; i++) {
    const page = await mediaList({ group, albumId, attachInfo: attach })
    const hit = findMedia(page.mediaList, key)
    if (hit) return hit
    const next = page.nextAttachInfo || ''
    if (!next || seen.has(next)) break
    seen.add(next)
    attach = next
  }
  return null
}

function cellId (group, albumId, batchId, lloc) {
  const head = '421_1_0_' + group + '|' + albumId + '|' + batchId
  if (!lloc) return head
  return head + '^||^421_1_0_' + group + '|' + albumId + '|' + lloc + '^||^0'
}

/* 点赞 / 取消点赞（DoQunLike）：返回 { id, status } */
export async function likeMedia ({ group, albumId, batchId, lloc = '', isLike = true } = {}) {
  const g = String(group || '').trim()
  const a = String(albumId || '').trim()
  const bid = String(batchId || '').trim()
  if (!/^\d+$/.test(g)) throw new Error('群号无效')
  if (!a) throw new Error('缺少 album_id')
  if (!/^\d+$/.test(bid)) throw new Error('缺少 batch_id（用媒体列表里的 batchId）')
  const uin = String(kernel.getSelfId() || '')
  if (!uin) throw new Error('本号 uin 还没探到')
  const type = isLike ? 2 : 1
  const status = isLike ? 0 : 1
  const id = cellId(g, a, bid, lloc ? String(lloc) : '')
  const clientKey = uin + '_' + Date.now() + '_' + Math.floor(Math.random() * 100000)

  const out = []
  pv(out, 1, 5495, true)
  ps(out, 2, 'h5_test', true)
  ps(out, 3, 'h5_test', true)
  const b = []
  pv(b, 2, type, true)
  const like = []
  ps(like, 1, id, true)
  pv(like, 3, status, true)
  pb(b, 3, Buffer.from(like))
  const pub = []
  const common = []
  pv(common, 3, Date.now(), true)
  ps(common, 4, '422_0_' + bid, true)
  pb(pub, 1, Buffer.from(common))
  const ui = []
  const cu = []
  ps(cu, 13, uin, true)
  pb(ui, 1, Buffer.from(cu), true)
  pb(pub, 2, Buffer.from(ui))
  const cm = []
  ps(cm, 3, a, true)
  pv(cm, 5, Number(bid), true)
  pb(pub, 5, Buffer.from(cm))
  const cq = []
  ps(cq, 1, g, true)
  pb(pub, 12, Buffer.from(cq))
  pb(b, 4, Buffer.from(pub))
  ps(b, 5, clientKey, true)
  pb(out, 4, Buffer.from(b))
  pb(out, 10, extMapBuf())

  const resp = rd(await send(CMD.doLike, Buffer.from(out)))
  const code = resp.snum(1)
  if (code !== 5495) throw new Error('点赞失败（' + (code || 'unknown') + '）')
  const rb = resp.f(4) ? rd(resp.f(4)) : null
  const lb = rb && rb.f(2) ? rd(rb.f(2)) : null
  return { id: lb ? lb.str(1) : null, status: lb ? lb.num(3) : null }
}

/* 删除相册媒体（DeleteMedias） */
export async function deleteMedia ({ group, albumId, lloc } = {}) {
  const g = String(group || '').trim()
  const a = String(albumId || '').trim()
  const key = String(lloc ?? '').trim()
  if (!/^\d+$/.test(g)) throw new Error('群号无效')
  if (!a) throw new Error('缺少 album_id')
  if (!key) throw new Error('缺少 lloc（图片 lloc 或视频 id）')
  let mediaId = key
  let batchId = ''
  try {
    const hit = await resolveMedia(g, a, key)
    if (hit) {
      const coverLloc = hit.video && hit.video.cover ? hit.video.cover.lloc : ''
      if (hit.video && (hit.video.id === key || coverLloc === key)) mediaId = coverLloc || key
      batchId = String(hit.batchId || '')
    }
  } catch (e) {}
  const uin = String(kernel.getSelfId() || '')
  const clientKey = uin + '_' + Date.now() + '_' + Math.floor(Math.random() * 100000)
  const out = []
  pv(out, 1, 8694, true)
  ps(out, 2, 'h5_test', true)
  ps(out, 3, 'h5_test', true)
  const b = []
  ps(b, 1, g, true)
  ps(b, 2, a, true)
  ps(b, 3, mediaId, true)
  if (batchId) ps(b, 4, batchId, true)
  pb(out, 4, Buffer.from(b))
  ps(out, 5, clientKey, true)
  pb(out, 10, extMapBuf())
  const resp = rd(await send(CMD.deleteMedias, Buffer.from(out)))
  const resCode = resp.snum(1)
  const errCode = resp.snum(2)
  if (resCode !== 8694 || errCode) throw new Error('删除相册媒体失败 [' + (errCode || '?') + '] ' + resp.str(3))
  return { success: true }
}

async function feedDetail (group, albumId, batchId, lloc) {
  const data = []
  ps(data, 2, group, true)
  ps(data, 3, '', true)
  pv(data, 4, 20, true)
  ps(data, 5, '', true)
  ps(data, 6, albumId, true)
  ps(data, 7, String(batchId), true)
  ps(data, 8, lloc, true)
  const resp = rd(await send(CMD.feedDetail, envelope(0, Buffer.from(data))))
  const code = resp.snum(2)
  if (code !== 0) throw new Error('读取相册动态失败（' + code + '）：' + resp.str(3))
  const dataBuf = resp.f(4)
  const feedWrap = dataBuf ? rd(dataBuf).f(2) : null
  const feed = feedWrap ? rd(feedWrap).f(1) : null
  if (!feed) throw new Error('相册动态为空，无法评论')
  const f = rd(feed)
  const cellCommon = f.f(1)
  const cellUser = f.f(2)
  const cellMedia = f.f(5)
  const cc = cellCommon ? rd(cellCommon) : null
  const feedId = cc ? cc.str(4) : ''
  if (!feedId) throw new Error('相册动态缺少 feedId，无法评论')
  let ownerUin = ''
  if (cellUser) {
    const u = sub(cellUser, 1)
    if (u) ownerUin = u.str(13)
  }
  return { rawCellCommon: cellCommon, rawCellUser: cellUser, rawCellMedia: cellMedia, ownerUin }
}

/* 评论相册媒体（DoQunComment）：先取 feed 详情再带原始 cell 回写 */
export async function commentMedia ({ group, albumId, lloc, content } = {}) {
  const g = String(group || '').trim()
  const a = String(albumId || '').trim()
  const key = String(lloc ?? '').trim()
  const text = String(content ?? '').trim()
  if (!/^\d+$/.test(g)) throw new Error('群号无效')
  if (!a) throw new Error('缺少 album_id')
  if (!key) throw new Error('缺少 lloc')
  if (!text) throw new Error('缺少评论内容')
  const hit = await resolveMedia(g, a, key)
  if (!hit) throw new Error('相册里找不到这条媒体（先查 get_group_album_media_list）')
  const batchId = String(hit.batchId || '')
  if (!batchId) throw new Error('媒体缺少 batchId，无法评论')
  const mediaLloc = (hit.video && hit.video.cover && hit.video.cover.lloc) || (hit.image && hit.image.lloc) || key
  const feed = await feedDetail(g, a, batchId, mediaLloc)
  const uin = String(kernel.getSelfId() || '')
  if (!uin) throw new Error('本号 uin 还没探到')
  const clientKey = String(Date.now())

  const out = []
  pv(out, 1, 8527, true)
  pb(out, 2, Buffer.alloc(0), true)
  pb(out, 3, Buffer.alloc(0), true)
  const b = []
  ps(b, 2, g, true)
  pv(b, 3, 2, true)
  const reqBody = []
  if (feed.rawCellCommon) pb(reqBody, 1, feed.rawCellCommon, true)
  if (feed.rawCellUser) pb(reqBody, 2, feed.rawCellUser, true)
  if (feed.rawCellMedia) pb(reqBody, 5, feed.rawCellMedia, true)
  pb(b, 4, Buffer.from(reqBody))
  const c5 = []
  const user = []
  ps(user, 13, uin, true)
  if (/^\d+$/.test(uin)) pv(user, 14, Number(uin), true)
  pb(c5, 2, Buffer.from(user))
  const item = []
  pv(item, 1, 0, true)
  ps(item, 2, text, true)
  pb(c5, 3, Buffer.from(item))
  ps(c5, 7, clientKey, true)
  pb(b, 5, Buffer.from(c5))
  pb(out, 4, Buffer.from(b))
  ps(out, 5, traceId(), true)
  pb(out, 10, extMapBuf())

  const resp = rd(await send(CMD.doComment, Buffer.from(out)))
  const code = resp.snum(2)
  if (code !== 0) throw new Error('评论失败（' + code + '）：' + resp.str(3))
  const cc = resp.f(4) ? rd(resp.f(4)) : null
  const id = cc ? cc.str(1) : ''
  if (!id) throw new Error('评论回包为空')
  return { id, user: { uin }, content: text, clientKey }
}
