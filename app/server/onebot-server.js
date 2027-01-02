import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import * as kernel from './kernel.js'
import * as bus from './bus.js'
import * as uidmap from './uidmap.js'
import { toQq, resolve as resolveUid } from './uidmap.js'
import * as msgid from './msgid.js'
import * as qzone from './qzone.js'
import * as media from './media-dl.js'
import * as mediaRef from './media-ref.js'
import * as filemap from './filemap.js'
import * as flash from './flash.js'
import * as approval from './request-approval.js'
import * as store from './store.js'
import * as extended from './extended.js'
import * as collection from './collection.js'
import * as voice from './voice.js'
import * as pushHook from './push-webhook.js'
import * as groupNotice from './group-notice.js'
import * as groupAlbum from './group-album.js'
import { normalizeRole, replyPreviewText } from './protocol/onebot11.js'
import * as ob12 from './protocol/onebot12.js'

export const events = new EventEmitter() // 'event' → 内核产生的 OneBot 11 事件

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const HEARTBEAT_MS = 30000
/* [BIGBODY-1205] 同上：桥用 WS 发图片消息时单帧就是整个 base64，1MB 帧上限会直接断连 */
const WS_MAX_FRAME = 16 << 20
const WS_MAX_MESSAGE = 16 << 20
/** 监听地址：配置项优先，容器/服务器部署时也可用 FL_ONEBOT_HOST 覆盖为 0.0.0.0 */
const ENV_LISTEN_HOST = process.env.FL_ONEBOT_HOST || '127.0.0.1'
let bindHost = ENV_LISTEN_HOST

let selfNick = '' // 本号昵称：问过一次就记住，别每次握手都等一次内核查询

let httpSrv = null // 旧版单端口监听（兼容保留，新的走 listeners）
let httpPort = 0 // 旧版单端口（兼容保留）
let wsClients = new Set() // {sock, buf, alive}
let token = '' // 统一令牌（各连接没单独填时兜底）
/* 事件推送格式：v11（默认）/ v12 / both；单条连接可用自己的 format 覆盖 */
let eventFormat = 'v11'
let revUrls = [] // 旧版反向 WS 原始行（兼容保留）
let postUrls = [] // 旧版 HTTP 上报原始行（兼容保留）
let postTargets = [] // 解析后的上报目标 [{url, token, qToken}]
let revSocks = new Set() // 反向 WS 连接句柄
/* 反向 WS 的 5 秒重连定时器：重连/停止时要能一并取消，否则旧实例继续重连 */
const revTimers = new Set()
function clearRevTimers () {
  for (const t of revTimers) { try { clearTimeout(t) } catch {} }
  revTimers.clear()
}
/** 反向 WS 连续失败次数（url → n）：只让第一次进「警告」，后续降级避免刷屏 */
const revTries = new Map()
/** HTTP 上报连续失败次数（url → n），降级策略同上 */
const postTries = new Map()
/* 失败计数按 url 累积，配置反复变更会让失效 url 永久驻留：超过上限淘汰最旧 */
const POST_TRIES_MAX = 32
function bumpPostTries (url) {
  const n = (postTries.get(url) || 0) + 1
  postTries.delete(url)
  postTries.set(url, n)
  while (postTries.size > POST_TRIES_MAX) postTries.delete(postTries.keys().next().value)
  return n
}
let revTimer = null
let hbTimer = null
let running = false
/* 网络矩阵：每类可挂多个连接 */
let netHttpServers = [] // [{name, port, token, enable}] HTTP API 监听
let netWsServers = [] // [{name, port, token, enable}] 正向 WS 监听
let netWsClients = [] // [{name, url, token, enable}] 反向 WS
let netHttpClients = [] // [{name, url, token, enable}] HTTP 上报
let listeners = [] // [{kind, entry, srv}] 已开的监听

/** 服务端→客户端帧：文本帧不掩码 */
function wsFrame (payload) {
  const body = Buffer.from(payload, 'utf8')
  const len = body.length
  let head
  if (len < 126) {
    head = Buffer.from([0x81, len])
  } else if (len < 65536) {
    head = Buffer.alloc(4)
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(len, 2)
  } else {
    head = Buffer.alloc(10)
    head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([head, body])
}

/** 服务端控制帧（pong/close）：RFC6455 要求 pong 原样回显 ping 的载荷，控制帧上限 125 字节 */
function wsCtrl (opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '', 'utf8')
  const len = Math.min(body.length, 125)
  return Buffer.concat([Buffer.from([0x80 | opcode, len]), body.subarray(0, len)])
}

/** 从缓冲里尽力解析出完整的客户端帧（客户端必须掩码）。返回 {frames:[{opcode,payload}], rest} */
function wsParse (buf, expectMasked = true) {
  const frames = []
  let pos = 0
  while (pos + 2 <= buf.length) {
    const fin = (buf[pos] & 0x80) !== 0
    const opcode = buf[pos] & 0x0f
    const masked = (buf[pos + 1] & 0x80) !== 0
    let len = buf[pos + 1] & 0x7f
    if (![0, 1, 2, 8, 9, 10].includes(opcode)) throw new Error('Invalid WebSocket opcode')
    let off = 2
    if (len === 126) {
      if (pos + 4 > buf.length) break
      len = buf.readUInt16BE(pos + 2); off = 4
    } else if (len === 127) {
      if (pos + 10 > buf.length) break
      const wideLen = buf.readBigUInt64BE(pos + 2)
      if (wideLen > BigInt(WS_MAX_FRAME)) throw new Error('WebSocket frame too large')
      len = Number(wideLen); off = 10
    }
    if (masked !== expectMasked || len > WS_MAX_FRAME || (opcode >= 8 && (!fin || len > 125 || (buf[pos + 1] & 0x7f) >= 126))) throw new Error('Invalid WebSocket frame')
    let mask = null
    if (masked) {
      if (pos + off + 4 > buf.length) break
      mask = buf.subarray(pos + off, pos + off + 4); off += 4
    }
    if (pos + off + len > buf.length) break
    let payload = buf.subarray(pos + off, pos + off + len)
    if (mask) {
      payload = Buffer.from(payload)
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
    }
    frames.push({ fin, opcode, payload })
    pos += off + len
  }
  return { frames, rest: buf.subarray(pos) }
}

/* 内核原样返回的字段名（uid / uin / nick / groupCode）和 OneBot 的（user_id / nickname /
   group_id）对不上，客户端拿到的会是「全部空值」。只读接口统一在这一层改名。 */
function num (v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/* 表情码归一：纯数字原样；emoji 字符（👍）转 unicode 码点十进制串（贴表情 type=2 口径） */
export function normalizeEmojiCode (code) {
  const text = String(code ?? '').trim()
  if (!text || /^\d+$/.test(text)) return text
  const cp = [...text][0]
  const n = cp ? cp.codePointAt(0) : 0
  return n > 127 ? String(n) : text
}

/* file:///C:/x → C:/x（Windows 盘符前斜杠不去掉路径判定必失败） */
export function filePathOf (p) {
  let s = String(p ?? '').trim()
  if (/^file:\/\//i.test(s)) s = s.slice(s.indexOf('://') + 3)
  return s.replace(/^\/([A-Za-z]:)/, '$1')
}

/* CSRF 凭证响应：get_csrf_token 走 OneBot 标准字段 token，历史别名 get_csrf_tokens
   同时保留 bkn。抽出纯函数便于单测，凭证获取本身仍走 qzone.credentials。 */
export function csrfData (action, c) {
  const token = String((c && (c.bkn ?? c.token)) || '')
  return action === 'get_csrf_token' ? { token } : { token, bkn: token }
}

/* 群管理 OIDB body（纯函数便于按 wire 单测）。
   头衔 0x8FC_2：uinName(f7) 必须镜像 specialTitle(f5)，否则服务端回成功却静默不生效；
   空标题也要显式上 wire 才能清空；expireTime 用 -1 的 uint32 形式 0xffffffff（永久）。 */
export function specialTitleBodyHex (group, uid, title) {
  const member = []
  flash.ps(member, 1, String(uid ?? ''), true)
  flash.ps(member, 5, String(title ?? ''), true)
  flash.pv(member, 6, 0xffffffff, true)
  flash.ps(member, 7, String(title ?? ''), true)
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pb(out, 3, Buffer.from(member), true)
  return Buffer.from(out).toString('hex')
}

export function leaveGroupBodyHex (group) {
  const out = []
  flash.pv(out, 1, num(group), true)
  return Buffer.from(out).toString('hex')
}

/* 群资料修改（0x89A_0）：body = {1:群号, 2:settings{...}, 12:0}。
   settings 里 0 也是有效值（开关打开），全部用 force 上 wire。 */
export function groupAddOptionBodyHex (group, addType, question, answer) {
  const t = Number(addType) === 55 ? 5 : num(addType)
  const isQuestion = t === 4 || t === 5
  const settings = []
  flash.pv(settings, 16, t, true)
  if (isQuestion) {
    flash.ps(settings, 30, String(question ?? ''), true)
    flash.ps(settings, 31, t === 4 ? String(answer ?? '') : '', true)
  }
  return oidbSettingsBodyHex(group, settings)
}

export function groupSearchBodyHex (group, noFingerOpen, noCodeFingerOpen) {
  const settings = []
  if (noFingerOpen !== undefined && noFingerOpen !== null) flash.pv(settings, 35, num(noFingerOpen), true)
  if (noCodeFingerOpen !== undefined && noCodeFingerOpen !== null) flash.pv(settings, 36, num(noCodeFingerOpen), true)
  return oidbSettingsBodyHex(group, settings)
}

function oidbSettingsBodyHex (group, settings) {
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pb(out, 2, Buffer.from(settings), true)
  flash.pv(out, 12, 0, true)
  return Buffer.from(out).toString('hex')
}

/* 群详情读值（0x88D_0）：请求 mask 里 bool(true)=1、字符串 mask 用空串显式上 wire。
   这是「按位改」类 action 的前提——先读当前 privilegeFlag/groupFlagExt4 再回写。 */
export function groupDetailReqHex (group) {
  const flags = []
  for (const f of [1, 2, 5, 6, 7, 10, 21, 22, 23, 45, 56, 82, 83, 101]) flash.pv(flags, f, 1, true)
  for (const f of [15, 16, 24, 25, 29]) flash.ps(flags, f, '', true)
  const config = []
  flash.pv(config, 1, num(group), true)
  flash.pb(config, 2, Buffer.from(flags), true)
  const out = []
  flash.pv(out, 1, 537099973, true)
  flash.pb(out, 2, Buffer.from(config), true)
  return Buffer.from(out).toString('hex')
}

/* 0x89A_0 按位改：uint32 flag 按 mask 合并，>>>0 保持无符号（JS 位运算默认有符号）。 */
const INVITE_MASK = 0x06100000
const INVITE_BITS = {
  disabled: 0x04000000,
  require_approval: 0,
  no_approval: 0x00100000,
  no_approval_under_100: 0x02000000
}
const PERM_BITS = { upload_album: 0x1, temporary_session: 0x10000, create_group: 0x8000 }

export function invitePolicySettings (current, policy) {
  const base = (num(current) >>> 0)
  const want = INVITE_BITS[policy]
  if (want === undefined) return null
  const flag = ((base & ~INVITE_MASK) | (want & INVITE_MASK)) >>> 0
  return { flag, mask: INVITE_MASK, allow: policy === 'disabled' ? 0 : 1 }
}

export function memberPermissionSettings (current, permission, allow) {
  const mask = PERM_BITS[permission]
  if (mask === undefined) return null
  const base = (num(current) >>> 0)
  const flag = (allow ? (base & ~mask) : (base | mask)) >>> 0
  return { flag, mask }
}

export function historyVisibilitySettings (visible) {
  return { flag: visible ? 0x4 : 0, mask: 0x4 }
}

export function invitePolicyBodyHex (group, s) {
  const settings = []
  flash.pv(settings, 23, s.flag, true)
  flash.pv(settings, 24, s.mask, true)
  flash.pv(settings, 29, s.allow, true)
  return oidbSettingsBodyHex(group, settings)
}

export function memberPermissionBodyHex (group, s) {
  const settings = []
  flash.pv(settings, 23, s.flag, true)
  flash.pv(settings, 24, s.mask, true)
  return oidbSettingsBodyHex(group, settings)
}

export function historyVisibilityBodyHex (group, s) {
  const settings = []
  flash.pv(settings, 42, s.flag, true)
  flash.pv(settings, 43, s.mask, true)
  return oidbSettingsBodyHex(group, settings)
}

/* 解析 0x88D_0 回包 body：{1:{1:群号,3:results{...}}}，返回扁平字段。 */
export function parseGroupDetail (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  const gi = top.f(1)
  if (!gi) return null
  const info = flash.rd(gi)
  const r = info.f(3)
  if (!r) return null
  const d = flash.rd(r)
  return {
    group_id: info.num(1),
    group_name: d.str(15),
    member_count: d.num(6),
    max_member_count: d.num(5),
    group_create_time: d.num(2),
    group_level: d.num(10),
    group_memo: d.str(16),
    add_type: d.num(7),
    question: d.str(24),
    answer: d.str(25),
    privilege_flag: d.num(56),
    group_flag_ext4: d.num(101),
    no_finger_open: d.num(82),
    no_code_finger_open: d.num(83),
    shut_up_all_timestamp: d.num(45)
  }
}

/* 机器人加群选项（0xEF0_1 读 / 0xF00_3 写，uinForm=true）：
   读 {1:群号, 2:filter{29:开关,30:审核}}；写 {1:群号, 2:info{1:群号, 2:ext{29:开关,30:审核}}}。
   字段 29/30 的 0 也是有效值，必须 force 上 wire。 */
export function robotAddOptionReadHex (group) {
  const filter = []
  flash.pv(filter, 29, 1, true)
  flash.pv(filter, 30, 1, true)
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pb(out, 2, Buffer.from(filter), true)
  return Buffer.from(out).toString('hex')
}

export function robotAddOptionWriteHex (group, sw, examine) {
  const ext = []
  if (sw !== undefined && sw !== null) flash.pv(ext, 29, num(sw), true)
  if (examine !== undefined && examine !== null) flash.pv(ext, 30, num(examine), true)
  const info = []
  flash.pv(info, 1, num(group), true)
  flash.pb(info, 2, Buffer.from(ext), true)
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pb(out, 2, Buffer.from(info), true)
  return Buffer.from(out).toString('hex')
}

export function parseRobotAddOption (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  const itemBuf = top.f(1)
  if (!itemBuf) return null
  const item = flash.rd(itemBuf)
  const extBuf = item.f(3)
  if (!extBuf) return { result: item.num(2), robot_member_switch: 0, robot_member_examine: 0 }
  const ext = flash.rd(extBuf)
  return {
    result: item.num(2),
    robot_member_switch: ext.num(29),
    robot_member_examine: ext.num(30)
  }
}

/* 自定义表情（收藏表情）。列表/删除走 Faceroam.OpReq 裸包，改备注/排序走 0x902e/0x902f OIDB。
   emoji_id 形如 `<uin>_0_0_0_<32位大写MD5>_0_0`，md5 取第 5 段（index 4）。 */
const FACE_CLIENT_VERSION = '10.0.26200'
const FACE_LIST_QQ_VERSION = '9.9.28-46928'
const FACE_BUILD_VERSION = '9.9.26'

export function md5FromEmojiId (emojiId) {
  const md5 = String(emojiId || '').split('_')[4]
  if (!md5 || md5.length !== 32 || !/^[0-9a-fA-F]{32}$/.test(md5)) {
    throw new Error(`emoji_id 格式不对（取不到 md5）：${emojiId}`)
  }
  return md5.toUpperCase()
}

/* Faceroam.OpReq inner（f1 客户端环境）。列表带 qqVersion、删除不带——wire dump 里两者 inner 差 14 字节。 */
function faceInner (withQqVersion) {
  const inner = []
  flash.pv(inner, 1, 1, true)
  flash.ps(inner, 2, FACE_CLIENT_VERSION, true)
  if (withQqVersion) flash.ps(inner, 3, FACE_LIST_QQ_VERSION, true)
  return Buffer.from(inner)
}

/* 列表请求：{1:inner, 2:uin, 3:1, 6:1} */
export function customFaceListHex (uin) {
  const out = []
  flash.pb(out, 1, faceInner(true), true)
  flash.pv(out, 2, num(uin), true)
  flash.pv(out, 3, 1, true)
  flash.pv(out, 6, 1, true)
  return Buffer.from(out).toString('hex')
}

/* 删除请求：{1:inner, 2:uin, 3:2, 5:{1:emojiId}} */
export function customFaceDeleteHex (uin, emojiId) {
  const body = []
  flash.ps(body, 1, String(emojiId), true)
  const out = []
  flash.pb(out, 1, faceInner(false), true)
  flash.pv(out, 2, num(uin), true)
  flash.pv(out, 3, 2, true)
  flash.pb(out, 5, Buffer.from(body), true)
  return Buffer.from(out).toString('hex')
}

/* 列表回包：{1:retCode, 2:message, 4:item{1:faceIds repeated, 4:totalCount}} */
export function parseCustomFaceList (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  const ret = top.num(1)
  if (ret) throw new Error(`读取收藏表情失败（${ret}）：${top.str(2)}`)
  const itemBuf = top.f(4)
  if (!itemBuf) return []
  const item = flash.rd(itemBuf)
  return item.all(1).map((b) => Buffer.from(b).toString('utf8'))
}

/* 改备注（0x902e_1 opType=3）：{1:1, 2:osVersion, 3:3, 5:{1:{1:emojiId,2:md5}, 2:desc}, 12:1} */
export function customFaceModifyHex (emojiId, desc) {
  const emoji = []
  flash.ps(emoji, 1, String(emojiId), true)
  flash.ps(emoji, 2, md5FromEmojiId(emojiId), true)
  const entry = []
  flash.pb(entry, 1, Buffer.from(emoji), true)
  flash.ps(entry, 2, String(desc ?? ''), true)
  const out = []
  flash.pv(out, 1, 1, true)
  flash.ps(out, 2, FACE_CLIENT_VERSION, true)
  flash.pv(out, 3, 3, true)
  flash.pb(out, 5, Buffer.from(entry), true)
  flash.pv(out, 12, 1, true)
  return Buffer.from(out).toString('hex')
}

/* 移到最前 第1步（0x902f_1）：{1:{1:1024,2:osVersion,3:buildVersion}, 2:emojiId, 3:1} */
export function customFaceOrderHex (emojiId) {
  const env = []
  flash.pv(env, 1, 1024, true)
  flash.ps(env, 2, FACE_CLIENT_VERSION, true)
  flash.ps(env, 3, FACE_BUILD_VERSION, true)
  const out = []
  flash.pb(out, 1, Buffer.from(env), true)
  flash.ps(out, 2, String(emojiId), true)
  flash.pv(out, 3, 1, true)
  return Buffer.from(out).toString('hex')
}

/* 移到最前 第2步（0x902e_1 opType=2）：{1:1, 2:osVersion, 3:2, 4:[repeated {1:emojiId,2:md5}]} */
export function customFaceMoveHex (emojiIds) {
  const out = []
  flash.pv(out, 1, 1, true)
  flash.ps(out, 2, FACE_CLIENT_VERSION, true)
  flash.pv(out, 3, 2, true)
  for (const id of emojiIds) {
    const e = []
    flash.ps(e, 1, String(id), true)
    flash.ps(e, 2, md5FromEmojiId(id), true)
    flash.pb(out, 4, Buffer.from(e), true)
  }
  return Buffer.from(out).toString('hex')
}

/* 0x902e/0x902f 回包：{1:retCode, 2:errMsg, 3:opType, 4:entries repeated}，失败抛错 */
export function customFaceResultCheck (bodyHex) {
  const d = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  const ret = d.num(1)
  if (ret) throw new Error(`收藏表情操作失败（${ret}）：${d.str(2)}`)
  return true
}

/* ================= 互动（点赞 / 贴表情 / 精华 / 表情点赞名单） ================= */

/* 资料卡点赞 0x7E5_104：f11=目标 uid（服务端拒 uin 形式）、f12=71（资料卡入口固定）、f13=次数 */
export function likeBodyHex (uid, times) {
  const n = Math.max(1, Math.min(20, num(times) || 1))
  const out = []
  flash.ps(out, 11, String(uid ?? ''), true)
  flash.pv(out, 12, 71, true)
  flash.pv(out, 13, n, true)
  return Buffer.from(out).toString('hex')
}

/* 群消息贴表情 0x9082（sub 1 贴 / 2 撤）：f2=群号, f3=seq, f4=表情, f5=类型, f6/f7=false。
   1~3 位纯数字 = QQ 表情短号（type=1）；更长 = unicode 码点（type=2）。 */
export function reactionBodyHex (group, seq, code, type) {
  const text = normalizeEmojiCode(code)
  const t = Number(type) === 2 || (type == null && text.length > 3) ? 2 : 1
  const out = []
  flash.pv(out, 2, num(group), true)
  flash.pv(out, 3, num(seq) >>> 0, true)
  flash.ps(out, 4, text, true)
  flash.pv(out, 5, t, true)
  flash.pv(out, 6, 0, true)
  flash.pv(out, 7, 0, true)
  return Buffer.from(out).toString('hex')
}

/* 群精华 0xEAC（sub 1 设 / 2 撤）：f1=群号, f2=seq, f3=random（原消息 wire random，服务端据此定位） */
export function essenceBodyHex (group, seq, random) {
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pv(out, 2, num(seq) >>> 0, true)
  flash.pv(out, 3, num(random) >>> 0, true)
  return Buffer.from(out).toString('hex')
}

/* 表情点赞名单 0x9083_1 请求：f2=群号, f3=seq, f4=类型, f5=表情, f6=翻页 cookie, f8=条数 */
export function emojiLikesReqHex (group, seq, emojiId, emojiType, cookie, count) {
  const out = []
  flash.pv(out, 2, num(group), true)
  flash.pv(out, 3, num(seq) >>> 0, true)
  flash.pv(out, 4, num(emojiType) || 1, true)
  flash.ps(out, 5, String(emojiId ?? ''), true)
  flash.ps(out, 6, String(cookie ?? ''), true)
  flash.pv(out, 8, num(count) || 10, true)
  return Buffer.from(out).toString('hex')
}

/* 回包：{1:[{1:uin,2:nick,3:headUrl}], 2:cookie, 3:isLast, 4:isFirst} */
export function parseEmojiLikes (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  const users = top.all(1).map((b) => {
    const u = flash.rd(b)
    return { user_id: Number(u.f(1) || 0n), nickname: u.str(2) }
  }).filter((u) => u.user_id > 0)
  return { users, cookie: top.str(2), is_last: !!top.num(3), is_first: !!top.num(4) }
}

/* 消息上已贴表情的汇总 0x9084_1 请求：f2=群号, f3=seq，其余字段照客户端原样带空值 */
export function reactionSummaryReqHex (group, seq) {
  const out = []
  flash.pv(out, 2, num(group), true)
  flash.pv(out, 3, num(seq) >>> 0, true)
  flash.ps(out, 4, '', true)
  flash.pv(out, 5, 0, true)
  flash.pb(out, 6, Buffer.alloc(0), true)
  flash.pv(out, 8, 0, true)
  flash.pv(out, 12, 1, true)
  return Buffer.from(out).toString('hex')
}

/* 回包：{2:[{1:末次时间,2:数量,3:类型,4:表情}]}，数量 0 的是表情目录尾巴，跳过 */
export function parseReactionSummary (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  return top.all(2).map((b) => {
    const e = flash.rd(b)
    return {
      emoji_id: e.str(4),
      emoji_type: e.num(3),
      count: e.num(2),
      last_reaction_time: Number(e.f(1) || 0n)
    }
  }).filter((e) => e.count > 0)
}

/* ================= 群待办 / 陌生人状态 / 单向好友 ================= */

/* 群待办 0xF90（sub 1 设 / 2 完成 / 3 取消）：f1=群号, f2=消息序号(uint64) */
export function todoBodyHex (group, seq) {
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pv(out, 2, Math.max(0, Math.floor(num(seq))), true)
  return Buffer.from(out).toString('hex')
}

/* 群待办列表 0x9474_0 请求：f1=群号(uint64), f2=1（只要待办横幅） */
export function todoListReqHex (group) {
  const out = []
  flash.pv(out, 1, num(group), true)
  flash.pv(out, 2, 1, true)
  return Buffer.from(out).toString('hex')
}

/* 回包：f1 repeated 横幅。来源标识 f3 是 "seq_random" 文本，jump JSON（f20.2.3）里
   还有同款一对，两处对得上才收（SL 口径：不一致整条丢弃，防误挂错消息）；
   旧版横幅 f12 只有文本。 */
export function parseTodoList (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  return top.all(1).map((b) => {
    const e = flash.rd(b)
    if (e.num(4)) return null
    let seq = 0
    let random = 0
    let hasSrc = false
    const m = /^([1-9]\d*)_(-?\d+)$/.exec(e.str(3))
    if (m) { seq = Number(m[1]); random = Number(m[2]); hasSrc = true }
    const common = e.f(20) ? flash.rd(e.f(20)) : null
    const jump = common && common.f(2) ? flash.rd(common.f(2)) : null
    if (jump && jump.f(3)) {
      try {
        const j = JSON.parse(jump.str(3))
        if (j && Number(j.seq) > 0) {
          const js = num(j.seq)
          const jr = num(j.random)
          if (hasSrc && (js !== seq || jr !== random)) return null
          if (!hasSrc) { seq = js; random = jr }
        }
      } catch { /* jump 标识坏就信 f3 */ }
    }
    const text = common && common.f(1) ? flash.rd(common.f(1)).str(3) : (e.f(12) ? flash.rd(e.f(12)).str(2) : '')
    if (!seq || !text) return null
    return {
      seq,
      random,
      text,
      create_time: common ? Number(common.f(3) || 0n) : 0,
      update_time: common ? Number(common.f(4) || 0n) : 0
    }
  }).filter(Boolean)
}

/* 单向好友（屏蔽名单）0xE17_0：非标准 wire 名；f3 = JSON 字符串（uin 用字符串口径） */
export function unidirectionalReqHex (uin) {
  const json = JSON.stringify({
    uint64_uin: String(uin ?? ''),
    uint64_top: 0,
    uint32_req_num: 99,
    bytes_cookies: ''
  })
  const out = []
  flash.ps(out, 3, json, true)
  return Buffer.from(out).toString('hex')
}

/* 回包：f4 = JSON 字符串，rpt_block_list 是名单 */
export function parseUnidirectional (bodyHex) {
  const top = flash.rd(Buffer.from(String(bodyHex || ''), 'hex'))
  const json = top.str(4)
  /* 响应体在但没有名单字段 = 真的没有单向好友，不是错误 */
  if (!json) return { friends: [] }
  const d = JSON.parse(json)
  return { friends: Array.isArray(d.rpt_block_list) ? d.rpt_block_list : [] }
}

/* 资料写入 0x112A_2。
   签名：{1:uin, 2:{1:102, 2:longNick}}；
   昵称/个人说明/性别：{1:uin, 2:[{1:fieldId,2:值}], 3:[{1:fieldId,2:值}]}
   fieldId — 昵称 20002 / 个人说明 102 / 性别 20009。 */
export function selfLongNickHex (uin, longNick) {
  const p = []
  flash.pv(p, 1, 102, true)
  flash.ps(p, 2, String(longNick ?? ''), true)
  const out = []
  flash.pv(out, 1, num(uin), true)
  flash.pb(out, 2, Buffer.from(p), true)
  return Buffer.from(out).toString('hex')
}

export function setProfileHex (uin, opts = {}) {
  const { nickname, personalNote, sex } = opts
  const out = []
  flash.pv(out, 1, num(uin), true)
  if (nickname !== undefined) {
    const p = []
    flash.pv(p, 1, 20002, true)
    flash.ps(p, 2, String(nickname), true)
    flash.pb(out, 2, Buffer.from(p), true)
  }
  if (personalNote !== undefined) {
    const p = []
    flash.pv(p, 1, 102, true)
    flash.ps(p, 2, String(personalNote), true)
    flash.pb(out, 2, Buffer.from(p), true)
  }
  if (sex !== undefined) {
    const p = []
    flash.pv(p, 1, 20009, true)
    flash.pv(p, 2, num(sex), true)
    flash.pb(out, 3, Buffer.from(p), true)
  }
  return Buffer.from(out).toString('hex')
}

function qqOf (uid, uin) {
  const direct = num(uin)
  if (direct > 0) return direct
  const mapped = num(toQq(uid))
  return mapped > 0 ? mapped : 0
}

function arrOf (d) {
  if (Array.isArray(d)) return d
  if (d && Array.isArray(d.list)) return d.list
  if (d && Array.isArray(d.data)) return d.data
  return []
}

/* 好友行归一：payload 行带 category / category_id（分组名与分组 id） */
function shapeFriendRows (d) {
  return arrOf(d).map((f) => ({
    user_id: qqOf(f.uid, f.uin ?? f.user_id),
    nickname: String(f.nickname ?? f.nick ?? ''),
    remark: String(f.remark ?? ''),
    uid: String(f.uid ?? ''),
    category: String(f.category ?? ''),
    category_id: num(f.category_id ?? f.categoryId)
  }))
}

/* 好友按分组归组（NapCat get_friend_with_category 形状） */
export function groupFriendsByCategory (rows) {
  const order = []
  const buckets = new Map()
  let total = 0
  for (const f of (rows || [])) {
    if (!f || !f.user_id) continue
    total++
    const key = `${f.category_id}:${f.category}`
    if (!buckets.has(key)) {
      buckets.set(key, [])
      order.push({ id: f.category_id, name: f.category })
    }
    buckets.get(key).push({
      user_id: f.user_id,
      nickname: f.nickname,
      remark: f.remark,
      uid: f.uid,
      category_id: f.category_id,
      category_name: f.category
    })
  }
  return {
    total_count: total,
    categories: order.map((c, i) => ({
      category_id: c.id,
      category_name: c.name,
      sort_id: i,
      buddy_list: buckets.get(`${c.id}:${c.name}`)
    }))
  }
}

/* 内核 elements → OneBot 11 段（get_msg / 历史消息共用）。
   elements 可能是数组本体（getMsg 整条 JSON），也可能是 JSON 字符串
   （msgHistory 每条 8KB 截断）。截断导致解析失败时如实标注，不装没事。 */
/* NTQQ 的 at 是 textElement 的变体（atType=2 → @某人，atUid 才是真 QQ 号；
   atType=1 → @全体）。历史/get_msg 这条路径原来只认顶层 atElement，
   于是「@某人」整条退化成文本，客户端判断不出被 @。 */
function elemAtSegment (e) {
  const t = (e && e.textElement) || (e && e.atElement)
  if (!t) return null
  const atType = Number(t.atType)
  const atUid = String(t.atUid ?? t.uin ?? '')
  const atNt = String(t.atNtUid ?? t.uid ?? '')
  const content = String(t.content || t.displayId || '')
  /* atType 的取值语义与发送侧约定不一致（库里单人 @ 也会是 2），不能拿它判「全体」 */
  const isAll = atType === 1 || atUid === 'all' || atNt === 'all' || content.indexOf('@全体成员') >= 0
  const hasAt = isAll || atType > 0 || (atUid && atUid !== '0') || (atNt && atNt !== '0')
  if (!hasAt) return null
  const display = content.replace(/^@/, '')
  if (isAll) return { type: 'at', data: { qq: 'all', display } }
  const atIsQq = /^\d{5,12}$/.test(atUid)
  const qq = atIsQq ? atUid : String(qqOf(atNt, atUid) || '')
  if (!qq && !atNt) return null
  return { type: 'at', data: { qq: qq || atNt, uid: atNt || undefined, display: display || undefined } }
}

function elemsToSegments (elements) {
  let els = elements
  if (typeof els === 'string') {
    try { els = JSON.parse(els) } catch { return [{ type: 'text', data: { text: '[消息内容过长，请查看详情]' } }] }
  }
  if (!Array.isArray(els)) return []
  const out = []
  for (const e of els) {
    if (!e) continue
    const at = elemAtSegment(e)
    if (at) { out.push(at); continue }
    if (e.textElement) out.push({ type: 'text', data: { text: String(e.textElement.content ?? '') } })
    else if (e.faceElement) out.push({ type: 'face', data: { id: String(e.faceElement.faceIndex ?? ''), text: String(e.faceElement.faceText ?? '') } })
    else if (e.picElement) {
      const pic = e.picElement
      /* QQ 给的 originImageUrl 常是相对路径（/download?appid=...），
         外部客户端拿不到；拼上 CDN 域名才成立（rkey 由 get_image 现签） */
      const rawUrl = String(pic.originImageUrl ?? '')
      const imgUrl = rawUrl.startsWith('/') ? 'https://multimedia.nt.qq.com.cn' + rawUrl : rawUrl
      out.push({ type: 'image', data: { file: String(pic.fileName ?? pic.fileUuid ?? ''), url: imgUrl, file_size: num(pic.fileSize), width: num(pic.picWidth), height: num(pic.picHeight) } })
    } else if (e.videoElement) {
      /* 视频元素没有 url：file 用本地路径/文件名兜底，file_id 给 fileUuid 供 get_file(msg_id) 取址 */
      const v = e.videoElement
      const vurl = /^(https?:|\/download)/.test(String(v.url || '')) ? String(v.url) : ''
      const vlocal = String(v.filePath || v.sourcePath || '')
      out.push({
        type: 'video',
        data: {
          file: vurl || String(v.fileName ?? '') || vlocal,
          path: vlocal,
          file_id: String(v.fileUuid ?? ''),
          md5: String(v.videoMd5 || v.md5HexStr || ''),
          file_size: num(v.fileSize),
          duration: num(v.fileTime)
        }
      })
    }
    else if (e.pttElement) out.push({ type: 'record', data: { file: String(e.pttElement.fileName ?? ''), file_size: num(e.pttElement.fileSize) } })
    else if (e.fileElement) out.push({ type: 'file', data: { file: String(e.fileElement.fileName ?? ''), file_size: num(e.fileElement.fileSize) } })
    else if (e.replyElement) {
      /* 引用段带内容：服务端常把消息 ID 抹成 0，正文靠引用元素自带的预览
         （引用条上显示什么，这里就报什么，富消息是 [图片] 这类占位） */
      const rp = e.replyElement
      /* replayMsgId 恒为 0（实测群聊与私聊都是），真实标识在 sourceMsgIdInRecords：
         群聊是 19 位内核 msgId，私聊是 0 —— 只认前者会让每条引用都变成 id=0 */
      const srcKid = String(rp.sourceMsgIdInRecords ?? '')
      const head = String(rp.replayMsgId || rp.replyMsgId || rp.originMsgId || '')
      const kid = (head && head !== '0') ? head : (srcKid && srcKid !== '0' ? srcKid : '')
      const data = { seq: String(rp.replayMsgSeq ?? ''), id: '0' }
      /* 私聊序号在 replayMsgSeq 里是 0，只有 replyMsgClientSeq 有值，一起报出去 */
      if (rp.replyMsgClientSeq && String(rp.replyMsgClientSeq) !== '0') data.client_seq = String(rp.replyMsgClientSeq)
      if (kid) {
        data.kernel_id = kid
        const q = store.findMessageByKernelId(kid)
        /* 映射表按账号建键，这里拿不到账号就回落到落库行的 message_id */
        const obId = msgid.fromKernelId(kid) || (q && q.messageId) || null
        data.id = obId || kid
        if (q) {
          if (q.senderUin || q.senderNick) data.sender = { user_id: Number(q.senderUin) || 0, nickname: String(q.senderNick || '') }
          if (q.time) data.time = Math.floor(Number(q.time) / 1000)
          if (q.text) data.text = String(q.text).slice(0, 300)
        }
      }
      if (!data.text) {
        const pv = replyPreviewText(rp)
        if (pv) data.text = pv
      }
      out.push({ type: 'reply', data })
    }
    else if (e.arkElement) out.push({ type: 'json', data: { data: String(e.arkElement.bytesData ?? '') } })
    /* 合并转发：三种落库形态（原生 16 / multiMsg / 结构长消息）都归到 forward 段 */
    else if (e.multiForwardMsgElement || e.multiMsgElement || e.structLongMsgElement) {
      const fw = e.multiForwardMsgElement || e.multiMsgElement || e.structLongMsgElement
      out.push({ type: 'forward', data: { id: String(fw.resId || fw.msgId || '') } })
    }
    /* 只留类型字段、正文在 msgContent 里的形态：按 elementType 兜底（16 原生 / 11 旧版）。
       必须排在 richMsg 前面：富消息容器常与 elementType 同时在，先判容器会把转发吃掉。 */
    else if (Number(e.elementType) === 16 || Number(e.elementType) === 11) {
      out.push({ type: 'forward', data: { id: String(e.resId ?? e.multiForwardMsgElement?.resId ?? '') } })
    }
    /* 小程序 / 结构化卡片：不是聊天记录，按 json 段原样交给客户端解析 */
    else if (e.lightAppElement) out.push({ type: 'json', data: { data: String(e.lightAppElement.bytesData ?? '') } })
    else if (e.richMsgElement) out.push({ type: 'text', data: { text: '[聊天记录]' } })
    else if (e.grayTipElement) out.push({ type: 'text', data: { text: '[系统提示]' } })
  }
  /* 一条消息明明有元素却一个没识别：如实标注，别让客户端拿到空消息以为发了个寂寞 */
  if (!out.length && Array.isArray(els) && els.length) {
    const kinds = els.map((e) => e && Object.keys(e).filter((k) => k.endsWith('Element'))[0]).filter(Boolean)
    out.push({ type: 'text', data: { text: '[未识别元素 x' + els.length + (kinds.length ? '：' + kinds.join(',') : '') + ']' } })
  }
  return out
}

/* 群人数上限（0xFE5_2）：内核整表只回当前人数，上限被填成同一个值。
   一次拉全量群列表拿每个群的 memberMax，缓存 5 分钟避免每次查询都拉全量。 */
let groupLimitCache = { at: 0, map: null }
async function groupMemberLimits () {
  if (groupLimitCache.map && Date.now() - groupLimitCache.at < 5 * 60 * 1000) return groupLimitCache.map
  const c1 = []
  for (let f = 1; f <= 32; f++) flash.pv(c1, f, 1, true)
  flash.pv(c1, 5001, 1, true)
  const c2 = []
  flash.pv(c2, 3, 1, true)
  const c3 = []
  flash.pv(c3, 5, 1, true)
  flash.pv(c3, 6, 1, true)
  const cfg = []
  flash.pb(cfg, 1, Buffer.from(c1), true)
  flash.pb(cfg, 2, Buffer.from(c2), true)
  flash.pb(cfg, 3, Buffer.from(c3), true)
  const body = []
  flash.pb(body, 1, Buffer.from(cfg), true)
  const buf = await flash.oidb(0xfe5, 2, Buffer.from(body), true)
  const top = flash.rd(buf)
  const map = new Map()
  for (const gb of top.all(2)) {
    const g = flash.rd(gb)
    const uin = g.num(3)
    const infob = g.f(4)
    if (!uin || !infob) continue
    const max = flash.rd(infob).num(3)
    if (max > 0) map.set(uin, max)
  }
  if (map.size) groupLimitCache = { at: Date.now(), map }
  return map
}

function segsToRaw (segs) {
  return segs.map((s) => {
    if (s.type === 'text') return s.data?.text ?? ''
    if (s.type === 'at') return '@' + (s.data?.display || s.data?.qq || '')
    if (s.type === 'image') return '[图片]'
    if (s.type === 'face') return '[表情]' + (s.data?.text || '')
    if (s.type === 'forward') return '[聊天记录]'
    return '[' + s.type + ']'
  }).join('')
}

function shapeRead (action, d, params) {
  switch (action) {
    case 'get_group_list':
      return arrOf(d).map((g) => ({
        group_id: num(g.group_id ?? g.groupCode),
        group_name: String(g.group_name ?? g.groupName ?? ''),
        member_count: num(g.member_count ?? g.memberCount),
        max_member_count: num(g.max_member_count ?? g.memberCount)
      }))
    case 'get_friend_list':
      return arrOf(d).map((f) => ({
        user_id: qqOf(f.uid, f.uin ?? f.user_id),
        nickname: String(f.nickname ?? f.nick ?? ''),
        remark: String(f.remark ?? ''),
        uid: String(f.uid ?? ''),
        friend_category: String(f.category ?? ''),
        category_id: num(f.category_id ?? f.categoryId)
      }))
    case 'get_group_member_list': {
      const gid = num(params && params.group_id)
      /* 成员列表带 uin 时顺手回填 uid↔QQ 映射 */
      try { uidmap.backfill(arrOf(d)) } catch { /* 映射失败不影响列表返回 */ }
      /* 字段按 OneBot v11 标准铺满：user_id 是唯一标识（QQ 号），nickname/card 只是展示 */
      return arrOf(d).map((m) => ({
        group_id: gid,
        user_id: qqOf(m.uid, m.qq ?? m.uin),
        nickname: String(m.nick ?? m.nickname ?? ''),
        card: String(m.card ?? ''),
        uid: String(m.uid ?? ''),
        sex: 'unknown',
        age: 0,
        area: '',
        join_time: Number(m.joinTime ?? m.join_time ?? 0) || 0,
        last_sent_time: Number(m.lastSentTime ?? m.last_sent_time ?? 0) || 0,
        level: String(m.level ?? ''),
        role: normalizeRole(m.role) ?? 'member',
        unfriendly: false,
        title: String(m.title ?? ''),
        title_expire_time: 0,
        card_changeable: true,
        /* 禁言到期时间必须保留：丢掉它，下游筛禁言名单永远是空 */
        shut_up_timestamp: Number(m.shutUpTime ?? m.shut_up_timestamp ?? 0) || 0
      }))
    }
    case 'get_recent_contact':
      return arrOf(d).map((r) => {
        const isGroup = num(r.chatType ?? r.chat_type) !== 1
        return {
          chat_type: isGroup ? 'group' : 'private',
          group_id: isGroup ? num(r.peerUid ?? r.group_id) : 0,
          user_id: isGroup ? 0 : qqOf(r.peerUid, r.peerUid ?? r.user_id),
          peer_name: String(r.peerName ?? r.peer_name ?? ''),
          sender_id: qqOf(r.last_uin, r.sender_id),
          sender_nick: String(r.last_nick ?? r.sender_nick ?? ''),
          last_msg: String(r.last_text ?? r.last_msg ?? ''),
          message_id: String(r.msgId ?? r.message_id ?? ''),
          msg_seq: String(r.msgSeq ?? r.msg_seq ?? ''),
          time: (() => { const t = num(r.msgTime ?? r.time); return t > 1e12 ? Math.floor(t / 1000) : t })()
        }
      })
    /* get_msg：内核回的是整条原始消息 JSON（payload getMsg） */
    case 'get_msg': {
      const m = d && typeof d === 'object' && !Array.isArray(d) ? d : null
      if (!m) return null
      const segs = elemsToSegments(m.elements)
      return {
        message_id: params ? params.message_id : undefined,
        /* 内核 ID 单列：int32 映射重启即失效，翻页要拿这个 19 位 ID 当锚点 */
        kernel_id: String(m.msgId ?? ''),
        kid: String(m.msgId ?? ''),   // [QUOTE-PAGE-1212]
        real_id: params ? params.message_id : undefined,
        msg_seq: String(m.msgSeq ?? ''),
        message: segs,
        raw_message: segsToRaw(segs),
        sender: {
          user_id: qqOf(m.senderUid, m.senderUin),
          uid: String(m.senderUid ?? ''),
          /* 昵称要昵称，名片单列；顺序写反会让客户端显示成群名片 */
          nickname: String(m.sendNickName || m.sendMemberName || ''),
          card: String(m.sendMemberName || ''),
          role: normalizeRole(m.role),
          title: String(m.title || '')
        },
        time: num(m.msgTime),
        recalled: num(m.recallTime) > 0
      }
    }
    /* 历史：getLatestDbMsgs 行（msgId/msgSeq/uid/uin/time/recallTime/elements） */
    case 'get_group_msg_history':
    case 'get_friend_msg_history':
      return arrOf(d).map((m) => {
        const segs = elemsToSegments(m.elements)
        /* 历史行也注册进映射表：客户端拿返回的 message_id 就能直接 delete_msg，不必再带群号 */
        const kid = String(m.msgId ?? '')
        let mid = kid
        try {
          mid = msgid.toOneBotId(kid, {
            peer: String(params.group_id ?? params.user_id ?? ''),
            chatType: params.group_id !== undefined ? 2 : 1,
            account: kernel.getSelfId() ? String(kernel.getSelfId()) : ''
          })
        } catch { /* 映射失败回退内核 id，不阻塞历史返回 */ }
        return {
          message_id: mid,
          /* 内核 ID 单列：int32 映射重启即失效，客户端要往更早翻页得拿这个 19 位 ID 当锚点 */
          kernel_id: kid,
          kid,                        // [QUOTE-PAGE-1212] 内核 msgId：客户端翻页时原样带回
          real_id: mid,
          msg_seq: String(m.msgSeq ?? ''),
          message: segs,
          raw_message: segsToRaw(segs),
          emoji_likes: (() => { try { return JSON.parse(m.emojiLikes || '[]') } catch { return [] } })(),
          sender: {
            user_id: qqOf(m.uid, m.uin),
            uid: String(m.uid ?? ''),
            /* 昵称要昵称，名片单列：库里两者都在，混用会让客户端显示成群名片 */
            nickname: String(m.sendNickName || m.sendMemberName || ''),
            card: String(m.sendMemberName || ''),
            role: normalizeRole(m.role),
            title: String(m.title || '')
          },
          time: num(m.time),
          recalled: num(m.recallTime) > 0
        }
      })
    case 'get_essence_msg_list': {
      /* 内核回 {errCode,totalCount,msgs}，OneBot 口径是 {messages}。 */
      const rows = arrOf(d && d.msgs)
      return { messages: rows }
    }
    default:
      return d
  }
}

/** AI 语音收据关联·路径一：等本号在群里发的 record 消息事件，file_uuid 严格相等才认。
 *  超时返回 null（不假成功——语音可能已经进了群，如实说明 message_id 未知）。 */
function waitAiVoiceReceipt (groupId, fileUuid, timeoutMs) {
  return new Promise((resolve) => {
    let timer = null
    const onMsg = (e) => {
      if (!e || e.post_type !== 'message' || e.message_type !== 'group') return
      if (Number(e.group_id) !== Number(groupId)) return
      if (num(e.user_id) !== num(kernel.getSelfId())) return
      const hit = (e.message || []).some((s) =>
        s && s.type === 'record' && String(s.data && s.data.file_uuid || '') === String(fileUuid)
      )
      if (hit) {
        cleanup()
        resolve(e.message_id)
      }
    }
    function cleanup () {
      kernel.events.off('message', onMsg)
      if (timer) clearTimeout(timer)
    }
    kernel.events.on('message', onMsg)
    timer = setTimeout(() => { cleanup(); resolve(null) }, timeoutMs)
  })
}

/** AI 语音收据关联·路径二（兜底）：payload 消息差分只带 text 不带原始元素，实时事件里
 *  没有 record 段，路径一必然落空。改扫群历史（payload msgHistory 原始形态：元素 JSON
 *  内嵌字符串）：0x929B 的 node.info.md5 就是语音文件名（<md5>.amr），找 self 发的、
 *  元素里含该 md5 的最新一条，把内核 msgId 注册进映射表返回 OneBot int id。
 *  扫不到返回 null，绝不按「下一条语音」猜。 */
async function receiptViaHistory (groupId, md5, maxTries) {
  for (let i = 0; i < (maxTries || 6); i++) {
    const r = await kernel.call('get_group_msg_history', { group_id: groupId, count: 8 }, 15000)
    if (r.ok) {
      let arr = null
      try { arr = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { arr = null }
      if (Array.isArray(arr)) {
        const mine = arr.filter((m) => num(m.uin) === num(kernel.getSelfId()))
        for (let k = mine.length - 1; k >= 0; k--) {
          const els = typeof mine[k].elements === 'string' ? mine[k].elements : JSON.stringify(mine[k].elements || [])
          if (md5 && String(els).toLowerCase().includes(String(md5).toLowerCase())) {
            /* 映射键按账号前缀隔离：必须带上当前账号，多账号下同名内核 id 才不串 */
            const obId = msgid.toOneBotId(String(mine[k].msgId), { peer: String(groupId), chatType: 2, account: kernel.getSelfId() ? String(kernel.getSelfId()) : '' })
            return { message_id: obId, kernelId: String(mine[k].msgId) }
          }
        }
      }
    }
    await new Promise((res) => setTimeout(res, 1200))
  }
  return null
}

/** 视频/语音发送回执只带 seq（视频）或 md5（语音），没有内核 msgId，
 *  客户端拿到的 message_id 恒 undefined，get_msg/delete_msg/引用整条链断掉。
 *  这里按这两个线索回读最近历史，命中就把内核 msgId 塞进回执，
 *  余下交给调用方的统一 int32 注册逻辑（不在这里另做一遍映射）。 */
async function fillMediaReceipt (data, params) {
  if (!data || typeof data !== 'object') return data
  /* 空串等同于没拿到：payload 回 '' 是「回读失败」的明确表态，不能当有效 id 用 */
  const got = data.message_id !== undefined && data.message_id !== null && String(data.message_id) !== ''
  if (got) return data
  const isGroup = params && params.group_id !== undefined && params.group_id !== null
  const peer = String((params && (params.group_id ?? params.user_id)) ?? '')
  const rand = num(data.random ?? data.msgRandom)
  const seq = num(data.seq)
  const md5 = data.md5 ? String(data.md5).toLowerCase() : ''
  if (!peer || (!rand && !seq && !md5)) return data
  const self = num(kernel.getSelfId())
  /* payload 侧已按 random 回读过一次，这里只做两轮快速兜底，
     别把发送回执拖成十几秒。
     私聊连一轮都不值得：本机实测消息发出后 13 分钟内本地库仍看不到（文本、图片、视频一样），
     回读必然落空，只会白等。等不到就如实留空，让调用方知道这条消息暂时没有 id。 */
  const rounds = isGroup ? 2 : 0
  for (let i = 0; i < rounds; i++) {
    let arr = null
    try {
      const r = await kernel.call(isGroup ? 'get_group_msg_history' : 'get_friend_msg_history',
        isGroup ? { group_id: peer, count: 12 } : { user_id: peer, count: 12 }, 15000)
      if (r.ok) { try { arr = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { arr = null } }
    } catch { arr = null }
    if (Array.isArray(arr)) {
      const mine = self ? arr.filter((m) => num(m.uin) === self) : arr
      for (let k = mine.length - 1; k >= 0; k--) {
        const m = mine[k]
        /* msgRandom 与发送回执的 random 同值：唯一定位；私聊 msgSeq 会重复，只作退路 */
        let hit = rand && num(m.msgRandom) === rand
        if (!hit && !rand && seq && num(m.msgSeq) === seq) hit = true
        if (!hit && !rand && !seq && md5) {
          const els = typeof m.elements === 'string' ? m.elements : JSON.stringify(m.elements || [])
          hit = String(els).toLowerCase().includes(md5)
        }
        if (hit) return { ...data, message_id: String(m.msgId) }
      }
    }
    await new Promise((res) => setTimeout(res, 1000))
  }
  return data
}

/* 自己发出的消息 QQ 只推给对方、不回推本端，外部 OneBot 框架看不到本号发的内容。
   发送成功后延迟回读会话历史，命中这条就合成标准 message_sent 事件补发。
   开关 config.messageSentEcho（默认开）；回读不到静默放弃，不影响发送回执。 */
let sentEchoEnabled = true
const sentEchoSeen = new Map() // 已补发的内核 msgId → 补发时刻，并发回读时防重复广播
const SENT_ECHO_DELAYS = [700, 1600, 3200, 5500]
const SENT_ECHO_ACTIONS = new Set([
  'send_msg', 'send_group_msg', 'send_private_msg', 'send_image', 'send_video', 'send_record', 'send_xml'
])

function markSentEcho (kid) {
  const now = Date.now()
  sentEchoSeen.set(kid, now)
  if (sentEchoSeen.size > 500) {
    for (const [k, t] of sentEchoSeen) if (now - t > 10 * 60 * 1000 || sentEchoSeen.size > 500) sentEchoSeen.delete(k)
  }
}

/** 历史原始行 → OneBot message_sent 事件（字段口径与 shapeRead 历史一致，message_id 可直接用于撤回/查询） */
function sentEchoEvent (m, isGroup, peer, selfId) {
  const shaped = shapeRead(isGroup ? 'get_group_msg_history' : 'get_friend_msg_history', [m],
    isGroup ? { group_id: peer } : { user_id: peer })[0]
  if (!shaped) return null
  const ev = {
    post_type: 'message_sent',
    message_type: isGroup ? 'group' : 'private',
    sub_type: isGroup ? 'normal' : 'friend',
    self_id: selfId,
    time: num(m.time) || Math.floor(Date.now() / 1000),
    message_id: shaped.message_id,
    user_id: selfId,
    message: shaped.message,
    raw_message: shaped.raw_message,
    font: 0,
    sender: { ...shaped.sender, user_id: selfId }
  }
  if (isGroup) ev.group_id = num(peer)
  else ev.target_id = num(peer)
  return ev
}

/* 自测注入点：验证 message_sent 事件形状与映射注册 */
export function _sentEchoForTest (m, isGroup, peer, selfId) {
  return sentEchoEvent(m, isGroup, peer, selfId)
}

/** 回读一次历史找刚发的消息；找到（或已补发过）返回 true */
async function echoSentOnce (params, kernelId, startedAt) {
  const isGroup = params && params.group_id !== undefined && params.group_id !== null
  const peer = String((params && (params.group_id ?? params.user_id)) ?? '')
  if (!peer) return true
  const selfId = num((params && params.self_id) || kernel.getSelfId())
  if (!selfId) return false
  let arr = null
  try {
    const r = await kernel.call(isGroup ? 'get_group_msg_history' : 'get_friend_msg_history',
      isGroup ? { group_id: peer, count: 10 } : { user_id: peer, count: 10 }, 15000)
    if (r.ok) { try { arr = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { arr = null } }
  } catch { arr = null }
  if (!Array.isArray(arr) || !arr.length) return false
  let hit = null
  if (kernelId) hit = arr.find((m) => String(m.msgId || '') === String(kernelId)) || null
  if (!hit) {
    /* 回执没带内核 id：按「自己发的、发送时刻之后、未补发过」取 msgSeq 最大一条 */
    const mine = arr.filter((m) => num(m.uin) === selfId && num(m.recallTime) === 0 &&
      String(m.msgId || '') && !sentEchoSeen.has(String(m.msgId)) &&
      (num(m.time) * 1000) >= startedAt - 120000)
    for (const m of mine) if (!hit || num(m.msgSeq) > num(hit.msgSeq)) hit = m
  }
  if (!hit) return false
  const kid = String(hit.msgId || '')
  if (!kid) return false
  if (sentEchoSeen.has(kid)) return true
  if (num(hit.recallTime) > 0) return true
  markSentEcho(kid)
  const ev = sentEchoEvent(hit, isGroup, peer, selfId)
  if (!ev) return true
  broadcast(ev)
  events.emit('event', ev)
  return true
}

/** 发送成功后按延迟表重试回读，直到命中或放弃 */
function scheduleSentEcho (action, params, kernelId) {
  if (!sentEchoEnabled || !SENT_ECHO_ACTIONS.has(action)) return
  if (!params || (params.group_id == null && params.user_id == null)) return
  const startedAt = Date.now()
  let i = 0
  const tick = () => {
    if (i >= SENT_ECHO_DELAYS.length) return
    const wait = SENT_ECHO_DELAYS[i++]
    const t = setTimeout(() => {
      echoSentOnce(params, kernelId, startedAt).then((done) => { if (!done) tick() }, () => tick())
    }, wait)
    if (t && t.unref) t.unref()
  }
  tick()
}

/* ---------- OneBot v12：事件轮询缓冲（HTTP get_latest_events） ---------- */
/* 与推送通道隔离：不管有没有 WS 订阅，事件都进这里，轮询方自己取走。
   取走即清空（drain），多个轮询方共享同一份缓冲——规范允许实现自定义并发语义。
   容量可用 FL_OB_EVENT_BUFFER 调整，0 表示关闭轮询（get_latest_events 恒返回空）。 */
const EVENT_BUFFER_MAX = (() => {
  const n = Number(process.env.FL_OB_EVENT_BUFFER)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1000
})()
let evBuf = []
let evWaiters = []
function bufferEvent (ev) {
  if (EVENT_BUFFER_MAX <= 0 || !ev) return
  evBuf.push(ev)
  while (evBuf.length > EVENT_BUFFER_MAX) evBuf.shift()
  if (evWaiters.length) {
    const waiters = evWaiters
    evWaiters = []
    for (const w of waiters) { try { w() } catch { /* 单个等待者出错不影响其它 */ } }
  }
}
/** 长轮询：缓冲为空时最多等 timeout 秒（规范未定上限，这里压到 60s） */
async function latestEvents (params) {
  const p = params || {}
  const limit = Math.max(0, Math.floor(Number(p.limit) || 0))
  const timeout = Math.min(60, Math.max(0, Number(p.timeout) || 0))
  if (!evBuf.length && timeout > 0) {
    await new Promise((resolve) => {
      let done = false
      const fin = () => { if (done) return; done = true; clearTimeout(t); resolve() }
      const t = setTimeout(fin, timeout * 1000)
      if (t.unref) t.unref()
      evWaiters.push(fin)
    })
  }
  let out = evBuf
  if (limit > 0 && out.length > limit) out = out.slice(-limit)
  evBuf = []
  return out
}

/* ---------- OneBot v12：文件上传 / 取回 ---------- */
async function uploadFileV12 (params) {
  const type = String(params.type || '').toLowerCase()
  const name = String(params.name || '').trim()
  let ref = ''
  let srcUrl = ''
  if (type === 'url') {
    if (!params.url) throw Object.assign(new Error('type=url 时必须传 url'), { retcode: 10003 })
    ref = srcUrl = String(params.url)
  } else if (type === 'path') {
    if (!params.path) throw Object.assign(new Error('type=path 时必须传 path'), { retcode: 10003 })
    ref = String(params.path)
  } else if (type === 'data') {
    if (!params.data) throw Object.assign(new Error('type=data 时必须传 data'), { retcode: 10003 })
    ref = 'base64://' + String(params.data)
  } else {
    throw Object.assign(new Error('type 只能是 url / path / data'), { retcode: 10004 })
  }
  const got = await mediaRef.materializeMedia(ref, { label: '文件', maxBytes: 200 << 20, timeoutMs: 60000 })
  if (!got.path || !fs.existsSync(got.path)) throw new Error('文件落地失败：' + (got.path || '(空)'))
  /* materializeMedia 的临时文件随时可能被清，登记表必须指向稳定副本 */
  fs.mkdirSync(filemap.uploadDir(), { recursive: true })
  try { filemap.pruneUploads(7) } catch { /* 清理失败不影响本次上传 */ }
  const id = filemap.newId()
  const ext = path.extname(name || got.path).slice(0, 16)
  const dest = path.join(filemap.uploadDir(), id + ext)
  fs.copyFileSync(got.path, dest)
  if (got.temp) { try { fs.unlinkSync(got.path) } catch {} }
  const buf = fs.readFileSync(dest)
  filemap.put(id, {
    path: dest,
    url: srcUrl,
    name: name || path.basename(dest),
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    size: buf.length
  })
  return { file_id: id }
}

async function getFileV12 (params) {
  const id = String(params.file_id || '')
  const rec = filemap.get(id)
  if (!rec) throw Object.assign(new Error('未知的 file_id：' + (id || '(空)')), { retcode: 10003 })
  const type = String(params.type || 'path').toLowerCase()
  const head = { name: rec.name, sha256: rec.sha256 }
  if (type === 'path') {
    if (!rec.path) throw Object.assign(new Error('该文件没有本地副本'), { retcode: 10004 })
    return { ...head, path: rec.path }
  }
  if (type === 'url') {
    if (!rec.url) throw Object.assign(new Error('该文件没有可用的 URL'), { retcode: 10004 })
    return { ...head, url: rec.url }
  }
  if (type === 'data') {
    if (!rec.path) throw Object.assign(new Error('该文件没有本地副本'), { retcode: 10004 })
    return { ...head, data: fs.readFileSync(rec.path).toString('base64') }
  }
  throw Object.assign(new Error('type 只能是 url / path / data'), { retcode: 10004 })
}

/** v12 动作入口：翻译动作名与参数 → 走既有 v11 实现 → 把响应整回 v12 形状 */
async function handleV12Action (action, params, echo) {
  const name = String(action || '')
  const base = (status, retcode, data, message) => ({ status, retcode, data, message, echo })
  try {
    if (name === 'get_latest_events') return base('ok', 0, await latestEvents(params || {}), '')
    if (name === 'get_supported_actions') return base('ok', 0, ob12.supportedActions(SUPPORTED_ACTIONS), '')
    if (name === 'upload_file') return base('ok', 0, await uploadFileV12(params || {}), '')
    if (name === 'get_file') return base('ok', 0, await getFileV12(params || {}), '')
    /* 名单外的动作直接回 10002：别把拼错的动作名丢给内核，
       那样只会拿到「消息服务未连接」这种和参数无关的错误 */
    if (!SUPPORTED_ACTIONS.includes(name) && !ob12.isV12Action(name) && !ACTION_ALIASES[name]) {
      return base('failed', 10002, null, `不支持的动作：${name}`)
    }
    const mapped = ob12.actionName(name)
    const p = ob12.actionParams(mapped, params || {})
    /* QQ 没有「消息里直接带文件」这条通道：file 段单独走文件上传动作 */
    if (mapped === 'send_msg' && ob12.hasSegment(p.message, 'file')) {
      const segs = Array.isArray(p.message) ? p.message : [p.message]
      if (segs.length !== 1) throw Object.assign(new Error('file 段不能和文字/图片等混排，请单独发送'), { retcode: 10007 })
      const fd = (segs[0] && segs[0].data) || {}
      const rec = filemap.get(String(fd.file_id || ''))
      if (!rec) throw Object.assign(new Error('未知的 file_id：' + String(fd.file_id || '')), { retcode: 10003 })
      const up = p.message_type === 'group'
        ? { group_id: p.group_id, file: rec.path, name: String(fd.file_name || rec.name || '') }
        : { user_id: p.user_id, file: rec.path, name: String(fd.file_name || rec.name || '') }
      const upResp = await handleActionInner(p.message_type === 'group' ? 'upload_group_file' : 'upload_private_file', up, echo)
      return ob12.shapeResponse('send_msg', upResp, { selfId: kernel.getSelfId(), now: Date.now() / 1000 })
    }
    /* v12 段必须先翻成 v11 段再进内核：mention / voice / file_id 这些内核不认，
       字符串消息也按「单个纯文本段」处理，避免被当成 CQ 码拆开 */
    if (mapped === 'send_msg') p.message = ob12.messageToV11(p.message, filemap.resolve)
    const run = () => handleActionInner(mapped, p, echo)
    const resp = p.self_id !== undefined && p.self_id !== null && String(p.self_id) !== ''
      ? await kernel.withAccount(String(p.self_id), run)
      : await run()
    return ob12.shapeResponse(mapped, resp, { selfId: kernel.getSelfId(), now: Date.now() / 1000 })
  } catch (e) {
    return base('failed', Number(e && e.retcode) || ob12.retcodeForError(e && e.message), null, String((e && e.message) || e))
  }
}

async function handleAction (action, params, echo, fmt) {
  /* fmt 由通信层给出：v12 连接、或 v12 独有动作名（send_message 等）走 v12 出口。
     v12 独有动作名不看连接格式——这些名字在 v11 里本来就不存在，不存在歧义 */
  if (fmt === 'v12' || ob12.isV12Action(action)) {
    return handleV12Action(action, params, echo)
  }
  /* OneBot 允许用 self_id 指定目标账号：专用分支不走通用 translate，
     这里把整个请求绑定到该账号，避免「指定 B 却操作了 A」 */
  const sid = params && params.self_id
  if (sid !== undefined && sid !== null && String(sid) !== '') {
    return kernel.withAccount(String(sid), () => handleActionInner(action, params, echo))
  }
  return handleActionInner(action, params, echo)
}

/* OneBot/NapCat 标准名 → 本端已有实现的别名。只收底层确实等价的，别造虚假 ok。 */
export const ACTION_ALIASES = {
  get_friends_with_category: 'get_friend_with_category',
  set_friends_category: 'set_friend_category',
  set_self_longnick: 'set_self_long_nick',
  get_qun_album_list: 'get_group_album_list',
  /* OneBot v12 口径 → v11 实现：v12 把动作名统一成 message/self_info 这套，
     参数字段（detail_type/mention 段）在 handleActionInner 里另做适配 */
  send_message: 'send_msg',
  delete_message: 'delete_msg',
  get_self_info: 'get_login_info',
  leave_group: 'set_group_leave',
  get_version: 'get_version_info',
  _del_group_notice: 'delete_group_notice',
  fetch_ptt_text: 'get_record_text',
  list_filesets: 'list_flash_filesets'
}

/* [QQ-MEDIA-TIMEOUT-1205] 图片/视频/语音要经 QQ 侧上传+转码，15s 常不够（实测 176KB 图连发两次都撞 1401 超时）→ 按消息类型放宽；纯文本仍 15s，别把真故障拖成半分钟 */
/* 标准动作统一交给 kernel 翻译层：它已经做了 member uid 转换、禁发名单检查、
   会话反查（messages 撤回/精华必须知道属于哪个群或好友）。这里再实现一遍会把它覆盖掉，
   之前 delete_msg 就因此变成恒失败、move_group_file 的源/目标目录还是反的。 */
const OB_DIRECT = {
  get_supported_actions: () => Promise.resolve({ ok: true, list: SUPPORTED_ACTIONS })
}

function mediaTimeoutOf (action, params) {
  const a = String(action)
  /* 视频/文件是分片上传：40MB 要几分钟，60000 会半途判超时（消息其实还在传） */
  if (/^(send_video|send_file|upload_group_file|upload_private_file)$/.test(a)) return 300000
  if (!/^send_/.test(a)) return 15000
  let flat = ''
  try { flat = JSON.stringify((params && params.message) ?? '') } catch { flat = '' }
  if (/"type":\s*"(video|file)"/.test(flat)) return 300000
  return /"type":\s*"(image|record)"/.test(flat) ? 60000 : 15000
}

async function handleActionInner (action, params, echo) {
  const orig = String(action || '')
  action = ACTION_ALIASES[action] || action
  /* v12 入参适配：send_message 用 detail_type 区分私聊/群聊（v11 是 message_type） */
  if (action === 'send_msg' && params && params.detail_type != null && params.message_type == null) {
    params = Object.assign({}, params, { message_type: params.detail_type })
  }
  const base0 = (status, retcode, data, message) => ({ status, retcode, data, message, echo })
  if (OB_DIRECT[action]) {
    try {
      const r = await OB_DIRECT[action](params && typeof params === 'object' ? params : {})
      return base0(r && r.ok ? 'ok' : 'failed', r && r.ok ? 0 : 1500, (r && (r.data ?? r.list)) ?? null, (r && r.msg) || '')
    } catch (e) {
      return base0('failed', 1500, null, String((e && e.message) || e))
    }
  }
  const st = kernel.status()
  const base = (status, retcode, data, message) => ({ status, retcode, data, message, echo })
  /* 群系统消息：内核给的是入群申请/邀请列表（seq/notify_type/event_type/target/invitor），
     直接透出去结构不对，客户端按 {invited_requests,join_requests} 读会全空。
     这里铺成 OneBot 口径，原始 notify_type/event_type 一并保留，让调用方自己细分。 */
  if (action === 'get_group_system_msg') {
    try {
      const mod = await import('./lab.js')
      const r = await mod.requestsList({})
      const rows = (r && r.data) || []
      const shapeOne = (x) => ({
        request_id: String(x.flag ?? x.seq ?? ''),
        requester_uin: Number(x.target_uin ?? (x.target && x.target.uin) ?? 0),
        requester_nick: String(x.target_name ?? (x.target && x.target.name) ?? ''),
        group_id: Number(x.group_id || 0),
        group_name: String(x.group_name || ''),
        message: String(x.comment || ''),
        checked: !!x.state,
        actor: Number(x.operator_uin ?? (x.operator && x.operator.uin) ?? 0),
        invitor_uin: Number(x.invitor_uin ?? (x.invitor && x.invitor.uin) ?? 0),
        invitor_nick: String(x.invitor_name ?? (x.invitor && x.invitor.name) ?? ''),
        notify_type: x.notify_type,
        event_type: x.event_type
      })
      /* 13/16 按「被邀请入群」归集，其余按加群申请；原始字段一并给出便于纠正 */
      const invited = rows.filter((x) => Number(x.notify_type) === 13 || Number(x.event_type) === 16).map(shapeOne)
      const joined = rows.filter((x) => !(Number(x.notify_type) === 13 || Number(x.event_type) === 16)).map(shapeOne)
      return base('ok', 0, { invited_requests: invited, join_requests: joined }, '')
    } catch (e) {
      return base('failed', 1500, null, String((e && e.message) || e))
    }
  }
  /* 单条消息转发：取原消息段在目标会话重发；合并转发卡取内容重新上传 */
  if (action === 'forward_friend_single_msg' || action === 'forward_group_single_msg') {
    try {
      const mid = params.message_id
      if (mid === undefined || mid === null || mid === '') return base('failed', 1400, null, '缺少 message_id')
      const isGroupTarget = action === 'forward_group_single_msg'
      const tgid = isGroupTarget ? num(params.group_id) : 0
      const tuid = isGroupTarget ? 0 : num(params.user_id)
      if (isGroupTarget ? !tgid : !tuid) return base('failed', 1400, null, isGroupTarget ? '缺少 group_id' : '缺少 user_id')
      if (isGroupTarget && kernel.isBlockedGroup(tgid)) return base('failed', 1400, null, `群 ${tgid} 在禁止发送名单内`)
      const gm = await handleActionInner('get_msg', { message_id: mid }, undefined)
      if (!gm || gm.status !== 'ok' || !gm.data) return base('failed', (gm && gm.retcode) || 1404, null, (gm && gm.message) || '找不到原消息')
      const segs = Array.isArray(gm.data.message) ? gm.data.message : []
      if (!segs.length) return base('failed', 1404, null, '原消息没有可转发的内容')
      const plain = []
      const fwdRefs = []
      for (const sg of segs) {
        if (!sg || !sg.type) continue
        if (sg.type === 'reply') continue
        if (sg.type === 'forward') { fwdRefs.push(String((sg.data && (sg.data.id ?? sg.data.res_id)) || '')); continue }
        if (sg.type === 'image') {
          const d = sg.data || {}
          let fl = String(d.url || d.file || '')
          if (fl) {
            /* 原图地址带 rkey 会过期/400：先经 media 现签下载到本地再发 */
            try {
              let og = true
              try { const mm = msgid.metaOf(mid); if (mm && Number(mm.chatType) === 1) og = false } catch {}
              const gi = await media.getMedia({ file: fl, kind: 'image', isGroup: og })
              if (gi && gi.file && fs.existsSync(gi.file)) fl = gi.file
            } catch (fe) {}
            plain.push({ type: 'image', data: { file: fl, summary: d.summary } })
          }
          continue
        }
        plain.push(sg)
      }
      const target = isGroupTarget ? { message_type: 'group', group_id: tgid } : { message_type: 'private', user_id: tuid }
      const sent = []
      if (plain.length) {
        const r1 = await handleActionInner('send_msg', Object.assign({}, target, { message: plain }), undefined)
        if (!r1 || r1.status !== 'ok') return base('failed', (r1 && r1.retcode) || 1500, null, (r1 && r1.message) || '转发失败')
        sent.push(r1)
      }
      for (const fid of fwdRefs) {
        if (!fid) continue
        const fr = await kernel.call('get_forward_msg', { res_id: fid }, 20000)
        if (!fr.ok) return base('failed', fr.retcode || 1500, null, '读取合并转发内容失败：' + (fr.err || ''))
        let fd = fr.ret
        try { fd = typeof fd === 'string' ? JSON.parse(fd) : fd } catch {}
        const nodes = Array.isArray(fd) ? fd : (fd && fd.nodes) || []
        if (!nodes.length) continue
        const msgs = nodes.map((n) => ({
          type: 'node',
          data: {
            user_id: num(n.uin) || 0,
            nickname: String(n.name || ''),
            content: Array.isArray(n.segments) ? n.segments : [{ type: 'text', data: { text: String(n.text || '') } }]
          }
        }))
        const r2 = await handleActionInner('send_msg', Object.assign({}, target, { message: [{ type: 'forward', data: { messages: msgs } }] }), undefined)
        if (!r2 || r2.status !== 'ok') return base('failed', (r2 && r2.retcode) || 1500, null, (r2 && r2.message) || '合并转发发送失败')
        sent.push(r2)
      }
      const data = sent.length === 1 ? sent[0].data : { messages: sent.map((x) => x.data) }
      return base('ok', 0, data, '')
    } catch (e) { return base('failed', 1500, null, String((e && e.message) || e)) }
  }

  /* 搜群 / 群成员搜索（内核 SearchService，只读） */
  if (action === 'search_group') {
    try {
      const kw = String(params.keyword ?? params.keyWords ?? params.key ?? '').trim()
      if (!kw) return base('failed', 1400, null, '缺少 keyword')
      const r = await kernel.call('search_group', { keyword: kw, count: Number(params.count) || 20, exact: !!params.exact }, 20000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, String(r.err || '搜索失败'))
      const d = typeof r.ret === 'string' ? JSON.parse(r.ret || '{}') : (r.ret || {})
      if (!d.ok) return base('failed', 1500, null, String(d.err || '搜索失败'))
      return base('ok', 0, (d.rows || []).map((x) => ({
        group_id: num(x.group_id),
        group_name: String(x.group_name || ''),
        member_count: num(x.member_count),
        max_member_count: num(x.max_member_count),
        group_memo: String(x.group_memo || ''),
        group_question: String(x.group_question || '')
      })), '')
    } catch (e) { return base('failed', 1500, null, String((e && e.message) || e)) }
  }
  if (action === 'search_group_member') {
    try {
      const gid = num(params.group_id)
      const kw = String(params.keyword ?? '').trim()
      if (!gid) return base('failed', 1400, null, '缺少 group_id')
      if (!kw) return base('failed', 1400, null, '缺少 keyword')
      const r = await kernel.call('search_group_member', { group_id: gid, keyword: kw }, 20000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, String(r.err || '搜索失败'))
      const d = typeof r.ret === 'string' ? JSON.parse(r.ret || '{}') : (r.ret || {})
      if (!d.ok) return base('failed', 1500, null, String(d.err || '搜索失败'))
      const out = (d.rows || []).map((m) => ({
        group_id: gid,
        user_id: num(m.user_id),
        uid: String(m.uid || ''),
        nickname: String(m.nickname || ''),
        card: String(m.card || ''),
        remark: String(m.remark || ''),
        role: normalizeRole(m.role) || 'member',
        title: String(m.title || ''),
        level: String(m.level || ''),
        join_time: num(m.join_time),
        last_sent_time: num(m.last_sent_time),
        shut_up_time: num(m.shut_up_time),
        hits: Array.isArray(m.hits) ? m.hits : []
      }))
      try { uidmap.backfill(d.rows || []) } catch {}
      return base('ok', 0, out, '')
    } catch (e) { return base('failed', 1500, null, String((e && e.message) || e)) }
  }
  /* 开发直通：默认关闭。既要挡别名 fl_eval，也要挡能直达内核调试能力的原始 action，
     否则只封一个对外名字等于没封。确实要临时 eval 时用 FL_DEV_EVAL=1 启动面板 */
  const DEV_ACTIONS = ['fl_eval', 'fl_status', 'dev_eval', 'probe_call', 'kernel_listen']
  if (DEV_ACTIONS.includes(action) && process.env.FL_DEV_EVAL !== '1') {
    return base('failed', 1403, null, '调试通道已关闭（需要时用 FL_DEV_EVAL=1 启动）')
  }
  if (action === 'fl_eval') {
    const r = await kernel.call('dev_eval', { js: String(params.js || '') }, 30000)
    return base(r.ok ? 'ok' : 'failed', r.ok ? 0 : 1500, r.ret ?? null, r.ok ? '' : String(r.err || r.msg || ''))
  }
  if (action === 'fl_status') {
    return base('ok', 0, { connected: !!st.connected, selfId: kernel.getSelfId() }, '')
  }
  if (action === 'get_version_info') {
    return base('ok', 0, { app_name: 'FrishLuna', app_version: '1.0', protocol_version: eventFormat === 'v12' ? 'v12' : 'v11', native: false })
  }
  if (action === 'get_login_info') {
    /* 外部客户端（AstrBot 等）连上后第一个请求就是它，用来认本号。
       多账号：客户端带 self_id 指名查询时必须返回那个账号的 uin —— 之前
       无条件读全局 selfId，导致非当前账号永远拿到主号，被误判掉线。 */
    const want = params && params.self_id
    const targeted = want !== undefined && want !== null && String(want) !== ''
    let uin = targeted ? kernel.getSelfIdFor(want) : kernel.getSelfId()
    /* 昵称必须真去问：以前只在 uin 为空时才查，导致恒回退到默认串，客户端里一直显示错的机器人名 */
    let nick = targeted ? '' : selfNick
    if (!uin || !nick) {
      const r = targeted ? await kernel.callOn(want, 'get_login_info', {}, 8000)
        : await kernel.call('get_login_info', {}, 8000)
      if (r.ok) {
        let j = null
        try { j = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { j = null }
        const u = j && (j.uin || j.user_id)
        if (u) {
          uin = num(u)
          if (!targeted) kernel.setSelfId(uin)
        }
        if (j && j.nick) {
          nick = String(j.nick)
          if (!targeted) selfNick = nick
        }
      }
    }
    if (!uin) return base('failed', 1404, null, '尚未获取到当前登录账号信息（QQ 刚登录完成），请稍后重试')
    const info = { user_id: uin, nickname: nick || 'FrishLuna' }
    /* v12 口径 get_self_info：附 user_name/user_displayname/platform（v11 字段保留） */
    if (orig === 'get_self_info') {
      info.user_name = info.nickname
      info.user_displayname = ''
      info.platform = 'qq'
    }
    return base('ok', 0, info)
  }
  if (action === 'get_status') {
    return base('ok', 0, { online: st.online, good: st.online, app_name: 'FrishLuna', app_version: '1.0', protocol_version: eventFormat === 'v12' ? 'v12' : 'v11' })
  }
  /* 能力自报：图片/语音/视频/文件 都能发（有的客户端先探这个再决定发什么段） */
  if (action === 'can_send_image' || action === 'can_send_record' || action === 'can_send_video' || action === 'can_send_file') {
    return base('ok', 0, { yes: true }, '')
  }
  /* 匿名禁言：OneBot 标准 action，上游未落实底层能力，纯协议兼容不依赖内核，
     任何状态都回 ok，避免标准客户端因「未实现」中断。 */
  if (action === 'set_group_anonymous_ban') return base('ok', 0, null, '')
  /* 在线客户端：QQ 只在设备上下线时推送，主动查询只回受理回执，因此走推送缓存 */
  if (action === 'get_online_clients') {
    try {
      const r = await kernel.call('onlineDevices', {}, 15000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      let d = null
      try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
      const raw = (d && d.raw) || null
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.devices) ? raw.devices : [])
      return base('ok', 0, {
        clients: list.map((x) => ({
          app_id: x.appId ?? x.app_id ?? 0,
          device_name: String(x.deviceName ?? x.device_name ?? ''),
          device_kind: String(x.deviceKind ?? x.device_kind ?? ''),
          client_type: x.clientType ?? x.client_type ?? 0
        }))
      }, d && d.empty ? String(d.hint || '') : '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_anonymous') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const r = await kernel.call('set_group_anonymous', { group_id: params.group_id, enable: params.enable !== false }, 20000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (!st.online) {
    // 未就绪时显式失败
    return base('failed', 1404, null, '消息服务未连接，操作未执行（请确认 QQ 已启动）')
  }

  /* 内核没有「单个群 / 单个成员」的读接口，只有整表。这两个 action 用整表过滤实现，
     不然客户端调一次就报「未实现的 action」。 */
  if (action === 'get_group_info') {
    const want = num(params.group_id)
    if (!want) return base('failed', 1400, null, '缺少 group_id')
    const r = await kernel.call('get_group_list', {}, 15000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    let d = null
    try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
    const hit = shapeRead('get_group_list', d).find((g) => g.group_id === want)
    if (!hit) return base('failed', 1404, null, `群 ${want} 不在本号群列表里`)
    /* 内核整表只给当前人数，上限被填成了 member_count；单群用 0x88D_0 补真上限 */
    try {
      const raw = await flash.oidb(0x88d, 0, Buffer.from(groupDetailReqHex(want), 'hex'))
      const detail = parseGroupDetail(raw.toString('hex'))
      if (detail && detail.max_member_count) hit.max_member_count = detail.max_member_count
    } catch { /* 详情取不到就保留整表值 */ }
    return base('ok', 0, hit, '')
  }
  /* 群详情扩展：走 OIDB 0x88D_0 直读，能覆盖未加入的群与整表没有的等级/建群时间/权限位。 */
  if (action === 'get_group_info_ex' || action === 'get_group_detail_info') {
    const gid = num(params.group_id)
    if (!gid) return base('failed', 1400, null, '缺少 group_id')
    try {
      const bodyHex = groupDetailReqHex(gid)
      const raw = await flash.oidb(0x88d, 0, Buffer.from(bodyHex, 'hex'))
      const d = parseGroupDetail(raw.toString('hex'))
      if (!d) return base('failed', 1404, null, `查不到群 ${gid} 的详情`)
      return base('ok', 0, d, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 加群设置 / 群搜索开关读值：同一条 0x88D_0，字段 7/24/25 与 82/83 */
  if (action === 'get_group_add_option' || action === 'get_group_search') {
    const gid = num(params.group_id)
    if (!gid) return base('failed', 1400, null, '缺少 group_id')
    try {
      const raw = await flash.oidb(0x88d, 0, Buffer.from(groupDetailReqHex(gid), 'hex'))
      const d = parseGroupDetail(raw.toString('hex'))
      if (!d) return base('failed', 1404, null, `查不到群 ${gid} 的详情`)
      if (action === 'get_group_add_option') {
        return base('ok', 0, { group_id: gid, add_type: d.add_type, group_question: d.question, group_answer: d.answer }, '')
      }
      return base('ok', 0, { group_id: gid, no_finger_open: d.no_finger_open, no_code_finger_open: d.no_code_finger_open }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* OneBot 标准名补全：公告 / 群文件夹 / 群头像别名 */
  if (action === '_send_group_notice' || action === 'send_group_notice') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const r = await kernel.call('send_group_notice', { group_id: params.group_id, content: params.content ?? params.text }, 30000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'create_group_file_folder') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const r = await kernel.call('create_group_folder', { group_id: params.group_id, name: params.name ?? params.folder_name }, 30000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      return base('ok', 0, r.ret ?? null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_portrait') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const r = await kernel.call('set_group_avatar', { group_id: params.group_id, file: params.file ?? params.image }, 60000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_member_info') {
    const gid = num(params.group_id)
    if (!gid) return base('failed', 1400, null, '缺少 group_id')
    const r = await kernel.call('get_group_member_list', { group_id: gid }, 15000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    let d = null
    try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
    const all = shapeRead('get_group_member_list', d, { group_id: gid })
    const qq = num(params.user_id)
    const uidHint = String(params.user_id ?? '')
    let uidMapped = ''
    if (qq) {
      const m = resolveUid(qq)
      if (m && m.ok) uidMapped = String(m.uid || '')
    }
    const hit = all.find((x) => (qq && x.user_id === qq) || (uidHint && x.uid === uidHint) || (uidMapped && x.uid === uidMapped))
    if (!hit) return base('failed', 1404, null, `群 ${gid} 里找不到成员 ${params.user_id ?? ''}`)
    if (qq) {
      try {
        const pr = await kernel.call('userProfile', { uin: qq }, 15000)
        if (pr.ok) {
          const pd = typeof pr.ret === 'string' ? JSON.parse(pr.ret) : pr.ret
          if (pd) {
            hit.qq_level = Number(pd.level || 0)
            if (pd.sex) hit.sex = pd.sex
            if (pd.age) hit.age = pd.age
            if (!hit.nickname && pd.nickname) hit.nickname = pd.nickname
          }
        }
      } catch { /* 资料查询失败不影响成员信息 */ }
    }
    return base('ok', 0, hit, '')
  }

  if (action === 'get_stranger_info' || action === 'get_user_info') {
    const qq = num(params.user_id ?? params.qq)
    if (!qq) return base('failed', 1400, null, '缺少 user_id')
    /* v12 get_user_info 要求 user_name/user_remark 字段；v11 名字一并保留 */
    if (qq === kernel.getSelfId()) {
      if (!selfNick) {
        try {
          const lr = await kernel.call('get_login_info', {}, 8000)
          if (lr.ok) {
            const lj = typeof lr.ret === 'string' ? JSON.parse(lr.ret) : lr.ret
            if (lj && lj.nick) selfNick = String(lj.nick)
          }
        } catch { /* 取不到昵称就留空 */ }
      }
      let sp = null
      try {
        const pr = await kernel.call('userProfile', { uin: qq }, 8000)
        if (pr.ok) sp = typeof pr.ret === 'string' ? JSON.parse(pr.ret) : pr.ret
      } catch { /* 取不到资料时保留基础字段 */ }
      const nick = (sp && sp.nickname) || selfNick || ''
      const slv = sp ? Number(sp.level || 0) : 0
      return base('ok', 0, {
        user_id: qq, uid: (sp && sp.uid) || '', qid: (sp && sp.qid) || '',
        nickname: nick, user_name: nick, remark: '', user_remark: '',
        sex: (sp && sp.sex) || 'unknown', age: (sp && sp.age) || 0,
        long_nick: (sp && sp.sign) || '', qq_level: slv, qqLevel: slv, level: slv
      }, '')
    }
    /* 资料走 OIDB 0xFE1_2，非好友也能查等级；好友列表只用来补备注 */
    let prof = null
    try {
      const pr = await kernel.call('userProfile', { uin: qq }, 15000)
      if (pr.ok) prof = typeof pr.ret === 'string' ? JSON.parse(pr.ret) : pr.ret
    } catch { /* 资料查询失败再走好友兜底 */ }
    let hit = null
    try {
      const r = await kernel.call('get_friend_list', {}, 8000)
      if (r.ok) {
        let d = null
        try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
        hit = shapeRead('get_friend_list', d).find((f) => f.user_id === qq) || null
      }
    } catch { /* 好友列表失败不影响陌生人资料 */ }
    if (!prof && !hit) return base('failed', 1404, null, `查不到 ${qq} 的资料：对方不是好友且暂无本地缓存`)
    const nick = (prof && prof.nickname) || (hit && hit.nickname) || ''
    const remark = (hit && hit.remark) || (prof && prof.remark) || ''
    const lv = prof ? Number(prof.level || 0) : 0
    return base('ok', 0, {
      user_id: qq,
      uid: (prof && prof.uid) || '',
      qid: (prof && prof.qid) || '',
      nickname: nick,
      user_name: nick,
      remark,
      user_remark: remark,
      sex: (prof && prof.sex) || 'unknown',
      age: (prof && prof.age) || 0,
      long_nick: (prof && prof.sign) || '',
      qq_level: lv,
      qqLevel: lv,
      level: lv
    }, '')
  }

  /* 媒体下载闭环（get_image/get_record/get_file/download_file） */

  if (action === 'get_image' || action === 'get_record' || action === 'get_file') {
    const kind = action === 'get_image' ? 'image' : (action === 'get_record' ? 'record' : 'file')
    try {
      const r = await media.getMedia({
        file: params.file,
        url: params.url ?? params.file_url,
        msg_id: params.msg_id ?? params.message_id,
        file_id: params.file_id ?? params.file_uuid,
        group_id: params.group_id,
        kind,
        isGroup: params.group_id != null || (params.user_id == null && params.is_group !== false),
        no_local: !!params.no_local
      })
      /* 语音转通用格式：format=wav|mp3（silk → wav → mp3） */
      if (action === 'get_record' && params.format && r && r.file) {
        const fmt = String(params.format).toLowerCase()
        if (fmt === 'wav' || fmt === 'mp3') {
          try {
            if (voice.isSilkBuf(fs.readFileSync(r.file))) {
              const wavPath = await voice.silkFileToWav(r.file)
              if (fmt === 'wav') { r.file = wavPath; r.format = 'wav'; r.file_size = fs.statSync(wavPath).size }
              else {
                const mp3Path = await voice.wavToMp3(wavPath)
                try { fs.unlinkSync(wavPath) } catch {}
                r.file = mp3Path; r.format = 'mp3'; r.file_size = fs.statSync(mp3Path).size
              }
            }
          } catch (e) { throw new Error('语音格式转换失败：' + (e && e.message ? e.message : e)) }
        }
      }
      if (params.base64 === true || String(params.base64) === 'true' || String(params.base64) === '1') {
        if (!r || !r.file) throw new Error('下载结果没有本地文件，无法返回 base64')
        r.base64 = fs.readFileSync(r.file).toString('base64')
      }
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 发语音：file 为本地 silk 路径（file:// 前缀也认），duration 秒 */
  if (action === 'send_record') {
    try {
      let file = String(params.file || '')
      if (!file) return base('failed', 1400, null, '缺少 file')
      if (file.startsWith('file://')) file = decodeURIComponent(file.slice(7))
      const r = await kernel.call('sendRecord', {
        group_id: params.group_id,
        user_id: params.user_id,
        file,
        duration: params.duration ? Number(params.duration) : undefined,
        peer_uid: params.peer_uid,
        voice_format: Number(params.voice_format || 1),
        dry_run: !!params.dry_run
      }, 120000)
      if (!r.ok) return base('failed', 1500, null, r.err || '发语音失败')
      return base('ok', 0, typeof r.ret === 'string' ? JSON.parse(r.ret) : (r.ret || {}), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 语音转文字：先按 msg_id 取整条消息（getMsg 不截断），从 pttElement 拼转写元信息 */
  if (action === 'get_record_text') {
    try {
      const raw = String(params.message_id ?? params.msg_id ?? '')
      if (!raw) return base('failed', 1400, null, '缺少 message_id')
      let kid = raw
      let chatType = params.group_id !== undefined ? 2 : 1
      let peer = String(params.group_id ?? params.user_id ?? '')
      if (!/^\d{15,}$/.test(raw)) {
        const km = msgid.toKernelId(raw)
        const m = msgid.metaOf(raw)
        if (km) kid = km
        if (m && m.peer) { chatType = Number(m.chatType) || chatType; peer = m.peer }
      }
      const r = await kernel.call('get_msg', { message_id: kid, group_id: chatType === 2 ? peer : undefined, user_id: chatType === 2 ? undefined : peer }, 20000)
      if (!r.ok) return base('failed', 1500, null, r.err || '取消息失败')
      let msg = null
      try { msg = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { msg = null }
      if (!msg) return base('failed', 1500, null, '消息内容解析失败')
      const els = Array.isArray(msg.elements) ? msg.elements : (typeof msg.elements === 'string' ? JSON.parse(msg.elements) : [])
      const ptt = (els.find((e) => e && e.pttElement) || {}).pttElement
      if (!ptt) return base('failed', 1500, null, '这条消息不是语音')
      /* 本地已有转写结果直接返回（QQ 客户端转过后 element.text 有值） */
      const localText = String(ptt.text || '')
      if (localText) {
        return base('ok', 0, { text: localText, message_id: String(msg.msgId || kid), source: 'local' })
      }
      /* 服务端不会自动转写（实测：不点按钮 translateStatus 恒为 0），只能读客户端已转好的结果。
       * status: 0=未转写 2=成功(text 有值) 3=失败(不可重试，需重发新语音) */
      const status = Number(ptt.translateStatus) || 0
      return base('failed', 1500, {
        message_id: String(msg.msgId || kid),
        translate_status: status,
        hint: status === 3 ? '上次转写失败，需重发新语音' : '未转写，请在 QQ 客户端点一次「转文字」'
      }, status === 3 ? '转写失败' : '未转写')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'download_file') {
    try { return base('ok', 0, await media.downloadFile({ url: params.url ?? params.file }), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 登录凭证（get_cookies / get_csrf_token / get_credentials）
   * 组合逻辑在 qzone.js credentials()（clientKey+pskey+bkn），OneBot 与实验台共用。
   * get_csrf_token 是 OneBot 标准名（返回 {token}）；get_csrf_tokens 是历史别名，
   * 两者都接受，字段同时给 token 与 bkn 以兼容不同客户端。 */
  if (action === 'get_cookies' || action === 'get_csrf_token' || action === 'get_csrf_tokens' || action === 'get_credentials') {
    try {
      const c = await qzone.credentials()
      if (action === 'get_cookies') return base('ok', 0, { cookies: c.cookies }, '')
      if (action === 'get_csrf_token' || action === 'get_csrf_tokens') {
        return base('ok', 0, csrfData(action, c), '')
      }
      return base('ok', 0, c, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群权限按位改：先经 0x88D_0 读当前 privilegeFlag，按 mask 合并后 0x89A_0 回写。 */
  const readPrivilegeFlag = async (gid) => {
    const raw = await flash.oidb(0x88d, 0, Buffer.from(groupDetailReqHex(gid), 'hex'))
    const d = parseGroupDetail(raw.toString('hex'))
    if (!d) throw new Error(`查不到群 ${gid} 的详情`)
    return d
  }
  if (action === 'set_group_member_permissions' || action === 'set_group_member_invite_policy' || action === 'set_group_new_member_history_visibility') {
    const gid = num(params.group_id)
    if (!gid) return base('failed', 1400, null, '缺少 group_id')
    if (kernel.isBlockedGroup(gid)) return base('failed', 1400, null, `群 ${gid} 在禁止发送名单内`)
    try {
      const d = await readPrivilegeFlag(gid)
      let s = null
      let hex = ''
      if (action === 'set_group_member_permissions') {
        const updates = [
          ['upload_album', params.allow_member_upload_album],
          ['temporary_session', params.allow_member_temporary_session],
          ['create_group', params.allow_member_create_group]
        ].filter(([, v]) => v !== undefined)
        if (!updates.length) return base('failed', 1400, null, '至少提供一个 allow_member_* 参数')
        let cur = d.privilege_flag
        for (const [perm, v] of updates) {
          s = memberPermissionSettings(cur, perm, !!v)
          cur = s.flag
          await flash.oidb(0x89a, 0, Buffer.from(memberPermissionBodyHex(gid, s), 'hex'))
        }
        return base('ok', 0, null, '')
      } else if (action === 'set_group_member_invite_policy') {
        s = invitePolicySettings(d.privilege_flag, params.policy)
        if (!s) return base('failed', 1400, null, 'policy 取值不合法')
        hex = invitePolicyBodyHex(gid, s)
      } else {
        s = historyVisibilitySettings(!!params.visible)
        hex = historyVisibilityBodyHex(gid, s)
      }
      await flash.oidb(0x89a, 0, Buffer.from(hex, 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_admin_settings') {
    const gid = num(params.group_id)
    if (!gid) return base('failed', 1400, null, '缺少 group_id')
    try {
      const d = await readPrivilegeFlag(gid)
      return base('ok', 0, {
        add_type: d.add_type,
        group_question: d.question,
        group_answer: d.answer,
        member_invite_policy: (() => {
          const bits = (d.privilege_flag >>> 0) & INVITE_MASK
          if ((bits & 0x04000000) !== 0) return 'disabled'
          if ((bits & 0x02000000) !== 0) return 'no_approval_under_100'
          if ((bits & 0x00100000) !== 0) return 'no_approval'
          return 'require_approval'
        })(),
        allow_member_upload_album: (d.privilege_flag & PERM_BITS.upload_album) === 0,
        allow_member_temporary_session: (d.privilege_flag & PERM_BITS.temporary_session) === 0,
        allow_member_create_group: (d.privilege_flag & PERM_BITS.create_group) === 0,
        new_member_history_visible: d.group_flag_ext4 === 1 || (d.group_flag_ext4 & 0x4) !== 0,
        no_finger_open: d.no_finger_open,
        no_code_finger_open: d.no_code_finger_open
      }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群加群选项 / 被搜索方式：OIDB 0x89A_0，settings 子消息按字段号区分。 */
  if (action === 'set_group_add_option') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const hex = groupAddOptionBodyHex(params.group_id, params.add_type, params.group_question, params.group_answer)
      await flash.oidb(0x89a, 0, Buffer.from(hex, 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_search') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const hex = groupSearchBodyHex(params.group_id, params.no_finger_open, params.no_code_finger_open)
      await flash.oidb(0x89a, 0, Buffer.from(hex, 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群专属头衔 / 退群：OIDB 直发（0x8FC_2 / 0x1097_1），body 由本层拼，走通用 OIDB 通道。 */
  if (action === 'set_group_special_title') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      const r0 = resolveUid(params.user_id)
      const uid = r0.ok ? r0.uid : String(params.user_id ?? '')
      await flash.oidb(0x8fc, 2, Buffer.from(specialTitleBodyHex(params.group_id, uid, params.special_title ?? ''), 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_leave') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    try {
      await flash.oidb(0x1097, 1, Buffer.from(leaveGroupBodyHex(params.group_id), 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 机器人加群选项（0xF00_3 写 / 0xEF0_1 读，uinForm），省略的参数保持不变。 */
  if (action === 'set_group_robot_add_option') {
    if (kernel.isBlockedGroup(params.group_id)) return base('failed', 1400, null, `群 ${params.group_id} 在禁止发送名单内`)
    const sw = params.robot_member_switch
    const ex = params.robot_member_examine
    if ((sw === undefined || sw === null) && (ex === undefined || ex === null)) return base('ok', 0, null, '')
    try {
      const r = await flash.oidb(0xf00, 3, Buffer.from(robotAddOptionWriteHex(params.group_id, sw, ex), 'hex'), true)
      const d = flash.rd(r)
      const result = d.num(2)
      if (result) return base('failed', 1500, null, `设置失败 result=${result}`)
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_robot_add_option') {
    try {
      const r = await flash.oidb(0xef0, 1, Buffer.from(robotAddOptionReadHex(params.group_id), 'hex'), true)
      const d = parseRobotAddOption(r.toString('hex'))
      if (!d) return base('failed', 1404, null, `群 ${params.group_id} 未返回加群选项`)
      if (d.result) return base('failed', 1500, null, `读取失败 result=${d.result}`)
      return base('ok', 0, { robot_member_switch: d.robot_member_switch, robot_member_examine: d.robot_member_examine }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 收藏（收藏夹，非表情）：微云 collector.fcg 自定义二进制信封，见 collection.js */
  if (action === 'get_collection_list') {
    try {
      const r = await collection.listCollection({ category: params.category, count: params.count })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 收藏表情：列表/删除走 Faceroam.OpReq 裸包；改备注/移到最前走 0x902e/0x902f OIDB（uinForm）。 */
  if (action === 'fetch_custom_face' || action === 'fetch_custom_face_detail' ||
      action === 'delete_custom_face' || action === 'modify_custom_face' || action === 'move_custom_face_to_front') {
    const uin = String(kernel.getSelfId() || '')
    if (!uin) return base('failed', 1404, null, '本号 uin 还没探到（QQ 刚启动时请稍候）')
    const sso = async (cmd, hex) => {
      const r = await kernel.call('sso_raw', { cmd, body_hex: hex }, 20000)
      if (!r.ok) throw new Error(`${cmd} 通道失败：${r.err || r.msg}`)
      const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
      return String((d && d.rawHex) || '')
    }
    try {
      if (action === 'fetch_custom_face' || action === 'fetch_custom_face_detail') {
        const raw = await sso('Faceroam.OpReq', customFaceListHex(uin))
        const ids = parseCustomFaceList(raw)
        const count = Math.max(0, num(params.count) || 10)
        const picked = ids.slice(0, count)
        if (action === 'fetch_custom_face') {
          const asId = String(params.return_type || 'url') === 'id'
          const data = asId ? picked : picked.map((id) => `https://p.qpic.cn/qq_expression/${uin}/${id}/0`)
          return base('ok', 0, data, '')
        }
        const details = picked.map((emojiId) => ({
          emoji_id: emojiId,
          resId: emojiId,
          url: `https://p.qpic.cn/qq_expression/${uin}/${emojiId}/0`,
          md5: md5FromEmojiId(emojiId),
          desc: ''
        }))
        return base('ok', 0, details, '')
      }
      if (action === 'delete_custom_face') {
        const emojiId = String(params.emoji_id ?? params.emojiId ?? '')
        if (!emojiId) return base('failed', 1400, null, 'emoji_id 不能为空')
        await sso('Faceroam.OpReq', customFaceDeleteHex(uin, emojiId))
        return base('ok', 0, null, '')
      }
      if (action === 'modify_custom_face') {
        const emojiId = String(params.emoji_id ?? params.emojiId ?? '')
        if (!emojiId) return base('failed', 1400, null, 'emoji_id 不能为空')
        const r = await flash.oidb(0x902e, 1, Buffer.from(customFaceModifyHex(emojiId, params.desc ?? ''), 'hex'), true)
        customFaceResultCheck(r.toString('hex'))
        return base('ok', 0, null, '')
      }
      /* move_custom_face_to_front：先读当前列表 → 0x902f 移动指令 → 0x902e opType=2 上传新顺序 */
      const emojiId = String(params.emoji_id ?? params.emojiId ?? '')
      if (!emojiId) return base('failed', 1400, null, 'emoji_id 不能为空')
      const ids = parseCustomFaceList(await sso('Faceroam.OpReq', customFaceListHex(uin)))
      const idx = ids.indexOf(emojiId)
      if (idx < 0) return base('failed', 1404, null, `收藏里没有这个表情：${emojiId}`)
      const reordered = ids.slice()
      reordered.splice(idx, 1)
      reordered.unshift(emojiId)
      customFaceResultCheck((await flash.oidb(0x902f, 1, Buffer.from(customFaceOrderHex(emojiId), 'hex'), true)).toString('hex'))
      customFaceResultCheck((await flash.oidb(0x902e, 1, Buffer.from(customFaceMoveHex(reordered), 'hex'), true)).toString('hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* ================= P14：互动（点赞 / 贴表情 / 表情名单 / 资料写入） ================= */

  /* OneBot message_id → 群号 / 消息序号 / wire random。
     贴表情只认 seq；精华要 seq+random（payload 侧自己回读，见 ops.js essenceParam）。 */
  async function locateGroupMsg (mid) {
    const kid = msgid.toKernelId(mid)
    if (!kid) throw new Error(`message_id ${mid} 不在本机映射表里（先拉一次历史或重新获取消息）`)
    const meta = msgid.metaOf(mid)
    const gid = num(meta && meta.peer)
    if (!gid || num(meta && meta.chatType) !== 2) throw new Error(`message_id ${mid} 不属于群消息，无法定位`)
    const r = await kernel.call('get_group_msg_history', { group_id: gid, count: 50 }, 15000)
    if (!r.ok) throw new Error(`读取群 ${gid} 历史失败：${r.err || r.msg}`)
    let d = r.ret
    if (typeof d === 'string') { try { d = JSON.parse(d) } catch { d = null } }
    const hit = arrOf(d).find((m) => String(m.msgId ?? '') === String(kid))
    if (!hit) throw new Error(`群 ${gid} 最近 50 条里找不到这条消息，取不到消息序号`)
    let emojiLikes = []
    try { emojiLikes = JSON.parse(hit.emojiLikes || '[]') } catch { emojiLikes = [] }
    return { group: gid, seq: num(hit.msgSeq), random: num(hit.msgRandom), emojiLikes }
  }

  /* 资料卡点赞：先走会话方法，失败再按 uid 直发 0x7E5_104（服务端只认 uid 形式）。 */
  if (action === 'send_like') {
    const qq = num(params.user_id)
    if (!qq) return base('failed', 1400, null, '缺少 user_id')
    try {
      const r = await kernel.call('send_like', { user_id: qq, times: params.times }, 15000)
      if (r.ok) return base('ok', 0, null, '')
      const m = resolveUid(qq)
      const uid = m && m.ok ? String(m.uid || '') : ''
      if (!uid) return base('failed', 1404, null, `查不到 ${qq} 的账号标识，点赞未执行`)
      await flash.oidb(0x7e5, 104, Buffer.from(likeBodyHex(uid, params.times), 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群消息贴表情：贴优先内核方法，撤销与兜底都走 0x9082（sub 1 贴 / 2 撤）。 */
  if (action === 'set_msg_emoji_like' || action === 'set_group_reaction') {
    const code = normalizeEmojiCode(params.emoji_id ?? params.code ?? params.reaction_id ?? '')
    const isSet = params.set === undefined ? true : !!params.set
    if (!code) return base('failed', 1400, null, '缺少 emoji_id')
    if (!params.message_id) return base('failed', 1400, null, '缺少 message_id')
    try {
      if (isSet) {
        const r = await kernel.call('set_msg_emoji_like', { message_id: params.message_id, emoji_id: code, set: true }, 20000)
        if (r.ok) return base('ok', 0, null, '')
      }
      const loc = await locateGroupMsg(params.message_id)
      await flash.oidb(0x9082, isSet ? 1 : 2, Buffer.from(reactionBodyHex(loc.group, loc.seq, code, params.emoji_type), 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 表情点赞名单（谁贴了这个表情）0x9083_1 */
  if (action === 'get_msg_emoji_likes' || action === 'get_group_msg_emoji_likes') {
    if (!params.message_id) return base('failed', 1400, null, '缺少 message_id')
    try {
      const code = normalizeEmojiCode(params.emoji_id ?? params.reaction_id ?? '')
      const loc = await locateGroupMsg(params.message_id)
      /* 内核方法签名固定 7 参，比裸包稳；失败再退回 0x9083_1 */
      const kr = await kernel.call('emoji_likes_list', {
        group_id: loc.group,
        msgSeq: String(loc.seq),
        emoji_id: code,
        emoji_type: params.emoji_type,
        cookie: params.cookie,
        count: params.count
      }, 15000)
      if (kr.ok) {
        let kd = kr.ret
        try { kd = typeof kd === 'string' ? JSON.parse(kd) : kd } catch { kd = null }
        if (kd && Array.isArray(kd.users)) return base('ok', 0, kd, '')
      }
      const hex = emojiLikesReqHex(loc.group, loc.seq, code, params.emoji_type, params.cookie, params.count)
      const raw = await flash.oidb(0x9083, 1, Buffer.from(hex, 'hex'), !!params.uin_form)
      const out = parseEmojiLikes(raw.toString('hex'))
      if (params.debug) out._raw = raw.toString('hex').slice(0, 400)
      return base('ok', 0, out, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 一条消息上已贴了哪些表情：真相在消息对象自带的 emojiLikesList 里。
     0x9084_1 回的是「最近用过的表情目录」（全局），拿它当单条表情汇总是错的。 */
  if (action === 'get_group_reaction_summary' || action === 'get_msg_reactions') {
    if (!params.message_id) return base('failed', 1400, null, '缺少 message_id')
    try {
      const loc = await locateGroupMsg(params.message_id)
      const list = Array.isArray(loc.emojiLikes) ? loc.emojiLikes : []
      const out = list.map((e) => ({
        emoji_id: String(e.emojiId ?? e.emoji_id ?? ''),
        emoji_type: num(e.emojiType ?? e.emoji_type),
        count: num(e.count ?? e.emojiCount),
        last_reaction_time: num(e.lastReactionTime)
      })).filter((e) => e.emoji_id)
      return base('ok', 0, out, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 最近用过的表情目录 0x9084_1（全局，与具体消息无关） */
  if (action === 'get_recent_emoji_catalog') {
    try {
      const raw = await flash.oidb(0x9084, 1, Buffer.from(reactionSummaryReqHex(num(params.group_id), 0), 'hex'))
      return base('ok', 0, parseReactionSummary(raw.toString('hex')), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 资料写入 0x112A_2：签名（tag 102）、昵称（20002）、个人说明（102）、性别（20009） */
  if (action === 'set_self_long_nick' || action === 'set_qq_profile') {
    const uin = String(kernel.getSelfId() || '')
    if (!uin) return base('failed', 1404, null, '本号 uin 还没探到（QQ 刚启动时请稍候）')
    try {
      if (action === 'set_self_long_nick') {
        const nick = params.longNick ?? params.long_nick
        if (nick === undefined) return base('failed', 1400, null, '缺少 longNick')
        await flash.oidb(0x112a, 2, Buffer.from(selfLongNickHex(uin, nick), 'hex'))
        return base('ok', 0, null, '')
      }
      const note = params.personal_note ?? params.personalNote
      if (params.nickname === undefined && note === undefined && params.sex === undefined) {
        return base('failed', 1400, null, '昵称 / 个人说明 / 性别 至少给一个')
      }
      let sex
      if (params.sex !== undefined) {
        const raw = String(params.sex).toLowerCase()
        const idx = ['male', 'female', 'unknown'].indexOf(raw)
        if (idx >= 0) sex = idx
        else {
          const n = Number(raw)
          sex = Number.isFinite(n) ? n : 2
        }
      }
      const hex = setProfileHex(uin, { nickname: params.nickname, personalNote: note, sex })
      await flash.oidb(0x112a, 2, Buffer.from(hex, 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 换个人头像：本地路径 / base64:// / http 链接都收，上传走 cmdId 90 */
  if (action === 'set_qq_avatar' || action === 'set_avatar') {
    let file = String(params.file ?? params.path ?? '')
    let b64 = String(params.base64 ?? '')
    if (!file && !b64) return base('failed', 1400, null, '缺少 file（本地路径 / base64:// / http 链接）')
    try {
      if (file.startsWith('base64://')) { b64 = file.slice(9); file = '' } else if (/^https?:\/\//i.test(file)) {
        const d = await media.downloadFile({ url: file })
        file = d.file
      } else file = filePathOf(file)
      const r = await kernel.call('set_qq_avatar', b64 ? { base64: b64 } : { file }, 60000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      let d = r.ret
      try { d = typeof d === 'string' ? JSON.parse(d) : d } catch { /* 原样返回 */ }
      return base('ok', 0, d, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'send_custom_face') {
    try {
      if ((params.group_id === undefined) === (params.user_id === undefined)) {
        return base('failed', 1400, null, 'group_id 与 user_id 必须二选一')
      }
      const emoji = String(params.emoji_id ?? params.emoji ?? params.md5 ?? '').trim()
      if (!emoji) return base('failed', 1400, null, '缺少 emoji_id')
      const uin = String(kernel.getSelfId() || '')
      if (!uin) return base('failed', 1404, null, '本号 uin 还没探到（QQ 刚启动时请稍候）')
      let emojiId = emoji
      if (/^[0-9a-fA-F]{32}$/.test(emoji)) {
        /* 传 MD5：拉收藏表情列表，按 md5FromEmojiId 匹配出完整 ID */
        const sr = await kernel.call('sso_raw', { cmd: 'Faceroam.OpReq', body_hex: customFaceListHex(uin) }, 20000)
        if (!sr.ok) return base('failed', 1500, null, '读取收藏表情失败：' + (sr.err || ''))
        const sd = typeof sr.ret === 'string' ? JSON.parse(sr.ret || '{}') : (sr.ret || {})
        const ids = parseCustomFaceList(String(sd.rawHex || ''))
        const hit = ids.find((id) => md5FromEmojiId(id).toLowerCase() === emoji.toLowerCase())
        if (!hit) return base('failed', 1404, null, '收藏表情里没有这个 MD5')
        emojiId = hit
      }
      const url = 'https://p.qpic.cn/qq_expression/' + uin + '/' + emojiId + '/0'
      /* 内核直传 http 图被拒（170019003 verify identify fail），先落本地再发 */
      let fileForSend = url
      try {
        const dl = await media.downloadFile({ url })
        if (dl && dl.file) fileForSend = String(dl.file)
      } catch (e) {}
      const isGroup = params.group_id !== undefined
      const r = await handleActionInner('send_msg', {
        message_type: isGroup ? 'group' : 'private',
        group_id: isGroup ? params.group_id : undefined,
        user_id: isGroup ? undefined : params.user_id,
        message: [{ type: 'image', data: { file: fileForSend, sub_type: 1, summary: '[动画表情]' } }]
      }, undefined)
      if (fileForSend !== url) { try { fs.unlinkSync(fileForSend) } catch {} }
      if (!r || r.status !== 'ok') return base('failed', (r && r.retcode) || 1500, null, (r && r.message) || '发送失败')
      return r
    } catch (e) { return base('failed', 1500, null, String((e && e.message) || e)) }
  }
  /* 添加收藏表情：本地路径 / base64:// / http 链接都收，两段上传在 payload 侧完成 */
  if (action === 'add_custom_face') {
    let file = String(params.file ?? params.path ?? params.url ?? '')
    let b64 = String(params.base64 ?? '')
    if (!file && !b64) return base('failed', 1400, null, '缺少 file（本地路径 / base64:// / http 链接）')
    try {
      if (file.startsWith('base64://')) { b64 = file.slice(9); file = '' } else if (/^https?:\/\//i.test(file)) {
        const d = await media.downloadFile({ url: file })
        file = d.file
      } else file = filePathOf(file)
      const r = await kernel.call('add_custom_face', b64 ? { base64: b64 } : { file }, 120000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      let d = r.ret
      try { d = typeof d === 'string' ? JSON.parse(d) : d } catch { /* 原样返回 */ }
      return base('ok', 0, d, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群待办三件套 0xF90_1/2/3：seq 直接给，或 message_id 由面板换算 */
  if (action === 'set_group_todo' || action === 'complete_group_todo' || action === 'cancel_group_todo') {
    try {
      let seq = num(params.seq ?? params.msg_seq)
      if (!seq && params.message_id) {
        const loc = await locateGroupMsg(params.message_id)
        seq = loc.seq
      }
      if (!seq) return base('failed', 1400, null, '需要 message_id 或 seq')
      const sub = action === 'set_group_todo' ? 1 : (action === 'complete_group_todo' ? 2 : 3)
      await flash.oidb(0xF90, sub, Buffer.from(todoBodyHex(params.group_id, seq), 'hex'))
      return base('ok', 0, null, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群当前待办横幅 0x9474_0 */
  if (action === 'get_group_todo_list') {
    if (!params.group_id) return base('failed', 1400, null, '缺少 group_id')
    try {
      const raw = await flash.oidb(0x9474, 0, Buffer.from(todoListReqHex(params.group_id), 'hex'))
      return base('ok', 0, { group_id: num(params.group_id), todos: parseTodoList(raw.toString('hex')) }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 单向好友（屏蔽名单）0xE17_0：wire 名非标准，必须显式覆盖 */
  if (action === 'get_unidirectional_friend_list') {
    try {
      let uin = num(kernel.getSelfId())
      if (!uin) {
        const r = await kernel.call('get_login_info', {}, 8000)
        if (r.ok) {
          let j = null
          try { j = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { j = null }
          if (j && (j.uin || j.user_id)) uin = num(j.uin || j.user_id)
        }
      }
      if (!uin) return base('failed', 1404, null, '尚未获取到当前登录账号信息（QQ 刚登录完成），请稍后重试')
      const raw = await flash.oidb(0xE17, 0, Buffer.from(unidirectionalReqHex(uin), 'hex'), false, 'MQUpdateSvc_com_qq_ti.web.OidbSvc.0xe17_0')
      return base('ok', 0, parseUnidirectional(raw.toString('hex')), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 好友移动分组 0x1255_0（2001002 幂等成功） */
  if (action === 'set_friend_category') {
    try {
      return base('ok', 0, await extended.setFriendCategory(params.user_id, params.category_id ?? params.categoryId), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 好友按分组归组（NapCat 扩展）：payload 的好友行已带 category / category_id */
  if (action === 'get_friend_with_category') {
    try {
      const r = await kernel.call('get_friend_list', {}, 15000)
      if (!r.ok) throw new Error(r.err || 'friendList 通道失败')
      const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
      const rows = shapeFriendRows(d)
      return base('ok', 0, groupFriendsByCategory(rows), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 机器人号段（NapCat 扩展，0x496_0） */
  if (action === 'get_robot_uin_range') {
    try { return base('ok', 0, await extended.robotUinRanges(), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 当前媒体 rkey（NapCat 扩展） */
  if (action === 'get_rkey') {
    try { return base('ok', 0, { rkey: await media.rkeyValues() }, '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  /* 清缓存（OneBot 11 标准）：只清 7 天前的媒体下载缓存并作废 rkey 缓存 */
  if (action === 'clean_cache') {
    try { return base('ok', 0, await media.cleanCache(7), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群文件下载直链（0x6D6_2）：file_id 从 get_group_file_list 拿 */
  if (action === 'get_group_file_url') {
    try {
      const r = await flash.groupFileUrl({
        group: params.group_id,
        file_id: params.file_id ?? params.fileId,
        bus_id: params.bus_id ?? params.busId
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群文件重命名（0x6D6_4 纯 OIDB）：内核 renameGroupFile 对旁挂会话恒拒，改走 OIDB 通道 */
  if (action === 'set_group_file_name' || action === 'rename_group_file') {
    try {
      const r = await flash.groupFileRename({
        group: params.group_id,
        file_id: params.file_id ?? params.fileId ?? params.uuid,
        new_name: params.new_name ?? params.name ?? params.file_name,
        folder_id: params.folder_id ?? params.parent_folder
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 戳一戳统一入口：带 group_id 戳群成员，否则戳好友 */
  if (action === 'send_poke') {
    const inner = params.group_id !== undefined ? 'group_poke' : 'friend_poke'
    const r = await kernel.call(inner, params)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    return base('ok', 0, {}, '')
  }

  /* ============ OneBot/NapCat 标准补齐（共享底层，纯参数适配） ============ */

  /* 群文件系统信息：0x6D8_2 文件数 + 0x6D8_3 容量，分别查询后合并 */
  if (action === 'get_group_file_system_info') {
    try {
      const flash = await import('./flash.js')
      const r = await flash.groupFileSysInfo(params.group_id)
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群根目录 / 指定文件夹文件列表：复用 0x6D8_1，按 folder_id 归位 */
  if (action === 'get_group_root_files' || action === 'get_group_files_by_folder') {
    try {
      const flash = await import('./flash.js')
      const folder = action === 'get_group_root_files' ? '/' : (params.folder_id ?? params.folder ?? '/')
      const r = await flash.groupFileList({
        group: params.group_id,
        folder,
        start: params.start_index ?? params.start ?? 0,
        count: params.count ?? 100
      })
      const files = (r.items || []).filter((x) => x.type === 'file').map((x) => ({
        group_id: num(params.group_id), file_id: x.file_id, file_name: x.file_name,
        busid: 102, file_size: x.size, upload_time: x.uploaded_time, dead_time: x.expire_time,
        modify_time: x.uploaded_time, download_times: x.downloaded_times,
        uploader: x.uploader_uin, uploader_name: x.uploader_name
      }))
      const folders = (r.items || []).filter((x) => x.type === 'folder').map((x) => ({
        group_id: num(params.group_id), folder_id: x.folder_id, folder_name: x.folder_name,
        create_time: 0, creator: x.creator_uin, create_name: x.creator_name,
        total_file_count: x.total_file_count, last_upload_time: 0, last_uploader: 0, last_uploader_name: ''
      }))
      return base('ok', 0, { files, folders, is_end: !!r.is_end }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 批量踢：逐个走内核 set_group_kick。单个失败（黑名单群/无权限）如实记录，
     不中断整批，也绝不能吞掉前面已成功的回执 */
  if (action === 'set_group_kick_members') {
    const gid = num(params.group_id)
    const ids = Array.isArray(params.user_ids) ? params.user_ids : (params.members || [])
    if (!gid || !ids.length) return base('failed', 1400, null, '缺少 group_id 或 user_ids')
    const results = []
    for (const uid of ids) {
      let ok = false
      let err = ''
      try {
        const r = await kernel.call('set_group_kick', { group_id: gid, user_id: uid, reject_add_request: params.reject_add_request })
        ok = !!r.ok
        if (!ok) err = String(r.err || r.msg || '')
      } catch (e) { err = String(e.message || e) }
      results.push({ user_id: num(uid), ok, ...(err ? { error: err } : {}) })
    }
    return base('ok', 0, { results }, '')
  }

  /* clientkey（NapCat 形状）：内核 0x102A_1 直接返回三件套 */
  if (action === 'get_clientkey') {
    const r = await kernel.call('get_client_key', {}, 15000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    let c = null
    try { c = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { c = null }
    return base('ok', 0, {
      clientKey: String((c && c.clientKey) || ''),
      expireTime: String((c && c.expireTime) || ''),
      keyIndex: String((c && c.keyIndex) || '19')
    }, '')
  }

  /* rkey 列表（NapCat 形状）：type 10 私聊 / 20 群聊，统一通道 0x9067 */
  if (action === 'get_rkey_server') {
    try {
      const v = await media.rkeyValues()
      return base('ok', 0, [
        { type: 10, rkey: v.rkey_private || v.rkey },
        { type: 20, rkey: v.rkey_group || v.rkey }
      ], '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 链接安全检查（占位，与上游一致恒 level=1） */
  if (action === 'check_url_safely') return base('ok', 0, { level: 1 }, '')
  if (action === 'nc_get_packet_status' || action === 'nc_get_user_status') return base('ok', 0, null, '')

  /* Qzone 网页 CGI + AI 语音（扩展 action） */

  if (action === 'get_qzone_msg_list') {
    try { return base('ok', 0, await qzone.getMsgList(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_qzone_msg_detail') {
    try { return base('ok', 0, await qzone.getMsgDetail(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_qzone_feeds') {
    try { return base('ok', 0, await qzone.getFeeds(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'send_qzone_msg' || action === 'publish_qzone_msg') {
    try { return base('ok', 0, await qzone.publish(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'delete_qzone_msg') {
    try { return base('ok', 0, await qzone.del(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_qzone_msg_right') {
    try { return base('ok', 0, await qzone.updateRight(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'like_qzone' || action === 'unlike_qzone') {
    try { return base('ok', 0, await qzone.like({ ...params, like: action === 'like_qzone' }), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'comment_qzone') {
    try { return base('ok', 0, await qzone.comment(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_qzone_ban') {
    try { return base('ok', 0, await qzone.setBlack(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'upload_qzone_image') {
    try { return base('ok', 0, await qzone.uploadImage(params), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_qzone_cookies') {
    try { return base('ok', 0, await qzone.cookiesDebug(), '') } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群相册：原生 trpc（QunAlbum.trpc.qzone.*，客户端 SSO 通道，不用网页 cookie）；传图仍是 HTTP 分片 */
  if (action === 'get_group_album_list') {
    try {
      const r = await groupAlbum.albumList({ group: params.group_id, attach_info: params.attach_info ?? params.attachInfo ?? '' })
      return base('ok', 0, r.albums.map((a) => ({
        album_id: a.album_id,
        album_name: a.name,
        pic_num: Number(a.upload_number) || 0,
        create_time: Number(a.create_time) || 0,
        last_upload_time: Number(a.last_upload_time) || 0,
        description: a.desc || '',
        owner: a.owner,
        owner_nick: (a.creator && a.creator.nick) || '',
        attach_info: r.attachInfo,
        has_more: r.hasMore
      })), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_album_media_list') {
    try {
      const r = await groupAlbum.mediaList({
        group: params.group_id,
        albumId: params.album_id ?? params.albumId,
        attachInfo: params.attach_info ?? params.attachInfo ?? ''
      })
      return base('ok', 0, { mediaList: r.mediaList, nextAttachInfo: r.nextAttachInfo }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_album_media_like' || action === 'cancel_group_album_media_like') {
    try {
      const r = await groupAlbum.likeMedia({
        group: params.group_id,
        albumId: params.album_id ?? params.albumId,
        batchId: params.batch_id ?? params.batchId,
        lloc: params.lloc ?? params.media_id ?? '',
        isLike: action === 'set_group_album_media_like'
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'del_group_album_media' || action === 'delete_group_album_media') {
    try {
      const r = await groupAlbum.deleteMedia({
        group: params.group_id,
        albumId: params.album_id ?? params.albumId,
        lloc: params.lloc ?? params.media_id
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'do_group_album_comment') {
    try {
      const r = await groupAlbum.commentMedia({
        group: params.group_id,
        albumId: params.album_id ?? params.albumId,
        lloc: params.lloc ?? params.media_id,
        content: params.content ?? params.text
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'upload_image_to_qun_album') {
    try {
      const r = await qzone.albumUploadImage({
        group: params.group_id,
        album_id: params.album_id,
        album_name: params.album_name,
        image: params.file ?? params.image
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群文件列表（0x6D8_1）：app 侧 flash.js OIDB 直查（旁挂 session 的列表接口不可用） */
  if (action === 'get_group_file_list') {
    try {
      const flash = await import('./flash.js')
      const r = await flash.groupFileList({
        group: params.group_id,
        folder: params.folder_id ?? params.folder ?? '/',
        start: params.start_index ?? 0,
        count: params.count ?? 50
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群文件上传（0x6D6 → Highway 71 → 0x6D9_4 publish；发送回执只有 fileId） */
  if (action === 'upload_group_file') {
    try {
      const r = await kernel.call('upload_group_file', params, 120000)
      if (!r.ok) throw new Error(r.err || r.msg || '上传失败')
      let j = null
      try { j = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { j = null }
      return base('ok', 0, { file_id: j && j.file_id, text: j && j.text }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'upload_video_to_qun_album') {
    try {
      const r = await qzone.albumUploadVideo({
        group: params.group_id,
        album_id: params.album_id,
        album_name: params.album_name,
        video: params.file ?? params.video
      })
      return base('ok', 0, { id: r.id, cover_photo_id: r.cover_photo_id, duration: r.duration, size: r.size }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 闪传（FlashTransfer / fileset） */

  if (action === 'create_flash_task') {
    try {
      const r = await flash.createFlashTask({ files: params.files ?? params.file, name: params.name })
      return base('ok', 0, { fileset_id: r.filesetId, count: r.count, size: r.size }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'send_flash_msg') {
    try {
      const r = await flash.sendFlashMsg({ fileset_uuid: params.fileset_id ?? params.fileset_uuid, group_id: params.group_id, user_id: params.user_id })
      /* 0x93d7 响应无 message_id（分享 fileset 非传统消息），返回 0 */
      return base('ok', 0, { message_id: 0, fileset_id: r.fileset_uuid }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'get_flash_file_list' || action === 'get_fileset_info') {
    try {
      const r = await flash.getFilesetInfo({ fileset_uuid: params.fileset_id ?? params.fileset_uuid })
      return base('ok', 0, r.files, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'get_share_link') {
    try {
      const r = await flash.getFilesetInfo({ fileset_uuid: params.fileset_id ?? params.fileset_uuid })
      const hit = (r.files || []).find((f) => f.share_url)
      if (!hit) return base('failed', 1500, null, 'fileset 里没有分享链接')
      return base('ok', 0, { share_url: hit.share_url }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'download_fileset' || action === 'get_flash_file_url') {
    try {
      const r = await flash.getFlashFileUrl({ fileset_uuid: params.fileset_id ?? params.fileset_uuid, file_index: params.file_index })
      return base('ok', 0, { url: r.url, file_name: r.file_name, file_id: r.file_id }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'get_fileset_id') {
    try {
      const r = await flash.getFilesetIdByCode({ share_code: params.share_code ?? params.code ?? params.url })
      return base('ok', 0, { fileset_id: r.fileset_uuid }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'list_flash_filesets') {
    try {
      const r = await flash.listFilesets()
      return base('ok', 0, r.filesets, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'delete_flash_file') {
    try {
      const r = await flash.deleteFlashFile({ fileset_uuid: params.fileset_id ?? params.fileset_uuid })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'rename_flash_file') {
    try {
      const r = await flash.renameFlashFile({ fileset_uuid: params.fileset_id ?? params.fileset_uuid, new_name: params.new_name ?? params.name })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 请求审批（OneBot 11 标准 + 扩展） */

  if (action === 'set_friend_add_request') {
    const approve = params.approve == null ? true : (params.approve === true || params.approve === 'true' || params.approve === 1 || params.approve === '1')
    try {
      const r = await approval.setFriendAddRequest({ flag: params.flag ?? params.uid ?? params.user_id, approve })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'set_group_add_request') {
    const approve = params.approve == null ? true : (params.approve === true || params.approve === 'true' || params.approve === 1 || params.approve === '1')
    try {
      const r = await approval.setGroupAddRequest({
        flag: params.flag, seq: params.seq ?? params.sequence,
        group_id: params.group_id, user_id: params.user_id,
        approve, reason: params.reason ?? ''
      })
      return base('ok', 0, r, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'get_group_requests' || action === 'get_group_request_list') {
    try {
      const r = await approval.getGroupRequests()
      return base('ok', 0, r.map((x) => ({
        group_id: x.group_id, group_name: x.group_name,
        user_id: x.target_uin, nickname: x.target_name,
        invitor_id: x.invitor_uin, operator_id: x.operator_uin,
        comment: x.comment, seq: x.seq, event_type: x.event_type,
        state: x.state, filtered: x.filtered, flag: x.flag
      })), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  if (action === 'get_ai_characters') {
    const r = await kernel.call('get_ai_characters', params, 30000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    try {
      const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
      return base('ok', 0, (d.categories || []).map((c) => ({
        type: c.category,
        characters: (c.voices || []).map((v) => ({
          character_id: v.voiceId,
          character_name: v.voiceDisplayName,
          preview_url: v.voiceExampleUrl
        }))
      })), '')
    } catch (e) { return base('failed', 1500, null, 'AI 语音角色列表解析失败：' + String(e.message || e)) }
  }

  if (action === 'get_ai_record') {
    const r = await kernel.call('get_ai_record', params, 60000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    try {
      const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
      /* 节点信息原样给出（fileUuid/fileSize/时长）；下载 URL 需要媒体 rkey，暂不提供 */
      return base('ok', 0, { node: d.node, polls: d.polls, status: d.status }, '')
    } catch (e) { return base('failed', 1500, null, 'AI 语音响应解析失败：' + String(e.message || e)) }
  }

  /* 群公告：读列表 / 删一条（网页接口，复用空间登录态）；发送走内核 OIDB */
  if (action === 'get_group_notice' || action === '_get_group_notice') {
    /* 内核 getQunNoticeList 只对群主/管理员生效（否则恒 10023），失败就换 qun.qq.com 网页接口 */
    let kernelErr = ''
    try {
      const kr = await kernel.call('qun_notice_list', { group_id: params.group_id, start: params.start, count: params.count }, 20000)
      if (kr && kr.ok) {
        let d = kr.ret
        try { d = typeof d === 'string' ? JSON.parse(d) : d } catch (e) { /* 非 JSON 就原样放回 */ }
        const code = Number(d && d.result)
        if (!code) {
          const notices = Array.isArray(d && d.notices) ? d.notices : []
          return base('ok', 0, { group_id: params.group_id, count: notices.length, notices, has_more: !!(d && d.has_more), attach_info: (d && d.attach_info) || '' }, '')
        }
        kernelErr = '内核返回 ' + code + (d.errMs ? '：' + d.errMs : '')
      } else {
        kernelErr = String((kr && (kr.err || kr.msg)) || '内核无响应')
      }
    } catch (e) { kernelErr = String((e && e.message) || e) }
    try {
      const r = await groupNotice.list({ group_id: params.group_id, start: params.start, count: params.count })
      return base('ok', 0, { group_id: params.group_id, count: r.count, notices: r.notices }, '')
    } catch (e) {
      const m = String((e && e.message) || e)
      /* 网页接口也失败时试横幅入口（普通成员可能可读），最后如实报两条路径的原因 */
      try {
        const br = await kernel.call('qun_banner_notice', { group_id: params.group_id }, 15000)
        if (br && br.ok) {
          let bd = br.ret
          try { bd = typeof bd === 'string' ? JSON.parse(bd) : bd } catch (e) {}
          return base('ok', 0, { via: 'banner', notices: [], notice_list_raw: bd }, '')
        }
      } catch (e) { /* 兜底失败按最终错误处理 */ }
      return base('failed', 1400, null, '读群公告失败：' + kernelErr + '；群官网接口：' + m)
    }
  }
  if (action === 'delete_group_notice') {
    try {
      await groupNotice.remove({ group_id: params.group_id, notice_id: params.notice_id || params.fid })
      return base('ok', 0, null, '')
    } catch (e) {
      return base('failed', 1500, null, String((e && e.message) || e))
    }
  }
  /* 重启：回执先发出去，延迟退出，supervisor 负责拉起 */
  if (action === 'set_restart') {
    const delay = Math.min(5000, Math.max(0, Number(params.delay) || 300))
    setTimeout(() => { try { process.exit(0) } catch (e) {} }, delay)
    return base('ok', 0, null, '')
  }

  if (action === 'send_group_ai_record') {
    /* 0x929B 合成完成时服务端自己把语音发进群。回执两步走：
       路径一：实时消息事件里 record 段 file_uuid 严格相等（当前事件缺原始元素，大概率落空）；
       路径二：降级扫群历史，按 node.info.md5 匹配文件名 <md5>.amr，注册映射表拿 int id。 */
    const r = await kernel.call('send_group_ai_record', params, 60000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    let d = null
    try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
    const uuid = d && d.node && d.node.fileUuid
    if (!uuid) return base('failed', 1500, null, 'AI 语音已合成，但未能获取到发送凭证')
    const gid = num(params.group_id)
    const md5 = d.node && d.node.info && d.node.info.md5
    let receipt = await waitAiVoiceReceipt(gid, uuid, 2500)
    if (!receipt && md5) receipt = await receiptViaHistory(gid, md5, 0)
    if (!receipt) {
      return base('failed', 1501, null, `AI 语音已发送进群，但暂未获取到消息确认`)
    }
    return base('ok', 0, { message_id: receipt.message_id, kernel_msg_id: receipt.kernelId || null }, '')
  }

  /* 扩展能力（extended.js） */

  if (action === 'send_xml') {
    try {
      const r = await kernel.call('send_xml', params, 30000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      let d = r.ret
      if (typeof d === 'string') { try { d = JSON.parse(d) } catch { /* 原样返回 */ } }
      /* 和别的 send_* 同口径：19 位内核 msgId 注册成 int32，客户端拿回执就能直接
         delete_msg / get_msg，不必再自己带群号 */
      if (d && d.message_id && /^\d{15,}$/.test(String(d.message_id))) {
        try {
          d.message_id = msgid.toOneBotId(String(d.message_id), {
            peer: String(params.group_id ?? params.user_id ?? ''),
            chatType: params.group_id !== undefined ? 2 : 1,
            account: kernel.getSelfId() ? String(kernel.getSelfId()) : ''
          })
        } catch { /* 映射失败保留原样，不阻塞回执 */ }
      }
      return base('ok', 0, d, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 推荐联系人卡片 / 小程序卡片（只取 JSON 不发送） */
  if (action === 'share_peer' || action === 'send_ark_share') {
    try {
      if (params.group_id !== undefined) return base('ok', 0, await extended.groupRecommendArk(params.group_id), '')
      if (params.user_id !== undefined) return base('ok', 0, await extended.buddyRecommendArk(params.user_id, params.phone_number), '')
      return base('failed', 1400, null, '需要 group_id 或 user_id')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'share_group_ex' || action === 'send_group_ark_share') {
    try { return base('ok', 0, await extended.groupRecommendArk(params.group_id), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_mini_app_ark') {
    try { return base('ok', 0, await extended.miniAppArk(params), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'send_tuwen_ark') {
    try { return base('ok', 0, await extended.tuwenArkSend(params), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* ---------- 补齐能力：群标签 / 管理员权限 / 群文件夹 / 群分享 / 可疑好友 / 杂项 / 系统表情 ---------- */
  if (action === 'get_group_tags') {
    try { return base('ok', 0, await extended.groupTags(params.group_class ?? params.groupClass), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'add_group_tag') {
    try { return base('ok', 0, await extended.addGroupTag(params.group_class ?? params.groupClass, params.name ?? params.tag), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'delete_group_tag') {
    try { return base('ok', 0, await extended.deleteGroupTag(params.group_class ?? params.groupClass, params.name ?? params.tag), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_remark') {
    try { return base('ok', 0, await extended.setGroupRemark(params.group_id, params.remark ?? params.card ?? ''), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_admin_permissions') {
    try { return base('ok', 0, await extended.groupAdminPermissions(params.group_id, params.user_id), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_admin_permissions') {
    try {
      return base('ok', 0, await extended.setGroupAdminPermissions(params.group_id, params.user_id, {
        recall_member_message: params.recall_member_message,
        kick_member: params.kick_member,
        kick_member_per_day: params.kick_member_per_day
      }), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_group_admin_receive_verify') {
    try { return base('ok', 0, await extended.setAdminReceiveVerify(params.group_id, params.user_id, params.enable !== false), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'delete_group_file_folder') {
    try { return base('ok', 0, await extended.deleteGroupFileFolder(params.group_id, params.folder_id ?? params.fid), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'rename_group_file_folder') {
    try { return base('ok', 0, await extended.renameGroupFileFolder(params.group_id, params.folder_id ?? params.fid, params.new_folder_name ?? params.name), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'trans_group_file') {
    try { return base('ok', 0, await extended.transGroupFile(params.group_id, params.file_id ?? params.fileId), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_private_file_url') {
    try { return base('ok', 0, await extended.getPrivateFileUrl(params.file_id ?? params.fileId, params.file_hash ?? params.fileHash ?? ''), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_share_link') {
    try { return base('ok', 0, await extended.groupShareLink(params.group_id, params.need_short_url !== false, params.additional_param ?? ''), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_doubt_friends_add_request') {
    try { return base('ok', 0, await extended.doubtFriends(params.count ?? 50), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_doubt_friends_add_request') {
    try { return base('ok', 0, await extended.handleDoubtFriendRequest(params.flag ?? params.uid, params.approve !== false), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_ignored_notifies' || action === 'get_group_ignore_add_request') {
    try {
      const list = await approval.getGroupRequests()
      const filtered = list.filter((x) => x.filtered)
      if (action === 'get_group_ignore_add_request') {
        return base('ok', 0, filtered.map((x) => ({
          request_id: x.seq, invitor_uin: x.invitor_uin, invitor_nick: x.invitor_name,
          group_id: x.group_id, message: x.comment, group_name: x.group_name,
          checked: x.state !== 1, actor: x.operator_uin, requester_nick: x.target_name
        })), '')
      }
      return base('ok', 0, filtered.map((x) => ({
        group_id: x.group_id, group_name: x.group_name, request_id: x.seq,
        requester_uin: x.target_uin, requester_nick: x.target_name, message: x.comment,
        checked: x.state !== 1, actor: x.operator_uin,
        invitor_uin: x.invitor_uin, invitor_nick: x.invitor_name, flag: x.flag
      })), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'translate_en2zh') {
    try { return base('ok', 0, await extended.translateEn2Zh(params.words), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'ocr_image' || action === '.ocr_image') {
    try { return base('ok', 0, await extended.ocrImage(params.image), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'request_decrypt_key') {
    try { return base('ok', 0, await extended.requestDecryptKey(params.db_path), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'click_inline_keyboard_button') {
    try { return base('ok', 0, await extended.clickInlineKeyboardButton(params.group_id, params.bot_appid, params.button_id, params.callback_data ?? '', params.msg_seq), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'send_packet' || action === '.send_packet') {
    const cmd = String(params.cmd || '')
    const data = String(params.data || '')
    if (!cmd) return base('failed', 1400, null, '缺少 cmd')
    if (!/^[0-9a-fA-F]*$/.test(data) || data.length % 2 !== 0) return base('failed', 1400, null, 'data 必须是偶数长度十六进制')
    try {
      const r = await kernel.call('sso_raw', { cmd, body_hex: data }, 20000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      let d = r.ret
      try { d = typeof d === 'string' ? JSON.parse(d) : d } catch {}
      if (params.rsp === false) return base('ok', 0, null, '')
      return base('ok', 0, (d && d.rawHex) || '', '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'fetch_sys_faces') {
    try { return base('ok', 0, await extended.sysFaces(!!params.refresh), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'fetch_face_entity') {
    try { return base('ok', 0, await extended.sysFaceEntity(params.face_id, !!params.refresh), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'search_sys_faces') {
    try { return base('ok', 0, await extended.sysFaceSearch(params.query), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'fetch_super_face_id') {
    try {
      const face = await extended.sysFaceEntity(params.face_id, !!params.refresh)
      return base('ok', 0, { is_super: !!(face && face.is_super) }, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === '_get_model_show') {
    const model = String(params.model || 'frishluna')
    return base('ok', 0, [{ variants: { model_show: model, need_pay: false } }], '')
  }
  if (action === '_set_model_show') return base('ok', 0, null, '')
  if (action === 'upload_forward_msg' || action === 'upload_foward_msg') {
    try {
      const r = await kernel.call('upload_forward_msg', params, 60000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      let d = r.ret
      try { d = typeof d === 'string' ? JSON.parse(d) : d } catch {}
      const rid = String((d && (d.resId || d.res_id)) || '')
      const out = { res_id: rid, forward_id: rid, message_id: 0 }
      if (params.group_id !== undefined && Number(params.group_id) > 0) out.group_id = Number(params.group_id)
      return base('ok', 0, out, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 表情回应：get_emoji_likes（聚合列表）/ fetch_emoji_like（分页结构） */
  if (action === 'get_emoji_likes' || action === 'fetch_emoji_like') {
    if (!params.message_id) return base('failed', 1400, null, '缺少 message_id')
    try {
      const loc = await locateGroupMsg(params.message_id)
      const code = normalizeEmojiCode(params.emoji_id ?? params.emojiId ?? params.reaction_id ?? '')
      if (!code) return base('failed', 1400, null, '缺少 emoji_id')
      const fetchPage = async (cookieStr, cnt) => {
        const kr = await kernel.call('emoji_likes_list', {
          group_id: loc.group, msgSeq: String(loc.seq), emoji_id: code,
          emoji_type: params.emoji_type, cookie: cookieStr, count: cnt
        }, 15000)
        if (!kr.ok) throw new Error(kr.err || '查询表情回应失败')
        let kd = kr.ret
        try { kd = typeof kd === 'string' ? JSON.parse(kd) : kd } catch {}
        if (!kd || !Array.isArray(kd.users)) throw new Error('表情回应响应为空')
        return kd
      }
      if (action === 'get_emoji_likes') {
        const all = []
        let cookie = ''
        for (let i = 0; i < 20; i++) {
          const kd = await fetchPage(cookie, 50)
          for (const u of kd.users) all.push({ user_id: String(u.user_id ?? u.uin ?? ''), nick_name: '' })
          if (kd.is_last || !kd.cookie || all.length >= 1000) break
          cookie = kd.cookie
        }
        return base('ok', 0, { emoji_like_list: all }, '')
      }
      const kd = await fetchPage(String(params.cookie || ''), Number(params.count) || 10)
      const out = {
        result: 0,
        errMsg: '',
        emojiLikesList: kd.users.map((u) => ({ tinyId: String(u.user_id ?? u.uin ?? ''), nickName: '', headUrl: '' })),
        cookie: kd.is_last ? '' : String(kd.cookie || ''),
        isLastPage: !!kd.is_last,
        isFirstPage: !params.cookie
      }
      return base('ok', 0, out, '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 群扩展查询 */
  if (action === 'get_group_at_all_remain') {
    try { return base('ok', 0, await extended.atAllRemain(params.group_id), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_shut_list') {
    /* 内核没有独立禁言列表命令，按成员表 shutUpTime（绝对到期秒）派生 */
    const gid = num(params.group_id)
    if (!gid) return base('failed', 1400, null, '缺少 group_id')
    const r = await kernel.call('get_group_member_list', { group_id: gid }, 20000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    let d = null
    try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
    const all = shapeRead('get_group_member_list', d, { group_id: gid })
    const nowSec = Math.floor(Date.now() / 1000)
    const list = all
      .filter((m) => Number(m.shut_up_timestamp ?? m.shutUpTime ?? 0) > nowSec)
      .map((m) => ({ user_id: m.user_id, nickname: m.nickname, shut_up_time: Number(m.shut_up_timestamp ?? m.shutUpTime) }))
    return base('ok', 0, list, '')
  }
  if (action === 'get_group_honor_info') {
    try { return base('ok', 0, await extended.groupHonorInfo(params.group_id, params.type), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_group_signed_list') {
    try { return base('ok', 0, await extended.groupSignedList(params.group_id), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'send_group_sign' || action === 'set_group_sign') {
    try { return base('ok', 0, await extended.groupSign(params.group_id), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 好友 / 资料扩展 */
  if (action === 'delete_friend') {
    try { return base('ok', 0, await extended.deleteFriend(params.user_id, params.block), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_friend_remark') {
    try { return base('ok', 0, await extended.setFriendRemark(params.user_id, params.remark), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_input_status') {
    try { return base('ok', 0, await extended.setInputStatus(params.user_id, params.event_type), '') }
    catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'get_profile_like') {
    try {
      return base('ok', 0, await extended.profileLike(
        params.user_id ?? kernel.getSelfId(),
        params.start,
        params.count ?? params.limit
      ), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_online_status') {
    try {
      return base('ok', 0, await extended.setOnlineStatus(params.status, params.ext_status, params.battery_status), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }
  if (action === 'set_diy_online_status') {
    try {
      return base('ok', 0, await extended.setDiyOnlineStatus(params.face_id, params.wording, params.face_type), '')
    } catch (e) { return base('failed', 1500, null, String(e.message || e)) }
  }

  /* 已读标记（内核 msgService 原生接口） */
  if (action === 'mark_group_msg_as_read') {
    const r = await kernel.call('mark_group_read', { group_id: params.group_id }, 10000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    return base('ok', 0, {}, '')
  }
  if (action === 'mark_private_msg_as_read') {
    const r = await kernel.call('mark_private_read', { user_id: params.user_id }, 10000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    return base('ok', 0, {}, '')
  }
  if (action === 'mark_msg_as_read') {
    /* 按 message_id 反查所属会话（群/私自动路由）；只给 target_id 时按群处理 */
    if (params.message_id) {
      let meta = null
      try { meta = msgid.metaOf(params.message_id) } catch {}
      if (meta && meta.peer) {
        const r = meta.chatType === 2
          ? await kernel.call('mark_group_read', { group_id: meta.peer }, 10000)
          : await kernel.call('mark_private_read', { user_id: meta.peer }, 10000)
        if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
        return base('ok', 0, {}, '')
      }
    }
    if (params.group_id !== undefined) {
      const r = await kernel.call('mark_group_read', { group_id: params.group_id }, 10000)
      if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
      return base('ok', 0, {}, '')
    }
    return base('failed', 1400, null, '需要 message_id（或 group_id）')
  }
  if (action === '_mark_all_as_read') {
    const r = await kernel.call('mark_read_all', {}, 10000)
    if (!r.ok) return base('failed', r.retcode || 1500, null, r.err)
    return base('ok', 0, {}, '')
  }

  /* 临时：原始 elements dump（语音字段核对）—— 必须在 kernel.call 前拦，未知 action 会被内核拒 */
  if (action === '_debug_raw_elements') {
    const hr = await kernel.call('get_group_msg_history', { group_id: params.group_id, count: params.count || 50 }, 20000)
    if (!hr.ok) return base('failed', 1500, null, hr.err || '取历史失败')
    let arr = []
    try { arr = typeof hr.ret === 'string' ? JSON.parse(hr.ret) : (hr.ret || []) } catch { arr = [] }
    const list = Array.isArray(arr) ? arr : (arr && arr.messages) || []
    const out = []
    for (const m of list) {
      if (/"pttElement":\s*\{/.test(JSON.stringify(m.elements || ''))) out.push({ msgId: m.msgId, elements: m.elements })
      if (out.length >= 2) break
    }
    return base('ok', 0, { total: list.length, hits: out.length, sample: out }, '')
  }

  /* 多账号：客户端带 self_id 就路由到那个账号，不带就当前账号 */
  const r = params && params.self_id
    ? await kernel.callOn(params.self_id, action, params, mediaTimeoutOf(action, params))
    : await kernel.call(action, params, mediaTimeoutOf(action, params))   /* [QQ-MEDIA-TIMEOUT-1205] 媒体放宽到 60s */
  if (r.ok) {
    let data
    try { data = JSON.parse(r.ret) } catch { data = r.ret }
    if (action === 'get_group_msg_history' || action === 'get_friend_msg_history') {
      /* 历史回 {messages: [...]}，空历史也给空数组不报错 */
      data = { messages: shapeRead(action, data, params) }
    } else if (action === 'get_forward_msg') {
      /* 合并转发内容：payload 回 {resId, nodes:[{uin,name,time,segments,text}]}。
         补 OneBot 标准 sender/message 字段，同时保留旧键兼容已有调用方 */
      const rawNodes = Array.isArray(data) ? data : (data && data.nodes) || []
      const nodes = rawNodes.map((n) => {
        if (!n || typeof n !== 'object') return n
        const segs = Array.isArray(n.segments) && n.segments.length
          ? n.segments
          : (n.text ? [{ type: 'text', data: { text: String(n.text) } }] : [])
        const uid = num(n.uin)
        return {
          ...n,
          sender: { user_id: uid, nickname: String(n.name || '') },
          message: segs,
          raw_message: String(n.text || '')
        }
      })
      data = { messages: nodes, res_id: data && data.resId }
    } else if (action.startsWith('send_')) {
      // 发送类把 int32 message_id 与 raw 回显都给出去。
      // payload 能带真内核 msgId（getLatestDbMsgs 回读），
      // 顺手注册进映射表，客户端拿 message_id 就能直接 delete_msg。
      data = await fillMediaReceipt(data, params)
      const sentKernelId = data && /^\d{15,}$/.test(String(data.message_id ?? '')) ? String(data.message_id) : ''
      data = typeof data === 'object' && data && data.message_id !== undefined ? data : { message_id: undefined, raw: data }
      if (data && data.message_id && /^\d{15,}$/.test(String(data.message_id))) {
        try {
          data.message_id = msgid.toOneBotId(String(data.message_id), {
            peer: String(params.group_id ?? params.user_id ?? ''),
            chatType: params.group_id !== undefined ? 2 : 1,
            /* 映射键按账号前缀隔离：与历史消息注册口径一致，多账号下同名内核 id 才不串 */
            account: kernel.getSelfId() ? String(kernel.getSelfId()) : ''
          })
        } catch { /* 映射失败保留原样，不阻塞回执 */ }
      }
      /* 延迟回读补发 message_sent：外部框架才能看到本号发出的消息 */
      scheduleSentEcho(action, params, sentKernelId)
    } else if (action === 'get_group_list') {
      data = shapeRead(action, data, params)
      try {
        const lim = await groupMemberLimits()
        if (lim.size) data = data.map((g) => (lim.get(g.group_id) ? { ...g, max_member_count: lim.get(g.group_id) } : g))
      } catch { /* 上限查询失败保留原值 */ }
    } else {
      data = shapeRead(action, data, params)
    }
    return base('ok', 0, data, '')
  }
  return base('failed', r.retcode || 1500, null, r.err)
}

/** 解析一行 "url [专用令牌]"：令牌跟在空格后，URL 里带的 access_token 优先 */
function parseEntry (line) {
  const s = String(line || '').trim()
  if (!s) return null
  const m = s.match(/^(\S+)(?:\s+(\S+))?$/)
  if (!m) return null
  return { url: m[1], token: m[2] || '' }
}

/** 同一条事件按目标格式展开：v11 原样、v12 转换、both 两帧 */
function framesFor (ev, fmt) {
  if (fmt === 'v12') {
    const v = ob12.toEvent(ev)
    return v ? [v] : []
  }
  if (fmt === 'both') {
    const v = ob12.toEvent(ev)
    return v ? [ev, v] : [ev]
  }
  return [ev]
}

function postEv (target, ev) {
  const url = target.url
  let u
  try { u = new URL(url) } catch { return }
  const isHttps = u.protocol === 'https:'
  const mod = isHttps ? https : http
  const headers = { 'Content-Type': 'application/json' }
  const t = target.token || target.qToken || token
  if (t) headers.Authorization = 'Bearer ' + t
  const maskUrl = () => url.replace(/access_token=[^&]+/, 'access_token=***')
  const sendOne = (body, primary) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const req = mod.request({
      hostname: u.hostname,
      port: Number(u.port) || (isHttps ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      method: 'POST',
      headers: { ...headers, 'Content-Length': payload.length },
      timeout: 5000
    }, (res) => {
      res.resume()
      if (res.statusCode && res.statusCode >= 400) {
        const n = primary ? bumpPostTries(url) : 0
        if (n && (n <= 2 || n % 20 === 0)) bus.warn('onebot', `事件上报收到 HTTP ${res.statusCode} ${maskUrl()}（第 ${n} 次）`)
      } else if (primary) postTries.delete(url)
    })
    req.on('timeout', () => { req.destroy(new Error('timeout')) })
    req.on('error', (e) => {
      /* 同址两帧（both）只记一次，避免计数翻倍 */
      const n = primary ? bumpPostTries(url) : 0
      if (n && (n === 1 || n % 20 === 0)) bus.warn('onebot', `事件上报失败 ${maskUrl()}（第 ${n} 次）: ${e.code || e.message || e}`)
    })
    req.end(payload)
  }
  const frames = framesFor(ev, target.format || eventFormat)
  frames.forEach((body, i) => sendOne(body, i === 0))
}

function broadcast (ev) {
  /* v12 事件轮询缓冲：与推送通道并行，不看有没有订阅者；关闭轮询时不做这次转换 */
  if (EVENT_BUFFER_MAX > 0) {
    try {
      const v12 = ob12.toEvent(ev)
      if (v12 && v12.type !== 'meta') bufferEvent(v12)
    } catch { /* 转换失败不影响推送 */ }
  }
  const cache = new Map()
  const frames = (fmt) => {
    if (!cache.has(fmt)) cache.set(fmt, framesFor(ev, fmt))
    return cache.get(fmt)
  }
  for (const c of wsClients) {
    for (const f of frames(c.format || eventFormat)) {
      try { c.sock.write(wsFrame(JSON.stringify(f))) } catch { /* 写失败由 close 统一清理 */ }
    }
  }
  for (const w of revSocks) {
    for (const f of frames(w.format || eventFormat)) {
      try { if (w.readyState === 1) w.send(JSON.stringify(f)) } catch { /* 断线由重连逻辑处理 */ }
    }
  }
  for (const p of netHttpClients) {
    if (p.enable === false) continue
    try { postEv(p, ev) } catch { /* 错误在 postEv 里记日志 */ }
  }
  /* 自定义 webhook（{type,data,ts} + X-Secret）：env 配置，与上面的标准上报并存 */
  try { pushHook.push(ev && ev.post_type, ev) } catch { /* 推送失败不影响主流程 */ }
}

/** 恒定时间比较：令牌校验不能走 ===（逐字节短路，长度/前缀可被计时侧信道逐段猜出） */
function tokenEq (a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length) {
    /* 长度不等也要跑一次比较，避免长度本身泄露 */
    crypto.timingSafeEqual(ba, ba)
    return false
  }
  return crypto.timingSafeEqual(ba, bb)
}

/** entryToken 有值用 entry，否则用统一令牌；都没设 = 仅回环放行 */
function authOk (req, url, entryToken) {
  const t = entryToken || token
  if (!t) return true
  const h = req.headers.authorization || ''
  if (h.startsWith('Bearer ') && tokenEq(h.slice(7), t)) return true
  if (tokenEq(url.searchParams.get('access_token'), t)) return true
  return false
}

/** 浏览器发起的跨站请求一律拒：本机网页以外来的 Origin 不可能是合法客户端 */
function crossSite (req) {
  const origin = String(req.headers.origin || '').trim()
  if (!origin) return false
  return !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin)
}

/* [BIGBODY-1205] 图片以 base64 内联时体积膨胀 4/3，1MB 上限会让 1.9MB 的图直接 socket hang up */
function readBody (req, limit = 16 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('body 过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function upgradeHandler (entry) {
  const handler = function (req, sock, head) {
    let url
    try { url = new URL(req.url, 'http://localhost') } catch {
      try { sock.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n') } catch {}
      sock.destroy(); return
    }
    if (crossSite(req)) {
      sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); sock.destroy(); return
    }
    if (!authOk(req, url, entry && entry.token)) {
      sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); sock.destroy(); return
    }
  const key = req.headers['sec-websocket-key']
  if (!key) { sock.destroy(); return }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  )
  const ownFmt = ob12.formatFromUrl(req.url) || (entry && entry.format) || ''
  const client = { sock, buf: Buffer.alloc(0), ownFmt, format: ownFmt || eventFormat }
  wsClients.add(client)
  sock.on('data', (c) => {
    /* 监听重建时被吊销的连接：即使还有残留数据也不许再发指令 */
    if (client.revoked) { try { sock.destroy() } catch {}; return }
    if (client.buf.length + c.length > WS_MAX_FRAME + 14) { sock.destroy(); return }
    client.buf = Buffer.concat([client.buf, c])
    let parsed
    try { parsed = wsParse(client.buf) } catch { sock.destroy(); return }
    const { frames, rest } = parsed
    client.buf = rest
    for (const f of frames) {
      if (f.opcode === 8) { sock.end(); return } // close
      if (f.opcode === 9) sock.write(wsCtrl(0xA, f.payload)) // ping→pong，回显载荷
      /* RFC6455 分片：opcode 0 续帧 + fin=0 首帧。主流 SDK 不分片，但按协议重组 */
      if (f.opcode === 0) {
        if (!client.fragmented) { sock.destroy(); return }
        if (client.fragmented.length + f.payload.length > WS_MAX_MESSAGE) { sock.destroy(); return }
        client.fragmented = Buffer.concat([client.fragmented, f.payload])
        if (f.fin) {
          f.opcode = client.fragmentOpcode
          f.payload = client.fragmented
          client.fragmented = null
          client.fragmentOpcode = 0
        } else continue
      } else if (f.opcode === 1 || f.opcode === 2) {
        if (client.fragmented) { sock.destroy(); return }
        if (!f.fin) {
          client.fragmented = f.payload
          client.fragmentOpcode = f.opcode
          continue
        }
      } else if (f.opcode !== 9 && f.opcode !== 10) { sock.destroy(); return }
      if (f.opcode === 1 || f.opcode === 2) {
        if (f.payload.length > WS_MAX_MESSAGE) { sock.destroy(); return }
        try {
          const req = JSON.parse(f.payload.toString('utf8'))
          handleAction(req.action || '', req.params || {}, req.echo, client.format)
            .then((resp) => sock.write(wsFrame(JSON.stringify(resp))))
            .catch((e) => sock.write(wsFrame(JSON.stringify({ status: 'failed', retcode: 1500, data: null, message: String(e.message), echo: req.echo }))))
        } catch { /* 非法 JSON 忽略该帧 */ }
      }
    }
  })
  sock.on('error', () => {})
  sock.on('close', () => wsClients.delete(client))
  // 接入即补一条 lifecycle
  try {
    const first = kernel ? lifecycleEv() : {}
    for (const f of framesFor(first, client.format)) sock.write(wsFrame(JSON.stringify(f)))
  } catch {}
  if (head && head.length) sock.emit('data', head)
  }
  return handler
}

function lifecycleEv () {
  return { post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: kernel.getSelfId(), time: Math.floor(Date.now() / 1000) }
}

/* 反向 WS 客户端（自写 RFC6455，带自定义握手头）
   aiocqhttp（AstrBot 的协议端）校验三个头：
     Authorization: Bearer <token>   —— 令牌放 URL query 它不认
     X-Client-Role: Universal        —— 缺了直接 400
     X-Self-ID: <uin>                —— 当 API 路由键用
   Node 全局 WebSocket 加不了自定义头，所以这里用 net/tls 手写握手与分帧：
   客户端帧必须掩码（wsClientFrame），服务端帧不掩码（wsParse 直接可解）。 */

import net from 'node:net'
import tls from 'node:tls'

function wsClientFrame (opcode, body) {
  const mask = crypto.randomBytes(4)
  const len = body.length
  let head
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, 0x80 | len])
  } else if (len < 65536) {
    head = Buffer.alloc(4)
    head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2)
  } else {
    head = Buffer.alloc(10)
    head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2)
  }
  const masked = Buffer.from(body)
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4]
  return Buffer.concat([head, mask, masked])
}

function connectReverse (entry) {
  const e = typeof entry === 'string' ? (parseEntry(entry) || { url: entry, token: '' }) : (entry || {})
  const urlStr = e.url || ''
  const entryToken = e.token || ''
  const entryName = e.name || ''
  const label = entryName ? entryName + ' ' : ''
  let dead = false
  let sock = null
  let reconTimer = null
  let buf = Buffer.alloc(0)
  let handshaken = false
  let selfIdSent = null
  const maskUrl = () => String(urlStr).replace(/access_token=[^&]+/, 'access_token=***')

  let u
  try { u = new URL(urlStr) } catch { bus.warn('onebot', '反向 WS 地址不合法: ' + label + maskUrl()); return }
  const secure = u.protocol === 'wss:'
  const port = Number(u.port) || (secure ? 443 : 80)
  const reqPath = (u.pathname || '/') + (u.search || '')
  const qToken = u.searchParams.get('access_token') || ''
  /* 优先级：URL 里带的 > 该连接专用令牌 > 统一令牌。
     令牌走 Authorization 头（不落 URL，不留日志明文），URL query 兼容老客户端 */
  const auth = qToken || entryToken || token

  /* revSocks 里放的是一个最小 API 句柄：{ readyState, send(line), selfIdSent, url } */
  const ownFmt = ob12.formatFromUrl(urlStr) || ob12.resolveFormat(e.format) || ''
  const api = {
    readyState: 0,
    selfIdSent: null,
    url: urlStr,
    ownFmt,
    format: ownFmt || eventFormat,
    send: (line) => { if (sock && handshaken) sock.write(wsClientFrame(0x1, Buffer.from(String(line), 'utf8'))) },
    _kick: () => { if (sock) { try { sock.end() } catch {} } },
    /* 主动关闭并禁止再重连（改配置/停服务用）；_kick 只是断开，cleanup 会安排重连 */
    close: () => {
      dead = true
      if (reconTimer) { clearTimeout(reconTimer); revTimers.delete(reconTimer); reconTimer = null }
      revSocks.delete(api)
      api.readyState = 0
      if (sock) { try { sock.destroy() } catch {} sock = null }
    }
  }
  revSocks.add(api)

  function scheduleReconnect () {
    if (!running || reconTimer) return
    reconTimer = setTimeout(() => {
      reconTimer = null
      revTimers.delete(reconTimer)
      if (running) connectReverse(e)
    }, 5000)
    revTimers.add(reconTimer)
  }

  function cleanup (why) {
    if (dead) return
    dead = true
    api.readyState = 0
    if (sock) { try { sock.destroy() } catch {} sock = null }
    revSocks.delete(api)
    if (running) {
      /* 外部客户端没起来时这里每 5 秒断一次：第一次警告，之后降到「详细」，
         否则控制台全是同一条重连，真正的运行日志被刷没了 */
      const n = (revTries.get(urlStr) || 0) + 1
      revTries.set(urlStr, n)
      /* 前 3 次逐条记，之后每分钟（12 次）留一条心跳式记录：
         既不丢「一直连不上」的事实，也不让同一句话淹掉整屏 */
      if (n <= 3 || n % 12 === 0) {
        const line = `反向 WS 断开${label ? ' ' + label : ''}${why ? '（' + why + '）' : ''} ${maskUrl()}，5 秒后重连` +
          (n > 1 ? `（第 ${n} 次尝试，外部程序启动后会自动连接）` : '')
        if (n === 1) bus.warn('onebot', line)
        else bus.debug('onebot', line)
      }
      scheduleReconnect()
    }
  }

  function handshake () {
    const key = crypto.randomBytes(16).toString('base64')
    const selfId = String(kernel.getSelfId() || 0)
    selfIdSent = selfId
    api.selfIdSent = selfId
    const headers = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${u.hostname}:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      'X-Client-Role: Universal',
      `X-Self-ID: ${selfId}`
    ]
    if (auth) headers.push(`Authorization: Bearer ${auth}`)
    sock.write(headers.join('\r\n') + '\r\n\r\n')
  }

  function onData (c) {
    buf = Buffer.concat([buf, c])
    if (!handshaken) {
      const idx = buf.indexOf('\r\n\r\n')
      if (idx < 0) {
        if (buf.length > 65536) cleanup('握手响应过大')
        return
      }
      const head = buf.subarray(0, idx).toString('utf8')
      const status = Number((head.split('\r\n')[0] || '').match(/\s(\d{3})\s/)?.[1] || 0)
      if (status !== 101) {
        cleanup('握手被拒 HTTP ' + status + (status === 401 ? '（令牌不对）' : status === 404 ? '（路径不对，通常应是 /ws）' : ''))
        return
      }
      buf = buf.subarray(idx + 4)
      handshaken = true
      api.readyState = 1
      /* 连上了：连续失败计数归零，下次再断又会重新警告 */
      revTries.delete(urlStr)
      bus.ok('onebot', `反向 WebSocket 已连接 ${label}${maskUrl()}（当前连接数：${revSocks.size}）`)
      drain()
      return
    }
    drain()
  }

  function drain () {
    let parsed
    try { parsed = wsParse(buf, false) } catch (e) {
      cleanup('服务端帧不合法：' + String((e && e.message) || e))
      return
    }
    const { frames, rest } = parsed
    buf = rest
    for (const f of frames) {
      if (f.opcode === 8) { cleanup('对端关闭'); return }
      if (f.opcode === 9) { sock.write(wsClientFrame(0xa, f.payload)); continue } // ping→pong
      if (f.opcode === 1 || f.opcode === 2) {
        const line = f.payload.toString('utf8')
        let req
        try { req = JSON.parse(line) } catch { continue }
        if (!req || !req.action) continue
        handleAction(req.action, req.params || {}, req.echo, api.format)
          .then((resp) => api.send(JSON.stringify(resp)))
          .catch((e) => api.send(JSON.stringify({ status: 'failed', retcode: 1500, data: null, message: String(e.message), echo: req.echo })))
      }
    }
  }

  try {
    sock = secure ? tls.connect({ host: u.hostname, port, servername: u.hostname }) : net.connect({ host: u.hostname, port })
  } catch (e) {
    bus.warn('onebot', '反向 WS 连接失败 ' + maskUrl() + ': ' + (e && e.message ? e.message : e))
    dead = true
    revSocks.delete(api)
    scheduleReconnect()
    return
  }
  sock.setNoDelay(true)
  sock.on('data', onData)
  sock.on('error', (e) => {
    if (!dead && e && e.code !== 'ECONNREFUSED' && e.code !== 'ECONNRESET') {
      bus.warn('onebot', '反向 WS 错误: ' + (e.code || e.message || 'unknown'))
    }
    cleanup(e.code || e.message || 'error')
  })
  sock.on('close', () => cleanup('socket closed'))
  handshake()
}

/* 归一化网络矩阵：任何来源（新 obNetwork / 旧字段）都收整成同一形状 */
function normalizeNetwork (n) {
  const a = (v) => (Array.isArray(v) ? v : [])
  const str = (v) => String(v ?? '').trim()
  const server = (e, defName) => ({
    name: str(e.name) || defName,
    port: Number(e.port) || 0,
    token: str(e.token),
    format: ob12.resolveFormat(e.format),
    enable: e.enable !== false
  })
  const client = (e, defName) => {
    let qToken = ''
    try { qToken = new URL(str(e.url)).searchParams.get('access_token') || '' } catch {}
    return {
      name: str(e.name) || defName,
      url: str(e.url),
      token: str(e.token),
      qToken,
      format: ob12.resolveFormat(e.format) || ob12.formatFromUrl(str(e.url)),
      enable: e.enable !== false
    }
  }
  return {
    httpServers: a(n.httpServers).map((e) => server(e, 'HTTP 服务')).filter((e) => e.port > 0),
    wsServers: a(n.wsServers).map((e) => server(e, '正向 WS')).filter((e) => e.port > 0),
    wsClients: a(n.wsClients).map((e) => client(e, '反向 WS')).filter((e) => /^wss?:\/\//.test(e.url)),
    httpClients: a(n.httpClients).map((e) => client(e, 'HTTP 上报')).filter((e) => /^https?:\/\//.test(e.url))
  }
}

/* 旧版单端口/列表字段 → 网络矩阵（兼容老配置文件） */
function legacyToNetwork (opts = {}) {
  const net = normalizeNetwork({
    httpServers: [{ name: 'HTTP 服务', port: opts.httpPort, token: opts.token, enable: true }],
    wsClients: (Array.isArray(opts.reverseUrls) ? opts.reverseUrls : []).map(parseEntry).filter(Boolean),
    httpClients: (Array.isArray(opts.postUrls) ? opts.postUrls : []).map(parseEntry).filter(Boolean)
  })
  return { token: String(opts.token || ''), ...net }
}

/* 旧版字段 → 网络矩阵时判断「矩阵是不是真空的」：真空才走旧字段迁移，
   否则用户显式删光所有连接会被旧端口又顶回来 */
function netIsEmpty (net) {
  const n = net || {}
  for (const k of ['httpServers', 'wsServers', 'wsClients', 'httpClients']) {
    if (Array.isArray(n[k]) && n[k].length) return false
  }
  return true
}

function currentNet () {
  return { token, bindHost, httpServers: netHttpServers, wsServers: netWsServers, wsClients: netWsClients, httpClients: netHttpClients }
}

function applyNet (net) {
  token = net.token
  bindHost = String((net && net.bindHost) || ENV_LISTEN_HOST)
  netHttpServers = net.httpServers
  netWsServers = net.wsServers
  netWsClients = net.wsClients
  netHttpClients = net.httpClients
  /* 旧版兼容变量同步（还有零散引用） */
  const first = netHttpServers[0]
  httpPort = first ? first.port : 5760
  revUrls = netWsClients.map((e) => (e.token ? e.url + ' ' + e.token : e.url))
  postUrls = netHttpClients.map((e) => (e.token ? e.url + ' ' + e.token : e.url))
  postTargets = netHttpClients.filter((e) => e.enable !== false)
}

/* 按当前矩阵重建监听（HTTP 服务 + 正向 WS，绑定 bindHost） */
function rebuildListeners () {
  /* 先撤销已升级的正向 WS：server.close() 不会关闭升级后的 socket，
     不主动销毁的话，改了令牌或删了监听条目，旧客户端仍能继续调用 API */
  for (const c of wsClients) { try { c.revoked = true; c.sock.destroy() } catch {} }
  wsClients.clear()
  for (const l of listeners) { try { l.srv.close() } catch {} }
  listeners = []
  /* 每条监听都等 listening/error 落地再算数：端口被占用时不能报「已开启」 */
  const openOne = (kind, entry) => new Promise((resolve) => {
    const srv = http.createServer(kind === 'wsServer'
      ? (req, res) => { res.writeHead(426, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: 'failed', retcode: 1406, message: '此端口只收 WebSocket 连接' })) }
      : apiRequestHandler(entry))
    srv.on('upgrade', upgradeHandler(entry))
    let settled = false
    const finish = (ok, err) => {
      if (settled) return
      settled = true
      resolve({ kind, name: entry.name, port: entry.port, ok, err: err || '' })
    }
    srv.once('error', (e) => {
      const msg = String((e && (e.code || e.message)) || e)
      bus.warn('onebot', entry.name + '（端口 ' + entry.port + '）监听失败: ' + msg)
      finish(false, msg)
    })
    srv.once('listening', () => {
      bus.ok('onebot', entry.name + ' 已开启 ' + (kind === 'wsServer' ? 'ws' : 'http') + '://' + bindHost + ':' + entry.port + (entry.token || token ? '（有令牌）' : '（未设令牌，任何能连到该端口的人都能调用）'))
      finish(true)
    })
    try { srv.listen(entry.port, bindHost) } catch (e) { finish(false, String((e && e.code) || e)) }
    listeners.push({ kind, entry, srv })
  })
  const jobs = []
  for (const e of netHttpServers) if (e.enable !== false) jobs.push(openOne('httpServer', e))
  for (const e of netWsServers) if (e.enable !== false) jobs.push(openOne('wsServer', e))
  return Promise.all(jobs)
}

/* 反向 WS：全量重连（断旧连新，每个连接自带 5 秒重连） */
function reconnectClients () {
  const olds = [...revSocks]
  revSocks.clear()
  for (const w of olds) { try { w.close() } catch {} }
  clearRevTimers()
  for (const e of netWsClients) if (e.enable !== false) connectReverse(e)
}

/* OneBot API 的 HTTP 请求处理器（按连接的专用令牌鉴权） */
function apiRequestHandler (entry) {
  return async (req, res) => {
    const fail = (code, retcode, msg) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'failed', retcode, data: null, message: msg }))
    }
    let url
    try { url = new URL(req.url, 'http://localhost') } catch { return fail(400, 1400, '请求路径不合法') }
    if (req.method !== 'POST') return fail(405, 1405, '仅支持 POST')
    if (crossSite(req)) return fail(403, 1403, '拒绝跨站请求')
    if (!authOk(req, url, entry && entry.token)) return fail(401, 1403, '鉴权失败')

    /* action 三个来源，按 OneBot 11 的惯例依次兜底：
         1) body.action          —— POST / 带 {"action":"..."}（老写法）
         2) 路径 /<action>        —— POST /get_group_list，绝大多数 SDK 都这么发
         3) ?action=<action>      —— 少数客户端走查询串
       body 允许为空：客户端调 /get_group_list 时通常只发 {} 或什么都不发。 */
    /* 路径可以带协议前缀：/onebot/v12/send_message、/v12/send_message，
       剥掉前缀后剩下的才是动作名；没前缀时按老习惯整段当动作 */
    const split = ob12.splitFormatPath(url.pathname)
    const pathAction = split.action
    let body = {}
    let raw = ''
    try { raw = await readBody(req) } catch { return fail(400, 1406, 'body 过大') }
    if (raw.trim()) {
      let j
      try { j = JSON.parse(raw) } catch { return fail(400, 1406, 'body 不是合法 JSON') }
      if (!j || typeof j !== 'object' || Array.isArray(j)) return fail(400, 1406, 'body 必须是 JSON 对象')
      body = j
    }
    const action = String(body.action || url.searchParams.get('action') || pathAction || '').trim()
    if (!action) return fail(400, 1400, '缺少 action：路径 /<action> 或 body.action 二选一')

    /* 格式来源优先级：路径前缀 > ?format= > X-OneBot-Format 头 > 该连接配置。
       v11 连接保持原样；v12 独有动作名（send_message 等）即使没声明也按 v12 处理 */
    const declared = split.format ||
      ob12.resolveFormat(url.searchParams.get('format')) ||
      ob12.resolveFormat(req.headers['x-onebot-format']) ||
      ''
    const connFmt = declared || (entry && entry.format) || ''
    const fmt = connFmt === 'v11' ? '' : (connFmt === 'v12' || ob12.isV12Action(action) ? 'v12' : '')

    /* params 三种写法：body.params / body 里的平铺字段 / 查询串 */
    let params = body.params
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      const flat = { ...body }
      delete flat.action
      delete flat.params
      delete flat.echo
      if (Object.keys(flat).length) {
        params = flat
      } else {
        const q = {}
        for (const [k, v] of url.searchParams) if (k !== 'action' && k !== 'access_token') q[k] = v
        params = q
      }
    }

    try {
      const resp = await handleAction(action, params, body.echo, fmt)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(resp))
    } catch (e) {
      fail(500, 1500, String(e.message))
    }
  }
}

/**
 * @param {{network?:object, httpPort?:number, token?:string, reverseUrls?:string[], postUrls?:string[]}} opts
 */
export async function start (opts = {}) {
  if (running) return { ok: true, httpPort }
  if (opts.messageSentEcho !== undefined) sentEchoEnabled = opts.messageSentEcho !== false
  eventFormat = ob12.resolveFormat(opts.eventFormat) || 'v11'
  /* 启动迁移：新矩阵是空的而旧字段有值（老配置升级场景）→ 用旧字段生成矩阵 */
  /* 矩阵分支必须把统一令牌带上：normalizeNetwork 只处理连接条目、不返回 token，
     直接拿它喂 applyNet 会把已配置的统一令牌置空，专用令牌留空的条目就此免鉴权 */
  /* 显式空矩阵（键在、数组空）代表用户主动禁用全部连接，不能再按旧字段迁移回来 */
  const hasNetShape = !!(opts.network && typeof opts.network === 'object' &&
    ['httpServers', 'wsServers', 'wsClients', 'httpClients'].some((k) => k in opts.network))
  const net = (hasNetShape || (opts.network && !netIsEmpty(opts.network)))
    ? { ...normalizeNetwork(opts.network || {}), token: String(opts.token || ''), bindHost: String(opts.bindHost || ENV_LISTEN_HOST) }
    : { ...legacyToNetwork(opts), bindHost: String(opts.bindHost || ENV_LISTEN_HOST) }
  applyNet(net)
  running = true
  const listenResults = (await rebuildListeners()) || []
  const listenFailed = listenResults.filter((r) => !r.ok)
  reconnectClients()
  hbTimer = setInterval(() => {
    /* self_id 是 AstrBot 的 API 路由键：连上时 uin 还没探到（发了 0），
       后来探到了就必须换头重连，否则它的 API 调用永远路由不到我们 */
    const cur = String(kernel.getSelfId() || 0)
    for (const w of revSocks) {
      if (w.readyState === 1 && w.selfIdSent !== cur) {
        bus.info('onebot', '当前账号已切换为 ' + cur + '，正在重新连接')
        try { w._kick() } catch {}
      }
    }
    broadcast({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: kernel.getSelfId(), time: Math.floor(Date.now() / 1000), interval: HEARTBEAT_MS })
  }, HEARTBEAT_MS)
  /* 内核事件 → OneBot 11 事件（kernel.feedKernelEvent 已转好格式）；
     引用要留住，stop 时摘掉，避免热重启后重复广播 */
  kernel.events.on('message', onKernelMessage)
  kernel.events.on('notice', onKernelNotice)
  kernel.events.on('kernel_warning', (e) => events.emit('kernel_warning', e))
  if (listenFailed.length) {
    return { ok: true, httpPort, failed: listenFailed, warn: listenFailed.map((r) => r.name + '（端口 ' + r.port + '）' + r.err).join('；') }
  }
  return { ok: true, httpPort }
}

function onKernelMessage (e) { broadcast(e); events.emit('event', e) }
function onKernelNotice (e) { broadcast(e); events.emit('event', e) }

export function stop () {
  running = false
  if (hbTimer) { clearInterval(hbTimer); hbTimer = null }
  if (revTimer) { clearInterval(revTimer); revTimer = null }
  for (const c of wsClients) { try { c.sock.destroy() } catch {} }
  wsClients.clear()
  for (const w of revSocks) { try { w.close() } catch {} }
  revSocks.clear()
  clearRevTimers()
  kernel.events.off('message', onKernelMessage)
  kernel.events.off('notice', onKernelNotice)
  for (const l of listeners) { try { l.srv.close() } catch {} }
  listeners = []
  if (httpSrv) { try { httpSrv.close() } catch {}; httpSrv = null }
  return { ok: true }
}

/**
 * 热更新：网络矩阵任何改动（端口/地址/令牌/启用）都不用重启面板，直接重建监听与连接。
 */
export async function applyConfig (opts = {}) {
  if (!running) return { ok: false }
  if (opts.messageSentEcho !== undefined) sentEchoEnabled = opts.messageSentEcho !== false
  const wantFmt = ob12.resolveFormat(opts.eventFormat)
  if (wantFmt) {
    eventFormat = wantFmt
    /* 已连上的连接如果没单独指定格式，跟着全局换：不必等对面重连 */
    for (const c of wsClients) if (!c.ownFmt) c.format = eventFormat
    for (const w of revSocks) if (!w.ownFmt) w.format = eventFormat
  }
  const net = opts.network
    ? { ...normalizeNetwork(opts.network), token: String(opts.token || ''), bindHost: String(opts.bindHost || ENV_LISTEN_HOST) }
    : { ...legacyToNetwork(opts), bindHost: String(opts.bindHost || ENV_LISTEN_HOST) }
  if (JSON.stringify(net) === JSON.stringify(currentNet())) return { ok: true, changed: false }
  applyNet(net)
  const listenResults = (await rebuildListeners()) || []
  const listenFailed = listenResults.filter((r) => !r.ok)
  reconnectClients()
  if (listenFailed.length) {
    return { ok: true, changed: true, failed: listenFailed, warn: listenFailed.map((r) => r.name + '（端口 ' + r.port + '）' + r.err).join('；') }
  }
  return { ok: true, changed: true }
}

const maskTok = (u) => String(u || '').replace(/access_token=[^&]+/, 'access_token=***')

export function status () {
  const revConnected = (url) => [...revSocks].some((w) => w.readyState === 1 && w.url === url)
  return {
    running,
    httpPort,
    wsClients: wsClients.size,
    eventFormat,
    network: {
      bindHost,
      httpServers: netHttpServers.map((e) => ({ name: e.name, port: e.port, enabled: e.enable !== false, hasToken: !!(e.token || token), format: e.format || '' })),
      wsServers: netWsServers.map((e) => ({ name: e.name, port: e.port, enabled: e.enable !== false, hasToken: !!(e.token || token), format: e.format || '' })),
      wsClients: netWsClients.map((e) => ({ name: e.name, url: maskTok(e.url), enabled: e.enable !== false, connected: revConnected(e.url), format: e.format || '' })),
      httpClients: netHttpClients.map((e) => ({ name: e.name, url: maskTok(e.url), enabled: e.enable !== false, format: e.format || '' }))
    },
    /* 旧版字段（兼容保留） */
    reverse: netWsClients.map((e) => ({ url: maskTok(e.url), connected: revConnected(e.url) })),
    posts: netHttpClients.map((e) => ({ url: maskTok(e.url) }))
  }
}

/* 自测注入点：把事件广播隔离出来方便回环验证 */
export function _broadcastForTest (ev) {
  broadcast(ev)
}

/* 已实现的 action 名（实验台列用途） */
export const SUPPORTED_ACTIONS = [
  '_debug_raw_elements', '_get_group_notice', '_mark_all_as_read', '_send_group_notice', 'add_custom_face', 'can_send_file',
  'can_send_image', 'can_send_record', 'can_send_video', 'cancel_group_todo', 'check_url_safely', 'clean_cache',
  'comment_qzone', 'complete_group_todo', 'create_flash_task', 'create_group_file_folder', 'delete_custom_face', 'delete_flash_file',
  'delete_friend', 'delete_group_notice', 'delete_qzone_msg', 'download_file', 'download_fileset', 'fetch_custom_face',
  'fetch_custom_face_detail', 'get_ai_characters', 'get_ai_record', 'get_clientkey', 'get_collection_list', 'get_cookies',
  'get_credentials', 'get_csrf_token', 'get_csrf_tokens', 'get_file', 'get_fileset_id', 'get_fileset_info',
  'get_flash_file_list', 'get_flash_file_url', 'get_forward_msg', 'get_friend_msg_history', 'get_friend_with_category', 'get_group_add_option',
  'get_group_admin_settings', 'get_group_album_list', 'get_group_album_media_list', 'get_group_at_all_remain', 'get_group_detail_info', 'get_group_file_list', 'get_group_file_system_info',
  'set_group_album_media_like', 'cancel_group_album_media_like', 'del_group_album_media', 'delete_group_album_media', 'do_group_album_comment',
  'get_group_file_url', 'get_group_files_by_folder', 'get_group_honor_info', 'get_group_info', 'get_group_info_ex', 'get_group_member_info',
  'get_group_msg_emoji_likes', 'get_group_msg_history', 'get_group_notice', 'get_group_reaction_summary', 'get_group_request_list', 'get_group_requests',
  'get_group_robot_add_option', 'get_group_root_files', 'get_group_search', 'get_group_shut_list', 'get_group_signed_list', 'get_group_todo_list',
  'get_image', 'get_login_info', 'get_mini_app_ark', 'get_msg_emoji_likes', 'get_msg_reactions', 'get_online_clients',
  'get_profile_like', 'get_qzone_cookies', 'get_qzone_feeds', 'get_qzone_msg_detail', 'get_qzone_msg_list', 'get_recent_emoji_catalog',
  'get_record', 'get_record_text', 'get_rkey', 'get_rkey_server', 'get_robot_uin_range', 'get_share_link',
  'get_status', 'get_stranger_info', 'get_unidirectional_friend_list', 'get_user_info', 'get_version_info', 'like_qzone',
  'list_flash_filesets', 'mark_group_msg_as_read', 'mark_msg_as_read', 'mark_private_msg_as_read', 'modify_custom_face', 'move_custom_face_to_front',
  'nc_get_packet_status', 'nc_get_user_status', 'publish_qzone_msg', 'rename_flash_file', 'rename_group_file', 'send_ark_share',
  'send_flash_msg', 'send_group_ai_record', 'send_group_ark_share', 'send_group_notice', 'send_group_sign', 'send_like',
  'send_poke', 'send_qzone_msg', 'send_record', 'send_tuwen_ark', 'send_xml', 'set_avatar', 'set_diy_online_status',
  'set_friend_add_request', 'set_friend_category', 'set_friend_remark', 'set_group_add_option', 'set_group_add_request', 'set_group_anonymous',
  'set_group_anonymous_ban', 'set_group_file_name', 'set_group_kick_members', 'set_group_leave', 'set_group_member_invite_policy', 'set_group_member_permissions',
  'set_group_new_member_history_visibility', 'set_group_portrait', 'set_group_reaction', 'set_group_robot_add_option', 'set_group_search', 'set_group_sign',
  'set_group_special_title', 'set_group_todo', 'set_input_status', 'set_msg_emoji_like', 'set_online_status', 'set_qq_avatar',
  'set_qq_profile', 'set_qzone_ban', 'set_qzone_msg_right', 'set_restart', 'set_self_long_nick', 'share_group_ex',
  'share_peer', 'unlike_qzone', 'upload_group_file', 'upload_image_to_qun_album', 'upload_qzone_image', 'upload_video_to_qun_album',
  'set_group_ban',
  'set_group_whole_ban',
  'set_group_admin',
  'set_group_card',
  'set_group_name',
  'delete_group_file',
  'move_group_file',
  'set_essence_msg',
  'delete_essence_msg',
  'get_essence_msg_list',
  'get_group_system_msg',
  'delete_msg',
  'upload_private_file',
  'send_group_forward_msg',
  'send_private_forward_msg',
  'send_forward_msg',
  'get_supported_actions',
  'get_group_tags',
  'add_group_tag',
  'delete_group_tag',
  'set_group_remark',
  'get_group_admin_permissions',
  'set_group_admin_permissions',
  'set_group_admin_receive_verify',
  'delete_group_file_folder',
  'rename_group_file_folder',
  'trans_group_file',
  'get_private_file_url',
  'get_group_share_link',
  'get_doubt_friends_add_request',
  'set_doubt_friends_add_request',
  'get_group_ignored_notifies',
  'get_group_ignore_add_request',
  'translate_en2zh',
  'ocr_image',
  'request_decrypt_key',
  'click_inline_keyboard_button',
  'send_packet',
  'fetch_sys_faces',
  'fetch_face_entity',
  'search_sys_faces',
  'fetch_super_face_id',
  '_get_model_show',
  '_set_model_show',
  'upload_forward_msg',
  'upload_foward_msg',
  'get_emoji_likes',
  'fetch_emoji_like',
  /* 内核扩展能力：资料详情 / 群扩展 / 在线状态 / 收藏 / 草稿 / 会话开关 */
  'get_user_detail', 'check_friend_status', 'get_recent_used_face', 'get_group_avatar_wall',
  'get_group_share_card', 'get_group_member_limit', 'get_group_msg_limit', 'get_group_essence_switch',
  'get_group_member_v2', 'get_group_msg_storage_time', 'get_online_status_friends', 'get_status_aggregation',
  'get_status_entrance', 'get_status_likes', 'get_collection_user_info', 'get_collection_groups',
  'get_collection_items', 'get_msg_draft', 'set_msg_draft', 'delete_msg_draft',
  'set_contact_top', 'set_mark_unread',
  /* OneBot v12 口径别名（v11 名不变） */
  'send_message', 'delete_message', 'get_self_info', 'leave_group', 'get_version',
  'get_latest_events', 'upload_file']

export { handleAction }
