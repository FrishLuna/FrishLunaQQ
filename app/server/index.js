import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import util from 'node:util'
import { spawn } from 'node:child_process'
import { load, save, WEB_DIR, CFG_FILE, ROOT, DATA_DIR } from './config.js'
import * as bus from './bus.js'
import * as qq from './qq.js'
import * as auth from './auth.js'
import * as obServer from './onebot-server.js'
import { rememberBuddy } from './request-approval.js'
import * as kernel from './kernel.js'
import * as marshal from './marshal.js'
import * as lab from './lab.js'
import * as human from './humanize.js'
import * as store from './store.js'
import { bridge, pool } from './accounts.js'
import { execute, matchTrigger, isPureText, VERSION } from './commands.js'
import * as uidmap from './uidmap.js'
import * as groups from './groups.js'
import { toWatchNotice } from './protocol/onebot11.js'
import * as msgid from './msgid.js'
import { isDuplicate } from './dedupe.js'
import * as pushHook from './push-webhook.js'
import * as plugins from './plugins.js'
import * as net from './net.js'

const STARTED_AT = Date.now()
const runtime = {
  env: null,
  hb: null,
  state: null,
  lastEval: null,
  lastOp: null,
  login: null,
  session: null,
  msf: null,
  account: null
}

/* 多账号：非当前账号的运行态事件（env/hb/state）不覆盖面板上的那一份，
   但消息事件、日志事件照常处理 —— 每个账号的消息都要能进 OneBot / 命令。 */
function fromCurrent (ev) {
  const cur = bridge.pid
  if (!cur || !ev || !ev.__pid) return true
  return Number(ev.__pid) === Number(cur)
}

/* 高频噪音事件不进库（心跳每秒都有，存了没价值；调试类的也有专门的日志流）。
   watch 的原始事件不存 —— 它每来一次成员信息推送就是一条，真正有价值的是
   归一化后派发出去的 notice:* / request:*，那些由 onWatchEvent 自己落库。 */
const NOISY_EVENTS = new Set([
  'hb', 'pong', 'state', 'cmd-queued', 'rt',
  'watch', 'watch-first', 'watch-ready', 'watch-load-err',
  'eval-ok', 'op-chunk', 'op-ok', 'op-err',
  'send-cb', 'send-called', 'send-ok', 'send-skip',
  'inbound-shape', 'inbound-probe', 'attached',
  'startup-hook', 'startup-hook-giveup', 'startup-hook-done'
])

bridge.on('event', (ev) => {
  const t = ev && ev.evt
  if (t && !NOISY_EVENTS.has(t)) {
    try { store.saveEvent(ev.__pid || 0, t, ev) } catch {}
  }
  switch (t) {
    case 'env':
      if (!fromCurrent(ev)) break
      runtime.env = ev
      bus.info('payload', '已连接 QQ，消息服务就绪')
      break
    case 'hb':
      if (!fromCurrent(ev)) break
      runtime.hb = { n: ev.n, up: ev.up, hits: ev.hits, at: Date.now() }
      break
    case 'rt': {
      const text = String(ev.m || '')
      const level = /FATAL|ERR|error|失败/i.test(text) ? 'error'
        : /READY|ok|成功|登录成功/i.test(text) ? 'ok'
          : 'info'
      bus.log(level, 'runtime', text.replace(/^\[[\d:.]+\]\s*/, ''))
      break
    }
    case 'state':
      if (!fromCurrent(ev)) break
      runtime.state = ev.data || ev
      break
    case 'client':
      bus.info('payload', '运行方式 QQ 客户端')
      break
    case 'attached':
      bus.info('payload', String(ev.note || 'QQ 客户端照常运行'))
      break
    case 'inbound-ready':
      bus.ok('inbound', '消息监听已就绪，发送 #fl 查看运行状态')
      break
    case 'inbound-err':
      bus.warn('inbound', String(ev.e))
      break
    case 'inbound-timeout':
      /* 等了 100 秒也没拿到 session：面板要看得见，不能留空白 */
      bus.error('inbound', `消息服务未就绪：已等待 ${Math.round(ev.tries / 2)} 秒，请检查 QQ 是否正常运行${ev.lastErr ? ' · ' + ev.lastErr : ''}`)
      break
    case 'inbound-shape':
      /* 首条真实消息的字段实况（msgElements 还是 elements），只报一次 */
      bus.info('inbound', `首条消息字段：${ev.field}（${(ev.keys || []).join(',')}）`)
      break
    case 'msg-delete-shape':
      bus.info('inbound', `撤回回调参数形状：${(ev.shape || []).join(' | ')}`)
      break
    case 'msg-recall': {
      const isGroup = ev.chat && ev.chat.type === 'group'
      const gid = isGroup ? String(ev.chat.id) : ''
      /* OneBot 口径：19 位内核 msgId 直接转 Number 会丢精度（超安全整数），
         客户端拿到错的 id 去 delete_msg/get_msg 必失败。先注册进映射表换 int32，
         再把 notice 推给 OneBot 订阅方 —— 之前只广播给面板，OneBot 客户端
         从来收不到 group_recall / friend_recall。 */
      let obId = String(ev.msgId || '')
      try {
        obId = msgid.toOneBotId(String(ev.msgId || ''), {
          peer: isGroup ? gid : String((ev.chat && ev.chat.id) || ''),
          chatType: isGroup ? 2 : 1,
          account: String(ev.__selfId || kernel.getSelfId() || '')
        })
      } catch { /* 注册失败退回内核 id 字符串，事件照发 */ }
      kernel.pushNotice({
        post_type: 'notice',
        notice_type: isGroup ? 'group_recall' : 'friend_recall',
        self_id: Number(ev.__selfId) || kernel.getSelfId() || 0,
        time: Math.floor((Number(ev.at) || Date.now()) / 1000),
        group_id: isGroup ? Number(gid) : undefined,
        user_id: undefined,
        operator_id: undefined,
        message_id: obId
      })
      bus.warn('qq', `撤回 ${isGroup ? '群 ' + gid : '私聊'} 消息 ${ev.msgId}`)
      break
    }
    case 'pong':
      bus.debug('payload', 'pong')
      break
    case 'cmd-queued':
      /* payload 的收货回执，每条命令都有，不进日志 */
      break
    case 'send-cb':
      bus.debug('send', `回调 ${ev.a} / ${ev.b}`)
      break
    case 'send-called':
      bus.debug('send', `已调用变体 ${ev.variant} -> ${ev.ret}`)
      break
    case 'send-ok':
      bus.ok('lab', '消息已发送')
      break
    case 'send-fail':
      bus.error('lab', `发送失败：${ev.e || '?'}`)
      break
    case 'send-skip':
      bus.warn('lab', `发送被跳过: ${ev.why || '?'}`)
      break
    case 'kop-ok':
    case 'kop-err':
      /* 1C 封送回执：只被 marshal.op 的 pending 表消费，不进面板日志（量大） */
      marshal.onEvent(ev)
      break
    case 'msg': {
      /* 内置协议端链路：payload 入站事件 → kernel → OneBot WS 广播。
         与面板命令链路是两个独立消费者，互不影响。 */
      /* 本体自己发出去的消息（payload 标 ev.self）只喂面板命令链路，
         不进 OneBot 广播 —— 下游协议端会把它当成「收到的消息」再回一次，直接成环。 */
      if (!ev.self) feedKernelFromPayload(ev)
      /* 面板命令链路：入站只有 payload 这一条来源，无条件处理 */
      onInbound(ev)
      break
    }
    case 'ops-ready':
      bus.ok('lab', `实验台功能表就绪（${ev.n} 项）`)
      break
    case 'self-info':
      /* 本号认主（payload 发过消息后从消息记录里学到的）：补 selfId + uidmap */
      if (ev.uin) {
        if (ev.__pid) pool.setIdentity(ev.__pid, ev.uin, ev.nick)
        if (fromCurrent(ev)) kernel.setSelfId(Number(ev.uin) || 0)
        if (ev.uid) uidmap.backfill([{ uin: ev.uin, uid: ev.uid }])
        bus.ok('qq', `已识别当前账号：${ev.uin}${ev.nick ? '（' + ev.nick + '）' : ''}`)
      }
      break
    case 'ops-load-err':
      bus.warn('lab', '实验台功能表加载失败: ' + ev.e)
      break
    case 'op-ok':
      /* 只接管 sendOp（下发即回）那份回执；kernel.call 的同步回执已经由
         /api/lab/invoke 自己 await，不能再记一次 —— 否则同一次调用会在
         日志流里出现两条，其中一条还是内核原始 JSON */
      if (pendingOp && pendingOp.name === String(ev.name)) {
        finishOp(String(ev.name), true, String(ev.ret || ''))
      }
      break
    case 'op-err':
      if (pendingOp && pendingOp.name === String(ev.name)) {
        finishOp(String(ev.name), false, String(ev.err || ''))
      }
      /* 非 sendOp 的回执：错误已经随 kernel.call 返回给调用方，由那边记账 */
      break
    case 'eval-ok': {
      const ret = String(ev.ret == null ? '' : ev.ret)
      // eval 兜底通道回来的 op 结果（两个前缀长度不同，用正则切）
      const m = /^(OPSUCCESS|OPFAIL)\|([\s\S]*)$/.exec(ret)
      if (pendingOp && m) {
        finishOp(pendingOp.name, m[1] === 'OPSUCCESS', m[2])
        break
      }
      runtime.lastEval = { at: Date.now(), ok: true, ret: ev.ret }
      bus.ok('eval', ret.slice(0, 400))
      break
    }
    case 'cmd-err': {
      const err = String(ev.err || '')
      if (pendingOp && /__fl_ops/.test(err)) {
        finishOp(pendingOp.name, false, err)
        break
      }
      runtime.lastEval = { at: Date.now(), ok: false, ret: ev.err }
      bus.error('eval', err)
      break
    }
    case 'cmd-bad':
      bus.error('eval', '命令解析失败: ' + ev.err)
      break
    case 'reload-ok':
      bus.ok('payload', '消息服务已重新连接')
      break
    case 'hook-installed':
      bus.info('payload', '消息服务已准备就绪')
      break
    case 'env-captured':
      bus.ok('payload', '已成功连接到 QQ')
      break

    case 'watch-ready': {
      const att = ev.attached || {}
      const okList = Object.keys(att).filter((k) => att[k] === 'ok')
      const bad = Object.keys(att).filter((k) => att[k] !== 'ok')
      bus.ok('watch', `服务监听已就绪（${okList.length} 项${bad.length ? '，失败 ' + bad.length : ''}）`)
      if (bad.length) bus.debug('watch', '未挂上的：' + bad.map((k) => k + '=' + att[k]).join(', '))
      break
    }
    case 'watch-first':
      /* 第一次见到某个内核回调名：记一条，方便后续补映射规则 */
      bus.debug('watch', `新回调 ${ev.name}（${ev.argc} 参）`)
      break
    case 'watch-err':
      bus.warn('watch', ev.e || '消息服务异常')
      break
    case 'watch':
      onWatchEvent(ev)
      break
    case 'watch-load-err':
      bus.warn('watch', '消息监听服务加载失败: ' + (ev.e || '?'))
      break
    default:
      if (t) bus.debug('payload', JSON.stringify(ev).slice(0, 600))
  }
  bus.broadcast('state', getState())
})

bridge.on('status', (s) => {
  if (s.phase === 'ready') bus.ok('pipe', '消息服务已连接')
  else if (s.phase === 'evt-closed') bus.warn('pipe', '消息服务已断开，正在重连…')
  else if (s.phase === 'cmd-closed') bus.warn('pipe', '消息服务已断开，正在重连…')
  else if (s.phase === 'evt-error') bus.warn('pipe', `消息服务异常：${s.error}`)
  else if (s.phase === 'backpressure') bus.warn('pipe', `发送排队中（积压 ${s.queued}${s.dropped ? '，已丢 ' + s.dropped : ''}）`)
  bus.broadcast('state', getState())
})

let pendingOp = null
const OP_TIMEOUT_MS = 3000

function finishOp (name, ok, ret) {
  if (pendingOp && pendingOp.name === name) {
    clearTimeout(pendingOp.timer)
    pendingOp = null
  }
  runtime.lastOp = { at: Date.now(), name, ok, ret: String(ret || '') }
  /* 日志给人看：结果按 humanize 压成一句，不再往控制台灌 JSON */
  const line = human.oneLine(name, ok ? { ok: true, ret } : { ok: false, error: ret })
  bus.log(ok ? 'ok' : 'error', 'lab', `${human.opLabel(name)} ${ok ? '成功' : '失败'}：${line}`)
  bus.broadcast('op', Object.assign({}, runtime.lastOp, { lines: human.fmtResult(name, ok ? { ret } : { error: ret }) }))
}

/**
 * 下发一个 op。新 payload 走 {cmd:'op'}；
 * 老 payload 的轮询闭包不认 op（reload 换不掉 setInterval）→ 3 秒无响应就改 eval 重发。
 */
function sendOp (name, args) {
  if (pendingOp) { try { clearTimeout(pendingOp.timer) } catch {} }
  pendingOp = { name, args, timer: null }
  const wrote = bridge.send({ cmd: 'op', name, args })
  pendingOp.timer = setTimeout(() => {
    if (!pendingOp || pendingOp.name !== name) return
    bus.warn('lab', `${name}: 未收到响应，正在使用备选服务重试`)
    const enc = encodeURIComponent(JSON.stringify(args || {}))
    const js = '(function(){try{var a=JSON.parse(decodeURIComponent(' + JSON.stringify(enc) + '));' +
      'var f=globalThis.__fl_ops&&globalThis.__fl_ops[' + JSON.stringify(name) + '];' +
      'if(typeof f!=="function")throw new Error("功能未注册或 ops.js 未加载");' +
      'return "OPSUCCESS|"+String(f(a))}catch(e){return "OPFAIL|"+(e&&e.message?e.message:e)}})()'
    bridge.send({ cmd: 'eval', js })
    pendingOp.timer = setTimeout(() => {
      if (!pendingOp || pendingOp.name !== name) return
      finishOp(name, false, '未收到 QQ 响应，请尝试重启 QQ 后重试')
    }, 4000)
  }, OP_TIMEOUT_MS)
  return wrote
}

/** 回话：群回群、私聊回私聊，走内核调用链（lab.send → kernel.call → payload ops.js），blockedGroups 也在里面拦 */
async function replyTo (ev, text) {
  const isGroup = ev.chat && ev.chat.type === 'group'
  const id = String((ev.chat && ev.chat.id) || '')
  if (!id) return
  /* 防自激：后端会上报本体账号自己发的消息，若回复内容本身命中前缀，
     它会被当成新的一条触发再回一次，形成回环。这里直接丢弃。 */
  if (matchTrigger(String(text == null ? '' : text))) {
    bus.warn('cmd', '检测到循环回复，已自动跳过')
    return
  }
  /* 多账号命令出口：
     配置 cmdAccount（uin/pid）时，命令统一由指定号回——两个号同群时谁先上报
     谁就回会导致「主号发的 #fl 却是从号回的」，固定出口可根治。
     未配置则沿用「从哪条管道收到就从哪个号回」。 */
  const cfg = load()
  const fromEvent = String((ev && (ev.__selfId || ev.__pid)) || '')
  const account = String(cfg.cmdAccount || fromEvent || '') || undefined
  const r = await lab.run('send', {
    type: isGroup ? 'group' : 'private',
    id,
    text: String(text == null ? '' : text).slice(0, 1500)
  }, account ? { account } : {})
  if (!r || !r.ok) bus.warn('cmd', `回复失败：${(r && r.msg) || '未知原因'}`)
}

/* 同一人、同一会话内的回复冷却。0 = 完全关闭（冷却语义与 SnowLuma 一致：
 * 小于等于 0 即禁用）。想再开就把毫秒数填回来，比如 2000。 */
const FL_COOLDOWN_MS = 0
const flLast = new Map()

/**
 * payload 入站事件（inbound.js 的简化形状）→ kernel.feedKernelEvent 期望的
 * 内核消息列表。这里不猜内核原始对象（native 对象不保证 JSON 可序列化），
 * 用 inbound 已经提取好的字段拼一个「文本单段」伪内核消息：
 * 群消息不依赖 uidmap（user_id 允许 null），私聊必须能反查到 QQ 号才有事件。
 */
/* 入站段 -> 内核元素：入站不需要上传，按字段还原即可，供 onebot11.js 的
   kernelElementToSegment 反解析成 image/record/video 等段。 */
function inboundElements (ev, text) {
  const segs = Array.isArray(ev && ev.segments) ? ev.segments : []
  const out = []
  for (const seg of segs) {
    const d = (seg && seg.data) || {}
    switch (seg && seg.type) {
      case 'text':
        out.push({ elementType: 1, textElement: { content: String(d.text || ''), atType: 0, atUid: '', atTinyId: '', atNtUid: '' } })
        break
      case 'at': {
        const isAll = String(d.qq) === 'all'
        out.push({ elementType: 1, textElement: { content: isAll ? '@全体成员' : '@' + d.qq, atType: isAll ? 1 : 2, atUid: isAll ? '0' : String(d.qq), atTinyId: '', atNtUid: isAll ? 'all' : '' } })
        break
      }
      case 'image':
        out.push({ elementType: 2, picElement: { url: String(d.url || d.file || ''), sourcePath: String(d.file || ''), md5HexStr: String(d.md5 || '') } })
        break
      case 'record':
        out.push({ elementType: 4, pttElement: { url: String(d.url || d.file || ''), fileUuid: String(d.file_uuid || ''), md5HexStr: String(d.md5 || ''), duration: Number(d.duration) || 0, fileSize: Number(d.size) || 0 } })
        break
      case 'video':
        /* 真实视频元素没有 url（filePath/fileName/videoMd5/fileUuid），
           伪元素要把这些一起带回去，否则上报事件只剩文件名 */
        out.push({ elementType: 5, videoElement: {
          url: /^(https?:|\/download)/.test(String(d.url || '')) ? String(d.url) : '',
          filePath: String(d.path || ''),
          fileName: String(d.file || ''),
          fileUuid: String(d.file_id || ''),
          videoMd5: String(d.md5 || ''),
          fileSize: Number(d.file_size) || 0,
          fileTime: Number(d.duration) || 0
        } })
        break
      case 'face':
        out.push({ elementType: 6, faceElement: { faceIndex: Number(d.id) || 0, faceId: Number(d.id) || 0, faceType: 1, faceText: '' } })
        break
      case 'dice':
        out.push({ elementType: 6, faceElement: { faceIndex: 358, faceId: 358, faceType: 3, faceText: '/骰子' } })
        break
      case 'rps':
        out.push({ elementType: 6, faceElement: { faceIndex: 359, faceId: 359, faceType: 3, faceText: '/包剪锤' } })
        break
      case 'json':
        out.push({ elementType: 10, arkElement: { toJson: String(d.data || ''), bytesData: '' } })
        break
      case 'file':
        out.push({ elementType: 3, fileElement: { fileId: String(d.file_id || ''), fileName: String(d.name || '') } })
        break
      case 'mface':
        out.push({ elementType: 6, marketFaceElement: { faceName: String(d.summary || '[表情]'), url: String(d.url || '') } })
        break
      case 'forward':
        out.push({ elementType: 11, multiForwardMsgElement: { resId: String(d.id || ''), msgId: String(d.id || '') } })
        break
      case 'reply':
        /* [QUOTE-SEQ-1212] 只还原 id 会把 payload 上报的 seq / 预览 / 被引用者全丢掉，
           下游 elementToSegment 只能给出空 seq 与空预览。
           字段与 inbound.js 的 reply 段一一对应，两套命名都认（kid/uin 为本版，kernel_id/user_id 为对齐名） */
        out.push({ elementType: 7, replyElement: {
          replayMsgId: String(d.kid || d.kernel_id || d.id || ''),
          replayMsgSeq: String(d.seq || ''),
          sourceMsgIdInRecords: String(d.kid || d.kernel_id || d.id || ''),
          replyMsgClientSeq: String(d.client_seq || ''),
          senderUid: String(d.uin || d.user_id || ''),
          senderUidStr: String(d.uid || ''),
          replyMsgTime: String(d.time || ''),
          sourceMsgText: String(d.text || '')
        } })
        break
      case 'inline_keyboard': {
        /* 与 inbound.js 的 innerKeyboard 段对应：按键数据原样还原，字段名与内核一致后
           onebot11.js 的 kernelElementToSegment 才能再转回 inline_keyboard 段 */
        const rows = Array.isArray(d.rows) ? d.rows : []
        out.push({ elementType: 0, inlineKeyboardElement: {
          botAppid: String(d.bot_appid != null ? d.bot_appid : (d.botAppid != null ? d.botAppid : '')),
          rows: rows.map((row) => ({ buttons: ((row && row.buttons) || []).map((b) => {
            b = b || {}
            return {
              id: String(b.id != null ? b.id : ''),
              label: String(b.label || ''),
              visitedLabel: String(b.visited_label != null ? b.visited_label : (b.visitedLabel || '')),
              style: Number(b.style) || 0,
              type: Number(b.type) || 0,
              clickLimit: Number(b.click_limit != null ? b.click_limit : b.clickLimit) || 0,
              unsupportTips: String(b.unsupport_tips != null ? b.unsupport_tips : (b.unsupportTips || '')),
              data: String(b.data || ''),
              atBotShowChannelList: b.at_bot_show_channel_list === true || b.atBotShowChannelList === true,
              permissionType: Number(b.permission_type != null ? b.permission_type : b.permissionType) || 0,
              specifyRoleIds: (b.specify_role_ids || b.specifyRoleIds || []).map(String),
              specifyTinyids: (b.specify_user_ids || b.specifyTinyids || []).map(String),
              isReply: b.is_reply === true || b.isReply === true,
              enter: b.enter === true,
              anchor: Number(b.anchor) || 0
            }
          }) }))
        } })
        break
      }
      default:
        break
    }
  }
  if (!out.length && text) {
    out.push({ elementType: 1, textElement: { content: text, atType: 0, atUid: '', atTinyId: '', atNtUid: '' } })
  }
  return out
}

function feedKernelFromPayload (ev) {
  try {
    const isGroup = !!(ev.chat && ev.chat.type === 'group')
    const text = String(ev.text || '')
    /* 入站带的 uin/uid 对先学进映射表：私聊第一条消息不该因为缓存空就整条丢掉 */
    const inUin = String(ev.uin || '')
    const inUid = String(ev.senderUid || '')
    if (/^\d{5,12}$/.test(inUin) && /^u_/.test(inUid)) {
      try { uidmap.backfill([{ uin: inUin, uid: inUid }]) } catch {}
    }
    const pseudo = {
      chatType: isGroup ? 2 : 1,
      peerUid: String((ev.chat && ev.chat.id) || ''),
      /* 有真 QQ 号就一起带上，转换器优先用它，不必再反查 */
      senderUin: inUin,
      senderUid: inUid || inUin,
      sendMemberName: String(ev.card != null ? ev.card : (ev.nick || '')),
      sendNickName: String(ev.nick || ''),
      /* payload 从成员列表缓存查出的角色/头衔，没查到就是空串 */
      role: String(ev.role || ''),
      title: String(ev.title || ''),
      msgId: String(ev.msgId || ''),
      msgSeq: String(ev.msgSeq || ''),
      msgTime: Number(ev.at) || Date.now(),
      msgElements: inboundElements(ev, text)
    }
    /* 多账号：把来源账号透传给 kernel，否则广播的 self_id 恒为全局当前号，
       双号同端口时另一个账号的事件被客户端按 self_id 过滤掉 */
    const sid = Number((ev && (ev.__selfId || ev.__pid)) || 0) || undefined
    kernel.feedKernelEvent({ evt: 'msg', list: [pseudo], __selfId: sid, __pid: ev && ev.__pid })
  } catch (e) {
    bus.warn('kernel', '消息处理失败: ' + (e && e.message ? e.message : e))
  }
}

function qqOfUid (uid) {
  if (!uid) return 0
  const q = uidmap.toQq(String(uid))
  return Number(q) || 0
}

/** 归一化事件 → OneBot notice：派发 + 落库，返回派发出去的那条（没映射就 null） */
function emitWatchNotice (w) {
  const e = toWatchNotice({ ...w, selfId: w.selfId || kernel.getSelfId() })   /* [POKE-IN-1205] 多账号：sysmsg 自带 self_id 优先 */
  if (!e) return null
  kernel.pushNotice(e)
  try {
    store.saveEvent(String(kernel.getSelfId() || ''), 'notice:' + (e.notice_type || e.request_type || '?'), e)
  } catch {}
  return e
}

function onWatchEvent (ev) {
  const kind = String(ev.kind || '')
  const group = String(ev.group || '')
  const f = (ev && ev.fields) || {}

  /* 0) 系统消息：好友申请 / 入群申请 / 群通知的原始通道（protobuf 已解成树） */
  if (kind === 'sysmsg') {
    const tree = (ev && ev.tree) || {}
    try { store.saveEvent(String(kernel.getSelfId() || ''), 'sysmsg', { bytes: ev.bytes, tree }) } catch {}
    /* 只打一层摘要：完整树在 /api/events 里查，不往日志里灌。
       tree["1"] 是 protobuf 原文按 latin1 转出来的串，直接贴进日志就是乱码方块，
       只挑对象分支（模板号/正文）。 */
    const brief = Object.keys(tree)
      .filter((k) => k !== '1' && tree[k] && typeof tree[k] === 'object' && Object.keys(tree[k]).length)
      .slice(0, 6)
      .map((k) => k + ':{…}')
      .join(' ')
    const tpl = tree['2'] && typeof tree['2'] === 'object' ? tree['2']['1'] : null
    bus.debug('watch', `系统消息 ${ev.bytes}B${ev.cut ? '(截断)' : ''}${tpl != null ? ' 模板 ' + tpl : ''}${brief ? ' → ' + brief : ''}`)
    if (ev.err) bus.warn('watch', '系统消息解码失败: ' + ev.err)
    return
  }

  /* 0.5) 拍一拍（sysmsg 里捞出来的，见 watch.js pokeOfSysmsg） */
  if (kind === 'poke') {
    const n = emitWatchNotice({ kind: 'poke', group, user: ev.from, target: ev.to, at: ev.at, selfId: ev.selfId })
    if (n) bus.info('watch', `${group ? '群 ' + group + ' ' : ''}${ev.from} 拍了拍 ${ev.to}${ev.action ? '（' + ev.action + '）' : ''}`)
    return
  }

  /* 1) 成员进出：payload 侧已在本进程里做差，这里拿到的就是差分结果 */
  if (kind === 'member-baseline') {
    bus.debug('watch', `群 ${group} 成员基线已建立（${ev.total || 0} 人），之后有进出才报`)
    return
  }
  if (kind === 'member-bulk') {
    bus.info('watch', `群 ${group} 成员名单大变动（+${ev.added || 0}/-${ev.removed || 0}，共 ${ev.total || 0} 人），不逐条派发`)
    return
  }
  if (kind === 'member-diff') {
    for (const uid of (ev.added || [])) {
      const n = emitWatchNotice({ kind: 'group_increase', group, user: qqOfUid(uid), at: ev.at })
      bus.ok('watch', `群 ${group} 有人加入：${(n && n.user_id) || uid}`)
    }
    for (const uid of (ev.removed || [])) {
      const n = emitWatchNotice({ kind: 'group_decrease', group, user: qqOfUid(uid), at: ev.at })
      bus.warn('watch', `群 ${group} 有人离开：${(n && n.user_id) || uid}`)
    }
    return
  }

  /* 2) 名片 / 角色：能挖到字段才派发，挖不到只记账（不编造空名片） */
  if (kind === 'member-card' || kind === 'member-role') {
    const user = qqOfUid((ev.uids || [])[0])
    if (!user) { bus.debug('watch', `成员资料变动，无法获取对应 QQ 号（${ev.name}）`); return }
    const n = emitWatchNotice(
      kind === 'member-card'
        ? { kind: 'group_card', group, user, card_new: f.card || '', at: ev.at }
        : { kind: 'group_admin', group, user, sub_type: String(f.role) === '2' ? 'unset' : 'set', at: ev.at }
    )
    if (n) bus.info('watch', kind === 'member-card'
      ? `群 ${group} 名片变更：${user} → ${f.card || '(空)'}`
      : `群 ${group} 管理员变更：${user}`)
    return
  }

  /* 3) 群文件 / 精华 / 申请：字段齐才派发 */
  if (kind === 'group-file') {
    const user = qqOfUid((ev.uids || [])[0])
    if (!f.fileName && !f.fileId) { bus.debug('watch', `群文件变动，未能获取文件名（${ev.name}）`); return }
    const n = emitWatchNotice({ kind: 'group_upload', group, user, fileId: f.fileId, name: f.fileName, size: f.fileSize, at: ev.at })
    if (n) bus.info('watch', `群 ${group} 文件变动：${f.fileName || f.fileId}`)
    return
  }
  if (kind === 'group-essence') {
    const user = qqOfUid((ev.uids || [])[0])
    const n = emitWatchNotice({ kind: 'essence', group, user, operator: qqOfUid(f.operator), message_id: f.msgId, at: ev.at })
    if (n) bus.info('watch', `群 ${group} 精华变动`)
    return
  }
  if (kind === 'friend-request' || kind === 'group-request') {
    const uid0 = String((ev.uids || [])[0] || '')
    /* 字段不全的申请回调（生命周期类/空对象）不产出事件，避免空 flag 刷 WARN */
    if (kind === 'friend-request' && !uid0) { bus.debug('watch', `好友申请字段不全（${ev.name}），忽略`); return }
    const user = qqOfUid(uid0)
    /* 记下 (QQ号 → uid)：对方还不是好友时 0xB5D 审批只能靠这个缓存解析 uid */
    if (kind === 'friend-request') { try { rememberBuddy(user, uid0) } catch {} }
    /* flag 必须带上，否则标准客户端拿到空 flag 无法回填审批：
       好友申请用对方 uid，入群申请用规范串（seq/群号/eventType/filtered） */
    const reqSeq = Number(f.seq ?? f.requestSeq ?? f.seqId ?? 0) || 0
    const reqEventType = Number(f.eventType ?? f.event_type ?? 0) || 0
    const reqFiltered = (f.filtered === true || f.filtered === 1) ? 1 : 0
    const flag = kind === 'friend-request'
      ? (uid0 || String(user || ''))
      : (reqSeq ? 'flgrp:' + reqSeq + ':' + group + ':' + reqEventType + ':' + reqFiltered : '')
    const n = emitWatchNotice({ kind: kind === 'friend-request' ? 'friend_request' : 'group_request', group, user, comment: f.comment, flag, at: ev.at })
    if (n && !flag) bus.warn('watch', `${kind === 'friend-request' ? '好友' : '入群'}申请缺少审批标识（${f.comment || ''}）`)
    else if (n) bus.warn('watch', `${kind === 'friend-request' ? '好友' : '入群'}申请：${user || '?'} ${f.comment || ''}`)
    return
  }

  /* 4) 其余（群资料 / 群列表 / 好友列表 / 资料变更）：只记账，不伪造事件 */
  bus.debug('watch', `事件 ${kind}（${ev.name}）${group ? ' 群 ' + group : ''}`)
}

async function onInbound (ev) {
  /* 多账号同群：两个 QQ 进程会各自上报同一条消息，命令会被触发两次。
     只丢弃重复的那一份；日志、入站广播等其他消费者不受影响。 */
  if (isDuplicate(ev)) return
  const cfg = load()
  const prefix = cfg.cmdPrefix || '#fl'
  const text = String(ev.text || '')
  const who = String(ev.uin || ev.senderUid || '?')
  /* 显示名：群名片/昵称 → uidmap 反查的 QQ 号 → 原始 uid（内核只给 u_ 内部号时的兜底） */
  const nickUid = String(ev.senderUid || '')
  /* messages 表按 QQ 号存 sender_uin；senderUid 是 u_ 内部号时先换算，查不到再退回原值 */
  const nickKey = String(uidmap.toQq(nickUid) || ev.uin || nickUid)
  const shown = String(ev.nick || '').trim() ||
    (store.senderNickOf(nickKey, String((ev.chat && ev.chat.id) || '')) ||
    (uidmap.toQq(nickUid) || who))
  const isGroup = !!(ev.chat && ev.chat.type === 'group')
  const where = isGroup ? `群 ${ev.chat.id}` : `私聊 ${who}`
  /* 群消息顺手记下「群号 ↔ 群名」，给实验台的群号下拉用（内核群列表常为空） */
  if (isGroup) groups.learn(ev.chat.id, ev.peerName)
  /* 本体账号：selfId 由 host 在拿到登录态时注入；未注入时恒为 0，此处只会判成「非本体」 */
  /* 本体账号：payload 直接标 self（sendType===1）；selfId 由 host 在拿到登录态时注入，
     未注入时恒为 0，只能靠 payload 那一侧认。 */
  const isSelf = ev.self === true || (String(kernel.getSelfId() || '') === who && who !== '?')
  bus.info('qq', `← ${where} ${shown}${isSelf ? ' [本体]' : ''}: ${text.slice(0, 140)}`)

  /* 任意群、任意人：只判前缀（判定函数里没有发送者参数，无法做白名单）。
     判定口径：整条消息必须就是前缀本身，且只含一段纯文本。
     带参数（`#fl status`）、带图片/引用/表情的混合消息，一律当普通聊天静默忽略：
     不触发、不回话、不记日志。 */
  if (!isPureText(ev.rawTypes) || !matchTrigger(text, prefix)) return

  if (FL_COOLDOWN_MS > 0) {
    const key = `${isGroup ? ev.chat.id : 'p' + who}:${who}`
    const last = flLast.get(key) || 0
    if (Date.now() - last < FL_COOLDOWN_MS) return
    flLast.set(key, Date.now())
    if (flLast.size > 500) flLast.clear()    // 只是冷却表，整体清空不影响正确性
  }

  const r = await execute(text, { source: 'qq', uin: who, uid: String(ev.senderUid || '') })
  bus.log(r.ok ? 'ok' : 'warn', 'cmd', `› ${text}\n${r.text}`.slice(0, 3000))
  await replyTo(ev, r.text)
}

/** 向某个账号要一次登录信息，回填 uin/昵称（失败不重试，下次 ready 再来） */
const identityTrying = new Set()
/** UIN-BY-HOME-1204 按进程 HOME 查账号映射：payload 刚登录时翻不到历史，
    认主会一直失败（两个号就会串 self_id）。多实例固定账号直接用配置兜底。 */
function uinByHome (pid) {
  try {
    const envs = fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split(String.fromCharCode(0))
    const home = (envs.find((l) => l.startsWith('HOME=')) || '').slice(5)
    const map = load().uinByHome || {}
    return Number(map[home] || 0) || 0
  } catch { return 0 }
}

async function resolveIdentity (pid) {
  if (!pid || identityTrying.has(Number(pid))) return
  identityTrying.add(Number(pid))
  try {
    const r = await kernel.callOn(pid, 'get_login_info', {}, 12000)
    if (!r.ok) {
      const u = uinByHome(pid)
      if (u) {
        pool.setIdentity(pid, u, '')
        if (pool.pid === Number(pid)) kernel.setSelfId(u)
        bus.ok('account', '账号就绪（配置映射）：' + u + ' · pid=' + pid)
      }
      return
    }
    let info = null
    try { info = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch {}
    const uin = Number(info && (info.uin || info.user_id)) || 0
    if (!uin) return
    pool.setIdentity(pid, uin, (info && (info.nick || info.nickname)) || '')
    if (pool.pid === Number(pid)) kernel.setSelfId(uin)
    bus.ok('account', `账号就绪：${uin}${info && info.nick ? '（' + info.nick + '）' : ''} · pid=${pid}`)
  } finally {
    identityTrying.delete(Number(pid))
  }
}

pool.on('account-new', (a) => bus.info('account', `检测到 QQ 已启动（PID: ${a.pid}），正在连接…`))
pool.on('account-ready', (a) => { resolveIdentity(a.pid) })
pool.on('account-gone', (a) => bus.warn('account', `账号下线 pid=${a.pid}${a.uin ? '（' + a.uin + '）' : ''}`))
/* 切换账号必须同步内核身份：否则 get_login_info、X-Self-ID、
   空间与闪传等按 selfId 取身份的功能都会沿用上一个账号 */
pool.on('active', (a) => {
  if (!a) return
  if (a.uin) kernel.setSelfId(a.uin)
  bus.debug('account', `当前账号 ${a.uin || a.pid}`)
})

function getState () {
  const cfg = load()
  const st = bridge.status()
  return {
    version: VERSION,
    now: Date.now(),
    uptime: Math.floor((Date.now() - STARTED_AT) / 1000),
    panel: { host: cfg.host, port: ACTUAL_PORT, url: `http://${cfg.host}:${ACTUAL_PORT}` },
    cfgFile: CFG_FILE,
    payload: st,
    runtime: {
      env: runtime.env,
      hb: runtime.hb,
      state: runtime.state,
      lastEval: runtime.lastEval
    },
    qq: qq.getProbe(),
    kernel: kernel.status(),
    lab: { ops: lab.OP_NAMES },
    config: publicConfig(cfg),
    clients: bus.clientCount()
  }
}

/* ---------------- 更新检测 ---------------- */
const UPDATE_API = 'https://api.github.com/repos/FrishLuna/FrishLunaQQ/releases/latest'
const UPDATE_URL = 'https://github.com/FrishLuna/FrishLunaQQ/releases'
let updateCache = { at: 0, data: null }

function cmpVersion (a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

async function checkUpdate () {
  if (updateCache.data && Date.now() - updateCache.at < 10 * 60 * 1000) return updateCache.data
  try {
    const buf = await net.fetchBuffer(UPDATE_API, {
      timeoutMs: 12000,
      maxBytes: 1024 * 1024,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
    })
    const d = JSON.parse(buf.toString('utf8'))
    const latest = String(d.tag_name || d.name || '').replace(/^v/i, '').trim()
    if (!latest) throw new Error('上游未返回版本号')
    const data = {
      ok: true,
      current: VERSION,
      latest,
      hasUpdate: cmpVersion(latest, VERSION) > 0,
      url: d.html_url || UPDATE_URL,
      name: String(d.name || ''),
      publishedAt: String(d.published_at || '')
    }
    updateCache = { at: Date.now(), data }
    return data
  } catch (e) {
    return { ok: false, current: VERSION, hasUpdate: false, error: String((e && e.message) || e) }
  }
}

function publicConfig (cfg) {
  return {
    port: cfg.port,
    host: cfg.host,
    qqExe: cfg.qqExe,
    autoStartQQ: cfg.autoStartQQ,
    autoInject: cfg.autoInject,
    cmdPrefix: cfg.cmdPrefix,
    blockedGroups: cfg.blockedGroups,
    theme: cfg.theme,
    obServerPort: cfg.obServerPort,
    obServerToken: cfg.obServerToken,
    obEventFormat: cfg.obEventFormat || 'v11',
    messageSentEcho: cfg.messageSentEcho !== false,
    obServerReverse: cfg.obServerReverse,
    obServerPost: cfg.obServerPost,
    obBindHost: cfg.obBindHost || '127.0.0.1',
    obNetwork: cfg.obNetwork,
    pluginsMarketUrl: cfg.pluginsMarketUrl || '',
    proxyMode: net.proxyMode(),
    httpProxy: cfg.httpProxy || ''
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

function serveStatic (req, res, urlPath) {
  let rel
  try { rel = decodeURIComponent(urlPath.split('?')[0]) } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('invalid URL encoding')
  }
  if (rel.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    return res.end('invalid path')
  }
  if (rel === '/' || rel === '') rel = '/index.html'
  /* 首次运行还没设置令牌：面板页一律先送回登录页，走完设置再进来 */
  if (rel === '/index.html' && auth.isBootstrap()) {
    res.writeHead(302, { Location: '/login.html' })
    return res.end()
  }
  const abs = path.join(WEB_DIR, rel)
  if (path.relative(WEB_DIR, abs).split(path.sep).includes('..') || path.isAbsolute(path.relative(WEB_DIR, abs))) { res.writeHead(403); return res.end('forbidden') }
  fs.readFile(abs, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found') }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    })
    res.end(data)
  })
}

function readBody (req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { req.destroy(); return resolve(null) }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { resolve({ __raw: raw }) }
    })
    req.on('error', () => resolve(null))
  })
}

function json (res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

let probing = false
let lastPsProbe = 0       // 上次用 PowerShell 查进程的时间（限流，避免定时弹黑窗）
let lastKnownPid = 0      // 上次确认过的 QQ 主进程 pid
const PS_PROBE_GAP = 30000
async function probe () {
  if (probing) return
  probing = true
  try {
    /* 多账号：管道名是唯一可信来源 —— 每个注入成功的 QQ 进程都有自己的
       frishluna.<pid>.evt/.cmd。先全部接上，再处理「有进程但没管道 = 还没注入」。 */
    const pipePids = qq.pidsFromPipes()
    pool.scan()
    for (const p of pipePids) pool.ensure(p)

    /* 只给当前账号定时要运行态（其它账号不需要 UI 刷新，少发一条是一条） */
    if (bridge.connected) bridge.send({ cmd: 'state' })

    /* 没有管道的 QQ 主进程：限流 30 秒用 PowerShell 看一次，可信才自动注入 */
    let stale = []
    if (Date.now() - lastPsProbe >= PS_PROBE_GAP) {
      lastPsProbe = Date.now()
      const mains = await qq.listMainPids()
      stale = mains.filter((p) => !pipePids.includes(p))
      lastKnownPid = mains.length ? mains[mains.length - 1] : 0
      if (stale.length && load().autoInject) {
        for (const p of stale) {
          bus.warn('qq', `QQ 已启动（PID: ${p}），正在自动连接`)
          await qq.inject(p, 'auto')
          pool.ensure(p)
        }
      }
    }

    const pipes = pipePids.map((p) => qq.pipesFor(p)).flat()
    qq.setProbe({ running: !!(pipePids.length || stale.length), pid: pipePids[pipePids.length - 1] || 0, pids: pipePids, pipes, at: Date.now() })

    if (!pool.list().length) {
      runtime.env = null
      runtime.hb = null
    }
    bus.broadcast('state', getState())
  } catch (e) {
    bus.debug('probe', e.message)
  } finally {
    probing = false
  }
}

let ACTUAL_PORT = 5701
/* 群号下拉的缓存：群列表变动很慢，60 秒内不重复问内核 */
const groupsCache = { at: 0, items: [] }
/* 登录失败计数：连错 5 次锁 30 秒 */
let loginFails = 0
let loginLockUntil = 0

function createServer () {
  const handle = async (req, res) => {
    const url = req.url || '/'
    const p = url.split('?')[0]
    const method = req.method || 'GET'

    // 只允许本机
    const remote = req.socket.remoteAddress || ''
    const localOk = /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(remote)
    if (!localOk) { res.writeHead(403); return res.end('local only') }

    // 鉴权：除 /api/auth/* 外全部 API 需要访问令牌
    if (p.startsWith('/api/') && !p.startsWith('/api/auth/')) {
      /* /api/stream 例外：EventSource 带不了授权头，允许用一次性的短时票据换连接 */
      let ok = false
      if (p === '/api/stream') {
        let ticket = ''
        try { ticket = new URL(url, 'http://127.0.0.1').searchParams.get('ticket') || '' } catch {}
        ok = ticket ? auth.consumeStreamTicket(ticket) : auth.authed(req, url)
      } else {
        ok = auth.authed(req, url)
      }
      if (!ok) return json(res, 401, { ok: false, error: 'unauthorized' })
      /* 首次运行还没设置令牌：除了 auth 接口，一律挡住，逼回设置流程 */
      if (auth.isBootstrap()) return json(res, 428, { ok: false, error: 'setup-required' })
    }

    // 访问令牌
    if (p === '/api/auth/status' && method === 'GET') {
      return json(res, 200, {
        required: true,
        authed: auth.authed(req, url),
        bootstrap: auth.isBootstrap()
      })
    }
    if (p === '/api/auth/login' && method === 'POST') {
      /* 连错 5 次锁 30 秒：本机也有别的进程，挡一下暴力猜令牌 */
      const now = Date.now()
      if (now < loginLockUntil) {
        return json(res, 429, { ok: false, msg: `尝试太频繁，${Math.ceil((loginLockUntil - now) / 1000)} 秒后再试` })
      }
      const body = await readBody(req)
      const r = auth.login(body && body.token)
      if (!r.ok) {
        loginFails += 1
        if (loginFails >= 5) { loginLockUntil = Date.now() + 30 * 1000; loginFails = 0 }
        bus.warn('auth', '令牌验证失败（来自浏览器）')
        return json(res, 401, r)
      }
      loginFails = 0
      if (r.setupRequired) {
        bus.ok('auth', '初始令牌验证通过，进入令牌设置')
        return json(res, 200, r)
      }
      bus.ok('auth', '面板解锁成功')
      return json(res, 200, r)
    }
    if (p === '/api/auth/setup' && method === 'POST') {
      const body = await readBody(req)
      const r = auth.setup(body && body.ticket, body && body.token)
      if (!r.ok) return json(res, 400, r)
      bus.ok('auth', '访问令牌已设置（只存盐+哈希，不回显）')
      return json(res, 200, { ok: true, token: r.token, strength: r.strength })
    }
    if (p === '/api/stream/ticket' && method === 'POST') {
      /* 换一次性票据：30 秒有效、只能用一次，EventSource 的 URL 里就不必写真令牌 */
      return json(res, 200, { ok: true, ticket: auth.issueStreamTicket() })
    }

    if (p === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })
      res.write(': connected\n\n')
      bus.addClient(res)
      res.write(`event: state\ndata: ${JSON.stringify(getState())}\n\n`)
      for (const rec of bus.recent(150)) res.write(`event: log\ndata: ${JSON.stringify(rec)}\n\n`)
      req.on('close', () => bus.removeClient(res))
      return
    }

    if (p === '/api/state' && method === 'GET') return json(res, 200, getState())
    if (p === '/api/logs' && method === 'GET') {
      const n = Number(new URL(url, 'http://x').searchParams.get('n')) || 300
      return json(res, 200, bus.recent(Math.min(2000, n)))
    }
    if (p === '/api/logs/clear' && method === 'POST') {
      await readBody(req)
      bus.clear()
      return json(res, 200, { ok: true, msg: '日志已清空' })
    }
    if (p === '/api/commands' && method === 'GET') {
      /* 子命令已移除：前缀只产出状态卡 */
      return json(res, 200, { prefix: load().cmdPrefix, commands: [], note: '只回状态卡，无子命令' })
    }

    if (p === '/api/cmd' && method === 'POST') {
      const body = await readBody(req)
      const text = body && (body.text || body.cmd)
      if (!text) return json(res, 400, { ok: false, text: '缺少 text' })
      const r = await execute(text, { source: 'web' })
      if (r.ok) bus.log('ok', 'cmd', `› ${text}\n${r.text}`.slice(0, 4000))
      return json(res, 200, r)
    }

    if (p === '/api/eval' && method === 'POST') {
      const body = await readBody(req)
      if (!body || !body.js) return json(res, 400, { ok: false, text: '缺少 js' })
      if (!bridge.connected) return json(res, 200, { ok: false, text: 'QQ 未连接：请检查 QQ 是否正常运行' })
      bridge.send({ cmd: 'eval', js: String(body.js) })
      return json(res, 200, { ok: true, text: '已下发指令' })
    }

    /* 让 payload 重新 eval bridge.js / ops.js / inbound.js（改完 payload 不用重启 QQ） */
    if (p === '/api/payload/reload' && method === 'POST') {
      await readBody(req)
      if (!bridge.connected) return json(res, 200, { ok: false, msg: '未连接：QQ 没有运行，或还没有连接上' })
      const sent = bridge.send({ cmd: 'reload' })
      bus.info('payload', '已请求重新连接 QQ')
      return json(res, 200, { ok: sent, msg: sent ? '已请求重载，结果见控制台日志' : '连接不可用，请稍后重试' })
    }

    if (p === '/api/payload/ping' && method === 'POST') {
      await readBody(req)
      if (!bridge.connected) return json(res, 200, { ok: false, msg: 'QQ 未连接：请检查 QQ 是否正常运行' })
      const sent = bridge.send({ cmd: 'ping' })
      return json(res, 200, { ok: sent, msg: sent ? '已发送 ping，往返见日志' : '向 QQ 发送数据失败' })
    }

    /* 群号下拉：结构化群列表（内核 + 本机学到的群名） */
    if (p === '/api/groups' && method === 'GET') {
      const force = /[?&]force=1/.test(url)
      const stale = Date.now() - groupsCache.at > 60000
      let remote = groupsCache.items
      let note = ''

      if (force || !remote.length || stale) {
        if (!bridge.connected) {
          note = '消息服务未连接：请确认 QQ 是否已打开并登录'
        } else {
          const r = await kernel.call('get_group_directory', {}, 20000)
          if (r.ok) {
            try {
              const l = JSON.parse(r.ret)
              if (Array.isArray(l)) {
                remote = l
                groupsCache.items = l
                groupsCache.at = Date.now()
              }
            } catch { note = '群列表格式异常' }
          } else {
            note = r.err || '取群列表失败'
          }
        }
      }

      /* 内核的群列表经常是空的（这个 session 没有群缓存），
         所以再用「从真实消息里学到的群名」补齐 */
      const list = groups.merge(remote)
      if (!list.length && !note) note = '还没有群可显示：等群里来一条消息，或直接填群号'
      return json(res, 200, { ok: true, groups: list, count: list.length, msg: note })
    }

    /* 实验台：发消息 */
    if (p === '/api/lab/send' && method === 'POST') {
      const body = await readBody(req)
      const text = String((body && body.text) || '').trim()
      /* kind 只认 group / private：拼错一个字母就会把本该进群的消息发到某个 QQ 号上，这里显式拒绝 */
      const kind = String((body && body.kind) || '')
      const id = String((body && body.id) || '').trim()
      if (kind !== 'group' && kind !== 'private') {
        return json(res, 400, { ok: false, msg: 'type 必须是 group 或 private' })
      }
      if (!text) return json(res, 400, { ok: false, msg: '消息内容为空' })
      if (!id) return json(res, 400, { ok: false, msg: kind === 'group' ? '缺少群号' : '缺少好友 QQ 号' })

      const where = `${kind === 'group' ? '群' : '好友'} ${id}`
      if (!bridge.connected) {
        bus.warn('lab', `发送失败：尚未连接到 QQ（目标 ${where}）`)
        return json(res, 200, { ok: false, msg: '服务未就绪：QQ 未运行或尚未连接' })
      }
      /* sendOp 下发即回的 ok 只代表「管道写入成功」，不代表消息发出；
         这里和 /api/lab/invoke 一样直接 await 真实结果。 */
      const t0 = Date.now()
      const r = await lab.run('send', { type: kind, id, text: text.slice(0, 3000) })
      const ms = Date.now() - t0
      const lines = human.fmtResult('send', r)
      bus.log(r.ok ? 'ok' : 'warn', 'lab',
        `→ ${where}: ${text.slice(0, 120)} ${r.ok ? '成功' : '失败'}（${ms}ms）`)
      return json(res, 200, {
        ok: !!r.ok,
        msg: r.msg || (r.ok ? '已发送' : '发送失败'),
        data: r.data,
        lines,
        ms
      })
    }

    /* 1C 封送层：C 侧 kop 直调（rva 传签名，地址由 C 侧每轮现算） */
    if (p === '/api/marshal/op' && method === 'POST') {
      const body = await readBody(req)
      const opName = String((body && body.op) || '').trim()
      if (!opName) return json(res, 400, { ok: false, msg: '缺少 op' })
      const t0 = Date.now()
      const ev = await marshal.op(body, Number(body.timeoutMs) || 20000)
      return json(res, 200, { ok: ev.evt === 'kop-ok', ms: Date.now() - t0, reply: ev })
    }

    if (p === '/api/marshal/status' && method === 'GET') {
      return json(res, 200, { ok: true, ...marshal.status(), bridge: bridge.status() })
    }

    /* 持久化：库状态 / 历史消息 */
    if (p === '/api/store/status' && method === 'GET') {
      return json(res, 200, { ok: true, ...store.status() })
    }
    if ((p === '/api/messages' || p === '/api/messages/history') && method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams
      const sel = {
        account: q.get('account') || '',
        peer: q.get('peer') || '',
        chatType: Number(q.get('chat_type')) || 0,
        q: q.get('q') || '',
        before: Number(q.get('before')) || 0,
        beforeId: Number(q.get('before_id')) || 0
      }
      const list = store.queryMessages({ ...sel, limit: Number(q.get('limit')) || 50 })
      const total = typeof store.countMessages === 'function' ? store.countMessages({ ...sel, before: 0, beforeId: 0 }) : list.length
      return json(res, 200, { ok: true, count: list.length, total, list })
    }
    if (p === '/api/messages/peers' && method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams
      return json(res, 200, { ok: true, list: store.recentPeers(Number(q.get('limit')) || 30) })
    }
    /* 事件流水：Notice / Request / Meta 都落在这张表里。
       kinds 默认只给通知/申请/系统消息 —— 普通消息在「消息记录」页看 */
    if (p === '/api/events' && method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams
      const kindsRaw = q.get('kinds')
      const kinds = kindsRaw ? kindsRaw.split(',').map((s) => s.trim()).filter(Boolean) : ['notice', 'request', 'sysmsg']
      const list = store.queryEvents({
        type: q.get('type') || '',
        kinds,
        account: q.get('account') || '',
        limit: Number(q.get('limit')) || 100,
        before: Number(q.get('before')) || 0,
        beforeId: Number(q.get('before_id')) || 0
      })
      const types = typeof store.eventTypes === 'function' ? store.eventTypes() : []
      return json(res, 200, { ok: true, count: list.length, list, types })
    }

    /* 多账号：列账号 / 切账号。一个 QQ 进程 = 一个账号，各自独立的管道、身份、uid 映射与发送出口。 */
    if (p === '/api/accounts' && method === 'GET') {
      return json(res, 200, { ok: true, list: pool.list(), active: pool.currentJson() })
    }
    if (p === '/api/accounts/select' && method === 'POST') {
      const b = await readBody(req)
      const key = (b && (b.key ?? b.uin ?? b.pid)) ?? ''
      const r = pool.select(key)
      if (r.ok) bus.ok('account', `切换账号：${r.account.uin || r.account.pid}`)
      return json(res, 200, r)
    }

    /* 实验台：通用功能（戳一戳 / 撤回 / 群管理 / 查询…）。直接 await lab.run 拿
       {ok,msg,list,data}，再经 humanize 压成行数组一起回给面板。 */
    if (p === '/api/lab/invoke' && method === 'POST') {
      const body = await readBody(req)
      const op = String((body && body.op) || '').trim()
      const args = (body && body.args && typeof body.args === 'object') ? body.args : {}
      if (!op) return json(res, 400, { ok: false, msg: '缺少 op' })
      if (!lab.has(op)) return json(res, 400, { ok: false, msg: `实验台还没有 ${op} 这一项` })

      /* 多账号：带上 account（uin 或 pid）就只把这一次调用发给那个账号，
         不动面板上的「当前账号」—— 切账号有专门的接口。 */
      const wantAcct = body && body.account
      if (wantAcct && !pool.byKey(wantAcct)) {
        return json(res, 200, { ok: false, msg: `没有这个账号：${wantAcct}` })
      }

      const liveAcct = wantAcct ? pool.byKey(wantAcct) : pool.current()
      if (!liveAcct || !liveAcct.bridge.connected) {
        bus.warn('lab', `${human.opLabel(op)} 失败：后端未就绪`)
        return json(res, 200, { ok: false, msg: '服务未就绪：QQ 未运行或尚未连接' })
      }

      const brief = human.fmtArgs(op, args)
      const t0 = Date.now()
      let r
      try {
        r = await lab.run(op, args, { account: wantAcct || null })
      } catch (e) {
        r = { ok: false, msg: String((e && e.message) || e) }
      }
      const ms = Date.now() - t0
      const lines = human.fmtResult(op, r)
      bus.log(r.ok ? 'ok' : 'warn', 'lab',
        `${human.opLabel(op)}${brief ? ' · ' + brief : ''} ${r.ok ? '成功' : '失败'}（${ms}ms）：${lines[0] || ''}`)
      return json(res, 200, {
        ok: !!r.ok,
        msg: r.msg || (r.ok ? '完成' : '失败'),
        list: r.list,
        data: r.data,
        lines,
        ms
      })
    }

    /* 好友列表（实验台「好友」下拉） */
    if (p === '/api/friends' && method === 'GET') {
      const r = await lab.run('friendList', {})
      const list = (r.list || []).map((f) => ({
        id: f.user_id || f.uid,
        qq: f.user_id || '',
        uid: f.uid || '',
        name: f.remark || f.nickname || ''
      }))
      if (!r.ok && !list.length) bus.debug('lab', '好友列表取不到：' + (r.msg || ''))
      return json(res, 200, { ok: !!r.ok, friends: list, count: list.length, msg: r.ok ? '' : (r.msg || '') })
    }

    /* 群成员（实验台「成员」下拉，选人填 uid） */
    if (p === '/api/lab/members' && method === 'GET') {
      const q = new URL(req.url, 'http://x').searchParams
      const gid = String(q.get('id') || '').trim()
      if (!gid) return json(res, 200, { ok: false, members: [], msg: '先填群号' })
      const r = await lab.run('groupMembers', { id: gid })
      const list = (r.list || []).map((m) => ({
        id: m.uid,
        uid: m.uid,
        qq: m.qq || '',
        name: m.qq ? 'QQ ' + m.qq : ''
      }))
      return json(res, 200, { ok: !!r.ok, members: list, count: list.length, msg: r.ok ? '' : (r.msg || '') })
    }

    /* 调试：内部状态全量导出 */
    if (p === '/api/debug/dump' && method === 'GET') {
      return json(res, 200, {
        version: VERSION,
        now: Date.now(),
        bridge: bridge.status(),
        bridgePaths: bridge.pid ? { evt: bridge.evtPath, cmd: bridge.cmdPath } : null,
        runtime: {
          env: runtime.env,
          hb: runtime.hb,
          state: runtime.state,
          lastEval: runtime.lastEval
        },
        qq: qq.getProbe(),
        kernel: kernel.status(),
        process: {
          pid: process.pid,
          node: process.versions.node,
          platform: process.platform,
          uptime: process.uptime(),
          memory: process.memoryUsage().rss
        },
        config: publicConfig(load())
      })
    }

    /* 仅本机：构造一条入站消息，真实走一遍 #fl 判定与回复（不经过 OneBot 事件） */
    if (p === '/api/debug/inbound' && method === 'POST') {
      const ra = String(req.socket.remoteAddress || '')
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ra)) {
        return json(res, 403, { ok: false, msg: '只允许本机调用' })
      }
      const body = await readBody(req)
      const gid = String((body && body.group) || '')
      const uin = String((body && body.uin) || '10000')
      await onInbound({
        text: String((body && body.text) || ''),
        uin,
        senderUid: uin,
        chat: gid ? { type: 'group', id: gid } : { type: 'private', id: uin }
      })
      return json(res, 200, { ok: true, msg: '已按入站消息处理' })
    }

    if (p.startsWith('/api/qq/') && method === 'POST') {
      const action = p.slice('/api/qq/'.length)
      await readBody(req)
      if (action === 'start') return json(res, 200, await qq.launch())
      if (action === 'stop') return json(res, 200, await qq.kill())
      if (action === 'restart') return json(res, 200, await qq.restart())
      if (action === 'inject') {
        const pid = await qq.mainPid()
        if (!pid) return json(res, 200, { ok: false, msg: 'QQ 没在跑' })
        return json(res, 200, await qq.inject(pid, 'manual'))
      }
      return json(res, 404, { ok: false, msg: 'unknown action' })
    }

    if (p === '/api/config') {
      if (method === 'GET') {
        return json(res, 200, publicConfig(load()))
      }
      if (method === 'POST') {
        const body = await readBody(req)
        if (!body) return json(res, 400, { ok: false })
        const patch = {}
        for (const k of ['port', 'qqExe', 'autoStartQQ', 'autoInject', 'cmdPrefix', 'blockedGroups', 'theme', 'host',
          'obServerPort', 'obServerToken', 'obServerReverse', 'obServerPost', 'obBindHost', 'obNetwork', 'obEventFormat', 'messageSentEcho', 'pluginsMarketUrl', 'proxyMode', 'httpProxy']) {
          if (k in body) patch[k] = body[k]
        }
        if ('proxyMode' in patch) {
          const pm = String(patch.proxyMode || '').trim()
          if (!['system', 'none', 'custom'].includes(pm)) return json(res, 400, { ok: false, message: '代理模式不合法' })
          patch.proxyMode = pm
        }
        if ('httpProxy' in patch) {
          const px = String(patch.httpProxy || '').trim()
          if (px && !/^http:\/\/[^\s/]+(?::\d+)?\/?$/.test(px)) return json(res, 400, { ok: false, message: '代理地址不合法（形如 http://127.0.0.1:7897）' })
          patch.httpProxy = px
        }
        if ('obBindHost' in patch) {
          /* 只收 0.0.0.0 / 回环 / 点分四段地址：填错会让监听起不来，报错要说清是哪一项 */
          const h = String(patch.obBindHost || '').trim()
          const okHost = h === '0.0.0.0' || h === '::' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h === 'localhost'
          if (!okHost) return json(res, 400, { ok: false, message: '监听地址不合法（填 127.0.0.1 或 0.0.0.0）' })
          patch.obBindHost = h
        }
        if ('obServerToken' in patch) patch.obServerToken = String(patch.obServerToken || '').trim()
        if ('obServerReverse' in patch) {
          patch.obServerReverse = (Array.isArray(patch.obServerReverse) ? patch.obServerReverse : String(patch.obServerReverse || '').split(/[\r\n,]+/))
            .map((u) => String(u).trim())
            .filter((u) => /^wss?:\/\//.test(u.split(/\s+/)[0]))
        }
        if ('obServerPost' in patch) {
          patch.obServerPost = (Array.isArray(patch.obServerPost) ? patch.obServerPost : String(patch.obServerPost || '').split(/[\r\n,]+/))
            .map((u) => String(u).trim())
            .filter((u) => /^https?:\/\//.test(u.split(/\s+/)[0]))
        }
        if ('obNetwork' in patch) {
          const n = patch.obNetwork && typeof patch.obNetwork === 'object' ? patch.obNetwork : {}
          const norm = (list, kind) => (Array.isArray(list) ? list : []).map((e) => {
            const o = e && typeof e === 'object' ? e : {}
            const fmt = String(o.format || '').trim().toLowerCase()
            const out = { name: String(o.name || '').slice(0, 40), token: String(o.token || '').trim(), format: ['v11', 'v12', 'both'].includes(fmt) ? fmt : '', enable: o.enable !== false }
            if (kind === 'server') { out.port = Number(o.port) || 0; if (!(out.port > 0 && out.port < 65536)) return null }
            else { out.url = String(o.url || '').trim(); if (!/^(wss?|https?):\/\//.test(out.url)) return null }
            return out
          }).filter(Boolean)
          patch.obNetwork = {
            httpServers: norm(n.httpServers, 'server'),
            wsServers: norm(n.wsServers, 'server'),
            wsClients: norm(n.wsClients, 'client'),
            httpClients: norm(n.httpClients, 'client')
          }
        }
        const next = save(patch)
        if ('blockedGroups' in patch) kernel.setBlockedGroups(next.blockedGroups)
        bus.ok('config', '配置已保存')
        /* 协议端相关改动热应用，外部客户端（AstrBot 等）不用等面板重启。
           注意：热更新失败时配置确实已落盘，所以要报 ok:true + warn，不能假装没发生。 */
        let obWarn = ''
        if ('obServerPort' in patch || 'obServerToken' in patch || 'obServerReverse' in patch || 'obServerPost' in patch || 'obBindHost' in patch || 'obNetwork' in patch || 'obEventFormat' in patch || 'messageSentEcho' in patch) {
          try {
            await obServer.applyConfig({ httpPort: next.obServerPort, token: next.obServerToken, reverseUrls: next.obServerReverse, postUrls: next.obServerPost, bindHost: next.obBindHost || '127.0.0.1', network: next.obNetwork, eventFormat: next.obEventFormat, messageSentEcho: next.messageSentEcho !== false })
          } catch (e) {
            obWarn = String((e && e.message) || e)
            bus.warn('onebot', '对接服务重载失败: ' + obWarn)
          }
        }
        return json(res, 200, {
          ok: true,
          config: publicConfig(next),
          restartNeeded: patch.port && Number(patch.port) !== ACTUAL_PORT,
          warn: !!obWarn,
          msg: obWarn
            ? '配置已保存，但对接服务重新加载失败（重启面板后生效）：' + obWarn
            : '配置已保存'
        })
      }
    }


    // ---------- 插件 ----------
    // ---------- 更新检测 ----------
    if (p === '/api/update/check' && method === 'GET') {
      return json(res, 200, await checkUpdate())
    }

    if (p === '/api/plugins' && method === 'GET') {
      return json(res, 200, { ok: true, plugins: plugins.list() })
    }
    if (p === '/api/plugins/webui' && method === 'GET') {
      return json(res, 200, { ok: true, plugins: plugins.webuiAssets() })
    }
    if (p === '/api/plugins/rescan' && method === 'POST') {
      await readBody(req)
      return json(res, 200, { ok: true, plugins: await plugins.rescan() })
    }
    if (p === '/api/plugins/store/index' && method === 'GET') {
      const force = new URL(url, 'http://x').searchParams.get('force') === '1'
      const r = await plugins.fetchIndex(force)
      if (!r.ok) return json(res, 502, r)
      return json(res, 200, { ok: true, source: r.source, plugins: r.data.plugins, updated: r.data.updated || '' })
    }
    if (p === '/api/plugins/store/install' && method === 'POST') {
      const body = await readBody(req)
      const r = await plugins.installFromMarket(body && body.id)
      return json(res, r.ok ? 200 : 400, r)
    }
    if (p.startsWith('/api/plugins/ext/')) {
      const body = method === 'POST' || method === 'PUT' ? await readBody(req) : {}
      const r = await plugins.handleExt(req, res, p, body)
      return json(res, r.code || 200, r.body)
    }
    if (p.startsWith('/api/plugins/')) {
      const m = /^\/api\/plugins\/([^/]+)(?:\/(enable|disable|reload|uninstall|config))?$/.exec(p)
      if (m) {
        let id
        try { id = decodeURIComponent(m[1]) } catch { return json(res, 400, { ok: false, error: '插件 ID 编码不合法' }) }
        const act = m[2] || ''
        if (act === 'config' && method === 'GET') {
          const item = plugins.list().find((x) => x.id === id)
          if (!item) return json(res, 404, { ok: false, error: '插件不存在' })
          return json(res, 200, { ok: true, schema: item.schema, config: item.config })
        }
        if (act === 'config' && method === 'POST') {
          const body = await readBody(req)
          try {
            const cfgNow = await plugins.savePluginConfig(id, body || {})
            bus.ok('plugin', `已保存插件 ${id} 的配置`)
            return json(res, 200, { ok: true, config: cfgNow })
          } catch (e) { return json(res, 400, { ok: false, error: e.message }) }
        }
        if (method === 'POST' && ['enable', 'disable', 'reload', 'uninstall'].includes(act)) {
          await readBody(req)
          try {
            const fn = { enable: plugins.enable, disable: plugins.disable, reload: plugins.reload, uninstall: plugins.uninstall }[act]
            const list = await fn(id)
            return json(res, 200, { ok: true, plugins: list })
          } catch (e) { return json(res, 400, { ok: false, error: e.message }) }
        }
      }
    }

    if (plugins.serveAsset(res, p)) return
    serveStatic(req, res, p)
  }
  /* 畸形 URL / 解码异常只回 500，不让整个请求悬着变成 unhandledRejection */
  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { bus.error('http', '请求处理异常：' + (e && e.stack ? e.stack : e)) } catch {}
      try {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        if (!res.writableEnded) res.end('internal error')
      } catch {}
    })
  })
}

function openBrowser (url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
  } catch {}
}

const LOG_FILE = path.join(DATA_DIR, 'panel.log')

/* 日志文件里一律不留完整令牌：控制台（横幅）可以有，落盘的必须是掩码。
   三道网：① 本进程发出过的明文精确替换（最可靠）
          ② 旧版 fl_ 前缀 / 符号串 / 16 位大小写混合串（历史日志残留）
          ③ token= / Bearer 后面的 8 位新令牌（长度变短后不能再用"16 位"启发式） */
const LEGACY_TOKEN_RE = /(fl_[0-9a-f]{16,}|(?=[a-z0-9?!*^]{16}(?![a-z0-9?!*^]))(?=[a-z0-9]*[?!*^])[a-z0-9?!*^]{16})/g
const MIXED_TOKEN_RE = /\b(?=[A-Za-z0-9]{16}\b)(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{16}\b/g
/* 8 位太短，不能在全日志里做启发式（payload1 / QQNT9.9 都会中招），
   只认「紧跟在 token= 或 Bearer 空格后面」这一种上下文 */
const SHORT_TOKEN_RE = /((?:token=|x-fl-token:\s*|Bearer\s+))([A-Za-z0-9!@#$%^&*()\-_+=\[\]{};:,.?/~]{6,64})/gi

function maskTokens (s) {
  let out = String(s)
  /* 没有可查的「当前令牌」：只把本进程刚发出过的明文（初始/设置/重置）替换掉，
     其余靠下面两条正则兜。 */
  /* 8 位的令牌如果也留首尾各 4 位，等于把整串印出来；按长度自适应只留 2+2 */
  for (const cur of auth.secrets()) {
    const keep = cur.length > 20 ? 4 : 2
    out = out.split(cur).join(`${cur.slice(0, keep)}…${cur.slice(-keep)}`)
  }
  return out
    .replace(LEGACY_TOKEN_RE, (m) => `${m.slice(0, 4)}…${m.slice(-4)}`)
    .replace(MIXED_TOKEN_RE, (m) => `${m.slice(0, 4)}…${m.slice(-4)}`)
    .replace(SHORT_TOKEN_RE, (m, pre, tok) => `${pre}${tok.slice(0, 2)}…${tok.slice(-2)}`)
}

/** 历史日志里已经落过盘的完整令牌，启动时统一改成掩码 */
function scrubLogTokens (file) {
  try {
    if (!fs.existsSync(file)) return false
    const raw = fs.readFileSync(file, 'utf8')
    const masked = maskTokens(raw)
    if (masked === raw) return false
    fs.writeFileSync(file, masked, 'utf8')
    return true
  } catch { return false }
}

function installTee () {
  try {
    // 单个日志超过 4MB 就轮转一份，避免无限长大
    try {
      if (fs.statSync(LOG_FILE).size > 4 * 1024 * 1024) {
        try { fs.unlinkSync(path.join(DATA_DIR, 'panel.1.log')) } catch {}
        fs.renameSync(LOG_FILE, path.join(DATA_DIR, 'panel.1.log'))
      }
    } catch {}
    for (const f of [LOG_FILE, path.join(DATA_DIR, 'panel.1.log')]) {
      if (scrubLogTokens(f)) console.log(`  已把 ${path.basename(f)} 里的完整令牌改成掩码`)
    }
    const stream = fs.createWriteStream(LOG_FILE, { flags: 'a' })
    const wrap = (orig) => (...args) => {
      const line = args.map((a) => (typeof a === 'string' ? a : util.inspect(a))).join(' ')
      try { stream.write(maskTokens(line) + '\n') } catch {}
      orig(line)
    }
    console.log = wrap(console.log.bind(console))
    console.error = wrap(console.error.bind(console))
  } catch {}
}

function printBanner (url, cfg, boot) {
  const bar = '─'.repeat(60)
  /* 只有「本次启动刚生成初始令牌」才有明文可印。已设置过的令牌只存了盐+哈希，
     任何情况下都取不回来 —— 这是有意的，代价就是忘了只能重置。 */
  const onTty = !!process.stdout.isTTY
  const shown = boot
    ? (onTty ? boot : '已生成（输出被重定向，无法打印）')
    : '已设置（仅存盐+哈希，不可回显）'
  const out = [
    '',
    `  ${bar}`,
    `   FrishLuna v${VERSION}   ·   ${new Date().toLocaleString('zh-CN')}`,
    `  ${bar}`,
    `   面板    ${url}`,
    `   令牌    ${shown}`,
    `   日志    ${LOG_FILE}`,
    `   配置    ${CFG_FILE}`,
    `   方式    原生 QQ 客户端`,
    `  ${bar}`,
    boot && onTty
      ? '   初始令牌只打印这一次：登录后立刻设置你自己的令牌，它即刻作废'
      : boot
        ? (process.platform === 'win32'
          ? '   初始令牌已生成但输出被重定向：双击 app/前台运行.cmd 重看一次'
          : '   初始令牌已生成但输出被重定向：用 app/start.sh 前台启动重看一次')
        : '   令牌不可回显：忘了就删掉 .env 里 FL_AUTH_* 那几行再重启，会重新生成初始令牌',
    ''
  ].join('\n')
  console.log(out)
}

async function main () {
  installTee()
  const cfg = load()

  const server = createServer()
  let port = cfg.port
  const maxPort = cfg.port + 20

  const tryListen = (p) => new Promise((resolve) => {
    const onErr = (e) => {
      server.removeListener('listening', onOk)
      resolve(e.code === 'EADDRINUSE' ? 'busy' : 'err')
    }
    const onOk = () => {
      server.removeListener('error', onErr)
      resolve('ok')
    }
    server.once('error', onErr)
    server.once('listening', onOk)
    server.listen(p, cfg.host)
  })

  let r = 'busy'
  while (port <= maxPort) {
    r = await tryListen(port)
    if (r === 'ok') break
    bus.warn('app', `端口 ${port} 被占用，试 ${port + 1}`)
    port++
  }
  if (r !== 'ok') {
    console.error('没有可用端口，退出')
    process.exit(1)
  }
  ACTUAL_PORT = port

  const url = `http://${cfg.host}:${port}`
  try { fs.writeFileSync(path.join(DATA_DIR, 'panel.pid'), String(process.pid), 'utf8') } catch {}
  /* 端口可能因为被占用而顺延（5701 被占就试 5702…）。把真实端口落盘，
     启动器 / 看门狗只认这个文件，避免「面板跑在 5702，探 5701 说没起来」这种误判。 */
  try { fs.writeFileSync(path.join(DATA_DIR, 'panel.port'), String(port), 'utf8') } catch {}

  auth.ensureStore()
  printBanner(url, cfg, auth.bootPlain())

  bus.ok('app', `面板已启动 ${url}`)
  bus.info('app', '访问令牌 已设置（仅存盐+哈希，不可回显）')
  bus.info('app', '运行方式 原生 QQ 客户端')

  setInterval(() => bus.heartbeat(), 15000)
  setInterval(probe, 5000)

  /* 持久化：启动时报一次库状态，之后每小时裁一次旧数据 */
  {
    const st = store.status()
    if (st.ok) bus.ok('store', `本地数据库就绪：已缓存 ${st.counts.messages} 条消息`)
    else bus.warn('store', '本地存储不可用（仍可正常收发，但不会保存记录）：' + (st.msg || '未知'))
    store.prune()
    setInterval(() => store.prune(), 3600000).unref?.()
  }

  probe()
  /* selfId 认主轮询：内核 uin 没探到之前定时试一次（探到就自动停）。
     间隔从 5 秒放宽到 30 秒：旁挂 session 永远拿不到 selfId，5 秒一次等于
     每 5 秒往 payload 灌一次 selfInfo（一整套内核调用），会把 QQ 主进程的
     空闲 CPU 顶到 40%，进而拖垮 UI 输入转发。30 秒对「登录后认主」够用。 */
  setInterval(() => { if (!kernel.getSelfId()) kernel.probe().catch(() => {}) }, 30000)

  // 内置 OneBot v11 协议端：内核事件 → HTTP/WS 推送
  kernel.setBlockedGroups(cfg.blockedGroups)
  try {
    const ob = await obServer.start({
      httpPort: cfg.obServerPort || 5760,
      token: cfg.obServerToken || '',
      reverseUrls: Array.isArray(cfg.obServerReverse) ? cfg.obServerReverse : [],
      postUrls: Array.isArray(cfg.obServerPost) ? cfg.obServerPost : [],
      bindHost: cfg.obBindHost || '127.0.0.1',
      network: cfg.obNetwork,
      eventFormat: cfg.obEventFormat,
      messageSentEcho: cfg.messageSentEcho !== false
    })
    bus.ok('onebot', '机器人对接服务已就绪（网络连接按下方矩阵逐个开启）' + (cfg.obServerToken ? '' : '（未设统一令牌，仅回环）'))
    pushHook.announce()
  } catch (e) {
    bus.warn('onebot', '机器人对接服务启动失败: ' + (e && e.message ? e.message : e))
  }

  /* 面板 SSE 的消息流改挂内核：入站命令链路已由 payload 的 msg 事件直调
     onInbound，这里只负责把同一批事件推给前端，绝不重复执行命令。 */
  kernel.events.on('message', (row) => bus.broadcast('qqmsg', row))
  kernel.events.on('notice', (ev) => bus.broadcast('qqnotice', ev))

  try { await plugins.init() } catch (e) { bus.warn('plugin', '插件系统初始化失败: ' + ((e && e.message) || e)) }

  if (cfg.autoStartQQ) {
    const pid = await qq.mainPid()
    const injected = pid && qq.pipesFor(pid).length >= 2
    if (!pid) {
      bus.info('app', '自动启动 QQ…')
      qq.launch()
    } else if (injected) {
      bus.info('app', 'QQ 已在运行并已连接')
    }
    // QQ 在跑但没注入的情况交给 probe 的 autoInject，避免双份注入
  }

  if (!process.env.FL_NO_OPEN) openBrowser(url)

  const shutdown = () => {
    bus.warn('app', '收到退出信号，关闭面板')
    try { for (const a of pool.list()) pool.detachPid(a.pid) } catch {}
    /* 端口文件先撤，免得启动器以为面板还活着 */
    try { fs.unlinkSync(path.join(DATA_DIR, 'panel.port')) } catch {}
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 800)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

/* 进程被意外带走时（未捕获异常 / 未处理的 Promise），先把堆栈写进日志再退，
   否则日志里只剩「突然没下文」，看门狗再拉起也查不出原因。 */
process.on('uncaughtException', (e) => {
  try { bus.error('app', '未捕获异常：' + (e && e.stack ? e.stack : e)) } catch { console.error(e) }
  try { fs.unlinkSync(path.join(DATA_DIR, 'panel.port')) } catch {}
  setTimeout(() => process.exit(1), 120)
})
process.on('unhandledRejection', (e) => {
  try { bus.error('app', '未处理的 Promise 拒绝：' + (e && e.stack ? e.stack : e)) } catch { console.error(e) }
})

main().catch((e) => {
  console.error('启动失败:', e)
  process.exit(1)
})
