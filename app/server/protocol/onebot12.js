// OneBot v12 适配层：事件、消息段、动作三个方向的翻译。
//
// 设计原则：v11 的动作实现与事件构造一行不改，v12 只在这一层做翻译。
// v11 帧原样保留，由调用方按连接格式分别推送；这里全是纯函数，无 IO。
// 规范依据：botuniverse/onebot 的 specs（12.onebot.dev）。
//
// 与 v11 的主要差异：
//   · 事件带 id / self / time(float) / type / detail_type / sub_type
//   · 通知事件名改成语义名（group_member_increase、group_message_delete…）
//   · 消息段用 mention / mention_all / voice，ID 一律字符串
//   · 动作名统一成 send_message / get_self_info / delete_message 这套
//   · 返回码分 1xxxx 请求错误、2xxxx 处理器错误、3xxxx 执行错误

const FORMATS = new Set(['v11', 'v12', 'both'])

/** 本实现的版本信息：meta.connect 与 get_version 共用一份，避免两处漂移 */
export const IMPL_VERSION = Object.freeze({ impl: 'FrishLuna', version: '1.0', onebot_version: '12' })

/** 事件/连接格式归一：不认识的一律空串（调用方回落默认） */
export function resolveFormat (raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase()
  return FORMATS.has(s) ? s : ''
}

/** 从路径里剥掉协议前缀：/onebot/v12/send_message、/v12/send_message、/send_message */
export function splitFormatPath (pathname) {
  const segs = String(pathname || '').split('/').filter(Boolean)
  let format = ''
  if (segs.length >= 2 && /^(onebot|ob)$/i.test(segs[0]) && /^v1[12]$/i.test(segs[1])) {
    format = segs[1].toLowerCase()
    segs.splice(0, 2)
  } else if (segs.length && /^v1[12]$/i.test(segs[0])) {
    format = segs[0].toLowerCase()
    segs.shift()
  }
  return { format, action: segs.join('/') }
}

/** URL 里声明格式：?format=v12 或路径带 /v12/、/onebot/v12/ */
export function formatFromUrl (url) {
  try {
    const u = new URL(String(url), 'http://localhost')
    const q = resolveFormat(u.searchParams.get('format'))
    if (q) return q
    const p = splitFormatPath(u.pathname).format
    if (p) return p
  } catch { /* 非法 URL 交给调用方默认 */ }
  return ''
}

const sid = (v) => (v === undefined || v === null || v === '' ? '' : String(v))

/* 事件 id 供客户端去重：同一毫秒内也要唯一，用「时间戳36进制 + 自增序号」 */
let evSeq = 0
const nextId = (p) => p + Date.now().toString(36) + (++evSeq).toString(36)

/** 事件时间：平台给了就用平台的（整数也是合法 float64），没给就用当前时刻（带毫秒小数） */
const sec = (t) => {
  const n = Number(t)
  if (Number.isFinite(n) && n > 0) return n
  return Math.round(Date.now() / 100) / 10
}

/** 非元事件的机器人自身标识 */
const selfOf = (ev) => ({ platform: 'qq', user_id: sid(ev && ev.self_id) })

/* ---------- 事件方向：v11 → v12 ---------- */

const ALT_LABEL = {
  image: '[图片]',
  record: '[语音]',
  voice: '[语音]',
  video: '[视频]',
  file: '[文件]',
  json: '[卡片]',
  forward: '[聊天记录]',
  face: '[表情]',
  mface: '[表情]',
  dice: '[骰子]',
  rps: '[猜拳]',
  inline_keyboard: '[按钮]'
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
    case 'reply': {
      const data = { message_id: sid(d.id) }
      const who = d.sender && (d.sender.user_id ?? d.user_id)
      if (who !== undefined && who !== null && who !== '') data.user_id = sid(who)
      return { type: 'reply', data }
    }
    case 'image': {
      /* v12 图片段只认 file_id；这里优先内核给的 file_id，其次 url / file。
         收到的是 URL 也能原样回发，所以直接拿它当 file_id 并不影响闭环。 */
      const data = { file_id: sid(d.file_id || d.file || d.url) }
      if (d.url) data.url = String(d.url)
      if (d.summary) data.summary = String(d.summary)
      return { type: 'image', data }
    }
    case 'record':
      return { type: 'voice', data: { file_id: sid(d.file_uuid || d.file_id || d.file || d.url) } }
    case 'video':
      return { type: 'video', data: { file_id: sid(d.file_id || d.file || d.url) } }
    case 'file':
      return { type: 'file', data: { file_id: sid(d.file_id || d.file), file_name: String(d.name || d.file_name || '') } }
    case 'json':
      return { type: 'json', data: { data: String(d.data || '') } }
    case 'face':
    case 'mface':
      return { type: 'text', data: { text: `[face:${sid(d.id || d.summary)}]` } }
    default:
      return seg && seg.type
        ? { type: 'text', data: { text: ALT_LABEL[seg.type] || `[${seg.type}]` } }
        : null
  }
}

/** alt_message：纯文本替代表示，非文本段用人话占位（不塞 CQ 码） */
function altOf (segs) {
  return segs.map((s) => {
    if (!s) return ''
    if (s.type === 'text') return String(s.data.text || '')
    if (s.type === 'mention') return '@' + s.data.user_id
    if (s.type === 'mention_all') return '@全体成员'
    if (s.type === 'reply') return '[回复]'
    return ALT_LABEL[s.type] || `[${s.type}]`
  }).join('')
}

function messageEvent (ev) {
  const isGroup = ev.message_type === 'group'
  const message = (Array.isArray(ev.message) ? ev.message : []).map(segToV12).filter(Boolean)
  const out = {
    id: nextId('m'),
    time: sec(ev.time),
    type: 'message',
    detail_type: isGroup ? 'group' : 'private',
    sub_type: '',
    self: selfOf(ev),
    message_id: sid(ev.message_id),
    message,
    alt_message: altOf(message),
    user_id: sid(ev.user_id)
  }
  /* v12 没有 message_sent 类型：本号发出的消息也是 message，靠 user_id == self 区分 */
  if (ev.post_type === 'message_sent') out.qq_message_sent = true
  if (isGroup) out.group_id = sid(ev.group_id)
  /* v11 的 sender 不是 v12 标准字段，但客户端普遍在读，按扩展字段保留 */
  if (ev.sender && typeof ev.sender === 'object') {
    const s = { user_id: sid(ev.sender.user_id ?? ev.user_id) }
    if (ev.sender.nickname != null) s.nickname = String(ev.sender.nickname)
    if (ev.sender.card != null) s.card = String(ev.sender.card)
    if (ev.sender.role != null) s.role = String(ev.sender.role)
    out.sender = s
  }
  return out
}

/* v11 notice_type（含 notify 子类）→ v12 detail_type。
   前五个是 v12 标准事件，其余标准未定义，按扩展事件加 qq. 前缀 */
const NOTICE_DETAIL = {
  group_increase: 'group_member_increase',
  group_decrease: 'group_member_decrease',
  group_recall: 'group_message_delete',
  friend_recall: 'private_message_delete',
  friend_add: 'friend_increase',
  group_admin: 'qq.group_admin',
  group_ban: 'qq.group_ban',
  group_card: 'qq.group_card',
  group_upload: 'qq.group_file_upload',
  essence: 'qq.essence',
  group_msg_emoji_like: 'qq.group_msg_emoji_like',
  offline_file: 'qq.offline_file',
  client_status: 'qq.client_status'
}

/* v11 子类型 → v12 标准子类型（approve 在 v12 里叫 join） */
const NOTICE_SUB = {
  group_increase: { approve: 'join', join: 'join', invite: 'invite' },
  group_decrease: { leave: 'leave', kick: 'kick' },
  group_recall: { normal: 'recall', recall: 'recall' },
  friend_recall: { normal: 'recall', recall: 'recall' }
}

function noticeEvent (ev) {
  const nt = String(ev.notice_type || '')
  let detail = NOTICE_DETAIL[nt] || ('qq.' + (nt || 'unknown'))
  let sub = ev.sub_type
  if (nt === 'notify') {
    /* v11 把戳一戳/运气王/荣誉塞在 notice.notify.sub_type 里，v12 直接当 detail_type */
    detail = 'qq.' + String(sub || 'notify')
    sub = ''
  }
  if (NOTICE_SUB[nt]) {
    /* 撤回类事件 v11 不带 sub_type，v12 要求明确给 recall */
    const key = sub === undefined || sub === null || sub === '' ? 'normal' : String(sub)
    sub = NOTICE_SUB[nt][key] || String(key)
  }
  const out = {
    id: nextId('n'),
    time: sec(ev.time),
    type: 'notice',
    detail_type: detail,
    sub_type: sub === undefined || sub === null ? '' : String(sub),
    self: selfOf(ev)
  }
  for (const k of ['group_id', 'user_id', 'operator_id', 'target_id', 'message_id', 'sender_id']) {
    if (ev[k] !== undefined && ev[k] !== null && ev[k] !== '') out[k] = sid(ev[k])
  }
  if (ev.card_new !== undefined) out.card_new = String(ev.card_new)
  if (ev.card_old !== undefined) out.card_old = String(ev.card_old)
  if (ev.duration !== undefined) out.duration = Number(ev.duration) || 0
  if (ev.file) {
    /* 标准扩展事件用扁平 file_id，这里两种口径都给：扁平给新客户端，嵌套给老代码 */
    out.file_id = sid(ev.file.id || ev.file.file_id)
    out.file_name = String(ev.file.name || ev.file.file_name || '')
    out.file = {
      file_id: out.file_id,
      file_name: out.file_name,
      file_size: Number(ev.file.size || ev.file.file_size) || 0
    }
  }
  return out
}

function requestEvent (ev) {
  /* v12 标准没有请求事件，friend / group 属于扩展；保留 v11 的 detail 名便于老客户端过渡 */
  const out = {
    id: nextId('r'),
    time: sec(ev.time),
    type: 'request',
    detail_type: String(ev.request_type || 'friend'),
    sub_type: ev.sub_type === undefined || ev.sub_type === null ? '' : String(ev.sub_type),
    self: selfOf(ev)
  }
  for (const k of ['user_id', 'group_id']) {
    if (ev[k] !== undefined && ev[k] !== null && ev[k] !== '') out[k] = sid(ev[k])
  }
  out.comment = String(ev.comment || '')
  out.flag = sid(ev.flag)
  return out
}

function metaEvent (ev) {
  let detail = 'connect'
  if (ev.meta_event_type === 'heartbeat') detail = 'heartbeat'
  else if (ev.meta_event_type === 'status_update') detail = 'status_update'
  /* 元事件不需要 self 字段；self_id 只作为扩展保留，方便单连接多账号的实现路由 */
  const out = { id: nextId('e'), time: sec(ev.time), type: 'meta', detail_type: detail, sub_type: '', self_id: sid(ev.self_id) }
  if (detail === 'connect') out.version = { ...IMPL_VERSION }
  if (detail === 'heartbeat') out.interval = Number(ev.interval) || 0
  if (detail === 'status_update' && ev.status) out.status = ev.status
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

/* ---------- 消息段方向：v12 → v11（入站请求用） ---------- */

const V12_SEG_ALIAS = {
  /* 扩展段名：允许客户端用 qq. 前缀显式指名内核能力 */
  'qq.face': 'face',
  'qq.mface': 'mface',
  'qq.dice': 'dice',
  'qq.rps': 'rps'
}

/**
 * v12 消息 → v11 消息段数组（交给 kernel 的既有翻译层）。
 * @param {string|object|Array} message v12 的 message（字符串 / 单段 / 段数组）
 * @param {(fileId:string)=>({file?:string,url?:string,name?:string}|null)} [resolveFile]
 *        文件 ID 解析器：登记表里查得到就给本地路径或 URL，查不到返回 null
 * @throws {Error} 段不支持或缺参时显式抛错（不静默降级）
 */
export function messageToV11 (message, resolveFile) {
  const segs = typeof message === 'string'
    ? [{ type: 'text', data: { text: message } }]
    : Array.isArray(message) ? message : (message && message.type ? [message] : [])
  if (!segs.length) throw new Error('消息内容为空')
  const resolve = (id, kind) => {
    const key = sid(id)
    if (!key) throw new Error(`${kind}段缺少 file_id`)
    const hit = typeof resolveFile === 'function' ? resolveFile(key) : null
    if (hit && hit.file) return hit
    /* 没登记但本身就是地址/路径/base64 的，直接当文件用（很多客户端习惯这么传） */
    if (/^(?:https?:\/\/|file:\/\/|base64:\/\/|data:[^,]*;base64,|\/|[A-Za-z]:\\)/i.test(key)) return { file: key }
    throw new Error(`${kind}段的 file_id 未知：${key}（先用 upload_file 上传，或直接传 URL/本地路径）`)
  }
  const out = []
  for (const seg of segs) {
    const t = String((seg && seg.type) || '')
    const d = (seg && seg.data && typeof seg.data === 'object') ? seg.data : {}
    switch (V12_SEG_ALIAS[t] || t) {
      case 'text':
        out.push({ type: 'text', data: { text: String(d.text == null ? '' : d.text) } })
        break
      case 'mention':
        out.push({ type: 'at', data: { qq: sid(d.user_id) } })
        break
      case 'mention_all':
        out.push({ type: 'at', data: { qq: 'all' } })
        break
      case 'reply':
        out.push({ type: 'reply', data: { id: sid(d.message_id), user_id: sid(d.user_id) } })
        break
      case 'image': {
        const hit = resolve(d.file_id, '图片')
        out.push({ type: 'image', data: { file: hit.file, ...(hit.url ? { url: hit.url } : {}) } })
        break
      }
      case 'voice':
      case 'audio': {
        const hit = resolve(d.file_id, t === 'voice' ? '语音' : '音频')
        out.push({ type: 'record', data: { file: hit.file } })
        break
      }
      case 'video': {
        const hit = resolve(d.file_id, '视频')
        out.push({ type: 'video', data: { file: hit.file, ...(d.name ? { name: String(d.name) } : {}) } })
        break
      }
      case 'file': {
        const hit = resolve(d.file_id, '文件')
        out.push({ type: 'file', data: { file_id: sid(d.file_id), file: hit.file, name: String(d.file_name || d.name || hit.name || '') } })
        break
      }
      case 'json': {
        const raw = d.data
        out.push({ type: 'json', data: { data: typeof raw === 'object' ? JSON.stringify(raw) : String(raw || '') } })
        break
      }
      case 'face':
        out.push({ type: 'face', data: { id: String(d.id ?? '') } })
        break
      case 'mface':
        out.push({ type: 'mface', data: { summary: String(d.summary || '[表情]'), url: String(d.url || '') } })
        break
      case 'dice':
        out.push({ type: 'dice', data: {} })
        break
      case 'rps':
        out.push({ type: 'rps', data: {} })
        break
      case 'location':
        /* 内核没有位置消息通道，降级成文本会骗人，直接报不支持 */
        throw new Error('location 段在当前实现里没有对应能力')
      default:
        throw new Error(`不支持的消息段：${t || '(空)'}`)
    }
  }
  return out
}

/** 消息里是否带某类段（send_message 的分流用） */
export function hasSegment (message, type) {
  const segs = typeof message === 'string' ? [] : Array.isArray(message) ? message : (message && message.type ? [message] : [])
  return segs.some((s) => s && String(s.type) === String(type))
}

/* ---------- 动作方向：v12 → v11 ---------- */

/** v12 动作名 → 本端 v11 实现名。没列出的按同名透传（get_group_list 这类两边一致） */
export const ACTION_MAP = {
  send_message: 'send_msg',
  delete_message: 'delete_msg',
  get_self_info: 'get_login_info',
  get_user_info: 'get_stranger_info',
  get_version: 'get_version_info',
  leave_group: 'set_group_leave'
}

/** 只在 v12 里存在的动作名：用来在没声明格式时也认得出 v12 请求 */
const V12_ONLY = new Set(['send_message', 'delete_message', 'get_self_info', 'get_user_info', 'get_version', 'leave_group', 'upload_file', 'get_latest_events'])

export function actionName (name) {
  return ACTION_MAP[name] || String(name || '')
}

export function isV12Action (name) {
  return V12_ONLY.has(String(name || ''))
}

const numId = (v) => {
  const s = sid(v)
  if (!s) return undefined
  const n = Number(s)
  return Number.isSafeInteger(n) && n > 0 ? n : s
}

/**
 * v12 动作参数 → v11 参数。
 * @throws {Error} 参数缺失或语义不支持时抛错（调用方转成 10003 / 10004）
 */
export function actionParams (action, params) {
  const p = { ...(params && typeof params === 'object' ? params : {}) }
  switch (action) {
    case 'send_msg': {
      const dt = String(p.detail_type || '')
      if (dt === 'channel' || dt === 'guild') throw new Error('detail_type=channel 未实现（本端不接 QQ 频道）')
      if (!p.message_type) p.message_type = dt === 'group' ? 'group' : (dt === 'private' ? 'private' : '')
      if (p.message_type === 'group') {
        if (p.group_id === undefined || p.group_id === null || p.group_id === '') throw new Error('detail_type=group 时必须传 group_id')
        p.group_id = numId(p.group_id)
      } else if (p.message_type === 'private') {
        if (p.user_id === undefined || p.user_id === null || p.user_id === '') throw new Error('detail_type=private 时必须传 user_id')
        p.user_id = numId(p.user_id)
      } else {
        throw new Error('detail_type 必须是 private 或 group')
      }
      break
    }
    case 'get_stranger_info':
    case 'get_group_member_info':
      if (p.user_id !== undefined) p.user_id = numId(p.user_id)
      if (p.group_id !== undefined) p.group_id = numId(p.group_id)
      break
    case 'set_group_leave':
    case 'get_group_info':
      if (p.group_id !== undefined) p.group_id = numId(p.group_id)
      break
    case 'delete_msg':
      if (p.message_id === undefined || p.message_id === null || p.message_id === '') throw new Error('缺少 message_id')
      break
  }
  return p
}

/* ---------- 动作响应方向：v11 → v12 ---------- */

/** v11 返回码 → v12 返回码（1xxxx 请求错误 / 2xxxx 处理器错误 / 3xxxx 执行错误） */
export function mapRetcode (code) {
  const n = Number(code) || 0
  if (n === 0) return 0
  if (n >= 10000) return n
  switch (n) {
    case 1400: return 10003 // 参数缺失/类型错
    case 1403: return 10002 // 不支持的动作 / 被拒
    case 1404: return 35001 // 目标不存在（逻辑错误）
    case 1405: return 10001 // 请求格式错
    case 1406: return 10001
    case 1401: return 20002
    default: return 34001 // 平台侧执行失败
  }
}

/** 抛错文案 → v12 返回码：参数/段的问题归 1xxxx，其余按平台执行失败处理 */
export function retcodeForError (msg) {
  const s = String(msg || '')
  if (/不支持的消息段|没有对应能力/.test(s)) return 10005
  if (/混排|只能单独发送/.test(s)) return 10007
  if (/file_id/.test(s)) return 10003
  if (/缺少|必须传|必须是|detail_type|type 只能|消息内容为空/.test(s)) return 10003
  return 34001
}

const arrOf = (v) => (Array.isArray(v) ? v : (v && Array.isArray(v.items) ? v.items : []))

function shapeData (action, data, ctx) {
  const selfId = sid(ctx && ctx.selfId)
  switch (action) {
    case 'send_msg':
      return { message_id: sid(data && (data.message_id ?? data.messageId)), time: Number(data && data.time) || Number((ctx && ctx.now) || Date.now() / 1000) }
    case 'delete_msg':
      return null
    case 'get_login_info':
      return {
        user_id: sid(data && data.user_id),
        user_name: String((data && (data.user_name ?? data.nickname)) || ''),
        user_displayname: String((data && data.user_displayname) || '')
      }
    case 'get_stranger_info':
      return {
        user_id: sid(data && data.user_id),
        user_name: String((data && (data.user_name ?? data.nickname)) || ''),
        user_displayname: String((data && data.user_displayname) || ''),
        user_remark: String((data && (data.user_remark ?? data.remark)) || '')
      }
    case 'get_group_info':
      return { group_id: sid(data && data.group_id), group_name: String((data && data.group_name) || '') }
    case 'get_group_list':
      return arrOf(data).map((g) => ({ group_id: sid(g.group_id), group_name: String(g.group_name || '') }))
    case 'get_group_member_info':
      return {
        user_id: sid(data && data.user_id),
        user_name: String((data && (data.user_name ?? data.nickname)) || ''),
        user_displayname: String((data && (data.user_displayname ?? data.card)) || '')
      }
    case 'get_group_member_list':
      return arrOf(data).map((m) => ({
        user_id: sid(m.user_id),
        user_name: String(m.user_name ?? m.nickname ?? ''),
        user_displayname: String(m.user_displayname ?? m.card ?? '')
      }))
    case 'get_friend_list':
      return arrOf(data).map((f) => ({
        user_id: sid(f.user_id),
        user_name: String(f.user_name ?? f.nickname ?? ''),
        user_displayname: String(f.user_displayname || ''),
        user_remark: String(f.user_remark ?? f.remark ?? '')
      }))
    case 'get_version_info':
      return { ...IMPL_VERSION }
    case 'get_status':
      return {
        good: !!(data && (data.good ?? data.online)),
        bots: [{ self: { platform: 'qq', user_id: selfId }, online: !!(data && data.online) }]
      }
    default:
      /* 扩展动作没有 v12 标准形状，原样透出，别自作主张裁剪 */
      return data
  }
}

/**
 * 把 v11 动作响应整形成 v12 响应。
 * @param {string} action 已经翻译成 v11 的动作名
 * @param {object} resp v11 响应 {status, retcode, data, message, echo}
 * @param {{selfId?:string|number, now?:number}} [ctx]
 */
export function shapeResponse (action, resp, ctx = {}) {
  if (!resp || typeof resp !== 'object') return resp
  const ok = resp.status === 'ok'
  const out = {
    status: ok ? 'ok' : 'failed',
    retcode: ok ? 0 : mapRetcode(resp.retcode),
    data: ok ? shapeData(action, resp.data, ctx) : null,
    message: ok ? '' : String(resp.message || '')
  }
  if (resp.echo !== undefined) out.echo = resp.echo
  return out
}

/** v12 口径的 get_supported_actions：把 v11 名单翻成 v12 名并补上 v12 独有动作 */
export function supportedActions (v11List) {
  const out = new Set()
  const reverse = new Map(Object.entries(ACTION_MAP).map(([k, v]) => [v, k]))
  for (const name of v11List || []) {
    out.add(reverse.get(name) || name)
  }
  for (const name of V12_ONLY) out.add(name)
  out.add('get_supported_actions')
  out.add('get_status')
  return [...out].sort()
}
