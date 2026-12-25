/**
 * 电脑维护体检：只读扫描（scan）+ 受控清理（cleanTemp）。
 *
 * 为什么单开一个文件：`housekeeping.js` 管的是**插件自己**长的东西
 * （日志、合成音频），而这里管的是**整台电脑**——临时目录、回收站、
 * 启动项、内存大户、各盘剩余空间。两者的安全边界完全不同，
 * 混在一起迟早会有人手滑把「清理缓存」写成删系统目录。
 *
 * ─────────────────────────────────────────────────────────────
 * 一、设计原则
 * ─────────────────────────────────────────────────────────────
 * · **零依赖**：只用 node 内置模块（fs / os / path / child_process），
 *   只额外调 Windows 自带的 `reg.exe` 与 `tasklist.exe`，都是 `execFile` 直调，
 *   不经过 shell（不拼字符串 → 没有被注入命令的余地）。
 * · **绝不抛异常**：两个导出函数外面都包了一层 try/catch，
 *   任何失败都退化成 `{ ok:false, reason }`。调用方（webui、定时任务）
 *   拿到的东西永远是普通对象，不需要再写 try。
 * · **一切昂贵操作都有预算**：默认 1.5 秒 / 3 秒。超时立刻停，
 *   返回「已经处理到的部分」并标 `truncated:true`。宁可少报，不能卡住主线程。
 * · **只读优先**：`scan` 不做任何写操作；`cleanTemp` 默认 `dryRun:true`
 *   （只统计不删），真删必须调用方显式传 `dryRun:false`。
 *
 * ─────────────────────────────────────────────────────────────
 * 二、cleanTemp 的安全边界（这里是重点，改之前先读完）
 * ─────────────────────────────────────────────────────────────
 * 1. **白名单目录**：默认只有两个
 *      · `os.tmpdir()`             —— 当前用户的临时目录
 *      · `C:\Windows\Temp`         —— 系统临时目录
 *    调用方可以用 `allowDirs` 显式扩展白名单，但每一项**必须是绝对的、真实存在的目录**。
 *    注意：往 `dirs` 里塞一个白名单外的目录**不会**让它变合法——
 *    `dirs` 只是「要清理哪里」，白名单决定「能不能清」。
 *    `dirs` 里只要有一项不合法，整个调用直接 `{ ok:false }` 返回，一个字节都不动。
 * 2. **路径比较必须先 `path.resolve`**：`C:\Temp\..\..\Windows\System32`
 *    这类穿越在 resolve 之后就会掉到白名单外面去，于是被拒。
 *    大小写按 Windows 习惯忽略（两边都 toLowerCase 再比）。
 * 3. **只删文件，绝不删目录**：目录只用来递归，`rmdir` 一次都不调。
 *    所以哪怕把 `olderThanDays` 写成 0，最多也只是把目录清空，不会把目录删掉。
 * 4. **不跟随符号链接 / 联接点**：`readdir` 拿到的 Dirent 先看
 *    `isSymbolicLink()`，是就整条跳过（既不统计也不递归）；
 *    真删之前再用 `lstat` 复核一次（`isSymbolicLink()` / `isFile()`），
 *    防止「列表时是文件、删的时候已经被换成链接」的竞争。
 *    联接点（junction）在 Windows 上同样报告为 symlink，一并跳过。
 * 5. **只删够老的文件**：`mtime` 早于 `olderThanDays` 天才算候选。
 *    默认 1 天 → 刚生成的文件、正在下载的临时文件都不会被动到。
 *    `olderThanDays <= 0` 表示「不分老少，全部算候选」（测试用；真实界面别默认这个）。
 * 6. **删不掉就跳过**：占用（EBUSY）、权限不足（EPERM/EACCES）、
 *    文件已被别人删了（ENOENT）……统统计入 `skippedBusy` 然后继续下一条。
 *    **一次失败绝不中断整轮清理**——临时目录里被占用的文件是常态，
 *    遇到一个就 abort 的话这个功能等于不可用。
 * 7. **总预算 `budgetMs`**：扫描 + 删除共用同一个截止时间，超时就带着
 *    已完成的数字返回（`truncated:true`），不做「删一半卡住」。
 * 8. **统计口径`scanned`**：见过的普通文件数。
 *    恒有 `deleted + skippedYoung + skippedBusy <= scanned`（预算截断时更小）。
 *
 * ─────────────────────────────────────────────────────────────
 * 三、给 webui 的注意事项
 * ─────────────────────────────────────────────────────────────
 * · `scan` 里 `recycle` / `startup` / `procs` 都**可能是 null**（拿不到就是 null，
 *   不是空数组），界面要按 null 处理成「未知」而不是「0」。
 * · `temp.dirs` 只列「传进来的那几个根目录」的汇总，不是递归的每一层。
 * · 数字单位：`bytes` / `freedBytes` 是**字节**；`memMB` 是 MB（保留 1 位小数）；
 *   `freeGB` / `totalGB` 按 **GiB** 折算（1024³），和资源管理器显示的口径一致。
 * · `generatedAt` 是 ISO 字符串，`new Date(x)` 能直接吃。
 */
import { execFile } from 'node:child_process'
import { existsSync, promises as fsp, statfsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export { humanBytes } from './housekeeping.js'

const IS_WIN = process.platform === 'win32'
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows'
const WIN_TEMP = path.join(SYSTEM_ROOT, 'Temp')
const RECYCLE_BIN = 'C:\\$Recycle.Bin'
const GB = 1024 ** 3
const DAY_MS = 86_400_000

/** 递归深度上限：正常临时目录 3~5 层，40 层已经离谱了，兜一下防止病态目录 */
const MAX_DEPTH = 40
/** 单条路径长度上限：超过这个基本是坏链接或病态目录，直接跳过而不是让 fs 报错 */
const MAX_PATH_LEN = 3000

/** 启动项只看这两个键（HKCU 先、HKLM 后，先用户后系统） */
export const RUN_KEYS = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
  'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
]

// ───────────────────────────── 小工具 ─────────────────────────────

function errText(err) {
  if (!err) return 'unknown'
  try {
    if (typeof err === 'string') return err
    return String(err.code || err.message || err)
  } catch {
    return 'unknown'
  }
}

/** 日志永远不能反过来把主流程搞挂（logger 可能是别人塞进来的任意对象） */
function safeLog(logger, level, msg) {
  try {
    if (!logger) return
    if (typeof logger === 'function') {
      logger(`[maintenance] ${msg}`)
      return
    }
    const fn = logger[level] || logger.log || logger.info
    if (typeof fn === 'function') fn.call(logger, `[maintenance] ${msg}`)
  } catch {
    /* 日志失败就静默 */
  }
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  if (n < min) return min
  if (n > max) return max
  return n
}

function asArray(value) {
  if (Array.isArray(value)) return value
  if (value === undefined || value === null) return []
  return [value]
}

function round(n, digits = 2) {
  const f = 10 ** digits
  const v = Math.round((Number(n) || 0) * f) / f
  return Object.is(v, -0) ? 0 : v
}

/** resolve 一个路径，失败（非法字符/非字符串）返回 null，绝不抛 */
function safeResolve(p) {
  try {
    if (typeof p !== 'string' || !p.trim()) return null
    return path.resolve(p)
  } catch {
    return null
  }
}

function lowerResolved(p) {
  const n = safeResolve(p)
  return n === null ? null : n.toLowerCase()
}

/**
 * child 是否等于 root 或位于 root 之下。
 * 两侧都先 resolve + toLowerCase（Windows 路径不区分大小写），
 * 再补一个分隔符比前缀，避免 `C:\TempX` 被当成 `C:\Temp` 的子目录。
 */
export function isInsideWhitelist(child, root) {
  const c = lowerResolved(child)
  const r = lowerResolved(root)
  if (c === null || r === null) return false
  if (c === r) return true
  const prefix = r.endsWith(path.sep) ? r : r + path.sep
  return c.startsWith(prefix)
}

/** 默认白名单：用户临时目录 + 系统临时目录 */
export function maintenanceWhitelist() {
  const roots = []
  const push = (p) => {
    const n = safeResolve(p)
    if (!n) return
    if (roots.some((r) => r.toLowerCase() === n.toLowerCase())) return
    roots.push(n)
  }
  try {
    push(os.tmpdir())
  } catch {
    /* os.tmpdir 在某些沙箱里会抛，忽略 */
  }
  if (IS_WIN) push(WIN_TEMP)
  return roots
}

// ───────────────────────── child_process ─────────────────────────

/**
 * 跑一个外部命令，**永不 reject**。
 * · 固定 timeout，Windows 下 `windowsHide` 防止闪黑框；
 * · `encoding: 'buffer'`：中文 Windows 的 reg.exe / tasklist.exe 输出是 GBK，
 *   直接按 utf8 解会把中文路径解成乱码（启动项命令行里全是中文安装路径）。
 * · 出错/超时都返回 `{ ok:false }`，由调用方决定怎么退化。
 */
function runCmd(file, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    try {
      execFile(
        file,
        args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' },
        (err, stdout, stderr) => {
          const out = decodeOutput(stdout)
          const errOut = decodeOutput(stderr)
          if (err) {
            finish({ ok: false, error: errText(err), killed: Boolean(err.killed), stdout: out, stderr: errOut })
            return
          }
          finish({ ok: true, stdout: out, stderr: errOut })
        },
      )
    } catch (err) {
      finish({ ok: false, error: errText(err), killed: false, stdout: '', stderr: '' })
    }
  })
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })
let gbkDecoder
let gbkChecked = false

/**
 * 把子进程输出解成字符串。
 * 先按 UTF-8 解；出现替换字符（说明字节序列不是合法 UTF-8）就退到 GBK。
 * Node 24 默认全量 ICU，`new TextDecoder('gbk')` 可用；万一不可用就留 UTF-8 结果。
 */
function decodeOutput(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8')
  if (buf.length === 0) return ''
  const utf8 = utf8Decoder.decode(buf)
  if (!utf8.includes('\uFFFD')) return utf8
  if (!gbkChecked) {
    gbkChecked = true
    try {
      gbkDecoder = new TextDecoder('gbk')
    } catch {
      gbkDecoder = null
    }
  }
  if (!gbkDecoder) return utf8
  try {
    return gbkDecoder.decode(buf)
  } catch {
    return utf8
  }
}

function winSystemExe(name) {
  if (!IS_WIN) return name
  const full = path.join(SYSTEM_ROOT, 'System32', name)
  return existsSync(full) ? full : name
}

// ───────────────────────── 目录树遍历 ─────────────────────────

/**
 * 带预算的递归遍历。**只读**：不删、不改、不跟随链接。
 *
 * @param {string} root                起始目录
 * @param {object} opts
 * @param {number} opts.deadline       epoch ms，超过就停
 * @param {(file:string, st:import('node:fs').Stats)=>any} [opts.onFile] 可 async
 * @returns {Promise<{files:number,bytes:number,dirs:Array,truncated:boolean,rootError:string|null}>}
 */
async function walkTree(root, { deadline, onFile } = {}) {
  const stats = { files: 0, bytes: 0, dirs: [], truncated: false, rootError: null }
  if (typeof root !== 'string' || !root) {
    stats.rootError = 'ENOENT'
    return stats
  }
  const stack = [{ dir: root, depth: 0 }]
  let tick = 0
  while (stack.length > 0) {
    if (Date.now() > deadline) {
      stats.truncated = true
      break
    }
    const { dir, depth } = stack.pop()
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch (err) {
      // 根目录读不到要区分出来（回收站常被权限挡住 → 上层给 null）
      if (depth === 0) stats.rootError = errText(err)
      continue
    }
    let dirFiles = 0
    let dirBytes = 0
    for (const ent of entries) {
      // 每 64 条查一次表，Date.now() 本身也不是免费的
      if ((++tick & 0x3f) === 0 && Date.now() > deadline) {
        stats.truncated = true
        break
      }
      let full
      try {
        full = path.join(dir, ent.name)
      } catch {
        continue
      }
      if (full.length > MAX_PATH_LEN) continue
      // ★ 符号链接 / 联接点：整条跳过，不统计也不递归（防止指到 C:\Windows 去）
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        if (depth + 1 > MAX_DEPTH) continue
        stack.push({ dir: full, depth: depth + 1 })
        continue
      }
      if (!ent.isFile()) continue // 设备、管道、socket 一律不碰
      let st
      try {
        st = await fsp.lstat(full)
      } catch {
        continue
      }
      // 复核：列表时是普通文件，此刻也可能已经被替换成链接
      if (st.isSymbolicLink() || !st.isFile()) continue
      const size = Number(st.size) || 0
      dirFiles += 1
      dirBytes += size
      stats.files += 1
      stats.bytes += size
      if (onFile) {
        try {
          await onFile(full, st)
        } catch {
          /* 单个文件的处理失败不能影响整轮 */
        }
      }
    }
    if (dirFiles > 0 || depth === 0) {
      stats.dirs.push({ path: dir, files: dirFiles, bytes: dirBytes })
    }
    if (stats.truncated) break
  }
  return stats
}

/** 去重 + 去掉「被另一个根包含」的根，避免同一个文件被数两遍 */
function dedupeRoots(list) {
  const out = []
  for (const raw of list) {
    const n = safeResolve(raw)
    if (!n) continue
    const low = n.toLowerCase()
    if (out.some((r) => r.toLowerCase() === low)) continue
    out.push(n)
  }
  // 短的先来，后面被前面的包含就丢掉
  out.sort((a, b) => a.length - b.length)
  const kept = []
  for (const r of out) {
    if (kept.some((k) => isInsideWhitelist(r, k))) continue
    kept.push(r)
  }
  return kept
}

// ───────────────────────── 启动项（注册表） ─────────────────────────

/**
 * 解析 `reg query ...\Run` 的输出。
 *
 * 真实格式（值名的字面里可以带单空格，所以按「4 个空格」切列）：
 *   HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run
 *       OneDrive    REG_SZ    "C:\Users\x\OneDrive.exe" /background
 *      迅雷    REG_SZ    "D:\Program Files\Thunder\Thunder.exe" -autorun
 * 空值的数据段可能什么都没有，`REG_EXPAND_SZ` 也见过，两个都收。
 */
export function parseRegQuery(text) {
  const items = []
  const seen = new Set()
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = String(raw).replace(/\s+$/, '')
    if (!line.trim()) continue
    if (!/^\s/.test(line)) continue // 没有缩进的是键路径本身
    let name = ''
    let command = ''
    const strict = line.match(/^\s+(.+?)\s{4}(REG_[A-Z0-9_]+)\s{4}([\s\S]*)$/)
    if (strict) {
      name = strict[1].trim()
      command = strict[3].trim()
    } else {
      // 少数机器上列宽不是 4 个空格，退化成「两段以上空白」切分
      const parts = line.trim().split(/\s{2,}/)
      if (parts.length < 2) continue
      name = parts[0].trim()
      const rest = parts.slice(1)
      if (rest.length > 0 && /^REG_[A-Z0-9_]+$/.test(rest[0])) rest.shift()
      command = rest.join(' ').trim()
    }
    if (!name) continue
    const key = `${name.toLowerCase()}\u0000${command.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({ name, command })
  }
  return items
}

/** 读 HKCU / HKLM 的 Run 键。拿不到（非 Windows / 都被拒）→ null */
export async function readStartupItems(logger) {
  try {
    if (!IS_WIN) return null
    const exe = winSystemExe('reg.exe')
    const results = await Promise.all(RUN_KEYS.map((key) => runCmd(exe, ['query', key], 3000)))
    const items = []
    let usable = false
    const seen = new Set()
    results.forEach((r, index) => {
      const key = RUN_KEYS[index]
      if (!r.ok) {
        safeLog(logger, 'debug', `reg query 失败：${key}（${r.error || 'unknown'}）`)
        return
      }
      usable = true
      for (const it of parseRegQuery(r.stdout)) {
        const dedupeKey = `${it.name.toLowerCase()}\u0000${it.command.toLowerCase()}`
        if (seen.has(dedupeKey)) continue
        seen.add(dedupeKey)
        items.push({ ...it, key })
      }
    })
    if (!usable) return null
    return { items, count: items.length }
  } catch (err) {
    safeLog(logger, 'warn', `读启动项异常：${errText(err)}`)
    return null
  }
}

// ───────────────────────── 进程内存 TOP5 ─────────────────────────

function parseCsvLine(line) {
  const out = []
  let cur = ''
  let inQuotes = false
  const s = String(line ?? '')
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cur += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cur += ch
      }
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === ',') {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out.map((v) => v.trim())
}

/** `"12,345 K"` → 12345（KB）。解析不出来 → null */
function parseMemKb(cell) {
  const m = String(cell ?? '').match(/([\d.,]+)\s*([KMG]?)/i)
  if (!m) return null
  const num = Number(m[1].replace(/[.,]/g, ''))
  if (!Number.isFinite(num)) return null
  const unit = (m[2] || 'K').toUpperCase()
  if (unit === 'K') return num
  if (unit === 'M') return num * 1024
  if (unit === 'G') return num * 1024 * 1024
  return num
}

/**
 * 解析 `tasklist /fo csv /nh`，取内存最大的前 N 个。
 * 每行形如：`"chrome.exe","1234","Console","1","312,456 K"`
 * 进程名里可能带逗号（罕见但真见过），所以必须用正经的 CSV 解析而不是 split(',')。
 */
export function parseTasklistCsv(text, limit = 5) {
  const rows = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || !line.includes('"')) continue
    const cols = parseCsvLine(line)
    if (cols.length < 5) continue
    const name = cols[0]
    if (!name) continue
    const kb = parseMemKb(cols[4])
    if (kb === null) continue
    const pid = Number(cols[1])
    rows.push({
      name,
      memMB: round(kb / 1024, 1),
      pid: Number.isFinite(pid) ? pid : 0,
    })
  }
  rows.sort((a, b) => b.memMB - a.memMB)
  const n = Number(limit)
  const cap = Number.isFinite(n) && n > 0 ? Math.floor(n) : 5
  return rows.slice(0, cap)
}

/** 内存占用前 N 的进程。拿不到 → null */
export async function readTopProcs(limit = 5, logger) {
  try {
    if (!IS_WIN) return null
    const exe = winSystemExe('tasklist.exe')
    const r = await runCmd(exe, ['/fo', 'csv', '/nh'], 3000)
    if (!r.ok) {
      safeLog(logger, 'debug', `tasklist 失败：${r.error || 'unknown'}`)
      return null
    }
    const rows = parseTasklistCsv(r.stdout, limit)
    return rows.length > 0 ? rows : null
  } catch (err) {
    safeLog(logger, 'warn', `读进程异常：${errText(err)}`)
    return null
  }
}

// ───────────────────────── 磁盘 ─────────────────────────

/** 每个固定盘的 free/total（GiB）。拿不到就跳过，永不抛 */
export function readDisks() {
  const out = []
  const push = (drive, mountPath) => {
    let s
    try {
      s = statfsSync(mountPath)
    } catch {
      return
    }
    const bsize = Number(s.bsize) || 0
    const blocks = Number(s.blocks) || 0
    const avail = Number(s.bavail) || Number(s.bfree) || 0
    const totalBytes = bsize * blocks
    if (!(totalBytes > 0)) return
    const freeBytes = bsize * avail
    out.push({
      drive,
      freeGB: round(freeBytes / GB, 2),
      totalGB: round(totalBytes / GB, 2),
    })
  }
  if (IS_WIN) {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      // 空光驱/未挂载的盘 statfsSync 会抛，直接跳过
      push(`${letter}:`, `${letter}:\\`)
    }
    return out
  }
  push('/', '/')
  return out
}

// ───────────────────────── scan ─────────────────────────

/**
 * 体检扫描（只读）。
 *
 * @param {object} [options]
 * @param {string[]} [options.dirs]      要统计的临时目录，默认 [os.tmpdir(), C:\Windows\Temp]
 * @param {number} [options.budgetMs]    遍历预算，默认 1500
 * @param {any} [options.logger]         可选日志器
 * @returns {Promise<{ok:boolean, reason?:string, generatedAt?:string,
 *   temp?:{files:number,bytes:number,dirs:Array<{path:string,files:number,bytes:number,exists:boolean}>,truncated:boolean},
 *   recycle?:{path:string,bytes:number,files:number,truncated:boolean}|null,
 *   startup?:{items:Array<{name:string,command:string,key:string}>,count:number}|null,
 *   procs?:Array<{name:string,memMB:number,pid:number}>|null,
 *   disks?:Array<{drive:string,freeGB:number,totalGB:number}>, truncated?:boolean, tookMs?:number}>}
 */
export async function scan(arg = {}) {
  const { dirs, budgetMs = 1500, logger } = arg ?? {}
  const started = Date.now()
  try {
    const budget = clampNumber(budgetMs, 1500, 100, 60_000)
    const deadline = started + budget
    // 临时目录占大头，回收站分剩下的；目录遍历通常几十毫秒就结束，实际不会互相饿死
    const tempDeadline = started + Math.max(120, Math.floor(budget * 0.75))

    const requested = asArray(dirs).filter((d) => typeof d === 'string' && d.trim())
    const roots = requested.length > 0 ? dedupeRoots(requested) : dedupeRoots(maintenanceWhitelist())

    const temp = { files: 0, bytes: 0, dirs: [], truncated: false }
    for (const root of roots) {
      if (Date.now() > tempDeadline) {
        temp.truncated = true
        break
      }
      const w = await walkTree(root, { deadline: tempDeadline })
      temp.files += w.files
      temp.bytes += w.bytes
      temp.dirs.push({ path: root, files: w.files, bytes: w.bytes, exists: !w.rootError })
      if (w.truncated) temp.truncated = true
    }
    if (temp.truncated) safeLog(logger, 'debug', `临时目录统计被预算截断（${budget}ms）`)

    // 回收站：读不到就是 null（普通权限读 C:\$Recycle.Bin 常被拒）
    let recycle = null
    if (IS_WIN) {
      const w = await walkTree(RECYCLE_BIN, { deadline })
      if (!w.rootError) {
        recycle = { path: RECYCLE_BIN, bytes: w.bytes, files: w.files, truncated: w.truncated }
      } else {
        safeLog(logger, 'debug', `回收站不可读：${w.rootError}`)
      }
    }

    // 两个外部命令并发跑，各 3 秒上限
    const [startup, procs] = await Promise.all([readStartupItems(logger), readTopProcs(5, logger)])
    const disks = readDisks()

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      temp,
      recycle,
      startup,
      procs,
      disks,
      truncated: temp.truncated || Boolean(recycle && recycle.truncated),
      tookMs: Date.now() - started,
    }
  } catch (err) {
    safeLog(logger, 'warn', `scan 整体失败：${errText(err)}`)
    return { ok: false, reason: `scan 失败：${errText(err)}`, tookMs: Date.now() - started }
  }
}

// ───────────────────────── cleanTemp ─────────────────────────

/**
 * 清理临时文件。**默认 dryRun（只统计不删）**。
 *
 * 安全边界见文件顶部注释，这里只重复最关键的三条：
 *   ① 目标必须在白名单里，否则整个调用 `{ ok:false }` 直接返回，一个字节都不动；
 *   ② 只 unlink 文件，从不删目录；
 *   ③ 删不掉（占用/权限）计入 `skippedBusy` 继续下一条，绝不中断。
 *
 * @param {object} [options]
 * @param {string[]} [options.dirs]          目标目录，默认白名单里的两个临时目录
 * @param {number} [options.olderThanDays]   只删 mtime 早于 N 天的文件，默认 1
 * @param {boolean} [options.dryRun]         默认 true；真删必须显式 false
 * @param {number} [options.budgetMs]        总预算，默认 3000
 * @param {any} [options.logger]             可选日志器
 * @param {string[]} [options.allowDirs]     显式扩展白名单（必须是绝对且存在的目录）
 * @returns {Promise<{ok:boolean, reason?:string, dryRun?:boolean, scanned?:number,
 *   deleted?:number, freedBytes?:number, skippedBusy?:number, skippedYoung?:number,
 *   dirs?:Array<{path:string,deleted:number,freedBytes:number,exists:boolean}>,
 *   rejected?:string[], truncated?:boolean, tookMs?:number}>}
 */
export async function cleanTemp(arg = {}) {
  const { dirs, olderThanDays = 1, dryRun = true, budgetMs = 3000, logger, allowDirs } = arg ?? {}
  const started = Date.now()
  try {
    const budget = clampNumber(budgetMs, 3000, 50, 60_000)
    const deadline = started + budget
    const drying = dryRun !== false // 只有明确的 false 才真删
    const days = Number(olderThanDays)
    // 0 天 = 全算候选；用 -1 兜一下时钟抖动（mtime 比 now 还新一点点的情况）
    const thresholdMs = Number.isFinite(days) && days > 0 ? days * DAY_MS : -1
    const now = started

    // ① 白名单：默认两个临时目录 + 调用方显式授权的目录
    const whitelist = maintenanceWhitelist()
    for (const raw of asArray(allowDirs)) {
      if (typeof raw !== 'string' || !raw.trim()) {
        safeLog(logger, 'warn', `allowDirs 里有非字符串，已忽略`)
        continue
      }
      if (!path.isAbsolute(raw)) {
        safeLog(logger, 'warn', `allowDirs 只接受绝对路径，已忽略：${raw}`)
        continue
      }
      const n = safeResolve(raw)
      if (!n || !existsSync(n)) {
        safeLog(logger, 'warn', `allowDirs 指向的目录不存在，已忽略：${raw}`)
        continue
      }
      if (!whitelist.some((r) => r.toLowerCase() === n.toLowerCase())) whitelist.push(n)
    }

    const requested = asArray(dirs).filter((d) => d !== null && d !== undefined)
    const wanted = requested.length > 0 ? requested : maintenanceWhitelist()

    // ② 逐个 resolve 后判白名单；只要有一个不合法，整轮拒绝（不做「部分清理」）
    const targets = []
    const rejected = []
    for (const raw of wanted) {
      if (typeof raw !== 'string' || !raw.trim()) {
        rejected.push(String(raw))
        continue
      }
      const resolved = safeResolve(raw)
      if (!resolved) {
        rejected.push(raw)
        continue
      }
      if (!whitelist.some((root) => isInsideWhitelist(resolved, root))) {
        rejected.push(resolved)
        continue
      }
      if (!targets.some((t) => t.toLowerCase() === resolved.toLowerCase())) targets.push(resolved)
    }

    if (rejected.length > 0) {
      safeLog(logger, 'warn', `拒绝清理白名单外的路径：${rejected.join(' | ')}`)
      return {
        ok: false,
        reason: `拒绝清理白名单外的路径（只允许 ${whitelist.join(' / ')}）：${rejected.join(' | ')}`,
        rejected,
        dryRun: drying,
        scanned: 0,
        deleted: 0,
        freedBytes: 0,
        skippedBusy: 0,
        skippedYoung: 0,
        dirs: [],
        truncated: false,
        tookMs: Date.now() - started,
      }
    }

    // ③ 逐个根遍历并删（或只统计）
    const perDir = targets.map((p) => ({ path: p, deleted: 0, freedBytes: 0, exists: true }))
    const totals = { scanned: 0, deleted: 0, freedBytes: 0, skippedBusy: 0, skippedYoung: 0, truncated: false }

    for (let i = 0; i < targets.length; i += 1) {
      if (Date.now() > deadline) {
        totals.truncated = true
        break
      }
      const target = targets[i]
      const slot = perDir[i]
      const w = await walkTree(target, {
        deadline,
        onFile: async (full, st) => {
          totals.scanned += 1
          const size = Number(st.size) || 0
          const age = now - Number(st.mtimeMs)
          if (age < thresholdMs) {
            totals.skippedYoung += 1
            return
          }
          // 删前再验一次：路径必须还在这个根里面（防 resolve 之外的意外）
          if (!isInsideWhitelist(full, target)) {
            totals.skippedBusy += 1
            return
          }
          if (drying) {
            totals.deleted += 1
            totals.freedBytes += size
            slot.deleted += 1
            slot.freedBytes += size
            return
          }
          try {
            await fsp.unlink(full)
            totals.deleted += 1
            totals.freedBytes += size
            slot.deleted += 1
            slot.freedBytes += size
          } catch {
            // 占用 / 权限 / 已被别人删 —— 一律记一笔然后继续，绝不中断
            totals.skippedBusy += 1
          }
        },
      })
      slot.exists = !w.rootError
      if (w.truncated) totals.truncated = true
      if (totals.truncated && Date.now() > deadline) break
    }

    if (drying) safeLog(logger, 'debug', `dryRun：本可释放 ${totals.freedBytes} 字节（${totals.deleted} 个文件）`)

    return {
      ok: true,
      dryRun: drying,
      scanned: totals.scanned,
      deleted: totals.deleted,
      freedBytes: totals.freedBytes,
      skippedBusy: totals.skippedBusy,
      skippedYoung: totals.skippedYoung,
      dirs: perDir,
      truncated: totals.truncated,
      tookMs: Date.now() - started,
    }
  } catch (err) {
    safeLog(logger, 'warn', `cleanTemp 整体失败：${errText(err)}`)
    return { ok: false, reason: `cleanTemp 失败：${errText(err)}`, tookMs: Date.now() - started }
  }
}
