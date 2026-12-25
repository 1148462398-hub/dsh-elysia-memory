/**
 * lib/setup.js —— 语音引擎检测 + 引导式安装
 *
 * ## 为什么不是「一键装」
 *
 * GPT-SoVITS 完整安装 27 GB（精简版 10-12 GB），需要 NVIDIA 显卡与 CUDA。
 * 一个下载到一半失败的大安装，比没有这个功能更让人抓狂。
 * 所以这里只做两件事：**检测**（告诉你缺什么）和 **引导**（给出准确命令）。
 *
 * ## 检测什么
 *
 * - 显卡：有没有 NVIDIA GPU、显存多大
 * - Python：3.10+ 在哪
 * - 磁盘：目标盘剩多少
 * - 引擎：`api_v2.py` 在不在、9880 通不通
 * - 权重：GPT / SoVITS / 参考音频齐不齐
 *
 * 每一项都给出「缺了怎么办」，而不是只说「缺」。
 */

import { existsSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

/* ---------------- 检测 ---------------- */

/** 跑一条命令，超时/失败都返回 null（检测不该抛异常） */
function run(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      if (err) resolve(null)
      else resolve(String(stdout ?? ''))
    })
  })
}

/** NVIDIA 显卡 + 显存 */
export async function detectGpu() {
  const out = await run('nvidia-smi', [
    '--query-gpu=name,memory.total',
    '--format=csv,noheader,nounits'
  ])
  if (!out || !out.trim()) {
    return {
      ok: false,
      label: 'NVIDIA 显卡',
      detail: '未检测到（CPU 也能跑，但一句要 20-30 秒）',
      hint: '想要实时语音需要 NVIDIA 显卡；没有也能用，只是慢。'
    }
  }
  const first = out.trim().split(/\r?\n/)[0]
  const [name, mem] = first.split(',').map((s) => s.trim())
  const mb = Number(mem)
  return {
    ok: Number.isFinite(mb) && mb >= 4000,
    label: 'NVIDIA 显卡',
    detail: `${name} / ${mb >= 1024 ? (mb / 1024).toFixed(0) + ' GB' : mb + ' MB'}`,
    hint: mb < 4000 ? '显存偏小，v5turbo 可能不够；建议至少 6 GB。' : ''
  }
}

/** Python 3.10+ */
export async function detectPython() {
  const cands = [
    ['python', ['--version']],
    ['python3', ['--version']],
    ['py', ['-3', '--version']]
  ]
  for (const [cmd, args] of cands) {
    const out = await run(cmd, args)
    if (!out) continue
    const m = /Python (\d+)\.(\d+)\.(\d+)/.exec(out)
    if (!m) continue
    const major = Number(m[1])
    const minor = Number(m[2])
    return {
      ok: major >= 3 && minor >= 10,
      label: 'Python',
      detail: `${m[1]}.${m[2]}.${m[3]}（${cmd}）`,
      hint: minor < 10 ? 'GPT-SoVITS 需要 Python 3.10 或更高。' : ''
    }
  }
  return {
    ok: false,
    label: 'Python',
    detail: '未找到',
    hint: '访问 https://www.python.org/downloads/ 安装 3.10+，装时勾选 Add to PATH。'
  }
}

/** 磁盘剩余（针对引擎所在盘） */
export async function detectDisk(engineDir) {
  try {
    const drive = engineDir ? path.parse(path.resolve(engineDir)).root : path.parse(os.homedir()).root
    const out = await run('powershell', [
      '-NoProfile',
      '-Command',
      `(Get-PSDrive -Name '${drive.replace(/[:\\]/g, '')}' -EA 0).Free`
    ])
    const free = Number(String(out ?? '').trim())
    if (!Number.isFinite(free) || free <= 0) {
      return { ok: true, label: '磁盘', detail: '未知', hint: '' }
    }
    const gb = free / 1024 ** 3
    return {
      ok: gb >= 12,
      label: '磁盘剩余',
      detail: `${drive} ${gb.toFixed(0)} GB`,
      hint: gb < 12 ? '语音引擎精简版约需 10-12 GB。' : ''
    }
  } catch {
    return { ok: true, label: '磁盘', detail: '未知', hint: '' }
  }
}

/** 引擎目录与关键文件 */
export function detectEngine(engineDir) {
  const checks = []
  if (!engineDir) {
    return {
      ok: false,
      label: '语音引擎',
      detail: '未配置路径',
      hint: '在配置里写 voice.engineDir（GPT-SoVITS 的根目录，里面有 api_v2.py）。'
    }
  }
  const api = path.join(engineDir, 'api_v2.py')
  if (!existsSync(api)) {
    return {
      ok: false,
      label: '语音引擎',
      detail: `${engineDir} 下没有 api_v2.py`,
      hint: '路径要指向 GPT-SoVITS 根目录（能看到 api_v2.py 和 GPT_SoVITS/ 的那一层）。'
    }
  }
  checks.push('api_v2.py')

  const weights = [
    ['GPT_SoVITS/pretrained_models/gsv-v5-pretrained/s2Gv5turbo.pth', 'v5turbo 底包'],
    ['GPT_SoVITS/pretrained_models/gsv-v5-pretrained/vocoder.pth', '48k vocoder'],
    ['GPT_SoVITS/pretrained_models/chinese-hubert-base/pytorch_model.bin', 'CNHuBERT'],
    ['GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large/pytorch_model.bin', 'BERT']
  ]
  const missing = []
  for (const [rel, name] of weights) {
    if (existsSync(path.join(engineDir, rel))) checks.push(name)
    else missing.push(name)
  }

  let size = 0
  try {
    // 只统计顶层，避免递归 27GB 卡住
    for (const d of ['runtime', 'GPT_SoVITS']) {
      const p = path.join(engineDir, d)
      if (existsSync(p)) size += statSync(p).size || 0
    }
  } catch {
    /* 忽略 */
  }

  return {
    ok: missing.length === 0,
    label: '语音引擎',
    detail:
      missing.length === 0
        ? `完整（${checks.join(' / ')}）`
        : `缺 ${missing.join('、')}`,
    hint:
      missing.length === 0
        ? ''
        : '模型权重没下全。首次运行 webui.py 会自动下载，或从 release 页手动取。',
    checked: checks,
    missing
  }
}

/**
 * 引擎自带 runtime 的实际能力：Python 版本、推理依赖、CUDA 是否可用。
 * 只看 PATH 里的系统 Python 会误报：整合包用户根本没装系统 Python，
 * 但 `runtime/python.exe` 里 numpy/scipy/soundfile/torch 全都齐了。
 */
export async function detectRuntime(engineDir) {
  const items = []
  const runtimePy = engineDir ? path.join(engineDir, 'runtime', 'python.exe') : ''
  const pyItem = {
    id: 'runtime-python',
    group: '引擎运行时',
    label: '引擎自带 Python',
    required: true,
    repair: 'engine',
    ok: false,
    level: 'missing',
    detail: runtimePy ? `缺失：${runtimePy}` : '未配置引擎目录',
    hint: '整合包应自带 runtime/python.exe；缺失说明引擎解压不完整。'
  }
  if (!runtimePy || !existsSync(runtimePy)) {
    items.push(pyItem)
    items.push({
      id: 'runtime-packages', group: '引擎运行时', label: '推理依赖（numpy / scipy / soundfile / torch）',
      required: true, repair: 'engine', ok: false, level: 'missing', detail: '没有可用的引擎 Python，无法探测', hint: '先补全 GPT-SoVITS 引擎整合包。'
    })
    return items
  }
  const verOut = await run(runtimePy, ['--version'], 10000)
  const ver = /Python (\d+\.\d+\.\d+)/.exec(String(verOut || ''))
  if (!ver) {
    items.push({ ...pyItem, detail: `启动器存在但无法运行：${runtimePy}`, hint: 'runtime 可能损坏或已移动目录，重新解压整合包。' })
  } else {
    items.push({ ...pyItem, ok: true, level: 'ok', detail: `${ver[1]}（${runtimePy}）`, hint: '' })
  }

  const probeCode = [
    'import importlib.util as u, sys, json',
    "d={'python':sys.version.split()[0],'mods':{m:bool(u.find_spec(m)) for m in ['torch','numpy','scipy','soundfile']}}",
    'try:',
    ' import torch',
    " d['torch']=torch.__version__; d['cuda']=bool(torch.cuda.is_available())",
    'except Exception as e:',
    " d['torchError']=str(e)",
    "print('__DSH_PROBE__'+json.dumps(d))"
  ].join('\n')
  const probeOut = await run(runtimePy, ['-c', probeCode], 45000)
  const line = String(probeOut || '').split(/\r?\n/).find((x) => x.startsWith('__DSH_PROBE__'))
  let probe = null
  if (line) {
    try { probe = JSON.parse(line.slice('__DSH_PROBE__'.length)) } catch { probe = null }
  }
  if (!probe) {
    items.push({
      id: 'runtime-packages', group: '引擎运行时', label: '推理依赖（numpy / scipy / soundfile / torch）',
      required: true, repair: 'engine', ok: false, level: 'missing', detail: '导入探测超时或失败', hint: '在引擎目录运行 runtime\\python.exe -c "import torch,numpy,scipy,soundfile" 查看报错。'
    })
    return items
  }
  const mods = probe.mods || {}
  const missingMods = ['numpy', 'scipy', 'soundfile', 'torch'].filter((m) => !mods[m])
  items.push({
    id: 'runtime-packages', group: '引擎运行时', label: '推理依赖（numpy / scipy / soundfile / torch）',
    required: true, repair: 'engine',
    ok: missingMods.length === 0,
    level: missingMods.length === 0 ? 'ok' : 'missing',
    detail: missingMods.length === 0
      ? `齐全 · torch ${probe.torch || '?'}${probe.cuda === true ? '（CUDA 可用）' : '（CUDA 不可用，将回退 CPU）'}`
      : `缺 ${missingMods.join('、')}${probe.torchError ? ' · ' + probe.torchError : ''}`,
    hint: missingMods.length === 0 ? '' : '完整整合包的 runtime 自带这些依赖；单独装 Python 不一定兼容，建议重下/修复整合包。'
  })
  return items
}

/** 引擎 HTTP 服务是否在监听（只读、短超时） */
export async function detectEngineService(engineUrl = 'http://127.0.0.1:9880') {
  const url = String(engineUrl || '').replace(/\/+$/, '')
  let ok = false
  try {
    const res = await fetch(url + '/docs', { signal: AbortSignal.timeout(1500) })
    ok = Boolean(res && res.ok)
  } catch {
    ok = false
  }
  return {
    id: 'engine-service', group: '语音引擎', label: '引擎 API 服务', required: true, repair: 'start',
    ok, level: ok ? 'ok' : 'missing',
    detail: ok ? `${url} 正在运行` : `${url} 未运行（9880 端口没有响应）`,
    hint: ok ? '' : '点「开启语音」或「一键修复」会自动启动；启动后无需重启 DSH。'
  }
}

/** 单项文件是否存在（缺路径时也判 false，方便提示） */
function fileItem(label, p) {
  if (!p) return { label, ok: false, detail: '未配置路径', path: '' }
  const ok = existsSync(p)
  return { label, ok, detail: ok ? p : `缺失：${p}`, path: p }
}

/**
 * 语音调校完整性自检：读 voice 配置里的路径，检查「后处理链 + 权重 + 参考音频」
 * 这些跨机器稳定的东西在不在，输出一份「调校清单 + 缺失项」。
 *
 * 为什么只查文件、不查引擎/显卡：那些由 runDoctor() 负责（机器相关、要重装）。
 * 这里只查「换了电脑后要重新拷过来的那批文件」——它们才是会丢的调校资产。
 * 全部只读，不改任何东西。
 */
export function checkVoiceTuning(cfg = {}) {
  const {
    scriptPath = '',
    engineDir = '',
    pythonPath = '',
    sayPythonPath = '',
    model = 'v5turbo',
    ref = 'R06'
  } = cfg ?? {}

  const scriptDir = scriptPath ? path.dirname(path.resolve(scriptPath)) : ''
  const items = []

  // 1. 合成入口 + 跑它的 Python
  items.push(fileItem('合成入口 elysia_say.py', scriptPath))
  const sayPy = sayPythonPath || pythonPath
  items.push(fileItem('合成 Python（需 numpy/scipy）', sayPy))

  // 2. 后处理链脚本（与 elysia_say.py 同目录）
  const chainModules = [
    'elysia_quality.py',   // 上行压缩 + EQ + 去哨音 + 峰值归一
    'elysia_denoise.py',   // fix_chain（音质主链）
    'elysia_breath_fix3.py', // 吸气压缩
    'elysia_timing.py',    // 说话时机
    '_timing_lib.py'       // 静音检测底层库
  ]
  for (const m of chainModules) {
    items.push(fileItem(`后处理模块 ${m}`, scriptDir ? path.join(scriptDir, m) : ''))
  }

  // 3. 权重（跨机器稳定的内容，但路径在引擎根目录下 → 机器相关，要重指）
  if (!engineDir) {
    items.push(fileItem('引擎目录 engineDir', ''))
  } else {
    items.push({ label: '引擎目录 engineDir', ok: true, detail: engineDir, path: engineDir })
    const weights =
      model === 'v5turbo'
        ? [
            ['SoVITS_weights_v5turbo/elysia_v5turbo_e12_s2448_l32.pth', 'v5turbo SoVITS 权重'],
            ['GPT_SoVITS/GPT_weights_v2/elysia_v2-e15.ckpt', 'GPT 权重（v2/v5 共用码本）']
          ]
        : model === 'v2'
          ? [
              ['GPT_SoVITS/SoVITS_weights_v2/elysia_v2_e8_s8.pth', 'v2 SoVITS 权重'],
              ['GPT_SoVITS/GPT_weights_v2/elysia_v2-e15.ckpt', 'GPT 权重']
            ]
          : [
              ['GPT_SoVITS/GPT_weights_v5/爱莉希雅-e10.ckpt', 'old GPT 权重'],
              ['GPT_SoVITS/SoVITS_weights_v5/爱莉希雅_e10_s220.pth', 'old SoVITS 权重']
            ]
    for (const [rel, name] of weights) {
      items.push(fileItem(`${name}（${rel}）`, path.join(engineDir, rel)))
    }
  }

  // 4. 参考音频（跨机器稳定，位于 workspace 的 _game_audio/ 下，跟着 scriptDir 走）
  const REFS = {
    R06: '_game_audio/refs_new/elysia_R06_p950.90_d4.9s.wav',
    R04: '_game_audio/refs_new/elysia_R04_p950.90_d4.6s.wav',
    R07: '_game_audio/refs_new/elysia_R07_p951.00_d5.3s.wav',
    gameA: '_game_audio/refs_game/elysia_A_cos0951_9.3s.wav'
  }
  const refRel = REFS[ref]
  if (refRel) {
    items.push(fileItem(`参考音频 ${ref}（${refRel}）`, scriptDir ? path.join(scriptDir, refRel) : ''))
  }

  const missing = items.filter((i) => !i.ok)
  return {
    ok: missing.length === 0,
    items,
    missing: missing.map((i) => i.label),
    scriptDir,
    engineDir: engineDir || '',
    at: new Date().toISOString()
  }
}

/** 一次性跑完所有检测 */
export async function runDoctor({ engineDir = '', engineUrl = 'http://127.0.0.1:9880' } = {}) {
  const [gpu, python, disk, runtime, service] = await Promise.all([
    detectGpu(),
    detectPython(),
    detectDisk(engineDir),
    detectRuntime(engineDir),
    detectEngineService(engineUrl)
  ])
  const engine = detectEngine(engineDir)
  const items = [
    {
      ...gpu, id: 'gpu', group: '硬件', required: false, repair: 'manual',
      level: gpu.ok ? 'ok' : 'warn',
      hint: gpu.ok ? '' : gpu.hint + ' 没有独显也能用 CPU 运行，但会明显更慢。'
    },
    {
      ...python, id: 'system-python', group: '系统环境', required: false, repair: 'manual',
      label: '系统 Python（可选）', level: python.ok ? 'ok' : 'optional',
      detail: python.ok ? python.detail : 'PATH 里没有独立 Python（不一定要装，整合包自带的 runtime 才用于语音）',
      hint: python.ok ? '' : '只有运行独立 Python 工具时才需要；语音引擎/合成优先使用引擎自带的 runtime。'
    },
    {
      ...disk, id: 'disk', group: '系统环境', required: !engine.ok, repair: 'manual',
      level: disk.ok ? 'ok' : 'warn'
    },
    ...runtime,
    {
      ...engine, id: 'engine', group: '语音引擎', required: true, repair: 'engine',
      level: engine.ok ? 'ok' : 'missing',
      hint: engine.ok ? '' : (engine.hint || '需要先安装 GPT-SoVITS 整合包并配置正确目录。')
    },
    { ...service, required: engine.ok }
  ]
  const blockers = items.filter((i) => i.required && !i.ok)
  return {
    ok: blockers.length === 0,
    items,
    blockers: blockers.map((i) => i.id),
    engineDir: engineDir ?? '',
    at: new Date().toISOString()
  }
}

/* ---------------- 引导文案 ---------------- */

/**
 * 安装步骤。每条含：标题、说明、命令、可选链接。
 * 打印在面板上，用户可以照着做——我们不下 10 GB，但每一步都给准确路径。
 */
export const INSTALL_STEPS = [
  {
    n: 1,
    title: '装 Python 3.10+',
    desc: 'GPT-SoVITS 需要 Python 3.10 或更高。安装时务必勾选「Add Python to PATH」。',
    url: 'https://www.python.org/downloads/',
    cmd: ''
  },
  {
    n: 2,
    title: '下载 GPT-SoVITS',
    desc: '推荐下载整合包（自带 runtime 和依赖，省掉 pip 折腾）。',
    url: 'https://github.com/RVC-Boss/GPT-SoVITS/releases',
    cmd: ''
  },
  {
    n: 3,
    title: '放好爱莉希雅的权重',
    desc: '把 SoVITS 权重放进 SoVITS_weights_v5turbo/，GPT 权重放进 GPT_weights_v2/。',
    url: '',
    cmd: '',
    note: '权重文件：elysia_v5turbo_e12_s2448_l32.pth（72 MB）+ elysia_v2-e15.ckpt（148 MB）'
  },
  {
    n: 4,
    title: '启动引擎',
    desc: '在 GPT-SoVITS 根目录执行（保持窗口开着）：',
    url: '',
    cmd: 'runtime\\python.exe api_v2.py -a 127.0.0.1 -p 9880'
  },
  {
    n: 5,
    title: '在插件里填路径',
    desc: '把 voice.engineDir 指向 GPT-SoVITS 根目录，然后点「重新检测」。',
    url: '',
    cmd: ''
  }
]

/** 估算安装体积 */
export const SIZE_HINT = {
  full: '27 GB（完整版，含所有底包与工具）',
  minimal: '10-12 GB（精简版：runtime + v5turbo 底包 + 必需 tokenizer）',
  weights: '约 1.6 GB（v5turbo 731 MB + vocoder 55 MB + CNHuBERT 180 MB + BERT 621 MB）'
}

/**
 * 把「插件修不了、必须人工/另一会话装」的项目写成一段可直接粘贴的提示词。
 *
 * 只收 repair=manual|engine 且未就绪的项；资产下载、配置回退、启动引擎会自动修复，
 * 不进提示词。没有手动项时返回空串，由界面显示「无需手动安装」。
 */
export function buildManualInstallPrompt({
  items = [],
  engineDir = '',
  engineUrl = 'http://127.0.0.1:9880',
  configPath = '',
  workspaceDir = ''
} = {}) {
  const manual = items.filter(
    (i) => i && !i.ok && i.level !== 'optional' && (i.repair === 'manual' || i.repair === 'engine')
  )
  if (!manual.length) return ''
  const ids = new Set(manual.map((i) => i.id))
  const needEngine = ids.has('engine')
  const needRuntime = ids.has('runtime-python') || ids.has('runtime-packages')
  const targetDir = engineDir || 'D:\\tts\\GPT-SoVITS-v5-20261006nvidia50x0'
  const work = workspaceDir || 'C:\\Users\\Administrator\\Documents\\deepseek-harness\\default-workspace'
  const cfgFile = configPath || '%USERPROFILE%\\.dsh\\profiles\\desktop\\cordis.patch.yml'
  const archiveUrl = 'https://huggingface.co/lj1995/GPT-SoVITS-windows-package/resolve/main/GPT-SoVITS-v5-20261005nvidia50x0.7z'
  const lines = []
  lines.push('请帮我在这台 Windows 电脑上完成 DSH-Elysia 语音功能剩余的手动安装，并验证到可以直接口播。')
  lines.push('')
  lines.push('一、当前检测到需要你手动处理的项目（这些是插件不会自动下载/安装的）：')
  for (const item of manual) lines.push(`- ${item.label}：${item.detail}${item.hint ? '；说明：' + item.hint : ''}`)
  lines.push('')
  lines.push('二、先分清边界：打开 DSH 的 DSH-elysia →「语音」页点「一键修复」。缺失或体积不对的角色权重、合成/后处理脚本、参考音频、配置回退和启动 API 都由插件自动完成；语音资产约 200 MB，已有完整文件不会重复下载。不要把这一步重复做成手动下载。')
  if (needEngine) {
    lines.push('')
    lines.push('三、安装 GPT-SoVITS v5 引擎（约 10.6 GB 压缩包，解压后约 27 GB，必须是自带 NVIDIA50 runtime 的 Windows 整合包）：')
    lines.push(`1. 目标目录：${targetDir}（路径不要用中文；目标盘至少留 30 GB）。`)
    lines.push(`2. 优先复用本机已有归档 D:\\tts\\GPT-SoVITS-v5-20261005nvidia50x0.7z；没有再下载官方整合包：${archiveUrl} 。下载后核对大小约 10,644,626,883 字节，别把未下完的包解压。`)
    lines.push(`3. 解压到 ${path.dirname(targetDir)}，确认最终根目录里有 api_v2.py、runtime\\python.exe、GPT_SoVITS\\configs\\tts_infer.yaml，以及 GPT_SoVITS/pretrained_models 下 v5turbo 底包、48k vocoder、CNHuBERT、BERT。包内顶层目录若带版本后缀，以含 api_v2.py 的那一层为准。`)
  } else if (needRuntime) {
    lines.push('')
    lines.push('三、修复引擎运行时：引擎目录已经有 api_v2.py，但自带 Python 或依赖不完整。优先从同版本 GPT-SoVITS-v5-20261005nvidia50x0.7z 重新补全 runtime 与 GPT_SoVITS 依赖，不要随意删已有权重；如只是个别 pip 包缺失，可用引擎自带 Python 执行 runtime\\python.exe -m pip install <缺失包>，并确认 torch 能识别 CUDA。')
  }
  if (needEngine || needRuntime) {
    lines.push('')
    lines.push('四、写回 DSH-Elysia 配置（先备份改动前文件）：')
    lines.push(`- 打开 ${cfgFile}，找到 elysia-memory（dsh-elysia-memory）的 voice 配置段。`)
    lines.push(`- 设置 engineDir: '${targetDir}'、engineUrl: '${engineUrl}'、pythonPath 与 sayPythonPath 指向 '${targetDir}\\runtime\\python.exe'、scriptPath 指向 '${work}\\elysia_say.py'、model: 'v5turbo'、ref: 'R06'。`)
    lines.push('- 不要覆盖 MEMORY.md、人设或记忆包。若是另一台机器/全新配置，也可以先保证引擎目录就绪，再在插件里点「一键修复」让它补齐语音资产并保存路径。')
  }
  if (ids.has('gpu')) {
    lines.push('')
    lines.push('- 显卡：先运行 nvidia-smi 确认是驱动缺失还是根本没有 NVIDIA 显卡。有 N 卡但缺驱动就安装官方 NVIDIA 驱动；没有 N 卡或显存不足时无法靠装驱动变出来，可先用 CPU 模式跑通，但合成会明显变慢。')
  }
  if (ids.has('disk')) {
    lines.push('')
    lines.push('- 磁盘：清理目标盘或把引擎安装到空间至少 30 GB 的盘，并在配置里同步 engineDir。')
  }
  lines.push('')
  lines.push('五、最终验收（做完才算可以直接使用）：')
  lines.push('1. 改了配置就重启一次 DSH；回到 DSH-elysia →「语音」→「环境检测」，必需项应全部显示 ✅。')
  lines.push('2. 点「一键修复」，等它能自动补齐的语音资产安装完成并启动引擎；确认 http://127.0.0.1:9880/docs 返回 200。')
  lines.push('3. 在语音页点「试听」，或用 memory_file_voice({action:"say", text:"引擎已经启动好啦，现在可以听见我的声音了吗？"}) 验证能合成并播放；若失败，把实际报错原文贴出来，不要只说已完成。')
  return lines.join('\n')
}
