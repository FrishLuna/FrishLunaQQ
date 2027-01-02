#!/usr/bin/env node
/*
 * OneBot v12 适配层自检：只测纯函数（协议翻译 / 文件登记表），不连 QQ、不启服务。
 * 跑法：node tools/onebot12-selftest.mjs
 */
import * as ob12 from '../app/server/protocol/onebot12.js'
import * as filemap from '../app/server/filemap.js'

let pass = 0
let fail = 0
function ok (cond, name, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name} ${extra}`) }
}
function eq (got, want, name) {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  ok(a === b, name, a === b ? '' : `got=${a} want=${b}`)
}
function throws (fn, re, name) {
  try { fn(); ok(false, name, '没有抛错') } catch (e) { ok(re.test(String(e.message || e)), name, String(e.message || e)) }
}

console.log('[1] 格式协商')
{
  ok(ob12.resolveFormat('v12') === 'v12', 'resolveFormat v12')
  ok(ob12.resolveFormat(' V12 ') === 'v12', '大小写/空白归一')
  ok(ob12.resolveFormat('v11') === 'v11', 'resolveFormat v11')
  ok(ob12.resolveFormat('whatever') === '', '不认识的格式回空串')
  ok(ob12.resolveFormat(null) === '', 'null 回空串')

  ok(ob12.formatFromUrl('ws://127.0.0.1:5760/onebot/v12/') === 'v12', 'URL /onebot/v12/')
  ok(ob12.formatFromUrl('ws://127.0.0.1:5760/v12') === 'v12', 'URL /v12')
  ok(ob12.formatFromUrl('http://127.0.0.1:5760/?format=both') === 'both', 'URL ?format=both')
  ok(ob12.formatFromUrl('http://127.0.0.1:5760/') === '', 'URL 没声明回空串')
  ok(ob12.formatFromUrl('::::') === '', '非法 URL 不抛错')

  eq(ob12.splitFormatPath('/onebot/v12/send_message'), { format: 'v12', action: 'send_message' }, '剥 /onebot/v12/')
  eq(ob12.splitFormatPath('/v12/send_message'), { format: 'v12', action: 'send_message' }, '剥 /v12/')
  eq(ob12.splitFormatPath('/send_message'), { format: '', action: 'send_message' }, '无前缀原样')
  eq(ob12.splitFormatPath('/get_group_list/'), { format: '', action: 'get_group_list' }, '尾部斜杠')
  eq(ob12.splitFormatPath('/onebot/v11/'), { format: 'v11', action: '' }, '只有前缀')
}

console.log('[2] 事件方向 v11 → v12')
{
  const base = {
    post_type: 'message',
    message_type: 'group',
    self_id: 10001,
    time: 1767000000,
    message_id: 42,
    group_id: 20002,
    user_id: 30003,
    message: [
      { type: 'text', data: { text: 'hi ' } },
      { type: 'at', data: { qq: 30003 } },
      { type: 'at', data: { qq: 'all' } },
      { type: 'image', data: { file: 'https://x/y.png', url: 'https://x/y.png' } }
    ],
    raw_message: 'hi [CQ:at,qq=30003][CQ:at,qq=all][CQ:image,file=https://x/y.png]',
    sender: { user_id: 30003, nickname: 'nick', card: 'card' }
  }
  const e = ob12.toEvent(base)
  ok(e.type === 'message' && e.detail_type === 'group' && e.sub_type === '', '消息事件基本形状')
  eq(e.self, { platform: 'qq', user_id: '10001' }, '带 self 字段')
  ok(typeof e.time === 'number' && e.time === 1767000000, 'time 用平台时间')
  ok(typeof e.message_id === 'string' && e.message_id === '42', 'message_id 字符串化')
  ok(e.group_id === '20002' && e.user_id === '30003', 'ID 一律字符串')
  eq(e.message[1], { type: 'mention', data: { user_id: '30003' } }, 'at → mention')
  eq(e.message[2], { type: 'mention_all', data: {} }, 'at all → mention_all')
  ok(e.message[3].type === 'image' && e.message[3].data.file_id === 'https://x/y.png', 'image → file_id')
  ok(!/\[CQ:/.test(e.alt_message), 'alt_message 不含 CQ 码')
  ok(/@30003/.test(e.alt_message) && /\[图片\]/.test(e.alt_message), 'alt_message 人话占位')
  ok(e.sender && e.sender.nickname === 'nick', 'sender 作为扩展保留')

  const sent = ob12.toEvent({ ...base, post_type: 'message_sent' })
  ok(sent.type === 'message' && sent.qq_message_sent === true, 'message_sent 归到 message')

  const priv = ob12.toEvent({ ...base, message_type: 'private', group_id: undefined })
  ok(priv.detail_type === 'private' && priv.group_id === undefined, '私聊不带 group_id')

  const inc = ob12.toEvent({ post_type: 'notice', notice_type: 'group_increase', sub_type: 'approve', self_id: 1, time: 1767000000, group_id: 2, user_id: 3, operator_id: 4 })
  ok(inc.detail_type === 'group_member_increase' && inc.sub_type === 'join', 'group_increase → group_member_increase/join')
  ok(inc.operator_id === '4' && inc.type === 'notice', '通知带 operator_id')

  const dec = ob12.toEvent({ post_type: 'notice', notice_type: 'group_decrease', sub_type: 'kick', self_id: 1, time: 1, group_id: 2, user_id: 3 })
  ok(dec.detail_type === 'group_member_decrease' && dec.sub_type === 'kick', 'group_decrease → group_member_decrease/kick')

  const rec = ob12.toEvent({ post_type: 'notice', notice_type: 'group_recall', self_id: 1, time: 1, group_id: 2, user_id: 3, operator_id: 4, message_id: 99 })
  ok(rec.detail_type === 'group_message_delete' && rec.sub_type === 'recall' && rec.message_id === '99', '群撤回 → group_message_delete')

  const frec = ob12.toEvent({ post_type: 'notice', notice_type: 'friend_recall', self_id: 1, time: 1, user_id: 3, message_id: 7 })
  ok(frec.detail_type === 'private_message_delete', '私聊撤回 → private_message_delete')

  const fadd = ob12.toEvent({ post_type: 'notice', notice_type: 'friend_add', self_id: 1, time: 1, user_id: 3 })
  ok(fadd.detail_type === 'friend_increase', 'friend_add → friend_increase')

  const poke = ob12.toEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 1, time: 1, group_id: 2, user_id: 3, target_id: 4 })
  ok(poke.detail_type === 'qq.poke' && poke.target_id === '4', '戳一戳 → qq.poke')

  const ban = ob12.toEvent({ post_type: 'notice', notice_type: 'group_ban', sub_type: 'ban', self_id: 1, time: 1, group_id: 2, user_id: 3, operator_id: 4, duration: 600 })
  ok(ban.detail_type === 'qq.group_ban' && ban.duration === 600, '禁言 → qq.group_ban')

  const up = ob12.toEvent({ post_type: 'notice', notice_type: 'group_upload', self_id: 1, time: 1, group_id: 2, user_id: 3, file: { id: 'f1', name: 'a.txt', size: 10 } })
  ok(up.detail_type === 'qq.group_file_upload' && up.file_id === 'f1' && up.file.file_size === 10, '群文件上传')

  const hb = ob12.toEvent({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: 1, time: 1, interval: 30000 })
  ok(hb.type === 'meta' && hb.detail_type === 'heartbeat' && hb.interval === 30000, '心跳 → meta.heartbeat')
  ok(hb.self === undefined, '元事件不带 self')

  const conn = ob12.toEvent({ post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect', self_id: 1, time: 1 })
  ok(conn.detail_type === 'connect' && conn.version && conn.version.onebot_version === '12', 'lifecycle → meta.connect 带版本')

  ok(ob12.toEvent({ post_type: 'nope' }) === null, '不认识的事件回 null')
  ok(ob12.toEvent(null) === null, 'null 事件回 null')

  const ids = new Set()
  for (let i = 0; i < 500; i++) ids.add(ob12.toEvent({ ...base, message_id: i }).id)
  ok(ids.size === 500, '500 条事件 id 不重复')
}

console.log('[3] 消息段方向 v11 → v12')
{
  const msg = ob12.toEvent({
    post_type: 'message', message_type: 'private', self_id: 1, time: 1, message_id: 1, user_id: 2,
    message: [
      { type: 'record', data: { file: 'a.silk', file_uuid: 'uuid-1' } },
      { type: 'video', data: { file: 'b.mp4', file_id: 'v1' } },
      { type: 'file', data: { file_id: 'f1', name: 'x.zip' } },
      { type: 'json', data: { data: '{"a":1}' } },
      { type: 'face', data: { id: '14' } },
      { type: 'dice', data: {} }
    ]
  }).message
  eq(msg[0], { type: 'voice', data: { file_id: 'uuid-1' } }, 'record → voice')
  ok(msg[1].type === 'video' && msg[1].data.file_id === 'v1', 'video file_id')
  ok(msg[2].type === 'file' && msg[2].data.file_id === 'f1' && msg[2].data.file_name === 'x.zip', 'file 段')
  ok(msg[3].type === 'json', 'json 段')
  ok(msg[4].type === 'text' && /face/.test(msg[4].data.text), 'face 降级成文本占位')
  ok(msg[5].type === 'text', 'dice 降级成文本占位')
}

console.log('[4] 消息段方向 v12 → v11')
{
  eq(ob12.messageToV11('纯文本'), [{ type: 'text', data: { text: '纯文本' } }], '字符串当纯文本')
  eq(ob12.messageToV11({ type: 'text', data: { text: 'a' } }), [{ type: 'text', data: { text: 'a' } }], '单段对象也收')
  eq(
    ob12.messageToV11([{ type: 'mention', data: { user_id: '123' } }, { type: 'mention_all', data: {} }]),
    [{ type: 'at', data: { qq: '123' } }, { type: 'at', data: { qq: 'all' } }],
    'mention / mention_all → at'
  )
  eq(
    ob12.messageToV11([{ type: 'reply', data: { message_id: '55', user_id: '9' } }]),
    [{ type: 'reply', data: { id: '55', user_id: '9' } }],
    'reply → v11 引用段'
  )
  eq(
    ob12.messageToV11([{ type: 'image', data: { file_id: 'https://x/a.png' } }]),
    [{ type: 'image', data: { file: 'https://x/a.png' } }],
    'URL 形式的 file_id 直接可用'
  )
  eq(
    ob12.messageToV11([{ type: 'image', data: { file_id: 'fl_abc' } }], (id) => (id === 'fl_abc' ? { file: '/tmp/a.png', name: 'a.png' } : null)),
    [{ type: 'image', data: { file: '/tmp/a.png' } }],
    '登记表命中走本地路径'
  )
  throws(() => ob12.messageToV11([{ type: 'image', data: { file_id: 'fl_missing' } }], () => null), /file_id 未知/, '未知 file_id 显式报错')
  eq(
    ob12.messageToV11([{ type: 'voice', data: { file_id: '/tmp/a.silk' } }]),
    [{ type: 'record', data: { file: '/tmp/a.silk' } }],
    'voice → record'
  )
  eq(
    ob12.messageToV11([{ type: 'audio', data: { file_id: '/tmp/a.mp3' } }]),
    [{ type: 'record', data: { file: '/tmp/a.mp3' } }],
    'audio → record'
  )
  eq(
    ob12.messageToV11([{ type: 'video', data: { file_id: '/tmp/a.mp4', name: 'a.mp4' } }]),
    [{ type: 'video', data: { file: '/tmp/a.mp4', name: 'a.mp4' } }],
    'video 段'
  )
  eq(
    ob12.messageToV11([{ type: 'file', data: { file_id: 'fl_1', file_name: 'x.zip' } }], () => ({ file: '/tmp/x.zip', name: 'x.zip' })),
    [{ type: 'file', data: { file_id: 'fl_1', file: '/tmp/x.zip', name: 'x.zip' } }],
    'file 段'
  )
  eq(
    ob12.messageToV11([{ type: 'json', data: { data: { a: 1 } } }]),
    [{ type: 'json', data: { data: '{"a":1}' } }],
    'json 对象序列化'
  )
  eq(
    ob12.messageToV11([{ type: 'qq.face', data: { id: 14 } }]),
    [{ type: 'face', data: { id: '14' } }],
    'qq.face 扩展段回落到内核表情'
  )
  throws(() => ob12.messageToV11([{ type: 'location', data: {} }]), /location/, 'location 显式不支持')
  throws(() => ob12.messageToV11([{ type: 'bogus', data: {} }]), /不支持的消息段/, '未知段显式报错')
  throws(() => ob12.messageToV11([]), /消息内容为空/, '空消息报错')

  ok(ob12.hasSegment([{ type: 'file', data: {} }], 'file') === true, 'hasSegment 命中')
  ok(ob12.hasSegment([{ type: 'text', data: {} }], 'file') === false, 'hasSegment 未命中')
}

console.log('[5] 动作方向 v12 → v11')
{
  ok(ob12.actionName('send_message') === 'send_msg', 'send_message → send_msg')
  ok(ob12.actionName('delete_message') === 'delete_msg', 'delete_message → delete_msg')
  ok(ob12.actionName('get_self_info') === 'get_login_info', 'get_self_info → get_login_info')
  ok(ob12.actionName('get_user_info') === 'get_stranger_info', 'get_user_info → get_stranger_info')
  ok(ob12.actionName('get_version') === 'get_version_info', 'get_version → get_version_info')
  ok(ob12.actionName('leave_group') === 'set_group_leave', 'leave_group → set_group_leave')
  ok(ob12.actionName('get_group_list') === 'get_group_list', '同名动作原样透传')

  ok(ob12.isV12Action('send_message') && ob12.isV12Action('upload_file'), 'v12 独有动作识别')
  ok(!ob12.isV12Action('send_group_msg'), 'v11 动作名不算 v12')

  const p = ob12.actionParams('send_msg', { detail_type: 'group', group_id: '123456', message: [] })
  ok(p.message_type === 'group' && p.group_id === 123456, 'detail_type → message_type，ID 转数字')
  const p2 = ob12.actionParams('send_msg', { detail_type: 'private', user_id: '998877' })
  ok(p2.message_type === 'private' && p2.user_id === 998877, '私聊参数适配')
  throws(() => ob12.actionParams('send_msg', { detail_type: 'group' }), /group_id/, '群聊缺 group_id 报错')
  throws(() => ob12.actionParams('send_msg', { detail_type: 'channel', guild_id: '1' }), /channel/, '频道类型显式不支持')
  throws(() => ob12.actionParams('send_msg', {}), /detail_type/, '缺 detail_type 报错')
  throws(() => ob12.actionParams('delete_msg', {}), /message_id/, '撤回缺 message_id 报错')
  const p3 = ob12.actionParams('get_stranger_info', { user_id: '10001' })
  ok(p3.user_id === 10001, 'get_user_info 的 user_id 转数字')
}

console.log('[6] 动作响应 v11 → v12')
{
  const send = ob12.shapeResponse('send_msg', { status: 'ok', retcode: 0, data: { message_id: 88 }, message: '' }, { now: 1767000000.5 })
  eq(send, { status: 'ok', retcode: 0, data: { message_id: '88', time: 1767000000.5 }, message: '' }, 'send_message 响应')

  const bad = ob12.shapeResponse('send_msg', { status: 'failed', retcode: 1400, data: null, message: '缺参数' })
  ok(bad.retcode === 10003 && bad.status === 'failed' && bad.data === null, '1400 → 10003')

  ok(ob12.shapeResponse('send_msg', { status: 'failed', retcode: 1403, data: null, message: '' }).retcode === 10002, '1403 → 10002')
  ok(ob12.shapeResponse('send_msg', { status: 'failed', retcode: 1404, data: null, message: '' }).retcode === 35001, '1404 → 35001')
  ok(ob12.shapeResponse('send_msg', { status: 'failed', retcode: 1401, data: null, message: '' }).retcode === 20002, '1401 → 20002')

  const withEcho = ob12.shapeResponse('get_login_info', { status: 'ok', retcode: 0, data: { user_id: 1, nickname: 'n' }, message: '', echo: 'e1' })
  ok(withEcho.echo === 'e1', 'echo 原样带回')

  eq(
    ob12.shapeResponse('get_login_info', { status: 'ok', retcode: 0, data: { user_id: 1, nickname: 'n' }, message: '' }).data,
    { user_id: '1', user_name: 'n', user_displayname: '' },
    'get_self_info 响应'
  )
  eq(
    ob12.shapeResponse('get_stranger_info', { status: 'ok', retcode: 0, data: { user_id: 2, nickname: 'x', remark: 'r' }, message: '' }).data,
    { user_id: '2', user_name: 'x', user_displayname: '', user_remark: 'r' },
    'get_user_info 响应'
  )
  eq(
    ob12.shapeResponse('get_version_info', { status: 'ok', retcode: 0, data: { app_name: 'FrishLuna' }, message: '' }).data,
    { impl: 'FrishLuna', version: '1.0', onebot_version: '12' },
    'get_version 响应'
  )
  eq(
    ob12.shapeResponse('get_status', { status: 'ok', retcode: 0, data: { online: true, good: true }, message: '' }, { selfId: 10001 }).data,
    { good: true, bots: [{ self: { platform: 'qq', user_id: '10001' }, online: true }] },
    'get_status 响应'
  )
  eq(
    ob12.shapeResponse('get_group_list', { status: 'ok', retcode: 0, data: [{ group_id: 1, group_name: 'g', member_count: 3 }], message: '' }).data,
    [{ group_id: '1', group_name: 'g' }],
    'get_group_list 只留标准字段'
  )
  eq(
    ob12.shapeResponse('get_group_member_list', { status: 'ok', retcode: 0, data: [{ user_id: 2, nickname: 'n', card: 'c' }], message: '' }).data,
    [{ user_id: '2', user_name: 'n', user_displayname: 'c' }],
    'get_group_member_list 响应'
  )
  eq(
    ob12.shapeResponse('get_friend_list', { status: 'ok', retcode: 0, data: [{ user_id: 3, nickname: 'f', remark: 'r' }], message: '' }).data,
    [{ user_id: '3', user_name: 'f', user_displayname: '', user_remark: 'r' }],
    'get_friend_list 响应'
  )
  ok(ob12.shapeResponse('delete_msg', { status: 'ok', retcode: 0, data: { x: 1 }, message: '' }).data === null, 'delete_message 无数据')
  eq(
    ob12.shapeResponse('send_group_msg', { status: 'ok', retcode: 0, data: { message_id: 1 }, message: '' }).data,
    { message_id: 1 },
    '扩展动作数据原样透出'
  )

  const list = ob12.supportedActions(['send_msg', 'delete_msg', 'get_login_info', 'get_group_list', 'get_version_info'])
  ok(list.includes('send_message') && list.includes('get_latest_events') && list.includes('upload_file'), '动作列表翻成 v12 名')
  ok(!list.includes('send_msg') && !list.includes('get_login_info'), 'v11 旧名不出现在 v12 列表')
  ok(list.includes('get_group_list'), '同名动作保留')
}

console.log('[7] 错误文案 → v12 返回码')
{
  ok(ob12.retcodeForError('不支持的消息段：location') === 10005, '段不支持 → 10005')
  ok(ob12.retcodeForError('file 段不能和文字/图片等混排，请单独发送') === 10007, '段参数不支持 → 10007')
  ok(ob12.retcodeForError('未知的 file_id：fl_x') === 10003, 'file_id 未知 → 10003')
  ok(ob12.retcodeForError('缺少 message_id') === 10003, '缺参数 → 10003')
  ok(ob12.retcodeForError('消息服务未连接，操作未执行') === 34001, '平台执行失败 → 34001')
  ok(ob12.retcodeForError('') === 34001, '空文案兜底 34001')
}

console.log('[8] 文件 ID 登记表')
{
  filemap.reset()
  ok(filemap.size() === 0, 'reset 后为空')
  ok(filemap.get('nope') === null, '查不到回 null')
  ok(filemap.resolve('nope') === null, 'resolve 查不到回 null')

  const id = filemap.newId()
  ok(/^fl_[0-9a-f]{16}$/.test(id), 'ID 形状 fl_ + 16 位十六进制', id)
  filemap.put(id, { path: '/tmp/a.png', name: 'a.png', sha256: 'x', size: 3 })
  ok(filemap.size() === 1, 'put 后有条目')
  const rec = filemap.get(id)
  ok(rec && rec.path === '/tmp/a.png' && rec.name === 'a.png', 'get 取回记录')
  const res = filemap.resolve(id)
  ok(res && res.file === '/tmp/a.png', 'resolve 给本地路径')

  const id2 = filemap.newId()
  filemap.put(id2, { url: 'https://x/y.png', name: 'y.png' })
  const res2 = filemap.resolve(id2)
  ok(res2 && res2.file === 'https://x/y.png' && res2.url === 'https://x/y.png', '只有 URL 时回落到 URL')

  filemap.reset()
  for (let i = 0; i < 4100; i++) filemap.put('k' + i, { path: '/tmp/' + i })
  ok(filemap.size() === 4096, 'LRU 上限 4096', 'size=' + filemap.size())
  ok(filemap.get('k0') === null && filemap.get('k4099') !== null, '淘汰最旧、保留最新')

  /* 命中会刷新 LRU 位置：k100 被读过，之后新增不应先淘汰它 */
  filemap.get('k100')
  for (let i = 0; i < 100; i++) filemap.put('n' + i, { path: '/tmp/n' + i })
  ok(filemap.get('k100') !== null, '读过的条目被刷新，未先淘汰')
  ok(filemap.get('k4') === null, '更旧的条目先被淘汰')
  filemap.reset()
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`)
process.exit(fail ? 1 : 0)
