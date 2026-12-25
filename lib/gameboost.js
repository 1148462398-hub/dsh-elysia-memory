/**
 * 游戏模式（Game Boost）内核。
 *
 * 用途：DSH 检测到你在玩游戏时，把**调用方显式指定**的后台程序降优先级 / 限核，
 * 退出游戏后按原值精确还原，让游戏吃得饱一点。
 *
 * ── 安全边界（硬性，改代码前先读）────────────────────────────────────────────
 * 1. **只改优先级（PriorityClass）与 CPU 亲和性（ProcessorAffinity）**。
 *    **绝不调用 Stop-Process / taskkill / 任何终止类 API**（除本段说明外，代码与内嵌脚本里
 *    一个终止类调用都没有；本模块没有任何「结束别人」的能力）。
 * 2. **只对调用方显式给出的进程名动手（白名单式）**，绝不自动扫描、挑选或"顺手"压低一堆进程。
 * 3. **每次改之前先读原值**，原值随 `changed` 一起返回；`restore()` 只按原值还原。
 *    还原后还会回读校验；校验不过、进程已退出、权限不足都如实进 `failed`，不假装成功。
 * 4. **系统关键进程永远跳过**（见 PROTECTED_PROCESSES），即使调用方传进来也跳过，
 *    并在结果 `skipped` 里说明原因。
 * 5. 所有公开函数**绝不抛异常**，失败一律返回 `{ ok:false, reason }`。
 * 6. 超时：`execFile` 的 timeout 只会终止**我们自己刚起的那一个 powershell.exe 辅助进程**，
 *    永远不触碰任何目标进程。超时返回 `{ ok:false, reason:'超时' }`，不挂住宿主。
 *
 * 实现备注：
 * - 一次 PowerShell 调用批量处理所有目标，不按进程数起多次（启动开销约 300-800ms/次）。
 * - 输出强制 UTF-8：脚本开头 `[Console]::OutputEncoding = [Text.Encoding]::UTF8`，
 *   结果用 `ConvertTo-Json -Compress` 单行 JSON 回传。
 * - 进程名匹配是 `$names -contains $_.ProcessName`（Windows 字符串比较大小写不敏感），
 *   同名进程**全部**处理；调用方给的 `名字.exe` 会先去掉 `.exe`。
 * - 亲和性掩码 = 前 N 核：`([int64]1 -shl N) - 1`，N 由 `[Environment]::ProcessorCount` 封顶。
 * - ⚠️ PowerShell 5.1 的 `ConvertFrom-Json -InputObject` 返回数组时带 NoEnumerate，
 *   `@(ConvertFrom-Json ...)` 会得到「一个元素、而元素本身是数组」的嵌套坑。
 *   所以入参一律先解析到变量，再 `$var | ForEach-Object` 展开，别直接塞进 `@()`。
 * - 已知残余风险：`restore()` 用 `pid + 进程名` 认人。如果进程已退出、PID 又被**同名**进程复用，
 *   理论上会还原到新进程上（概率极低，且只改优先级/亲和性，不终止任何东西）。
 */

import { execFile } from 'node:child_process'

/** 系统关键进程：永不调整（比较时统一小写） */
export const PROTECTED_PROCESSES = Object.freeze([
  'lsass',
  'csrss',
  'winlogon',
  'services',
  'smss',
  'system',
  'msmpeng',
  'memcompression',
  'explorer'
])

const PROTECTED = new Set(PROTECTED_PROCESSES)

/**
 * 保守的游戏清单（已归一化成「小写、只留字母数字」）。
 * 只收确定性高的：主流 3A / 网游的可执行名、以及少数引擎进程名。
 * 平台客户端（steam / epic / battle.net …）**不算**游戏，见 NOT_GAME。
 */
const GAME_HINTS = new Set([
  // 引擎 / 运行时
  'unityplayer',
  'unrealengine',
  'ue4game',
  'ue5game',
  'godot',
  // 单机 / 开放世界
  'gta5',
  'gta5enhanced',
  'gtav',
  'rdr2',
  'reddeadredemption2',
  'eldenring',
  'cyberpunk2077',
  'witcher3',
  'thewitcher3',
  'bg3',
  'bg3dx11',
  'bg3dx12',
  'baldursgate3',
  'palworld',
  'palworldwin64shipping',
  'sonsoftheforest',
  'hades',
  'hades2',
  'factorio',
  'terraria',
  'stardewvalley',
  'minecraft',
  // 竞技 / 网游
  'cs2',
  'counterstrike2',
  'csgo',
  'valorant',
  'valorantwin64shipping',
  'r5apex',
  'apexlegends',
  'pubg',
  'tslgame',
  'fortnite',
  'fortniteclientwin64shipping',
  'dota2',
  'leagueoflegends',
  'rocketleague',
  'overwatch',
  'diabloiv',
  'worldofwarcraft',
  'pathofexile',
  'deadlock',
  'thefinals',
  'marvelrivals',
  // 二次元
  'genshinimpact',
  'yuanshen',
  'starrail',
  'zenlesszonezero',
  'honkaiimpact3',
  'bh3'
])

/** 平台 / 启动器 / 辅助进程：明确不算「在玩游戏」 */
const NOT_GAME = new Set([
  'steam',
  'steamwebhelper',
  'steamservice',
  'epicgameslauncher',
  'epicwebhelper',
  'battle',
  'battlenet',
  'blizzarderror',
  'origin',
  'eadesktop',
  'eabackgroundservice',
  'upc',
  'uplay',
  'ubisoftconnect',
  'goggalaxy',
  'wegame',
  'riotclient',
  'riotclientservices',
  'rockstargameslauncher',
  'socialclubhelper'
])

/** PriorityClass 接受的名字（Windows 的写法，大小写敏感由 PowerShell 自己处理） */
const MODE_TO_PRIORITY = Object.freeze({
  idle: 'Idle',
  belownormal: 'BelowNormal'
})

const PS_EXE = 'powershell.exe'

// ────────────────────────────── 基础工具 ──────────────────────────────

function toPositiveInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/**
 * 跑一个 PowerShell 脚本，拿 stdout。
 * 超时/启动失败/非零退出都转成 `{ ok:false, reason }`，绝不抛。
 * env 用来传数据（JSON），避免把调用方字符串拼进脚本里被注入或引号打断。
 */
function runPowerShell(script, timeoutMs, envExtra) {
  const timeout = toPositiveInt(timeoutMs, 8000)
  return new Promise((resolve) => {
    try {
      execFile(
        PS_EXE,
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          windowsHide: true,
          encoding: 'utf8',
          timeout,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, ...(envExtra ?? {}) }
        },
        (error, stdout, stderr) => {
          if (error) {
            if (error.killed || error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT') {
              resolve({ ok: false, reason: '超时', timedOut: true })
              return
            }
            const tail = String(stderr ?? '')
              .trim()
              .split(/\r?\n/)
              .filter(Boolean)
              .slice(-3)
              .join(' | ')
            resolve({
              ok: false,
              reason: `PowerShell 执行失败：${error.message}${tail ? `（${tail}）` : ''}`
            })
            return
          }
          resolve({ ok: true, stdout: String(stdout ?? '') })
        }
      )
    } catch (error) {
      resolve({ ok: false, reason: `无法启动 PowerShell：${error?.message ?? error}` })
    }
  })
}

/** 从可能夹着警告/空行的 stdout 里抠出第一个 JSON 对象 */
function parseObject(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '').trim()
  if (!raw) return null
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
}

/** PowerShell 的单元素数组在 JSON 里有时会被拆平，统一包回数组 */
function asArray(value) {
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function cleanPriority(value) {
  if (value === null || value === undefined || value === '') return null
  return String(value)
}

/** 取 basename 并去掉 .exe（接受完整路径） */
function baseName(name) {
  const text = String(name ?? '').trim()
  if (!text) return ''
  const seg = text.split(/[\\/]/).pop() ?? text
  return seg.replace(/\.exe$/i, '').trim()
}

/** 归一化：小写、只留 a-z0-9（"Stardew Valley" → "stardewvalley"） */
function normalizeKey(name) {
  return baseName(name)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

/** 清理并去重调用方给的进程名（去 .exe、去空、大小写不敏感去重） */
function cleanNames(names) {
  const out = []
  const seen = new Set()
  for (const raw of asArray(names)) {
    const name = baseName(raw)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(name)
  }
  return out
}

/** mode 归一化：'idle' / 'belowNormal'（大小写不敏感）→ Windows PriorityClass 名 */
function resolvePriorityMode(mode) {
  const key = String(mode ?? '')
    .trim()
    .toLowerCase()
  return MODE_TO_PRIORITY[key] ?? null
}

function normalizeChanged(value) {
  const out = []
  for (const item of asArray(value)) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name ?? '').trim()
    if (!name) continue
    const pid = Number(item.pid)
    out.push({
      name,
      pid: Number.isFinite(pid) && pid > 0 ? Math.floor(pid) : 0,
      before: {
        priority: cleanPriority(item?.before?.priority),
        affinity: toNumberOrNull(item?.before?.affinity)
      },
      after: {
        priority: cleanPriority(item?.after?.priority),
        affinity: toNumberOrNull(item?.after?.affinity)
      }
    })
  }
  return out
}

function normalizeSkipped(value) {
  const out = []
  for (const item of asArray(value)) {
    if (!item || typeof item !== 'object') continue
    out.push({
      name: String(item.name ?? ''),
      reason: String(item.reason ?? '未知原因')
    })
  }
  return out
}

// ────────────────────────────── PowerShell 脚本 ──────────────────────────────

/** 前台窗口 → 进程名/PID/标题 */
const FOREGROUND_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$result = [ordered]@{ ok = $false; reason = '未知错误' }
try {
  Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class DshGameBoostForeground {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", SetLastError = true)] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int count);
}
"@
  $hWnd = [DshGameBoostForeground]::GetForegroundWindow()
  if ($hWnd -eq [IntPtr]::Zero) {
    $result = [ordered]@{ ok = $false; reason = '没有前台窗口' }
  } else {
    $fgPid = [uint32]0
    [void][DshGameBoostForeground]::GetWindowThreadProcessId($hWnd, [ref]$fgPid)
    $sb = New-Object System.Text.StringBuilder 1024
    [void][DshGameBoostForeground]::GetWindowTextW($hWnd, $sb, 1024)
    $proc = Get-Process -Id $fgPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) {
      $result = [ordered]@{ ok = $false; reason = "取不到 PID $fgPid 对应的进程" }
    } else {
      $result = [ordered]@{
        ok = $true
        processName = [string]$proc.ProcessName
        pid = [int]$proc.Id
        title = [string]$sb.ToString()
      }
    }
  }
} catch {
  $result = [ordered]@{ ok = $false; reason = [string]$_.Exception.Message }
}
$result | ConvertTo-Json -Compress
`

/**
 * 批量降优先级 / 限核。
 * 数据经环境变量传入：DSH_GB_NAMES（JSON 数组）、DSH_GB_MODE（Idle/BelowNormal）、
 * DSH_GB_AFFINITY_CORES（'' 或 >=1 的整数）。
 * 顺序严格是「先读原值 → 再改 → 回读」，改失败会尝试把已改的字段回滚。
 */
const SUPPRESS_SCRIPT = `
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$names = @()
if ($env:DSH_GB_NAMES) {
  try {
    $parsedNames = ConvertFrom-Json -InputObject $env:DSH_GB_NAMES
    $names = @($parsedNames | ForEach-Object { [string]$_ })
  } catch { $names = @() }
}
$mode = [string]$env:DSH_GB_MODE
$coresText = [string]$env:DSH_GB_AFFINITY_CORES
$useAffinity = $false
$mask = [int64]0
if ($coresText -ne '') {
  $n = 0
  [void][int]::TryParse($coresText, [ref]$n)
  if ($n -gt 0) {
    $coreCount = [Environment]::ProcessorCount
    if ($n -gt $coreCount) { $n = $coreCount }
    $mask = ([int64]1 -shl $n) - 1
    $useAffinity = $true
  }
}
$changed = New-Object System.Collections.ArrayList
$skipped = New-Object System.Collections.ArrayList

$targets = @(Get-Process | Where-Object { $names -contains $_.ProcessName })
$seenNames = @($targets | ForEach-Object { $_.ProcessName })
foreach ($wanted in $names) {
  if ($seenNames -notcontains $wanted) {
    [void]$skipped.Add([ordered]@{ name = [string]$wanted; reason = '未找到同名进程' })
  }
}

foreach ($p in $targets) {
  $pName = [string]$p.ProcessName
  # ⚠️ 不能叫 $pId：PowerShell 变量大小写不敏感，$pId 就是只读自动变量 $PID，
  #    赋值会静默失败（错误只进 stderr），结果把「辅助进程自己的 PID」当成了目标进程。
  $procId = [int]$p.Id
  $beforePriority = $null
  $beforeAffinity = $null
  try { $beforePriority = [string]$p.PriorityClass } catch { $beforePriority = $null }
  try { $beforeAffinity = [int64]$p.ProcessorAffinity.ToInt64() } catch { $beforeAffinity = $null }

  if ($null -eq $beforePriority) {
    [void]$skipped.Add([ordered]@{ name = $pName; reason = '读不到原优先级（权限不足或进程拒绝访问）' })
    continue
  }

  $priorityDone = $false
  $affinityDone = $false
  $failReason = ''
  try {
    if ($mode -ne '') { $p.PriorityClass = $mode; $priorityDone = $true }
  } catch { $failReason = [string]$_.Exception.Message }
  if ($failReason -eq '' -and $useAffinity -and $null -ne $beforeAffinity) {
    try { $p.ProcessorAffinity = [IntPtr]([int64]$mask); $affinityDone = $true } catch { $failReason = [string]$_.Exception.Message }
  }

  if ($failReason -ne '') {
    if ($priorityDone) { try { $p.PriorityClass = $beforePriority } catch { } }
    if ($affinityDone) { try { $p.ProcessorAffinity = [IntPtr]([int64]$beforeAffinity) } catch { } }
    [void]$skipped.Add([ordered]@{ name = $pName; reason = "修改失败并已尝试回滚：$failReason" })
    continue
  }

  $p.Refresh()
  $afterPriority = $null
  $afterAffinity = $null
  try { $afterPriority = [string]$p.PriorityClass } catch { }
  try { $afterAffinity = [int64]$p.ProcessorAffinity.ToInt64() } catch { }

  [void]$changed.Add([ordered]@{
    name = $pName
    pid = $procId
    before = [ordered]@{ priority = $beforePriority; affinity = $beforeAffinity }
    after = [ordered]@{ priority = $afterPriority; affinity = $afterAffinity }
  })
}

[ordered]@{ changed = @($changed); skipped = @($skipped) } | ConvertTo-Json -Compress -Depth 6
`

/**
 * 按 records 里记下的原值还原。
 * 数据经环境变量 DSH_GB_RECORDS 传入（suppress 的 changed 数组 JSON）。
 * 找不到进程 / 同名校验不过 → failed，原因统一 '进程已退出'；还原后逐个回读校验。
 */
const RESTORE_SCRIPT = `
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$records = @()
if ($env:DSH_GB_RECORDS) {
  try {
    $parsedRecords = ConvertFrom-Json -InputObject $env:DSH_GB_RECORDS
    $records = @($parsedRecords | ForEach-Object { $_ })
  } catch { $records = @() }
}
$restored = New-Object System.Collections.ArrayList
$failed = New-Object System.Collections.ArrayList

foreach ($r in $records) {
  $rName = [string]$r.name
  $rPid = 0
  [void][int]::TryParse([string]$r.pid, [ref]$rPid)
  $wantPriority = $null
  $wantAffinity = $null
  if ($null -ne $r.before) {
    if ($null -ne $r.before.priority) { $wantPriority = [string]$r.before.priority }
    if ($null -ne $r.before.affinity) { $wantAffinity = [int64]$r.before.affinity }
  }

  $proc = $null
  try { $proc = Get-Process -Id $rPid -ErrorAction SilentlyContinue } catch { $proc = $null }
  if ($null -eq $proc -or ([string]$proc.ProcessName -ne $rName)) {
    [void]$failed.Add([ordered]@{ name = $rName; pid = $rPid; reason = '进程已退出' })
    continue
  }

  $errors = New-Object System.Collections.ArrayList
  if ($null -ne $wantPriority) {
    try { $proc.PriorityClass = $wantPriority } catch { [void]$errors.Add("优先级还原失败：$([string]$_.Exception.Message)") }
  }
  if ($null -ne $wantAffinity) {
    try { $proc.ProcessorAffinity = [IntPtr]([int64]$wantAffinity) } catch { [void]$errors.Add("亲和性还原失败：$([string]$_.Exception.Message)") }
  }

  $proc.Refresh()
  if ($null -ne $wantPriority) {
    try {
      if ([string]$proc.PriorityClass -ne $wantPriority) {
        [void]$errors.Add("优先级校验不一致（当前 $([string]$proc.PriorityClass)）")
      }
    } catch { [void]$errors.Add('优先级校验读不到') }
  }
  if ($null -ne $wantAffinity) {
    try {
      $curAffinity = [int64]$proc.ProcessorAffinity.ToInt64()
      if ($curAffinity -ne $wantAffinity) {
        [void]$errors.Add("亲和性校验不一致（当前 $curAffinity）")
      }
    } catch { [void]$errors.Add('亲和性校验读不到') }
  }

  if ($errors.Count -gt 0) {
    [void]$failed.Add([ordered]@{ name = $rName; pid = $rPid; reason = ($errors -join '；') })
  } else {
    [void]$restored.Add([ordered]@{ name = $rName; pid = $rPid })
  }
}

[ordered]@{ restored = @($restored); failed = @($failed) } | ConvertTo-Json -Compress -Depth 6
`

/** 只读查询：同名进程的当前优先级 / 亲和性 */
const STATUS_SCRIPT = `
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$names = @()
if ($env:DSH_GB_NAMES) {
  try {
    $parsedNames = ConvertFrom-Json -InputObject $env:DSH_GB_NAMES
    $names = @($parsedNames | ForEach-Object { [string]$_ })
  } catch { $names = @() }
}
$all = @(Get-Process)
$items = New-Object System.Collections.ArrayList
foreach ($n in $names) {
  $matched = @($all | Where-Object { $_.ProcessName -ieq [string]$n })
  if ($matched.Count -eq 0) {
    [void]$items.Add([ordered]@{ name = [string]$n; pid = $null; found = $false; priority = $null; affinity = $null })
    continue
  }
  foreach ($p in $matched) {
    $priority = $null
    $affinity = $null
    try { $priority = [string]$p.PriorityClass } catch { }
    try { $affinity = [int64]$p.ProcessorAffinity.ToInt64() } catch { }
    [void]$items.Add([ordered]@{
      name = [string]$p.ProcessName
      pid = [int]$p.Id
      found = $true
      priority = $priority
      affinity = $affinity
    })
  }
}
[ordered]@{ items = @($items) } | ConvertTo-Json -Compress -Depth 4
`

// ────────────────────────────── 公开 API ──────────────────────────────

/**
 * 取当前前台窗口对应进程。
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ok:true, processName:string, pid:number, title:string}|{ok:false, reason:string}>}
 */
export async function detectForeground({ timeoutMs = 2000 } = {}) {
  try {
    const run = await runPowerShell(FOREGROUND_SCRIPT, timeoutMs)
    if (!run.ok) return { ok: false, reason: run.reason }
    const parsed = parseObject(run.stdout)
    if (!parsed) return { ok: false, reason: '前台探测输出无法解析' }
    if (parsed.ok !== true) return { ok: false, reason: String(parsed.reason ?? '前台探测失败') }
    const processName = String(parsed.processName ?? '').trim()
    if (!processName) return { ok: false, reason: '前台进程名为空' }
    const pid = Number(parsed.pid)
    return {
      ok: true,
      processName,
      pid: Number.isFinite(pid) && pid > 0 ? Math.floor(pid) : 0,
      title: String(parsed.title ?? '')
    }
  } catch (error) {
    return { ok: false, reason: `前台探测异常：${error?.message ?? error}` }
  }
}

/**
 * 这个进程名像不像「游戏正在运行」。
 * 保守清单 + 调用方 extra（大小写不敏感）。extra 是显式指定，优先于清单的否定项。
 * @param {string} processName
 * @param {string[]} [extra]
 * @returns {boolean}
 */
export function isLikelyGame(processName, extra = []) {
  try {
    const raw = baseName(processName)
    const key = normalizeKey(raw)
    if (!key) return false

    for (const item of asArray(extra)) {
      const extraKey = normalizeKey(item)
      if (extraKey && extraKey === key) return true
    }

    if (NOT_GAME.has(key)) return false
    if (GAME_HINTS.has(key)) return true
    // UE 打包游戏的常见后缀，如 valorant-win64-shipping / xxx-win32-shipping
    if (/-win(?:32|64)-shipping$/i.test(raw)) return true
    return false
  } catch {
    return false
  }
}

/**
 * 把指定进程降优先级 / 限核（可逆）。
 * @param {{
 *   names?: string[],
 *   affinityCores?: number|null,
 *   mode?: 'idle'|'belowNormal',
 *   timeoutMs?: number
 * }} [options]
 * @returns {Promise<{ok:true, changed:Array<{name:string,pid:number,before:{priority:string|null,affinity:number|null},after:{priority:string|null,affinity:number|null}}>, skipped:Array<{name:string,reason:string}>}|{ok:false, reason:string}>}
 */
export async function suppress({ names, affinityCores = 2, mode = 'idle', timeoutMs = 8000 } = {}) {
  try {
    const priority = resolvePriorityMode(mode)
    if (!priority) {
      return { ok: false, reason: `不支持的模式：${String(mode)}（只能是 idle 或 belowNormal）` }
    }

    let cores = affinityCores
    if (cores === null || cores === undefined) cores = 0
    if (!Number.isInteger(cores) || cores < 0) {
      return { ok: false, reason: 'affinityCores 必须是 >= 0 的整数（0 或 null 表示不动亲和性）' }
    }

    const wanted = cleanNames(names)
    if (wanted.length === 0) {
      return { ok: false, reason: 'names 为空：只接受调用方显式给出的进程名' }
    }

    const targets = []
    const skipped = []
    for (const name of wanted) {
      if (PROTECTED.has(name.toLowerCase())) {
        skipped.push({ name, reason: `系统关键进程（${name}），永不调整` })
      } else {
        targets.push(name)
      }
    }
    // 全是保护进程：一次 PowerShell 都不用起
    if (targets.length === 0) return { ok: true, changed: [], skipped }

    const run = await runPowerShell(SUPPRESS_SCRIPT, timeoutMs, {
      DSH_GB_NAMES: JSON.stringify(targets),
      DSH_GB_MODE: priority,
      DSH_GB_AFFINITY_CORES: String(cores)
    })
    if (!run.ok) return { ok: false, reason: run.reason }

    const parsed = parseObject(run.stdout)
    if (!parsed) return { ok: false, reason: '降级输出无法解析' }
    return {
      ok: true,
      changed: normalizeChanged(parsed.changed),
      skipped: skipped.concat(normalizeSkipped(parsed.skipped))
    }
  } catch (error) {
    return { ok: false, reason: `降级异常：${error?.message ?? error}` }
  }
}

/**
 * 按 suppress 返回的 records 精确还原原值。
 * @param {{ records?: Array<{name:string,pid:number,before:{priority:string|null,affinity:number|null}}>, timeoutMs?: number }} [options]
 * @returns {Promise<{ok:true, restored:Array<{name:string,pid:number}>, failed:Array<{name:string,pid:number,reason:string}>}|{ok:false, reason:string}>}
 */
export async function restore({ records, timeoutMs = 8000 } = {}) {
  try {
    const list = asArray(records).filter(
      (record) => record && typeof record === 'object' && String(record.name ?? '').trim()
    )
    if (list.length === 0) return { ok: true, restored: [], failed: [] }

    const payload = list.map((record) => ({
      name: String(record.name).trim(),
      pid: Number(record.pid) || 0,
      before: {
        priority: record?.before?.priority ?? null,
        affinity: record?.before?.affinity ?? null
      }
    }))

    const run = await runPowerShell(RESTORE_SCRIPT, timeoutMs, {
      DSH_GB_RECORDS: JSON.stringify(payload)
    })
    if (!run.ok) return { ok: false, reason: run.reason }

    const parsed = parseObject(run.stdout)
    if (!parsed) return { ok: false, reason: '还原输出无法解析' }

    const restored = asArray(parsed.restored)
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        name: String(item.name ?? ''),
        pid: Number(item.pid) || 0
      }))
    const failed = asArray(parsed.failed)
      .filter((item) => item && typeof item === 'object')
      .map((item) => ({
        name: String(item.name ?? ''),
        pid: Number(item.pid) || 0,
        reason: String(item.reason ?? '未知原因')
      }))

    return { ok: true, restored, failed }
  } catch (error) {
    return { ok: false, reason: `还原异常：${error?.message ?? error}` }
  }
}

/**
 * 只读查询：这些进程名当前在不在、优先级/亲和性是什么。
 * @param {{ names?: string[], timeoutMs?: number }} [options]
 * @returns {Promise<{ok:true, items:Array<{name:string,pid:number|null,found:boolean,priority:string|null,affinity:number|null}>}|{ok:false, reason:string}>}
 */
export async function status({ names, timeoutMs = 2000 } = {}) {
  try {
    const wanted = cleanNames(names)
    if (wanted.length === 0) return { ok: true, items: [] }

    const run = await runPowerShell(STATUS_SCRIPT, timeoutMs, {
      DSH_GB_NAMES: JSON.stringify(wanted)
    })
    if (!run.ok) return { ok: false, reason: run.reason }

    const parsed = parseObject(run.stdout)
    if (!parsed) return { ok: false, reason: '状态输出无法解析' }

    const items = asArray(parsed.items)
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const pid = Number(item.pid)
        return {
          name: String(item.name ?? ''),
          pid: Number.isFinite(pid) && pid > 0 ? Math.floor(pid) : null,
          found: item.found === true,
          priority: cleanPriority(item.priority),
          affinity: toNumberOrNull(item.affinity)
        }
      })

    return { ok: true, items }
  } catch (error) {
    return { ok: false, reason: `状态查询异常：${error?.message ?? error}` }
  }
}
