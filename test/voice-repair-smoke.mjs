/**
 * 气泡兜底 + 全量环境检测的状态与字段自检（不下载、不装 10 GB 引擎）。
 */
import path from 'node:path'
import os from 'node:os'
import { localSpeechFallback } from '../lib/announce.js'
import { runDoctor, buildManualInstallPrompt } from '../lib/setup.js'
import { createInstaller } from '../lib/voiceinstall.js'

const problems = []
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

console.log('1) 小模型摘要不可用时，本地仍能摘出气泡文字')
{
  const raw = '## 结论\n\nAPI 已经启动，9880 正在监听。\n\n**你重启一次 DSH**，之后点开启语音就能自动启动引擎啦。'
  const t = localSpeechFallback(raw, 180)
  check('返回非空文字', t.length > 0, t)
  check('去掉 Markdown 标记', !/[#*]/.test(t), t)
  check('优先取结尾那段', t.includes('重启一次 DSH'), t)
  check('超过上限会截断', localSpeechFallback('这是一段很长的正文。'.repeat(20), 40).length <= 40)
  check('代码块不会被拿去念', !localSpeechFallback('说明文字\n\n```js\nconst secret = 1\n```\n\n就是这样呀。', 180).includes('const secret'))
  check('纯代码/空正文不硬造', localSpeechFallback('```\nconst x = 1\n```', 140) === '' || !localSpeechFallback('```\nconst x = 1\n```', 140).includes('const x'))
}

console.log('2) 环境检测覆盖所有关键类别并区分必需 / 可选')
{
  const missing = path.join(os.tmpdir(), `dsh-elysia-missing-engine-${Date.now()}`)
  const r = await runDoctor({ engineDir: missing, engineUrl: 'http://127.0.0.1:59999' })
  const ids = r.items.map((i) => i.id)
  for (const id of ['gpu', 'system-python', 'disk', 'runtime-python', 'runtime-packages', 'engine', 'engine-service']) {
    check(`包含 ${id}`, ids.includes(id), ids.join(','))
  }
  check('每项都有 label / detail / level / required', r.items.every((i) => i.label && i.detail && i.level && typeof i.required === 'boolean'))
  check('缺失引擎时总体 ok=false', r.ok === false)
  check('缺失引擎列为 blocker', r.blockers.includes('engine'))
  check('系统 Python 只是可选，不算 blocker', !r.blockers.includes('system-python'))
  check('缺引擎时明确给出缺失原因', r.items.find((i) => i.id === 'engine').level === 'missing')
  check('未监听服务标记为可自动启动', r.items.find((i) => i.id === 'engine-service').repair === 'start')
  const prompt = buildManualInstallPrompt({ items: r.items, engineDir: 'D:\\tts\\GPT-SoVITS-v5-test', engineUrl: 'http://127.0.0.1:9880' })
  check('有手动项时生成提示词', prompt.length > 800, String(prompt.length))
  check('提示词包含缺失引擎的说明', prompt.includes('安装 GPT-SoVITS v5 引擎'))
  check('提示词包含整合包来源与体积', prompt.includes('10,644,626,883') && prompt.includes('huggingface.co'))
  check('提示词包含目标目录与 runtime python 配置', prompt.includes('D:\\tts\\GPT-SoVITS-v5-test') && prompt.includes('runtime\\python.exe'))
  check('提示词要求先点一键修复再手动安装', prompt.indexOf('一键修复') > -1 && prompt.includes('不要把这一步重复做成手动下载'))
  check('提示词包含最终验证方法', prompt.includes('http://127.0.0.1:9880/docs') && prompt.includes('memory_file_voice'))
  const optionalOnly = buildManualInstallPrompt({
    items: [
      { id: 'system-python', label: '系统 Python', ok: false, level: 'optional', required: false, repair: 'manual', detail: '缺失' },
      { id: 'voice-assets', label: '语音资产', ok: false, level: 'missing', required: true, repair: 'assets', detail: '缺 2 件' }
    ]
  })
  check('可选 Python 和自动修复项不会塞进手动提示词', optionalOnly === '', optionalOnly.slice(0, 80))
  const gpuOnly = buildManualInstallPrompt({
    items: [{ id: 'gpu', label: 'NVIDIA 显卡', ok: false, level: 'warn', required: false, repair: 'manual', detail: '未检测到', hint: 'CPU 也能跑' }]
  })
  check('只有显卡驱动缺失也会生成提示词', gpuOnly.includes('NVIDIA') && gpuOnly.includes('CPU'))
  check('只缺显卡时不乱教重装引擎', !gpuOnly.includes('安装 GPT-SoVITS v5 引擎'))
}

console.log('3) 一键安装只补缺失文件，资产齐全时零下载')
{
  const root = path.join(os.tmpdir(), `dsh-elysia-targeted-${Date.now()}`)
  const engineDir = path.join(root, 'engine')
  const workDir = path.join(root, 'work')
  const fs = await import('node:fs/promises')
  await fs.mkdir(engineDir, { recursive: true })
  await fs.writeFile(path.join(engineDir, 'api_v2.py'), 'stub')
  const installer = createInstaller({ engineDir, workDir })
  const empty = installer.inspect()
  check('缺失项带 src 定位符（用于只补缺失）', empty.missing.length === 9 && empty.missing.every((i) => i.src), JSON.stringify(empty.missing[0]))
  // 先造一个完整磁盘：完整文件走 inspect 的 minBytes，用稀疏文件代替大权重
  const targets = [
    [path.join(engineDir, 'SoVITS_weights_v5turbo', 'elysia_v5turbo_e12_s2448_l32.pth'), 61 * 1024 * 1024],
    [path.join(engineDir, 'GPT_SoVITS', 'GPT_weights_v2', 'elysia_v2-e15.ckpt'), 121 * 1024 * 1024],
    [path.join(workDir, 'elysia_say.py'), 12 * 1024],
    ...['elysia_quality.py', 'elysia_denoise.py', 'elysia_breath_fix3.py', 'elysia_timing.py', '_timing_lib.py'].map((n) => [path.join(workDir, n), 2048]),
    [path.join(workDir, '_game_audio', 'refs_new', 'elysia_R06_p950.90_d4.9s.wav'), 220 * 1024]
  ]
  for (const [file, size] of targets) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const fh = await fs.open(file, 'w')
    await fh.truncate(size)
    await fh.close()
  }
  try {
    const r = await installer.start()
    check('已齐全时 ok=true', r.ok === true, JSON.stringify(r.error))
    check('没有下载/放置任何文件', Array.isArray(r.placed) && r.placed.length === 0, JSON.stringify(r.placed))
    check('消息说明无需重复下载', /无需重复/.test(String(r.message)), r.message)
    check('仍回填配置路径', Boolean(r.configPatch && r.configPatch.scriptPath))
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

console.log('')
if (problems.length) {
  console.log(`voice-repair-smoke: ${problems.length} 项失败`)
  for (const p of problems) console.log('  - ' + p)
  process.exit(1)
}
console.log('voice-repair-smoke: 全部通过')
