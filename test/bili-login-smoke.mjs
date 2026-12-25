/**
 * bili-login 模块自检：**全程用 stub fetch，一个真实请求都不发**。
 *
 * 覆盖：
 *   1. generate 成功 → 拿到 qrcodeKey / url / expiresAt，UA 头正确；
 *   2. poll 的 86101 / 86090 / 0 / 86038 → pending / scanned / success / expired；
 *   3. success 从 Set-Cookie 解析四件套：
 *      - 兼容 headers.getSetCookie()
 *      - 兼容 headers.get('set-cookie') 合并串（Expires 里的逗号不能切错）
 *      - 缺 buvid3 时用指纹接口补
 *   4. code=0 但没有 SESSDATA → {ok:false}（别去 data.url 里找）；
 *   5. credentialsToCookie 拼串；
 *   6. save → load 往返、损坏 JSON、缺 sessdata、clear；
 *   7. 网络异常 / HTTP 非 200 / 非 JSON / 业务 code 非 0 → {ok:false}，不抛。
 *
 * 跑法：node test/bili-login-smoke.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  clearCredentials,
  credentialsToCookie,
  loadCredentials,
  pollLogin,
  saveCredentials,
  startLogin
} from '../lib/bili-login.js'

const problems = []
const tmpDirs = []

function check (name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

function tmpDir () {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bili-login-'))
  tmpDirs.push(dir)
  return dir
}

// ---------------------------------------------------------------------------
// stub 工厂：只实现模块实际用到的 ok / status / headers / json
// ---------------------------------------------------------------------------

const CALLS = []

function makeHeaders ({ setCookies, arrayMode = false } = {}) {
  const store = new Map()
  if (Array.isArray(setCookies) && setCookies.length) {
    // arrayMode=false 时模拟 undici 的合并行为：多个 Set-Cookie 用 ", " 连成一条
    store.set('set-cookie', arrayMode ? setCookies : setCookies.join(', '))
  }
  const headers = {
    get (name) {
      const key = String(name).toLowerCase()
      return store.has(key) ? store.get(key) : null
    }
  }
  if (arrayMode) headers.getSetCookie = () => setCookies.slice()
  return headers
}

function response (body, { status = 200, setCookies, arrayMode = false } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: makeHeaders({ setCookies, arrayMode }),
    json: async () => body
  }
}

function stubFetch (handler) {
  return async (url, init = {}) => {
    CALLS.push({ url: String(url), init })
    return handler(String(url), init)
  }
}

const GEN_BODY = {
  code: 0,
  data: {
    url: 'https://passport.bilibili.com/qrcode/login?key=demo',
    qrcode_key: 'KEY-DEMO-123'
  }
}

/** B 站轮询成功时真实会下发的几个 cookie（值保持 URL 编码原样） */
const SUCCESS_COOKIES = [
  'SESSDATA=abc%2Cdef%3Bghi; Path=/; Domain=.bilibili.com; Expires=Wed, 17 Jul 2024 05:00:00 GMT; HttpOnly; Secure',
  'bili_jct=csrf-token-value; Path=/; Domain=.bilibili.com',
  'buvid3=BUVID3-VALUE; Path=/; Domain=.bilibili.com',
  'DedeUserID=424242; Path=/; Domain=.bilibili.com',
  'DedeUserID__ckMd5=deadbeef; Path=/; Domain=.bilibili.com',
  'sid=session-id; Path=/'
]

try {
  // -------------------------------------------------------------------------
  console.log('\n[1] startLogin：generate 成功')
  // -------------------------------------------------------------------------
  CALLS.length = 0
  let fetchImpl = stubFetch((url) => {
    if (!/passport\.bilibili\.com\/x\/passport-login\/web\/qrcode\/generate\?source=main-fe-header/.test(url)) {
      throw new Error(`generate 请求地址不对：${url}`)
    }
    return response(GEN_BODY)
  })

  const started = await startLogin({ fetchImpl, logger: { warn () {} } })
  check('ok=true', started.ok === true, JSON.stringify(started))
  check('qrcodeKey 正确', started.qrcodeKey === 'KEY-DEMO-123')
  check('url 正确', started.url === GEN_BODY.data.url)
  check(
    'expiresAt ≈ 3 分钟后',
    typeof started.expiresAt === 'number' &&
      started.expiresAt > Date.now() &&
      started.expiresAt <= Date.now() + 3 * 60 * 1000 + 1000,
    String(started.expiresAt)
  )
  check('请求带浏览器 UA', /Mozilla\/5\.0/.test(CALLS[0].init.headers['User-Agent']))
  check('请求带 Referer', CALLS[0].init.headers.Referer === 'https://www.bilibili.com/')

  const qrMode =
    typeof started.svg === 'string' && started.svg.startsWith('<svg')
      ? 'vendored-svg'
      : started.svg === null && typeof started.qrNote === 'string'
        ? 'degraded'
        : 'invalid'
  check('二维码：vendored SVG 或降级说明', qrMode !== 'invalid', JSON.stringify({ svg: started.svg, qrNote: started.qrNote }))
  if (qrMode === 'vendored-svg') check('SVG 里有二维码 path', started.svg.includes('<path'))
  console.log(`  info 二维码模式：${qrMode}`)

  // -------------------------------------------------------------------------
  console.log('\n[2] pollLogin：状态码映射')
  // -------------------------------------------------------------------------
  for (const [code, status] of [
    [86101, 'pending'],
    [86090, 'scanned'],
    [86038, 'expired']
  ]) {
    fetchImpl = stubFetch((url) => {
      if (!/qrcode\/poll\?qrcode_key=KEY-DEMO-123&source=main-fe-header/.test(url)) {
        throw new Error(`poll 请求地址不对：${url}`)
      }
      return response({ code: 0, data: { code } })
    })
    const r = await pollLogin({ qrcodeKey: 'KEY-DEMO-123', fetchImpl })
    check(`data.code=${code} → ${status}`, r.ok === true && r.status === status, JSON.stringify(r))
  }

  // -------------------------------------------------------------------------
  console.log('\n[3] pollLogin：success 从 Set-Cookie 解析四件套')
  // -------------------------------------------------------------------------
  // 3a. 有 headers.getSetCookie?.()
  fetchImpl = stubFetch(() =>
    response({ code: 0, data: { code: 0, message: '' } }, { setCookies: SUCCESS_COOKIES, arrayMode: true })
  )
  let succ = await pollLogin({ qrcodeKey: 'KEY-DEMO-123', fetchImpl })
  check('getSetCookie：ok + success', succ.ok === true && succ.status === 'success', JSON.stringify(succ))
  check(
    '四件套值正确',
    succ.ok &&
      succ.credentials.sessdata === 'abc%2Cdef%3Bghi' &&
      succ.credentials.biliJct === 'csrf-token-value' &&
      succ.credentials.buvid3 === 'BUVID3-VALUE' &&
      succ.credentials.dedeuserId === '424242',
    JSON.stringify(succ.credentials)
  )
  check(
    '无关 cookie 被忽略',
    succ.ok && !('sid' in succ.credentials) && !('DedeUserID__ckMd5' in succ.credentials),
    JSON.stringify(succ.credentials)
  )

  // 3b. 只有 headers.get('set-cookie')，且是 ", " 合并串（Expires 里有逗号）
  fetchImpl = stubFetch(() => response({ code: 0, data: { code: 0 } }, { setCookies: SUCCESS_COOKIES }))
  succ = await pollLogin({ qrcodeKey: 'KEY-DEMO-123', fetchImpl })
  check(
    '合并 set-cookie 串：四件套正确',
    succ.ok &&
      succ.credentials.sessdata === 'abc%2Cdef%3Bghi' &&
      succ.credentials.biliJct === 'csrf-token-value' &&
      succ.credentials.buvid3 === 'BUVID3-VALUE' &&
      succ.credentials.dedeuserId === '424242',
    JSON.stringify(succ)
  )

  // 3c. Set-Cookie 里没有 buvid3 → 用指纹接口补
  const noBuvid = SUCCESS_COOKIES.filter((c) => !c.startsWith('buvid3='))
  fetchImpl = stubFetch((url) => {
    if (/\/x\/frontend\/finger\/spi/.test(url)) return response({ code: 0, data: { b_3: 'SPI-BUVID3' } })
    return response({ code: 0, data: { code: 0 } }, { setCookies: noBuvid })
  })
  succ = await pollLogin({ qrcodeKey: 'KEY-DEMO-123', fetchImpl })
  check('缺 buvid3 时用指纹接口补齐', succ.ok && succ.credentials.buvid3 === 'SPI-BUVID3', JSON.stringify(succ))

  // 3d. 指纹接口挂了 → 登录仍然成功，buvid3 为空
  fetchImpl = stubFetch((url) => {
    if (/\/x\/frontend\/finger\/spi/.test(url)) return response({ code: -1 }, { status: 500 })
    return response({ code: 0, data: { code: 0 } }, { setCookies: noBuvid })
  })
  succ = await pollLogin({ qrcodeKey: 'KEY-DEMO-123', fetchImpl })
  check('指纹接口 500：仍 ok，buvid3 空', succ.ok && succ.status === 'success' && succ.credentials.buvid3 === '', JSON.stringify(succ))

  // 3e. code=0 但没有 SESSDATA（踩过的坑：别去 data.url 里找）
  fetchImpl = stubFetch(() =>
    response(
      { code: 0, data: { code: 0, url: 'https://api.example.com/game/ticket?SESSDATA=' } },
      { setCookies: ['bili_jct=only-csrf; Path=/', 'buvid3=B; Path=/'] }
    )
  )
  const noSess = await pollLogin({ qrcodeKey: 'KEY-DEMO-123', fetchImpl })
  check(
    'code=0 但无 SESSDATA → ok:false 且提示 Set-Cookie',
    noSess.ok === false && /SESSDATA/.test(noSess.reason) && /Set-Cookie/.test(noSess.reason),
    JSON.stringify(noSess)
  )

  // -------------------------------------------------------------------------
  console.log('\n[4] credentialsToCookie')
  // -------------------------------------------------------------------------
  check(
    '拼串顺序与名字正确',
    credentialsToCookie({ sessdata: 'a%2Cb', biliJct: 'c', buvid3: 'd', dedeuserId: 'e' }) ===
      'SESSDATA=a%2Cb; bili_jct=c; buvid3=d; DedeUserID=e'
  )
  check('空字段跳过', credentialsToCookie({ sessdata: 'a', biliJct: '', buvid3: '', dedeuserId: '' }) === 'SESSDATA=a')
  check('null → 空串', credentialsToCookie(null) === '')
  check('不二次编码 %2C', credentialsToCookie({ sessdata: 'x%2Cy' }).includes('%2C') && !credentialsToCookie({ sessdata: 'x%2Cy' }).includes('%252C'))

  // -------------------------------------------------------------------------
  console.log('\n[5] save / load / clear')
  // -------------------------------------------------------------------------
  const dir = tmpDir()
  const creds = { sessdata: 'SESS', biliJct: 'CSRF', buvid3: 'BUV', dedeuserId: 'UID' }
  const savedPath = saveCredentials(dir, creds)
  check(
    'save 返回绝对路径 bili_cookie.json',
    typeof savedPath === 'string' &&
      path.isAbsolute(savedPath) &&
      path.basename(savedPath) === 'bili_cookie.json' &&
      existsSync(savedPath),
    String(savedPath)
  )

  const loaded = loadCredentials(dir)
  check(
    'load 往返一致',
    loaded &&
      loaded.sessdata === 'SESS' &&
      loaded.biliJct === 'CSRF' &&
      loaded.buvid3 === 'BUV' &&
      loaded.dedeuserId === 'UID' &&
      typeof loaded.savedAt === 'string' &&
      !Number.isNaN(Date.parse(loaded.savedAt)),
    JSON.stringify(loaded)
  )

  let raw = null
  try {
    raw = JSON.parse(readFileSync(savedPath, 'utf8'))
  } catch {
    /* 下面 check 会失败 */
  }
  check(
    '落盘字段 = 四件套 + savedAt',
    raw && Object.keys(raw).sort().join(',') === 'biliJct,buvid3,dedeuserId,savedAt,sessdata',
    raw ? Object.keys(raw).join(',') : 'parse failed'
  )

  writeFileSync(savedPath, '{ 这不是 JSON', 'utf8')
  check('损坏 JSON → null', loadCredentials(dir) === null)

  writeFileSync(savedPath, JSON.stringify({ biliJct: 'x', buvid3: 'y', dedeuserId: 'z' }), 'utf8')
  check('缺 sessdata → null', loadCredentials(dir) === null)

  saveCredentials(dir, creds)
  saveCredentials(dir, { ...creds, sessdata: 'SESS-2' })
  check('重复 save 覆盖旧文件', loadCredentials(dir).sessdata === 'SESS-2')

  check('clear 返回 true', clearCredentials(dir) === true)
  check('clear 后文件不存在', !existsSync(savedPath))
  check('clear 后 load 为 null', loadCredentials(dir) === null)
  check('clear 幂等（再删一次仍 true）', clearCredentials(dir) === true)

  // -------------------------------------------------------------------------
  console.log('\n[6] 失败路径：绝不抛，一律 {ok:false, reason}')
  // -------------------------------------------------------------------------
  CALLS.length = 0
  const netErr = await startLogin({
    fetchImpl: async () => {
      throw new Error('socket hang up')
    }
  })
  check('generate 网络异常 → ok:false', netErr.ok === false && /网络错误/.test(netErr.reason), JSON.stringify(netErr))

  const http500 = await startLogin({ fetchImpl: async () => response({}, { status: 500 }) })
  check('generate HTTP 500 → ok:false', http500.ok === false && /HTTP 500/.test(http500.reason), JSON.stringify(http500))

  const badJson = await startLogin({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: makeHeaders(),
      json: async () => {
        throw new SyntaxError('Unexpected token <')
      }
    })
  })
  check('generate 非 JSON → ok:false', badJson.ok === false && /JSON/.test(badJson.reason), JSON.stringify(badJson))

  const businessErr = await startLogin({
    fetchImpl: async () => response({ code: -412, message: '请求被拦截' })
  })
  check(
    'generate 业务 code 非 0 → ok:false',
    businessErr.ok === false && /-412/.test(businessErr.reason) && /请求被拦截/.test(businessErr.reason),
    JSON.stringify(businessErr)
  )

  const missingData = await startLogin({ fetchImpl: async () => response({ code: 0, data: {} }) })
  check('generate 缺 qrcode_key/url → ok:false', missingData.ok === false && /qrcode_key/.test(missingData.reason))

  const noFetch = await startLogin({ fetchImpl: 'not-a-function' })
  check('fetchImpl 不可用 → ok:false', noFetch.ok === false && /fetch/.test(noFetch.reason), JSON.stringify(noFetch))

  const noKey = await pollLogin({})
  check('poll 缺 qrcodeKey → ok:false', noKey.ok === false && /qrcodeKey/.test(noKey.reason), JSON.stringify(noKey))

  const poll500 = await pollLogin({ qrcodeKey: 'K', fetchImpl: async () => response({}, { status: 502 }) })
  check('poll HTTP 非 200 → ok:false', poll500.ok === false && /HTTP 502/.test(poll500.reason), JSON.stringify(poll500))

  const pollThrow = await pollLogin({
    qrcodeKey: 'K',
    fetchImpl: async () => {
      throw new Error('ECONNRESET')
    }
  })
  check('poll 网络异常 → ok:false', pollThrow.ok === false && /网络错误/.test(pollThrow.reason), JSON.stringify(pollThrow))

  const unknownCode = await pollLogin({
    qrcodeKey: 'K',
    fetchImpl: async () => response({ code: 0, data: { code: 99999 }, message: '怪东西' })
  })
  check('poll 未知状态码 → ok:false', unknownCode.ok === false && /99999/.test(unknownCode.reason), JSON.stringify(unknownCode))

  const invalidArgs = [
    ['saveCredentials(null dir)', saveCredentials(null, creds) === null],
    ['saveCredentials(null creds)', saveCredentials(tmpDir(), null) === null],
    ['loadCredentials(null)', loadCredentials(null) === null],
    ['clearCredentials(null)', clearCredentials(null) === false]
  ]
  for (const [name, pass] of invalidArgs) check(name, pass)

  // 不存在的目录读取 → null
  check('读不存在的目录 → null', loadCredentials(path.join(os.tmpdir(), 'bili-login-does-not-exist-xyz')) === null)

  // 没有真实请求：所有调用都落在两个 B 站域名上
  const stray = CALLS.filter((c) => !/^https:\/\/(passport|api)\.bilibili\.com\//.test(c.url))
  check('没有走真实网络（stub 之外无请求）', stray.length === 0, JSON.stringify(stray))
} catch (err) {
  problems.push('未捕获异常')
  console.log(`  FAIL 未捕获异常 -> ${err && err.stack ? err.stack : err}`)
} finally {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
}

console.log('')
if (problems.length) {
  console.log(`FAILED：${problems.length} 项没过`)
  for (const p of problems) console.log(`  - ${p}`)
  process.exitCode = 1
} else {
  console.log('PASS：bili-login 全部自检通过（0 个真实请求）')
}
