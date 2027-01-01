
/**
 * 角色取值统一成 OneBot 的 owner/admin/member。
 * 数据源有两套编码：字符串（成员列表已解析）与 0xFE7_3 原始值
 * （1=群主 2=管理员 其余普通成员）。统一入口，避免各分支各写一套。
 */
export function normalizeRole (r) {
  if (r === undefined || r === null || r === '') return undefined
  const s = String(r)
  if (s === 'owner' || s === 'admin' || s === 'member') return s
  const n = Number(s)
  if (!Number.isFinite(n)) return 'member'
  if (n === 1) return 'owner'
  if (n === 2) return 'admin'
  return 'member'
}

/** 卡片元素取原文：内核只给 bytesData（实测 keys：bytesData/linkInfo/subElementType/buildMultiMsgReqInfo），
    toJson 是旧字段。只认 toJson 会把整张卡片报成空串，客户端拿不到 JSON/XML 内容。 */
function cardPayload (a) {
  if (!a) return ''
  if (typeof a.bytesData === 'string') return a.bytesData
  if (typeof a.toJson === 'string') return a.toJson
  const b = a.bytesData
  if (b && (Buffer.isBuffer(b) || b instanceof Uint8Array)) {
    try { return Buffer.from(b).toString('utf8') } catch { return '' }
  }
  return ''
}

const UNSUPPORTED_PLACEHOLDER = {
  lightAppElement: 'json',
  picElement: 'image',
  videoElement: 'video',
  fileElement: 'file',
  pttElement: 'record',
  markdownElement: 'markdown',
  arkElement: 'json',
  multiForwardMsgElement: 'forward',
  calendarElement: 'calendar',
  marketFaceElement: 'mface',
  walletElement: 'wallet',
  grayTipElement: 'gray_tip',
  structLongMsgElement: 'long_msg',
  faceElement: 'face',
  replyElement: 'reply'
}

/* 引用元素自带的原文预览：sourceMsgText 优先，其次 sourceMsgTextElems
   （后者是元素数组，图片/表情只有占位字段，拼成 [图片] 这类文字）。 */
export function replyPreviewText (rp) {
  if (!rp) return ''
  const direct = String(rp.sourceMsgText || '').trim()
  if (direct) return direct.slice(0, 300)
  const els = Array.isArray(rp.sourceMsgTextElems) ? rp.sourceMsgTextElems : []
  let out = ''
  for (const e of els) {
    if (!e) continue
    if (e.textElemContent) out += String(e.textElemContent)
    else if (e.picElem) out += '[图片]'
    else if (e.faceElem) out += '[表情]'
  }
  return out.trim().slice(0, 300)
}

/** 内核单个 element → OneBot 11 段。认不出的给 [未知类型:x] 占位，绝不丢段。 */
/* NTQQ 的 at 是 textElement 的变体，靠 atType 区分。实测内核语义：
     atType=0 → 普通文本（atUid='0'、atNtUid=''）
     atType=2 → @指定某人（真 QQ 号在 atUid，uid 在 atNtUid）
     atType=1 → @全体成员（atUid='0'）
   旧代码把 2 当 @全体、1 当 @某人，正好反了：群里 @ 机器人时输出
   `{type:'at',data:{qq:'all'}}`，真号被丢在 atNtUid 里没人看，客户端拿
   `qq === 自己号` 一比永远不成立 —— 「群里 @ 没反应」就是这么来的。 */
function atSegmentOf (el, deps) {
  const t = (el && el.textElement) || (el && el.atElement)
  if (!t) return null
  const atType = Number(t.atType)
  const atUid = String(t.atUid ?? t.uin ?? '')
  const atNt = String(t.atNtUid ?? t.uid ?? '')
  const hasAt = atType > 0 || (atUid && atUid !== '0') || (atNt && atNt !== '0')
  if (!hasAt) return null
  const display = String(t.content || t.displayId || '').replace(/^@/, '')
  if (atType === 1 || atUid === 'all' || atNt === 'all') return { type: 'at', data: { qq: 'all', display } }
  let qq = (atUid && atUid !== '0') ? atUid : ''
  if (!qq && atNt && deps && typeof deps.toQq === 'function') {
    const v = deps.toQq(atNt)
    if (v) qq = String(v)
  }
  return { type: 'at', data: { qq: qq || 'all', uid: atNt || undefined, display: display || undefined } }
}

/** 内核 inlineKeyboardElement → OneBot 扩展段数据。
    字段名与内核一致（REA 核对 wrapper 9.9.38-55723）：顶层 rows/botAppid/keyboardStyle，
    按钮 id/label/visitedLabel/style/type/clickLimit/unsupportTips/data/atBotShowChannelList/
    permissionType/specifyRoleIds/specifyTinyids/isReply/anchor/enter。 */
export function keyboardSegmentData (kb) {
  const rows = Array.isArray(kb && kb.rows) ? kb.rows : []
  const arr = (v) => (Array.isArray(v) ? v.map(String) : [])
  return {
    bot_appid: String(kb && kb.botAppid != null ? kb.botAppid : ''),
    rows: rows.map((row) => {
      const btns = Array.isArray(row && row.buttons) ? row.buttons : []
      return { buttons: btns.map((b) => {
        b = b || {}
        return {
          id: String(b.id != null ? b.id : ''),
          label: String(b.label || ''),
          visited_label: String(b.visitedLabel || ''),
          style: Number(b.style) || 0,
          type: Number(b.type) || 0,
          click_limit: Number(b.clickLimit) || 0,
          unsupport_tips: String(b.unsupportTips || ''),
          data: String(b.data || ''),
          at_bot_show_channel_list: b.atBotShowChannelList === true,
          permission_type: Number(b.permissionType) || 0,
          specify_role_ids: arr(b.specifyRoleIds),
          specify_user_ids: arr(b.specifyUserIds || b.specifyTinyids),
          is_reply: b.isReply === true,
          enter: b.enter === true,
          anchor: Number(b.anchor) || 0
        }
      }) }
    })
  }
}

function kernelElementToSegment (el, deps) {
  if (!el || typeof el !== 'object') return null
  if (el.textElement && typeof el.textElement.content === 'string') {
    const at = atSegmentOf(el, deps)
    if (at) return at
    return { type: 'text', data: { text: el.textElement.content } }
  }
  if (el.atElement) {
    const at = atSegmentOf(el, deps)
    if (at) return at
  }
  if (el.picElement) {
    const p = el.picElement
    return { type: 'image', data: { file: p.url || p.sourcePath || p.md5HexStr || '', url: p.url || '' } }
  }
  if (el.faceElement) {
    const f = el.faceElement
    const ftxt = String(f.faceText || '')
    const ftype = Number(f.faceType) || 1
    if (ftype === 3 || ftype === 5) {
      const fidx = Number(f.faceIndex ?? f.faceId) || 0
      if (/骰/.test(ftxt) || fidx === 358) return { type: 'dice', data: {} }
      if (/包剪锤|猜拳|石头|剪刀/.test(ftxt) || fidx === 359) return { type: 'rps', data: {} }
      return { type: 'text', data: { text: ftxt ? '[' + ftxt.replace(/^\//, '') + ']' : '[互动表情]' } }
    }
    return { type: 'face', data: { id: String(f.faceIndex ?? f.faceId ?? '') } }
  }
  if (el.pttElement) {
    const p = el.pttElement
    return { type: 'record', data: { file: p.url || '', file_uuid: p.fileUuid || undefined, md5: p.md5HexStr || undefined } }
  }
  if (el.videoElement) {
    /* NT 视频元素没有 url 字段（实测 filePath/fileName/videoMd5/fileUuid/fileSize/fileTime），
       只读 url 会报空串；file 依次回落 url → 本地路径 → 文件名，下游至少能用 message_id 取 */
    const v = el.videoElement
    /* url 字段有时被服务端填成文件名，不是真地址：只有 http(s)//download 才算 */
    const vurl = /^(https?:|\/download)/.test(String(v.url || '')) ? String(v.url) : ''
    const vlocal = String(v.filePath || v.sourcePath || '')
    const data = {
      file: vurl || String(v.fileName || '') || vlocal,
      file_size: Number(v.fileSize) || 0,
      file_id: String(v.fileUuid || ''),
      md5: String(v.videoMd5 || v.md5HexStr || '')
    }
    if (vurl) data.url = vurl
    if (vlocal) data.path = vlocal
    const dur = Number(v.fileTime) || 0
    if (dur) data.duration = dur
    return { type: 'video', data }
  }
  if (el.fileElement) {
    const f = el.fileElement
    return { type: 'file', data: { file_id: String(f.fileId ?? ''), name: f.fileName || '' } }
  }
  if (el.marketFaceElement) {
    const m = el.marketFaceElement
    return { type: 'mface', data: { summary: String(m.faceName || m.summary || '[表情]'), url: String(m.url || '') } }
  }
  if (el.multiMsgElement || el.multiForwardMsgElement || el.structLongMsgElement) {
    const fw = el.multiMsgElement || el.multiForwardMsgElement || el.structLongMsgElement
    return { type: 'forward', data: { id: String(fw.resId || fw.msgId || '') } }
  }
  if (el.arkElement) return { type: 'json', data: { data: cardPayload(el.arkElement) } }
  /* XML 模板卡片（分享/小程序）接收端常是 lightAppElement：以前没有这一支，
     整段被兜底成 [unknown]，内容和发送者都给不出来 */
  if (el.lightAppElement) return { type: 'json', data: { data: cardPayload(el.lightAppElement) } }
  if (el.replyElement) {
    const r = el.replyElement
    /* 引用段里的 replayMsgId 在服务端恒被抹成 0，真实标识在 sourceMsgIdInRecords
       （群聊 19 位内核 msgId，私聊为 0）；原文只留在预览元素里。
       id 查得到就换成 OneBot message_id，查不到不编造；正文取预览（含富消息占位） */
    const srcKid = String(r.sourceMsgIdInRecords ?? '')
    const head = String(r.replayMsgId || r.replyMsgId || r.originMsgId || '')
    const kid = (head && head !== '0') ? head : (srcKid && srcKid !== '0' ? srcKid : '')
    const data = {}
    if (r.replayMsgSeq != null && r.replayMsgSeq !== '' && r.replayMsgSeq !== '0') data.seq = String(r.replayMsgSeq)
    /* 私聊 replayMsgSeq 是 0，只有 replyMsgClientSeq 有值 */
    if (r.replyMsgClientSeq && String(r.replyMsgClientSeq) !== '0') data.client_seq = String(r.replyMsgClientSeq)
    if (kid) data.kernel_id = kid
    const q = kid && deps && deps.quotedLookup ? deps.quotedLookup(kid) : null
    if (q && q.message_id) data.id = q.message_id
    else if (kid) data.id = kid
    else data.id = '0'
    if (q) {
      if (q.sender_uin || q.sender_nick) data.sender = { user_id: Number(q.sender_uin) || 0, nickname: String(q.sender_nick || '') }
      if (q.time) data.time = Math.floor(Number(q.time) / 1000)
      if (q.text) data.text = String(q.text).slice(0, 300)
    }
    if (!data.text) {
      const pv = replyPreviewText(r)
      if (pv) data.text = pv
    }
    return { type: 'reply', data }
  }
  if (el.markdownElement) return { type: 'text', data: { text: String(el.markdownElement.content || '[Markdown]') } }
  /* 内联键盘（官方机器人消息按钮）：内核字段名见 wrapper 9.9.38-55723 的 JS 填充代码。
     点击走 0x112E_1，这里把按钮数据整段透出，供 click_inline_keyboard_button 使用 */
  if (el.inlineKeyboardElement) return { type: 'inline_keyboard', data: keyboardSegmentData(el.inlineKeyboardElement) }
  // 兜底：报类型名，不静默丢
  const kind = UNSUPPORTED_PLACEHOLDER[Object.keys(el).find((k) => k.endsWith('Element')) || ''] || 'unknown'
  return { type: 'text', data: { text: `[${kind}]` } }
}

/**
 * 内核消息对象 → OneBot 11 message 事件。
 * @param {object} msg 内核推送的单条消息（msgId/peerUid/chatType/senderUid/elements…）
 * @param {object} deps { toOneBotId(kernelMsgId)->int32, toQq(uid)->qq|null, selfId:number }
 * @returns {object|null} OneBot 11 事件；peer 解析不了返回 null（调用方记日志）
 */
export function toMessageEvent (msg, deps) {
  if (!msg) return null
  const elements = msg.msgElements || msg.elements || []
  const message = elements.map((el) => kernelElementToSegment(el, deps)).filter(Boolean)
  const RAW_LABEL = { image: '图片', record: '语音', video: '视频', file: '文件', json: '卡片', forward: '聊天记录', face: '表情', mface: '表情', dice: '骰子', rps: '猜拳', inline_keyboard: '按钮' }
  const raw = message.map((s) => s.type === 'text' ? s.data.text
    : s.type === 'at' ? `[CQ:at,qq=${s.data.qq}]`
    : s.type === 'reply' && s.data.text
      ? `[回复 ${s.data.sender ? (s.data.sender.nickname || s.data.sender.user_id) + '：' : ''}${s.data.text}]`
      : `[${RAW_LABEL[s.type] || s.type}]`).join('')
  const isGroup = Number(msg.chatType) === 2
  /* 入站自带真 QQ 号就直接用，别依赖 uidmap 是否已经学到这条映射 */
  const userQq = Number(msg.senderUin) > 0
    ? Number(msg.senderUin)
    : (deps.toQq ? deps.toQq(msg.senderUid) : null)
  if (!isGroup && userQq === null) return null // 私聊必须能反查到 QQ 号，否则事件无主
  return {
    post_type: 'message',
    message_type: isGroup ? 'group' : 'private',
    self_id: deps.selfId,
    time: Math.floor((Number(msg.msgTime) || 0) / 1000) || Math.floor(Date.now() / 1000),
    message_id: deps.toOneBotId(msg.msgId, {
      peer: String(isGroup ? (msg.peerUid || '') : (msg.senderUid || '')),
      chatType: isGroup ? 2 : 1
    }),
    /* 内核消息序号：click_inline_keyboard_button 的 msg_seq 要它（不是 message_id） */
    message_seq: Number(msg.msgSeq) || undefined,
    user_id: userQq,
    group_id: isGroup ? Number(msg.peerUid) : undefined,
    message,
    raw_message: raw,
    font: 0,
    sender: {
      user_id: userQq,
      /* 与 get_msg / 历史同一口径：nickname 是昵称，群名片单列在 card */
      nickname: msg.sendNickName || msg.sendMemberName || '',
      card: isGroup ? (msg.sendMemberName || '') : undefined,
      role: isGroup ? normalizeRole(msg.role) : undefined,
      /* 成员自定义头衔：OneBot v11 无标准字段，按扩展键透出，标准客户端忽略即可 */
      title: isGroup ? String(msg.title || '') : undefined
    }
  }
}

/** 内核撤回 → notice.group_recall。msgList 内取 msgId（取不到返回 null）。 */
export function toRecallEvent (args, deps) {
  const list = Array.isArray(args) ? args
    : Array.isArray(args?.msgList) ? args.msgList
      : Array.isArray(args?.[0]?.msgList) ? args[0].msgList : []
  const first = list[0]
  if (!first || !first.msgId) return null
  const isGroup = Number(first.chatType) === 2
  const groupId = isGroup ? Number(first.peerUid) : undefined
  if (isGroup && (!Number.isSafeInteger(groupId) || groupId <= 0)) return null
  const senderQq = deps.toQq ? (deps.toQq(first.senderUid) || deps.toQq(first.operatorUid)) : null
  const operatorQq = isGroup && first.operatorUid && deps.toQq ? deps.toQq(first.operatorUid) : null
  const out = {
    post_type: 'notice',
    notice_type: isGroup ? 'group_recall' : 'friend_recall',
    self_id: deps.selfId,
    time: Math.floor(Date.now() / 1000),
    group_id: groupId,
    /* OneBot 口径：user_id 是原消息发送者，operator_id 是执行撤回的人 */
    user_id: senderQq,
    message_id: deps.toOneBotId(first.msgId)
  }
  if (operatorQq) out.operator_id = operatorQq
  return out
}

/** 戳一戳 → notice.notify.poke */
export function toPokeEvent (n, deps) {
  if (!n) return null
  return {
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    self_id: deps.selfId,
    time: Math.floor(Date.now() / 1000),
    group_id: n.group_id,
    user_id: n.operator_id ?? n.user_id,
    target_id: n.target_id
  }
}

/**
 * 事件观察层（watch.js）归一化结果 → OneBot 11 notice / request。
 * @param {object} w { kind, group, user, operator, sub_type, card_new, card_old, file, comment, flag, at }
 * @returns {object|null} 不认识的 kind 返回 null（绝不瞎猜成别的事件）
 */
export function toWatchNotice (w) {
  if (!w || !w.kind) return null
  const t = Math.floor((Number(w.at) || Date.now()) / 1000)
  const gid = Number(w.group) || 0
  const uid = Number(w.user) || 0
  const op = Number(w.operator) || 0
  const head = { self_id: Number(w.selfId) || 0, time: t }
  switch (w.kind) {
    case 'group_increase':
      return { post_type: 'notice', notice_type: 'group_increase', ...head, sub_type: w.sub_type || 'approve', group_id: gid, user_id: uid, operator_id: op || uid }
    case 'group_decrease':
      return { post_type: 'notice', notice_type: 'group_decrease', ...head, sub_type: w.sub_type || 'leave', group_id: gid, user_id: uid, operator_id: op || uid }
    case 'poke':
      return {
        post_type: 'notice',
        notice_type: 'notify',
        ...head,
        sub_type: 'poke',
        group_id: gid || undefined,
        user_id: Number(w.user) || 0,
        target_id: Number(w.target) || 0
      }
    case 'group_admin':
      return { post_type: 'notice', notice_type: 'group_admin', ...head, sub_type: w.sub_type || 'set', group_id: gid, user_id: uid }
    case 'group_card':
      return { post_type: 'notice', notice_type: 'group_card', ...head, group_id: gid, user_id: uid, card_new: String(w.card_new || ''), card_old: String(w.card_old || '') }
    case 'group_upload':
      return {
        post_type: 'notice',
        notice_type: 'group_upload',
        ...head,
        group_id: gid,
        user_id: uid,
        file: {
          id: String(w.fileId || ''),
          name: String(w.name || ''),
          size: Number(w.size) || 0,
          busid: Number(w.busid) || 0
        }
      }
    case 'essence':
      return { post_type: 'notice', notice_type: 'essence', ...head, sub_type: w.sub_type || 'add', group_id: gid, sender_id: uid, operator_id: op, message_id: w.message_id ?? 0 }
    case 'friend_request':
      return { post_type: 'request', request_type: 'friend', ...head, user_id: uid, comment: String(w.comment || ''), flag: String(w.flag || '') }
    case 'group_request':
      return { post_type: 'request', request_type: 'group', ...head, sub_type: w.sub_type || 'add', group_id: gid, user_id: uid, comment: String(w.comment || ''), flag: String(w.flag || '') }
    default:
      return null
  }
}

export function toLifecycleEvent (selfId) {
  return { post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: selfId, time: Math.floor(Date.now() / 1000) }
}

export function toHeartbeatEvent (selfId, intervalMs) {
  return { post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: selfId, time: Math.floor(Date.now() / 1000), interval: intervalMs }
}

/**
 * OneBot message 段数组（或纯字符串）→ 内核 msgElements。
 * 只支持已验证可行的部分；不支持的显式抛错，绝不静默降级成纯文本。
 * @throws {Error} 段类型不支持或缺参
 */
export function toKernelElements (message) {
  const segs = typeof message === 'string' ? [{ type: 'text', data: { text: message } }]
    : Array.isArray(message) ? message : []
  if (!segs.length) throw new Error('消息内容为空')
  const out = []
  for (const seg of segs) {
    const d = seg && seg.data ? seg.data : {}
    switch (seg && seg.type) {
      case 'text':
        if (!d.text) throw new Error('text 段内容为空')
        out.push({ elementType: 1, textElement: { content: String(d.text), atType: 0, atUid: '', atTinyId: '', atNtUid: '' } })
        break
      case 'at': {
        /* 内核口径：atType=1 → @全体（atUid=0）；atType=2 → @指定某人（atUid 才是真 QQ 号） */
        if (String(d.qq) === 'all') {
          out.push({ elementType: 1, textElement: { content: '@全体成员', atType: 1, atUid: '0', atTinyId: '', atNtUid: 'all' } })
        } else {
          if (!/^\d{5,12}$/.test(String(d.qq))) throw new Error('at 段的 qq 必须是 5~12 位纯数字')
          out.push({ elementType: 1, textElement: { content: '@' + d.qq, atType: 2, atUid: String(d.qq), atTinyId: '', atNtUid: '' } })
        }
        break
      }
      case 'face':
        out.push({ elementType: 6, faceElement: { faceIndex: Number(d.id) || 0, faceType: 1, faceText: '', faceId: Number(d.id) || 0 } })
        break
      case 'dice':
        out.push({ elementType: 6, faceElement: { faceIndex: 358, faceType: 3, faceText: '/骰子', faceId: 358 } })
        break
      case 'rps':
        out.push({ elementType: 6, faceElement: { faceIndex: 359, faceType: 3, faceText: '/包剪锤', faceId: 359 } })
        break
      default:
        throw new Error(`暂不支持的段类型：${(seg && seg.type) || '空'}（内核媒体上传通道未验证，不支持伪装成文本发送）`)
    }
  }
  return out
}

/** 辅助：从段数组抽纯文本（供日志/回显，不参与发送） */
export function segmentsText (message) {
  const segs = typeof message === 'string' ? [{ type: 'text', data: { text: message } }] : (message || [])
  return segs.map((s) => s && s.type === 'text' ? String(s.data?.text || '') : `[${s?.type || '?'}]`).join('')
}
