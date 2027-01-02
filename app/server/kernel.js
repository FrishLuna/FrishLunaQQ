import { EventEmitter } from 'node:events'
/* 多账号：bridge 是 accounts.js 里的门面，send/status 作用在「当前账号」上，
   要指名账号用 callOn(uid|pid, ...)。 */
import { bridge } from './accounts.js'
import * as msgid from './msgid.js'
import * as uidmap from './uidmap.js'
import * as store from './store.js'
import { toMessageEvent, toRecallEvent, toPokeEvent } from './protocol/onebot11.js'
import * as voice from './voice.js'
import { isRemoteRef, materializeMedia, cleanupTempFiles } from './media-ref.js'

export const events = new EventEmitter()

/** seq 自增，禁随机数 */
let seq = 0
/** seq → {resolve, reject, timer, chunks} */
const pending = new Map()

let transport = null // { send(obj), connected: boolean } — 自测注入点
let selfId = 0 // 登录 uin，由 status 通道填充
let started = false

export function _setTransport (t) {
  transport = t
}

function tx () {
  return transport || bridge
}

function onOpEvent (ev) {
  if (ev.evt === 'op-ok' || ev.evt === 'op-chunk' || ev.evt === 'op-err') {
    const p = pending.get(ev.seq)
    if (!p) return // 无主回执（可能是旧面板/lab 直发），丢弃但不报错
    /* 多账号：回执可能来自另一个 QQ 进程。seq 全局唯一所以本来不会撞，
       但两个账号同时有同名 op 时按 seq 对账更保险的是连 pid 一起核。 */
    if (ev.__pid && p.pid && Number(ev.__pid) !== Number(p.pid)) return
    if (ev.evt === 'op-chunk') {
      const total = Number(ev.total)
      const idx = Number(ev.idx)
      /* 分片必须校验范围与一致性：重复投递的同一片只认第一次，
         否则 got 会被重复计数提前凑满，拼出来的是缺片的残数据却报成功 */
      if (!Number.isInteger(total) || !Number.isInteger(idx) || total <= 0 || idx < 0 || idx >= total) return
      if (p.total == null) p.total = total
      else if (p.total !== total) return
      if (p.chunks[idx] === undefined) {
        p.chunks[idx] = ev.part
        p.got = (p.got || 0) + 1
        p.bytes = (p.bytes || 0) + String(ev.part || '').length
      }
      if (p.bytes > 16 * 1024 * 1024) {
        pending.delete(ev.seq)
        clearTimeout(p.timer)
        p.resolve({ ok: false, err: '返回内容超过容量上限，已中断接收', retcode: 1500 })
        return
      }
      if (p.got === p.total) {
        const full = Array.from({ length: p.total }, (_, i) => p.chunks[i]).join('')
        pending.delete(ev.seq)
        clearTimeout(p.timer)
        p.resolve({ ok: true, ret: full, name: ev.name })
      }
      return
    }
    pending.delete(ev.seq)
    clearTimeout(p.timer)
    if (ev.evt === 'op-ok') p.resolve({ ok: true, ret: ev.ret, name: ev.name })
    else p.resolve({ ok: false, err: ev.err, name: ev.name })
  }
}

function start () {
  if (started) return
  started = true
  tx().on?.('event', onOpEvent)
  // 自测注入的假传输必须自己派发 'event' 事件，否则走 addEventListener 兜底
  if (typeof tx().addEventListener === 'function') {
    tx().addEventListener('event', (e) => onOpEvent(typeof e.detail === 'object' ? e.detail : e))
  }
}

function blockedHit (params) {
  const gid = params?.group_id
  return Array.isArray(blockedGroups) && blockedGroups.includes(Number(gid) || gid)
}

let blockedGroups = []
export function setBlockedGroups (list) {
  blockedGroups = (Array.isArray(list) ? list : []).map(Number).filter(Number.isInteger)
}

/** 群是否在禁发名单里。走 OIDB 直发的卡片等旁路也必须查 */
export function isBlockedGroup (gid) {
  if (gid === undefined || gid === null || gid === '') return false
  return Array.isArray(blockedGroups) && blockedGroups.includes(Number(gid) || gid)
}
export function getBlockedGroups () {
  return blockedGroups.slice()
}

/* action → op 翻译表。
   口径铁律：translate 输出的 args 必须用 payload/ops.js 的原生字段名
   （id / uid / seconds / on / reject / card / name / text / count），
   不是 OneBot 的 group_id / user_id —— 否则 payload 读不到 id/uid 会报缺参数。 */

/** 会话 peer：群聊直接用群号；私聊必须把 QQ 号解析成 u_ uid */
function buildPeer (params) {
  const isGroup = params.message_type === 'group' || params.group_id !== undefined
  if (isGroup) return { chatType: 2, peerUid: String(params.group_id) }
  const r = uidmap.resolve(params.user_id)
  /* 查不到 uid 也不拦：peerUid 留空由 payload 层给出明确报错
     （提示从成员列表选取，或让对方先发一条消息 —— uid 只有对方先发过消息才学得到）。 */
  return { chatType: 1, peerUid: r.ok ? r.uid : '' }
}

/** 群成员 uid：接受 u_xxx（成员列表里选的）或 QQ 号（查 uidmap）
 *  uidmap 查不到时**原样返回 QQ 号**：交由 payload 层按各接口的实际要求处理。
 *  这里提前拦死会让「按 QQ 号操作」完全失去机会——旁挂 session 根本拿不到 uid↔QQ 映射。 */
function toMemberUid (x) {
  const s = String(x == null ? '' : x).trim()
  if (/^u_[A-Za-z0-9_-]+$/.test(s)) return s
  const r = uidmap.resolve(s)
  return r.ok ? r.uid : s
}

/** 历史翻页锚点：按 OneBot 惯例，message_id 指定起点，返回该锚点之前的消息。
 *  客户端从历史里拿到的 kernel_id 是 19 位内核 msgId，映射表未必有，直接认。
 *  返回 undefined 表示不带锚点（取最新）。 */
function historyAnchor (p) {
  const raw = p?.message_id ?? p?.msg_id ?? p?.anchor
  if (raw == null || raw === '' || String(raw) === '0') return undefined
  const fromMap = msgid.toKernelId(raw)
  if (fromMap) return fromMap
  const s = String(raw).trim()
  /* 19 位内核 msgId 直认；int32 映射 id 查不到就当无效锚点，宁可回到默认最新，
     也不拿一个认不出的数字去当起点（会查出空列表，比不给还难排查） */
  if (/^\d{15,20}$/.test(s)) return s
  return undefined
}

/** 撤回 / 贴表情：从消息 id 反查它属于哪个会话（payload 需要 peer） */
function peerOfMessage (onebotId) {
  const kid = msgid.toKernelId(onebotId)
  if (kid === null) {
    throw new Error(`找不到该消息记录（面板重启后旧消息 ID 已失效）`)
  }
  const m = msgid.metaOf(onebotId)
  if (!m || !m.peer) throw new Error(`找不到该消息所属会话（面板重启前的消息无法直接定位）`)
  const type = m.chatType === 2 ? 'group' : 'private'
  return { kid, peer: type === 'private' ? privatePeer(m.peer) : m.peer, type, account: m.account || '' }
}

/** 私聊 peer 归一：payload 侧私聊一律要 u_ uid，数字 QQ 号先过 uidmap 反查。
 *  发送侧登记的 meta.peer 是数字号（lab/onebot 发送回执），收到的消息登记的是
 *  uid —— 不归一的话，「撤回自己发的私聊消息」会把数字号当 peerUid 传下去，
 *  内核查会话落空，撤回恒报「读取聊天记录超时」。 */
function privatePeer (x) {
  const s = String(x == null ? '' : x).trim()
  if (!s || /^u_/.test(s)) return s
  try {
    const r = uidmap.resolve(s)
    if (r && r.ok && r.uid) return String(r.uid)
  } catch { /* 查不到保持原样，payload 层给明确报错 */ }
  return s
}

/** 协议布尔值：OneBot 允许 true/false/1/0，查询串传进来全是字符串。
   直接 !! 会把 'false'、'0' 当成真，把关闭操作变成开启。 */
function boolOf (v, def = false) {
  if (v === undefined || v === null || v === '') return def
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  const t = String(v).trim().toLowerCase()
  if (t === 'true' || t === '1' || t === 'yes' || t === 'on') return true
  if (t === 'false' || t === '0' || t === 'no' || t === 'off') return false
  return def
}

/** 合并转发节点解析：OneBot 的 {type:'node',data:{uin,name,time,content}}
    与实验台的扁平形态都收。不支持的节点元素如实报错，不静默改写用户内容。 */
function parseForwardNodes (rawNodes) {
  return (Array.isArray(rawNodes) ? rawNodes : []).map((n) => {
    const d = (n && n.data && typeof n.data === 'object') ? n.data : (n || {})
    const segs = []
    const content = d.content ?? d.message ?? (typeof d === 'string' ? d : '')
    if (typeof content === 'string') {
      segs.push({ type: 'text', text: content })
    } else if (Array.isArray(content)) {
      for (const s of content) {
        if (typeof s === 'string') { segs.push({ type: 'text', text: s }); continue }
        const t = s && s.type
        const dd = (s && s.data && typeof s.data === 'object') ? s.data : (s || {})
        if (t === 'text') segs.push({ type: 'text', text: String(dd.text ?? '') })
        else if (t === 'at' || t === 'mention' || t === 'mention_all') {
          const qq = t === 'mention_all' ? 'all' : String(dd.qq ?? dd.uin ?? dd.user_id ?? '')
          if (qq === 'all') segs.push({ type: 'at', all: true })
          else segs.push({ type: 'at', uin: Number(qq) || 0, name: dd.name })
        } else if (t === 'face') segs.push({ type: 'face', id: Number(dd.id) || 0 })
        else throw new Error(`转发节点暂不支持「${t || '未知'}」元素（当前支持 text/at/face），未发送`)
      }
    }
    return {
      uin: Number(d.uin ?? d.user_id) || 0,
      name: String(d.name ?? d.nickname ?? ''),
      time: Number(d.time) || undefined,
      segments: segs
    }
  })
}

/* OneBot v11 CQ 码字符串：`[CQ:type,k=v,...]`，文本里的 & [ ] , 转义成 &amp; &#91; &#93; &#44; */
function cqUnescape (s) {
  return String(s).replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&')
}
function parseCqString (str) {
  const out = []
  const re = /\[CQ:([A-Za-z0-9_]+)((?:,[^\]]*)?)\]/g
  let last = 0
  let m
  while ((m = re.exec(str))) {
    if (m.index > last) out.push({ type: 'text', data: { text: cqUnescape(str.slice(last, m.index)) } })
    const data = {}
    const rest = m[2] || ''
    if (rest) {
      for (const kv of rest.slice(1).split(',')) {
        const i = kv.indexOf('=')
        if (i > 0) data[kv.slice(0, i)] = cqUnescape(kv.slice(i + 1))
      }
    }
    out.push({ type: m[1], data })
    last = re.lastIndex
  }
  if (last < str.length) out.push({ type: 'text', data: { text: cqUnescape(str.slice(last)) } })
  return out
}

function translate (action, params) {
  const p = params || {}
  switch (action) {
    case 'send_msg':
    case 'send_private_msg':
    case 'send_group_msg': {
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
      const isGroup = p.message_type === 'group' || p.group_id !== undefined
      const peer = buildPeer(p)
      /* CQ 码字符串先拆成段数组，后面走同一套段翻译（纯文本串没有 [CQ: 时保持原样） */
      let msgVal = p.message
      if (typeof msgVal === 'string' && msgVal.indexOf('[CQ:') >= 0) msgVal = parseCqString(msgVal)
      /* OneBot 消息段数组（含图片/@/表情/回复）走富消息通道；
         纯文本仍走老的 send —— 那条链路最稳，不为了统一去动它。 */
      if (Array.isArray(msgVal)) {
        const segs = []
        const arkEls = []
        const fwdNodes = []
        for (const s of msgVal) {
          if (typeof s === 'string') { segs.push({ type: 'text', text: s }); continue }
          const t = s && s.type
          /* 两种形状都收：OneBot 的 {type,data:{...}} 和实验台的 {type,...扁平} */
          const d = (s && s.data && typeof s.data === 'object') ? s.data : (s || {})
          if (t === 'text') segs.push({ type: 'text', text: String(d.text ?? '') })
          /* at 段两种口径：v11 {qq}，v12 mention {user_id} / mention_all */
          else if (t === 'at' || t === 'mention' || t === 'mention_all') {
            const qq = t === 'mention_all' ? 'all' : String(d.qq ?? d.uin ?? d.user_id ?? '')
            if (qq === 'all') segs.push({ type: 'at', all: true })
            else segs.push({ type: 'at', uin: Number(qq) || 0, name: d.name })
          } else if (t === 'face') segs.push({ type: 'face', id: Number(d.id) || 0, faceType: d.faceType != null ? Number(d.faceType) : undefined, faceText: d.faceText })
          else if (t === 'dice') segs.push({ type: 'dice' })
          else if (t === 'rps') segs.push({ type: 'rps' })
          else if (t === 'image') segs.push({ type: 'image', path: String(d.file ?? d.path ?? ''), summary: d.summary })
          /* 视频/语音：走各自的上传通道（NTV2 双子文件 / silk），只能本地文件 */
          else if (t === 'video') segs.push({ type: 'video', path: String(d.path ?? d.file ?? ''), name: String(d.name || '') })
          else if (t === 'record' || t === 'voice') segs.push({ type: 'record', path: String(d.path ?? d.file ?? ''), duration: Number(d.duration) || 1 })
          else if (t === 'reply') {
            /* id 两种口径：v11 data.id，v12 data.message_id */
            const rid = d.id ?? d.message_id
            if (rid != null) {
              /* id 优先按 OneBot int32 反查；查不到再当内核 msgId 直认
                 （引用段上报的 id 在映射表缺席时会原样带内核 msgId） */
              const kid = msgid.toKernelId(rid) ||
                (store.findMessageByKernelId(String(rid)) ? String(rid) : null)
              if (!kid) throw new Error('回复的 message_id 未知或已过期')
              /* 会话校验宽松一点：映射里私聊可能记 uid，也可能记 QQ 号，两种都认；
                 群聊只认群号。真正要拦的是「拿别的群/好友的消息引用到这边」。 */
              const m = msgid.metaOf(rid)
              if (m) {
                const sameType = Number(m.chatType) === (isGroup ? 2 : 1)
                const okPeers = [String(peer.peerUid || ''), String(p.group_id ?? ''), String(p.user_id ?? '')].filter(Boolean)
                const samePeer = !m.peer || okPeers.includes(String(m.peer))
                if (!sameType || !samePeer) throw new Error('不能引用其他会话的消息')
              }
              segs.push({ type: 'reply', msgId: kid })
            } else {
              const qq = Number(d.qq ?? d.uin ?? d.user_id) || 0
              if (!(Number(d.seq) > 0) || !(qq > 0)) throw new Error('回复缺少有效的消息 ID 或原消息序号和发送者')
              segs.push({ type: 'reply', seq: Number(d.seq), uin: qq, time: Number(d.time) || 0 })
            }
          }
          /* 合并转发段：和引用同发会被服务端丢引用，直接拦下 */
          else if (t === 'forward' || t === 'node') {
            const raw = d.messages ?? d.content ?? d.nodes ?? []
            fwdNodes.push(...parseForwardNodes(raw))
          }
          /* json 段（卡片）。和 text 可以混排，和图片/@等不能（卡片走 ms.sendMsg
             通道，不支持富媒体段）；卡片内容必须是合法 JSON 对象或字符串 */
          else if (t === 'json') {
            let j = d.data ?? d.json ?? d.text ?? ''
            if (typeof j === 'object') j = JSON.stringify(j)
            const str = String(j)
            try { JSON.parse(str) } catch { throw new Error('json 段内容不是合法 JSON，卡片未发送') }
            arkEls.push(str)
          }
          /* XML 卡片段：内容和 send_xml 一样是 XML 原文，走同一条卡片通道。
             以前只认 json 段，客户端发 {"type":"xml"} 直接被判「不支持的消息段」 */
          else if (t === 'xml') {
            const x = String(d.data ?? d.xml ?? d.text ?? '').trim()
            if (!x) throw new Error('xml 段内容为空')
            if (x[0] !== '<') throw new Error('xml 段必须是完整 XML 文本，需以 < 开头')
            arkEls.push({ xml: x })
          }
          else throw new Error(`不支持的消息段：${t}`)
        }
        const repSeg = segs.find((s) => s.type === 'reply') || null
        /* 视频/语音段：上传通道与富消息不是一条路（NTV2 双子文件 / silk 转码），只能单发 */
        const aMedia = segs.find((s) => s.type === 'video' || s.type === 'record')
        if (aMedia) {
          const others = segs.filter((s) => s !== aMedia && !(s.type === 'text' && !s.text))
          if (others.length) throw new Error('视频/语音段只能单独发送，不能和文字/图片/@/引用混排，请分两条发送')
          const f = String(aMedia.path || '')
          if (!f) throw new Error((aMedia.type === 'video' ? '视频' : '语音') + '段缺少本地文件：把 file 填成本机路径')
          if (/^https?:/i.test(f)) {
            throw new Error('视频/语音段不支持 http 直链：先用 get_file（传 message_id）把文件下到本地，再把本地路径放进 file')
          }
          if (aMedia.type === 'video') {
            if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
            return {
              name: 'sendVideo',
              args: {
                type: isGroup ? 'group' : 'private',
                id: p.group_id ?? p.user_id,
                path: f,
                name: aMedia.name || '',
                peerUid: isGroup ? '' : (peer.peerUid || '')
              }
            }
          }
          return {
            name: 'sendRecord',
            args: {
              type: isGroup ? 'group' : 'private',
              id: p.group_id ?? p.user_id,
              file: f,
              duration: Number(aMedia.duration) || 1,
              peerUid: isGroup ? '' : (peer.peerUid || ''),
              voiceFormat: 1
            }
          }
        }
        if (fwdNodes.length) {
          const others = segs.filter((s) => s.type !== 'reply' && !(s.type === 'text' && !s.text))
          if (others.length) throw new Error('合并转发段只能和文字同发，不能和图片/@/表情混排')
          /* 实测：转发气泡和引用元素同包时服务端只留转发，引用被丢；提前拦住，别静默丢用户的内容 */
          if (repSeg) throw new Error('合并转发不能和引用同发：服务端会丢弃引用，请分两条发送')
          return {
            name: 'forwardSend',
            args: {
              type: isGroup ? 'group' : 'private',
              peer: isGroup ? String(p.group_id ?? '') : String(p.user_id ?? ''),
              peerUid: isGroup ? '' : (peer.peerUid || ''),
              nodes: fwdNodes,
              title: p.title
            }
          }
        }
        if (arkEls.length) {
          const rest = segs.filter((s) => s.type !== 'text' && s.type !== 'reply')
          if (rest.length) {
            throw new Error('卡片/XML 只能和文字混排，不能和图片/@/表情等同发')
          }
          /* 实测：卡片和引用同包时服务端只留引用、卡片被丢；提前拦住 */
          if (repSeg) throw new Error('卡片不能和引用同发：服务端会丢弃卡片，请分两条发送')
          return {
            name: 'arkSendRaw',
            args: {
              type: isGroup ? 'group' : 'private',
              peer: p.group_id ?? p.user_id,
              peerUid: isGroup ? '' : (peer.peerUid || ''),
              elements: [
                ...segs.filter((s) => s.type === 'text' && s.text).map((s) => ({ text: s.text })),
                /* json 段存的是纯字符串，xml 段存 {xml}：两种都按卡片元素透传 */
                ...arkEls.map((j) => (typeof j === 'string' ? { json: j } : j))
              ]
            }
          }
        }
        if (!segs.every((s) => s.type === 'text')) {
          return {
            name: 'sendRich',
            args: {
              type: isGroup ? 'group' : 'private',
              id: p.group_id ?? p.user_id,
              peerUid: isGroup ? '' : (peer.peerUid || ''),
              segments: segs
            }
          }
        }
      }
      return {
        name: 'send',
        args: {
          type: isGroup ? 'group' : 'private',
          id: p.group_id ?? p.user_id,
          /* OneBot 标准字段是 message，lab 层传的也是 message，两个都收 */
          text: p.text ?? (Array.isArray(msgVal)
            ? msgVal.map((s) => (typeof s === 'string' ? s : String((s && s.data && s.data.text) ?? ''))).join('')
            : msgVal),
          message: msgVal,
          peer // 私聊要用 u_ uid 当 peerUid，见 buildPeer
        }
      }
    }
    /* 发视频：NTV2 0x11EA/0x11E9 双子文件上传 + commonElem(serviceType 48, biz 21/11) */
    case 'send_video':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
      return {
        name: 'sendVideo',
        args: {
          type: (p.message_type === 'group' || p.group_id !== undefined) ? 'group' : 'private',
          id: p.group_id ?? p.user_id,
          path: String(p.file ?? p.path ?? ''),
          name: p.name ? String(p.name) : '',
          peerUid: (p.message_type === 'group' || p.group_id !== undefined) ? '' : (buildPeer(p).peerUid || '')
        }
      }
    /* 换群头像：上传通道 cmdId 3000，extend 带群号（需群主/管理员） */
    case 'set_group_avatar':
      return {
        name: 'setGroupAvatar',
        args: {
          group: p.group_id,
          path: String(p.file ?? p.path ?? '')
        }
      }
    /* 添加收藏表情：凭证申请 + Highway cmdId 9 两段都在 payload */
    case 'add_custom_face':
      return {
        name: 'addCustomFace',
        args: {
          path: String(p.file ?? p.path ?? ''),
          base64: String(p.base64 ?? '')
        }
      }
    /* 换个人头像：同一条上传通道 cmdId 90，extend 为空；base64 直传字节 */
    case 'set_qq_avatar':
    case 'set_avatar':
      return {
        name: 'setAvatar',
        args: {
          path: String(p.file ?? p.path ?? ''),
          base64: String(p.base64 ?? '')
        }
      }
    /* 私聊文件：0xE37_1700 申请 -> Highway cmdId 95 直传 -> 0xE37_800 定稿 -> PbSendMsg 带 FileExtra */
    case 'upload_private_file':
      return {
        name: 'uploadFile',
        args: {
          type: 'private',
          id: p.user_id,
          path: String(p.file ?? p.path ?? ''),
          name: p.name ? String(p.name) : ''
        }
      }
    /* 群文件上传：0x6D6_0 申请 → Highway cmdId 71 直传 → 0x6D9_4 publish（三段式） */
    case 'upload_group_file':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
      return {
        name: 'uploadFile',
        args: {
          type: 'group',
          id: p.group_id,
          path: String(p.file ?? p.path ?? ''),
          name: p.name ? String(p.name) : '',
          folder: String(p.folder ?? '/')
        }
      }
    /* 发图片：内核自己那套上传接口对旁挂会话不可用，payload 走富媒体通道。
       flash=1 → NT 原生通道（picElement.isFlashPic=true 走内核 sendMsg，QQ 自己上传组包）；
       旧 serviceType=3 通道会出「闪电图标+碎裂+无限充能」，不可用 */
    case 'send_image':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
      if (p.flash ?? p.flash_pic) {
        return {
          name: 'sendFlashNT',
          args: {
            type: (p.message_type === 'group' || p.group_id !== undefined) ? 'group' : 'private',
            id: p.group_id ?? p.user_id,
            path: String(p.file ?? p.path ?? ''),
            peerUid: (p.message_type === 'group' || p.group_id !== undefined) ? '' : (buildPeer(p).peerUid || '')
          }
        }
      }
      return {
        name: 'sendImage',
        args: {
          type: (p.message_type === 'group' || p.group_id !== undefined) ? 'group' : 'private',
          id: p.group_id ?? p.user_id,
          path: String(p.file ?? p.path ?? ''),
          name: p.name ? String(p.name) : '',
          peerUid: (p.message_type === 'group' || p.group_id !== undefined) ? '' : (buildPeer(p).peerUid || ''),
          summary: p.summary ? String(p.summary) : '',
          flash: !!(p.flash ?? p.flash_pic),
          flashExt: !!(p.flash_ext ?? p.flash),
          flashRes: !!(p.flash_res ?? p.flash),
          extF3: !!(p.ext_f3 ?? p.flash_ext_f3),
          extF4: !!(p.ext_f4 ?? p.flash_ext_f4)
        }
      }
    /* 发 XML 卡片：内核没有独立的 XML 元素（塞 elementType 12 恒回 result=5），
       但把 XML 原串放进卡片元素能被服务端接收，接收端按 XML 模板渲染 */
    case 'send_xml': {
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
      const xml = String(p.xml ?? p.content ?? '').trim()
      if (!xml) throw new Error('xml 内容为空')
      if (xml[0] !== '<') throw new Error('xml 必须是完整的 XML 文本，需以 < 开头')
      const xmlGroup = p.message_type === 'group' || p.group_id !== undefined
      return {
        name: 'arkSendRaw',
        args: {
          type: xmlGroup ? 'group' : 'private',
          peer: p.group_id ?? p.user_id,
          peerUid: xmlGroup ? '' : (buildPeer(p).peerUid || ''),
          elements: [{ json: xml }]
        }
      }
    }
    case 'delete_msg': {
      /* 常规路径：映射表里的 int32 id。补充路径：客户端拿历史/发送回执的
         19 位内核 msgId 来撤（不在映射表内）——先按 msgid 反查登记过的会话，
         查不到才要求 params 里带 group_id / user_id。大数不能盲撤，没定位就明确拒绝。 */
      const kid = msgid.toKernelId(p.message_id)
      if (kid !== null) {
        const m = peerOfMessage(p.message_id)
        return { name: 'recall', args: { type: m.type, id: m.peer, msgId: m.kid }, account: m.account }
      }
      const raw = String(p.message_id ?? '')
      if (/^\d{15,}$/.test(raw)) {
        if (p.group_id || p.user_id) {
          const type = p.group_id !== undefined ? 'group' : 'private'
          return { name: 'recall', args: { type, id: type === 'private' ? privatePeer(p.user_id) : String(p.group_id), msgId: raw } }
        }
        const meta = store.findMsgIdMeta(raw)
        if (meta && meta.peer) {
          const type = meta.chatType === 2 ? 'group' : 'private'
          return { name: 'recall', args: { type, id: type === 'private' ? privatePeer(meta.peer) : meta.peer, msgId: raw }, account: meta.account || undefined }
        }
      }
      throw new Error(`找不到该消息 ID；如查询历史消息，请同时指定群号或好友 QQ 号`)
    }
    case 'get_msg': {
      /* 补充路径先行：直接给 19 位内核 msgId + 会话（发送侧回执只有 seq/random，没进映射表） */
      const raw = String(p.message_id ?? '')
      if (/^\d{15,}$/.test(raw)) {
        if (p.group_id || p.user_id) {
          const type = p.group_id !== undefined ? 'group' : 'private'
          return { name: 'getMsg', args: { type, id: type === 'private' ? privatePeer(p.user_id) : String(p.group_id), msgId: raw } }
        }
        const meta = store.findMsgIdMeta(raw)
        if (meta && meta.peer) {
          const type = meta.chatType === 2 ? 'group' : 'private'
          return { name: 'getMsg', args: { type, id: type === 'private' ? privatePeer(meta.peer) : meta.peer, msgId: raw }, account: meta.account || undefined }
        }
      }
      const m = peerOfMessage(p.message_id)
      return { name: 'getMsg', args: { type: m.type, id: m.peer, msgId: m.kid }, account: m.account }
    }
    case 'get_login_info':
      return { name: 'selfInfo', args: {} }
    case 'get_status':
      return { name: 'services', args: {} }
    /* 实验台撤回：直接给内核 msgId + 会话（不走 OneBot message_id 映射表，
       19 位 msgId 一旦过 Number 就丢精度，…140147 会变成 …141000） */
    case 'recall_kernel':
      return { name: 'recall', args: {
        type: p.chat_type === 'group' ? 'group' : 'private',
        id: String(p.peer ?? ''),
        msgId: String(p.msg_id ?? '')
      } }
    /* 开发期只读探测：枚举服务方法名。没有面板入口，只有 /api/lab/invoke 能调 */
    case 'get_online_clients':
      return { name: 'onlineDevices', args: {} }
    case 'search_group':
      return { name: 'searchGroup', args: {
        keyword: String(p.keyword ?? p.keyWords ?? p.key ?? ''),
        count: Number(p.count ?? p.groupNum ?? 20) || 20,
        exact: !!(p.exact ?? p.exactSearch)
      } }
    case 'search_group_member':
      return { name: 'searchGroupMember', args: {
        group_id: String(p.group_id ?? p.group ?? ''),
        keyword: String(p.keyword ?? p.keyWords ?? p.key ?? '')
      } }
    case 'probe':
      return { name: 'probe', args: { g: p.g, re: p.re } }
    /* 开发期：在 QQ 进程内跑 JS（挖方法签名/源码），面板无入口 */
    case 'dev_eval':
      return { name: 'devEval', args: { js: String(p.js ?? '') } }
    /* 开发期：挂内核 listener 看推送 */
    case 'kernel_listen':
      return { name: 'kernelListen', args: { svc: p.svc, show: boolOf(p.show) } }
    /* 开发期实调：验证内核方法真实签名与返回形态 */
    case 'probe_call':
      return { name: 'probeCall', args: { g: p.g, m: p.m, args: p.args } }
    /* QQ 号 → 内核 uid：requestInfoByAccount，点赞等必须真 uid 的功能兜底用 */
    case 'find_uid':
      return { name: 'findUid', args: { uin: String(p.uin ?? p.user_id ?? p.uid ?? '') } }
    case 'userProfile':
      return { name: 'userProfile', args: { uin: String(p.uin ?? p.user_id ?? p.qq ?? ''), force: boolOf(p.force) } }
    /* 最近消息（群/好友）：getLatestDbMsgs 真历史通道。getMsgsIncludeSelf 也能用
       （peer, 起始msgId|'0', count, includeSelf），参数传错只会拿到空结果 */
    case 'get_group_msg_history':
      /* [QUOTE-PAGE-1212] msg_id 透传：不带取最新一页，带了就从该条往更早翻（引用老消息靠它）。
         message_id / msg_id / anchor 三个名字都认，int32 映射与 19 位内核 ID 两种口径都能当锚点 */
      return { name: 'msgHistory', args: { type: 'group', id: String(p.group_id ?? ''), count: p.count, msgId: historyAnchor(p) } }
    case 'get_friend_msg_history': {
      /* C2C 历史 peerUid 必须是 u_ uid（传 QQ 号 getLatestDbMsgs 恒空数组），
         有聊过记录的 uidmap 里都有 */
      const r = uidmap.resolve(String(p.user_id ?? ''))
      return { name: 'msgHistory', args: { type: 'private', id: r.ok ? r.uid : String(p.user_id ?? ''), count: p.count, msgId: historyAnchor(p) } }
    }
    /* 精华：标准调用只带 OneBot message_id，必须翻回内核 ID 与所属群；
       直接把它当内核 ID 会让合法消息永远操作失败。原生 19 位 ID 要显式给群号。 */
    case 'set_essence_msg':
    case 'delete_essence_msg': {
      const fnName = action === 'set_essence_msg' ? 'essenceAdd' : 'essenceDel'
      const rawEssenceId = String(p.message_id ?? '')
      const essenceKid = msgid.toKernelId(p.message_id)
      if (essenceKid !== null) {
        const m = peerOfMessage(p.message_id)
        if (m.type !== 'group') throw new Error('精华消息只能用于群消息')
        if (p.group_id !== undefined && String(p.group_id) !== String(m.peer)) {
          throw new Error(`该消息属于群 ${m.peer}，与 group_id ${p.group_id} 不一致`)
        }
        return { name: fnName, args: { id: m.peer, msgId: m.kid }, account: m.account }
      }
      if (/^\d{15,}$/.test(rawEssenceId) && p.group_id !== undefined) {
        return { name: fnName, args: { id: String(p.group_id), msgId: rawEssenceId } }
      }
      throw new Error('找不到该消息 ID；请用 OneBot 返回的 message_id，或提供原生消息 ID 与 group_id')
    }
    case 'get_essence_msg_list':
      return { name: 'essenceList', args: { id: String(p.group_id ?? '') } }
    case 'get_group_system_msg':
      return { name: 'groupNotify', args: {} }
    case 'qun_banner_notice':
      return { name: 'qunBannerNotice', args: { id: String(p.group_id ?? '') } }

    case 'qun_notice_list':
      return { name: 'qunNoticeList', args: { id: String(p.group_id ?? ''), start: Number(p.start ?? 0) || 0, count: Number(p.count ?? 20) || 20 } }

    case 'get_group_album_list':
      return { name: 'albumMain', args: { id: String(p.group_id ?? '') } }
    /* 合并转发：节点上传走 SsoSendLongMsg 裸包，卡片走 sendMsg+arkElement
       （见 payload/longmsg.js 头注释）。内核 forward 家族对本 session 恒 result=5，不可用 */
    case 'send_group_forward_msg':
    case 'send_private_forward_msg':
    case 'send_forward_msg': {
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 已在禁止发送名单中，消息未发送`)
      const isGroup = p.message_type === 'group' || p.group_id !== undefined
      const rawNodes = Array.isArray(p.messages) ? p.messages : []
      if (!rawNodes.length) throw new Error('合并转发内容不能为空')
      const peerObj = isGroup ? null : buildPeer(p)
      const nodes = parseForwardNodes(rawNodes)
      if (p.reply) throw new Error('合并转发不能和引用同发：服务端会丢弃引用，请分两条发送')
      return {
        name: 'forwardSend',
        args: {
          type: isGroup ? 'group' : 'private',
          peer: isGroup ? String(p.group_id ?? '') : String(p.user_id ?? ''),
          peerUid: isGroup ? '' : (peerObj.peerUid || ''),
          nodes,
          title: p.title
        }
      }
    }
    case 'upload_forward_msg':
    case 'upload_foward_msg': {
      const isGroup = p.group_id !== undefined && Number(p.group_id) > 0
      const rawNodes = Array.isArray(p.messages) ? p.messages : (Array.isArray(p.message) ? p.message : [])
      if (!rawNodes.length) throw new Error('转发消息内容不能为空')
      const nodes = parseForwardNodes(rawNodes)
      const peer = isGroup ? String(p.group_id) : String(getSelfId() || '10000')
      return { name: 'forwardUpload', args: { type: isGroup ? 'group' : 'private', peer, nodes } }
    }
    case 'get_forward_msg': {
      const rid = p.res_id ?? p.forward_id
      if (rid) return { name: 'forwardGet', args: { resId: String(rid) } }
      /* 标准 OneBot 传的是 id：纯数字按 message_id 翻本机映射，其余字符串本身当 resId */
      const anyId = p.id ?? p.message_id
      if (anyId === undefined || anyId === null || anyId === '') {
        throw new Error('缺少 id：需要 message_id 或 res_id')
      }
      const sid = String(anyId)
      if (!/^\d+$/.test(sid)) return { name: 'forwardGet', args: { resId: sid } }
      const kid = msgid.toKernelId(sid)
      if (!kid) throw new Error(`找不到该转发消息记录（message_id ${sid} 不在本机映射表里）`)
      const meta = msgid.metaOf(sid) || {}
      return {
        name: 'forwardGet',
        args: {
          msgId: kid,
          type: Number(meta.chatType) === 1 ? 'private' : 'group',
          peer: String(meta.peer || (p.group_id ?? p.user_id ?? ''))
        }
      }
    }
    case 'emoji_likes_list':
      return {
        name: 'emojiLikesList',
        args: {
          id: String(p.group_id ?? ''),
          msgSeq: String(p.msgSeq ?? ''),
          emojiId: String(p.emoji_id ?? ''),
          emojiType: p.emoji_type,
          cookie: p.cookie,
          count: p.count,
          isFirst: p.is_first
        }
      }
    /* ---------- P8：OIDB 通道（payload/qzone.js，Buffer 口径；「OIDB 145 死刑」
       已翻案——根因是 Uint8Array 被 napi coerce 成字符串，Buffer 一直可用） ---------- */
    case 'get_client_key':
      return { name: 'oidbClientKey', args: {} }
    case 'get_pskey':
      return { name: 'oidbPskey', args: { domains: Array.isArray(p.domains) && p.domains.length ? p.domains.map(String) : ['qzone.qq.com'] } }
    /* AI 语音（OIDB 0x929D/0x929B；0x929B 合成完成时服务端
       自己把语音发进群，客户端只做收据关联，见 onebot-server send_group_ai_record） */
    case 'get_ai_characters':
      return { name: 'aiVoiceList', args: { group: String(p.group_id ?? ''), chatType: Number(p.chat_type) || 1 } }
    case 'oidb_raw':
      /* 通用 OIDB 通道：app 侧拼包（flash.js），payload 只收发（qzone.js oidbRaw） */
      return { name: 'oidbRaw', args: { cmd: Number(p.cmd), sub: Number(p.sub) || 0, bodyHex: String(p.body_hex ?? p.bodyHex ?? ''), uinForm: boolOf(p.uin_form), wireName: String(p.wire_name ?? '') } }
    case 'sso_raw':
      /* 通用裸包通道（LightAppSvc / trpc 等非 OIDB 信封命令） */
      return { name: 'ssoRaw', args: { cmd: String(p.cmd ?? ''), bodyHex: String(p.body_hex ?? p.bodyHex ?? '') } }
    /* 已读标记（内核 msgService.setMsgRead） */
    case 'mark_group_read':
      return { name: 'markRead', args: { type: 'group', id: String(p.group_id ?? '') } }
    case 'mark_private_read':
      return { name: 'markRead', args: { type: 'private', id: String(p.user_id ?? ''), peerUid: (buildPeer(p).peerUid || String(p.user_id ?? '')) } }
    case 'mark_read_all':
      return { name: 'markReadAll', args: {} }
    case 'get_ai_record':
    case 'send_group_ai_record':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'aiVoice', args: { group: String(p.group_id ?? ''), voiceId: String(p.character ?? p.voice_id ?? ''), text: String(p.text ?? ''), chatType: Number(p.chat_type) || 1, maxPolls: Number(p.max_polls) || 30 } }
    case 'get_friend_list':
      return { name: 'friendList', args: {} }
    case 'get_group_list':
      return { name: 'groupList', args: {} }
    case 'get_group_directory':
      /* 结构化群列表（面板群号下拉用），payload 回 JSON 串 */
      return { name: 'groupDirectory', args: {} }
    case 'get_group_member_list':
      return { name: 'groupMembers', args: { id: String(p.group_id ?? '') } }
    case 'get_recent_contact':
      return { name: 'recentList', args: {} }
    case 'set_group_ban':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupMute', args: { id: p.group_id, uid: toMemberUid(p.user_id), seconds: p.duration } }
    case 'set_group_whole_ban':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupMuteAll', args: { id: p.group_id, on: boolOf(p.enable) } }
    case 'set_group_kick':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupKick', args: { id: p.group_id, uid: toMemberUid(p.user_id), reject: boolOf(p.reject_add_request) } }
    case 'set_group_admin':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupSetAdmin', args: { id: p.group_id, uid: toMemberUid(p.user_id), on: !!p.enable } }
    case 'set_group_card':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupCard', args: { id: p.group_id, uid: toMemberUid(p.user_id), card: String(p.card ?? '') } }
    case 'set_group_name':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupName', args: { id: p.group_id, name: p.group_name ?? p.name } }
    case 'set_group_anonymous':
      return { name: 'switchAnonymousChat', args: { id: p.group_id, on: p.enable !== false } }
    case 'send_group_notice':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupAnnounce', args: { id: p.group_id, text: p.content ?? p.text } }
    /* 群文件系（旁挂可用子集，见 docs/report-p5-heavy-actions.md） */
    case 'get_group_file_space':
      return { name: 'groupSpace', args: { id: String(p.group_id ?? '') } }
    case 'get_group_file_count':
      return {
        name: 'groupFileCount',
        args: Array.isArray(p.group_ids) && p.group_ids.length
          ? { ids: p.group_ids.map(String) }
          : { id: String(p.group_id ?? '') }
      }
    case 'create_group_folder':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupFolderCreate', args: { id: p.group_id, name: p.name ?? p.folder_name } }
    case 'delete_group_folder':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupFolderDelete', args: { id: p.group_id, folderId: p.folder_id ?? p.fid } }
    case 'delete_group_file':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      /* OneBot 标准用 busid 表示所在文件夹；面板/实验台用 folder_id，两个都收 */
      return { name: 'groupFileDelete', args: { id: p.group_id, fileId: p.file_id ?? p.fileId ?? p.uuid, folderId: p.folder_id ?? p.busid } }
    case 'set_group_file_name':
    case 'rename_group_file': /* 注意：内核 renameGroupFile 对旁挂会话恒拒，
        正常路径是 OneBot 层/实验台直走 flash.groupFileRename（OIDB 0x6D6_4），这里是最后的兜底 */
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'groupFileRename', args: { id: p.group_id, fileId: p.file_id ?? p.fileId ?? p.uuid, name: p.name ?? p.new_name ?? p.file_name, folderId: p.folder_id } }
    case 'move_group_file':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      /* payload 的 dest 是 folderId、src 是 fromFolderId；
         OneBot 标准 current_parent_directory 是源、target_parent_directory 是目标。 */
      return { name: 'groupFileMove', args: { id: p.group_id, fileId: p.file_id ?? p.fileId ?? p.uuid, folderId: p.target_parent_directory ?? p.folder_id, fromFolderId: p.current_parent_directory ?? p.from_folder_id } }
    case 'friend_poke':
      /* 原生 MSF 戳一戳只要目标 QQ 号（OIDB uin 字段），不再需要 findUid 查 peerUid */
      return { name: 'poke', args: { type: 'private', uid: String(p.user_id) } }
    case 'group_poke':
      if (blockedHit(p)) throw new Error(`群 ${p.group_id} 在禁止发送名单内`)
      return { name: 'poke', args: { type: 'group', id: p.group_id, uid: String(p.user_id) } }
    case 'send_like': {
      /* QQ 号与 uid 都带上，由 payload 层按接口字段名自行取用
         （uidmap 有记录时只传 uid 会把 QQ 号丢掉）。 */
      const raw = String(p.user_id ?? '')
      const r = uidmap.resolve(raw)
      return { name: 'like', args: { uid: r.ok ? r.uid : raw, uin: raw, count: p.times } }
    }
    case 'set_qq_profile':
      return {
        name: 'profileSet',
        args: { nick: p.nickname ?? p.nick, sign: p.personal_sign ?? p.personal_note ?? p.sign }
      }
    case 'set_msg_emoji_like': {
      const rawId = String(p.message_id ?? '')
      /* 先看是不是内核原生的 seq/msgId（getMsgs 读历史拿到的）：
         msgid 表里是 int32，Number 化大数必丢精度，不能先查表。
         kseq 标记 = 实验台明确说这是内核侧编号。 */
      if (/^\d{15,}$/.test(rawId) || p.kseq) {
        return {
          name: 'emojiLike',
          args: { id: String(p.group_id ?? p.user_id ?? ''), msgId: rawId, code: String(p.emoji_id ?? p.reaction_id ?? 128077) }
        }
      }
      const m = peerOfMessage(p.message_id)
      return {
        name: 'emojiLike',
        args: { id: m.peer, msgId: m.kid, code: String(p.emoji_id ?? p.reaction_id ?? 128077) },
        account: m.account
      }
    }
    case 'sendRecord':
      return { name: 'sendRecord', args: {
        type: p.group_id !== undefined ? 'group' : 'private',
        id: String(p.group_id ?? p.user_id ?? ''),
        file: String(p.file || ''),
        duration: Number(p.duration || 1),
        peerUid: String(p.peer_uid || p.peerUid || ''),
        voiceFormat: Number(p.voice_format || 1),
        dryRun: !!p.dry_run
      } }
    case 'profileCache':
      return { name: 'profileCache', args: {} }
    case 'pttTrans':
      return { name: 'pttTrans', args: { type: String(p.type || 'group'), id: String(p.id || ''), meta: p.meta || null } }
    case 'get_version_info':
      return null // 静态信息，不进内核
    /* ---------- 内核扩展能力：资料详情 / 群扩展 / 在线状态 / 收藏 / 草稿 / 会话开关 ---------- */
    case 'get_user_detail':
      return { name: 'userDetail', args: { uin: String(p.uin ?? p.user_id ?? p.qq ?? '') } }
    case 'check_friend_status':
      return { name: 'friendFlags', args: { uin: String(p.uin ?? p.user_id ?? p.qq ?? ''), uid: String(p.uid ?? p.peer_uid ?? p.peerUid ?? '') } }
    case 'get_recent_used_face':
      return { name: 'recentUsedFace', args: { count: p.count } }
    case 'get_group_avatar_wall':
      return { name: 'groupAvatarWall', args: { group_id: String(p.group_id ?? '') } }
    case 'get_group_share_card':
      return { name: 'groupShareCard', args: { group_id: String(p.group_id ?? '') } }
    case 'get_group_member_limit':
      return { name: 'groupMemberLimit', args: { group_id: String(p.group_id ?? '') } }
    case 'get_group_msg_limit':
      return { name: 'groupMsgLimit', args: { group_id: String(p.group_id ?? '') } }
    case 'get_group_essence_switch':
      return { name: 'essenceSwitch', args: { group_id: String(p.group_id ?? '') } }
    case 'get_group_member_v2':
      return { name: 'groupMembersV2', args: { group_id: String(p.group_id ?? '') } }
    case 'get_online_status_friends':
      return { name: 'onlineStatusFriends', args: {} }
    case 'get_status_aggregation':
      return { name: 'statusAggregation', args: {} }
    case 'get_status_entrance':
      return { name: 'statusEntrance', args: {} }
    case 'get_status_likes':
      return { name: 'statusLikes', args: { time: p.time } }
    case 'get_collection_user_info':
      return { name: 'collectionUserInfo', args: {} }
    case 'get_collection_groups':
      return { name: 'collectionGroups', args: {} }
    case 'get_collection_items':
      return { name: 'collectionItems', args: { count: p.count } }
    case 'get_msg_draft':
    case 'set_msg_draft':
    case 'delete_msg_draft': {
      const draftArgs = {
        group_id: p.group_id,
        user_id: p.user_id,
        peer_uid: p.peer_uid ?? p.peerUid ?? p.uid
      }
      if (action === 'get_msg_draft') return { name: 'msgDraft', args: draftArgs }
      if (action === 'delete_msg_draft') return { name: 'deleteMsgDraft', args: draftArgs }
      return { name: 'setMsgDraft', args: { ...draftArgs, text: p.text ?? p.content ?? p.message, elements: p.elements } }
    }
    case 'set_contact_top':
      return { name: 'contactTop', args: { group_id: p.group_id, user_id: p.user_id, peer_uid: p.peer_uid ?? p.peerUid ?? p.uid, enable: p.enable ?? p.on ?? p.top ?? true } }
    case 'set_mark_unread':
      return { name: 'markUnread', args: { group_id: p.group_id, user_id: p.user_id, peer_uid: p.peer_uid ?? p.peerUid ?? p.uid, enable: p.enable ?? p.on ?? true } }
    case 'get_group_msg_storage_time':
      return { name: 'msgStorageTime', args: {} }
    /* ---------- 内核扩展能力：设置 / 主题 / 好友分组 / 最近会话 / 搜索 ---------- */
    case 'get_setting_need_confirm':
      return { name: 'settingNeedConfirm', args: {} }
    case 'get_setting_auto_login':
      return { name: 'settingAutoLogin', args: {} }
    case 'get_setting_self_start':
      return { name: 'settingSelfStart', args: {} }
    case 'get_file_auto_download':
      return { name: 'fileAutoDownload', args: {} }
    case 'get_white_switch_config':
      return { name: 'whiteSwitchConfig', args: {} }
    case 'get_qbrowser_switch':
      return { name: 'qbrowserSwitch', args: {} }
    case 'get_theme_list':
      return { name: 'themeList', args: {} }
    case 'get_theme_packages':
      return { name: 'themePackages', args: {} }
    case 'get_template_themes':
      return { name: 'templateThemes', args: {} }
    case 'get_theme_history':
      return { name: 'themeHistory', args: {} }
    case 'get_followed_public_accounts':
      return { name: 'followedAccounts', args: {} }
    case 'get_country_options':
      return { name: 'countryOptions', args: {} }
    case 'get_friend_categories':
      return { name: 'friendCategories', args: {} }
    case 'get_friend_category':
      return { name: 'friendCategory', args: { category_id: p.category_id ?? p.id } }
    case 'get_friend_category_name':
      return { name: 'friendCategoryName', args: { uid: p.peer_uid ?? p.peerUid ?? p.uid, user_id: p.user_id } }
    case 'get_add_friend_blocked_list':
      return { name: 'addFriendBlockedList', args: {} }
    case 'get_recent_contacts':
      return { name: 'kernelRecentContacts', args: {} }
    case 'get_auto_reply_list':
      return { name: 'autoReplyList', args: {} }
    case 'get_recent_used_emoji':
      return { name: 'recentUsedEmoji', args: {} }
    case 'get_hidden_sessions':
      return { name: 'hiddenSessions', args: {} }
    case 'get_cur_hidden_session':
      return { name: 'curHiddenSession', args: {} }
    case 'get_group_pay_to_join':
      return { name: 'groupPayToJoin', args: { group_id: String(p.group_id ?? p.id ?? '') } }
    case 'get_group_tag_records':
      return { name: 'groupTagRecords', args: { group_id: String(p.group_id ?? p.id ?? '') } }
    case 'get_group_banner_switch':
      return { name: 'groupBannerSwitch', args: {} }
    case 'get_search_history':
      return { name: 'searchHistory', args: {} }
    case 'get_search_functions':
      return { name: 'searchFunctions', args: {} }
    case 'apiGw':
      return { name: 'apiGw', args: { service: String(p.service ?? ''), method: String(p.method ?? ''), hex: String(p.hex ?? p.body_hex ?? '') } }
    case 'groupMembersOidb':
      return { name: 'groupMembersOidb', args: { id: String(p.id || '') } }
    case 'listPtt':
      return { name: 'listPtt', args: { type: String(p.type || 'group'), id: String(p.id || ''), count: Number(p.count || 50) } }
    case 'msgDetail':
      return { name: 'msgDetail', args: { type: String(p.type || 'group'), id: String(p.id || ''), msgId: String(p.msgId || '') } }
    case 'nativeCheck':
      return { name: 'nativeCheck', args: {} }
    case 'pttCheck':
      return { name: 'pttCheck', args: { type: String(p.type || 'group'), id: String(p.id || ''), msgId: String(p.msgId || '') } }
    case 'pttMeta':
      return { name: 'pttMeta', args: { msgId: String(p.msgId || '') } }
    case 'pttRun':
      return { name: 'pttRun', args: { type: String(p.type || 'group'), id: String(p.id || ''), pick: String(p.pick || 'msgId') } }
    case 'pttTrig':
      return { name: 'pttTrig', args: { type: String(p.type || 'group'), id: String(p.id || ''), msgId: String(p.msgId || '') } }
    case 'pushHook':
      return { name: 'pushHook', args: { rva: String(p.rva || '') } }
    case 'pushTake':
      return { name: 'pushTake', args: {} }
    case 'pushTakePost':
      return { name: 'pushTakePost', args: {} }
    case 'pushWatch':
      return { name: 'pushWatch', args: {} }
    case 'pushWatchHits':
      return { name: 'pushWatchHits', args: {} }
    case 'pushWatchStat':
      return { name: 'pushWatchStat', args: {} }
    case 'pushWatchStop':
      return { name: 'pushWatchStop', args: {} }
    case 'readMem':
      return { name: 'readMem', args: { addr: String(p.addr || ''), len: Number(p.len || 128) } }
    default:
      throw new Error(`暂不支持该功能：${action}`)
  }
}

/**
 * @param {string} action OneBot 11 action
 * @param {object} params
 * @param {number} [timeoutMs=15000]
 * @returns {Promise<{ok:true, ret:string, name:string} | {ok:false, err:string, retcode:number}>}
 */
/* 私聊发送只认 uid（u_xxx），光给 QQ 号 payload 会直接拒。
 * 发之前如果 uid 表里没有这个号，就用好友列表补一次，省得用户还要先让对方发消息。 */
function needsPeerUid (action, p) {
  if (!p) return false
  const priv = action === 'send_private_msg' ||
    (action === 'send_msg' && p.group_id === undefined && p.user_id !== undefined)
  if (!priv) return false
  const u = String(p.user_id ?? p.qq ?? '')
  return !!u && !/^u_/.test(u) && !uidmap.resolve(u).ok
}

async function seedFriendUidTable (timeoutMs) {
  try {
    const r = await callOn(null, 'get_friend_list', {}, timeoutMs)
    if (!r || !r.ok) return
    let d = r.ret
    if (typeof d === 'string') { try { d = JSON.parse(d) } catch { return } }
    const arr = Array.isArray(d) ? d : (d && (d.list || d.friends || d.data)) || []
    uidmap.seedFromBuddyList(arr.map((f) => ({
      user_id: f.user_id ?? f.uin ?? (f.uid ? uidmap.toQq(f.uid) : undefined),
      uid: f.uid
    })))
  } catch { /* 补表失败就让后续按原逻辑报错，别把真实原因盖掉 */ }
}

/* 请求级账号上下文：OneBot 的 self_id 需要贯穿到专用分支里的 kernel.call。
   用 getBuiltinModule 取而不是顶层 import：隔离测试环境会剥离 import 行，
   取不到就降级成直通，不至于整个模块加载失败 */
const ALS = (typeof process !== 'undefined' && typeof process.getBuiltinModule === 'function')
  ? process.getBuiltinModule('node:async_hooks').AsyncLocalStorage
  : null
const callCtx = ALS ? new ALS() : { run: (k, fn) => fn(), getStore: () => null }

export async function call (action, params = {}, timeoutMs = 15000) {
  return callOn(callCtx.getStore() ?? null, action, params, timeoutMs)
}

/** 把后续所有 kernel.call 绑定到指定账号（来自 OneBot 请求的 self_id） */
export function withAccount (key, fn) {
  return callCtx.run(key == null || key === '' ? null : String(key), fn)
}

/**
 * 指名账号调用。key 可以是最号 uin 或进程 pid，空 = 当前账号。
 * @param {string|number|null} key
 * @param {string} action
 * @param {object} params
 * @param {number} [timeoutMs=15000]
 */
/* 出站媒体预处理：远程引用物化 + 语音转 SILK（与私有树同口径） */
const MEDIA_LIMITS = {
  image: { label: '图片', maxBytes: 30 * 1024 * 1024, timeoutMs: 60000 },
  video: { label: '视频', maxBytes: 512 * 1024 * 1024, timeoutMs: 300000 },
  record: { label: '语音', maxBytes: 20 * 1024 * 1024, timeoutMs: 60000 }
}

async function prepareOutboundMedia (action, params) {
  const p = (params && typeof params === 'object') ? params : {}
  const tempFiles = []
  const out = Object.assign({}, p)
  const seen = new Map()

  const resolveRef = async (ref, kind) => {
    const key = kind + ':' + ref
    if (seen.has(key)) return seen.get(key)
    const lim = MEDIA_LIMITS[kind] || MEDIA_LIMITS.image
    const r = await materializeMedia(ref, lim)
    if (r.temp) tempFiles.push(r.path)
    seen.set(key, r.path)
    return r.path
  }

  const fixSeg = async (s, kind) => {
    const d = (s && s.data && typeof s.data === 'object') ? s.data : s
    const raw = kind === 'image' ? (d.file ?? d.path ?? '') : (d.path ?? d.file ?? '')
    if (!isRemoteRef(raw)) return s
    const np = await resolveRef(String(raw), kind)
    const patch = { file: np, path: np }
    if (s && s.data && typeof s.data === 'object') return Object.assign({}, s, { data: Object.assign({}, s.data, patch) })
    return Object.assign({}, s, patch)
  }

  /* 语音：物化后统一转 SILK，回填实际时长（用户显式给的时长优先） */
  const fixRecord = async (s) => {
    const s2 = await fixSeg(s, 'record')
    const d = (s2 && s2.data && typeof s2.data === 'object') ? s2.data : s2
    const rawPath = String((d.path ?? d.file ?? '') || '')
    if (!rawPath) return s2
    const tr = await voice.transcodeToSilk(rawPath)
    if (tr.converted) tempFiles.push(tr.path)
    const patch = { path: tr.path, file: tr.path }
    if (!d.duration) patch.duration = tr.duration
    if (s2 && s2.data && typeof s2.data === 'object') return Object.assign({}, s2, { data: Object.assign({}, s2.data, patch) })
    return Object.assign({}, s2, patch)
  }

  if (['send_msg', 'send_private_msg', 'send_group_msg', 'send_message'].includes(action)) {
    let msg = p.message
    if (typeof msg === 'string' && msg.includes('[CQ:')) msg = parseCqString(msg)
    if (Array.isArray(msg)) {
      const segs = []
      for (const s of msg) {
        if (!s || typeof s !== 'object') { segs.push(s); continue }
        const t = s.type
        if (t === 'image') segs.push(await fixSeg(s, 'image'))
        else if (t === 'video') segs.push(await fixSeg(s, 'video'))
        else if (t === 'record' || t === 'voice') segs.push(await fixRecord(s))
        else segs.push(s)
      }
      out.message = segs
    }
  } else if (action === 'send_image' || action === 'send_video' || action === 'send_record' || action === 'sendRecord') {
    const kind = action === 'send_image' ? 'image' : (action === 'send_video' ? 'video' : 'record')
    const raw = p.file ?? p.path ?? ''
    if (isRemoteRef(raw)) {
      const np = await resolveRef(String(raw), kind)
      out.file = np
      out.path = np
    }
    if (kind === 'record') {
      const fp = String(out.file ?? out.path ?? '')
      if (fp) {
        const tr = await voice.transcodeToSilk(fp)
        if (tr.converted) tempFiles.push(tr.path)
        out.file = tr.path
        out.path = tr.path
        if (!out.duration) out.duration = tr.duration
      }
    }
  }
  return { params: out, tempFiles }
}

export async function callOn (key, action, params = {}, timeoutMs = 15000) {
  start()
  if (needsPeerUid(action, params)) await seedFriendUidTable(timeoutMs)
  let prep
  try { prep = await prepareOutboundMedia(action, params) } catch (e) { return { ok: false, err: e.message, retcode: 1400 } }
  params = prep.params
  const cleanup = () => { try { cleanupTempFiles(prep.tempFiles) } catch {} }
  let t
  try {
    t = translate(action, params)
  } catch (e) {
    cleanup()
    return { ok: false, err: e.message, retcode: 1400 } // 参数/翻译层错误
  }
  /* 消息操作必须落在消息所属账号上：跨账号静默改路由会作用到另一个账号的消息 */
  if (t && t.account) {
    const target = (key === null || key === undefined || key === '') ? String(selfId || '') : String(key)
    if (/^\d{5,12}$/.test(target) && t.account !== target) {
      cleanup()
      return { ok: false, err: `该消息属于账号 ${t.account}，与目标账号 ${target} 不一致`, retcode: 1404 }
    }
  }
  if (t === null) {
    cleanup()
    if (action === 'get_version_info') {
      return { ok: true, ret: JSON.stringify({ app_name: 'FrishLuna', protocol: 'OneBot v11' }), name: action }
    }
    return { ok: false, err: '未实现', retcode: 1404 }
  }
  const acct = key ? bridge.byKey(key) : bridge.current()
  if (!acct || !acct.bridge.connected) {
    cleanup()
    return {
      ok: false,
      err: key ? `账号 ${key} 未连接（请确认 QQ 已正常启动）` : '消息服务未连接（请确认 QQ 已正常启动并登录）',
      retcode: 1404
    }
  }
  seq += 1
  const my = seq
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      /* 先取再删：overflow 标记是 q-overflow 时打在 pending 条目上的，
         这里作用域里没有别的 p —— 野引用会在超时路径抛 ReferenceError，
         调用方的 Promise 永不 resolve（永久挂死） */
      const ent = pending.get(my)
      pending.delete(my)
      /* 还躺在队列里没写出去的，超时就撤掉；已经交给 QQ 的只能如实说结果未知 */
      let cancelled = false
      try { cancelled = acct.bridge.cancel ? acct.bridge.cancel(my) : false } catch { cancelled = false }
      resolve({
        ok: false,
        err: cancelled
          ? `命令未发出（排队超时，${action}）`
          : (ent && ent.overflow)
            ? `QQ 事件队列过载且回执，${action} 结果未知（可稍后重试）`
            : `QQ 响应超时（${timeoutMs}ms）：${action}，结果未知`,
        retcode: 1401
      })
    }, timeoutMs)
    const done = (v) => { cleanup(); resolve(v) }
    pending.set(my, { resolve: done, timer, chunks: {}, got: 0, pid: acct.pid })
    let sent = false
    try {
      sent = acct.bridge.send({ cmd: 'op', name: t.name, args: t.args, seq: my }) !== false
    } catch (e) {
      sent = false
      pending.delete(my)
      clearTimeout(timer)
      cleanup()
      return resolve({ ok: false, err: '消息连接发送失败：' + e.message, retcode: 1402 })
    }
    if (!sent) {
      pending.delete(my)
      clearTimeout(timer)
      cleanup()
      return resolve({ ok: false, err: '消息连接不可写（请确认 QQ 端注入正常）', retcode: 1402 })
    }
  })
}

/** 是否连接 */
export function status () {
  const online = !!(tx().connected)
  return {
    online,
    uin: selfId,
    endpoint: { from: '内置', pid: tx().pid ?? null },
    msgidSize: msgid.size(),
    uidmapSize: uidmap.size(),
    blockedGroups: getBlockedGroups()
  }
}

/** 管道回环探活；顺带补 selfId（OneBot 事件与外部客户端都靠它识别本号） */
export async function probe () {
  const t0 = Date.now()
  if (!tx().connected) return { ok: false, online: false, ms: 0 }
  const r = await call('get_login_info', {}, 8000)
  if (r.ok && !selfId) {
    try {
      const info = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
      const uin = info && (info.uin || info.user_id)
      if (uin) setSelfId(uin)
    } catch {}
  }
  return { ok: r.ok, online: true, ms: Date.now() - t0, err: r.ok ? undefined : r.err }
}

function deps (ev) {
  /* 多账号：事件自带 __selfId（accounts.js 打上去的），没有才退回全局 */
  const sid = Number((ev && ev.__selfId) || selfId) || 0
  return {
    /* 注册映射时带上账号：同一内核 msgId 在不同账号下各自独立，不互相覆盖 */
    toOneBotId: (kid, info) => msgid.toOneBotId(kid, Object.assign({ account: sid ? String(sid) : '' }, info || {})),
    toQq: (u) => uidmap.toQq(u),
    selfId: sid,
    /* 引用段补内容：OneBot id 查已登记映射，正文/发送者查本地落库 */
    quotedLookup: (kid) => {
      const k = String(kid || '')
      if (!k) return null
      const acct = sid ? String(sid) : ''
      let m = null
      try { m = store.findMessageByKernelId(k) } catch { m = null }
      let obId = msgid.fromKernelId(k, acct) || (m && m.messageId) || null
      if (!obId) {
        /* 被引用消息不在映射表/本地库：补登记成同一套 OneBot id，reply.id 可直接查/撤 */
        try {
          obId = msgid.toOneBotId(k, {
            account: acct,
            peer: m ? String(m.peer || '') : '',
            chatType: m ? Number(m.chatType) || 1 : undefined
          })
        } catch { obId = null }
      }
      if (!obId && !m) return null
      return {
        message_id: obId || null,
        sender_uin: m ? m.senderUin : '',
        sender_nick: m ? m.senderNick : '',
        time: m ? m.time : 0,
        text: m ? m.text : ''
      }
    }
  }
}

/** host 侧把内核原始消息喂进来（index.js 接 inbound/payload 事件后调它） */
export function feedKernelEvent (ev) {
  if (!ev || typeof ev !== 'object') return
  if (ev.evt === 'msg' && Array.isArray(ev.list)) {
    const d = deps(ev)
    for (const m of ev.list) {
      const e = toMessageEvent(m, d)
      if (!e) continue
      /* 入站消息落库：重启后面板还能查历史，撤回也能按 id 找到会话 */
      try {
        store.saveMessage({
          account: String(d.selfId || (ev.__pid || '')),
          kernelId: String(m.msgId || ''),
          messageId: e.message_id,
          chatType: e.message_type === 'group' ? 2 : 1,
          peer: String(e.group_id || e.user_id || ''),
          senderUin: String(e.user_id || ''),
          senderNick: String((e.sender && e.sender.nickname) || ''),
          time: (Number(e.time) || 0) * 1000 || Date.now(),
          text: String(e.raw_message || '')
        })
      } catch { /* 存不了不影响事件派发 */ }
      events.emit('message', e)
    }
  } else if (ev.evt === 'msg-recall') {
    const e = toRecallEvent(ev.args ?? ev.raw, deps(ev))
    if (e) events.emit('notice', e)
  } else if (ev.evt === 'poke') {
    const e = toPokeEvent(ev, deps(ev))
    if (e) events.emit('notice', e)
  } else if (ev.evt === 'inbound-timeout') {
    events.emit('kernel_warning', { kind: 'inbound-timeout', tries: ev.tries, lastErr: ev.lastErr })
  } else if (ev.evt === 'q-overflow') {
    /* QQ 端事件队列打满丢过数据：给在等回执的调用打标，超时文案如实说原因 */
    for (const p of pending.values()) p.overflow = true
    events.emit('kernel_warning', { kind: 'q-overflow', dropped: Number(ev.dropped) || 0 })
  }
}

/** 收到内核原始消息里的 uid 增量回填 uidmap */
export function feedUidCandidate (list) {
  if (Array.isArray(list)) uidmap.backfill(list)
}

/** 事件观察层（watch.js）产出的 notice 直接派发到 OneBot 订阅方 */
export function pushNotice (e) {
  if (e && e.post_type) events.emit('notice', e)
}

/** uin 由 host 在拿到登录态时注入 */
export function setSelfId (uin) {
  selfId = Number(uin) || 0
}
export function getSelfId () {
  return selfId
}

/** 指名账号的 uin：OneBot 的 self_id 路由必须按账号取，不能用全局单值。
 *  key 可以是 uin 或 pid；查不到时退回全局（单账号场景兼容）。 */
export function getSelfIdFor (key) {
  if (key === undefined || key === null || key === '') return selfId
  const a = bridge.byKey(String(key))
  if (a && a.uin) return Number(a.uin)
  return selfId
}

/* 重置（配置变更时） */
export function reset () {
  msgid.reset()
}

/* 启动：协议端是内置的，这里只挂事件 */
export async function boot () {
  start()
  return { ok: true, mode: 'builtin' }
}
