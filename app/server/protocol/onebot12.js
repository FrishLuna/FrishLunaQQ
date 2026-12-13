// 行为对齐 OneBot v12 规范（事件方向）
// v11 事件 → v12 事件形状：type/detail_type/sub_type、字符串 ID、段名 mention/mention_all。
// 纯函数，无 IO；v11 帧原样保留，由调用方按连接格式分别推送。

const FORMATS = new Set(['v11', 'v12', 'both'])

/** 事件/连接格式归一：不认识的一律空串（调用方回落默认） */
export function resolveFormat (raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase()
  return FORMATS.has(s) ? s : ''
}

/** URL 里声明格式：?format=v12 或路径带 /v12 */
export function formatFromUrl (url) {
  try {
    const u = new URL(String(url), 'http://localhost')
    const q = resolveFormat(u.searchParams.get('format'))
    if (q) return q
    if (/\/v12(\/|$)/i.test(u.pathname)) return 'v12'
  } catch { /* 非法 URL 交给调用方默认 */ }
  return ''
}

const sid = (v) => (v === undefined || v === null || v === '' ? '' : String(v))
/* 事件 id 供客户端去重：notice/request 没有 message_id，用自增序号保证同秒多条不撞 */
let evSeq = 0
const nextId = (p) => p + (++evSeq).toString(36)
const sec = (t) => {
  const n = Number(t)
  return Number.isFinite(n) && n > 0 ? n : Math.floor(Date.now() / 1000)
}

/** v11 消息段 → v12 段。v12 没有 face 段，表情降级成文本占位。 */
function segToV12 (seg) {
  const d = (seg && seg.data) || {}
  switch (seg && seg.type) {
    case 'text':
      return { type: 'text', data: { text: String(d.text == null ? '' : d.text) } }
    case 'at':
      return String(d.qq) === 'all'
        ? { type: 'mention_all', data: {} }
        : { type: 'mention', data: { user_id: sid(d.qq) } }
    case 'reply':
      return { type: 'reply', data: { message_id: sid(d.id) } }
    case 'image':
      return { type: 'image', data: { file_id: sid(d.file_id || d.file), ...(d.url ? { url: String(d.url) } : {}) } }
    case 'record':
      return { type: 'voice', data: { file_id: sid(d.file_uuid || d.file) } }
    case 'video':
      return { type: 'video', data: { file_id: sid(d.file) } }
    case 'file':
      return { type: 'file', data: { file_id: sid(d.file_id || d.file), file_name: String(d.name || '') } }
    case 'json':
      return { type: 'json', data: { data: String(d.data || '') } }
    case 'face':
    case 'mface':
      return { type: 'text', data: { text: `[face:${sid(d.id)}]` } }
    default:
      return seg && seg.type
        ? { type: 'text', data: { text: `[${seg.type}]` } }
        : null
  }
}

function messageEvent (ev) {
  const isGroup = ev.message_type === 'group'
  const out = {
    id: (ev.post_type === 'message_sent' ? 's' : 'm') + sid(ev.message_id),
    time: sec(ev.time),
    type: ev.post_type === 'message_sent' ? 'message_sent' : 'message',
    detail_type: isGroup ? 'group' : 'private',
    sub_type: '',
    message_id: sid(ev.message_id),
    message: (Array.isArray(ev.message) ? ev.message : []).map(segToV12).filter(Boolean),
    alt_message: String(ev.raw_message || ''),
    user_id: sid(ev.user_id),
    sender: {
      user_id: sid(ev.user_id),
      nickname: String((ev.sender && ev.sender.nickname) || ''),
      card: String((ev.sender && ev.sender.card) || '')
    }
  }
  if (isGroup) out.group_id = sid(ev.group_id)
  else if (ev.target_id != null) out.target_id = sid(ev.target_id)
  return out
}

/* v11 notice_type（含 notify 子类）→ v12 detail_type */
const NOTICE_KIND = {
  group_upload: 'group_upload',
  group_admin: 'group_admin',
  group_decrease: 'group_decrease',
  group_increase: 'group_increase',
  group_ban: 'group_ban',
  group_card: 'group_card',
  group_recall: 'group_recall',
  friend_recall: 'friend_recall',
  friend_add: 'friend_add',
  essence: 'essence',
  group_msg_emoji_like: 'group_msg_emoji_like',
  offline_file: 'offline_file',
  client_status: 'client_status'
}

function noticeEvent (ev) {
  const nt = String(ev.notice_type || '')
  let detail = NOTICE_KIND[nt] || nt
  let sub = ev.sub_type
  if (nt === 'notify') {
    /* v11 把戳一戳/运气王/荣誉塞在 notice.notify.sub_type 里，v12 直接当 detail_type */
    detail = String(sub || 'notify')
    sub = undefined
  }
  const out = { id: nextId('n'), time: sec(ev.time), type: 'notice', detail_type: detail }
  if (sub !== undefined && sub !== '') out.sub_type = String(sub)
  for (const k of ['group_id', 'user_id', 'operator_id', 'target_id', 'message_id', 'sender_id']) {
    if (ev[k] !== undefined && ev[k] !== null && ev[k] !== '') out[k] = sid(ev[k])
  }
  if (ev.card_new !== undefined) out.card_new = String(ev.card_new)
  if (ev.card_old !== undefined) out.card_old = String(ev.card_old)
  if (ev.duration !== undefined) out.duration = Number(ev.duration) || 0
  if (ev.file) {
    out.file = {
      file_id: sid(ev.file.id),
      file_name: String(ev.file.name || ''),
      file_size: Number(ev.file.size) || 0
    }
  }
  return out
}

function requestEvent (ev) {
  const detail = String(ev.request_type || 'friend')
  const out = { id: nextId('r'), time: sec(ev.time), type: 'request', detail_type: detail }
  if (ev.sub_type !== undefined && ev.sub_type !== '') out.sub_type = String(ev.sub_type)
  for (const k of ['user_id', 'group_id']) {
    if (ev[k] !== undefined && ev[k] !== null && ev[k] !== '') out[k] = sid(ev[k])
  }
  out.comment = String(ev.comment || '')
  out.flag = sid(ev.flag)
  return out
}

function metaEvent (ev) {
  const detail = ev.meta_event_type === 'heartbeat' ? 'heartbeat' : 'lifecycle'
  const out = { id: 'e' + detail, time: sec(ev.time), type: 'meta', detail_type: detail, self_id: sid(ev.self_id) }
  if (ev.sub_type) out.sub_type = String(ev.sub_type)
  if (detail === 'heartbeat') out.interval = Number(ev.interval) || 0
  return out
}

/**
 * v11 事件 → v12 事件。
 * @returns {object|null} 认不出的事件类型返回 null（不猜）
 */
export function toEvent (ev) {
  if (!ev || typeof ev !== 'object') return null
  switch (ev.post_type) {
    case 'message':
    case 'message_sent':
      return messageEvent(ev)
    case 'notice':
      return noticeEvent(ev)
    case 'request':
      return requestEvent(ev)
    case 'meta_event':
      return metaEvent(ev)
    default:
      return null
  }
}
