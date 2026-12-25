#!/usr/bin/env node
/**
 * scripts/market-status.mjs —— 插件在 DSH 插件市场里的真实状态
 *
 * ## 这个脚本存在的理由
 *
 * 「我的插件在不在市场里」「为什么别人看不到新版本」「为什么我这边没有更新提示」
 * ——这三个问题的答案分别藏在三个地方，而且都不在本地：
 *
 *   1. **市场目录**   `dsh-plugin-catalog` 这个 npm 包里的 `plugins.json`
 *                     （国内走 npmmirror / 腾讯云镜像，官方源是 GitHub Pages）
 *   2. **仓库状态**   GitHub 的 `pushed_at` 与 tags
 *                     （直连不通，走 gh-proxy.com 代理，实测 1.5s 返 200）
 *   3. **本地版本**   package.json 的 version
 *
 * 三方一比，答案就出来了。手动查要下 27 MB 的目录包再翻 1.4 万条，
 * 所以固化成脚本。
 *
 * ## 用法
 *
 *   node scripts/market-status.mjs                 人读摘要
 *   node scripts/market-status.mjs --json          结构化输出
 *   node scripts/market-status.mjs --owner x --repo y
 *
 * ## 判据（来自 dshmarket 源码，不是猜的）
 *
 *   · `lib/updates.js` 开头的注释写死了更新判据：
 *       "the source of truth — git HEAD for github installs, the npm latest [for npm installs]"
 *   · `lib/changelog.js:352` 对 `link:` / `file:` 形式的依赖直接跳过版本对比
 *     → **本地 link 安装的包，永远不会出现在更新列表里**
 *   · 目录条目带 `npm` + `version` 字段的（全库 14727 条里 7665 条）走 npm semver 对比；
 *     其余 `npm: null` 的走 git commit 对比
 */

import { gunzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setDefaultResultOrder } from 'node:dns'

/**
 * 强制 IPv4 优先。
 *
 * 2026-12-05 实测：同一台机器、同一 URL
 *   node 的 fetch（undici）打 `registry.npmjs.com` → UND_ERR_CONNECT_TIMEOUT
 *   加上这一行                                 → HTTP 200
 *   curl.exe 打同一个 URL                       → HTTP 200
 *
 * node 默认按 DNS 返回顺序连，这台机器上 AAAA 排在 A 前面，
 * 而 IPv6 出口是坏的，于是每次都先撞一次超时才回退——表现就是"网络不通"。
 * 这不是 npm/registry 的问题，是客户端地址族选择的问题。
 */
setDefaultResultOrder('ipv4first')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

const argv = process.argv.slice(2)
const JSON_OUT = argv.includes('--json')
const flag = (name, fallback = '') => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

/* ---------------- 目录源 ---------------- */
/**
 * 顺序照抄 dshmarket 的 `catalogSourcesFor('china')`：
 *   腾讯云镜像 → npmmirror → 官方域名
 * 官方域名是 GitHub Pages，本机实测 10 秒才回、经常超时，所以放最后。
 */
const CATALOG_PKG = 'dsh-plugin-catalog'
const REGISTRIES = [
  'https://mirrors.cloud.tencent.com/npm',
  'https://registry.npmmirror.com'
]
const CATALOG_OFFICIAL = 'https://awesome-dsh-plugin.com/plugins.json'
/** GitHub 内容在本机只能靠这个代理（直连 75 秒超时，实测） */
const GH_PROXY = 'https://gh-proxy.com/'

function log(msg) {
  if (!JSON_OUT) console.log(msg)
}

/** 从 .tgz 里抠出一个文件（tar 头 512 字节，name 前 100 字节，size 是 124..136 的八进制） */
function extractFromTarGz(buf, wanted) {
  const tar = gunzipSync(buf)
  let off = 0
  while (off + 512 <= tar.length) {
    const nameEnd = tar.indexOf(0, off)
    const name = tar.toString('utf8', off, nameEnd > off ? Math.min(nameEnd, off + 100) : off + 100).trim()
    if (!name) break
    const size = parseInt(tar.toString('utf8', off + 124, off + 136).replace(/\0/g, '').trim(), 8) || 0
    const dataStart = off + 512
    if (name === wanted || name === `./${wanted}`) return tar.subarray(dataStart, dataStart + size)
    off = dataStart + Math.ceil(size / 512) * 512
  }
  return null
}

async function withTimeout(promise, ms, label) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  try {
    return await promise(ac.signal)
  } catch (error) {
    throw new Error(`${label} 失败：${error?.cause?.code || error?.name || error?.message || error}`)
  } finally {
    clearTimeout(timer)
  }
}

async function fetchCatalog() {
  const errors = []
  for (const registry of REGISTRIES) {
    try {
      const meta = await withTimeout(
        (signal) => fetch(`${registry}/${CATALOG_PKG}/latest`, { signal }).then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          return r.json()
        }),
        20000,
        `${registry} 元信息`
      )
      const tarball = meta?.dist?.tarball
      if (!tarball) throw new Error('元信息里没有 dist.tarball')
      const buf = await withTimeout(
        (signal) => fetch(tarball, { signal }).then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          return r.arrayBuffer()
        }),
        120000,
        '目录包下载'
      )
      const raw = extractFromTarGz(Buffer.from(buf), 'package/plugins.json')
      if (!raw) throw new Error('包内没找到 package/plugins.json')
      const json = JSON.parse(raw.toString('utf8'))
      return { json, via: `${registry}/${CATALOG_PKG}@${meta.version}`, errors }
    } catch (error) {
      errors.push(String(error?.message || error))
    }
  }
  // 最后才试官方站点
  try {
    const json = await withTimeout(
      (signal) => fetch(CATALOG_OFFICIAL, { signal }).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json()
      }),
      60000,
      '官方 plugins.json'
    )
    return { json, via: CATALOG_OFFICIAL, errors }
  } catch (error) {
    errors.push(String(error?.message || error))
    return { json: null, via: '', errors }
  }
}

/* ---------------- GitHub（走代理） ---------------- */

/**
 * GitHub 只能走代理：本机直连 `github.com` 实测 75 秒超时、`raw.githubusercontent.com` 10 秒超时，
 * 而市场自己用的两个代理 `gh-proxy.com` / `ghfast.top` 都是 1–2 秒返 200。
 *
 * 但**只有 curl.exe 能连上 gh-proxy**：node 的 undici 对那两个域名一律
 * UND_ERR_CONNECT_TIMEOUT（换成 ipv4first、加 UA 都试过，没用），
 * 同一条 URL 交给 curl 就是 200。所以这里先用 curl，失败再退回 fetch。
 */
const GH_PROXIES = ['https://gh-proxy.com/', 'https://ghfast.top/']

function ghJsonViaCurl(path) {
  for (const proxy of GH_PROXIES) {
    const url = `${proxy}https://api.github.com${path}`
    const r = spawnSync('curl.exe', ['-s', '-m', '20', '-H', 'accept: application/vnd.github+json', url], {
      encoding: 'utf8',
      windowsHide: true
    })
    if (r.status === 0 && r.stdout && r.stdout.trim().startsWith('{')) {
      try {
        return JSON.parse(r.stdout)
      } catch {
        /* 落到下一个代理 */
      }
    }
  }
  return null
}

async function ghJsonViaFetch(path) {
  let lastError = null
  for (let round = 0; round < 2; round += 1) {
    for (const proxy of GH_PROXIES) {
      try {
        const res = await withTimeout(
          (signal) =>
            fetch(`${proxy}https://api.github.com${path}`, {
              signal,
              headers: {
                accept: 'application/vnd.github+json',
                /*
                 * GitHub API **强制**要 User-Agent，node 的 fetch 默认不带；
                 * 不带时它回 403 而不是说你缺 UA，看起来像被限流，很难查。
                 */
                'user-agent': 'dsh-market-status'
              }
            }),
          15000,
          `GitHub ${path}`
        )
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return await res.json()
      } catch (error) {
        lastError = error
      }
    }
  }
  throw lastError || new Error('代理都试过了')
}

async function ghJson(path) {
  const viaCurl = ghJsonViaCurl(path)
  if (viaCurl) return viaCurl
  return ghJsonViaFetch(path)
}

/* ---------------- 版本比较（只认 x.y.z 数字段） ---------------- */

/**
 * 版本解析：找第一处 `x.y.z`，不要求它在开头。
 *
 * tag 名常常带前缀——实测这个仓库最新 tag 是 `voice-assets-v2.7.2`，
 * 严格匹配「以 v? 开头」会把 30 个 tag 全判成「不是版本号」，
 * 于是"GitHub 落后本地多少版"这条最重要的结论就永远出不来。
 */
function parseVer(v) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''))
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

function newerThan(a, b) {
  const x = parseVer(a)
  const y = parseVer(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i += 1) {
    if (x[i] !== y[i]) return x[i] > y[i]
  }
  return false
}

/* ---------------- 主流程 ---------------- */

const owner = flag('owner', String(pkg.repository?.url || '').match(/github\.com[/:]([^/]+)\//)?.[1] || '')
const repo = flag('repo', String(pkg.repository?.url || '').match(/github\.com[/:][^/]+\/([^/.]+)/)?.[1] || '')
const localVersion = pkg.version

log('=== 一、市场目录 ===')
const catalog = await fetchCatalog()
let entry = null
let catalogMeta = null
if (catalog.json) {
  catalogMeta = {
    via: catalog.via,
    updated: catalog.json.updated,
    count: catalog.json.count,
    total: (catalog.json.plugins || []).length
  }
  log(`  目录来源   ${catalogMeta.via}`)
  log(`  目录更新   ${catalogMeta.updated}（共 ${catalogMeta.total} 条）`)
  entry = (catalog.json.plugins || []).find(
    (p) => String(p.url || '').toLowerCase().includes(`${owner}/${repo}`.toLowerCase())
  ) || (catalog.json.plugins || []).find((p) => p.name === pkg.name) || null
  if (entry) {
    log(`  ✅ 已收录   ${entry.owner}/${entry.name}  （category: ${entry.category}，added: ${entry.added}）`)
    log(`     页面     ${entry.page}`)
    log(`     安装     ${entry.install}`)
    log(`     npm      ${entry.npm ?? 'null'}    version  ${entry.version ?? 'null'}`)
  } else {
    log(`  ❌ 没找到 ${owner}/${repo} —— 需要给 awesome-dsh-plugin 提收录`)
  }
} else {
  log('  ⚠️ 目录拉取失败：')
  for (const e of catalog.errors) log(`     - ${e}`)
}

log('')
log('=== 二、GitHub 仓库（经 gh-proxy） ===')
let gh = null
try {
  const info = await ghJson(`/repos/${owner}/${repo}`)
  const tags = await ghJson(`/repos/${owner}/${repo}/tags`)
  gh = {
    pushedAt: info.pushed_at,
    branch: info.default_branch,
    stars: info.stargazers_count,
    tags: (tags || []).map((t) => t.name),
    latestTag: tags?.[0]?.name || ''
  }
  const days = Math.floor((Date.now() - Date.parse(gh.pushedAt)) / 86400000)
  log(`  最后 push   ${gh.pushedAt}（${days} 天前）`)
  log(`  最新 tag    ${gh.latestTag || '(没有 tag)'}   共 ${gh.tags.length} 个`)
} catch (error) {
  log(`  ⚠️ ${error?.message || error}`)
}

log('')
log('=== 三、本地 ===')
log(`  本地版本   ${localVersion}`)
const installSpec = (() => {
  try {
    const profile = JSON.parse(
      readFileSync(join(process.env.USERPROFILE || '', '.dsh', 'profiles', 'desktop', 'package.json'), 'utf8')
    )
    return profile.dependencies?.[pkg.name] || ''
  } catch {
    return ''
  }
})()
if (installSpec) {
  const kind = installSpec.startsWith('link:') ? 'link（本地目录）'
    : installSpec.startsWith('file:') ? 'file（本地包）'
    : installSpec.startsWith('github:') ? 'github（远端仓库）'
    : 'npm（registry）'
  log(`  安装形式   ${kind}  ${installSpec}`)
  if (installSpec.startsWith('link:') || installSpec.startsWith('file:')) {
    log('  ⚠️ 本地源安装：市场不会对它做版本对比 —— 这就是「没有更新提示」的原因')
  }
}

log('')
log('=== 结论 ===')
const findings = []
if (entry) {
  if (!entry.npm) findings.push('条目没有 npm 字段 → 市场只能走 github: 安装，更新判据是 git HEAD（commit）')
  if (!entry.version) findings.push('条目没有 version 字段 → 没有 semver 可对比，更新提示只能靠 commit 变化')
  if (entry.npm && entry.version) {
    const behind = newerThan(localVersion, entry.version)
    if (behind === true) findings.push(`目录记的是 ${entry.version}，本地已经 ${localVersion} → 目录落后，需要重新提收录`)
    if (behind === false) findings.push(`目录记的是 ${entry.version}，本地 ${localVersion} → 本地不是更新的一方`)
  }
} else {
  findings.push('目录里没有这条 → 先去 awesome-dsh-plugin 提收录（一个 yml + PR）')
}
if (gh) {
  const tagVer = parseVer(gh.latestTag)
  if (tagVer && newerThan(localVersion, gh.latestTag) === true) {
    findings.push(`GitHub 最新 tag 是 ${gh.latestTag}，本地是 ${localVersion} → 有改动没推上去，别人拿不到`)
  }
}
if (!findings.length) findings.push('三方一致，没有明显缺口')
for (const f of findings) log(`  · ${f}`)

if (JSON_OUT) {
  console.log(JSON.stringify({ owner, repo, localVersion, catalogMeta, entry, gh, installSpec, findings }, null, 2))
}
