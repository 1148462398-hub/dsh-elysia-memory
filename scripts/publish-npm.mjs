#!/usr/bin/env node
/**
 * scripts/publish-npm.mjs —— 把插件推到 npm，且在"没梯子"的环境里也走得通
 *
 * ## 为什么单独写一个脚本
 *
 * 这台机器上 `registry.npmjs.org` 是**连不上**的（不是配置错）：
 *
 *   npm ping --registry=https://registry.npmjs.org
 *   → npm error code ETIMEDOUT  /-/ping
 *
 *   npm ping --registry=https://registry.npmmirror.com
 *   → npm notice PONG 337ms
 *
 * 所以发布这件事的关键从来不是「敲哪条命令」，是**从哪条线路出网**。
 * 这个脚本把「打 tarball → 探路 → 分类报错 → 换线路重试」串起来，
 * 让你在任一环节断掉时都能立刻看清是哪一层的问题，而不是对着 15 秒超时猜。
 *
 * ## 用法
 *
 *   node scripts/publish-npm.mjs                 预检 + 试跑（不真发）
 *   node scripts/publish-npm.mjs --go            真发到官方 registry
 *   node scripts/publish-npm.mjs --go --registry=https://npm.你的域名.com
 *   node scripts/publish-npm.mjs --go --otp=123456        账号开了 2FA 时
 *   node scripts/publish-npm.mjs --login         只登录（走 registry，不碰网页）
 *   node scripts/publish-npm.mjs --login --registry=...   对着反代登录
 *
 * ## 三条不挂梯子的出路（脚本会自动把当前线路判给你）
 *
 *   1. 换出口：手机热点 / 另一台能连的机器 → 直接 `npm login` + 本脚本 --go
 *   2. 反代：Cloudflare Worker 或国内云函数转发 registry（见 docs/npm-publish-offline.md）
 *   3. 离机发：本脚本产出的 tarball 拷过去，在那边 `npm publish <tarball>`
 *
 * 三条都**不需要** www.npmjs.com 这个网页——`npm login --auth-type=legacy`
 * 走的是 registry 的 CouchDB 端口，不是网页。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setDefaultResultOrder } from 'node:dns'

/**
 * 强制 IPv4 优先 —— 这条不是可选项。
 *
 * 2026-12-05 实测：node 的 fetch 打 `registry.npmjs.com/-/ping` 一律
 * UND_ERR_CONNECT_TIMEOUT；加上下面这一行立刻 HTTP 200。curl.exe 一直是 200。
 * 原因是这台机器 DNS 返回的 AAAA 排在 A 前面，而 IPv6 出口不通，
 * 于是每次都要先撞满一次超时才回退。
 *
 * 注意：这里只影响本进程的 fetch（探测部分）；`npm publish` 是子进程，
 * 由它自己解析，所以下面 NET 里的重试参数仍然必要。
 */
setDefaultResultOrder('ipv4first')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')

/* ---------------- 参数 ---------------- */

const argv = process.argv.slice(2)
const has = (flag) => argv.includes(flag)
const valueOf = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

const GO = has('--go')
const LOGIN = has('--login')
const DRY = has('--dry-run') || !GO
const LITE = has('--lite')
const OTP = valueOf('otp')
/**
 * 默认走 `registry.npmjs.com`，不是 `.org`。
 *
 * 2026-11-26 在这台机器上实测（无代理、无梯子）：
 *
 *   registry.npmjs.org  /-/ping              → ETIMEDOUT（12 次里 0 次成功）
 *   registry.npmjs.com  /-/ping              → 约 1/4 命中，2–4 秒返回
 *   registry.npmjs.com  PUT /-/user/...      → 400 + JSON 业务错误（**链路完整**）
 *   registry.npmjs.com  /<不存在的包>         → 404（服务端真的答了）
 *
 * 两个域名指向同一套后端、读写等价，但在这条线路上 `.com` 的可达率明显高。
 * 代价是"要重试"：npm ping 带 8 次重试时 PONG 用了 67 秒。
 * 所以下面的重试参数不是装饰，是必需品。
 */
const REGISTRY = valueOf('registry') || process.env.NPM_REGISTRY || 'https://registry.npmjs.com'
const ACCESS = valueOf('access', 'public')

/** 给每一次 npm 调用都挂上：线路抖，靠重试熬过去 */
const NET = [
  '--fetch-retries=10',
  '--fetch-retry-mintimeout=1500',
  '--fetch-retry-maxtimeout=30000',
  '--fetch-timeout=180000'
]

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const NAME = pkg.name
const VERSION = pkg.version || ''
/**
 * 版本号必须已经在 package.json 里改好。
 *
 * 这里刻意**不**自动 bump：npm 的不可变性意味着发出去的版本再也删不掉
 * （24 小时内可以 unpublish，之后就只能 deprecate）。版本号是最该由人决定的东西。
 */
/**
 * 修掉一个常见手滑：`package.json` 里写了 2.23.0，但忘了先 bump 就再发一次，
 * 服务端会回 403（EPUBLISHCONFLICT），报错信息对新手毫无指引。这里提前拦下来。
 */

/* ---------------- 找 npm ---------------- */

function findNode() {
  // 优先用当前进程的 node（脚本本身就是 node 跑的）
  return process.execPath
}

function findNpmCli() {
  const explicit = process.env.DSH_NPM_CLI
  if (explicit && existsSync(explicit)) return { cmd: explicit, why: 'DSH_NPM_CLI' }

  const candidates = [
    // 本机装过的那份（见 docs：从 npmmirror 拉的 npm 12.2.3）
    join(process.env.USERPROFILE || '', '.dsh', 'tools', 'npm', 'bin', 'npm-cli.js'),
    // 系统 node
    'C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js',
    // 兜底：让 PATH 里的 npm 来（下面用 npm.cmd 直接调）
  ]
  for (const c of candidates) {
    if (c && existsSync(c)) return { cmd: c, why: c }
  }
  return null
}

const nodeBin = findNode()
const npmCli = findNpmCli()

/**
 * 给 npm 子进程也带上 IPv4 优先。
 *
 * 这个进程里的 `setDefaultResultOrder` 管不到子进程——npm 是另一个 node 进程，
 * 自己重新解析 DNS。不传下去的话，探测那一步秒过、`npm publish` 照样超时，
 * 而且报错长得像"线路不通"，很难看出是同一个原因。
 */
const CHILD_ENV = {
  ...process.env,
  NODE_OPTIONS: [process.env.NODE_OPTIONS, '--dns-result-order=ipv4first'].filter(Boolean).join(' ')
}

function run(args, { quiet = false } = {}) {
  const useCli = Boolean(npmCli)
  const cmd = useCli ? nodeBin : 'npm'
  const argv2 = useCli ? [npmCli.cmd, ...args] : args
  const r = spawnSync(cmd, argv2, {
    cwd: ROOT,
    stdio: quiet ? 'ignore' : 'inherit',
    env: CHILD_ENV,
    shell: !useCli && process.platform === 'win32'
  })
  return r.status ?? 1
}

function caption(title) {
  console.log(`\n=== ${title} ===`)
}

/* ---------------- 1) 打包前核对 ---------------- */

caption('1/5 包信息')
console.log(`  name     ${NAME}`)
console.log(`  version  ${VERSION}`)
console.log(`  registry ${REGISTRY}`)
console.log(`  入口     ${pkg.main || '(未写)'}`)

if (!NAME.startsWith('@') && ACCESS === 'public') {
  console.log('  提示：非 scoped 包默认就是 public，--access 只是显式一遍')
}

/* ---------------- 2) npm 可用性 ---------------- */

caption('2/5 npm 运行时')
if (npmCli) {
  console.log(`  用 ${npmCli.why}`)
  console.log(`  node ${process.version}`)
  run(['--version'])
} else {
  console.log('  没找到 npm-cli.js，退回 PATH 里的 npm')
}

/* ---------------- 3) 线路探测 ---------------- */

caption('3/5 线路探测（只读，不写任何东西）')
/**
 * 探三个端点，因为它们的失败含义完全不同：
 *   /-/ping            —— 线路通不通
 *   /<name>            —— 包名占没占、版本存不存在（404 = 没人占，可以发）
 *   /-/whoami          —— token 有没有，注意**没 token 也会返回 401**，所以 401 是好消息
 *
 * 每次卡 15 秒、连试 4 次：`.com` 的可达率约 1/4，不重试必然误判成"不通"。
 */
async function probeOnce(path, { timeoutMs = 15000, token = '' } = {}) {
  const url = `${REGISTRY.replace(/\/$/, '')}${path}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  const started = Date.now()
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: token ? { authorization: `Bearer ${token}` } : {}
    })
    return { ok: true, status: res.status, ms: Date.now() - started, body: await res.text().catch(() => '') }
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: String(error?.cause?.code || error?.name || error) }
  } finally {
    clearTimeout(timer)
  }
}

async function probe(path, opts = {}) {
  const tries = opts.tries ?? 4
  const attempts = []
  for (let i = 0; i < tries; i += 1) {
    const r = await probeOnce(path, opts)
    attempts.push(r)
    if (r.ok) return { ...r, tries: i + 1, attempts }
  }
  const last = attempts[attempts.length - 1]
  return { ...last, ok: false, tries, attempts }
}

function readToken() {
  if (process.env.NPM_TOKEN) return { token: process.env.NPM_TOKEN, from: 'NPM_TOKEN' }
  const rc = join(process.env.USERPROFILE || process.env.HOME || '', '.npmrc')
  if (!existsSync(rc)) return { token: '', from: '(没有 ~/.npmrc)' }
  try {
    const text = readFileSync(rc, 'utf8')
    // 匹配 //registry.../:_authToken=xxx（反代 registry 也走这条）
    const host = REGISTRY.replace(/^https?:/, '').replace(/\/$/, '')
    const re = new RegExp(`//${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/:_authToken=([^\\r\\n]+)`)
    const m = re.exec(text) || /:_authToken=([^\r\n]+)/.exec(text)
    return m ? { token: m[1].trim(), from: rc } : { token: '', from: `${rc}（没有对应这个 registry 的 token）` }
  } catch {
    return { token: '', from: rc }
  }
}

const seen = readToken()
/*
 * 三个探测并行跑：串起来最坏要 3 分钟（3 × 4 × 15s），并行只要 1 分钟左右。
 * 线路抖的时候这段等待感很明显，值得并行。
 */
const [ping, packument, whoami] = await Promise.all([
  probe('/-/ping', { tries: 4 }),
  probe(`/${NAME.replace('/', '%2f')}`, { tries: 3 }),
  probe('/-/whoami', { token: seen.token, tries: 2 })
])

console.log(`  ping        ${ping.ok ? `HTTP ${ping.status} ${ping.ms}ms（第 ${ping.tries} 次连上）` : `失败 ${ping.error} ${ping.ms}ms`}`)
if (packument.ok) {
  if (packument.status === 404) {
    console.log(`  包名        ${NAME} 在 ${REGISTRY} 上不存在（可以发）`)
  } else if (packument.status === 200) {
    let versions = []
    try {
      versions = Object.keys(JSON.parse(packument.body).versions || {})
    } catch {}
    const latest = versions.includes(VERSION)
    console.log(`  包名        ${NAME} 已存在，已发布 ${versions.length} 个版本`)
    console.log(`  目标版本    ${VERSION} ${latest ? '**已经发过了**——先去 package.json bump，否则必然 403' : '还没发过'}`)
    if (versions.length) console.log(`  最新几个    ${versions.slice(-5).join(', ')}`)
  } else {
    console.log(`  包名        HTTP ${packument.status}（异常，可能是反代把 404 改写了）`)
  }
} else {
  console.log(`  包名        探测失败 ${packument.error}`)
}
console.log(`  whoami      ${whoami.ok ? `HTTP ${whoami.status}` : `失败 ${whoami.error}`}  token来源 ${seen.from}`)
console.log(`  token       ${seen.token ? '有（前 6 位 ' + seen.token.slice(0, 6) + '…）' : '没有'}`)

/* ---------------- 4) 打包 ---------------- */

caption('4/5 打包')
/**
 * `--lite`：把 13 个音色参考音频（每个 0.5 MB，共约 7 MB）从包里摘出去。
 *
 * 为什么需要它：npm 发布是**一次 PUT**，body 里内嵌 base64 的 tarball，
 * 7 MB 的包会变成约 9.3 MB 的单个请求。在这条时通时断的线路上，
 * 9.3 MB 一次走完的概率远低于 0.4 MB——这是"发不出去"最常见的真实原因，
 * 而不是 token 或权限问题。
 *
 * 摘掉之后按钮会灰掉并说明"参考音频不在磁盘上"（见 lib/voices.js 的 usableOf），
 * 是优雅降级；要完整功能就发全量包。
 */
let restorePkg = null
if (LITE) {
  const pkgPath = join(ROOT, 'package.json')
  const original = readFileSync(pkgPath, 'utf8')
  const clone = JSON.parse(original)
  const files = Array.isArray(clone.files) ? clone.files : []
  clone.files = files.flatMap((f) => (f === 'voices' ? ['voices/voice_roles.json', 'voices/avatars'] : [f]))
  const { writeFileSync } = await import('node:fs')
  writeFileSync(pkgPath, JSON.stringify(clone, null, 2) + '\n', 'utf8')
  restorePkg = () => writeFileSync(pkgPath, original, 'utf8')
  console.log('  --lite：已临时把 voices/*/ref.wav 排除出包（打完自动还原 package.json）')
}

const tgzName = `${NAME}-${VERSION}.tgz`
const tgzPath = join(ROOT, tgzName)
if (existsSync(tgzPath) && !LOGIN) {
  console.log(`  发现旧产物 ${tgzName}，重新打会覆盖它`)
}
let packStatus = 1
try {
  packStatus = run(['pack'])
} finally {
  if (restorePkg) {
    restorePkg()
    console.log('  package.json 已还原')
  }
}
if (packStatus !== 0) {
  console.error('\n打包失败，先修好再谈发布。')
  process.exit(packStatus)
}
let publishFile = tgzPath
if (existsSync(tgzPath)) {
  /*
   * lite 版单独起名：否则它和全量包同名同版本，谁覆盖谁看运气，
   * 你发出去的可能不是你以为的那一个。
   */
  if (LITE) {
    const litePath = join(ROOT, `${NAME}-${VERSION}-lite.tgz`)
    const { renameSync } = await import('node:fs')
    renameSync(tgzPath, litePath)
    publishFile = litePath
  }
  const mb = (statSync(publishFile).size / 1024 / 1024).toFixed(2)
  console.log(`  产物 ${publishFile.split(/[\\/]/).pop()}  ${mb} MB`)
  if (!LITE && statSync(publishFile).size > 3 * 1024 * 1024) {
    console.log('  提示：包超过 3 MB，PUT 会有 12.4 MB 左右的 base64 膨胀。线路抖的时候')
    console.log('        先跑一次 `--lite`（约 1.4 MB）验证整条链路通不通，再发全量。')
  }
}

/* ---------------- 5) 登录 / 发布 ---------------- */

if (LOGIN) {
  caption('5/5 登录（legacy：走 registry 的 CouchDB 端口，不开浏览器）')
  /**
   * 为什么是 legacy：
   *   默认的 `--auth-type=web` 会打开 www.npmjs.com 让你点授权——
   *   那台机器上网页是打不开的（实测 000 / 12s 超时）。
   *   legacy 只是往 registry 的 `/-/user/org.couchdb.user:<name>` 发一个 PUT，
   *   拿回 token 写进 ~/.npmrc。只依赖 registry 这一条线路。
   */
  console.log('  会用你的 npm 用户名 + 密码，也会走 2FA（如果账号开了）')
  const st = run(['login', '--auth-type=legacy', `--registry=${REGISTRY}`, ...NET])
  process.exit(st)
}

caption('5/5 发布')

if (!ping.ok) {
  console.log(`  线路不通（${REGISTRY} 试了 ${ping.tries} 次都是 ${ping.error}）。四条出路：`)
  console.log('    A. 再试一次：这条线路是概率性通断，同一分钟里结果也会变')
  console.log('    B. 换域名：--registry=https://registry.npmjs.org（有个别时段 .org 反而更顺）')
  console.log('    C. 换出口：手机热点 / 另一台机器 —— 只要一处能连 registry 就够')
  console.log('    D. 离机发：把 ' + tgzName + ' 拷到能上网的机器，那边 `npm publish ' + tgzName + '`')
  if (DRY) {
    console.log('\n（预检模式，到此为止。加上 --go 才会真发）')
    process.exit(1)
  }
  process.exit(1)
}

const args = ['publish', publishFile, `--registry=${REGISTRY}`, `--access=${ACCESS}`, ...NET]
if (OTP) args.push(`--otp=${OTP}`)
if (DRY) args.push('--dry-run')

console.log(`  ${args.join(' ')}`)
const st = run(args)

if (st !== 0) {
  console.log('\n失败分类：')
  console.log('  ETIMEDOUT / ENOTFOUND      → 线路抖。先重跑（内置 10 次重试），再不行就 --lite 缩小包体')
  console.log('  E401 / token 无效          → token 不属于这个 registry（换域名后 token 是另一份）；重跑 --login')
  console.log('  E403 + once-only / 2FA     → 账号开了 auth-and-writes；加 --otp=六位码')
  console.log('  E403 + EPUBLISHCONFLICT    → 这个版本发过了；bump package.json 的 version')
  console.log('  E403 + not allowed         → token 是 Granular 且没勾 publish 权限；换 Automation 或 Classic')
  console.log('  E402                       → 包名被保留/要付费；换名字')
  console.log('  E413                       → PUT body 太大；用 --lite')
  process.exit(st)
}

/*
 * 试跑成功 ≠ 发出去了。
 *
 * 早先这里不分情况直接打印"发出去了"，而 `npm publish --dry-run` 的退出码也是 0，
 * 于是预检看起来像真发成了——这是最坏的一类误导，会让人以为包已经上架。
 * 现在按实际模式分开说。
 */
if (DRY) {
  console.log('\n试跑通过：包本身没问题，publish 这一步被 --dry-run 拦下了，**没有真的 PUT**。')
  console.log('确认要发就加 --go：')
  console.log(`  node scripts/publish-npm.mjs --go${LITE ? ' --lite' : ''}`)
  process.exit(0)
}

console.log(`\n发出去了：https://www.npmjs.com/package/${NAME}/v/${VERSION}`)
console.log('（链接打不开没关系，装的时候连 registry 就行）')
