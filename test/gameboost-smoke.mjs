/**
 * gameboost 冒烟测试。
 *
 * 规矩：**绝不动真实系统进程**。
 * 被测对象是「我们自己生、自己控、自己养」的那个子进程：
 * 把当前 node.exe 复制成临时目录里一个**唯一名字**的 exe 再启动
 * （直接按 `node` 测会命中宿主/其它 Node 进程，等于拿自己的血测自己的刀）。
 *
 * 测试里只允许终止这一个子进程（它由本文件创建，用于模拟「进程已退出」），
 * 模块本身没有任何终止能力，这点在 lib/gameboost.js 头注释里写死了。
 *
 * 运行：cd plugins/dsh-shared-memory && node test/gameboost-smoke.mjs
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { detectForeground, isLikelyGame, restore, status, suppress } from '../lib/gameboost.js'

const checks = []
const skipped = []

function pass(name, detail = '') {
  checks.push({ name, ok: true })
  console.log(`PASS  ${name}${detail ? ` — ${detail}` : ''}`)
}

function skip(name, reason) {
  skipped.push({ name, reason })
  checks.push({ name, ok: true, skipped: true })
  console.log(`SKIP  ${name} — ${reason}`)
}

function waitForExit(child, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve(true)
    const timer = setTimeout(() => resolve(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

const tempDir = mkdtempSync(path.join(tmpdir(), 'dsh-gameboost-smoke-'))
const childName = `dshgb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
const childExe = path.join(tempDir, `${childName}.exe`)

let child = null
let pendingRecords = null
let childPid = 0

async function startChild() {
  copyFileSync(process.execPath, childExe)
  child = execFile(childExe, ['-e', 'setTimeout(() => {}, 60000)'], { windowsHide: true })
  child.on('error', () => {}) // spawn 失败别变成 uncaught
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  childPid = child.pid
}

async function waitUntilVisible(name, tries = 40) {
  for (let i = 0; i < tries; i += 1) {
    const result = await status({ names: [name] })
    if (result.ok && result.items.some((item) => item.found && item.pid)) return true
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

async function main() {
  // ── 0. 起一个名字唯一的 Node 子进程 ────────────────────────────────
  await startChild()
  const visible = await waitUntilVisible(childName)
  assert.equal(visible, true, `子进程 ${childName} (pid ${childPid}) 没出现在 Get-Process 里`)
  console.log(`INFO  测试子进程：${childName}.exe  pid=${childPid}（临时目录，名字唯一）`)

  // ── 1. status 能找到自己 ─────────────────────────────────────────
  {
    const result = await status({ names: [childName] })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.items.length, 1, `期望 1 条，实际 ${result.items.length}`)
    const item = result.items[0]
    assert.equal(item.found, true)
    assert.equal(item.pid, childPid)
    assert.equal(typeof item.priority, 'string')
    assert.equal(Number.isInteger(item.affinity), true)
    pass('1. status 能找到子进程', `priority=${item.priority} affinity=${item.affinity}`)
  }

  // ── 2. suppress 改优先级 + 限核，before/after 合理 ────────────────
  let changed = null
  {
    const result = await suppress({ names: [childName], mode: 'idle', affinityCores: 1 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.skipped.length, 0, `不应有 skipped：${JSON.stringify(result.skipped)}`)
    assert.equal(result.changed.length, 1, `期望 1 条 changed，实际 ${result.changed.length}`)

    const record = result.changed[0]
    assert.equal(record.name.toLowerCase(), childName.toLowerCase())
    assert.equal(record.pid, childPid)
    assert.equal(record.after.priority, 'Idle')
    assert.equal(record.after.affinity, 1)
    assert.equal(typeof record.before.priority, 'string')
    assert.equal(Number.isInteger(record.before.affinity), true)
    assert.ok(record.before.affinity >= 1, `原亲和性掩码不合理：${record.before.affinity}`)
    assert.notEqual(record.before.priority, 'Idle', 'before 不应已经是 Idle，否则测不到变化')

    changed = result.changed
    pendingRecords = changed
    pass(
      '2. suppress 降级成功',
      `before=${record.before.priority}/${record.before.affinity} → after=${record.after.priority}/${record.after.affinity}`
    )
  }

  // ── 3. status 复核：优先级 Idle、亲和性掩码 1 ─────────────────────
  {
    const result = await status({ names: [childName] })
    assert.equal(result.ok, true, JSON.stringify(result))
    const item = result.items.find((row) => row.pid === childPid)
    assert.ok(item, 'status 里找不到子进程')
    assert.equal(item.priority, 'Idle')
    assert.equal(item.affinity, 1)
    pass('3. status 复核为 Idle / 掩码 1')
  }

  // ── 4. restore 精确还原 ──────────────────────────────────────────
  {
    const result = await restore({ records: changed })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.failed.length, 0, `还原失败：${JSON.stringify(result.failed)}`)
    assert.equal(result.restored.some((row) => row.pid === childPid), true)
    pendingRecords = null

    const after = await status({ names: [childName] })
    const item = after.items.find((row) => row.pid === childPid)
    assert.ok(item, '还原后 status 里找不到子进程')
    assert.equal(item.priority, changed[0].before.priority)
    assert.equal(item.affinity, changed[0].before.affinity)
    pass(
      '4. restore 还原成功',
      `priority=${item.priority} affinity=${item.affinity}（与 before 一致）`
    )
  }

  // ── 5. 保护名单：lsass / csrss 永远跳过 ──────────────────────────
  {
    const result = await suppress({ names: ['lsass', 'csrss'], mode: 'idle', affinityCores: 1 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.changed.length, 0, `保护进程不应进 changed：${JSON.stringify(result.changed)}`)
    assert.equal(result.skipped.length, 2, `期望 2 条 skipped，实际 ${result.skipped.length}`)
    for (const item of result.skipped) {
      assert.match(item.name, /^(lsass|csrss)$/i)
      assert.match(item.reason, /系统关键进程/)
    }
    pass('5. 保护名单未被动过', result.skipped.map((s) => s.name).join(', '))
  }

  // ── 6. 名字不存在：给理由，不崩 ──────────────────────────────────
  {
    const missing = `dshgb_missing_${Date.now().toString(36)}`
    const result = await suppress({ names: [missing], mode: 'idle', affinityCores: 1 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.changed.length, 0)
    assert.equal(result.skipped.length, 1)
    assert.equal(result.skipped[0].name, missing)
    assert.match(result.skipped[0].reason, /未找到同名进程/)
    pass('6. 不存在的名字进 skipped', result.skipped[0].reason)
  }

  // ── 7. restore 遇到已退出进程 → failed，不崩 ────────────────────
  {
    child.kill()
    await waitForExit(child)
    const exitedPid = childPid
    const result = await restore({
      records: [
        {
          name: childName,
          pid: exitedPid,
          before: { priority: 'Normal', affinity: 1 }
        }
      ]
    })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.restored.length, 0)
    assert.equal(result.failed.length, 1)
    assert.equal(result.failed[0].reason, '进程已退出')
    pass('7. 已退出进程还原进 failed', result.failed[0].reason)
  }

  // ── 8. 前台窗口探测（允许 ok:false → SKIP） ─────────────────────
  {
    const result = await detectForeground({ timeoutMs: 4000 })
    if (result.ok === true) {
      assert.equal(typeof result.processName, 'string')
      assert.ok(result.processName.length > 0, 'processName 为空')
      pass(
        '8. detectForeground',
        `processName=${result.processName} pid=${result.pid} title=${JSON.stringify(result.title).slice(0, 60)}`
      )
    } else {
      skip('8. detectForeground', `本机探测失败：${result.reason}`)
    }
  }

  // ── 9. isLikelyGame 的保守清单（额外自检，不碰系统） ─────────────
  {
    assert.equal(isLikelyGame('chrome'), false)
    assert.equal(isLikelyGame('steam'), false)
    assert.equal(isLikelyGame('steamwebhelper'), false)
    assert.equal(isLikelyGame('gta5'), true)
    assert.equal(isLikelyGame('VALORANT-Win64-Shipping.exe'), true)
    assert.equal(isLikelyGame('MyGame.exe', ['mygame']), true)
    assert.equal(isLikelyGame('notepad', ['Notepad.EXE']), true)
    assert.equal(isLikelyGame(''), false)
    assert.equal(isLikelyGame(undefined), false)
    pass('9. isLikelyGame 清单正常')
  }
}

try {
  await main()
  console.log('')
  console.log(`ALL PASSED  ${checks.filter((c) => !c.skipped).length} passed, ${skipped.length} skipped`)
} catch (error) {
  console.error('')
  console.error(`FAILED  ${error?.message ?? error}`)
  if (error?.stack) console.error(error.stack)
  // restore 任何还挂在账上的改动，再退出
  if (pendingRecords) {
    const rolledBack = await restore({ records: pendingRecords })
    console.error(`cleanup restore: ${JSON.stringify(rolledBack)}`)
  }
  process.exitCode = 1
} finally {
  if (child && child.exitCode === null) {
    child.kill()
    await waitForExit(child)
  }
  await new Promise((r) => setTimeout(r, 200))
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (error) {
    console.error(`cleanup temp dir 失败（不影响测试结论）：${error?.message ?? error}`)
  }
}
