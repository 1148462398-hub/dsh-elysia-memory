/**
 * 维护体检自检：scan + cleanTemp。
 *
 * 铁律：**全程只在临时目录里造东西，绝不动真实系统文件**。
 *   · 本文件里唯一碰真实系统路径的地方，是第 6 段那个「白名单拒绝」用例——
 *     它只调用 cleanTemp 并断言返回 ok:false，然后确认 System32 里的
 *     几个标志性文件还在，**一个字节都不删**。
 *   · 默认 dryRun、白名单、预算这些安全边界，都要在测试里被真的踩一遍。
 *
 * 用法：node test/maintenance-smoke.mjs
 */
import { promises as fsp, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const mod = await import('../lib/maintenance.js')
const { scan, cleanTemp, parseTasklistCsv, parseRegQuery, maintenanceWhitelist } = mod

const problems = []
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}
function info(label, value) {
  console.log(`  ..   ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
}

const GB = 1024 ** 3
const root = path.join(os.tmpdir(), `elysia-maint-${Date.now()}-${process.pid}`)
const tmpA = path.join(root, 'a-files')
const tmpB = path.join(root, 'b-young')
const tmpC = path.join(root, 'c-link')
const outside = path.join(root, 'outside-target')
await fsp.mkdir(tmpA, { recursive: true })
await fsp.mkdir(tmpB, { recursive: true })
await fsp.mkdir(tmpC, { recursive: true })
await fsp.mkdir(outside, { recursive: true })

const SIZES = [1000, 2000, 3000] // 合计 6000 字节

console.log(`临时工作区：${root}`)
console.log(`白名单：${maintenanceWhitelist().join('  |  ')}`)

// ─────────────────────────────────────────────────────────────
console.log('\n1) scan 默认参数跑通，结构完整（拿不到的都允许是 null）')
{
  const r = await scan({ budgetMs: 1200 })
  check('ok:true', r.ok === true, JSON.stringify(r.reason || ''))
  check('generatedAt 是能 new Date() 的字符串', typeof r.generatedAt === 'string' && !Number.isNaN(Date.parse(r.generatedAt)), String(r.generatedAt))
  check('temp 存在且有 files/bytes/dirs', Boolean(r.temp) && typeof r.temp.files === 'number' && typeof r.temp.bytes === 'number' && Array.isArray(r.temp.dirs))
  check('temp 有 truncated 标记', typeof r.temp.truncated === 'boolean')
  check('recycle 字段存在（可为 null）', 'recycle' in r)
  check('startup 字段存在（可为 null）', 'startup' in r)
  check('procs 字段存在（可为 null）', 'procs' in r)
  check('disks 是数组', Array.isArray(r.disks))
  check('procs 最多 5 条', r.procs === null || r.procs.length <= 5, String(r.procs && r.procs.length))
  if (r.procs) {
    check('procs 每项有 name/memMB/pid', r.procs.every((p) => typeof p.name === 'string' && typeof p.memMB === 'number' && typeof p.pid === 'number'))
    const sorted = r.procs.every((p, i) => i === 0 || r.procs[i - 1].memMB >= p.memMB)
    check('procs 按内存降序', sorted)
    console.log('  -- top5 进程：')
    for (const p of r.procs) console.log(`       ${p.memMB.toFixed(1).padStart(8)} MB  pid=${String(p.pid).padEnd(6)} ${p.name}`)
  } else {
    console.log('  -- procs 为 null（tasklist 拿不到）')
  }
  if (r.startup) {
    check('startup.count 与 items 长度一致', r.startup.count === r.startup.items.length, `${r.startup.count} vs ${r.startup.items.length}`)
    check('startup 每项有 name/command', r.startup.items.every((it) => typeof it.name === 'string' && typeof it.command === 'string'))
    console.log(`  -- 启动项 ${r.startup.count} 条：`)
    for (const it of r.startup.items.slice(0, 8)) console.log(`       ${it.name} = ${it.command}`)
    if (r.startup.items.length > 8) console.log(`       ……还有 ${r.startup.items.length - 8} 条`)
  } else {
    console.log('  -- startup 为 null（注册表拿不到）')
  }
  console.log(`  -- 临时目录合计：${r.temp.files} 个文件 / ${(r.temp.bytes / 1024 / 1024).toFixed(1)} MB${r.temp.truncated ? '（预算截断）' : ''}`)
  for (const d of r.temp.dirs) console.log(`       ${(d.bytes / 1024 / 1024).toFixed(1).padStart(8)} MB  ${d.files} 个  ${d.path}`)
  console.log(`  -- 回收站：${r.recycle ? `${(r.recycle.bytes / GB).toFixed(2)} GB / ${r.recycle.files} 个文件` : 'null'}`)
  console.log('  -- 磁盘：')
  for (const d of r.disks) console.log(`       ${d.drive}  可用 ${d.freeGB} GB / 共 ${d.totalGB} GB`)
  info('本次 scan 耗时(ms)', r.tookMs)
}

// ─────────────────────────────────────────────────────────────
console.log('\n2) 统计口径：造 3 个文件，files/bytes 必须对得上')
{
  for (let i = 0; i < SIZES.length; i += 1) {
    await fsp.writeFile(path.join(tmpA, `f${i}.bin`), Buffer.alloc(SIZES[i], 0x61))
  }
  const r = await scan({ dirs: [tmpA], budgetMs: 3000 })
  const expectBytes = SIZES.reduce((a, b) => a + b, 0)
  check('ok:true', r.ok === true)
  check('files === 3', r.temp.files === 3, String(r.temp.files))
  check('bytes === 6000', r.temp.bytes === expectBytes, `${r.temp.bytes} != ${expectBytes}`)
  check('dirs[0].path 就是传进去的那个目录', path.resolve(r.temp.dirs[0].path) === path.resolve(tmpA), r.temp.dirs[0].path)
  check('dirs[0] 数字一致', r.temp.dirs[0].files === 3 && r.temp.dirs[0].bytes === expectBytes)
  check('没有误报截断', r.temp.truncated === false)
  info('scan 单目录 files/bytes', `${r.temp.files} / ${r.temp.bytes}`)
}

// ─────────────────────────────────────────────────────────────
console.log('\n3) dryRun（默认值）：统计得出 deleted，但文件一个都不能少')
{
  // 把 mtime 拨到 3 天前，这样默认 olderThanDays=1 才会把它们算作候选
  const old = new Date(Date.now() - 3 * 86_400_000)
  for (let i = 0; i < SIZES.length; i += 1) await fsp.utimes(path.join(tmpA, `f${i}.bin`), old, old)
  const r = await cleanTemp({ dirs: [tmpA] }) // 故意不传 dryRun，验默认值
  check('ok:true', r.ok === true, JSON.stringify(r.reason || ''))
  check('dryRun 默认就是 true', r.dryRun === true, String(r.dryRun))
  check('deleted > 0', r.deleted > 0, String(r.deleted))
  check('deleted === 3', r.deleted === 3, String(r.deleted))
  check('freedBytes === 6000', r.freedBytes === 6000, String(r.freedBytes))
  check('scanned >= deleted', r.scanned >= r.deleted, `${r.scanned} / ${r.deleted}`)
  let alive = 0
  for (let i = 0; i < SIZES.length; i += 1) if (existsSync(path.join(tmpA, `f${i}.bin`))) alive += 1
  check('文件全都还在（dryRun 真的没删）', alive === 3, `活着 ${alive} 个`)
  check('per-dir 数字也随着出现', r.dirs[0].deleted === 3 && r.dirs[0].freedBytes === 6000)
  info('dryRun 结果', `deleted=${r.deleted} freed=${r.freedBytes} young=${r.skippedYoung} busy=${r.skippedBusy}`)
}

// ─────────────────────────────────────────────────────────────
console.log('\n4) dryRun:false + olderThanDays:0：文件真的没了，目录还在')
{
  const r = await cleanTemp({ dirs: [tmpA], dryRun: false, olderThanDays: 0 })
  check('ok:true', r.ok === true, JSON.stringify(r.reason || ''))
  check('dryRun 是 false', r.dryRun === false)
  check('deleted === 3', r.deleted === 3, String(r.deleted))
  check('freedBytes > 0', r.freedBytes > 0, String(r.freedBytes))
  const remain = await fsp.readdir(tmpA)
  check('目录里一个文件都不剩', remain.length === 0, remain.join(','))
  check('目录本身还在（只删文件不删目录）', existsSync(tmpA))
}

// ─────────────────────────────────────────────────────────────
console.log('\n5) 新生文件（olderThanDays:1）不能被删')
{
  const fresh = path.join(tmpB, 'just-created.tmp')
  await fsp.writeFile(fresh, 'x'.repeat(4096))
  const r = await cleanTemp({ dirs: [tmpB], dryRun: false, olderThanDays: 1 })
  check('ok:true', r.ok === true)
  check('deleted === 0', r.deleted === 0, String(r.deleted))
  check('skippedYoung > 0', r.skippedYoung > 0, String(r.skippedYoung))
  check('新生文件还在', existsSync(fresh))
  info('skippedYoung', r.skippedYoung)
}

// ─────────────────────────────────────────────────────────────
console.log('\n6) 白名单拒绝：System32 必须被挡在门外，且一个文件都不能动')
{
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
  const isRealSystemDir = existsSync(sys32) && existsSync(path.join(sys32, 'kernel32.dll'))
  info('System32 真实性', `${sys32} -> ${isRealSystemDir}`)
  const before = (await fsp.readdir(sys32)).length
  const r = await cleanTemp({ dirs: [sys32], dryRun: false })
  check('ok:false', r.ok === false, JSON.stringify(r))
  check('给了 reason', typeof r.reason === 'string' && r.reason.length > 0, String(r.reason))
  check('deleted 是 0', r.deleted === 0, String(r.deleted))
  check('rejected 里记下了它', Array.isArray(r.rejected) && r.rejected.some((p) => String(p).toLowerCase().includes('system32')), JSON.stringify(r.rejected || []))
  const after = (await fsp.readdir(sys32)).length
  check('System32 顶层条目数没变', after === before, `${before} -> ${after}`)
  check('kernel32.dll 还在', existsSync(path.join(sys32, 'kernel32.dll')))
  check('cmd.exe 还在', existsSync(path.join(sys32, 'cmd.exe')))

  // 顺手再验一次「用 .. 穿越出去」也被挡住
  const escape = path.join(tmpA, '..', '..', '..', 'Windows', 'System32')
  await fsp.mkdir(tmpA, { recursive: true }) // 上一步把它清空了，但目录还在
  const r2 = await cleanTemp({ dirs: [escape], dryRun: false })
  check('穿越路径被拒绝', r2.ok === false, JSON.stringify(r2.reason || r2))
  check('穿越被拒绝时 deleted 为 0', r2.deleted === 0, String(r2.deleted))
  info('穿越路径 resolve 后', path.resolve(escape))
}

// ─────────────────────────────────────────────────────────────
console.log('\n7) 不存在的目录 / 非法入参：不抛，二选一都算过')
{
  const missing = path.join(os.tmpdir(), `elysia-missing-${Date.now()}`)
  let threw = false
  let r
  try {
    r = await cleanTemp({ dirs: [missing], dryRun: false })
  } catch (err) {
    threw = true
    console.log(`  抛了：${err && err.message}`)
  }
  check('不抛异常', threw === false)
  check('返回 ok 是布尔', typeof r?.ok === 'boolean', String(r?.ok))
  if (r.ok) check('ok:true 时 deleted 为 0', r.deleted === 0, String(r.deleted))
  else check('ok:false 时给了 reason', typeof r.reason === 'string' && r.reason.length > 0)
  info('缺失目录结果', `ok=${r?.ok} deleted=${r?.deleted}`)

  // 白名单外的缺失路径
  const outsideMissing = process.platform === 'win32' ? 'C:\\__elysia_definitely_missing__' : '/__elysia_definitely_missing__'
  let threw2 = false
  let r2
  try {
    r2 = await cleanTemp({ dirs: [outsideMissing], dryRun: false })
  } catch {
    threw2 = true
  }
  check('白名单外的缺失路径也不抛', threw2 === false)
  check('白名单外的缺失路径被拒', r2?.ok === false, JSON.stringify(r2?.ok))

  // 垃圾入参（null / 数字 / 空对象）必须活得下来
  let threw3 = false
  for (const args of [undefined, null, {}, { dirs: null }, { dirs: [null, 123] }, { budgetMs: 'abc' }]) {
    try {
      const x = await scan(args ?? {})
      if (typeof x?.ok !== 'boolean' && x?.ok !== false) threw3 = true
    } catch {
      threw3 = true
    }
  }
  check('scan 喂垃圾参数不抛', threw3 === false)

  let threw4 = false
  for (const args of [undefined, null, {}, { dirs: null }, { budgetMs: 'abc' }, { olderThanDays: 'abc' }]) {
    try {
      const x = await cleanTemp(args ?? {})
      if (typeof x?.ok !== 'boolean') threw4 = true
    } catch {
      threw4 = true
    }
  }
  check('cleanTemp 喂垃圾参数不抛', threw4 === false)
}

// ─────────────────────────────────────────────────────────────
console.log('\n8) 不跟随符号链接 / 联接点（建不出来就跳过，不算失败）')
{
  // 在 tmpC 里放一个真文件，再链到外面的目录
  await fsp.writeFile(path.join(tmpC, 'real.txt'), 'x'.repeat(512))
  await fsp.writeFile(path.join(outside, 'hidden.txt'), 'y'.repeat(8192))
  let linked = false
  const linkPath = path.join(tmpC, 'link-to-outside')
  try {
    await fsp.symlink(outside, linkPath, 'junction')
    linked = true
  } catch {
    try {
      await fsp.symlink(outside, linkPath, 'dir')
      linked = true
    } catch {
      linked = false
    }
  }
  if (!linked) {
    console.log('  ..   跳过：当前权限建不了 junction/symlink')
  } else {
    const r = await scan({ dirs: [tmpC], budgetMs: 3000 })
    check('ok:true', r.ok === true)
    check('只数到真实文件 1 个（没跟链接过去）', r.temp.files === 1, String(r.temp.files))
    check('字节是 512 而不是 512+8192', r.temp.bytes === 512, String(r.temp.bytes))
    // 清理：只删真文件，删完链接还在（我们从不删目录/链接）
    const c = await cleanTemp({ dirs: [tmpC], dryRun: false, olderThanDays: 0 })
    check('清理后链接目标里的文件毫发无伤', existsSync(path.join(outside, 'hidden.txt')))
    check('真实文件被删了', !existsSync(path.join(tmpC, 'real.txt')))
    check('deleted === 1', c.deleted === 1, String(c.deleted))
    await fsp.unlink(linkPath).catch(() => {})
  }
}

// ─────────────────────────────────────────────────────────────
console.log('\n9) 预算：budgetMs 很小也要立刻返回，不卡死')
{
  const t0 = Date.now()
  const r = await cleanTemp({ dirs: [os.tmpdir()], dryRun: true, budgetMs: 60 })
  const spent = Date.now() - t0
  check('ok:true', r.ok === true)
  check('在 2 秒内返回', spent < 2000, `${spent}ms`)
  check('返回的是部分结果（数字都还在）', typeof r.deleted === 'number' && typeof r.scanned === 'number')
  info('60ms 预算实际耗时(ms) / truncated', `${spent} / ${r.truncated}`)

  const t1 = Date.now()
  const s = await scan({ dirs: [os.tmpdir()], budgetMs: 80 })
  check('scan 小预算也 ok', s.ok === true)
  check('scan 小预算在 2.5 秒内返回（含两个 3 秒上限的命令）', Date.now() - t1 < 2500, `${Date.now() - t1}ms`)
}

// ─────────────────────────────────────────────────────────────
console.log('\n10) 解析器单元测试（纯字符串，不碰系统）')
{
  const regSample = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    '    OneDrive    REG_SZ    "C:\\Users\\x\\OneDrive.exe" /background',
    '    迅雷    REG_EXPAND_SZ    "D:\\Program Files\\Thunder\\Thunder.exe" -autorun',
    '    NoData    REG_SZ    ',
    '',
  ].join('\r\n')
  const regItems = parseRegQuery(regSample)
  check('注册表解析出 3 条', regItems.length === 3, String(regItems.length))
  check('第一条名字对', regItems[0]?.name === 'OneDrive', JSON.stringify(regItems[0]))
  check('第一条命令行对', regItems[0]?.command === '"C:\\Users\\x\\OneDrive.exe" /background', regItems[0]?.command)
  check('中文值名没被吃掉', regItems[1]?.name === '迅雷', regItems[1]?.name)
  check('空数据段不炸', typeof regItems[2]?.command === 'string')

  const taskSample = [
    '"chrome.exe","4321","Console","1","1,048,576 K"',
    '"msedge.exe","8888","Console","1","524,288 K"',
    '"tiny.exe","1","Console","1","1,024 K"',
    '"weird,name.exe","77","Console","1","2,048 K"',
    '',
  ].join('\r\n')
  const procs = parseTasklistCsv(taskSample, 5)
  check('进程解析出 4 条', procs.length === 4, String(procs.length))
  check('按内存降序', procs[0]?.name === 'chrome.exe' && procs[0].memMB === 1024, JSON.stringify(procs[0]))
  check('带逗号的进程名能解析', procs.some((p) => p.name === 'weird,name.exe'), JSON.stringify(procs.map((p) => p.name)))
  check('千位分隔符被吃掉（1,048,576 KB = 1024 MB）', procs[0]?.memMB === 1024, String(procs[0]?.memMB))
  check('limit 生效', parseTasklistCsv(taskSample, 2).length === 2)
}

// ─────────────────────────────────────────────────────────────
console.log('\n11) 收尾：清掉自己的临时工作区（只删自己造的）')
{
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
  check('工作区已清掉', !existsSync(root))
  check('System32 依然健在（最后再确认一次）', existsSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'kernel32.dll')))
}

console.log(`\n${problems.length === 0 ? '全部通过 ✔' : `有 ${problems.length} 项失败：\n  - ${problems.join('\n  - ')}`}`)
if (problems.length > 0) process.exitCode = 1
