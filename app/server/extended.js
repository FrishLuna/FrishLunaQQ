import fs from 'node:fs'
import * as kernel from './kernel.js'
import * as uidmap from './uidmap.js'

/* protobuf 编解码（与 flash.js 同口径） */
function vi (n) {
  let v = Number(n)
  if (!isFinite(v) || v < 0) v = 0
  v = Math.floor(v)
  const out = []
  while (v >= 128) { out.push((v % 128) + 128); v = Math.floor(v / 128) }
  out.push(v)
  return out
}
function tag (f, w) { return vi(f * 8 + w) }
function pv (out, f, n, force) {
  if (n == null || (!force && Number(n) === 0)) return
  out.push(...tag(f, 0), ...vi(n))
}
function pb (out, f, bytes, force) {
  if (bytes == null) return
  if (bytes.length === 0 && !force) return
  const t = tag(f, 2)
  for (let i = 0; i < t.length; i++) out.push(t[i])
  const len = vi(bytes.length)
  for (let i = 0; i < len.length; i++) out.push(len[i])
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i])
}
function ps (out, f, s, force) {
  if (s == null || (s === '' && !force)) return
  pb(out, f, Buffer.from(String(s), 'utf8'), true)
}
function pm (out, f, build) { const inner = build(); pb(out, f, Buffer.from(inner), true) }
function hexToBuf (h) { return Buffer.from(String(h || ''), 'hex') }
function cat (...arrs) { return Buffer.concat(arrs.filter(Boolean)) }

function rd (buf) {
  const fields = new Map()
  let p = 0
  const u8 = buf instanceof Buffer ? buf : Buffer.from(buf || [])
  function varint () {
    let v = 0n
    let sh = 0n
    for (;;) {
      if (p >= u8.length) throw new Error('protobuf 截断')
      const b = u8[p++]
      v |= BigInt(b & 0x7f) << sh
      sh += 7n
      if (!(b & 0x80)) break
    }
    return v
  }
  while (p < u8.length) {
    const t = varint()
    const f = Number(t >> 3n)
    const w = Number(t & 7n)
    if (f === 0) break
    if (!fields.has(f)) fields.set(f, [])
    if (w === 0) { fields.get(f).push(varint()) } else if (w === 2) {
      const len = Number(varint())
      if (p + len > u8.length) throw new Error('protobuf 字段截断')
      fields.get(f).push(u8.subarray(p, p + len))
      p += len
    } else if (w === 5) { p += 4 } else if (w === 1) { p += 8 } else break
  }
  return {
    f (n) { const a = fields.get(n); return a && a.length ? a[a.length - 1] : null },
    all (n) { return fields.get(n) || [] },
    num (n) { const v = this.f(n); return v != null ? Number(v) : 0 },
    str (n) { const v = this.f(n); if (v == null) return ''; return Buffer.isBuffer(v) ? v.toString('utf8') : String(v) },
    msg (n) { const v = this.f(n); return v != null ? rd(v) : null }
  }
}

async function oidb (cmd, sub, bodyBuf, uinForm, wireName) {
  const r = await kernel.call('oidb_raw', {
    cmd, sub,
    body_hex: bodyBuf.toString('hex'),
    uin_form: !!uinForm,
    wire_name: wireName || ''
  }, 20000)
  if (!r.ok) throw new Error(`OIDB 0x${cmd.toString(16)}_${sub} 通道失败：${r.err || r.msg}`)
  const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
  if (d.errCode) throw new Error(`OIDB 0x${cmd.toString(16)}_${sub} 服务端拒（${d.errCode}）：${d.errMsg || ''}`)
  return hexToBuf(d.bodyHex)
}

async function ssoRaw (cmdName, bodyBuf) {
  const r = await kernel.call('sso_raw', { cmd: cmdName, body_hex: bodyBuf.toString('hex') }, 20000)
  if (!r.ok) throw new Error(`${cmdName} 通道失败：${r.err || r.msg}`)
  const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
  return hexToBuf(d.rawHex)
}

async function selfUin () {
  let uin = String(kernel.getSelfId() || '')
  if (!uin) {
    /* 面板刚重启时内存里的 uin 是空的：主动问一次内核并登记 */
    try {
      const r = await kernel.call('get_login_info', {}, 8000)
      if (r.ok) {
        let j = null
        try { j = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { j = null }
        const u = j && (j.uin || j.user_id)
        if (u) { kernel.setSelfId(u); uin = String(u) }
      }
    } catch {}
  }
  if (!uin) throw new Error('本号 uin 还没探到（QQ 刚启动时请稍候）')
  return uin
}

/** 好友 uid 解析：先翻好友表（uid 权威），再落 uidmap（消息反查） */
async function resolveUid (qq) {
  const s = String(qq ?? '').trim()
  if (!s) throw new Error('缺少 user_id')
  try {
    const r = await kernel.call('get_friend_list', {}, 15000)
    if (r.ok) {
      let d = null
      try { d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret } catch { d = null }
      const list = Array.isArray(d) ? d : (d && (d.list || d.friends || d.data)) || []
      /* 内核有时只回 uid 不回 QQ 号，这时用 uid 反解出 QQ 号再比 */
      const hit = list.find((f) => {
        const direct = f.uin ?? f.user_id
        if (direct && String(direct) === s) return true
        const decoded = uidmap.toQq(String(f.uid ?? ''))
        return !!decoded && String(decoded) === s
      })
      if (hit && hit.uid) return String(hit.uid)
    }
  } catch {}
  try { const u = uidmap.resolve(s); if (u && u.ok) return String(u.uid) } catch {}
  throw new Error(`${s} 的成员标识（uid）未知的：请确认对方是好友，或让对方先发一条消息`)
}

/** 群推荐卡片（0x8b7_5，uinForm）：服务端把群名片拼成 ark JSON 返回 */
export async function groupRecommendArk (groupId) {
  const g = Number(groupId)
  if (!g) throw new Error('缺少 group_id')
  const b = cat(
    (() => { const o = []; pv(o, 1, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, g); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 5, 1); return Buffer.from(o) })()
  )
  const body = await oidb(0x8b7, 5, b, true)
  const e = rd(body)
  const err = e.num(1)
  const ark = e.str(5)
  if (err && !ark) throw new Error(`群推荐卡片被服务端拒（${err}）`)
  if (!ark) throw new Error('服务端没返回卡片内容')
  return { ark }
}

/** 好友推荐卡片（0x12b6_0）：uin + 客户端固定 jump_url，服务端拼 ark JSON 返回 */
export async function buddyRecommendArk (userId, phoneNumber) {
  const u = Number(userId)
  if (!u) throw new Error('缺少 user_id')
  const jump = `mqqapi://card/show_pslcard?src_type=internal&source=sharecard&version=1&uin=${u}`
  const b = cat(
    (() => { const o = []; pv(o, 1, u); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 2, String(phoneNumber || '-') || '-'); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 3, jump); return Buffer.from(o) })()
  )
  const body = await oidb(0x12b6, 0, b, false)
  const ark = rd(body).str(1)
  if (!ark) throw new Error('服务端没返回卡片内容')
  return { ark }
}

/** 图文卡直发（0xdc2_34）：服务端直接把卡发进目标会话，本端无气泡无 message_id */
export async function tuwenArkSend ({ group_id, groupId, user_id, userId, title, desc, summary, jumpUrl, jump_url, previewUrl, preview_url }) {
  const g = groupId ?? group_id
  const u = userId ?? user_id
  const peerType = (g !== undefined && g !== null && g !== '') ? 1 : 0
  const targetId = Number(peerType ? g : u)
  if (!targetId) throw new Error('缺少 group_id 或 user_id')
  /* 图文卡走 OIDB 直发，绕过通用 translate 的名单检查，这里必须自己补一道 */
  if (peerType && kernel.isBlockedGroup(g)) throw new Error(`群 ${g} 已在禁止发送名单中，消息未发送`)
  const jump = jumpUrl || jump_url
  const preview = previewUrl || preview_url || ''
  if (!title || !desc || !jump) throw new Error('图文卡需要 title / desc / jump_url')
  const APPID = 100446242
  const content = cat(
    (() => { const o = []; pv(o, 1, 1); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 10, title); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 11, desc); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 12, String(summary || '[分享]')); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 13, jump); return Buffer.from(o) })(),
    (() => { const o = []; ps(o, 14, String(preview || '')); return Buffer.from(o) })()
  )
  const appInfo = cat(
    (() => { const o = []; pv(o, 1, APPID); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 3, 0, true); return Buffer.from(o) })(),
    (() => { const o = []; pm(o, 5, () => { const i = []; pv(i, 1, 1); return i }); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 11, targetId); return Buffer.from(o) })(),
    (() => { const o = []; pb(o, 12, content); return Buffer.from(o) })()
  )
  const meta = cat(
    (() => { const o = []; pv(o, 1, peerType, true); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, targetId); return Buffer.from(o) })()
  )
  const b = cat(
    (() => { const o = []; pb(o, 1, appInfo); return Buffer.from(o) })(),
    (() => { const o = []; pb(o, 2, meta); return Buffer.from(o) })()
  )
  await oidb(0xdc2, 34, b, false)
  return { sent: true, target: targetId, peer_type: peerType }
}

/* 小程序卡片的两套预设：appid 与图标都是服务端认应用用的，值不能改 */
const MINI_APPS = {
  bili: {
    appid: '1109937557',
    icon: 'http://miniapp.gtimg.cn/public/appicon/51f90239b78a2e4994c11215f4c4ba15_200.jpg'
  },
  weibo: {
    appid: '1109224783',
    icon: 'http://miniapp.gtimg.cn/public/appicon/35bbb44dc68e65194cfacfb206b8f1f7_200.jpg'
  }
}

/* 客户端自带的小程序 SDK 版本串，AdaptShareInfo 要它 */
const MINI_SDK_VERSION = 'V1_PC_MINISDK_99.99.99_1_APP_A'

/** 单个字符串字段 → 独立 Buffer（方便 cat 拼接） */
function strField (field, value) {
  const out = []
  ps(out, field, String(value ?? ''))
  return Buffer.from(out)
}

/** 小程序卡片（LightAppSvc.mini_app_share.AdaptShareInfo）：参数交给服务端拼 ark JSON */
export async function miniAppArk ({ type, title, desc, pic_url, picUrl, jump_url, jumpUrl }) {
  const kind = String(type || 'bili')
  const preset = MINI_APPS[kind]
  if (!preset) throw new Error(`不支持的小程序类型：${kind}（只有 bili / weibo）`)

  const body = cat(
    strField(2, preset.appid),
    strField(3, title || ''),
    strField(4, desc || ''),
    strField(9, picUrl || pic_url || ''),
    strField(11, jumpUrl || jump_url || ''),
    strField(12, preset.icon)
  )

  const sdk = []
  ps(sdk, 2, MINI_SDK_VERSION)
  const content = []
  pb(content, 4, body)
  const req = cat(Buffer.from(sdk), Buffer.from(content))

  const raw = await ssoRaw('LightAppSvc.mini_app_share.AdaptShareInfo', req)
  const resp = rd(raw)
  const jsonStr = resp.msg(4) ? resp.msg(4).str(2) : ''
  if (!jsonStr) throw new Error(`小程序卡片服务端没返回内容（status=${resp.num(2)} ${resp.str(3)}）`)
  let card = {}
  try { card = JSON.parse(jsonStr) } catch { throw new Error('服务端返回的不是合法 JSON 卡片') }

  const data = {}
  data.ver = card.ver
  data.prompt = card.prompt
  data.config = card.config
  data.app = card.appName
  data.view = card.appView
  data.miniappShareOrigin = 3
  data.miniappOpenRefer = '10002'
  data.meta = card.metaData
  return { data }
}

/** 全员禁言余量（0x8A7_0）：basic 三元组 1/2/1 是服务端校验写死的 */
export async function atAllRemain (groupId) {
  const g = Number(groupId)
  if (!g) throw new Error('缺少 group_id')
  const uin = Number(await selfUin())
  const b = cat(
    (() => { const o = []; pv(o, 1, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, 2); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 3, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 4, uin); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 5, g); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 12, 0, true); return Buffer.from(o) })()
  )
  const body = await oidb(0x8a7, 0, b, false)
  const e = rd(body)
  return {
    can_at_all: e.num(6) !== 0,
    remain_at_all_count_for_uin: e.num(2),
    remain_at_all_count_for_group: e.num(3)
  }
}

/** 群打卡（0xEB7_1）：wire 名大写是硬要求，必须原样发 */
export async function groupSign (groupId) {
  const g = Number(groupId)
  if (!g) throw new Error('缺少 group_id')
  const uin = await selfUin()
  const b = cat(
    (() => { const o = []; pm(o, 2, () => {
      const i = []
      ps(i, 1, uin)
      ps(i, 2, String(g))
      ps(i, 3, '9.0.90')
      return i
    }); return Buffer.from(o) })()
  )
  await oidb(0xeb7, 1, b, false, 'OidbSvcTrpcTcp.0xEB7_1')
  return { group_id: g, signed: true }
}

/* qun.qq.com web 侧（荣誉榜 / 打卡名单）：pskey + bkn，与 Qzone 同套路 */

function bknOf (pskey) {
  let acc = 5381
  for (let i = 0; i < pskey.length; i++) acc = (acc + (acc << 5) + pskey.charCodeAt(i)) & 0x7fffffff
  return acc
}

async function qunCookie () {
  const r = await kernel.call('get_pskey', { domains: ['qun.qq.com'] }, 20000)
  if (!r.ok) throw new Error(`pskey 通道失败：${r.err || r.msg}`)
  const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
  /* payload 回 {items:[{domain,pskey,expireTime}]} */
  const hit = (d && d.items || []).find((x) => x.domain === 'qun.qq.com')
  const pskey = hit && hit.pskey
  if (!pskey) throw new Error('拿不到 qun.qq.com 的 pskey（QQ 刚登录时请稍候重试）')
  const uin = await selfUin()
  const cookie = `uin=o${uin}; p_uin=o${uin}; p_skey=${pskey}`
  return { cookie, bkn: bknOf(pskey), uin }
}

function honorParse (html, type) {
  const m = /window\.__INITIAL_STATE__=(.*?);/.exec(html)
  if (!m || !m[1]) return []
  let j
  try { j = JSON.parse(m[1].trim()) } catch { return [] }
  const list = type === 1 ? j.talkativeList : j.actorList
  return Array.isArray(list) ? list : []
}

function honorRow (x) {
  return {
    user_id: x.uin ?? null,
    nickname: x.name ?? '',
    avatar: x.avatar ?? '',
    description: x.desc ?? ''
  }
}

/** 群荣誉榜：qun.qq.com/interactive/honorlist 页面内嵌 state 抓取 */
export async function groupHonorInfo (groupId, type) {
  const g = String(Number(groupId) || '')
  if (!g || g === '0') throw new Error('缺少 group_id')
  const t = String(type || 'all')
  const { cookie } = await qunCookie()
  const out = { group_id: Number(g), current_talkative: null, talkative_list: [], performer_list: [], legend_list: [], emotion_list: [] }
  const fetchType = async (n) => {
    const res = await fetch(`https://qun.qq.com/interactive/honorlist?gc=${g}&type=${n}`, {
      headers: { Cookie: cookie },
      signal: AbortSignal.timeout(20000)
    })
    if (!res.ok) throw new Error(`荣誉榜请求失败：HTTP ${res.status}`)
    return honorParse(await res.text(), n)
  }
  if (t === 'talkative' || t === 'all') {
    const list = await fetchType(1)
    if (list.length) { out.current_talkative = honorRow(list[0]); out.talkative_list = list.map(honorRow) }
  }
  if (t === 'performer' || t === 'all') out.performer_list = (await fetchType(2)).map(honorRow)
  if (t === 'legend' || t === 'all') out.legend_list = (await fetchType(3)).map(honorRow)
  if (t === 'emotion' || t === 'all') out.emotion_list = (await fetchType(6)).map(honorRow)
  return out
}

function yyyymmdd (d = new Date()) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
}

/** 群今日打卡名单：qun.qq.com trpc 接口；rank 服务端是 1,3,5… 歪刻度，需按 (r-1)/2+1 去偏。
 *  g_tk 只认 p_skey 算的（换 skey 算直接 403）；群今日无人打卡时服务端回 {page:[{offset,total:0}]}
 *  （没有 infos 键）——这是正常空结果，不是登录态失效。 */
export async function groupSignedList (groupId) {
  const g = String(Number(groupId) || '')
  if (!g || g === '0') throw new Error('缺少 group_id')
  const { cookie, bkn, uin } = await qunCookie()
  const res = await fetch(`https://qun.qq.com/v2/signin/trpc/GetDaySignedList?g_tk=${bkn}`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', Referer: 'https://qun.qq.com/', Origin: 'https://qun.qq.com' },
    body: JSON.stringify({ dayYmd: yyyymmdd(), offset: 0, limit: 100, uid: uin, groupId: g }),
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error(`打卡名单请求失败：HTTP ${res.status}`)
  const data = await res.json().catch(() => null)
  if (!data) throw new Error('打卡名单响应不是 JSON')
  const ret = (data.response && data.response.ret) || null
  if (data.retCode || (ret && ret.code && ret.code !== 'Succ')) {
    throw new Error(`打卡名单被拒：${data.retCode || ''} ${(ret && ret.code) || ''} ${(ret && ret.msg) || ''}`.trim())
  }
  const page = data.response && data.response.page && data.response.page[0]
  if (!page) throw new Error('打卡名单响应缺少 page')
  const infos = Array.isArray(page.infos) ? page.infos : []
  if (Number(page.total) > 0 && !infos.length) throw new Error(`打卡名单有 ${page.total} 条但没解析到 infos`)
  return infos.map((x) => ({
    user_id: Number(x.uid),
    nick: String(x.uidGroupNick || ''),
    time: Number(x.signedTimeStamp),
    rank: (Number(x.signInRank) - 1) / 2 + 1
  }))
}

/* 在线状态（trpc.qq_new_tech.status_svc.StatusService.SetStatus） */

async function setStatus (req) {
  const raw = await ssoRaw('trpc.qq_new_tech.status_svc.StatusService.SetStatus', req)
  const e = rd(raw)
  if (e.num(1)) throw new Error(`设置在线状态失败：${e.num(1)} ${e.str(2)}`)
  return true
}

/** 在线状态：status 1=在线 2=离开 3=隐身 4=忙碌 5=勿扰 6=Q我吧 等 */
export async function setOnlineStatus (status, extStatus, batteryStatus) {
  const s = Number(status)
  if (Number.isNaN(s)) throw new Error('缺少 status')
  const b = cat(
    (() => { const o = []; pv(o, 1, s, true); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, Number(extStatus) || 0); return Buffer.from(o) })(),
    Number(batteryStatus) > 0
      ? (() => { const o = []; pv(o, 3, Number(batteryStatus)); return Buffer.from(o) })()
      : null
  )
  await setStatus(Buffer.from(b))
  return { status: s }
}

/** 自定义在线状态：status=10 / extStatus=2000 是 QQ 定义的「有自定义状态」常量 */
export async function setDiyOnlineStatus (faceId, wording, faceType) {
  const b = cat(
    (() => { const o = []; pv(o, 1, 10, true); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, 2000, true); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 3, 0, true); return Buffer.from(o) })(),
    (() => { const o = []; pm(o, 4, () => {
      const i = []
      pv(i, 1, Number(faceId) || 0)
      ps(i, 2, String(wording || ''))
      pv(i, 3, Number(faceType) || 1)
      return i
    }); return Buffer.from(o) })()
  )
  await setStatus(Buffer.from(b))
  return { face_id: Number(faceId) || 0, wording: String(wording || '') }
}


/** 删好友（0x126B_0）：field2 套娃是服务端识别码，130/109/8/8/50 必须原样 */
export async function deleteFriend (userId, block) {
  const uid = await resolveUid(userId)
  const b = cat(
    (() => { const o = []; pm(o, 1, () => {
      const i = []
      ps(i, 1, uid)
      pm(i, 2, () => {
        const j = []
        pv(j, 1, 130)
        pv(j, 2, 109)
        pm(j, 3, () => { const k = []; pv(k, 1, 8); pv(k, 2, 8); pv(k, 3, 50); return k })
        return j
      })
      pv(i, 3, block ? 1 : 0, true)
      pv(i, 4, 1)
      return i
    }); return Buffer.from(o) })()
  )
  await oidb(0x126b, 0, b, false)
  return { user_id: Number(userId), uid, blocked: !!block }
}

/** 好友备注（0x912E_0）：scene=0 必须显式上 wire（StrangerRemarkSetWorker 口径） */
export async function setFriendRemark (userId, remark) {
  const uid = await resolveUid(userId)
  const r = String(remark ?? '')
  const b = cat(
    (() => { const o = []; pm(o, 1, () => {
      const i = []
      pm(i, 1, () => { const j = []; ps(j, 7, uid); return j })
      ps(i, 2, r)
      return i
    }); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, 0, true); return Buffer.from(o) })()
  )
  const body = await oidb(0x912e, 0, b, false)
  const e = rd(body)
  const err = e.msg(3)
  if (err && err.num(2)) throw new Error(`设置备注失败：${err.num(2)} ${err.str(3)}`)
  return { user_id: Number(userId), uid, remark: r }
}

/** 正在输入（0xCD4_1）：eventType 1=输入中 0=取消；只支持好友单聊 */
export async function setInputStatus (userId, eventType) {
  const uid = await resolveUid(userId)
  const b = cat(
    (() => { const o = []; pm(o, 1, () => {
      const i = []
      ps(i, 1, uid)
      pv(i, 2, 0)
      pv(i, 3, Number(eventType) || 0)
      return i
    }); return Buffer.from(o) })()
  )
  await oidb(0xcd4, 1, b, false)
  return { user_id: Number(userId), event_type: Number(eventType) || 0 }
}

/** 好友移动分组（0x1255_0，uinForm）：{1:uid, 2:分组id}。
 *  2001002 = 好友已在目标分组，按客户端口径当幂等成功。 */
export async function setFriendCategory (userId, categoryId) {
  const uid = await resolveUid(userId)
  const cid = Math.max(0, Math.floor(Number(categoryId) || 0))
  const b = cat(
    (() => { const o = []; ps(o, 1, uid); pv(o, 2, cid, true); return Buffer.from(o) })()
  )
  const r = await kernel.call('oidb_raw', { cmd: 0x1255, sub: 0, body_hex: b.toString('hex'), uin_form: true, wire_name: '' }, 20000)
  if (!r.ok) throw new Error('OIDB 0x1255_0 通道失败：' + (r.err || r.msg))
  const d = typeof r.ret === 'string' ? JSON.parse(r.ret) : r.ret
  if (d.errCode && Number(d.errCode) !== 2001002) {
    throw new Error(`移动分组失败（${d.errCode}）：${d.errMsg || ''}`)
  }
  return { user_id: Number(userId), uid, category_id: cid }
}

/* 机器人号段（0x496_0）：请求是顶层标量（无嵌套 req），f5=1 只拉配置、
   f6=1 类型；版本号可选，QQ 客户端发 0。 */
export function robotUinRangesBody () {
  const o = []
  pv(o, 5, 1)
  pv(o, 6, 1)
  pv(o, 7, 0, true)
  pv(o, 8, 0, true)
  return Buffer.from(o)
}

export function parseRobotRangesBody (buf) {
  const cfg = rd(buf).msg(5)
  if (!cfg) throw new Error('0x496_0 回包缺机器人号段配置')
  const version = cfg.num(1)
  const ranges = cfg.all(2).map((raw) => {
    const r = rd(raw)
    return { min: r.num(1), max: r.num(2) }
  })
  if (!ranges.length) throw new Error('0x496_0 回包没有任何号段')
  return { version, ranges }
}

export async function robotUinRanges () {
  const body = await oidb(0x496, 0, robotUinRangesBody(), false)
  return parseRobotRangesBody(body)
}

/** 资料赞详情（0x7ED_12 他人 / 0x7ED_13 本号）：返回累计/今日赞与最近点赞人。
 *  field1 是 repeated string（uid 单元素）。 */
export async function profileLike (userId, start, limit) {
  const uin = await selfUin()
  const isSelf = String(userId ?? '') === uin
  const uid = await resolveUid(userId)
  const uidBuf = Buffer.from(uid, 'utf8')
  const b = cat(
    (() => { const o = []; pb(o, 1, uidBuf, true); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 2, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 3, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 4, 0, true); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 101, 1); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 102, Number(start) || 0); return Buffer.from(o) })(),
    (() => { const o = []; pv(o, 103, Number(limit) || 10); return Buffer.from(o) })()
  )
  const body = await oidb(0x7ed, isSelf ? 13 : 12, b, false)
  const e = rd(body)
  const info = e.msg(1)
  if (!info) throw new Error('服务端没返回资料赞数据')
  const mapUser = (u) => ({
    uid: u.str(1),
    src: u.num(2),
    count: u.num(4),
    gift_count: u.num(5),
    nick: u.str(101),
    gender: u.num(102),
    age: u.num(103)
  })
  const fav = info.msg(3)
  const vote = info.msg(4)
  return {
    uid,
    is_self: isSelf,
    time: info.num(2),
    favorite_info: {
      total_count: fav ? fav.num(1) : 0,
      last_time: fav ? fav.num(2) : 0,
      today_count: fav ? fav.num(3) : 0,
      user_list: fav ? fav.all(4).map((x) => mapUser(rd(x))) : []
    },
    vote_info: {
      total_count: vote ? vote.num(1) : 0,
      new_count: vote ? vote.num(2) : 0,
      new_nearby_count: vote ? vote.num(3) : 0,
      last_time: vote ? vote.num(4) : 0,
      user_list: vote ? vote.all(5).map((x) => mapUser(rd(x))) : []
    }
  }
}
/* ============ 补齐：群标签 / 管理员权限 / 群文件夹 / 群分享 / 可疑好友 / 杂项 / 系统表情 ============ */

async function resolveGroupUid (groupId, userId) {
  const s = String(userId ?? '').trim()
  if (/^u_/.test(s)) return s
  if (!/^\d{5,12}$/.test(s)) throw new Error('需要 QQ 号')
  try {
    const u = uidmap.resolve(s)
    if (u && u.ok && u.uid) return String(u.uid)
  } catch {}
  try {
    const r = await kernel.call('groupMembersOidb', { id: String(groupId) }, 20000)
    if (r.ok) {
      let d = r.ret
      try { d = typeof d === 'string' ? JSON.parse(d) : d } catch {}
      const arr = Array.isArray(d) ? d : (d && d.list) || []
      const hit = arr.find((m) => String(m.uin ?? m.qq ?? m.user_id ?? '') === s)
      if (hit && hit.uid) return String(hit.uid)
    }
  } catch {}
  throw new Error('未找到群成员 ' + s + ' 的成员标识')
}

let _selfUidCache = ''
async function selfUid () {
  if (_selfUidCache) return _selfUidCache
  const uin = String(await selfUin())
  try {
    const u = uidmap.resolve(uin)
    if (u && u.ok && u.uid) { _selfUidCache = String(u.uid); return _selfUidCache }
  } catch {}
  const r = await kernel.call('find_uid', { uin }, 8000)
  if (r.ok) {
    let d = r.ret
    try { d = typeof d === 'string' ? JSON.parse(d) : d } catch {}
    if (d && /^u_/.test(String(d.uid || ''))) {
      _selfUidCache = String(d.uid)
      return _selfUidCache
    }
  }
  throw new Error('未能获取当前账号的成员标识')
}

/* 群资料标签（0x967C_0 读 / 0x967D_0 加 / 0x967E_0 删），按 group_class 分类操作 */
export async function groupTags (groupClass) {
  const gc = Number(groupClass)
  if (!Number.isInteger(gc) || gc < 0) throw new Error('group_class 不合法')
  const o = []
  pv(o, 1, gc, true)
  const body = await oidb(0x967c, 0, Buffer.from(o), false)
  const e = rd(body)
  return {
    tags: e.all(1).map((raw) => {
      const t = rd(raw)
      return { id: t.num(1), name: t.str(2), type: t.num(3) }
    })
  }
}

export async function addGroupTag (groupClass, name) {
  const gc = Number(groupClass)
  const nm = String(name ?? '').trim()
  if (!Number.isInteger(gc) || gc < 0) throw new Error('group_class 不合法')
  if (!nm) throw new Error('标签名不能为空')
  const o = []
  pv(o, 1, gc, true)
  ps(o, 2, nm, true)
  await oidb(0x967d, 0, Buffer.from(o), false)
  return { ok: true }
}

export async function deleteGroupTag (groupClass, name) {
  const gc = Number(groupClass)
  const nm = String(name ?? '').trim()
  if (!Number.isInteger(gc) || gc < 0) throw new Error('group_class 不合法')
  if (!nm) throw new Error('标签名不能为空')
  const o = []
  pv(o, 1, gc, true)
  ps(o, 2, nm, true)
  await oidb(0x967e, 0, Buffer.from(o), false)
  return { ok: true }
}

/* 管理员接收加群验证消息状态（0xFE7_4 读 / 0x904_1 写） */
export async function adminReceiveVerify (groupId, userId) {
  const g = Number(groupId)
  if (!g) throw new Error('缺少 group_id')
  const uid = await resolveGroupUid(g, userId)
  const o = []
  pv(o, 1, g)
  pv(o, 2, 3, true)
  pv(o, 3, 0, true)
  const flt = []
  pv(flt, 104, 1, true)
  pb(o, 4, Buffer.from(flt))
  const mem = []
  ps(mem, 2, uid, true)
  pb(o, 5, Buffer.from(mem))
  const body = await oidb(0xfe7, 4, Buffer.from(o), false)
  const e = rd(body)
  const members = e.all(2).map((raw) => rd(raw))
  for (const m of members) {
    const ident = m.msg(1)
    if (!ident || ident.str(2) !== uid) continue
    if (m.f(104) == null) return null
    return (m.num(104) & 64) === 0
  }
  throw new Error('管理员验证状态响应中没有目标成员')
}

export async function setAdminReceiveVerify (groupId, userId, enable) {
  const g = Number(groupId)
  const u = Number(userId)
  if (!g || !u) throw new Error('需要 group_id 和 user_id')
  const op = []
  pv(op, 1, u)
  pv(op, 2, 1)
  pv(op, 3, enable ? 1 : 0, true)
  const o = []
  pv(o, 1, g)
  pb(o, 2, Buffer.from(op))
  const body = await oidb(0x904, 1, Buffer.from(o), true)
  const e = rd(body)
  if (e.num(1) && e.num(1) !== g) throw new Error('响应群号不匹配')
  const res = e.msg(2)
  if (!res || !res.all(1).some((x) => Number(x) === u)) throw new Error('服务端未确认目标管理员')
  return { ok: true }
}

/* 管理员权限（0x9164_2 读 / 0x9C1C_2 写）：撤回成员消息、移除成员（含每日上限） */
export async function groupAdminPermissions (groupId, userId) {
  const g = Number(groupId)
  const u = Number(userId)
  if (!g || !u) throw new Error('需要 group_id 和 user_id')
  const flt = []
  pb(flt, 52, Buffer.from([1]), true)
  const o = []
  pv(o, 1, g)
  pv(o, 2, u)
  pb(o, 4, Buffer.from(flt))
  const body = await oidb(0x9164, 2, Buffer.from(o), true)
  const e = rd(body)
  const member = e.all(3).map((raw) => rd(raw)).find((m) => m.num(1) === u)
  const out = {
    group_id: g,
    user_id: u,
    recall_member_message: null,
    kick_member: null,
    kick_member_per_day: null,
    receive_verify: null
  }
  if (member) {
    const ext = member.msg(3)
    const perms = ext ? ext.msg(52) : null
    for (const item of perms ? perms.all(1).map((raw) => rd(raw)) : []) {
      const id = item.num(1)
      const value = item.num(2)
      const enabled = value === 0 ? null : value === 1
      if (id === 2) out.recall_member_message = enabled
      else if (id === 1) {
        out.kick_member = enabled
        if (enabled) {
          const extra = item.f(3)
          if (Buffer.isBuffer(extra)) out.kick_member_per_day = rd(extra).num(1)
        }
      }
    }
  }
  try { out.receive_verify = await adminReceiveVerify(g, u) } catch {}
  return out
}

export async function setGroupAdminPermissions (groupId, userId, patch) {
  const g = Number(groupId)
  const u = Number(userId)
  const p = patch || {}
  if (!g || !u) throw new Error('需要 group_id 和 user_id')
  const hasRecall = p.recall_member_message !== undefined
  const hasKick = p.kick_member !== undefined
  if (!hasRecall && !hasKick) throw new Error('至少要指定 recall_member_message 或 kick_member')
  const perDay = p.kick_member_per_day
  if (p.kick_member === true) {
    if (perDay === undefined || ![0, 5, 10, 20, 50, 100, 200].includes(Number(perDay))) {
      throw new Error('开启 kick_member 时 kick_member_per_day 只能是 0/5/10/20/50/100/200')
    }
  } else if (perDay !== undefined) {
    throw new Error('kick_member_per_day 仅在 kick_member=true 时可用')
  }
  const o = []
  pv(o, 1, g)
  pv(o, 2, u)
  if (hasKick) {
    const item = []
    pv(item, 1, 1)
    pv(item, 2, p.kick_member ? 1 : 2)
    if (p.kick_member) {
      const ex = []
      pv(ex, 1, Number(perDay), true)
      pb(item, 3, Buffer.from(ex), true)
    }
    pb(o, 3, Buffer.from(item))
  }
  if (hasRecall) {
    const item = []
    pv(item, 1, 2)
    pv(item, 2, p.recall_member_message ? 1 : 2)
    pb(o, 3, Buffer.from(item))
  }
  await oidb(0x9c1c, 2, Buffer.from(o), false)
  return { ok: true }
}

/* 群备注（0xF16_1，仅本账号可见） */
export async function setGroupRemark (groupId, remark) {
  const g = Number(groupId)
  if (!g) throw new Error('缺少 group_id')
  const inner = []
  pv(inner, 1, g)
  ps(inner, 3, String(remark ?? ''), true)
  const o = []
  pb(o, 1, Buffer.from(inner))
  pv(o, 12, 0, true)
  await oidb(0xf16, 1, Buffer.from(o), false)
  return { ok: true }
}

/* 群文件夹：删除（0x6D7_1）/ 重命名（0x6D7_2），uinForm=1 */
function ensureFolderResult (e, field, label) {
  const r = e.msg(field)
  if (!r) throw new Error(label + '响应缺少结果段')
  const rc = r.num(1)
  if (rc) throw new Error(label + '失败：' + rc + ' ' + (r.str(2) || r.str(3) || ''))
}

export async function deleteGroupFileFolder (groupId, folderId) {
  const g = Number(groupId)
  const fid = String(folderId ?? '').trim()
  if (!g) throw new Error('缺少 group_id')
  if (!fid) throw new Error('缺少 folder_id')
  const del = []
  pv(del, 1, g)
  ps(del, 3, fid, true)
  const o = []
  pb(o, 2, Buffer.from(del))
  const body = await oidb(0x6d7, 1, Buffer.from(o), true)
  ensureFolderResult(rd(body), 2, '删除群文件夹')
  return { ok: true }
}

export async function renameGroupFileFolder (groupId, folderId, newName) {
  const g = Number(groupId)
  const fid = String(folderId ?? '').trim()
  const nm = String(newName ?? '').trim()
  if (!g) throw new Error('缺少 group_id')
  if (!fid) throw new Error('缺少 folder_id')
  if (!nm) throw new Error('缺少 new_folder_name')
  const ren = []
  pv(ren, 1, g)
  ps(ren, 3, fid, true)
  ps(ren, 4, nm, true)
  const o = []
  pb(o, 3, Buffer.from(ren))
  const body = await oidb(0x6d7, 2, Buffer.from(o), true)
  ensureFolderResult(rd(body), 3, '重命名群文件夹')
  return { ok: true }
}

/* 转存群文件（0x6D9_0）：临时群文件转成永久群文件 */
export async function transGroupFile (groupId, fileId) {
  const g = Number(groupId)
  const fid = String(fileId ?? '').trim()
  if (!g) throw new Error('缺少 group_id')
  if (!fid) throw new Error('缺少 file_id')
  const tf = []
  pv(tf, 1, g)
  pv(tf, 2, 7)
  pv(tf, 3, 102)
  ps(tf, 4, fid, true)
  const o = []
  pb(o, 1, Buffer.from(tf))
  const body = await oidb(0x6d9, 0, Buffer.from(o), false)
  const r = rd(body).msg(1)
  if (!r) throw new Error('转存群文件响应缺少结果段')
  const rc = r.num(1)
  if (rc) throw new Error('转存群文件失败：' + rc + ' ' + (r.str(2) || r.str(3) || ''))
  return { ok: true }
}

/* 私聊文件下载直链（0xE37_1200）：需 fileId + fileHash（可空） */
export async function getPrivateFileUrl (fileId, fileHash) {
  const fid = String(fileId ?? '').trim()
  if (!fid) throw new Error('缺少 file_id')
  const uid = await selfUid()
  const inner = []
  ps(inner, 10, uid, true)
  ps(inner, 20, fid, true)
  pv(inner, 30, 2, true)
  if (fileHash) ps(inner, 60, String(fileHash))
  const o = []
  pv(o, 1, 1200)
  pv(o, 2, 1)
  pb(o, 14, Buffer.from(inner))
  pv(o, 101, 3)
  pv(o, 102, 103)
  pv(o, 200, 1)
  pb(o, 99999, Buffer.from([0xc0, 0x85, 0x2c, 0x01]), true)
  const body = await oidb(0xe37, 1200, Buffer.from(o), false)
  const e = rd(body)
  const b = e.msg(14)
  const res = b ? b.msg(30) : null
  const server = res ? res.str(20) : ''
  const port = res ? res.num(40) : 0
  const url = res ? res.str(50) : ''
  if (!server || !port || !url) throw new Error('私聊文件直链响应不完整')
  return { url: `http://${server}:${port}${url}&isthumb=0` }
}

/* 群分享链接（0x9060_3） */
export async function groupShareLink (groupId, needShortUrl = true, additionalParam = '') {
  const g = Number(groupId)
  if (!g) throw new Error('缺少 group_id')
  const grp = []
  pv(grp, 1, g)
  if (additionalParam) ps(grp, 3, String(additionalParam))
  pv(grp, 4, needShortUrl === false ? 0 : 1, true)
  const o = []
  pv(o, 1, 2)
  pb(o, 12, Buffer.from(grp))
  const body = await oidb(0x9060, 3, Buffer.from(o), true)
  const e = rd(body)
  const gr = e.msg(12)
  const url = gr ? gr.str(1) : ''
  if (!url) throw new Error('群分享链接响应为空')
  return { url }
}

/* 可疑好友申请（0xD69_0 列表；0xD72_0 同意；0xD69_0 field1=3 拒绝） */
export async function doubtFriends (count = 50, cookie = '') {
  const n = Math.max(0, Number(count) || 50)
  const inner = []
  pv(inner, 1, n, true)
  if (cookie) ps(inner, 2, String(cookie))
  const o = []
  pv(o, 1, 1)
  pb(o, 2, Buffer.from(inner))
  const body = await oidb(0xd69, 0, Buffer.from(o), true)
  const e = rd(body)
  const b = e.msg(2)
  const list = b ? b.all(1) : []
  return list.map((raw) => {
    const it = rd(raw)
    const f1 = it.f(1)
    let uid = ''
    let uin = 0
    if (Buffer.isBuffer(f1)) uid = f1.toString('utf8')
    else if (f1 != null) uin = Number(f1)
    return {
      uid,
      user_id: uin,
      nick: it.str(2),
      age: it.num(3),
      sex: it.num(4),
      msg: it.str(5),
      source: it.str(6),
      reason: it.str(7),
      reqTime: it.f(8) != null ? it.num(8) : 0,
      group_code: it.f(9) != null ? String(it.num(9)) : ''
    }
  })
}

export async function handleDoubtFriendRequest (flag, approve = true) {
  const uid = String(flag ?? '').trim()
  if (!uid || uid === '0') throw new Error('flag/uid 不能为空')
  if (approve) {
    const self = await selfUid()
    const o = []
    ps(o, 1, self, true)
    ps(o, 2, uid, true)
    pv(o, 3, 0, true)
    await oidb(0xd72, 0, Buffer.from(o), false)
  } else {
    const inner = []
    ps(inner, 1, uid, true)
    const o = []
    pv(o, 1, 3)
    pb(o, 3, Buffer.from(inner))
    await oidb(0xd69, 0, Buffer.from(o), true)
  }
  return { ok: true }
}

/* 英译中（0x990_2） */
export async function translateEn2Zh (words) {
  const arr = (Array.isArray(words) ? words : []).map(String)
  if (!arr.length) return { words: [] }
  const tr = []
  ps(tr, 1, 'en', true)
  ps(tr, 2, 'zh', true)
  for (const w of arr) ps(tr, 3, w, true)
  const o = []
  pb(o, 2, Buffer.from(tr))
  pv(o, 10, 1, true)
  pv(o, 12, 1, true)
  const body = await oidb(0x990, 2, Buffer.from(o), false)
  const e = rd(body)
  const r = e.msg(2)
  if (!r) throw new Error('翻译响应为空')
  return {
    words: r.all(6).map((x) => (Buffer.isBuffer(x) ? x.toString('utf8') : String(x)))
  }
}

/* 服务端 OCR（0xE07_0），image 需为 http(s) 地址 */
export async function ocrImage (imageUrl) {
  const url = String(imageUrl ?? '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error('需要 http(s) 图片地址')
  const rb = []
  ps(rb, 1, url, true)
  const o = []
  pv(o, 1, 1)
  pv(o, 2, 0, true)
  pv(o, 3, 1)
  pb(o, 10, Buffer.from(rb))
  const body = await oidb(0xe07, 0, Buffer.from(o), false)
  const e = rd(body)
  const rc = e.num(1)
  if (rc) throw new Error('OCR 失败：' + rc + ' ' + (e.str(2) || e.str(3) || ''))
  const rsp = e.msg(10)
  const texts = []
  if (rsp) {
    for (const raw of rsp.all(1)) {
      const d = rd(raw)
      const pg = d.msg(3)
      texts.push({
        text: d.str(1),
        confidence: d.num(2),
        coordinates: pg ? pg.all(1).map((c) => { const cc = rd(c); return { x: cc.num(1), y: cc.num(2) } }) : []
      })
    }
  }
  return { texts, language: rsp ? rsp.str(2) : '' }
}

/* 数据库解密密钥（0xCDE_2）：db_path 读 0x2f 起 128 字节作为 salt */
export async function requestDecryptKey (dbPath) {
  const p = String(dbPath ?? '').trim()
  if (!p) throw new Error('缺少 db_path')
  let buf
  try { buf = fs.readFileSync(p) } catch { throw new Error('读不到数据库文件：' + p) }
  if (buf.length < 0xaf) throw new Error('数据库文件过短')
  const salt = buf.subarray(0x2f, 0xaf).toString('utf8')
  if (!/^[0-9a-fA-F]{128}$/.test(salt)) throw new Error('db_salt 非法（应为 128 位十六进制）')
  const info = []
  ps(info, 1, salt.toLowerCase(), true)
  const o = []
  pb(o, 2, Buffer.from(info))
  const body = await oidb(0xcde, 2, Buffer.from(o), false)
  const e = rd(body)
  const inf = e.msg(2)
  const key = inf ? inf.str(1) : ''
  if (!key) throw new Error('解密密钥响应为空')
  return { db_key: key }
}

/* 点击内联键盘按钮（0x112E_1） */
export async function clickInlineKeyboardButton (groupId, botAppid, buttonId, callbackData, msgSeq) {
  const g = Number(groupId)
  const appid = Number(botAppid)
  const seq = Number(msgSeq)
  const bid = String(buttonId ?? '').trim()
  if (!g) throw new Error('缺少 group_id')
  if (!appid) throw new Error('缺少 bot_appid')
  if (!seq) throw new Error('缺少 msg_seq')
  if (!bid) throw new Error('缺少 button_id')
  const o = []
  pv(o, 3, appid)
  pv(o, 4, seq)
  ps(o, 5, bid, true)
  if (callbackData) ps(o, 6, String(callbackData))
  pv(o, 7, 0, true)
  pv(o, 8, g)
  pv(o, 9, 1)
  const body = await oidb(0x112e, 1, Buffer.from(o), false)
  const e = rd(body)
  return {
    result: e.num(3),
    errMsg: e.str(5),
    status: 0,
    promptText: e.str(4),
    promptType: 0,
    promptIcon: 0
  }
}

/* 系统表情目录（0x9154_1 全量 / 0x9155_1 单个） */
let sysFaceCache = { at: 0, packs: [] }

function parseSysFaceEmoji (raw) {
  const e = rd(raw)
  const urlMsg = e.msg(8)
  const numOrNull = (f) => (e.f(f) != null ? e.num(f) : null)
  const out = {
    q_sid: e.str(1),
    q_des: e.str(2),
    em_code: e.str(3),
    q_cid: numOrNull(4),
    ani_sticker_type: numOrNull(5),
    ani_sticker_pack_id: numOrNull(6),
    ani_sticker_id: numOrNull(7),
    url: urlMsg && urlMsg.str(1) ? urlMsg.str(1) : null,
    emoji_name_alias: e.all(9).map((x) => (Buffer.isBuffer(x) ? x.toString('utf8') : String(x))),
    ani_sticker_width: numOrNull(13),
    ani_sticker_height: numOrNull(14),
    is_super: false
  }
  out.is_super = out.ani_sticker_type != null && out.ani_sticker_type > 0
  return out
}

function sysFaceLookup (faceId) {
  const id = String(faceId)
  for (const pack of sysFaceCache.packs) {
    for (const f of pack.emojis) if (f.q_sid === id) return f
  }
  return null
}

export async function sysFaces (refresh = false) {
  if (!refresh && sysFaceCache.packs.length && Date.now() - sysFaceCache.at < 24 * 3600 * 1000) {
    return { packs: sysFaceCache.packs }
  }
  const o = []
  pv(o, 1, 0, true)
  pv(o, 2, 7)
  pv(o, 3, 0, true)
  const body = await oidb(0x9154, 1, Buffer.from(o), false)
  const e = rd(body)
  const packs = []
  for (const [field, defName] of [[2, ''], [3, ''], [4, 'MagicFace']]) {
    const content = e.msg(field)
    if (!content) continue
    for (const rawList of content.all(1)) {
      const lst = rd(rawList)
      const emojis = lst.all(2).map((raw) => parseSysFaceEmoji(raw)).filter((x) => x.q_sid)
      packs.push({ pack_name: lst.str(1) || defName, emojis })
    }
  }
  sysFaceCache = { at: Date.now(), packs }
  return { packs }
}

export async function sysFaceEntity (faceId, refresh = false) {
  const id = String(faceId)
  if (!/^\d+$/.test(id)) throw new Error('face_id 不合法')
  if (refresh || !sysFaceCache.packs.length) await sysFaces(!!refresh)
  const cached = sysFaceLookup(id)
  if (cached) return cached
  const o = []
  ps(o, 1, id, true)
  const body = await oidb(0x9155, 1, Buffer.from(o), false)
  const em = rd(body).f(1)
  if (!Buffer.isBuffer(em)) return null
  return parseSysFaceEmoji(em)
}

export async function sysFaceSearch (query) {
  const q = String(query ?? '').trim().toLowerCase()
  if (!q) return { faces: [] }
  if (!sysFaceCache.packs.length) await sysFaces(false)
  const out = []
  for (const pack of sysFaceCache.packs) {
    for (const f of pack.emojis) {
      const hit = String(f.q_sid).includes(q) ||
        String(f.q_des).toLowerCase().includes(q) ||
        String(f.em_code).toLowerCase().includes(q) ||
        (f.emoji_name_alias || []).some((a) => String(a).toLowerCase().includes(q)) ||
        String(pack.pack_name).toLowerCase().includes(q)
      if (hit) out.push(f)
    }
  }
  return { faces: out }
}
