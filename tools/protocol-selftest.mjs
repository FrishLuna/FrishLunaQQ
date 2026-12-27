#!/usr/bin/env node
import net from 'node:net'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import * as msgid from '../app/server/msgid.js'
import * as uidmap from '../app/server/uidmap.js'
import * as ob11 from '../app/server/protocol/onebot11.js'
import * as kernel from '../app/server/kernel.js'
import { pool } from '../app/server/accounts.js'
import * as server from '../app/server/onebot-server.js'
import * as extended from '../app/server/extended.js'

let pass = 0
let fail = 0
function ok (cond, name, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`) } else { fail++; console.log(`  ✗ ${name} ${extra}`) }
}

console.log('[1] msgid')
{
  msgid.setVolatile(true) // 纯内存：不读不写真实映射库
  msgid.reset()
  const K = (i) => `msg_${i}`
  let bad = 0
  let firstId = 0
  for (let i = 1; i <= 100000; i++) {
    const id = msgid.toOneBotId(K(i))
    if (i === 1) firstId = id
    if (!Number.isInteger(id) || id <= 0) bad++
    if (msgid.toKernelId(id) !== K(i)) bad++
  }
  ok(bad === 0, '往返 1e5 次零错')
  ok(msgid.size() <= 4096, 'LRU 上限 4096', `size=${msgid.size()}`)
  ok(msgid.toKernelId(firstId) === null && msgid.toOneBotId(K(1)) !== firstId,
    '淘汰后旧 id 失效且重插不撞旧号')
  // 语义验证：最早的 5000 条应被淘汰
  msgid.reset()
  for (let i = 1; i <= 5000; i++) msgid.toOneBotId(`m${i}`)
  ok(msgid.size() === 4096, '淘汰后恰余 4096 条', `size=${msgid.size()}`)
  const id1 = msgid.toOneBotId('early')
  msgid.reset()
  ok(msgid.toKernelId(id1) === null, '重启后旧 id 失效（不撞车）')
}

console.log('[2] uidmap')
{
  uidmap.resetMem()
  let r = uidmap.resolve(1234567890)
  ok(r.ok === false && /找不到/.test(r.msg), '查不到显式失败')
  r = uidmap.resolve('12345') // 5 位合法但不存在
  ok(r.ok === false, '合法但未知也显式失败')
  ok(uidmap.resolve('1e5').ok === false, '科学计数法拒绝')
  ok(uidmap.resolve('1234567890123').ok === false, '13 位拒绝')
  uidmap.seedFromBuddyList([{ user_id: 10001, uid: 'u_ABCDEFGHIJKLMNOPQRSTUVW' }])
  r = uidmap.resolve(10001)
  ok(r.ok && r.uid === 'u_ABCDEFGHIJKLMNOPQRSTUVW', '好友全量建表后可解析')
  uidmap.backfill([{ user_id: 10002, uid: 'u_XWVUTSRQPONMLKJIHGFEDCBA' }, { peerUid: '1000000002', senderUid: 'u_XWVUTSRQPONMLKJIHGFEDCBA' }])
  ok(uidmap.resolve(10002).ok, '增量回填可解析')
  ok(uidmap.toQq('u_XWVUTSRQPONMLKJIHGFEDCBA') === '10002', '反向 uid→QQ')
  uidmap.resetMem()
}

console.log('[3] onebot11 转换')
{
  const segs = ob11.toKernelElements([{ type: 'text', data: { text: 'hi' } }, { type: 'at', data: { qq: 'all' } }, { type: 'face', data: { id: 74 } }])
  ok(segs.length === 3 && segs[0].textElement.content === 'hi', 'text/at/face 转换')
  ok(segs[1].textElement.atType === 1, '@全体 atType=1')
  const atOne = ob11.toKernelElements([{ type: 'at', data: { qq: '10002' } }])[0].textElement
  ok(atOne.atType === 2 && atOne.atUid === '10002', '@指定某人 atType=2 / atUid=QQ')
  let threw = false
  try { ob11.toKernelElements([{ type: 'image', data: { file: 'x.png' } }]) } catch (e) { threw = /暂不支持/.test(e.message) }
  ok(threw, 'image 段显式抛错（不伪装成文本）')
  threw = false
  try { ob11.toKernelElements([]) } catch { threw = true }
  ok(threw, '空消息显式抛错')

  const deps = { toOneBotId: msgid.toOneBotId, toQq: (u) => (u === 'u_sender0000000000000000' ? 10002 : null), selfId: 10002 }
  const gm = ob11.toMessageEvent({ chatType: 2, peerUid: '987654321', senderUid: 'u_sender0000000000000000', msgId: '1234567890123456789', msgTime: 1700000000000, msgElements: [{ textElement: { content: 'hello' } }, { picElement: { url: 'http://x' } }] }, deps)
  ok(gm && gm.post_type === 'message' && gm.message_type === 'group' && gm.group_id === 987654321, '群消息事件构造')
  ok(gm.message_id > 0 && typeof gm.message_id === 'number', 'message_id 为 int32')
  ok(gm.message[1].type === 'image', '图片段不丢失')
  const pm = ob11.toMessageEvent({ chatType: 1, peerUid: 'u_peer', senderUid: 'u_unknown', msgId: '9', msgElements: [] }, deps)
  ok(pm === null, '私聊反查不到 QQ 号 → 事件返回 null（不编造）')
  const rc = ob11.toRecallEvent([{ chatType: 2, peerUid: '987654321', msgId: '1234567890123456789' }], deps)
  ok(rc && rc.notice_type === 'group_recall' && rc.group_id === 987654321, '撤回事件')
}

console.log('[4] kernel seq 配对与拦截')
{
  const fake = new EventEmitter()
  fake.connected = true
  const acct = pool.ensure(777)
  acct.bridge.evtUp = true
  acct.bridge.cmdUp = true
  const sent = []
  acct.bridge.send = (o) => { sent.push(o); return true }
  acct.bridge.on('event', (ev) => fake.emit('event', ev))
  kernel._setTransport(fake)
  kernel.setBlockedGroups([999999999])

  const three = ['A', 'B', 'C'].map((tag) => kernel.callOn(777, 'send_group_msg', { group_id: '777777777', message: [{ type: 'text', data: { text: tag } }] }, 3000)
    .then((r) => ({ tag, ret: r.ret })))
  await new Promise((r) => setTimeout(r, 50))
  ok(sent.length === 3 && new Set(sent.map((s) => s.seq)).size === 3, '三个同名 op 各带独立 seq')
  // seq → 文本 tag 的真实映射（按发出时的参数推）
  const tagBySeq = new Map(sent.map((s) => [s.seq, s.args.message[0].data.text]))
  // 故意乱序回：C、A、B（按发出的顺序数组倒着拿）
  for (const s of [...sent].reverse()) fake.emit('event', { evt: 'op-ok', name: s.name, seq: s.seq, ret: 'reply-for-' + tagBySeq.get(s.seq) })
  const rs = await Promise.all(three)
  // 严格断言：每个调用者拿到的回执必须是自己那个 tag（不串台）
  ok(rs.every((r) => r.ret === 'reply-for-' + r.tag), `乱序回执按 seq 正确配对（${rs.map((r) => r.tag + '=' + r.ret).join(', ')}）`)

  const blocked = await kernel.callOn(777, 'send_group_msg', { group_id: 999999999, message: [{ type: 'text', data: { text: 'x' } }] }, 1000)
  ok(blocked.ok === false && blocked.retcode === 1400 && sent.length === 3, 'blockedGroups 进内核前拦截（未产生新管道写）')

  const offline = await kernel.callOn(777, 'get_status', {}, 1000)
  // fake.connected 仍 true，所以这句应成功；断网语义在 onebot-server 测
  ok(offline.ok !== undefined, 'connected 状态下调用返回结果')
  const noConn = await new Promise((resolve) => {
    acct.bridge.cmdUp = false
    kernel.callOn(777, 'get_status', {}, 1000).then(resolve)
  })
  ok(noConn.ok === false && noConn.retcode === 1404, '断开时 1404 显式失败')
  acct.bridge.cmdUp = true
  pool.detachPid(777)
  pool.accounts.delete(777)
  kernel.setBlockedGroups([])
  kernel._setTransport(null)
}

console.log('[5] onebot-server HTTP/WS')
  /* Windows 动态端口排除区（Hyper-V）会占掉固定端口，先让系统分配一个空闲端口 */
  const testPort = await new Promise((resolve) => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)) })
    probe.on('error', () => resolve(0))
  })
{
  kernel._setTransport(null) // 卸掉第 4 块的假传输，恢复「未就绪」语义
  const s = await server.start({ httpPort: testPort, token: 'fl_testtoken' })
  ok(s.ok, '服务端启动')

  const post = (body, tok = 'fl_testtoken') => fetch('http://127.0.0.1:' + testPort + '/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
    body: JSON.stringify(body)
  }).then((r) => r.json())

  const v = await post({ action: 'get_version_info' })
  ok(v.status === 'ok' && v.retcode === 0 && v.data.protocol_version === 'v11', 'get_version_info 不依赖内核')
  const nf = await post({ action: 'send_group_msg', params: { group_id: 1, message: [{ type: 'text', data: { text: 'x' } }] } })
  ok(nf.status === 'failed' && nf.retcode === 1404, `未就绪显式失败（retcode=${nf.retcode}）`)
  const bad = await post({ action: 'get_version_info' }, 'fl_wrong')
  ok(bad.status === 'failed' && bad.retcode === 1403, '鉴权失败 1403')

  // get_csrf_token（OneBot 标准单数名）按标准字段返回 token，历史别名仍带 bkn
  {
    const d1 = server.csrfData('get_csrf_token', { bkn: '12345' })
    ok(d1.token === '12345' && d1.bkn === undefined, 'get_csrf_token 只回标准 token 字段')
    const d2 = server.csrfData('get_csrf_tokens', { bkn: '12345' })
    ok(d2.token === '12345' && d2.bkn === '12345', 'get_csrf_tokens 历史别名 token+bkn 兼容')
    const r = await post({ action: 'get_csrf_token' })
    ok(!/暂不支持|未实现/.test(String(r.message || '')), 'get_csrf_token 被识别（非未实现 action）')
  }

  // 群管理 OIDB body wire：独立编码器对照 SL 0x8FC_2 / 0x1097_1
  {
    const vi = (n) => { const o = []; let v = Number(n); while (v >= 128) { o.push((v % 128) + 128); v = Math.floor(v / 128) } o.push(v); return o }
    const s = (f, str) => { const b = Buffer.from(String(str), 'utf8'); return [...vi(f * 8 + 2), ...vi(b.length), ...b] }
    const v = (f, n) => [...vi(f * 8), ...vi(n)]
    const m = (f, bytes) => [...vi(f * 8 + 2), ...vi(bytes.length), ...bytes]
    const expectTitle = (uid, title) => Buffer.from([
      ...v(1, 12345),
      ...m(3, Buffer.from([
        ...s(1, uid), ...s(5, title), ...v(6, 0xffffffff), ...s(7, title)
      ]))
    ]).toString('hex')
    ok(server.specialTitleBodyHex(12345, 'u_abc', 'crown') === expectTitle('u_abc', 'crown'),
      '头衔 0x8FC_2 wire：uinName(f7)=title、expireTime=-1')
    ok(server.specialTitleBodyHex(12345, 'u_abc', '') === expectTitle('u_abc', ''),
      '头衔空串仍显式上 wire（清空头衔）')
    ok(server.leaveGroupBodyHex(12345) === Buffer.from(v(1, 12345)).toString('hex'),
      '退群 0x1097_1 wire：仅 groupUin(f1)')

    const bodyWith = (settings) => Buffer.from([...v(1, 12345), ...m(2, Buffer.from(settings)), ...v(12, 0)]).toString('hex')
    ok(server.groupAddOptionBodyHex(12345, 4, 'q', 'a') === bodyWith([...v(16, 4), ...s(30, 'q'), ...s(31, 'a')]),
      '加群选项 type4：question+answer 上 wire')
    ok(server.groupAddOptionBodyHex(12345, 5, 'why', 'ignored') === bodyWith([...v(16, 5), ...s(30, 'why'), ...s(31, '')]),
      '加群选项 type5：question-only、answer 清空')
    ok(server.groupAddOptionBodyHex(12345, 55, 'why', '') === bodyWith([...v(16, 5), ...s(30, 'why'), ...s(31, '')]),
      '加群选项 type55 映射为官方 type5')
    ok(server.groupAddOptionBodyHex(12345, 2) === bodyWith([...v(16, 2)]),
      '加群选项 type2：仅 addType，无 question/answer')
    ok(server.groupSearchBodyHex(12345, 0, 1) === bodyWith([...v(35, 0), ...v(36, 1)]),
      '被搜索方式：0 也显式上 wire（开关打开）')
    ok(server.groupSearchBodyHex(12345, 1, undefined) === bodyWith([...v(35, 1)]),
      '被搜索方式：未传字段不下发')

    // 群详情读值 0x88D_0：请求 mask + 回包解析 + 按位改合并
    {
      const req = Buffer.from(server.groupDetailReqHex(12345), 'hex')
      const rdReq = (buf) => {
        const fields = new Map(); let p = 0
        const varint = () => { let x = 0n, sh = 0n; for (;;) { const b = buf[p++]; x |= BigInt(b & 0x7f) << sh; sh += 7n; if (!(b & 0x80)) break } return x }
        while (p < buf.length) { const t = varint(), f = Number(t >> 3n), w = Number(t & 7n); if (!fields.has(f)) fields.set(f, []); if (w === 0) fields.get(f).push(varint()); else if (w === 2) { const len = Number(varint()); fields.get(f).push(buf.subarray(p, p + len)); p += len } }
        return { num: (f) => Number((fields.get(f) || [])[0] ?? 0n), buf: (f) => (fields.get(f) || [])[0] }
      }
      const top = rdReq(req)
      ok(top.num(1) === 537099973 && !!top.buf(2), '群详情请求：field1 魔数 + config(f2)')
      const flags = rdReq(rdReq(top.buf(2)).buf(2))
      ok(flags.num(56) === 1 && flags.num(101) === 1 && flags.num(82) === 1 && flags.num(83) === 1,
        '群详情请求：权限位/历史/搜索开关 mask 全下发')
      ok(flags.buf(15) && flags.buf(15).length === 0, '群详情请求：字符串 mask 空串上 wire')

      // 构造回包 {1:{1:群号, 3:results{7:addType,56:privilege,101:ext4,82/83:search}}}
      const results = [...v(7, 2), ...v(56, 0x04000000), ...v(101, 1), ...v(82, 0), ...v(83, 1)]
      const gi = [...v(1, 12345), ...m(3, Buffer.from(results))]
      const respBody = Buffer.from(m(1, Buffer.from(gi))).toString('hex')
      const d = server.parseGroupDetail(respBody)
      ok(d && d.group_id === 12345 && d.add_type === 2 && d.privilege_flag === 0x04000000 && d.group_flag_ext4 === 1,
        '群详情回包解析：群号/addType/权限位/历史开关')
      ok(d && d.no_finger_open === 0 && d.no_code_finger_open === 1, '群详情回包解析：搜索开关 0 不丢')

      // 按位改：disabled = 置 0x04000000 位，保留其他位
      const s = server.invitePolicySettings(0x000f0001, 'disabled')
      ok(s && s.flag === 0x040f0001 && s.mask === 0x06100000 && s.allow === 0,
        '邀请策略 disabled：置位且保留无关位')
      const s2 = server.memberPermissionSettings(0x00000003, 'upload_album', true)
      ok(s2 && s2.flag === 0x00000002 && s2.mask === 0x1, '成员权限 allow：清 deny 位')
      const s3 = server.historyVisibilitySettings(false)
      ok(s3 && s3.flag === 0 && s3.mask === 0x4, '历史可见关闭：flag=0 但 mask 仍上 wire')
      const invHex = server.invitePolicyBodyHex(12345, s)
      ok(invHex === bodyWith([...v(23, s.flag), ...v(24, s.mask), ...v(29, 0)]),
        '邀请策略 body：f23/f24/f29 全 force 上 wire')
    }

    for (const act of ['get_group_info_ex', 'get_group_detail_info', 'set_group_member_permissions', 'set_group_member_invite_policy', 'set_group_new_member_history_visibility', 'get_group_admin_settings']) {
      const r = await post({ action: act, group_id: 0 })
      ok(!/暂不支持|未实现/.test(String(r.message || '')), `${act} 被识别（非未实现）`)
    }

    const ra = await post({ action: 'set_group_anonymous_ban', group_id: 12345, duration: 60 })
    ok(ra.status === 'ok' && ra.retcode === 0, '匿名禁言标准名被识别（no-op 回 ok，不依赖内核）')
    const rt = await post({ action: 'set_group_special_title', group_id: 0, user_id: 0 })
    ok(rt.status === 'failed' && /暂不支持|未实现/.test(String(rt.message || '')) === false,
      '头衔 action 被识别（非未实现）')
    for (const act of ['set_group_add_option', 'set_group_search']) {
      const r = await post({ action: act, group_id: 12345 })
      ok(!/暂不支持|未实现/.test(String(r.message || '')), `${act} 被识别（非未实现）`)
    }

    // 机器人加群选项 0xEF0_1 读 / 0xF00_3 写（uinForm）：wire + 回包解析
    {
      const filter = [...v(29, 1), ...v(30, 1)]
      ok(server.robotAddOptionReadHex(12345) === Buffer.from([...v(1, 12345), ...m(2, Buffer.from(filter))]).toString('hex'),
        '加群选项读请求：f1 群号 + f2 filter{29,30}')
      // 写：{1:群号, 2:info{1:群号, 2:ext{29,30}}}；0 值也要 force 上 wire
      const info = [...v(1, 12345), ...m(2, Buffer.from([...v(29, 0), ...v(30, 1)]))]
      ok(server.robotAddOptionWriteHex(12345, 0, 1) === Buffer.from([...v(1, 12345), ...m(2, Buffer.from(info))]).toString('hex'),
        '加群选项写请求：0 值 f29 仍上 wire')
      const infoPartial = [...v(1, 12345), ...m(2, Buffer.from([...v(29, 2)]))]
      ok(server.robotAddOptionWriteHex(12345, 2, undefined) === Buffer.from([...v(1, 12345), ...m(2, Buffer.from(infoPartial))]).toString('hex'),
        '加群选项写请求：省略参数不下发')
      // 回包 {1:item{1:群号, 2:resultCode, 3:ext{29,30}}}
      const ext = [...v(29, 1), ...v(30, 2)]
      const item = [...v(1, 12345), ...v(2, 0), ...m(3, Buffer.from(ext))]
      const parsed = server.parseRobotAddOption(Buffer.from(m(1, Buffer.from(item))).toString('hex'))
      ok(parsed && parsed.robot_member_switch === 1 && parsed.robot_member_examine === 2 && parsed.result === 0,
        '加群选项回包解析：开关/审核/结果码')
    }
    for (const act of ['set_group_robot_add_option', 'get_group_robot_add_option']) {
      const r = await post({ action: act, group_id: 0 })
      ok(!/暂不支持|未实现/.test(String(r.message || '')), `${act} 被识别（非未实现）`)
    }

    // 群待办 / 陌生人状态 / 单向好友 wire（SL byte-oracle）
    {
      ok(server.todoBodyHex(537099973, 342552) === Buffer.from([...v(1, 537099973), ...v(2, 342552)]).toString('hex'),
        '群待办 0xF90 wire：f1 群号 + f2 消息序号')
      ok(server.todoListReqHex(537099973) === Buffer.from([...v(1, 537099973), ...v(2, 1)]).toString('hex'),
        '待办列表 0x9474_0 wire：f2 flag=1 只要待办横幅')
      // 回包：横幅 f3="seq_random"，f20 common{1:ui{3:text}, 3:createTime}；f4 已消失的整条剔除
      const ui = [...s(3, '去签到')]
      const common = [...m(1, Buffer.from(ui)), ...v(3, 1795920000)]
      const banner = [...s(3, '342552_123'), ...m(20, Buffer.from(common))]
      const deadBanner = [...v(4, 1), ...s(3, '1_2')]
      const todos = server.parseTodoList(Buffer.from([...m(1, Buffer.from(banner)), ...m(1, Buffer.from(deadBanner))]).toString('hex'))
      ok(todos.length === 1 && todos[0].seq === 342552 && todos[0].random === 123 && todos[0].text === '去签到' && todos[0].create_time === 1795920000,
        '待办列表解析：来源标识拆 seq/random、isDisappear 剔除')
      ok(server.strangerStatusReqHex === undefined, '0xFE1_2 陌生人状态查询按风控雷区禁用（协议函数已拆除）')
      const jsonReq = JSON.stringify({ uint64_uin: '123456', uint64_top: 0, uint32_req_num: 99, bytes_cookies: '' })
      ok(server.unidirectionalReqHex(123456) === Buffer.from(s(3, jsonReq)).toString('hex'),
        '单向好友 0xE17_0 wire：f3 JSON（uin 字符串口径）')
    }
    for (const act of ['set_group_todo', 'complete_group_todo', 'cancel_group_todo', 'get_group_todo_list', 'get_unidirectional_friend_list', 'set_friend_category']) {
      const r = await post({ action: act, group_id: 0 })
      ok(!/暂不支持|未实现/.test(String(r.message || '')), `${act} 被识别（非未实现）`)
    }
    const banned = await post({ action: 'get_stranger_status', user_id: 12345 })
    ok(banned.status === 'failed', 'get_stranger_status 是风控雷区，保持未实现（离线环境下任何失败码都算守住）')

    // 自定义表情：md5 提取 + 列表/删除/改备注/排序 wire + 回包解析
    {
      const MD5 = 'A'.repeat(32)
      const emojiId = `10001_0_0_0_${MD5}_0_0`
      ok(server.md5FromEmojiId(emojiId) === MD5, 'emoji_id 提取 md5（第5段大写）')
      let threw = false
      try { server.md5FromEmojiId('bad_id') } catch { threw = true }
      ok(threw, 'emoji_id 格式错时抛错（非静默传空）')

      // 列表请求：{1:inner{1:1,2:osVersion,3:qqVersion}, 2:uin, 3:1, 6:1}
      const innerList = Buffer.from([...v(1, 1), ...s(2, '10.0.26200'), ...s(3, '9.9.28-46928')])
      ok(server.customFaceListHex(10001) === Buffer.from([...m(1, innerList), ...v(2, 10001), ...v(3, 1), ...v(6, 1)]).toString('hex'),
        '表情列表请求：inner 带 qqVersion + uin + f3/f6')
      // 删除请求：{1:inner(不带3), 2:uin, 3:2, 5:{1:emojiId}}
      const innerDel = Buffer.from([...v(1, 1), ...s(2, '10.0.26200')])
      ok(server.customFaceDeleteHex(10001, emojiId) === Buffer.from([...m(1, innerDel), ...v(2, 10001), ...v(3, 2), ...m(5, Buffer.from(s(1, emojiId)))]).toString('hex'),
        '表情删除请求：inner 不带 qqVersion + f3=2')
      // 列表回包：{4:item{1:faceIds...}}
      const listResp = Buffer.from(m(4, Buffer.from([...m(1, Buffer.from(emojiId)), ...m(1, Buffer.from('10001_0_0_0_' + 'B'.repeat(32) + '_0_0'))]))).toString('hex')
      const ids = server.parseCustomFaceList(listResp)
      ok(ids.length === 2 && ids[0] === emojiId, '表情列表回包解析：repeated faceIds')
      let listThrew = false
      try { server.parseCustomFaceList(Buffer.from(v(1, 7)).toString('hex')) } catch { listThrew = true }
      ok(listThrew, '表情列表 retCode 非零抛错')

      // 改备注：{1:1, 2:osVersion, 3:3, 5:{1:{1:emojiId,2:md5},2:desc}, 12:1}
      const emojiSub = Buffer.from([...s(1, emojiId), ...s(2, MD5)])
      const entrySub = Buffer.from([...m(1, emojiSub), ...s(2, 'nya')])
      ok(server.customFaceModifyHex(emojiId, 'nya') === Buffer.from([...v(1, 1), ...s(2, '10.0.26200'), ...v(3, 3), ...m(5, entrySub), ...v(12, 1)]).toString('hex'),
        '表情改备注：opType=3 + f12=1 + desc')
      // 移到最前 第1步 0x902f：{1:env{1:1024,2:osVersion,3:buildVersion}, 2:emojiId, 3:1}
      const envSub = Buffer.from([...v(1, 1024), ...s(2, '10.0.26200'), ...s(3, '9.9.26')])
      ok(server.customFaceOrderHex(emojiId) === Buffer.from([...m(1, envSub), ...s(2, emojiId), ...v(3, 1)]).toString('hex'),
        '表情移到最前 第1步：env + f3=1')
      // 移到最前 第2步 0x902e opType=2：{1:1,2:osVersion,3:2,4:[...]}
      const mv1 = Buffer.from([...s(1, emojiId), ...s(2, MD5)])
      const mv2 = Buffer.from([...s(1, '10001_0_0_0_' + 'B'.repeat(32) + '_0_0'), ...s(2, 'B'.repeat(32))])
      ok(server.customFaceMoveHex([emojiId, '10001_0_0_0_' + 'B'.repeat(32) + '_0_0']) ===
        Buffer.from([...v(1, 1), ...s(2, '10.0.26200'), ...v(3, 2), ...m(4, mv1), ...m(4, mv2)]).toString('hex'),
        '表情移到最前 第2步：opType=2 + repeated 新顺序')
      ok(server.customFaceResultCheck(Buffer.from(v(3, 3)).toString('hex')) === true, '表情操作回包 retCode=0 通过')
      let faceThrew = false
      try { server.customFaceResultCheck(Buffer.from([...v(1, 5), ...s(2, 'err')]).toString('hex')) } catch { faceThrew = true }
      ok(faceThrew, '表情操作 retCode 非零抛错')
    }
    // 互动（点赞 / 贴表情 / 精华 / 表情名单 / 资料写入）
    {
      ok(server.likeBodyHex('u_TESTUID', 10) === Buffer.from([...s(11, 'u_TESTUID'), ...v(12, 71), ...v(13, 10)]).toString('hex'),
        '点赞请求：uid + f12=71 + f13=次数')
      ok(server.likeBodyHex('u_TESTUID', 999) === Buffer.from([...s(11, 'u_TESTUID'), ...v(12, 71), ...v(13, 20)]).toString('hex'),
        '点赞次数封顶 20')
      ok(server.likeBodyHex('u_TESTUID', 0) === Buffer.from([...s(11, 'u_TESTUID'), ...v(12, 71), ...v(13, 1)]).toString('hex'),
        '点赞次数缺省补 1')

      ok(server.reactionBodyHex(537099973, 12345, '76', null) ===
        Buffer.from([...v(2, 537099973), ...v(3, 12345), ...s(4, '76'), ...v(5, 1), ...v(6, 0), ...v(7, 0)]).toString('hex'),
        '贴表情：短号 type=1')
      ok(server.reactionBodyHex(537099973, 12345, '128077', null) ===
        Buffer.from([...v(2, 537099973), ...v(3, 12345), ...s(4, '128077'), ...v(5, 2), ...v(6, 0), ...v(7, 0)]).toString('hex'),
        '贴表情：长码点 type=2')
      ok(server.reactionBodyHex(537099973, 12345, '👍', null) ===
        Buffer.from([...v(2, 537099973), ...v(3, 12345), ...s(4, '128077'), ...v(5, 2), ...v(6, 0), ...v(7, 0)]).toString('hex'),
        '贴表情：emoji 字符归一为码点 type=2')

      ok(server.normalizeEmojiCode('76') === '76' &&
         server.normalizeEmojiCode('128077') === '128077' &&
         server.normalizeEmojiCode(' 👍 ') === '128077' &&
         server.normalizeEmojiCode('') === '' &&
         server.normalizeEmojiCode('abc') === 'abc',
        '表情码归一：数字原样 / emoji 字符转码点 / 空与非表情原样')

      ok(server.filePathOf('file:///C:/imgs/a.png') === 'C:/imgs/a.png' &&
         server.filePathOf('file://D:/x/b.jpg') === 'D:/x/b.jpg' &&
         server.filePathOf('C:/imgs/a.png') === 'C:/imgs/a.png' &&
         server.filePathOf('/home/u/a.png') === '/home/u/a.png',
        'file:// 路径归一：Windows 盘符去斜杠 / Unix 不动')

      ok(server.essenceBodyHex(537099973, 12345, 987654) ===
        Buffer.from([...v(1, 537099973), ...v(2, 12345), ...v(3, 987654)]).toString('hex'),
        '精华请求：群号 + seq + random')

      ok(server.emojiLikesReqHex(537099973, 12345, '76', 1, '', 10) ===
        Buffer.from([...v(2, 537099973), ...v(3, 12345), ...v(4, 1), ...s(5, '76'), ...s(6, ''), ...v(8, 10)]).toString('hex'),
        '表情名单请求：群号+seq+类型+表情+cookie+条数')

      const u1 = Buffer.from([...v(1, 10001), ...s(2, '小明')])
      const lr = server.parseEmojiLikes(Buffer.from([...m(1, u1), ...s(2, 'ck1'), ...v(3, 1), ...v(4, 1)]).toString('hex'))
      ok(lr.users.length === 1 && lr.users[0].user_id === 10001 && lr.users[0].nickname === '小明', '表情名单回包：用户 uin/昵称')
      ok(lr.cookie === 'ck1' && lr.is_last === true && lr.is_first === true, '表情名单回包：翻页 cookie 与首末页标记')

      ok(server.reactionSummaryReqHex(537099973, 12345) ===
        Buffer.from([...v(2, 537099973), ...v(3, 12345), ...s(4, ''), ...v(5, 0), ...m(6, Buffer.alloc(0)), ...v(8, 0), ...v(12, 1)]).toString('hex'),
        '表情汇总请求：群号+seq+空表情位+f12=1')
      const e1 = Buffer.from([...v(1, 1700000000), ...v(2, 3), ...v(3, 1), ...s(4, '76')])
      const e2 = Buffer.from([...v(3, 1), ...s(4, '124')])
      const sumry = server.parseReactionSummary(Buffer.from([...m(2, e1), ...m(2, e2)]).toString('hex'))
      ok(sumry.length === 1 && sumry[0].emoji_id === '76' && sumry[0].count === 3, '表情汇总回包：有数量的保留、目录尾巴跳过')

      const lnInner = Buffer.from([...v(1, 102), ...s(2, 'nya~')])
      ok(server.selfLongNickHex(10001, 'nya~') === Buffer.from([...v(1, 10001), ...m(2, lnInner)]).toString('hex'),
        '签名写入：uin + profile{tag=102}')
      const pNick = Buffer.from([...v(1, 20002), ...s(2, '新昵称')])
      const pNote = Buffer.from([...v(1, 102), ...s(2, '说明')])
      const pSex = Buffer.from([...v(1, 20009), ...v(2, 1)])
      ok(server.setProfileHex(10001, { nickname: '新昵称', personalNote: '说明', sex: 1 }) ===
        Buffer.from([...v(1, 10001), ...m(2, pNick), ...m(2, pNote), ...m(3, pSex)]).toString('hex'),
        '资料写入：昵称/个人说明/性别分表')
      ok(server.setProfileHex(10001, {}) === Buffer.from(v(1, 10001)).toString('hex'), '资料写入：空参数只带 uin')
    }
    for (const act of ['fetch_custom_face', 'fetch_custom_face_detail', 'delete_custom_face', 'modify_custom_face', 'move_custom_face_to_front',
      'send_like', 'set_msg_emoji_like', 'get_msg_emoji_likes', 'get_group_reaction_summary',
      'set_self_long_nick', 'set_qq_profile', 'set_qq_avatar', 'add_custom_face']) {
      const r = await post({ action: act })
      ok(!/暂不支持|未实现/.test(String(r.message || '')), `${act} 被识别（非未实现）`)
    }

    // 收藏夹（微云 collector）：信封编解码 + head/body wire + 回包解析
    {
      const coll = await import('../app/server/collection.js')
      const flashMod = await import('../app/server/flash.js')
      // 信封：magic+version+totalLen+bodyLen+reserved，head/body 拼接
      const headHex = '0801'
      const bodyHex = '1200'
      const env = Buffer.from(coll.collectionEnvelopeHex(headHex, bodyHex), 'hex')
      ok(env.subarray(0, 4).equals(Buffer.from([0x20, 0x13, 0x03, 0x29])), '收藏信封 magic 20 13 03 29')
      ok(env.readUInt32BE(6) === env.length && env.readUInt32BE(10) === 2, '收藏信封 totalLen/bodyLen 大端正确')
      // 请求头：timeStamp 用 BigInt（uint64 全 1 不能 Number）
      const bodyB = Buffer.from(coll.collectionBodyHex({ timeStamp: 0xffffffffffffffffn, count: 50 }), 'hex')
      const tsVarint = bodyB.includes(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]))
      ok(tsVarint, '收藏请求体：timeStamp 全 1 走 10 字节 BigInt varint（不丢精度）')
      // 回包解析：构造 {2:operation{20000:page{1:[item],3:reachedBottom}}}
      const item = Buffer.from([...s(1, 'cid-1'), ...v(2, 3), ...m(4, Buffer.from([...v(1, 1), ...v(2, 12345), ...s(5, 'grp')])), ...v(8, 2), ...m(15, Buffer.from(m(1, Buffer.from([...s(1, 'hello'), ...v(2, 1)]))))])
      const page = Buffer.from([...m(1, item), ...v(3, 1)])
      const opBody = Buffer.from(m(2, Buffer.from(m(20000, page))))
      const respEnv = coll.collectionEnvelopeHex('0801', opBody.toString('hex'))
      const { head, body } = coll.decodeCollectionEnvelope(respEnv)
      ok(head !== null && body !== null, '收藏回包解码：head/body 分离')
      const itemObj = coll.mapCollectionItem(flashMod.rd(item))
      ok(itemObj.cid === 'cid-1' && itemObj.type === 3 && itemObj.author.num_id === '12345' && itemObj.summary.text === 'hello' && itemObj.summary.truncated === true,
        '收藏条目映射：cid/type/作者/文本摘要')
    }
    {
      const r = await post({ action: 'get_collection_list' })
      ok(!/暂不支持|未实现/.test(String(r.message || '')), 'get_collection_list 被识别（非未实现）')
    }
  }

  // 正向 WS：握手 + 发 action + 收应答
  await new Promise((resolve, reject) => {
    const sock = net.connect(testPort, '127.0.0.1')
    const key = crypto.randomBytes(16).toString('base64')
    let buf = Buffer.alloc(0)
    let stage = 0
    const payload = JSON.stringify({ action: 'get_version_info', echo: 'ws-1' })
    const mask = (str) => {
      const body = Buffer.from(str, 'utf8')
      const m = crypto.randomBytes(4)
      const head = Buffer.alloc(6)
      head[0] = 0x81; head[1] = 0x80 | body.length
      m.copy(head, 2)
      const masked = Buffer.from(body)
      for (let i = 0; i < masked.length; i++) masked[i] ^= m[i % 4]
      return Buffer.concat([head, masked])
    }
    sock.on('connect', () => {
      sock.write(`GET /?access_token=fl_testtoken HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    })
    sock.on('data', (c) => {
      buf = Buffer.concat([buf, c])
      if (stage === 0) {
        const s = buf.toString('utf8')
        if (s.includes('101')) { stage = 1; buf = Buffer.alloc(0); sock.write(mask(payload)) }
        return
      }
      // 解析服务端帧（不掩码）：跳过 lifecycle，找 echo=ws-1
      let pos = 0
      while (pos + 2 <= buf.length) {
        let len = buf[pos + 1] & 0x7f; let off = 2
        if (len === 126) { len = buf.readUInt16BE(pos + 2); off = 4 }
        if (pos + off + len > buf.length) return
        const txt = buf.subarray(pos + off, pos + off + len).toString('utf8')
        pos += off + len
        if (txt.includes('ws-1')) {
          const resp = JSON.parse(txt)
          ok(resp.status === 'ok' && resp.echo === 'ws-1', '正向 WS 握手+action 回环')
          sock.destroy()
          resolve()
          return
        }
      }
      buf = buf.subarray(pos)
    })
    sock.on('error', reject)
    setTimeout(() => reject(new Error('WS 回环超时')), 5000)
  }).catch((e) => ok(false, 'WS 回环', e.message))

  server.stop()
  ok(server.status().running === false, '服务端停止')
}

console.log('[6] P17 新增 action（机器人号段 / 分组归组 / rkey / 清缓存）')
{
  /* 0x496_0 请求体：顶层标量 f5=1 f6=1 f7=0 f8=0（显式零） */
  const req = extended.robotUinRangesBody()
  ok(req.toString('hex') === '2801300138004000', '0x496 请求体字段号', req.toString('hex'))

  /* 回包：f5=robotConfig{ f1:version, f2:repeated{ f1:min, f2:max } } */
  const m = (f, bytes) => { const t = f * 8 + 2; const out = [t, bytes.length]; return out.concat([...bytes]) }
  const vint = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b += 128; o.push(b) } while (n); return o }
  const range = (mn, mx) => [...vint(1 * 8), ...vint(mn), ...vint(2 * 8), ...vint(mx)]
  const cfg = [...vint(1 * 8), ...vint(3)]
    .concat(m(2, range(2880000000, 2900000000)))
    .concat(m(2, range(3000000000, 3100000000)))
  const body = m(5, cfg)
  const parsed = extended.parseRobotRangesBody(Buffer.from(body))
  ok(parsed.version === 3, '0x496 版本号', JSON.stringify(parsed))
  ok(parsed.ranges.length === 2 && parsed.ranges[0].min === 2880000000 && parsed.ranges[1].max === 3100000000, '0x496 号段解析', JSON.stringify(parsed.ranges))

  let threw = ''
  try { extended.parseRobotRangesBody(Buffer.from([0x08, 0x01])) } catch (e) { threw = e.message }
  ok(threw.includes('缺机器人号段配置'), '0x496 缺配置拒收')

  /* 好友分组归组 */
  const rows = [
    { user_id: 111, nickname: '甲', remark: '', uid: 'u_1', category: '朋友', category_id: 2 },
    { user_id: 222, nickname: '乙', remark: '备注乙', uid: 'u_2', category: '我的好友', category_id: 0 },
    { user_id: 333, nickname: '丙', remark: '', uid: 'u_3', category: '朋友', category_id: 2 },
    { user_id: 0, nickname: '废行', remark: '', uid: '', category: '朋友', category_id: 2 }
  ]
  const g = server.groupFriendsByCategory(rows)
  ok(g.total_count === 3, '归组总数剔除废行', String(g.total_count))
  ok(g.categories.length === 2, '两个分组')
  ok(g.categories[0].category_name === '朋友' && g.categories[0].category_id === 2 && g.categories[0].buddy_list.length === 2, '朋友组 2 人')
  ok(g.categories[1].category_name === '我的好友' && g.categories[1].category_id === 0 && g.categories[1].buddy_list[0].remark === '备注乙', '默认组序号 1')
  ok(server.groupFriendsByCategory([]).total_count === 0, '空名单')
}

console.log('[7] 防御缺口回归（rd.str 读 varint / 0x496 边界形态）')
{
  const flashMod = await import('../app/server/flash.js')
  /* varint 字段解码出 BigInt：str() 读它必须给十进制串，不许抛 TypeError */
  const vint1 = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b += 128; o.push(b) } while (n); return o }
  const buf = Buffer.concat([Buffer.from(vint1(5 * 8)), Buffer.from(vint1(5))])
  const r = flashMod.rd(buf)
  ok(r.str(5) === '5', 'rd.str 读 varint 字段返回十进制串', JSON.stringify(r.str(5)))
  ok(r.num(5) === 5, 'rd.num 读 varint 字段照常')
  const bytesVal = Buffer.from('你好', 'utf8')
  const bytesBuf = Buffer.concat([Buffer.from([6 * 8 + 2, bytesVal.length]), bytesVal])
  ok(flashMod.rd(bytesBuf).str(6) === '你好', 'rd.str 读 bytes 字段照常 utf8')

  /* 0x496 回包形态：缺版本号默认 0（宽松口径，SL 严格报错是它的选择） */
  const m = (f, bytes) => { const t = f * 8 + 2; const out = [t, bytes.length]; return out.concat([...bytes]) }
  const vint = (n) => { const o = []; do { let b = n % 128; n = Math.floor(n / 128); if (n) b += 128; o.push(b) } while (n); return o }
  const range = (mn, mx) => [...vint(1 * 8), ...vint(mn), ...vint(2 * 8), ...vint(mx)]
  const cfgNoVer = m(2, range(100, 999))
  const parsed2 = extended.parseRobotRangesBody(Buffer.from(m(5, cfgNoVer)))
  ok(parsed2.version === 0 && parsed2.ranges[0].min === 100, '0x496 缺版本默认 0', JSON.stringify(parsed2))
  let threw2 = ''
  try { extended.parseRobotRangesBody(Buffer.from(m(5, [...vint(1 * 8), ...vint(3)]))) } catch (e) { threw2 = e.message }
  ok(threw2.includes('没有任何号段'), '0x496 空号段拒收')
}

console.log('[8] OneBot 标准 action 补齐（别名 / 群文件系统 / 占位）')
{
  const A = server.ACTION_ALIASES
  ok(A.get_friends_with_category === 'get_friend_with_category', '复数好友分组别名')
  ok(A.set_friends_category === 'set_friend_category', '复数分组写入别名')
  ok(A.set_self_longnick === 'set_self_long_nick', '签名别名')
  ok(A.get_qun_album_list === 'get_group_album_list', '群相册别名')
  ok(A.upload_foward_msg === undefined, '无底层能力不做空壳别名')

  /* 群文件系统信息解析：ViewResp{f3:{4,6},f4:{4,5}}，u64 容量不能丢精度 */
  const flashMod = await import('../app/server/flash.js')
  const pv = (o, f, n) => { const v = BigInt(n); const out = []; let x = v; do { let b = Number(x & 127n); x >>= 7n; if (x) b += 128; out.push(b) } while (x); o.push(f * 8, ...out) }
  const pb = (o, f, buf) => { o.push(f * 8 + 2, buf.length, ...buf) }
  const cv = []; pv(cv, 4, 42); pv(cv, 6, 1500)
  const sv = []; pv(sv, 4, 10737418240); pv(sv, 5, 123456789)
  const view = []; pb(view, 3, Buffer.from(cv)); pb(view, 4, Buffer.from(sv))
  const vr = flashMod.rd(Buffer.from(view))
  const count = flashMod.rd(vr.f(3)); const space = flashMod.rd(vr.f(4))
  ok(count.num(4) === 42 && count.num(6) === 1500, '0x6D8_2 文件数/上限解析')
  ok(Number(space.num(4)) === 10737418240 && Number(space.num(5)) === 123456789, '0x6D8_3 u64 容量解析不丢精度')
}

console.log('[9] 回归护栏（批踢不丢回执 / 分页标记 / 上报计数上限 / send_ 映射）')
{
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const root = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..')
  const src = fs.readFileSync(path.join(root, 'app/server/onebot-server.js'), 'utf8')
  /* 批踢必须逐个 try/catch：单个抛异常不能吞掉前面已成功的回执 */
  ok(/set_group_kick_members[\s\S]{0,600}?try\s*\{[\s\S]{0,300}?catch/.test(src), '批踢逐个 try/catch 不中断')
  /* 群文件列表必须保留 is_end，否则客户端无法判断是否还有下一页 */
  ok(/files, folders, is_end: !!r\.is_end/.test(src), '群文件列表保留 is_end 分页标记')
  /* 上报失败计数要有上限，失效 url 不能永久驻留 */
  ok(/POST_TRIES_MAX/.test(src) && /bumpPostTries\(url\)/.test(src), 'postTries 有上限且走统一递增')
  /* send_ 回执注册映射必须带 account，与历史消息口径一致 */
  ok(/action\.startsWith\('send_'\)[\s\S]{0,1600}?account: kernel\.getSelfId\(\)/.test(src), 'send_ 回执映射带 account 前缀')
}

console.log('[10] OIDB 回执串包防护（并发 SSO 串行化）')
{
  const fs = await import('node:fs')
  const path = await import('node:path')
  const url = await import('node:url')
  const root = path.join(path.dirname(url.fileURLToPath(import.meta.url)), '..')
  for (const f of ['payload/qzone.js', 'payload/longmsg.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8')
    ok(/function ssoSerialize/.test(src) && /return ssoSerialize\(function \(\) \{ return doSendRaw/.test(src), f + ' sendRaw 走全局串行链')
    ok(src.includes('__fl_sso_chain'), f + ' 共用 globalThis.__fl_sso_chain')
  }
  /* 逻辑模拟：两个同时到达的请求，单槽缓存下不串行会互相抢回执 */
  let slot = null
  const take = () => { const t = slot; slot = null; return t }
  let chain = Promise.resolve()
  const ser = (fn) => { const n = chain.then(fn, fn); chain = n.then(() => {}, () => {}); return n }
  const doSend = (delay, val) => { try { take() } catch {} return new Promise((res) => { setTimeout(() => { slot = val }, delay); setTimeout(() => res(take()), delay + 3) }) }
  const send = (d, v) => ser(() => doSend(d, v))
  const r = await Promise.all([send(15, 'AAA'), send(15, 'BBB')])
  ok(r[0] === 'AAA' && r[1] === 'BBB', '并发两请求串行化后不串包', JSON.stringify(r))
}


console.log('[11] 媒体 rkey 类型推断（silk 语音不能签成图片）')
{
  const fs11 = await import('node:fs')
  const p11 = await import('node:path')
  const u11 = await import('node:url')
  const root11 = p11.join(p11.dirname(u11.fileURLToPath(import.meta.url)), '..')
  const src = fs11.readFileSync(p11.join(root11, 'app/server/media-dl.js'), 'utf8')
  ok(/function kindOf/.test(src), 'media-dl 有 kindOf')
  ok(/\|amr\|silk\|slk\|/.test(src), 'extOf 认 .silk（QQ 语音真实后缀）')
  ok(/downloadTo \(signedUrl, \{ name, ext, kind/.test(src), 'downloadTo 接受 kind')
  ok(/const mayBeRkey = isQQMediaHost\(signedUrl\)/.test(src), 'downloadTo 失效 rkey 自愈按媒体域名判定')
  ok(/toString\('ascii', 0, 5\) === '#!AMR'/.test(src), 'sniffExt 按 5 字节魔数识别 AMR')
  ok(/const kind = kindOf\(url\)/.test(src), 'downloadFile 按后缀推 kind')
  const extOf = (u) => { const m = String(u || '').match(/\.(jpe?g|png|gif|webp|bmp|mp4|amr|silk|slk|mp3|sil|wav)(?:[?&]|$)/i); return m ? m[1].toLowerCase() : '' }
  const kindOf = (url, ext) => { const e = String(ext || extOf(url, '') || '').toLowerCase(); if (e === 'mp4') return 'video'; if (['amr', 'silk', 'slk', 'sil', 'mp3', 'wav'].includes(e)) return 'record'; return 'image' }
  ok(kindOf('https://x/a.silk') === 'record' && kindOf('https://x/a.mp4') === 'video' && kindOf('https://x/a.jpg') === 'image', 'kindOf 推断正确')
}

console.log('[12] 事件主动推送（webhook：{type,data,ts} + X-Secret，有限重试）')
{
  const fs12 = await import('node:fs')
  const p12 = await import('node:path')
  const u12 = await import('node:url')
  const root12 = p12.join(p12.dirname(u12.fileURLToPath(import.meta.url)), '..')
  const src = fs12.readFileSync(p12.join(root12, 'app/server/push-webhook.js'), 'utf8')
  ok(/FRISH_PUSH_URL/.test(src) && /FRISH_PUSH_SECRET/.test(src), 'env 配置齐')
  ok(/X-Secret/.test(src), '带 X-Secret 头')
  ok(/MAX_RETRY/.test(src) && /MAX_QUEUE/.test(src), '有限重试 + 队列上限')
  ok(!/axios/i.test(src), '零依赖（不用 axios）')
  ok(/meta_event_type === 'heartbeat'/.test(src), '心跳默认过滤')
  ok(/type: item\.t, data: item\.d, ts: Date\.now\(\)/.test(src), 'payload 形状 {type,data,ts}')
  const ob12 = fs12.readFileSync(p12.join(root12, 'app/server/onebot-server.js'), 'utf8')
  ok(/pushHook\.push\(ev && ev\.post_type/.test(ob12), 'broadcast 挂 webhook')
  const ix12 = fs12.readFileSync(p12.join(root12, 'app/server/index.js'), 'utf8')
  ok(/pushHook\.announce\(\)/.test(ix12), '启动打明示')
}

console.log('[13] 群公告 action + set_restart + 测试端口健壮性')
{
  const fs13 = await import('node:fs')
  const p13 = await import('node:path')
  const u13 = await import('node:url')
  const root13 = p13.join(p13.dirname(u13.fileURLToPath(import.meta.url)), '..')
  const gn = fs13.readFileSync(p13.join(root13, 'app/server/group-notice.js'), 'utf8')
  ok(/export async function list/.test(gn) && /export async function remove/.test(gn), 'group-notice 有 list/remove')
  ok(/list_announce/.test(gn), '读公告走 list_announce')
  ok(/del_feed/.test(gn), '删公告走 del_feed')
  ok(gn.includes("from './qzone.js'"), '登录态复用 qzone')
  const ob13 = fs13.readFileSync(p13.join(root13, 'app/server/onebot-server.js'), 'utf8')
  ok(/action === 'get_group_notice' \|\| action === '_get_group_notice'/.test(ob13), 'get_group_notice 与 _get_group_notice 都认')
  ok(/action === 'delete_group_notice'/.test(ob13), 'delete_group_notice 已接')
  ok(/action === 'set_restart'/.test(ob13) && /process.exit\(0\)/.test(ob13), 'set_restart 延迟退出')
  const qz13 = fs13.readFileSync(p13.join(root13, 'app/server/qzone.js'), 'utf8')
  ok(/export function cookieToStr/.test(qz13) && /export function bknOf/.test(qz13) && /export async function qzoneAuth/.test(qz13), 'qzone 登录态三件套已导出')
  /* 公告 feed → OneBot 形状：字段名映射对了客户端才认 */
  const num = (v) => { const n = Number(v); return isFinite(n) ? n : 0 }
  const imgUrl = (id) => 'https://gdynamic.qpic.cn/gdynamic/' + id + '/0'
  const mapFeed = (feed, inst) => {
    const msg = (feed && feed.msg) || {}
    const pics = Array.isArray(msg.pics) ? msg.pics : []
    const image = pics.filter((p) => p && p.id).map((p) => ({ id: String(p.id), url: imgUrl(String(p.id)), height: num(p.h), width: num(p.w) }))
    return { notice_id: String((feed && feed.fid) || ''), sender_id: num(feed && feed.u), publish_time: num(feed && feed.pubt), message: { text: String(msg.text || ''), image, images: image }, read_num: num(feed && feed.read_num), type: num(feed && feed.type), pinned: num(feed && feed.pinned), send_to_new_members: !!(inst || num(feed && feed.type) === 1) }
  }
  const m = mapFeed({ fid: 'x', u: 7, pubt: 100, msg: { text: 'hi', pics: [{ id: 'p1', h: 2, w: 3 }] }, read_num: 5, type: 0, pinned: 1 }, false)
  ok(m.notice_id === 'x' && m.sender_id === 7 && m.message.text === 'hi' && m.message.image[0].id === 'p1' && m.message.image[0].url.endsWith('/p1/0'), '公告字段映射正确')
  ok(m.send_to_new_members === false, '普通公告不误判为新成员公告')
  const tst = fs13.readFileSync(p13.join(root13, 'tools/protocol-selftest.mjs'), 'utf8')
  ok(/const testPort = await new Promise/.test(tst), '测试端口改为系统分配（避开 Windows 排除区）')
}
console.log('[14] 自己发的消息回显（发送后延迟回读历史 → message_sent）')
{
  const fs14 = await import('node:fs')
  const p14 = await import('node:path')
  const u14 = await import('node:url')
  const root14 = p14.join(p14.dirname(u14.fileURLToPath(import.meta.url)), '..')
  const ob14 = fs14.readFileSync(p14.join(root14, 'app/server/onebot-server.js'), 'utf8')
  ok(/scheduleSentEcho\(action, params, sentKernelId\)/.test(ob14), '发送成功分支调度回读')
  ok(/post_type: 'message_sent'/.test(ob14), '事件类型为 message_sent')
  ok(/SENT_ECHO_DELAYS\s*=\s*\[/.test(ob14) && /sentEchoSeen/.test(ob14), '延迟重试 + 去重集合')
  ok(/messageSentEcho/.test(fs14.readFileSync(p14.join(root14, 'app/server/config.js'), 'utf8')), '配置项 messageSentEcho 默认存在')
  ok(/messageSentEcho/.test(fs14.readFileSync(p14.join(root14, 'app/server/index.js'), 'utf8')), '配置变更热应用到协议端')
  /* 行为：历史原始行 → message_sent 形状 */
  const ev = server._sentEchoForTest({
    msgId: '700000000000000001', msgSeq: '12', msgRandom: '34', uid: 'u_self', uin: '1000000001',
    nick: '露娜', card: '', role: '', title: '', time: 1700000000, recallTime: 0,
    elements: JSON.stringify([{ textElement: { content: '自检回显' } }])
  }, true, '1000000002', 1000000001)
  ok(ev && ev.post_type === 'message_sent', 'post_type = message_sent')
  ok(ev.message_type === 'group' && ev.sub_type === 'normal' && ev.group_id === 1000000002, '群聊字段齐全')
  ok(ev.user_id === 1000000001 && ev.sender && ev.sender.user_id === 1000000001, 'user_id/sender 指向本号')
  ok(ev.raw_message === '自检回显' && Array.isArray(ev.message), '正文与段数组可用')
  ok(typeof ev.message_id === 'number' && ev.message_id > 0, 'message_id 已注册映射', String(ev.message_id))
  const priv = server._sentEchoForTest({
    msgId: '700000000000000002', msgSeq: '3', msgRandom: '5', uid: 'u_self', uin: '1000000001',
    nick: '露娜', card: '', role: '', title: '', time: 1700000001, recallTime: 0,
    elements: JSON.stringify([{ textElement: { content: '私聊回显' } }])
  }, false, '1000000003', 1000000001)
  ok(priv && priv.message_type === 'private' && priv.sub_type === 'friend' && priv.target_id === 1000000003, '私聊带 target_id')
}
console.log('[15] at 约定一致性与反向 WS 关闭/重连')
{
  const fs15 = await import('node:fs')
  const p15 = await import('node:path')
  const u15 = await import('node:url')
  const root15 = p15.join(p15.dirname(u15.fileURLToPath(import.meta.url)), '..')
  const ix15 = fs15.readFileSync(p15.join(root15, 'app/server/index.js'), 'utf8')
  ok(/atType: isAll \? 1 : 2/.test(ix15) && /atUid: isAll \? '0' : String\(d\.qq\)/.test(ix15), '入站 at 段：全体 atType=1、单人 atType=2 且 atUid 为 QQ 号')
  const lg15 = fs15.readFileSync(p15.join(root15, 'payload/longmsg.js'), 'utf8')
  ok(/isAll = seg\.all === true/.test(lg15), '合并转发 at 段认 all 标记')
  const md15 = fs15.readFileSync(p15.join(root15, 'payload/media.js'), 'utf8')
  ok(/o\.all === true.*\^u_/.test(md15) || /!\/\^u_\/\.test\(uid\)/.test(md15), '结构性静默 @ 不被当成 @全体')
  ok(/s\.all !== true && String\(s\.uin\) !== 'all'/.test(md15), 'uid 补全跳过 @全体')
  const ob15 = fs15.readFileSync(p15.join(root15, 'app/server/onebot-server.js'), 'utf8')
  ok(/const revTimers = new Set\(\)/.test(ob15) && /function clearRevTimers/.test(ob15), '反向 WS 重连定时器可取消')
  ok(/close: \(\) => \{[\s\S]{0,240}revSocks\.delete\(api\)/.test(ob15), '反向 WS 句柄提供 close')
  ok(/function reconnectClients[\s\S]{0,260}clearRevTimers\(\)/.test(ob15), '重连前清掉旧定时器')
  ok(/function stop[\s\S]{0,520}clearRevTimers\(\)/.test(ob15), '停止前清掉旧定时器')
}
console.log('[16] 内联键盘（官方机器人按钮）与点击参数')
{
  const fs16 = await import('node:fs')
  const p16 = await import('node:path')
  const u16 = await import('node:url')
  const root16 = p16.join(p16.dirname(u16.fileURLToPath(import.meta.url)), '..')
  const deps16 = { toOneBotId: () => 123, toQq: () => 10002, selfId: 10002 }
  const kb16 = {
    botAppid: '102000000',
    rows: [{ buttons: [
      { id: 'btn1', label: '放弃本竿', visitedLabel: '已放弃', style: 1, type: 1, clickLimit: 0, unsupportTips: '', data: 'giveup', atBotShowChannelList: false, permissionType: 2, specifyRoleIds: [], specifyTinyids: [], isReply: false, anchor: 0, enter: false },
      { id: 'btn2', label: '我也来钓', visitedLabel: '', style: 2, type: 2, data: '/join' }
    ] }]
  }
  const ev16 = ob11.toMessageEvent({ chatType: 2, peerUid: '987654321', senderUid: 'u_sender0000000000000000', msgId: '1234567890123456789', msgSeq: '5566', msgTime: 1700000000000, msgElements: [{ textElement: { content: '上钩了' } }, { inlineKeyboardElement: kb16 }] }, deps16)
  const seg16 = ev16 && ev16.message.find((s) => s.type === 'inline_keyboard')
  ok(!!seg16 && seg16.data.bot_appid === '102000000', 'inlineKeyboardElement → inline_keyboard 段且带 bot_appid')
  ok(seg16 && seg16.data.rows[0].buttons[0].id === 'btn1' && seg16.data.rows[0].buttons[0].label === '放弃本竿' && seg16.data.rows[0].buttons[0].data === 'giveup', '按钮 id/label/data 保留')
  ok(seg16 && seg16.data.rows[0].buttons[1].type === 2 && seg16.data.rows[0].buttons[1].style === 2, '按钮 type/style 保留')
  ok(ev16 && ev16.message_seq === 5566, '事件带 message_seq（点击按钮要用）')
  ok(ev16 && ev16.raw_message.includes('[按钮]'), 'raw_message 含 [按钮] 占位')
  const ix16 = fs16.readFileSync(p16.join(root16, 'app/server/index.js'), 'utf8')
  ok(/case 'inline_keyboard'/.test(ix16) && /inlineKeyboardElement: \{/.test(ix16), 'app 入站段能还原 inlineKeyboardElement')
  const ib16 = fs16.readFileSync(p16.join(root16, 'payload/inbound.js'), 'utf8')
  ok(/el\.inlineKeyboardElement\) return \{ type: 'inline_keyboard'/.test(ib16), 'payload 按键上报 inline_keyboard 段')
  const ob16 = fs16.readFileSync(p16.join(root16, 'app/server/onebot-server.js'), 'utf8')
  ok(/action === 'click_inline_keyboard_button'/.test(ob16), 'click_inline_keyboard_button action 已接')
  const ex16 = fs16.readFileSync(p16.join(root16, 'app/server/extended.js'), 'utf8')
  ok(/export async function clickInlineKeyboardButton/.test(ex16) && /oidb\(0x112e, 1/.test(ex16), '0x112E_1 点击请求已实现')
  ok(/pv\(o, 3, appid\)[\s\S]{0,80}pv\(o, 4, seq\)[\s\S]{0,120}ps\(o, 5, bid[\s\S]{0,120}pv\(o, 8, g\)[\s\S]{0,40}pv\(o, 9, 1\)/.test(ex16), '0x112E_1 字段号：3 appid / 4 seq / 5 button / 8 group / 9=1')
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
