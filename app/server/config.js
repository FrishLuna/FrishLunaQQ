import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const ROOT = path.resolve(HERE, '..', '..')          // FrishLuna/
export const APP_DIR = path.join(ROOT, 'app')
export const DATA_DIR = path.join(APP_DIR, 'data')
export const WEB_DIR = path.join(APP_DIR, 'web')
export const PAYLOAD_DIR = path.join(ROOT, 'payload')
export const INJECTOR_DIR = path.join(ROOT, 'injector')
export const CFG_FILE = path.join(DATA_DIR, 'config.json')

export const DEFAULTS = {
  port: 5701,
  host: '127.0.0.1',
  /** QQ 可执行文件路径。留空则面板只显示「未设置」，需要在设置页手动选择 */
  qqExe: '',
  /** 打开面板时自动确保 QQ 在跑并注入（运行方式恒为「原生客户端 + 旁挂注入」） */
  autoStartQQ: true,
  autoInject: true,
  /** 命令前缀 */
  cmdPrefix: '#fl',
  /**
   * 禁止发送的群号（只拦「发」，收消息照常）。
   * 用来防手滑往不该打扰的群发东西，默认为空，自己按需填。
   */
  blockedGroups: [],
  /** 对外请求代理：system 系统代理 / none 不使用 / custom 自定义（地址见 httpProxy） */
  proxyMode: 'system',
  httpProxy: '',
  theme: 'dark',
  /** 内置 OneBot v11 协议端（onebot-server.js）：HTTP/WS 端口、令牌、反向 WS 列表 */
  obServerPort: 5760,
  obServerToken: '',
  /** 事件推送格式：v11（默认）/ v12 / both；单条连接可在网络矩阵里各自覆盖 */
  obEventFormat: 'v11',
  /** 发送后延迟回读历史，补发 message_sent 事件（外部框架可见本号发的消息）；关掉就回到「只推收到的」 */
  messageSentEcho: true,
  obServerReverse: [],
  obServerPost: [],
  /**
   * OneBot 监听地址。默认只听本机；AstrBot 跑在 Docker/另一台机器上时
   * 必须改成 0.0.0.0 或对应网卡地址，否则连不上。配合令牌使用。
   */
  obBindHost: '127.0.0.1',
  /**
   * 多实例固定账号：进程 HOME → QQ 号。
   * payload 刚登录时翻不到历史，get_login_info 会失败，两个号就会串 self_id
   * （查 A 返回 B）。这里配上之后按 /proc/<pid>/environ 的 HOME 直接认主。
   * 例：{ "/app": "2181445109", "/app/qq-acct2": "3998783585" }
   */
  uinByHome: {},
  /* 网络矩阵不设默认值：预置「有键的空矩阵」会被 start() 判成「用户显式禁用全部」，
     老配置升级后 OneBot 端口就不再按 obServerPort 自启。只有面板保存过矩阵才写此键。 */
  /** 访问令牌不在这里：见 data/auth.json（首次启动生成，打印到控制台） */
}

let cache = null

export function ensureDirs () {
  for (const d of [DATA_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }) } catch {}
  }
}

export function load () {
  if (cache) return cache
  ensureDirs()
  let raw = null
  try { raw = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')) } catch {}
  cache = Object.assign({}, DEFAULTS, raw || {})
  /* 老配置只存过 httpProxy：升级后按自定义代理处理 */
  if (raw && raw.proxyMode === undefined && String(raw.httpProxy || '').trim()) cache.proxyMode = 'custom'
  applyEnv(cache)
  // blockedGroups 允许写成数字/字符串混排，统一成字符串
  cache.blockedGroups = (cache.blockedGroups || []).map((x) => String(x).trim()).filter(Boolean)
  cache.port = Number(cache.port) || DEFAULTS.port
  return cache
}

// 容器/服务器部署用：环境变量优先于 config.json
function applyEnv (c) {
  if (process.env.FL_PANEL_HOST) c.host = process.env.FL_PANEL_HOST
  if (process.env.FL_PANEL_PORT) c.port = Number(process.env.FL_PANEL_PORT) || c.port
  if (process.env.FL_ONEBOT_PORT) c.obServerPort = Number(process.env.FL_ONEBOT_PORT) || c.obServerPort
}

export function save (patch) {
  const cur = load()
  const next = Object.assign({}, cur, patch || {})
  applyEnv(next)
  next.blockedGroups = (next.blockedGroups || []).map((x) => String(x).trim()).filter(Boolean)
  next.port = Number(next.port) || DEFAULTS.port
  ensureDirs()
  /* 原子替换：先写同目录临时文件再 rename。
     直接 open('w') 会先把旧配置截成 0 字节，写到一半失败（磁盘满 / 进程被杀）
     就只剩空文件，下次启动回落默认值，禁发名单与连接矩阵全部丢失。 */
  const tmp = CFG_FILE + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
  try {
    fs.renameSync(tmp, CFG_FILE)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
  cache = next
  return next
}

export function qqDir () {
  const exe = load().qqExe
  return path.dirname(exe)
}
