(function () {
  if (globalThis.__fl_inbound) return
  var IB = globalThis.__fl_inbound = {
    v: 3,
    ready: false,
    count: 0,
    dropped: 0,
    dup: 0,
    errs: [],
    shape: null,          /* 首条消息的字段实况，只记一次 */
    deleteShape: null     /* 撤回回调的实参形状，只记一次 */
  }

  function emit (o) { try { __fl_emit(JSON.stringify(o)) } catch (e) {} }
  function err (where, e) {
    var m = where + ': ' + (e && e.message ? e.message : String(e))
    IB.errs.push(m)
    if (IB.errs.length > 20) IB.errs.shift()
    emit({ evt: 'inbound-err', e: m })
  }

  /* 200 × 500ms = 100 秒；单测可用 globalThis.__fl_inbound_max_tries 调小 */
  var MAX_TRIES = (typeof globalThis.__fl_inbound_max_tries === 'number' && globalThis.__fl_inbound_max_tries > 0)
    ? globalThis.__fl_inbound_max_tries
    : 1800
  var tries = 0
  var warned = false
  /* 不设「放弃」：扫码登录可能比 100 秒慢得多，早放弃会让收消息能力永久丢失。
     等太久只打一条警告，轮询继续（每 500ms 一次，开销可忽略）。 */
  var timer = setInterval(function () {
    tries++
    var s = globalThis.__fl_session
    if (!s) {
      if (!warned && tries > MAX_TRIES) { warned = true; err('wait', 'session 迟迟未出现，继续等待（不放弃）') }
      return
    }

    var ms = null
    try { ms = s.getMsgService() } catch (e) { }
    if (!ms) {
      if (!warned && tries > MAX_TRIES) { warned = true; err('wait', '消息服务迟迟未就绪，继续等待（不放弃）') }
      return
    }

    /* 探针只作诊断、不拦路：getRecentContactListSync
       在 9.9.36 恒返回 errMsg/errCode（「查询死」），拿它当 attach 门槛
       会让 ready 永远 false。ms 非 null 就直接挂监听；空壳挂了收不到
       也无害（count 恒 0，状态可见），不再用 100 秒轮询烧机会。 */
    if (!IB.probed) {
      IB.probed = true
      var probe = null
      try { probe = s.getRecentContactService().getRecentContactListSync() } catch (e) {}
      emit({
        evt: 'inbound-probe',
        probe: probe ? String(probe.errMsg || probe.errCode || 'ok') : 'null',
        msType: typeof ms
      })
    }

    clearInterval(timer)
    attach(ms)
  }, 500)

  function attach (ms) {
    if (IB.ready) return
    /* 重载防护：上一代监听器先摘（支持就摘干净），摘不掉也要让它闭嘴 ——
       只认「当代」IB，旧闭包收到回调直接丢弃，避免一条消息报两次 */
    var prev = globalThis.__fl_inbound_listener
    if (prev) {
      try { ms.removeKernelMsgListener(prev) } catch (e) {}
    }
    var listener = {
      onRecvMsg: function (msgList) { onList(msgList) },
      onRecvMsgSvrWithMsgArgs: function (msgList) { onList(msgList) },
      /* 本体自己发出去的消息不会走 onRecvMsg（内核只投递收到的），
         但本地消息列表更新里带着它 —— 在这里补一次。 */
      onMsgInfoListUpdate: function (arg) { onSelfList(arg) },
      onMsgDelete: function () { onDelete(arguments) }
    }
    globalThis.__fl_inbound_listener = listener
    try {
      ms.addKernelMsgListener(listener)
      IB.ready = true
      emit({ evt: 'inbound-ready' })
    } catch (e) { err('addKernelMsgListener', e) }
  }

  function toArray (x) {
    if (!x) return []
    if (Array.isArray(x)) return x
    if (typeof x.forEach === 'function' && typeof x.get === 'function') {
      var out = []
      try { x.forEach(function (v) { out.push(v) }) } catch (e) {}
      return out
    }
    if (typeof x === 'object') {
      var o = []
      Object.keys(x).forEach(function (k) { o.push(x[k]) })
      return o
    }
    return []
  }

  /* 元素类型号（NTQQ ElementType）：1 文本 2 图片 3 文件 4 语音 5 视频 6 表情 7 回复
     8 群文件 10 ark 卡片 11 合并转发 14 markdown */
  var TYPE_NAME = {
    1: 'text', 2: 'image', 3: 'file', 4: 'record', 5: 'video', 6: 'face',
    7: 'reply', 8: 'file', 10: 'ark', 11: 'forward', 14: 'markdown'
  }

  /* 卡片正文只认 bytesData（toJson 是旧字段，可能是空或字节数组） */
  function cardPayload (a) {
    if (!a) return ''
    var b = a.bytesData
    if (typeof b === 'string' && b) return b
    if (b && typeof Buffer !== 'undefined' && typeof b.length === 'number') {
      try { return Buffer.from(b).toString('utf8') } catch (e) {}
    }
    if (typeof a.toJson === 'string' && a.toJson) return a.toJson
    return ''
  }

  /* 元素 → OneBot11 段（与 app/server/protocol/onebot11.js 的 kernelElementToSegment 对齐）。
     上报事件除了给人看的 text，还带这份结构，下游才能真正拿到图片/语音/视频。 */
  function elToSegment (el) {
    if (!el) return null
    if (el.textElement && typeof el.textElement.content === 'string') {
      var t = el.textElement
      if (Number(t.atType) > 0) {
        var _atUid = String(t.atUid != null ? t.atUid : (t.uin != null ? t.uin : ''))
        var _atNt = String(t.atNtUid != null ? t.atNtUid : (t.uid != null ? t.uid : ''))
        var _disp = String(t.content || '').replace(/^@/, '')
        var _isAll = Number(t.atType) === 1 || _atUid === 'all' || _atNt === 'all' || String(t.content || '').indexOf('@全体成员') >= 0
        if (_isAll) return { type: 'at', data: { qq: 'all', display: _disp || undefined } }
        /* [AT-QQ-1212] 原来优先发 atNtUid（u_xxx 内部号）且把 atType=2 当成 @全体，
           下游判断 at.qq === 本号 QQ 永远不成立 → 群里 @ 机器人一律不响应。atUid 才是真 QQ 号。 */
        var _qq = /^\d{5,12}$/.test(_atUid) ? _atUid : (/^\d{5,12}$/.test(_atNt) ? _atNt : '')
        return { type: 'at', data: { qq: _qq || _atNt || _atUid, uid: _atNt || undefined, display: _disp || undefined } }
      }
      return { type: 'text', data: { text: t.content } }
    }
    if (el.picElement) {
      var p = el.picElement
      return { type: 'image', data: { file: p.url || p.sourcePath || p.md5HexStr || '', url: p.url || '', md5: p.md5HexStr || '' } }
    }
    if (el.pttElement) {
      var q = el.pttElement
      return {
        type: 'record',
        data: {
          file: q.url || q.fileName || q.md5HexStr || '',
          url: q.url || '',
          file_uuid: q.fileUuid || '',
          md5: q.md5HexStr || '',
          duration: Number(q.duration) || 0,
          size: Number(q.fileSize) || 0
        }
      }
    }
    if (el.videoElement) {
      var vd = el.videoElement
      var vurl = /^(https?:|\/download)/.test(String(vd.url || '')) ? String(vd.url) : ''
      var vlocal = String(vd.filePath || vd.sourcePath || '')
      /* NT 视频元素没有 url 字段（实测只有 filePath/fileName/videoMd5/fileUuid），
         以前只读 url 上报得到空串，下游拿不到任何可取的东西 */
      return {
        type: 'video',
        data: {
          file: vurl || String(vd.fileName || '') || vlocal,
          url: vurl,
          path: vlocal,
          file_id: String(vd.fileUuid || ''),
          md5: String(vd.videoMd5 || vd.md5HexStr || ''),
          file_size: Number(vd.fileSize) || 0,
          duration: Number(vd.fileTime) || 0
        }
      }
    }
    if (el.faceElement) {
      var fe = el.faceElement
      var ftxt = String(fe.faceText || '')
      var ftype = Number(fe.faceType) || 1
      /* faceType: 1 普通 2 大表情 3 特殊(骰子/包剪锤/篮球) 5 互动动作 */
      if (ftype === 3 || ftype === 5) {
        var fidx = Number(fe.faceIndex != null ? fe.faceIndex : fe.faceId) || 0
        if (/骰/.test(ftxt) || fidx === 358) return { type: 'dice', data: {} }
        if (/包剪锤|猜拳|石头|剪刀/.test(ftxt) || fidx === 359) return { type: 'rps', data: {} }
        return { type: 'text', data: { text: ftxt ? '[' + ftxt.replace(/^\//, '') + ']' : '[互动表情]' } }
      }
      return { type: 'face', data: { id: String(fe.faceIndex != null ? fe.faceIndex : (fe.faceId != null ? fe.faceId : '')) } }
    }
    if (el.marketFaceElement) return { type: 'mface', data: { summary: String(el.marketFaceElement.faceName || '[表情]'), url: String(el.marketFaceElement.url || '') } }
    if (el.fileElement) {
      return { type: 'file', data: { file_id: String(el.fileElement.fileId != null ? el.fileElement.fileId : ''), name: String(el.fileElement.fileName || '') } }
    }
    if (el.arkElement) return { type: 'json', data: { data: cardPayload(el.arkElement) } }
    if (el.lightAppElement) return { type: 'json', data: { data: cardPayload(el.lightAppElement) } }
    if (el.multiMsgElement) return { type: 'forward', data: { id: String(el.multiMsgElement.resId || el.multiMsgElement.msgId || '') } }
    /* 引用：QQ 字段名是 replayMsgId（官方拼写如此），但实测它恒为 0。
       [QUOTE-SEQ-1212] 真实标识在 sourceMsgIdInRecords：群聊是 19 位内核 msgId，私聊是 0；
       序号 replayMsgSeq 群聊有值、私聊是 0，私聊只有 replyMsgClientSeq；
       预览在 sourceMsgTextElems[].textElemContent（sourceMsgText 实测是空串）。
       这些以前全被丢弃，引用段只剩 id=0，客户端拿不到原消息。 */
    if (el.replyElement) {
      var rp = el.replyElement
      var rpKid = String(rp.sourceMsgIdInRecords || '')
      var rpId = String(rp.replayMsgId || rp.replyMsgId || rp.originMsgId || rp.msgId || '')
      if ((!rpId || rpId === '0') && rpKid && rpKid !== '0') rpId = rpKid
      var rpText = String(rp.sourceMsgText || '')
      if (!rpText && rp.sourceMsgTextElems && rp.sourceMsgTextElems.length) {
        var rpParts = []
        for (var ri = 0; ri < rp.sourceMsgTextElems.length; ri++) {
          var re = rp.sourceMsgTextElems[ri]
          if (re && re.textElemContent) rpParts.push(String(re.textElemContent))
          else if (re && re.picElem) rpParts.push('[图片]')
          else if (re && re.faceElem) rpParts.push('[表情]')
        }
        rpText = rpParts.join('')
      }
      var rd = { id: rpId }
      /* kid 与 kernel_id 同值：kid 是上一版已对外发布的字段名，kernel_id 与历史接口对齐 */
      if (rpKid) { rd.kid = rpKid; rd.kernel_id = rpKid }
      var rpSeq = rp.replayMsgSeq == null ? '' : String(rp.replayMsgSeq)
      if (rpSeq && rpSeq !== '0') rd.seq = rpSeq
      var rpCs = rp.replyMsgClientSeq == null ? '' : String(rp.replyMsgClientSeq)
      if (rpCs && rpCs !== '0') rd.client_seq = rpCs
      if (rp.senderUid) { rd.uin = String(rp.senderUid); rd.user_id = String(rp.senderUid) }
      if (rp.senderUidStr) rd.uid = String(rp.senderUidStr)
      if (rp.replyMsgTime) rd.time = Number(rp.replyMsgTime) || 0
      if (rpText) rd.text = rpText.slice(0, 300)
      return { type: 'reply', data: rd }
    }
    /* markdown：OneBot 没有标准段，按纯文本兜底，内容不丢 */
    if (el.markdownElement) return { type: 'text', data: { text: String(el.markdownElement.content || '[Markdown]') } }
    if (el.multiForwardMsgElement) return { type: 'forward', data: { id: String(el.multiForwardMsgElement.resId || el.multiForwardMsgElement.msgId || '') } }
    if (el.structLongMsgElement) return { type: 'forward', data: { id: String(el.structLongMsgElement.resId || '') } }
    if (el.giphyElement) return { type: 'image', data: { file: String(el.giphyElement.url || ''), url: String(el.giphyElement.url || '') } }
    if (el.walletElement) return { type: 'text', data: { text: '[红包]' } }
    /* 内联键盘（官方机器人消息按钮）：内核字段名见 wrapper 9.9.38-55723 的 JS 填充代码。
       点击走 0x112E_1，按钮数据要原样留给下游（bot_appid/rows），不能只丢个 [按钮] */
    if (el.inlineKeyboardElement) return { type: 'inline_keyboard', data: kbSegData(el.inlineKeyboardElement) }
    /* 灰条提示（撤回/入群/系统消息）不是用户内容，不转段 */
    if (el.grayTipElement) return null
    return null
  }

  function kbSegData (kb) {
    var rows = Array.isArray(kb && kb.rows) ? kb.rows : []
    var arr = function (v) { return Array.isArray(v) ? v.map(String) : [] }
    return {
      bot_appid: String(kb && kb.botAppid != null ? kb.botAppid : ''),
      rows: rows.map(function (row) {
        var btns = Array.isArray(row && row.buttons) ? row.buttons : []
        return { buttons: btns.map(function (b) {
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

  /* 占位文本：一条消息就算全是媒体也要能上报，不许整条丢掉 */
  function describeEl (el) {
    if (!el) return null
    var t = (typeof el.elementType === 'number') ? el.elementType : null
    /* elementType 只是包装类型（实测 8 也可能是图片），真实类型看哪个 *Element 非空 */
    var kind = el.textElement ? 'text'
      : el.picElement ? 'image'
      : el.pttElement ? 'record'
      : el.videoElement ? 'video'
      : el.faceElement ? 'face'
      : el.marketFaceElement ? 'mface'
      : el.fileElement ? 'file'
      : el.arkElement ? 'ark'
      : el.lightAppElement ? 'json'
      : el.multiMsgElement ? 'forward'
      : (el.multiForwardMsgElement || el.structLongMsgElement) ? 'forward'
      : el.replyElement ? 'reply'
      : el.markdownElement ? 'markdown'
      : el.grayTipElement ? 'graytip'
      : el.giphyElement ? 'giphy'
      : el.liveGiftElement ? 'gift'
      : el.walletElement ? 'wallet'
      : el.inlineKeyboardElement ? 'keyboard'
      : el.textGiftElem ? 'gift'
      : 'unknown'
    var r = { type: t, kind: kind, text: '' }

    if (el.textElement && typeof el.textElement.content === 'string') {
      r.text = el.textElement.content
    } else if (el.atElement) {
      var u = String(el.atElement.atNtUid || el.atElement.uid || el.atElement.atUid || '')
      r.text = (u === 'all' || el.atElement.atType === 1) ? '@全体成员' : '@' + u
    } else if (el.faceElement) {
      r.text = '[表情]'
    } else if (el.marketFaceElement) {
      r.text = '[表情]'
    } else if (el.picElement) {
      r.text = '[图片]'
    } else if (el.videoElement) {
      r.text = '[视频]'
    } else if (el.pttElement) {
      r.text = '[语音]'
    } else if (el.fileElement) {
      r.text = '[文件]'
    } else if (el.arkElement || el.lightAppElement) {
      r.text = '[卡片]'
    } else if (el.multiMsgElement) {
      r.text = '[聊天记录]'
    } else if (el.markdownElement) {
      r.text = '[卡片]'
    } else if (el.replyElement) {
      r.text = ''                      /* 引用本身没有内容，只记类型 */
    } else if (el.grayTipElement) {
      r.text = ''                      /* 灰条提示（撤回/入群等），不当正文 */
    } else if (el.multiForwardMsgElement || el.structLongMsgElement) {
      r.text = '[聊天记录]'
    } else if (el.giphyElement) {
      r.text = '[动图]'
    } else if (el.walletElement) {
      r.text = '[红包]'
    } else if (el.inlineKeyboardElement) {
      r.text = '[按钮]'
    } else {
      r.text = '[元素:' + (t === null ? '?' : t) + ']'
    }
    return r
  }

  /* 消息体字段名：发送侧构造用 msgElements，收侧有的版本叫 elements。
     两处统一在 msgElements 优先、elements 兜底；首条消息把实况记一次，方便回看。 */
  function elementsOf (m) {
    var a = toArray(m && m.msgElements)
    if (a.length) return { els: a, field: 'msgElements' }
    var b = toArray(m && m.elements)
    if (b.length) return { els: b, field: 'elements' }
    return { els: [], field: 'none' }
  }

  function noteShapeOnce (tag, args) {
    var shape = []
    for (var i = 0; i < args.length && i < 4; i++) {
      var a = args[i]
      if (a === null || a === undefined) { shape.push(String(a)); continue }
      if (Array.isArray(a)) {
        var inner = ''
        if (a.length && a[0] && typeof a[0] === 'object') {
          var ik = []
          try { ik = Object.keys(a[0]) } catch (e) {}
          inner = 'first{' + ik.slice(0, 24).join(',') + '}'
        }
        shape.push('array(' + a.length + ')' + inner)
        continue
      }
      if (typeof a === 'object') {
        var ks = []
        try { ks = Object.keys(a) } catch (e) {}
        shape.push('object{' + ks.slice(0, 10).join(',') + '}')
      } else shape.push(typeof a)
    }
    emit({ evt: 'msg-delete-shape', tag: tag, shape: shape })
  }

  /* 去重：onRecvMsg 与 onRecvMsgSvrWithMsgArgs 都接到 onList，内核对同一条
     消息可能回调两次。按 msgId 去重，保证「一条真实消息只上报一次」。 */
  var seen = {}
  var seenN = 0
  function isDup (mid) {
    if (!mid) return false
    if (seen[mid]) return true
    if (seenN >= 512) { seen = {}; seenN = 0 }
    seen[mid] = true
    seenN++
    return false
  }

  /* 本体消息补挂：本地消息列表更新（onMsgInfoListUpdate）会把「自己刚发出去」
     的那条也带过来，sendType === 1 就是这个标记（0 = 别人发的，实机对照过）。
     两条限制防止误伤：
       1) 只认 sendType === 1，别人发的仍旧只走 onRecvMsg，不会重复上报；
       2) 只认 120 秒内的新消息 —— 翻历史、登录补数据也会触发这个回调，
          不加时间窗会把陈年旧消息当成刚发的再处理一遍。 */
  var SELF_ECHO_WINDOW_MS = 120000
  function msgTimeMs (m) {
    var t = Number(m && m.msgTime) || 0
    if (!t) return 0
    return t > 1e12 ? t : t * 1000          /* 秒 / 毫秒两种都吃 */
  }

  function onSelfList (arg) {
    if (globalThis.__fl_inbound !== IB) return
    var arr = toArray(arg)
    if (!arr.length) return
    var pick = []
    var now = Date.now()
    for (var i = 0; i < arr.length; i++) {
      var m = arr[i]
      if (!m) continue
      if (Number(m.sendType) !== 1) continue
      var mid = String(m.msgId || '')
      if (mid && seen[mid]) continue
      var t = msgTimeMs(m)
      if (t && now - t > SELF_ECHO_WINDOW_MS) continue
      pick.push(m)
    }
    if (!pick.length) return
    IB.selfN = (IB.selfN || 0) + pick.length
    onList(pick)
  }

  function onList (msgList) {
    if (globalThis.__fl_inbound !== IB) return   /* 过代监听器：已被重载取代，静默 */
    var arr = toArray(msgList)
    for (var i = 0; i < arr.length; i++) {
      var m = arr[i]
      try {
        if (!m) continue
        var mid = String(m.msgId || '')
        if (isDup(mid)) { IB.dup++; continue }
        var chatType = Number(m.chatType)
        var peer = String(m.peerUid || '')
        var sender = String(m.senderUid || '')

        var eo = elementsOf(m)
        if (!IB.shape) {
          var keys = []
          try { keys = Object.keys(m) } catch (e) {}
          IB.shape = { field: eo.field, keys: keys.slice(0, 30) }
          emit({ evt: 'inbound-shape', field: eo.field, keys: IB.shape.keys })
        }

    /* 语音元信息缓存：转文字/取直链要 duration/format/uuid，历史消息的 elements 被截断拿不全 */
    try {
      var _pt = globalThis.__fl_pttmeta = globalThis.__fl_pttmeta || {}
      eo.els.forEach(function (el) {
        var p = el && el.pttElement
        if (!p) return
        _pt[String(mid)] = {
          msgId: String(mid),
          duration: Number(p.duration) || 0,
          format: Number(p.formatType) || Number(p.voiceFormat) || 0,
          uuid: String(p.fileUuid || ''),
          md5: String(p.md5HexStr || ''),
          fileId: String(p.fileId || ''),
          fileName: String(p.fileName || ''),
          fileSize: Number(p.fileSize) || 0,
          url: String(p.url || ''),
          keys: Object.keys(p)
        }
      })
    } catch (e) {}

    var parts = []
    var rawTypes = []
    var segs = []
    eo.els.forEach(function (el) {
      var d = describeEl(el)
      if (!d) return
      if (d.type !== null) rawTypes.push(d.type)
      else if (d.kind !== 'unknown') rawTypes.push(d.kind)
      if (d.text) parts.push(d.text)
      var sg = elToSegment(el)
      if (sg) segs.push(sg)
    })


        IB.count++      /* 每条都计数，媒体消息不再被静默丢弃 */

        /* 最近会话缓存：内核 recentContact service 是空壳，recentList
           从这里读（每会话只留最新一条，最多 30 个）。 */
        try {
          var RC = globalThis.__fl_recent = globalThis.__fl_recent || { q: [] }
          var rtype = chatType === 2 ? 'group' : 'private'
          RC.q = RC.q.filter(function (x) { return !(x && x.type === rtype && x.id === peer) })
          RC.q.unshift({
            type: rtype,
            id: peer,
            name: String(m.peerName || m.chatName || ''),
            last: {
              uin: sender,
              nick: String(m.sendMemberName || m.sendNickName || (globalThis.__fl_profile && globalThis.__fl_profile[sender] && globalThis.__fl_profile[sender].nick) || ''),
          card: String(m.sendMemberName || ''),
              text: parts.join(''),
              msgId: mid,
              msgSeq: String(m.msgSeq || ''),
              at: Date.now()
            }
          })
          if (RC.q.length > 30) RC.q.length = 30
        } catch (e) { /* 缓存失败不影响消息转发 */ }

        /* 名片/备注落缓存：内核消息对象 sendMemberName 就是群名片，sendRemarkName 是备注 */
        try {
          var _pb = globalThis.__fl_profile = globalThis.__fl_profile || {}
          var _pk = String(sender || '')
          if (_pk) {
            var _o = _pb[_pk] || {}
            var _card = String(m.sendMemberName || '')
            var _rmk = String(m.sendRemarkName || '')
            if (_card) _o.card = _card
            if (_rmk) _o.remark = _rmk
            _o.nick = _o.nick || String(m.sendNickName || '')
            _o.at = Date.now()
            _pb[_pk] = _o
          }
        } catch (e) {}
        /* 内核消息对象没有角色字段（实测 29 个 key 无 role/memberRole），
           只能查成员列表缓存；没命中就留空并异步预热一次，下一条消息即可带上。 */
        var _mr = null
        try {
          var _OPS = globalThis.__fl_ops
          if (chatType === 2 && _OPS && _OPS.memberRoleOf) {
            _mr = _OPS.memberRoleOf({ id: peer, uid: sender, uin: (Number(m.senderUin) || 0) ? m.senderUin : '' })
            if (!_mr && _OPS.groupMembersOidb) _OPS.groupMembersOidb({ id: peer }).catch(function () {})
          }
        } catch (e) {}
        emit({
          evt: 'msg',
          chat: { type: chatType === 2 ? 'group' : 'private', id: peer },
          peerName: String(m.peerName || m.chatName || ''),
          /* 本体自发的消息带 senderUin（真 QQ 号），收到的群消息一般只有 uid —— 有就用 */
          uin: (Number(m.senderUin) || 0) ? String(m.senderUin) : sender,
          senderUid: sender,
          role: _mr ? _mr.role : '',
          title: _mr ? _mr.title : '',
          /* 昵称是昵称、名片单列：事件 sender.nickname 要昵称，名片走 card */
          card: String(m.sendMemberName || ''),
          nick: String(m.sendNickName || m.sendMemberName || (globalThis.__fl_profile && globalThis.__fl_profile[sender] && globalThis.__fl_profile[sender].nick) || ''),
          /* 正文不裁剪：剪了之后 OneBot 事件和消息库都永久丢失后半截，只在显示层遮挡 */
          text: parts.join(''),
          segments: segs,
          rawTypes: rawTypes.slice(0, 32),
          msgId: String(m.msgId || ''),
          msgSeq: String(m.msgSeq || ''),
          self: Number(m.sendType) === 1,
          at: Date.now()
        })
      } catch (e) { err('parse', e) }
    }
  }

  /* 撤回
   * kernel 的 onMsgDelete 在不同版本里参数个数不一样（(peer, msgList) / (msgList)），
   * 这里不猜死：把实参形状记一次，再按「哪个位置是数组」自己找消息。
   */
  function onDelete (args) {
    if (globalThis.__fl_inbound !== IB) return
    try {
      if (!IB.deleteShape) {
        noteShapeOnce('delete', args)
        IB.deleteShape = true
      }
      var list = null
      var peer = null
      for (var i = 0; i < args.length && i < 4; i++) {
        var a = args[i]
        if (!a) continue
        if (Array.isArray(a)) { if (!list) list = a; continue }
        if (typeof a === 'object') {
          /* 有可能是单条 msg，也有可能是 peer */
          if (a.msgId !== undefined || a.msgSeq !== undefined) {
            if (!list) list = [a]
          } else if (a.peerUid !== undefined || a.chatType !== undefined) {
            peer = a
          }
        }
      }
      if (!list || !list.length) return
      list.forEach(function (m) {
        if (!m) return
        var chat = {
          type: Number((peer && peer.chatType) || m.chatType) === 2 ? 'group' : 'private',
          id: String((peer && peer.peerUid) || m.peerUid || '')
        }
        emit({
          evt: 'msg-recall',
          chat: chat,
          msgId: String(m.msgId || ''),
          msgSeq: String(m.msgSeq || ''),
          at: Date.now()
        })
      })
    } catch (e) { err('msgDelete', e) }
  }

  /* 发送
   * 唯一实现是 ops.js 的 OPS.send（4 参 sendMsg + result===0 判成功）。
   * 这里只做形状转换和结果回传，不再有任何「变体猜测」。
   */
  globalThis.__fl_send = function (to, text) {
    var OPS = globalThis.__fl_ops
    var type = (to && to.type === 'group') ? 'group' : 'private'
    var id = String((to && to.id) || '')
    if (!OPS || typeof OPS.send !== 'function') {
      var e0 = new Error('ops.js 未加载，没有发送通道')
      err('send', e0)
      return Promise.reject(e0)
    }
    var p
    try {
      p = OPS.send({ type: type, id: id, text: String(text == null ? '' : text) })
    } catch (e) {
      err('send', e)
      return Promise.reject(e)
    }
    return Promise.resolve(p).then(function (r) {
      emit({ evt: 'send-ok', to: type + ':' + id })
      return r
    }, function (e) {
      var m = (e && e.message) ? e.message : String(e)
      err('send', m)
      emit({ evt: 'send-fail', to: type + ':' + id, e: m, code: (e && e.code) })
      throw e
    })
  }
})();
