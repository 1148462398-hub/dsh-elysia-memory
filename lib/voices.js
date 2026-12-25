/**
 * 多角色语音清单。
 *
 * 为什么单独一个模块：权重与参考音频是**大文件 + 绝对路径**，
 * 不该塞进 state.json（那份文件小、要双盘镜像、还要能被人看懂）。
 * 这里只做一件事：读 `voices/voice_roles.json`，回答「有哪些嗓子、各自能不能用」。
 *
 * 清单是训练脚本（工作区 `_voiceprobe/install_voices.py`）生成的，插件只读不写。
 * 读不到就返回空列表 —— 那就只有爱莉希雅一个声音，与老版本行为一致。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件根目录（lib/ 的上一层） */
function pluginRoot() {
  try {
    return path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
  } catch {
    return process.cwd()
  }
}

/** 清单默认位置 */
export function voicesFile(options = {}) {
  const custom = String(options.voicesFile ?? '').trim()
  if (custom) return path.resolve(custom)
  return path.join(options.root || pluginRoot(), 'voices', 'voice_roles.json')
}

/**
 * 读清单。
 * 返回 `{ roles: {id: {name, sovits, ref, gpt, refText, n}}, engine, copy, generatedAt }`。
 * 文件不存在、坏了，都返回空 roles —— 绝不抛。
 */
export function readVoices(options = {}) {
  const file = voicesFile(options)
  const empty = { file, roles: {}, engine: '', copy: false, generatedAt: '' }
  if (!existsSync(file)) return empty
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const roles = parsed?.roles && typeof parsed.roles === 'object' ? parsed.roles : {}
    return {
      file,
      roles,
      engine: String(parsed?.engine ?? ''),
      copy: parsed?.copy === true,
      generatedAt: String(parsed?.generatedAt ?? '')
    }
  } catch {
    return empty
  }
}

/**
 * 某个角色的权重与参考音频是否都在磁盘上。
 *
 * 为什么要判断：权重 75 MB/人，清单里可能写的是引擎目录的绝对路径，
 * 换台机器路径就失效了 —— 那时候应该老老实实说「这条不可用」，
 * 而不是让引擎报 400 之后用户听到沉默。
 *
 * 相对路径的基准有三个，按顺序试：
 *   ① 插件根（清单里写 `voices/kevin/ref.wav`、`--copy` 装进来的权重都是这个意思）
 *   ② 清单文件所在目录（写 `kevin/ref.wav` 也行，作者手写清单时更自然）
 *   ③ 引擎根（老写法，权重相对引擎目录）
 * 三个都找不到才算不可用。
 */
function usableOf(entry, bases) {
  const resolve = (p) => {
    const s = String(p ?? '')
    if (!s) return ''
    if (path.isAbsolute(s)) return s
    for (const base of bases) {
      if (!base) continue
      const cand = path.normalize(path.join(base, s.replace(/\//g, path.sep)))
      if (existsSync(cand)) return cand
    }
    return bases[0] ? path.normalize(path.join(bases[0], s.replace(/\//g, path.sep))) : s
  }
  const sovits = resolve(entry.sovits)
  const ref = resolve(entry.ref)
  return {
    sovits,
    ref,
    sovitsOk: Boolean(sovits) && existsSync(sovits),
    refOk: Boolean(ref) && existsSync(ref)
  }
}

/**
 * 面板用的列表：爱莉希雅排第一（她走脚本里的默认常量，永远可用），
 * 其余按清单顺序。每条带 `usable`，前端据此灰掉按钮。
 */
export function listVoices(options = {}) {
  const data = readVoices(options)
  const engine = data.engine || ''
  /* 相对路径的三个基准：插件根 → 清单目录 → 引擎根（顺序同 usableOf 的注释） */
  const manifestDir = path.dirname(data.file)
  const bases = [options.root || pluginRoot(), manifestDir, engine]
  const out = [
    {
      id: 'elysia',
      name: '爱莉希雅',
      builtin: true,
      chars: 0,
      usable: true,
      reason: '',
      sovits: '',
      ref: ''
    }
  ]
  for (const [id, entry] of Object.entries(data.roles)) {
    const u = usableOf(entry, bases)
    const ok = u.sovitsOk && u.refOk
    out.push({
      id,
      name: String(entry?.name ?? id),
      builtin: false,
      chars: Number(entry?.n) || 0,
      usable: ok,
      reason: ok ? '' : !u.sovitsOk ? '权重不在磁盘上' : '参考音频不在磁盘上',
      sovits: u.sovits,
      ref: u.ref
    })
  }
  return {
    file: data.file,
    generatedAt: data.generatedAt,
    copy: data.copy,
    total: out.length,
    usable: out.filter((v) => v.usable).length,
    voices: out
  }
}

/**
 * 气泡头像的绝对路径。
 *
 * 找的顺序（后面的兜底）：
 *   1. `voices/<id>.png|jpg|webp` —— 装角色语音时一起放进去的
 *   2. `assets/<id>-avatar.png`   —— 插件自带的
 *   3. 爱莉希雅那张               —— 谁都没有时至少不出破图
 *
 * 为什么要按头像分文件而不是一张图换名字：13 个角色共用一张粉色圆，
 * 换谁都是同一张脸，看着就像没换人。
 */
export function avatarOf(id, options = {}) {
  const root = options.root || pluginRoot()
  const key = String(id ?? '').trim()
  const ext = ['.png', '.jpg', '.jpeg', '.webp']
  if (key) {
    // 装语音时一起放进来的头像（按角色 id 一张）
    for (const e of ext) {
      const p = path.join(root, 'voices', 'avatars', key + e)
      if (existsSync(p)) return p
    }
    // 老位置：直接放在 voices/ 根
    for (const e of ext) {
      const p = path.join(root, 'voices', key + e)
      if (existsSync(p)) return p
    }
    // 插件自带
    for (const e of ext) {
      const p = path.join(root, 'assets', key + '-avatar' + e)
      if (existsSync(p)) return p
    }
  }
  const fallback = path.join(root, 'assets', 'elysia-avatar.png')
  return existsSync(fallback) ? fallback : ''
}

/** 装进插件目录的权重共占多少字节（copy 模式才有意义；读不到就返回 0） */
export function voicesSize(options = {}) {
  const dir = path.join(options.root || pluginRoot(), 'voices')
  if (!existsSync(dir)) return 0
  let total = 0
  const walk = (d) => {
    let items = []
    try {
      items = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of items) {
      const p = path.join(d, item.name)
      if (item.isDirectory()) walk(p)
      else {
        try {
          total += statSync(p).size
        } catch {
          /* 单个文件读不到不影响总数 */
        }
      }
    }
  }
  walk(dir)
  return total
}
