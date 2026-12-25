/**
 * 「开启语音」自动启动引擎的状态机自检（不加载真权重，不需要 GPU）。
 *
 * 覆盖：
 *   · 引擎已经在跑：快速返回 already-running，面板状态从 null → true；
 *   · 连续触发：两次 warmup 拿到同一个 Promise，不会 spawn 两份抢端口；
 *   · 启动失败：状态变 false 且保留原因，不再卡在「启动中」；
 *   · 失败后重置再试：旧的 engineAttempted / 错误状态被清掉，可重新就绪。
 */
import http from 'node:http'
import path from 'node:path'
import os from 'node:os'
import { promises as fsp } from 'node:fs'
import { createSpeaker, resolveSayPython } from '../lib/voice.js'

const problems = []
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/docs') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  } else {
    res.writeHead(404)
    res.end()
  }
})
await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(0, '127.0.0.1', resolve)
})
const liveUrl = `http://127.0.0.1:${server.address().port}`
const deadUrl = 'http://127.0.0.1:59999'
const missingDir = path.join(os.tmpdir(), `dsh-elysia-no-such-engine-${Date.now()}`)

try {
  console.log('1) 引擎已在运行时，warmup 只探活并立即就绪')
  {
    const sp = createSpeaker({ enabled: true, engineUrl: liveUrl, engineDir: '', device: 'cpu' })
    const initial = sp.status()
    check('初始 engineStarting=false', initial.engineStarting === false)
    check('初始 engineReady=null（尚未探测）', initial.engineReady === null)
    const first = sp.warmup()
    const second = sp.warmup()
    check('连续调用复用同一个启动任务', first === second)
    const during = sp.status()
    check('返回前状态立刻是启动中', during.engineStarting === true)
    const r = await first
    check('返回 alive=true', r.alive === true, JSON.stringify(r))
    check('识别出引擎本来就在跑', r.reason === 'already-running', r.reason)
    const after = sp.status()
    check('完成后 engineStarting=false', after.engineStarting === false)
    check('完成后 engineReady=true', after.engineReady === true, String(after.engineReady))
    check('无错误残留', after.engineError === '')
  }

  console.log('2) 引擎目录不存在：明确失败，不让面板永远显示启动中')
  {
    const sp = createSpeaker({ enabled: true, engineUrl: deadUrl, engineDir: missingDir, device: 'cpu' })
    const task = sp.warmup()
    check('调用后同步进入启动中', sp.status().engineStarting === true)
    const r = await task
    check('返回 alive=false', r.alive === false, JSON.stringify(r))
    check('带出可读的失败原因', /引擎目录不存在/.test(String(r.reason)), r.reason)
    const st = sp.status()
    check('完成后不再显示启动中', st.engineStarting === false)
    check('engineReady=false', st.engineReady === false, String(st.engineReady))
    check('engineError 保留原因', /引擎目录不存在/.test(String(st.engineError)), st.engineError)
  }

  console.log('3) 失败后重新开启：resetRuntime 清掉旧标记，下一次能在已在运行时恢复')
  {
    const sp = createSpeaker({ enabled: true, engineUrl: deadUrl, engineDir: missingDir, device: 'cpu' })
    const first = await sp.warmup()
    check('第一次启动失败', first.alive === false)
    sp.resetRuntime()
    const reset = sp.status()
    check('reset 清空 engineReady / engineError', reset.engineReady === null && reset.engineError === '')
    sp.cfg.engineUrl = liveUrl
    const retry = await sp.warmup()
    check('第二次启动成功', retry.alive === true, JSON.stringify(retry))
    const st = sp.status()
    check('恢复后 engineReady=true 且无错误', st.engineReady === true && st.engineError === '')
  }

  console.log('4) 合成 Python 自动回退：失效的 venv 启动器不能挡住引擎自带 runtime')
  {
    const root = path.join(os.tmpdir(), `dsh-elysia-python-pick-${Date.now()}`)
    const brokenDir = path.join(root, 'broken-venv')
    const brokenPy = path.join(brokenDir, 'Scripts', 'python.exe')
    const runtimePy = path.join(root, 'runtime', 'python.exe')
    const goodDir = path.join(root, 'good-venv')
    const goodPy = path.join(goodDir, 'Scripts', 'python.exe')
    const basePy = path.join(root, 'base', 'python.exe')
    try {
      for (const dir of [path.dirname(brokenPy), path.dirname(runtimePy), path.dirname(goodPy), path.dirname(basePy)]) {
        await fsp.mkdir(dir, { recursive: true })
      }
      await fsp.writeFile(brokenPy, '')
      await fsp.writeFile(path.join(brokenDir, 'pyvenv.cfg'), 'home = Z:\\missing-python\\Python311\n')
      await fsp.writeFile(runtimePy, '')
      await fsp.writeFile(goodPy, '')
      await fsp.writeFile(basePy, '')
      await fsp.writeFile(path.join(goodDir, 'pyvenv.cfg'), `home = ${path.join(root, 'base')}\n`)
      check('坏 venv → 回退到可用的 runtime', resolveSayPython({ sayPythonPath: brokenPy, pythonPath: runtimePy }) === runtimePy)
      check('坏 venv 且只给 pythonPath → 回退引擎目录', resolveSayPython({ pythonPath: brokenPy, engineDir: root }) === runtimePy)
      check('健康 venv 仍优先使用', resolveSayPython({ sayPythonPath: goodPy, pythonPath: runtimePy }) === goodPy)
    } finally {
      await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  }
} finally {
  await new Promise((resolve) => server.close(resolve))
}

console.log('')
if (problems.length) {
  console.log(`voice-warmup-smoke: ${problems.length} 项失败`)
  for (const p of problems) console.log('  - ' + p)
  process.exit(1)
}
console.log('voice-warmup-smoke: 全部通过')
