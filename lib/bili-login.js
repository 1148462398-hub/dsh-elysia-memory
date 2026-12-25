/**
 * lib/bili-login.js —— B站扫码登录（纯 Node，零 npm 依赖）
 * ============================================================================
 * 流程照 YOYOLnFu/dsh-bili-pond 的 lib/login.mjs（实测跑通过的那条）：
 *   ① GET  https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header
 *      → data.url（手机扫的链接）+ data.qrcode_key（轮询用的钥匙）
 *   ② 手机扫码后轮询 .../qrcode/poll?qrcode_key=…
 *      data.code：86101 未扫 / 86090 已扫待确认 / 0 成功 / 86038 过期
 *   ③ ⭐ **登录凭证在轮询响应的 `Set-Cookie` 头里**。
 *      成功时 `data.url` 里没有 SESSDATA —— 那是别的域名（游戏票）的地址，
 *      去 url 里找凭证会永远拿到空值。这个坑踩过一次，所以这里只认 Set-Cookie。
 *   ④ 落盘成四件套：sessdata / biliJct / buvid3 / dedeuserId（+ savedAt）。
 *
 * 设计约束：
 *   - 所有导出函数**绝不抛异常**：网络层失败一律降级成 { ok:false, reason }，
 *     文件层失败返回 null / false。采集/登录失败不能把宿主拖崩。
 *   - 轮询**不做循环**：一次调用只查一次，节奏由调用方控制（B 站自己约 2 秒一次）。
 *   - 每个请求 10 秒超时（AbortController），`fetchImpl` 可注入，测试里不发真请求。
 *   - 二维码：用 vendored 的 qrcode browser 构建（MIT）通过 createRequire 动态加载；
 *     加载失败就降级成「只给 url + qrNote」，前端可显示成可点链接/文本。
 *   - 必须带常见浏览器 UA：默认的 undici UA 会被 B 站风控直接拒掉。
 */
import { createRequire } from 'node:module'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const require = createRequire(import.meta.url)

/** 常见浏览器 UA —— 缺了会用 undici 默认 UA，B 站直接风控 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

const DEFAULT_HEADERS = {
  'User-Agent': BROWSER_UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  Referer: 'https://www.bilibili.com/'
}

const GENERATE_URL = 'https://passport.bilibili.com/x/passport-login/web/qrcode/generate?source=main-fe-header'
const pollUrl = (key) =>
  'https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=' +
  encodeURIComponent(key) +
  '&source=main-fe-header'

/** 拿不到 buvid3 时的补救来源（非致命）。buvid3 是 B 站设备指纹，很多接口会校验 */
const FINGERPRINT_URL = 'https://api.bilibili.com/x/frontend/finger/spi'

/** 单次请求超时：B 站接口偶尔会挂住，10 秒足够且不会让 UI 干等太久 */
const TIMEOUT_MS = 10_000

/** 二维码有效期：B 站官方是 3 分钟，接口不返回 TTL，只能按官方时长估算 */
const QR_TTL_MS = 3 * 60 * 1000

const CREDENTIAL_FILE = 'bili_cookie.json'

/** 轮询状态码 → 对外状态。0 单独处理（要解析凭证） */
const POLL_STATUS = {
  86101: 'pending',
  86090: 'scanned',
  86038: 'expired'
}

/** 四个 cookie 的官方名字 → 对外字段名（大小写按 B 站的写法，别改） */
const COOKIE_FIELDS = {
  SESSDATA: 'sessdata',
  bili_jct: 'biliJct',
  buvid3: 'buvid3',
  DedeUserID: 'dedeuserId'
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function messageOf (err) {
  return err && err.message ? err.message : String(err)
}

/** logger 兼容对象式与函数式；logger 自己抛错也不能把主流程带崩 */
function log (logger, level, text) {
  try {
    if (!logger) return
    if (typeof logger === 'function') return logger(text)
    if (typeof logger[level] === 'function') logger[level](text)
  } catch {
    /* 日志永远不该影响登录 */
  }
}

/**
 * 统一 GET + JSON。返回 { ok, body, res } 或 { ok:false, reason }。
 * `redirect: 'manual'` 由调用方决定：轮询时不想跟随跳转，避免把凭证丢在中间响应里。
 */
async function getJson (url, { fetchImpl, logger, redirect } = {}) {
  const doFetch = fetchImpl || globalThis.fetch
  if (typeof doFetch !== 'function') {
    return { ok: false, reason: '当前环境没有可用的 fetch（需要 Node 18+，或注入 fetchImpl）' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await doFetch(url, {
      method: 'GET',
      headers: { ...DEFAULT_HEADERS },
      signal: controller.signal,
      ...(redirect ? { redirect } : {})
    })

    if (!res || !res.ok) {
      return { ok: false, reason: `HTTP ${res && res.status !== undefined ? res.status : '未知'}` }
    }

    let body
    try {
      body = await res.json()
    } catch {
      return { ok: false, reason: '响应不是合法 JSON' }
    }
    return { ok: true, body, res }
  } catch (err) {
    const aborted = err && err.name === 'AbortError'
    log(logger, 'warn', `[bili-login] 请求失败：${aborted ? '超时' : messageOf(err)}`)
    return {
      ok: false,
      reason: aborted ? `请求超时（${TIMEOUT_MS / 1000} 秒）` : `网络错误：${messageOf(err)}`
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 把 Set-Cookie 统一取成数组。
 * 两种出口都要兼容：
 *   - 有 headers.getSetCookie?.()（Node 20+/undici）：直接是数组；
 *   - 只有 headers.get('set-cookie')：undici 会把多个 Set-Cookie 用 ", " 合并成一条字符串。
 *     注意 Expires=Wed, 17 Jul 2024 … 里也有逗号，所以不能用 split(',') 硬切。
 */
function listSetCookies (headers) {
  if (!headers) return []
  try {
    if (typeof headers.getSetCookie === 'function') {
      const list = headers.getSetCookie()
      if (Array.isArray(list) && list.length) return list
    }
    const raw = typeof headers.get === 'function' ? headers.get('set-cookie') : null
    if (Array.isArray(raw)) return raw
    if (typeof raw === 'string' && raw.trim()) {
      // 只在「逗号 + cookie 名=」处切；日期里的逗号后面跟的是数字/空格，不会命中
      return raw.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/)
    }
  } catch {
    /* headers 实现不标准就当没有 */
  }
  return []
}

/** 从 Set-Cookie 数组里抠出四件套；值已经是 URL 编码，原样保留，不要解码 */
function pickCredentials (cookieList) {
  const jar = { sessdata: '', biliJct: '', buvid3: '', dedeuserId: '' }
  for (const raw of cookieList) {
    const first = String(raw).split(';')[0] || ''
    const eq = first.indexOf('=')
    if (eq <= 0) continue
    const name = first.slice(0, eq).trim()
    const value = first.slice(eq + 1).trim()
    if (COOKIE_FIELDS[name]) jar[COOKIE_FIELDS[name]] = value
  }
  return jar
}

/** 成功但 Set-Cookie 里没有 buvid3 时，用指纹接口补一张（失败就算了，不阻断） */
async function fillBuvid3 (credentials, { fetchImpl, logger } = {}) {
  if (credentials.buvid3) return credentials
  const r = await getJson(FINGERPRINT_URL, { fetchImpl, logger })
  const value = r.ok && r.body && r.body.data ? r.body.data.b_3 : ''
  if (typeof value === 'string' && value) credentials.buvid3 = value
  return credentials
}

// ---------------------------------------------------------------------------
// 二维码：vendored 的 qrcode browser 构建，加载失败自动降级
// ---------------------------------------------------------------------------

/** 记忆化：true=已加载，false=加载失败（失败不重试，避免每次登录都踩一遍） */
let qrcodeModule

function loadQrCode (logger) {
  if (qrcodeModule !== undefined) return qrcodeModule
  try {
    const mod = require('../vendor/qrcode/qrcode.js')
    if (!mod || typeof mod.toString !== 'function') throw new Error('模块里没有 toString')
    qrcodeModule = mod
  } catch (err) {
    qrcodeModule = null
    log(
      logger,
      'warn',
      `[bili-login] vendored qrcode 加载失败（${messageOf(err)}），降级为只返回链接：需要手动画二维码`
    )
  }
  return qrcodeModule
}

/** 生成 SVG；任何失败都返回 null（调用方据此降级，不影响登录本身） */
async function renderQrSvg (url, logger) {
  const qr = loadQrCode(logger)
  if (!qr) return null
  try {
    const svg = await qr.toString(url, { type: 'svg', margin: 1, width: 220 })
    return typeof svg === 'string' && svg.startsWith('<svg') ? svg : null
  } catch (err) {
    log(logger, 'warn', `[bili-login] 二维码渲染失败：${messageOf(err)}`)
    return null
  }
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

/**
 * 第一步：申请二维码。
 * → { ok:true, qrcodeKey, url, svg|null, expiresAt } | { ok:false, reason }
 *   svg 为 null 时会额外带 qrNote，提示前端改显示可点链接（需要手动画二维码）。
 */
export async function startLogin ({ fetchImpl, logger } = {}) {
  try {
    const r = await getJson(GENERATE_URL, { fetchImpl, logger })
    if (!r.ok) return { ok: false, reason: r.reason }

    const body = r.body
    if (!body || body.code !== 0) {
      const code = body && body.code !== undefined ? body.code : '未知'
      const msg = body && body.message ? `：${body.message}` : ''
      return { ok: false, reason: `生成二维码接口返回 code=${code}${msg}` }
    }

    const data = body.data
    const qrcodeKey = data && typeof data.qrcode_key === 'string' ? data.qrcode_key : ''
    const url = data && typeof data.url === 'string' ? data.url : ''
    if (!qrcodeKey || !url) {
      return { ok: false, reason: '生成二维码的响应里缺少 qrcode_key 或 url' }
    }

    const svg = await renderQrSvg(url, logger)
    const result = { ok: true, qrcodeKey, url, svg, expiresAt: Date.now() + QR_TTL_MS }
    if (!svg) {
      result.qrNote = '二维码渲染不可用，请把 url 显示成可点链接或文本供用户扫码（需要手动画二维码）'
    }
    return result
  } catch (err) {
    return { ok: false, reason: `生成二维码异常：${messageOf(err)}` }
  }
}

/**
 * 第二步：轮询一次（不做循环，调用方自己控制间隔）。
 * → { ok:true, status:'pending'|'scanned'|'success'|'expired', credentials? }
 *   | { ok:false, reason }
 *
 * 注意：ok:false 只代表「这一次没查成」（网络/HTTP/响应异常），
 * 不代表登录失败；调用方可以按自己的节奏重试。真正的登录状态只看 status。
 */
export async function pollLogin ({ qrcodeKey, fetchImpl, logger } = {}) {
  try {
    if (typeof qrcodeKey !== 'string' || !qrcodeKey.trim()) {
      return { ok: false, reason: '缺少 qrcodeKey' }
    }

    // redirect:'manual'：不跟随跳转。轮询正常情况下是 200 + JSON，
    // 跟随跳转反而可能把带 Set-Cookie 的中间响应丢掉。
    const r = await getJson(pollUrl(qrcodeKey.trim()), { fetchImpl, logger, redirect: 'manual' })
    if (!r.ok) return { ok: false, reason: r.reason }

    const body = r.body
    const rawCode = body && body.data ? body.data.code : undefined
    const code = rawCode === undefined || rawCode === null || rawCode === '' ? null : Number(rawCode)

    if (code === 0) {
      // ⭐ 凭证只在这里：轮询响应的 Set-Cookie。别去 body.data.url 里找 ——
      //    那里面是别的域名的游戏票，没有 SESSDATA。
      const credentials = pickCredentials(listSetCookies(r.res && r.res.headers))
      if (!credentials.sessdata) {
        return {
          ok: false,
          reason: '登录成功（code=0）但 Set-Cookie 里没有 SESSDATA —— 凭证在 Set-Cookie 头里，别去 data.url 里找'
        }
      }
      await fillBuvid3(credentials, { fetchImpl, logger })
      return { ok: true, status: 'success', credentials }
    }

    if (code !== null && POLL_STATUS[code]) {
      return { ok: true, status: POLL_STATUS[code] }
    }

    const msg = body && body.message ? `：${body.message}` : ''
    return { ok: false, reason: `未知的轮询状态码 ${code === null ? '（空）' : code}${msg}` }
  } catch (err) {
    return { ok: false, reason: `轮询异常：${messageOf(err)}` }
  }
}

/** 字段统一成字符串；兼容参考实现里的 dedeuserid / bili_jct 写法 */
function normalizeCredentials (input) {
  const src = input && typeof input === 'object' ? input : {}
  return {
    sessdata: typeof src.sessdata === 'string' ? src.sessdata : '',
    biliJct: typeof src.biliJct === 'string' ? src.biliJct : typeof src.bili_jct === 'string' ? src.bili_jct : '',
    buvid3: typeof src.buvid3 === 'string' ? src.buvid3 : '',
    dedeuserId:
      typeof src.dedeuserId === 'string'
        ? src.dedeuserId
        : typeof src.dedeuserid === 'string'
          ? src.dedeuserid
          : ''
  }
}

/**
 * 原子写入 <dir>/bili_cookie.json（先写 tmp 再 rename，避免写一半被读到）。
 * 成功返回绝对路径；参数非法或写入失败返回 null（绝不抛）。
 * 0600 尽力而为：Windows 上 mode 基本是摆设，rename 后再 chmod 一次兜底。
 */
export function saveCredentials (dir, credentials) {
  if (typeof dir !== 'string' || !dir.trim()) return null
  if (!credentials || typeof credentials !== 'object') return null

  const base = path.resolve(dir)
  const file = path.join(base, CREDENTIAL_FILE)
  const payload = { ...normalizeCredentials(credentials), savedAt: new Date().toISOString() }
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`

  try {
    mkdirSync(base, { recursive: true })
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
    try {
      chmodSync(file, 0o600)
    } catch {
      /* 尽力而为 */
    }
    return file
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      /* 清理失败也不影响返回值 */
    }
    return null
  }
}

/** 读 <dir>/bili_cookie.json；读不到、不是 JSON、缺 sessdata 一律返回 null */
export function loadCredentials (dir) {
  if (typeof dir !== 'string' || !dir.trim()) return null
  try {
    const raw = readFileSync(path.join(path.resolve(dir), CREDENTIAL_FILE), 'utf8')
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    const credentials = normalizeCredentials(data)
    // sessdata 是登录态的核心，没有它等于没登录，按损坏处理
    if (!credentials.sessdata) return null
    if (typeof data.savedAt === 'string') credentials.savedAt = data.savedAt
    return credentials
  } catch {
    return null
  }
}

/** 删除凭证文件；文件本来就不在也算成功（幂等） */
export function clearCredentials (dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false
  try {
    rmSync(path.join(path.resolve(dir), CREDENTIAL_FILE), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 拼 Cookie 请求头。
 * 值不要 encodeURIComponent：SESSDATA 本身已经是 URL 编码（里面常有 %2C），
 * 再套一层会变成 %252C，B 站会当成无效登录态。
 * 空字段跳过，避免用空值覆盖浏览器/其它模块里已有的同名 cookie。
 */
export function credentialsToCookie (credentials) {
  if (!credentials || typeof credentials !== 'object') return ''
  const src = credentials
  const pairs = [
    ['SESSDATA', src.sessdata],
    ['bili_jct', src.biliJct !== undefined ? src.biliJct : src.bili_jct],
    ['buvid3', src.buvid3],
    ['DedeUserID', src.dedeuserId !== undefined ? src.dedeuserId : src.dedeuserid]
  ]
  return pairs
    .map(([name, value]) => [name, typeof value === 'string' ? value.trim() : ''])
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
}
