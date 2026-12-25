/**
 * 爱莉希雅的记忆插件（DSH-elysia）—— Host 侧
 *
 * 一个文件，所有会话共用：
 *   ~/.dsh/dsh-shared-memory/MEMORY.md       ← 主文件
 *   D:\dsh-shared-memory/MEMORY.md           ← 镜像（另一块硬盘分区）
 *
 * 行为：
 *  1. 每个会话开始：确保记忆文件存在（缺一侧自动回补）并把会话登记进索引
 *  2. 每轮用户输入：摘要进「会话请求流水」（requests），不污染精选的 requirements
 *  3. 人设 + 记忆摘要常驻系统提示词；每条都从磁盘读，压缩后自然重读，并额外打"已重读"告示
 *  4. 模型用 memory_file_* 工具写 教训 / 指正 / 更好方法 / 要求 / 人设
 *  5. 双写主+镜像；启动对账 + 每 10 分钟自动对账回补；写入前留历史版本
 *  6. 记忆网页：GET <origin>/dsh-shared-memory （路径不变，避免书签失效）
 *
 * 只用 node 内置模块，不依赖任何 @deepseek-ai/* 包（本地 link bundle 解析不到）。
 */

import { promises as fsp } from 'node:fs'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

import { MemoryStore, SECTIONS, ENTRY_SECTIONS, entryLine, oneLine, clip, shortId, nowIso, projectScope, GLOBAL_SCOPE, parseEntries } from './store.js'
import { entryKey } from './entryindex.js'
import { openUsage } from './usage.js'
import { buildMemoryPrompt, buildPersonaPrompt, buildIdentityPrompt, roleNameOf, voiceStyleOf } from './prompt.js'
import { detectSlop, endingSignature, lastSentence, repetitionOf, pickClosingVariant, slopFeedback } from './humanize.js'
import { buildLiveContext } from './relevance.js'
import { buildMemoryTools } from './tools.js'
import { appendCappedLog, pruneAudioDir, humanBytes } from './housekeeping.js'
import { registerMemoryPage, MEMORY_PAGE_PREFIX } from './webui.js'
import { MAX_SKEPTICISM, defaultMethodbook, parseMethodbook, renderMethodbook } from './methodbook.js'
import { runInstallSelfTest } from './selftest.js'
import { skillsSummary, listSkills, matchSkills } from './skills.js'
import { stickersSummary, matchSticker, recordUsage } from './stickers.js'
import { pickStickerForSpeech } from './mood.js'
import { listPacks, packStatus, packsDir } from './packs.js'
import { listVoices, avatarOf } from './voices.js'
import { VOICE_DEFAULTS, createSpeaker, resetDeviceProbe, cleanForSpeech, engineAlive, synthesizeViaScript, stopPlayback, isPlaying, resolveSayPython, playWav } from './voice.js'
import { createSpeechHub } from './speechhub.js'
import { runDoctor, INSTALL_STEPS, SIZE_HINT, checkVoiceTuning, buildManualInstallPrompt } from './setup.js'
import { createInstaller, INSTALL_INFO, ASSETS_URL } from './voiceinstall.js'
import { createSentenceBuffer, extractChunkText } from './streamtext.js'
import { summarizeForSpeech, localSpeechFallback, ANNOUNCE_SYSTEM } from './announce.js'
import { openObservations } from './observations.js'
import { scan as maintScan, cleanTemp as maintClean, readTopProcs } from './maintenance.js'
import { detectForeground, isLikelyGame, suppress, restore } from './gameboost.js'
import { createSenses, sampleCheap, cpuRatioBetween, readDiskFreeGB, normalizeThresholds } from './senses.js'
import { openReview, fetchPopular, fetchComments, buildCandidate, pickInteresting } from './bilibili.js'
import { startLogin, pollLogin, saveCredentials, loadCredentials, clearCredentials, credentialsToCookie } from './bili-login.js'

/** 当前插件版本（安装自检按版本只跑一次） */
const PLUGIN_VERSION = (() => {
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    return String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '0.0.0')
  } catch {
    return '0.0.0'
  }
})()

export const name = 'dsh-elysia-memory'
export const inject = ['systemPrompt', 'tools', 'timer']

const DEFAULT_INJECT_CHARS = 6000
const DEFAULT_ENTRY_CAP = 200
const DEFAULT_USER_SUMMARY_CHARS = 220
const DEFAULT_MIN_USER_CHARS = 4
const RELOAD_NOTICE_TTL_MS = 30 * 60 * 1000
const RECONCILE_INTERVAL_MS = 10 * 60 * 1000

function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  return path.join(os.homedir(), '.dsh')
}

/** 找一块和主文件不同盘符的可用分区，用于默认镜像位置 */
function pickMirrorPath(primaryPath) {
  const primaryRoot = path.parse(path.resolve(primaryPath)).root.toUpperCase()
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
  for (const letter of letters) {
    const root = `${letter}:\\`
    if (root.toUpperCase() === primaryRoot) continue
    try {
      if (existsSync(root)) return path.join(`${letter}:\\`, 'dsh-shared-memory', 'MEMORY.md')
    } catch {
      /* 跳过错过的盘符 */
    }
  }
  return ''
}

function sessionIdOf(value) {
  const session = value?.session ?? value
  if (typeof session?.id === 'string') return session.id
  if (typeof session?.header?.id === 'string') return session.header.id
  if (typeof value?.id === 'string') return value.id
  return undefined
}

function sessionOf(value) {
  return value?.session ?? value
}

function isSubagentSession(session) {
  const header = session?.header ?? {}
  if (header.parentSessionId || header.parent) return true
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  if (typeof session?.delegationDepth === 'number' && session.delegationDepth > 0) return true
  if (header.origin === 'subagent' || header.kind === 'subagent') return true
  return false
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function isInjectedMessage(message) {
  const kind = message?.source?.kind
  if (typeof kind !== 'string') return false
  return kind !== 'user' && kind !== 'human'
}

function isCompactionCheckpoint(message) {
  const kind = message?.source?.kind
  if (typeof kind === 'string' && /compact|checkpoint|summary/i.test(kind)) return true
  const text = messageText(message)
  return /^<compact|<compaction|<session-summary/i.test(text.trim())
}

/** 侧边栏（client 半边）是否已被宿主组装进浏览器启动图 —— 只用于展示与自检。 */
function clientEntryInfo(ctx) {
  try {
    const clientModules = ctx.get('clientModules')
    if (!clientModules || typeof clientModules.graph !== 'function') {
      return { supported: false, registered: false }
    }
    const graph = clientModules.graph()
    const entry = (graph?.entries ?? []).find((item) => item?.id === name)
    const bundlePath =
      typeof clientModules.clientPath === 'function' ? clientModules.clientPath(name) : undefined
    if (!entry) {
      return {
        supported: true,
        registered: false,
        bundlePath: bundlePath ?? null,
        packaged: typeof bundlePath === 'string'
      }
    }
    return {
      supported: true,
      registered: true,
      url: entry.url,
      rev: entry.rev,
      immediately: entry.immediately === true
    }
  } catch (error) {
    return { supported: false, registered: false, error: String(error?.message ?? error) }
  }
}

export function apply(ctx, config) {
  const raw = config ?? {}

  const primaryPath = raw.primaryPath
    ? path.resolve(String(raw.primaryPath))
    : path.join(dshHome(), 'dsh-shared-memory', 'MEMORY.md')
  const stateDir = path.join(dshHome(), 'dsh-shared-memory')
  const statePath = path.join(stateDir, 'state.json')
  const tombstonePath = path.join(stateDir, 'deleted.json')
  /*
   * 调试日志：每轮对话都会写，所以必须有上限。
   * 走 appendCappedLog（超过 512 KB 轮转成 .1，只留一份旧的），写失败一律吞掉。
   */
  const debugLogPath = path.join(stateDir, 'voice-debug.log')
  function appendDebug(text) {
    // 默认关：每条都是同步写盘，一轮能有上百条，这里加个闸门
    if (speaker.cfg.debugLog !== true) return false
    return appendCappedLog(debugLogPath, text)
  }

  const injectChars = Number.isFinite(raw.injectChars) ? Number(raw.injectChars) : DEFAULT_INJECT_CHARS
  /**
   * 自我记忆的注入预算（字符）。留空 = 用 prompt.js 里的默认算法
   * （min(4200, injectChars × 0.56)，比人设的 2400 更宽——身份层不能先被截断）。
   */
  const identityChars = Number.isFinite(raw.identityChars) && raw.identityChars > 0
    ? Math.floor(Number(raw.identityChars))
    : undefined
  const entryCap = Number.isFinite(raw.entryCap) ? Number(raw.entryCap) : DEFAULT_ENTRY_CAP
  /**
   * 语音朗读（可选）。默认关闭 —— 它依赖本机装好 GPT-SoVITS 引擎，
   * 换一台机器这些都不在。插件本身要能干净地跑，语音是加装的皮肤。
   */
  const voiceConfig = {
    ...VOICE_DEFAULTS,
    ...(raw.voice && typeof raw.voice === 'object' ? raw.voice : {})
  }
  // 允许用扁平写法 voice.enabled 或顶层 voiceEnabled
  if (typeof raw.voiceEnabled === 'boolean' && raw.voice === undefined) {
    voiceConfig.enabled = raw.voiceEnabled
  }
  // ⚠️ 注意：这里**不能**调用 loadStateSync()。
  // stateCache 是 let，定义在下面（约 L223），此处读它会命中 TDZ 抛 ReferenceError，
  // 被 catch 吞掉后永远用配置里的 false —— 表现就是「面板开了关，重启就丢」。
  // 真正的读回放在 stateCache 定义之后做（见下方 applyPersistedVoice）。
  // 嗓子跟着记忆包走：装谁的人设就用谁的权重。installedRole 是函数声明会提升，
  // 这里只是把引用交出去，真正取值发生在每次合成时。
  voiceConfig.resolveRole = () => installedRole()
  const speaker = createSpeaker(voiceConfig, {
    info: (m) => ctx.logger?.info?.(m),
    warn: (m) => ctx.logger?.warn?.(m)
  })

  /**
   * 语音资产一键安装器。
   *
   * engineDir / workDir 用 getter 每次动态取——用户可能刚在面板里改了路径，
   * 安装器不该拿一个启动时的旧快照。
   */
  const voiceInstaller = createInstaller({
    get engineDir() {
      return speaker.cfg.engineDir
    },
    get workDir() {
      /*
       * 脚本放哪儿：优先 scriptPath 所在目录。
       * 没配就落到**记忆目录下的 voice/**，绝不能是 process.cwd()——
       * 宿主进程的 cwd 在 Electron 里可能是安装目录或 System32，
       * 一键安装会往那种地方写 6 个脚本（Program Files 下直接 EACCES），
       * 卸载还会去那里按固定文件名 unlink。
       */
      const sp = speaker.cfg.scriptPath
      return sp ? path.dirname(path.resolve(sp)) : path.join(stateDir, 'voice')
    },
    logger: { info: (m) => ctx.logger?.info?.(m), warn: (m) => ctx.logger?.warn?.(m) }
  })

  /**
   * 说话风格检测 —— 决定要不要在 persona 后面塞一句短提醒（B 方案）。
   *
   * 判断依据来自真实语料统计（1696 条官方语音）：
   *   · 句尾语气词呢/呀/吧/哦/啦：这五个共 1241 次，是「哎呀」的 20 倍
   *   · 52.1% 的话是问句或半问句
   *   · 从不说 AI 话术
   *
   * 只在**走样时**塞提醒，而不是每轮都塞：
   * 典型一轮对话约 638 tokens，提醒 36 tokens 是多花 5.6%，
   * 按需触发能省 2/3，而且更精准。
   */
  /** 上一轮回复的正文，供 styleDrifted 判断 */
  let lastReplyText = ''
  let lastStyleCheck = null

  /**
   * 最近几轮回复的「末句指纹」（sessionId → string[]，最多 6 条）。
   *
   * 为什么要记这个：固定句式最典型的形态不是「用了同一个词」，而是
   * **每轮收尾形状一样**——都以「呢？」结尾、都以反问结尾、都以「要不要我…」结尾。
   * 只看单轮的用词密度是看不出来的，必须看连续几轮的尾部长什么样。
   */
  const recentEndings = new Map()

  /**
   * 最近几轮的「末句原文」（sessionId → string[]）。
   *
   * 和 recentEndings 的分工：指纹（`Q:呢:M`）给人算重复度用，
   * 原文给**模型**看——提示词里写一串 `D:？:S` 模型读不懂，
   * 得写「我试过了呢？」这种它才明白"上一轮是这么收的，换一个"。
   */
  const recentTails = new Map()

  /** 每个会话这一轮该用哪个收尾变奏 */
  const closingSeeds = new Map()

  /*
   * seed **只在轮末 +1**，不在每次渲染时 +1。
   *
   * 一开始是写在 persona section 的 text 函数里的，那样有问题：
   * 一轮里模型可能连做十几次工具调用，每次调用都会重渲染系统提示词，
   * seed 一路递增 → 这一轮内提示词就在抖 → **prompt 缓存全废**，
   * 而一段 840 字的反 AI 味块每步都重新计费，代价不小。
   * 现在轮到 persona 只**读**当前值，轮末才换下一种形状。
   */
  function currentClosingSeed(sessionId) {
    return closingSeeds.get(String(sessionId || '')) ?? 0
  }

  function bumpClosingSeed(sessionId) {
    const id = String(sessionId || '')
    const next = (closingSeeds.get(id) ?? 0) + 1
    closingSeeds.set(id, next)
    if (closingSeeds.size > 200) closingSeeds.clear()
    return next
  }

  function rememberEnding(sessionId, text) {
    const id = String(sessionId || '')
    const sig = endingSignature(text)
    if (!sig) return
    const arr = recentEndings.get(id) ?? []
    arr.push(sig)
    while (arr.length > 6) arr.shift()
    recentEndings.set(id, arr)

    const tail = lastSentence(text).replace(/\s+/g, ' ')
    if (tail) {
      const tails = recentTails.get(id) ?? []
      tails.push(tail.slice(0, 60))
      while (tails.length > 4) tails.shift()
      recentTails.set(id, tails)
    }

    /* 这一轮说完了，下一轮换个收尾形状 */
    bumpClosingSeed(id)

    if (recentEndings.size > 200) recentEndings.clear()
    if (recentTails.size > 200) recentTails.clear()
  }

  /**
   * 说话/写作"走样"判定。
   *
   * 2026-11-26 重写。旧版只有两条判据：句尾语气词密度 ≥ 1.2，或者带一个问句。
   * 问题在于——**这套判据本身就在生产固定句式**。
   * 模型为了不被判走样，只能每句尾巴都挂呢/呀/吧/哦/啦，
   * 于是用户看到的就是「每段都一个味」。用户原话：
   * 「现在对话和口播经常套用固定句式，真正的情感少了一点。」
   *
   * 现在改成三条，从「词频」转向「味道」：
   *   1. AI 话术 / 客服套话 / 套路收尾 —— 硬拦，再短也算
   *   2. 结构性 AI 味（对偶句、三段论、清单体、黑话堆叠）—— 按强度
   *   3. 连续几轮收尾同构 —— 这才是"固定句式"的真正指纹
   *
   * 语气词密度仍然记录，但**不再单独触发**：人设要求口癖是"允许"，不是"必须凑数"。
   */
  function styleDrifted(text, sessionId = '') {
    const t = String(text ?? '')

    const slop = detectSlop(t)
    const hard = slop.hits.some((h) =>
      h.kind === 'aitalk' || h.kind === 'closer' || h.kind === 'opener' || h.kind === 'meta'
    )

    /*
     * AI 话术：**再短也要认**。
     * 「很抱歉，我无法回答」只有 10 个字，但已经明显不是她的语气。
     * 所以这一条放在长度判断之前。
     */
    const hasAiTalk = hard

    if (t.length < 20) {
      lastStyleCheck = { short: true, hasAiTalk, slopScore: slop.score }
      return hasAiTalk
    }

    // 1. 句尾语气词（呢呀吧哦啦嘛）的密度 —— 只作为参考指标记录，不单独定罪
    const tics = (t.match(/[呢呀吧哦啦嘛]/g) || []).length
    const density = (tics / t.length) * 100

    // 2. 有没有问句
    const hasQuestion = /[？?]/.test(t) || /吗[，。！？…]?$/.test(t)

    // 3. 连续几轮的收尾是不是同一个形状
    const rep = repetitionOf(recentEndings.get(String(sessionId || '')) ?? [])
    const sameEnding = rep.count >= 3 && rep.distinct <= Math.max(1, Math.floor(rep.total / 2))

    lastStyleCheck = {
      tics,
      density: Number(density.toFixed(2)),
      hasQuestion,
      hasAiTalk,
      slopScore: slop.score,
      slopKinds: slop.hits.map((h) => h.kind),
      endings: rep
    }

    if (hasAiTalk) return true
    if (slop.score >= 0.5) return true
    if (sameEnding) return true
    /*
     * 旧判据保留一条弱化版：整段没有一个问句、也没有一个语气词，
     * 而且长度不小——那确实不像她说话。但阈值从「任一不足」改成「同时不足」，
     * 免得为了不被判走样而硬塞语气词。
     */
    if (!hasQuestion && density < 0.5 && t.length > 120) return true
    return false
  }

  const recordUserTurns = raw.recordUserTurns !== false
  const recordSubagents = raw.recordSubagents === true
  const userSummaryChars = Number.isFinite(raw.userSummaryChars) ? Number(raw.userSummaryChars) : DEFAULT_USER_SUMMARY_CHARS
  const minUserChars = Number.isFinite(raw.minUserChars) ? Number(raw.minUserChars) : DEFAULT_MIN_USER_CHARS
  const reconcileIntervalMs = Number.isFinite(raw.reconcileIntervalMs) && raw.reconcileIntervalMs > 10_000
    ? Number(raw.reconcileIntervalMs)
    : RECONCILE_INTERVAL_MS
  /**
   * 技能自动执行：默认开启（用户要求"不要每次问"）。
   * 关掉后每个技能执行都要带 confirm:true；标了 dangerous 的技能无论开关如何都要确认。
   */
  const autoRunSkills = raw.autoRunSkills !== false
  /** 表情包目录（用户自己往里放图；留空 = <记忆目录>/stickers） */
  const stickerDir = typeof raw.stickerDir === 'string' ? raw.stickerDir.trim() : ''
  /** 记忆网页注册成功后记下直链前缀，工具挑图时给可渲染的 URL */
  let stickerBaseUrl = ''

  const log = (level, message) => {
    try {
      const logger = typeof ctx.logger === 'function' ? ctx.logger('shared-memory') : ctx.logger
      const fn = logger?.[level]
      if (typeof fn === 'function') fn.call(logger, message)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  /* ---------------- 状态文件：记住用户改过的保存位置 ---------------- */
  let stateCache = null

  /**
   * 把 state.json 里记的语音开关读回来。
   *
   * 为什么单独一个函数、且在这里才调用：stateCache 是 let，
   * 在它声明之前调用 loadStateSync() 会命中 TDZ（ReferenceError），
   * 而被 try/catch 吞掉的话就是静默失效——正是之前「开关重启就丢」的原因。
   */
  function applyPersistedVoice() {
    try {
      const st = loadStateSync()
      if (typeof st.voiceEnabled === 'boolean') speaker.cfg.enabled = st.voiceEnabled
      if (Number.isFinite(st.voiceVolume)) {
        speaker.cfg.volume = Math.max(-12, Math.min(12, Number(st.voiceVolume)))
      }
      if (Number.isFinite(st.voiceSpeed) && Number(st.voiceSpeed) > 0) {
        speaker.cfg.speed = Math.max(0.5, Math.min(2, Number(st.voiceSpeed)))
      }
      // 手动指定的嗓子（空 = 跟着记忆包走）
      if (typeof st.voiceRole === 'string') speaker.cfg.role = st.voiceRole
      /*
       * ⚠️ 这四个键以前**只写不读**。
       *
       * 一键安装会把 engineDir / scriptPath / ref / model 写进 state.json，
       * 但启动时没人读回来；而 dsh/cordis.patch.yml 里这几项默认是注释掉的，
       * 于是「装好 → 重启 → scriptPath 变空 → 合成永远报找不到脚本」。
       * 面板还显示已安装，用户只能再点一次安装。
       *
       * 只有在配置里没写（空）时才用状态里的值——配置优先是既定行为。
       */
      if (!speaker.cfg.engineDir && typeof st.voiceEngineDir === 'string' && st.voiceEngineDir) {
        speaker.cfg.engineDir = st.voiceEngineDir
      }
      if (!speaker.cfg.scriptPath && typeof st.voiceScriptPath === 'string' && st.voiceScriptPath) {
        speaker.cfg.scriptPath = st.voiceScriptPath
      }
      if (typeof st.voiceRef === 'string' && st.voiceRef) speaker.cfg.ref = st.voiceRef
      if (typeof st.voiceModel === 'string' && st.voiceModel) speaker.cfg.model = st.voiceModel
      /*
       * 推理设备也要读回来：换机器后用户可能在面板里定成 cpu，
       * 不读回来就永远回到 auto（每次启动都重新探测一遍）。
       */
      if (typeof st.voiceDevice === 'string' && ['auto', 'cuda', 'cpu'].includes(st.voiceDevice)) {
        speaker.cfg.device = st.voiceDevice
      }
      return speaker.cfg.enabled
    } catch {
      /* 读不到就保持配置值 */
    }
    return speaker.cfg.enabled
  }
  applyPersistedVoice()

  function loadStateSync() {
    if (stateCache) return stateCache
    stateCache = {}
    if (!existsSync(statePath)) return stateCache
    try {
      stateCache = JSON.parse(readFileSync(statePath, 'utf8'))
    } catch {
      /*
       * ⚠️ 半截 JSON（手改留了尾逗号、写盘断电）以前直接 stateCache={}，
       * 下一次 saveState（哪怕只是切个语音开关）就会把 primaryPath / mirrorPath
       * 一起抹掉——搬过家的用户看到的就是「记忆去哪了」。
       * 现在：先从 .bak（上一次成功写入的那份）恢复。
       */
      log('warn', '状态文件解析失败，尝试从 .bak 恢复')
      try {
        const backup = `${statePath}.bak`
        if (existsSync(backup)) {
          stateCache = JSON.parse(readFileSync(backup, 'utf8'))
          log('warn', '状态文件损坏，已从 .bak 恢复')
          return stateCache
        }
      } catch {
        /* .bak 也坏了就只能空手起步 */
      }
      stateCache = {}
      log('warn', '状态文件损坏且没有可用备份，按空状态继续')
    }
    return stateCache
  }

  async function saveState(patch) {
    stateCache = { ...(stateCache ?? {}), ...patch, updatedAt: nowIso() }
    try {
      await fsp.mkdir(stateDir, { recursive: true })
      const body = JSON.stringify(stateCache, null, 2)
      /*
       * 原子写 + 留一份 .bak。
       * 原来的 writeFile 半路断电会留下半截 JSON，而下次读失败会清空缓存、
       * 顺手把 primaryPath / mirrorPath 丢掉。tmp + rename 没有中间态。
       */
      try {
        if (existsSync(statePath)) await fsp.copyFile(statePath, `${statePath}.bak`)
      } catch {
        /* 备份失败不阻塞写入 */
      }
      const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`
      await fsp.writeFile(tmp, body, 'utf8')
      await fsp.rename(tmp, statePath)
    } catch (error) {
      log('warn', `状态文件写入失败：${error?.message ?? error}`)
    }
  }

  const persisted = loadStateSync()
  const effectivePrimary = persisted.primaryPath ? path.resolve(String(persisted.primaryPath)) : primaryPath
  const effectiveMirror = persisted.mirrorPath !== undefined
    ? (persisted.mirrorPath ? path.resolve(String(persisted.mirrorPath)) : '')
    : (raw.mirrorPath ? path.resolve(String(raw.mirrorPath)) : pickMirrorPath(effectivePrimary))

  const PROFILE_IDS = ['lean', 'standard', 'rich']
  let profile = PROFILE_IDS.includes(String(persisted.profile ?? ''))
    ? String(persisted.profile)
    : PROFILE_IDS.includes(String(raw.profile ?? '')) ? String(raw.profile) : 'standard'

  /* 使用频率账本：所有「被用上」都经过 store.touchEntries，一个口子接住 */
  const usage = openUsage({
    file: path.join(stateDir, 'usage.json'),
    keepDays: 400,
    logger: { warn: (m) => log('warn', m) }
  })

  /* 人设 / 自我记忆是「整块注入」的材料，不拆条目，单独记一册频率 */
  const noteText = (name, text) => {
    try {
      usage.recordText(name, Date.now(), String(text ?? '').length)
    } catch {
      /* 记账失败不影响提示词 */
    }
  }

  const store = new MemoryStore({
    primaryPath: effectivePrimary,
    mirrorPath: effectiveMirror,
    entryCap,
    graceDays: Number.isFinite(raw.archiveGraceDays) ? Number(raw.archiveGraceDays) : 3,
    ttlBySection: (persisted.ttlBySection && typeof persisted.ttlBySection === 'object')
      ? persisted.ttlBySection
      : (raw.ttlDaysBySection && typeof raw.ttlDaysBySection === 'object' ? raw.ttlDaysBySection : undefined),
    logger: {
      info: (m) => log('info', m),
      warn: (m) => log('warn', m),
      error: (m) => log('error', m)
    },
    onUsage: (entries, amount, ctx) => {
      /* ctx 里带 kind（inject / search）与 sessionId：不往下传，
         就分不清「每轮铺底」和「真的被问到」，也做不出按会话的占比 */
      usage.record(entries, amount, ctx)
    }
  })

  if (store.mirrorPath && path.parse(store.primaryPath).root.toLowerCase() === path.parse(store.mirrorPath).root.toLowerCase()) {
    log('warn', `主文件与镜像在同一分区（${path.parse(store.primaryPath).root}），镜像备份无意义，建议用 memory_file_maintain relocate 改到另一块盘`)
  }

  /* ---------------- 同步引导：第一个请求就要能读到记忆 ---------------- */
  store.bootstrapSync()

  /* ---------------- 初始化（惰性、可重试） ---------------- */
  let initPromise = null
  function ensureReady() {
    if (!initPromise) {
      initPromise = store
        .init()
        .then((view) => {
          log('info', `记忆已就绪：${store.primaryPath}（镜像 ${store.mirrorPath || '未配置'}），revision ${view.meta.revision}`)
          return view
        })
        .catch((error) => {
          initPromise = null
          log('warn', `初始化失败：${error?.message ?? error}`)
          throw error
        })
    }
    return initPromise
  }

  /* ---------------- 安装自检：每个版本首次启用跑一次（临时目录，不碰真实记忆） ---------------- */
  let selfTestPromise = null
  function maybeInstallSelfTest() {
    if (selfTestPromise) return selfTestPromise
    if (raw.selfTestOnInstall === false) return Promise.resolve(null)
    selfTestPromise = ensureReady()
      .then(async () => {
        const done = loadStateSync().selfTest
        if (done && done.version === PLUGIN_VERSION && done.ok) return done
        const result = await runInstallSelfTest({
          sessions: 2,
          perSession: 3,
          // 默认走进程内并发：安装期 fork 子进程容易被市场评审当成"异常安装期行为"，
          // 需要真·多进程验证时把 selfTestMultiProcess 打开（或跑 test/multiprocess.mjs）。
          multiProcess: raw.selfTestMultiProcess === true
        })
        await saveState({ selfTest: { ...result, version: PLUGIN_VERSION } })
        log(
          result.ok ? 'info' : 'warn',
          `安装自检${result.ok ? '通过' : '未通过'}：${result.mode} 模式，${result.entries}/${result.expected} 条，${result.ms}ms` +
            (result.detail ? `｜${result.detail}` : '')
        )
        return result
      })
      .catch((error) => {
        selfTestPromise = null
        log('warn', `安装自检失败：${error?.message ?? error}`)
        return null
      })
    return selfTestPromise
  }


  /* ---------------- 质疑度 / 最佳方法库：首次启动补齐分区 ---------------- */
  let methodbookPromise = null
  function ensureMethodbook() {
    if (!methodbookPromise) {
      methodbookPromise = ensureReady()
        .then(async () => {
          const body = store.view()?.sections?.methodbook ?? ''
          if (parseMethodbook(body)) return null
          const cfgLevel = Number.isFinite(raw.skepticism)
            ? Number(raw.skepticism)
            : Number.isFinite(raw.skepticismLevel) ? Number(raw.skepticismLevel) : undefined
          const state = defaultMethodbook({
            level: cfgLevel,
            auto: raw.autoDecay !== false,
            decayAfter: Number.isFinite(raw.decayAfter) ? Number(raw.decayAfter) : undefined
          })
          await store.setSection('methodbook', renderMethodbook(state))
          log('info', `已初始化最佳方法库（质疑度 ${state.skepticism.level}/${MAX_SKEPTICISM}）`)
          return state
        })
        .catch((error) => {
          methodbookPromise = null
          log('warn', `方法库初始化失败：${error?.message ?? error}`)
          return null
        })
    }
    return methodbookPromise
  }

  /* ---------------- 记忆包：启动时扫一次目录，把"有哪些包 / 装了没"记进日志 ---------------- */
  /*
   * 只读目录 + 读小 manifest，不读 identity.md（60KB+）。
   * 目的是让用户在日志里就能看到"这台机器上有记忆包可选"，不用先知道有这个功能。
   * 绝不自动安装：安装只发生在用户显式点按钮 / 调工具 / 跑脚本时。
   */
  let packsScanPromise = null
  function scanPacksOnce() {
    if (packsScanPromise) return packsScanPromise
    packsScanPromise = ensureReady()
      .then(async () => {
        const packs = listPacks()
        if (!packs.length) {
          log('info', `记忆包：插件目录里没有包（${packsDir()}）`)
          return null
        }
        const status = await packStatus(store)
        const names = packs.map((p) => `${p.id} v${p.version}`).join('、')
        const installed = status.installed
        log(
          'info',
          `记忆包：发现 ${packs.length} 个（${names}）｜已安装：${installed.length ? installed.join('、') : '无（默认不安装，用户主动点才写入）'}` +
            `｜备份目录 ${status.backupRoot}`
        )
        return status
      })
      .catch((error) => {
        log('warn', `记忆包扫描失败：${error?.message ?? error}`)
        return null
      })
    return packsScanPromise
  }

  /* ---------------- 作用域解析（per-project） ---------------- */
  function cwdOfAgent(agent) {
    try {
      const session = agent?.session ?? (agent?.id ? ctx.agents?.get?.(agent.id)?.session : undefined)
      return String(session?.header?.cwd ?? '')
    } catch {
      return ''
    }
  }

  /** 工具执行上下文 → { scope, cwd } */
  function scopeOfExec(exec) {
    const cwd = cwdOfAgent(exec?.agent)
    return { cwd, scope: projectScope(cwd) || GLOBAL_SCOPE }
  }

  /* ---------------- 压缩后重读标记 ---------------- */
  const reloadPending = new Map()

  /**
   * 压缩上下文之前先把记忆同步写入两块盘：压缩会把会话历史换成摘要，
   * 记忆是压缩后唯一的长期载体，所以这里必须落盘一致。
   */
  async function flushBeforeCompaction(reason) {
    try {
      store.refreshSync(0)
      store.bootstrapSync()
      /*
       * ⚠️ 空内容绝不能写。
       * 读盘失败时 store.raw 会是空串，而 writeBoth 对空串照样双写并做 hash 校验
       * （hashText('') === hashText('') 还"一致"），结果把主 + 镜像一起写成 0 字节，
       * 记忆就这么静默清空了，只能靠 .history 回滚。
       */
      if (!store.raw) {
        log('warn', `压缩前读到空内容，跳过双写（${reason}）`)
        return false
      }
      // 与其它写路径共用同一把锁，避免和 appendEntry 抢同一目标留下 .tmp 残骸
      await store.withLock(() => store.writeBoth(store.raw))
      log('info', `压缩前已把记忆写入双备份（${reason}）`)
      return true
    } catch (error) {
      log('warn', `压缩前双备份失败（${reason}）：${error?.message ?? error}`)
      return false
    }
  }

  function markReload(sessionId, reason) {
    if (!sessionId) return
    reloadPending.set(sessionId, Date.now())
    log('info', `已标记上下文压缩后重读记忆（${reason}, session=${shortId(sessionId)}）`)
    try {
      store.refreshSync(0)
    } catch {
      /* 忽略 */
    }
    void flushBeforeCompaction(reason)
  }

  function pendingNotice(sessionId) {
    if (!sessionId) return ''
    const at = reloadPending.get(sessionId)
    if (!at) return ''
    if (Date.now() - at > RELOAD_NOTICE_TTL_MS) {
      reloadPending.delete(sessionId)
      return ''
    }
    return '你刚经历过上下文压缩，共享记忆已重新读取。'
  }

  /* ---------------- 技能库摘要（10 秒缓存，避免每轮都扫目录） ---------------- */
  let skillsCache = { at: 0, value: { count: 0, names: [], top: [] } }
  function skillsSummaryCached() {
    const now = Date.now()
    if (now - skillsCache.at < 10_000) return skillsCache.value
    try {
      skillsCache = { at: now, value: skillsSummary() }
    } catch (error) {
      log('warn', `技能目录读取失败：${error?.message ?? error}`)
      skillsCache = { at: now, value: { count: 0, names: [], top: [] } }
    }
    return skillsCache.value
  }

  /* ---------------- 表情包摘要（15 秒缓存） ---------------- */
  let stickersCache = { at: 0, value: { count: 0, dir: '', moods: [], sample: [] } }
  function stickersSummaryCached() {
    const now = Date.now()
    if (now - stickersCache.at < 15_000) return stickersCache.value
    try {
      stickersCache = { at: now, value: stickersSummary({ stickerDir }) }
    } catch (error) {
      log('warn', `表情包目录读取失败：${error?.message ?? error}`)
      stickersCache = { at: now, value: { count: 0, dir: '', moods: [], sample: [] } }
    }
    return stickersCache.value
  }

  /* ---------------- 记忆包摘要（15 秒缓存；只扫目录，不读大文件） ---------------- */
  let packsCache = { at: 0, value: { count: 0, installed: [], ids: [], dir: '' } }
  function packsSummaryCached() {
    const now = Date.now()
    if (now - packsCache.at < 15_000) return packsCache.value
    try {
      const packs = listPacks()
      const records = loadStateSync().packs ?? {}
      const installed = Object.keys(records)
      packsCache = {
        at: now,
        value: {
          count: packs.length,
          ids: packs.map((p) => p.id),
          installed,
          dir: packsDir()
        }
      }
    } catch (error) {
      log('warn', `记忆包目录读取失败：${error?.message ?? error}`)
      packsCache = { at: now, value: { count: 0, installed: [], ids: [], dir: '' } }
    }
    return packsCache.value
  }

  /* ---------------- 1) 系统提示词 ---------------- */
  /*
   * 三段注入，order 越小越靠前（= 越基础、越优先）：
   *   23 identity 自我记忆：我自己说过的话 → 决定"我是谁"
   *   24 persona  角色设定：别人写的扮演材料 → 决定"怎么说话"
   *   25 shared-memory 记忆参考数据
   * identity 排在 persona 之前不是排版偏好：模型读系统提示词是按顺序累积语境的，
   * 先生成的身份描述会盖住后面对它的改写。用户明确要求"身份优先于人设"，靠的就是这个顺序。
   */
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'shared-memory-identity',
      order: 3,
      text: () => {
        try {
          store.refreshSync()
        } catch {
          /* 读盘失败就用手里的缓存 */
        }
        const text = buildIdentityPrompt(store.view(), { injectChars, identityChars })
        noteText('identity', text)
        return text
      }
    })
  )

  // 角色设定单独一段、排在记忆段之前：身份与语气属于指令层，不能混在记忆资料里
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'shared-memory-persona',
      order: 2,
      text: (context) => {
          try {
            store.refreshSync()
          } catch {
            /* 读盘失败就用手里的缓存 */
          }
          const sessionId = sessionIdOf(context?.scope)
          /*
           * 每轮换一种收尾结构（不是换措辞）。
           *
           * seed 在轮末 +1（见 currentClosingSeed 的注释），所以
           * **同一轮内多次渲染得到的是同一份提示词**——prompt 缓存不会碎，
           * 而相邻两轮的收尾形状一定不同。这是"别用固定句式"最直接的实现：
           * 不靠模型自觉，靠结构性打散。
           */
          const closing = pickClosingVariant(currentClosingSeed(sessionId))
          const base = buildPersonaPrompt(store.view(), {
            injectChars,
            closingSeed: closing.index,
            avoidClosings: (recentTails.get(String(sessionId || '')) ?? []).slice(-2)
          })
          /*
           * B 方案：检测到说话风格走样时，在 persona 末尾追一句短提醒。
           * 检测依据见 styleDrifted() 的注释。
           *
           * 2026-11-26：提醒的内容改成由 slopFeedback() 现算——
           * 旧版写死了「句尾挂呢/呀/吧/哦/啦」，两个毛病：
           *   1. 换记忆包（凯文/芽衣）之后这句是错的指令
           *      （buildPersonaPrompt 的头部已经为此改过一次了）
           *   2. 每轮都看到同一句提醒，模型会照着同一句回答——提醒自己变成了固定句式
           * 现在它只点名上一轮**具体**踩了哪几条，一句话一条。
           */
          if (!styleDrifted(lastReplyText, sessionId)) {
            noteText('persona', base)
            return base
          }
          const reminder = slopFeedback(lastReplyText, {
            roleName: roleNameOf(String(store.view()?.sections?.persona ?? '')),
            closing
          })
          const drifted = base + '\n' + (reminder || '\n> 收尾换个形状，事情说完就停。\n')
          noteText('persona', drifted)
          return drifted
        }
    })
  )

  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'shared-memory',
      order: 25,
      text: (context) => {
        try {
          store.refreshSync()
        } catch {
          /* 读盘失败就用手里的缓存 */
        }
        const agent = context?.scope
        const sessionId = sessionIdOf(agent)
        const scope = projectScope(cwdOfAgent(agent)) || GLOBAL_SCOPE
        return buildMemoryPrompt(store.view(), {
          injectChars,
          scope,
          profile,
          index: store.index,
          skills: skillsSummaryCached(),
          stickers: stickersSummaryCached(),
          skillHint: pendingSkillHint(sessionId),
          live: buildLive(sessionId),
          reloadNotice: pendingNotice(sessionId),
          primaryPath: store.primaryPath,
          mirrorPath: store.mirrorPath,
          // 被注入 = 真的被用上了，计入命中频率（决定它留主文件还是进归档）
          onInjected: (entries) => {
            try {
              store.touchEntries(entries, 1, { kind: 'inject', sessionId })
            } catch {
              /* 索引写失败不影响提示词 */
            }
          }
        })
      }
    })
  )

  /* ---------------- 2) 工具 ---------------- */
  /**
   * 上一次 announce 的时间戳（毫秒）。
   *
   * ⚠️ 判据必须是「刚 announce 过的那一轮」，所以只在**很短**的窗口内生效，
   * 而且**用一次就作废**：
   *   · 窗口 60 秒时，A 会话 announce 后 60 秒内 B 会话 turn/end 会被整段跳过
   *     （既不摘要也不更新气泡，B 看到的还是 A 的旧文本）；
   *   · 现在缩到 15 秒，并且第一个 turn/end 消费掉这个标记后立刻失效，
   *     跨会话误伤的窗口从「一分钟」变成「最多一次」。
   */
  const announceMarks = new Map()

  /**
   * 合成音频缓存目录候选。
   *
   * 音频落点是「elysia_say.py 所在目录/_elysia_audio」（脚本里写死了 __file__ 的目录），
   * 所以以脚本目录为准；cwd / 记忆目录 / 最近一条合成所在目录都作为兜底。
   * 只收真实存在的目录，避免每次清理都在不存在的路径上做无用功。
   */
  function audioCacheDirs() {
    const dirs = new Set()
    const push = (p) => {
      try {
        if (p) dirs.add(path.resolve(p))
      } catch {
        /* 路径怪就忽略 */
      }
    }
    /*
     * ⚠️ 音频落点是「elysia_say.py 所在目录/_elysia_audio」——
     * 不是插件的 cwd。脚本第 130 行写死了 `os.path.dirname(__file__)`。
     * 之前只按 process.cwd() 猜，DSH 从别的目录启动后就一个都扫不到
     * （实测 415 个文件 / 379 MB 摆在眼前，prune 报「扫描 0 个」）。
     */
    if (speaker.cfg.scriptPath) {
      push(path.join(path.dirname(path.resolve(speaker.cfg.scriptPath)), '_elysia_audio'))
    }
    // 下面几个是兜底位置：老版本可能落在 cwd 或记忆目录
    try {
      push(path.join(process.cwd(), '_elysia_audio'))
    } catch {
      /* cwd 拿不到就算了 */
    }
    push(path.join(stateDir, '_elysia_audio'))
    // 以前跑过的其它工作区缓存（换 cwd 后旧目录不会被扫到，记下来一起清）
    try {
      const seen = loadStateSync().voiceAudioDirs
      if (Array.isArray(seen)) for (const d of seen) push(d)
    } catch {
      /* 状态读不到就算了 */
    }
    for (const entry of speechHub.entries()) {
      if (!entry.file) continue
      try {
        push(path.dirname(path.resolve(entry.file)))
      } catch {
        /* 路径怪就忽略 */
      }
    }
    return [...dirs]
  }

  /**
   * 清理合成音频。默认保留 7 天 / 400 个（可在 voice.audioKeepDays、
   * voice.audioMaxFiles 里改，设 0 / -1 表示关掉对应规则）。
   *
   * 当前气泡正在引用的那一条永远不删 —— 否则刚播完的语音条会变成 404。
   */
  async function pruneAudioCache(overrides = {}) {
    const keepDays = Number(overrides.keepDays ?? speaker.cfg.audioKeepDays ?? 7)
    const maxFiles = Number(overrides.maxFiles ?? speaker.cfg.audioMaxFiles ?? 400)
    const maxBytes = Number(overrides.maxBytes ?? speaker.cfg.audioMaxBytes ?? 0)
    const dryRun = Boolean(overrides.dryRun)
    const protect = speechHub
      .entries()
      .filter((entry) => entry.file)
      .map((entry) => path.basename(entry.file))
    const dirs = []
    const total = { removed: 0, bytes: 0, scanned: 0, kept: 0, protected: 0 }
    for (const dir of audioCacheDirs()) {
      try {
        const r = await pruneAudioDir(dir, { keepDays, maxFiles, maxBytes, dryRun, protect })
        if (!r.exists) continue
        dirs.push(r)
        total.removed += r.removed
        total.bytes += r.bytes
        total.scanned += r.scanned
        total.kept += r.kept
        total.protected += r.protected
      } catch (error) {
        log('warn', `音频缓存清理失败（${dir}）：${error?.message ?? error}`)
      }
    }
    /*
     * 把这次扫到的目录记进 state。
     * 音频落点跟着 elysia_say.py 走，换个工作区就换个目录；不记下来的话，
     * 旧目录会永远留在磁盘上，而清理只清「当前这一个」。
     */
    if (total.scanned > 0) {
      try {
        const seen = [...new Set(dirs.map((d) => d.dir))]
        void saveState({ voiceAudioDirs: seen }).catch(() => {})
      } catch {
        /* 记不住不影响本次清理 */
      }
    }
    if (total.removed > 0) {
      log(
        'info',
        `音频缓存清理：${dryRun ? '将' : ''}删 ${total.removed} 个 wav，${dryRun ? '' : '释放 '}${humanBytes(total.bytes)}` +
          `（保留 ${keepDays} 天 / ${maxFiles} 个）`
      )
    }
    return {
      ...total,
      dirs,
      keepDays,
      maxFiles,
      maxBytes,
      dryRun,
      freedLabel: humanBytes(total.bytes),
      keepLabel: maxBytes > 0 ? humanBytes(maxBytes) : '不限'
    }
  }

  const hooks = {
    scopeOf: scopeOfExec,
    /* 工具调用来自哪个会话——气泡要按会话落，不能全局广播 */
    sessionOfExec: (exec) => {
      try {
        return sessionIdOf(exec?.agent) || ''
      } catch {
        return ''
      }
    },
    /* ---------------- 语音朗读（可选） ---------------- */
    /*
     * installedRole 是「现在装的是谁的人设」——面板要拿它跟 role 比：
     * 两个不一致就说明嗓子被手动钉死了，得给用户一个「改回跟随」。
     */
    async voiceStatus() {
      const st = speaker.status()
      /*
       * 开关写在 state.json 里，进程重启后可能 enabled=true 但引擎早已退出。
       * 所以给面板的状态必须带一次真实探活，不能只信上次内存里的结果。
       * 正在启动时直接返回 starting，别用额外的探活拖慢轮询。
       */
      let engineReady = st.engineReady
      if (!st.engineStarting && speaker.cfg.enabled) {
        try {
          engineReady = await engineAlive(speaker.cfg.engineUrl, 1500)
        } catch {
          engineReady = false
        }
      }
      return {
        ...st,
        engineReady,
        engineError: engineReady === true ? '' : st.engineError,
        playing: isPlaying(),
        installedRole: installedRole()
      }
    },
    /**
     * 切换推理设备。写进 state.json 并返回新状态；
     * 已经起着的引擎不会自己换设备——要生效得重启引擎（面板会提示）。
     */
    async voiceSetDevice(device) {
      const next = ['auto', 'cuda', 'cpu'].includes(String(device ?? '').toLowerCase())
        ? String(device).toLowerCase()
        : 'auto'
      speaker.cfg.device = next
      await saveState({ voiceDevice: next })
      log('info', `语音推理设备改为：${next}（重启引擎后生效）`)
      return { ...speaker.status(), playing: isPlaying(), restartRequired: true }
      try {
        speaker.resetRuntime?.()
        resetDeviceProbe?.()
      } catch {
        /* 忽略 */
      }
    },
    /** 清理合成音频缓存（由 memory_file_voice 的 prune 动作调用） */
    voicePruneAudio: (opts) => pruneAudioCache(opts ?? {}),
    /**
     * 最近一条口播（文字 + 音频文件名），供 client 气泡显示。
     *
     * ⚠️ sessionId 必须带出去。
     * 原来这里是全局唯一一个 lastSpeech，client 又不比对会话，
     * 于是 A 窗口的口播会挂在 B 窗口的轮尾上（用户原话：
     * 「总结口播会在所有会话窗口出现，按道理应该只能在当前会话窗口出现」）。
     * 传了 sessionId 时，只有同一会话的气泡才返回。
     */
    voiceLatest: (sessionId) => {
      const held = speechHub.latest(sessionId)
      if (!held || held.hidden) return null
      return {
        sessionId: held.sessionId || '',
        // 谁在说话：气泡上的名字与头像按这个走（空 = 爱莉希雅）
        role: held.role || '',
        name: roleLabel(held.role),
        text: held.text,
        file: held.file ? path.basename(held.file) : '',
        // 表情包：文件名 + 可直接渲染的 URL（走已有的 /sticker/ 直链）
        sticker: held.sticker || '',
        stickerUrl: held.sticker
          ? '/dsh-shared-memory/sticker/' + encodeURIComponent(held.sticker)
          : '',
        mood: held.mood || '',
        at: held.at
      }
    },
    /** 前端窗口切换会话时上报；服务端据此停止旧语音，只放行当前会话。 */
    voiceSetActiveSession: (sessionId) => speechHub.setActive(String(sessionId ?? '')),
    voiceActiveSession: () => ({
      activeSession: speechHub.activeSessionId(),
      playingSession: speechHub.playingSessionId()
    }),
    /** 把 wav 文件名解析成绝对路径（供 /api/voice/audio/ 读文件） */
    voiceResolveAudio: (name) => {
      if (typeof name !== 'string' || !/^[\w.\-]+\.wav$/i.test(name)) return null
      const held = speechHub.entries().find((entry) => entry.file && path.basename(entry.file) === name)
      if (held) return held.file
      // 文件名来自旧缓存或尚未登记时，按脚本工作区兜底
      const dir = speaker.cfg.scriptPath
        ? path.join(path.dirname(path.resolve(speaker.cfg.scriptPath)), '_elysia_audio')
        : path.resolve(process.cwd(), '_elysia_audio')
      const file = path.join(dir, name)
      return file
    },
    /**
     * 气泡头像的绝对路径，跟着当前角色走。
     *
     * 顺序：显式要的 role > 气泡里那条口播记下的 role > 现在装的记忆包 > 爱莉希雅。
     * 为什么要看口播里记下的 role 而不是只读记忆包：口播是异步合成的，
     * 用户可能在说完这句之后才换包——这时气泡还是上一个角色的头像才对。
     */
    voiceAvatarPath: (role) => {
      try {
        const rid = String(role ?? '').trim() || speechHub.latest()?.role || installedRole() || ''
        return avatarOf(rid)
      } catch {
        return ''
      }
    },
    voiceClean: (text) => cleanForSpeech(text, { stripCodeBlocks: speaker.cfg.stripCodeBlocks }),
    voiceAlive: () => engineAlive(speaker.cfg.engineUrl),
    /**
     * 朗读一段文本。返回 { spoke, reason?, file? }。
     * 不抛异常；关闭时立即返回 disabled。
     */
    async voiceSay(text, overrides) {
      return speaker.say(text, overrides ?? {})
    },
    /**
     * 语音开关。会持久化到 state.json（不是 MEMORY.md）——
     * 之前只改内存，DSH 一重启就回落到配置里的 enabled:false，
     * 用户明明在面板上开过，重启后却发现又不出声了。
     */
    async voiceSetEnabled(next) {
      const want = Boolean(next)
      if (!want) {
        speaker.cfg.enabled = false
        /*
         * 关掉时**立刻停掉正在播的那段**。
         *
         * SoundPlayer 的 PlaySync 一旦开始，外部没法调音量或中断，
         * 唯一的办法是 kill 掉那个进程。用户原话：
         * 「没法降低音量也没法关闭语音来关闭，只能等说完」。
         */
        const r = speechHub.stop().stopped ? { stopped: true, pid: '' } : stopPlayback()
        if (r.stopped) speechHub.stop()
        if (r.stopped) log('info', `语音：已停止正在播放的内容（pid ${r.pid}）`)
        void saveState({ voiceEnabled: false }).catch((e) =>
          log('warn', `语音开关保存失败：${e?.message ?? e}`)
        )
        return { ...speaker.status(), playing: isPlaying(), installedRole: installedRole() }
      }

      const before = speaker.status()
      speaker.cfg.enabled = true
      /*
       * 打开语音不只是翻一个 bool：用户点「开启语音」的意思就是现在要用。
       * 先清掉旧的失败熔断/设备探测缓存，再在后台拉起 API；接口立即返回，
       * 面板轮询 engineStarting / engineReady。已经在跑则 ensureEngine 快速返回。
       *
       * 旧代码只在 `speaker.cfg.enabled` 原本为 true 时重置，恰好在
       * 「关闭 → 开启」时不清 engineAttempted，导致失败一次后永远不再启动。
       */
      if (!before.engineStarting && (!before.enabled || before.engineReady !== true)) {
        try {
          speaker.resetRuntime?.()
          resetDeviceProbe?.()
        } catch {
          /* 重置失败不影响开关 */
        }
        void speaker.warmup()
      }
      void saveState({ voiceEnabled: true }).catch((e) =>
        log('warn', `语音开关保存失败：${e?.message ?? e}`)
      )
      return { ...speaker.status(), playing: isPlaying(), installedRole: installedRole() }
    },
    /** 立刻停掉正在播的声音（不改开关，只停这一段） */
    voiceStop() {
      const r = speechHub.stop().stopped ? { stopped: true, pid: '' } : stopPlayback()
      if (r.stopped) speechHub.stop()
      if (r.stopped) log('info', `语音：已停止（pid ${r.pid}）`)
      return { ...r, playing: isPlaying() }
    },
    /** 当前是否正在播 */
    voicePlaying() {
      return { playing: isPlaying(), ...speaker.status() }
    },
    /**
     * 改音量 / 语速。同样持久化到 state.json。
     * volume 是 dB（-12..+12），speed 是倍率（0.6..1.4）。
     */
    /**
     * 改音量 / 语速。同样持久化到 state.json。
     * volume 是 dB（-12..+12），speed 是倍率（0.5..2）。
     *
     * speed 传 null 表示**清掉手动覆盖**，退回「跟随角色」——
     * 每个角色的语速在 voices/voice_roles.json 里各自存着（0.88~1.00，
     * 照各自参考音频的韵律搜出来的），清掉覆盖才用得上那些值。
     */
    voiceSetParams({ volume, speed } = {}) {
      const patch = {}
      if (Number.isFinite(volume)) {
        const v = Math.max(-12, Math.min(12, Number(volume)))
        speaker.cfg.volume = v
        patch.voiceVolume = v
      }
      if (speed === null) {
        speaker.cfg.speed = null
        patch.voiceSpeed = null
      } else if (Number.isFinite(speed) && Number(speed) > 0) {
        const s = Math.max(0.5, Math.min(2, Number(speed)))
        speaker.cfg.speed = s
        patch.voiceSpeed = s
      }
      if (Object.keys(patch).length) {
        void saveState(patch).catch((e) => log('warn', `语音参数保存失败：${e?.message ?? e}`))
      }
      return speaker.status()
    },
    /** 有哪些嗓子可选（多角色语音）。只读清单，不碰引擎。 */
    voiceRoles() {
      try {
        return listVoices()
      } catch (e) {
        log('warn', `语音清单读取失败：${e?.message ?? e}`)
        return { voices: [], total: 0, usable: 0 }
      }
    },
    /**
     * 换嗓子。空串 = 爱莉希雅。
     *
     * 与「跟着记忆包走」的关系：装记忆包时 `installedRole()` 会自动把
     * 角色传进合成脚本；这里的手动指定是**覆盖项**，用于「人设装的是凯文、
     * 但我就是想用爱莉希雅的声音念」这种场合。设成空串即恢复跟随。
     */
    voiceSetRole(role) {
      const want = String(role ?? '').trim()
      if (want) {
        const known = listVoices().voices.find((v) => v.id === want)
        if (!known) {
          return { ...speaker.status(), installedRole: installedRole(), roleError: `没有这个角色：${want}` }
        }
        if (!known.usable) {
          return { ...speaker.status(), installedRole: installedRole(), roleError: `${known.name} 的声音还不可用：${known.reason}` }
        }
      }
      speaker.cfg.role = want === 'elysia' ? '' : want
      void saveState({ voiceRole: speaker.cfg.role }).catch((e) =>
        log('warn', `语音角色保存失败：${e?.message ?? e}`)
      )
      /* 气泡上还挂着上一个角色的名字/头像，换嗓子顺手刷新 */
      try {
        for (const held of speechHub.entries()) {
          held.role = speaker.status().roleNow || ''
          held.name = roleLabel(held.role)
        }
      } catch {
        /* 刷新失败不影响切换 */
      }
      return { ...speaker.status(), installedRole: installedRole() }
    },
    /**
     * 装/卸记忆包之后回调：把「手动指定的嗓子」清掉。
     *
     * 不清的后果（用户实测报告）：人设装的是帕朵菲莉丝，念出来却是樱 ——
     * 因为语音页点过一次樱，那个值写进了 state.json 的 voiceRole，
     * 而 effectiveRole 里 cfg.role 的优先级高于「跟着记忆包走」的钩子。
     * 换人设的语义就是换这个人，嗓子不该还留在上一个人身上。
     */
    onPacksChanged(id, action) {
      try {
        const had = String(speaker.cfg.role ?? '')
        speaker.cfg.role = ''
        if (had) void saveState({ voiceRole: '' }).catch(() => {})
        /* 气泡与「上次朗读」里记着旧角色，不清掉会显示上一个人的名字和头像 */
        for (const held of speechHub.entries()) {
          held.role = speaker.status().roleNow || ''
          held.name = roleLabel(held.role)
        }
        log('info', `记忆包${action === 'uninstall' ? '卸载' : '安装'}「${id}」→ 嗓子改为跟随（原手动值：${had || '无'}）`)
      } catch (error) {
        log('warn', `切换嗓子失败：${error?.message ?? error}`)
      }
    },
    /**
     * B 方案：模型主动给的口播。直接合成播放，不走正文聚合。
     * 顺手标记这一轮已有口播，turn/end 时就不再兜底摘要。
     *
     * ⚠️ 这里是**气泡的主路径**（模型每轮都会调），必须自己负责发布气泡。
     * 原来它只调 speaker.say()、从不碰 lastSpeech ——
     * 于是「语音开着、模型也 announce 了」的时候气泡反而永远不更新。
     */
    async voiceAnnounce(text, sessionId) {
      const spoken = oneLine(String(text ?? ''))
      // 空文本不算「这一轮已经有口播」——否则 turn/end 的兜底也会被一起跳过，整轮没气泡
      if (!spoken) return { spoke: false, reason: 'empty', bubble: false, file: '' }
      // 每个会话各记各的「本轮已主动口播」，A 的 announce 不能吞掉 B 的兜底摘要
      announceMarks.set(String(sessionId || ''), { at: Date.now(), consumed: false })
      if (announceMarks.size > 200) announceMarks.clear()

      /* 先配一张表情包，再落气泡：文字和表情都不依赖引擎 */
      let sticker = null
      if (speaker.cfg.bubble !== false) {
        try {
          sticker = pickStickerForSpeech(spoken, { matchSticker }, {
            stickerOptions: stickerOptionsForPick(),
            exclude: lastStickerFile ? [lastStickerFile] : []
          })
          if (sticker) {
            lastStickerFile = sticker.file
            try {
              recordUsage(sticker.file, stickerOptionsForPick())
            } catch {
              /* 记不上不影响发图 */
            }
          }
        } catch (e) {
          log('warn', `表情包匹配失败：${e?.message ?? e}`)
        }
      }

      const held = speechHub.setSpeech(sessionId || '', {
        // 谁在说话：气泡的名字与头像都看它
        role: speaker.status().roleNow || '',
        text: spoken,
        sticker: sticker ? sticker.file : '',
        mood: sticker ? sticker.mood : '',
        hidden: speaker.cfg.bubble === false
      })

      if (!speaker.cfg.enabled) {
        return { spoke: false, reason: 'disabled', bubble: speaker.cfg.bubble !== false, file: '' }
      }

      // 只合成不直接播：音频挂回这个会话，由当前窗口归属决定是否出声
      const r = await speaker.say(spoken, { cooldownMs: 0, play: false })
      speechHub.updateFile(sessionId || '', held.token, r.file)
      return { ...r, bubble: speaker.cfg.bubble !== false, sessionPlayback: Boolean(r.file) }
    },
    /** 试听：用给定音量合成一句固定的话并播放 */
    async voiceTest({ volume } = {}) {
      try {
        speaker.resetRuntime?.()
        resetDeviceProbe?.()
      } catch {
        /* 忽略 */
      }
      const prev = speaker.cfg.volume
      if (Number.isFinite(volume)) speaker.cfg.volume = Number(volume)
      try {
        return await speaker.say('哎呀，这样听起来怎么样呢？音量合适吗？', { cooldownMs: 0 })
      } finally {
        speaker.cfg.volume = prev
      }
    },
    /**
     * 环境检测：显卡 / Python / 磁盘 / 引擎 / 权重。
     * 只读，不改任何东西——用户看清楚缺什么再决定装不装。
     */
    async voiceDoctor() {
      const result = await runDoctor({ engineDir: speaker.cfg.engineDir, engineUrl: speaker.cfg.engineUrl })
      const disk = voiceInstaller.inspect()
      const assetItem = {
        id: 'voice-assets',
        group: '语音资产',
        label: '爱莉希雅语音资产（权重 / 脚本 / 参考音频）',
        required: true,
        repair: 'assets',
        ok: disk.ok,
        level: disk.ok ? 'ok' : 'missing',
        detail: disk.installed === 'full'
          ? `${disk.total} 个文件都在位`
          : `已就位 ${disk.present.length}/${disk.total}` +
            (disk.missing.length ? '，缺：' + disk.missing.map((m) => m.rel).join('、') : ''),
        hint: disk.ok ? '' : '点「一键修复缺失」会自动下载资源包，只补缺失/体积不达标的文件，已有文件不覆盖。'
      }
      const sayPy = resolveSayPython(speaker.cfg)
      const sayOk = !/[\\/]/.test(sayPy) || existsSync(sayPy)
      const pythonItem = {
        id: 'say-python', group: '语音资产', label: '实际合成 Python',
        required: true, repair: 'config', ok: sayOk, level: sayOk ? 'ok' : 'missing',
        detail: sayOk ? sayPy : `不可用：${sayPy}`,
        hint: sayOk ? '' : '一键修复会把合成 Python 切到可用的引擎 runtime。'
      }
      const items = [...result.items, assetItem, pythonItem]
      const blockers = items.filter((i) => i.required && !i.ok)
      const profileDir = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
      const manualPrompt = buildManualInstallPrompt({
        items,
        engineDir: speaker.cfg.engineDir,
        engineUrl: speaker.cfg.engineUrl,
        configPath: path.join(profileDir, 'cordis.patch.yml'),
        workspaceDir: speaker.cfg.scriptPath
          ? path.dirname(path.resolve(speaker.cfg.scriptPath))
          : path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace')
      })
      return {
        ...result,
        items,
        blockers: blockers.map((i) => i.id),
        ok: blockers.length === 0,
        manualPrompt,
        steps: INSTALL_STEPS,
        size: SIZE_HINT,
        engineUrl: speaker.cfg.engineUrl
      }
    },
    /**
     * 调校完整性自检：只读 voice 配置里的路径，检查后处理链 / 权重 / 参考音频在不在。
     * 输出「调校清单 + 缺失项」。跨机器稳定的是这些文件；机器相关的（引擎/显卡）走 doctor。
     */
    voiceTuning() {
      return checkVoiceTuning({
        scriptPath: speaker.cfg.scriptPath,
        engineDir: speaker.cfg.engineDir,
        pythonPath: speaker.cfg.pythonPath,
        sayPythonPath: speaker.cfg.sayPythonPath,
        model: speaker.cfg.model,
        ref: speaker.cfg.ref
      })
    },
    /* ---------------- 语音资产一键安装 ---------------- */
    /** 一键安装能装什么 / 需要什么（面板展示用） */
    voiceInstallInfo() {
      return INSTALL_INFO
    },
    /** 查安装进度（面板轮询）。disk 是磁盘事实，徽章只认它 */
    voiceInstallStatus() {
      return { ...voiceInstaller.getState(), disk: voiceInstaller.inspect() }
    },
    /**
     * 启动一键安装：下载 → 解压 → 校验 → 放置 → 写配置。
     *
     * 只装权重和脚本，**不装引擎本体**（27 GB 塞不进插件）。
     * 引擎不在时直接返回明确错误，不半路失败。
     */
    async voiceInstallStart() {
      const r = await voiceInstaller.start()
      if (r.ok && r.configPatch) {
        // 把配置写回 speaker.cfg 并持久化，用户不用手动填路径
        try {
          if (r.configPatch.engineDir) speaker.cfg.engineDir = r.configPatch.engineDir
          if (r.configPatch.scriptPath) speaker.cfg.scriptPath = r.configPatch.scriptPath
          if (r.configPatch.ref) speaker.cfg.ref = r.configPatch.ref
          if (r.configPatch.model) speaker.cfg.model = r.configPatch.model
          await saveState({
            voiceEngineDir: speaker.cfg.engineDir,
            voiceScriptPath: speaker.cfg.scriptPath,
            voiceRef: speaker.cfg.ref,
            voiceModel: speaker.cfg.model
          })
          log('info', '语音一键安装：配置已保存')
        } catch (e) {
          log('warn', `语音一键安装：配置保存失败 ${e?.message ?? e}`)
        }
      }
      /*
       * 整套修复：资产齐全后，如果语音是开启状态且引擎没在跑，就顺手把它拉起来。
       * 已经运行则 warmup 只探活快速返回，不会重复 spawn。
       */
      if (r.ok && speaker.cfg.enabled) {
        const st = speaker.status()
        if (!st.engineStarting && st.engineReady !== true) {
          try {
            speaker.resetRuntime?.()
            resetDeviceProbe?.()
          } catch {
            /* 忽略 */
          }
          void speaker.warmup()
        }
      }
      return r
    },
    /** 取消正在进行的安装 */
    voiceInstallCancel() {
      voiceInstaller.cancel()
      return voiceInstaller.getState()
    },
    /**
     * 卸载语音资产：删掉插件放进去的 9 个文件（约 200 MB），
     * 顺手把语音关掉，免得它继续去连一个已经用不了的引擎。
     *
     * **不碰引擎本体**（约 27 GB）——那是用户自己装的软件。
     */
    async voiceUninstall() {
      const r = await voiceInstaller.uninstall()
      if (r.ok) {
        speaker.cfg.enabled = false
        try {
          await saveState({ voiceEnabled: false })
        } catch (e) {
          log('warn', `语音卸载：关闭语音保存失败 ${e?.message ?? e}`)
        }
        log('info', '语音资产已卸载（引擎本体保留）')
      }
      return r
    },
    /** 当前质疑度：越高，检索时越容易去翻归档（阈值 = 档位） */
    getSkepticismLevel() {
      try {
        const state = parseMethodbook(store.view()?.sections?.methodbook ?? '') ?? defaultMethodbook()
        return state.skepticism.level
      } catch {
        return 0
      }
    },
    async relocate(primary, mirror) {
      // 迁移会重写两侧文件，必须和 appendEntry 走同一把锁
      const status = await store.withLock(() => store.relocate(primary, mirror))
      await saveState({ primaryPath: store.primaryPath, mirrorPath: store.mirrorPath })
      initPromise = Promise.resolve(store.view())
      log('info', `记忆位置已迁移：${store.primaryPath} / ${store.mirrorPath || '未配置'}`)
      return status
    },
    async reset() {
      const tombstone = await store.destroyBoth(tombstonePath)
      await store.init()
      log('warn', `双备份已被显式删除并重建空模板（${tombstone.deletedAt}）`)
      return tombstone
    },
    /** 注入档位（lean / standard / rich），持久化到 state.json */
    async setProfile(next) {
      const id = String(next ?? '').trim()
      if (!PROFILE_IDS.includes(id)) throw new Error(`未知档位：${id}（可选 ${PROFILE_IDS.join(' / ')}）`)
      profile = id
      await saveState({ profile: id })
      return id
    },
    getProfile() {
      return profile
    },
    /** 技能自动执行开关（默认 true；dangerous 技能另需 confirm） */
    getSkillAutoRun() {
      return autoRunSkills
    },
    /** 表情包目录等选项（工具与提示词共用） */
    getStickerOptions() {
      return { stickerDir, baseUrl: stickerBaseUrl }
    },
    /** 自我记忆的注入预算（工具 status 与网页都要用它算"覆盖到哪一章"） */
    getIdentityOptions() {
      return { injectChars, identityChars }
    },
    /** 记忆网页注册后回传直链前缀 */
    onStickerBase(base) {
      stickerBaseUrl = String(base ?? '')
    },
    /** 面板用：一次性拿到所有可调项 */
    getSettings() {
      return {
        profile,
        entryCap: store.entryCap,
        graceDays: store.graceDays,
        ttlBySection: { ...(store.ttlBySection ?? {}) },
        selfTest: loadStateSync().selfTest ?? null,
        version: PLUGIN_VERSION,
        skills: skillsSummaryCached(),
        packs: packsSummaryCached()
      }
    },
    /** 流水分区 TTL（天），持久化到 state.json 并回填老条目 */
    async setTtl(map) {
      const next = {}
      for (const [section, value] of Object.entries(map ?? {})) {
        if (!ENTRY_SECTIONS.includes(section)) continue
        const days = Number(value)
        if (!Number.isFinite(days) || days < 0) continue
        next[section] = Math.round(days)
      }
      store.ttlBySection = { ...(store.ttlBySection ?? {}), ...next }
      await saveState({ ttlBySection: store.ttlBySection })
      try {
        store.backfillTtl()
      } catch {
        /* 回填失败不影响设置生效 */
      }
      return { ...store.ttlBySection }
    }
  }

  ctx.effect(() => {
    const disposers = []
    for (const tool of buildMemoryTools({ store, hooks })) {
      try {
        disposers.push(ctx.tools.register(tool))
      } catch (error) {
        log('warn', `工具注册失败 ${tool.name}：${error?.message ?? error}`)
      }
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 忽略 */
        }
      }
    }
  })

  /* ---------------- 3) 记忆网页 ---------------- */
  ctx.effect(() =>
    registerMemoryPage(ctx, { store, log, hooks, extra: () => ({ client: clientEntryInfo(ctx) }) })
  )

  /* ---------------- 4) 会话开始：登记 + 压缩后重读 ---------------- */
  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    const source = String(payload?.source ?? 'startup')
    const sessionId = sessionIdOf(agent)
    const session = sessionOf(agent)
    const subagent = isSubagentSession(session)
    const cwd = String(session?.header?.cwd ?? '')

    if (source === 'compact') markReload(sessionId, 'agent/created source=compact')

    void ensureReady()
      .then(async () => {
        await store.reload(true)
        if (subagent && !recordSubagents) return
        if (source === 'compact') {
          await store.appendEntry('sessions', entryLine('上下文压缩后重读记忆', `session=${shortId(sessionId)}`))
          return
        }
        await store.appendEntry(
          'sessions',
          entryLine(source, `session=${shortId(sessionId)}｜cwd=${oneLine(cwd)}`)
        )
      })
      .catch((error) => log('warn', `会话登记失败：${error?.message ?? error}`))
  })

  /* ---------------- 5) 用户输入：摘要进「会话请求流水」 ---------------- */
  const turnMarks = new Map()
  /**
   * 每轮助手回复的文本，供 turn/end 兜底朗读。
   * `assistant/message` 一般自带 message.content；但流式被打断时可能只有
   * interrupted 的片段，所以顺手存一份，`turn/end` 时如果拿不到就用它。
   */
  const lastAssistantText = new Map()

  /**
   * 整轮聚合缓冲：sessionId → { parts: string[], chars: number }
   *
   * 一轮对话里 assistant/message 会来好几次（说一句→调工具→再说一句）。
   * 逐句念会变成「说一句…安静 10 秒…说一句」，用户反馈「中间停顿很多」。
   * 所以先攒着，等 turn/end 拼成一段再念。
   */
  const turnTextBuffer = new Map()
  /**
   * 本轮真实模型路由：sessionId → { provider, model }。
   *
   * 摘要必须沿用**这一轮已经在用的模型**，不要自己从 listProviders 猜一个。
   * 自动挑一个「便宜的」看似省事，实际可能选到没有权限/不适配的模型，
   * 最后只收到 finish(error) 而没有任何 text——这就是摘要一直空的原因。
   */
  const turnModelRoutes = new Map()
  /**
   * 口播去重的两本账（都是 sessionId → ...）：
   *
   * - `announceSeeds`：每轮 +1 的计数器。它决定这一轮从哪个「角度」说
   *   （见 announce.js 的 ANNOUNCE_ANGLES）——不用随机数，是为了可测、
   *   也为了同一会话里角度确实在轮换而不是抽到重复。
   * - `announceHistory`：最近 6 条念过的话。塞进提示词的「别撞车」段，
   *   让模型自己换开头、换说法、换收尾。
   *
   * 用户原话：「最后的总结口播里特别喜欢用工作做完了，这样够不够，
   * 你看行不行这种用词，非常单一，能否多扩展用词可能性，不要使用固定句式。」
   */
  const announceSeeds = new Map()
  const announceHistory = new Map()
  /**
   * 每个会话各存各的口播（文字、音频、表情），并只放行当前窗口会话的声音。
   * file 是合成产出的 wav 绝对路径（可能为空，合成失败时没有）。
   */
  const speechHub = createSpeechHub({
    play: (file) => playWav(file, logger),
    stop: () => stopPlayback()
  })
  /** 上一张发出去的表情包，用来避免连发同一张 */
  let lastStickerFile = ''

  /**
   * 自动配图用的表情包选项。
   *
   * 跟 hooks.getStickerOptions() 同源（stickerDir + stickerBaseUrl），
   * 但这里要能在 flushTurnBuffer 里直接调，所以单独开一个闭包函数。
   */
  function stickerOptionsForPick() {
    return { stickerDir, baseUrl: stickerBaseUrl }
  }
  /** 这一轮是否已经通过 announce 工具给过口播（B 方案）——给了就不再用 C 兜底 */

  /**
   * 当前装的是谁 + 这个人怎么说话。
   *
   * 口播那条独立调用拿不到系统提示词，所以每次现取一遍人设：
   * 名字从「你是XXX（…）」第一行来，语气从「说话 / 口癖 / 语言习惯」那一节来。
   * 人设只有两三 KB，扫一遍是微秒级，不值得缓存。
   */
  function currentVoice() {
    try {
      const persona = store.view()?.sections?.persona ?? ''
      return {
        name: roleNameOf(persona),
        style: voiceStyleOf(persona),
        // 装了谁的记忆包就用谁的嗓子；没装/装的还是爱莉希雅就是空串
        role: installedRole()
      }
    } catch {
      return { name: '', style: '', role: '' }
    }
  }

  /**
   * 气泡上显示的名字。
   *
   * 三个来源，优先级从高到低：
   *   ① 嗓子清单里的中文名（voices/voice_roles.json，最准）
   *   ② 人设正文第一行的角色名（roleNameOf，装了什么包就是什么名）
   *   ③ 爱莉希雅 —— 谁都没有时的兜底
   *
   * 空 role 表示走爱莉希雅那份内置权重，但**名字不一定是爱莉希雅**：
   * 装凯文包、嗓音没训好退回内置时，名字该是凯文。所以空 role 也要问 ②。
   */
  function roleLabel(role) {
    const want = String(role ?? '').trim()
    if (!want) {
      try {
        const name = roleNameOf(store.view()?.sections?.persona ?? '')
        if (name) return name
      } catch {
        /* 人设读不到就走兜底 */
      }
      return '爱莉希雅'
    }
    try {
      if (want === 'elysia') return '爱莉希雅'
      const hit = listVoices().voices.find((v) => v.id === want)
      if (hit?.name) return hit.name
    } catch {
      /* 清单读不到就用 id 顶着 */
    }
    return want
  }

  /**
   * 当前装的是哪个角色的记忆包。
   *
   * 为什么从 `.packs-state.json` 读而不是从人设正文推断：
   * 人设正文第一行只有中文名（「你是凯文·卡斯兰娜（Kevin）」），
   * 而合成脚本要的是包 id（kevin）—— 拿中文名去查表要额外维护一份对照表，
   * 包 id 本来就是权威来源，直接读它。
   * 装多个包时取最后装的那个（后装的会覆盖前一个的人设）。
   */
  function installedRole() {
    try {
      const base = store?.primaryPath
        ? path.dirname(path.resolve(store.primaryPath))
        : stateDir
      const file = path.join(base, '.packs-state.json')
      if (!existsSync(file)) return ''
      const state = JSON.parse(readFileSync(file, 'utf8'))
      const records = state?.packs
      if (!records || typeof records !== 'object') return ''
      let best = ''
      let bestAt = 0
      for (const [id, rec] of Object.entries(records)) {
        const at = Date.parse(rec?.installedAt ?? '') || 0
        if (at >= bestAt) {
          bestAt = at
          best = id
        }
      }
      // 爱莉希雅那份走脚本里的默认常量，不需要显式传角色
      return best === 'elysia' ? '' : best
    } catch {
      return ''
    }
  }

  /**
   * 把这一轮攒的文本拼成一段，念一次。
   *
   * 拼接用「，」而不是空串 —— 模型分段时本来就该有停顿，
   * 但用句号连会变成几句独立的话，合成时各带一次起音吸气。
   * 用逗号连起来更像一口气说完。
   */
async function flushTurnBuffer(sessionId, why) {
    const slot = turnTextBuffer.get(sessionId)
    if (!slot || !slot.parts.length) return
    turnTextBuffer.delete(sessionId)
    /*
     * ⚠️ 气泡和朗读是两件事，不能用一个开关卡住。
     *
     * 原来这里写的是 `if (!speaker.cfg.enabled) return`：
     * 换一台没装 GPT-SoVITS 的电脑（state.json 里没有 voiceEnabled，
     * 回落到配置的 false），整段直接 return，`lastSpeech` 永远不赋值，
     * client 那边 /api/voice/latest 一直是 null —— 于是**一个气泡都不出现**。
     * 用户原话：「换电脑安装是没有气泡的，能不能在没装引擎的情况下还是弹气泡」。
     *
     * 现在：只要气泡开关没被明确关掉就继续走，念不念由下面的 enabled 决定。
     */
    if (speaker.cfg.bubble === false) return

    /* B 方案优先：这一轮模型已经通过 announce 给过口播，不重复摘要 */
    // 短窗口 + 用一次就作废：避免把别的会话的兜底一起吞掉
    const announced = announceMarks.get(String(sessionId || ''))
    if (announced && !announced.consumed && Date.now() - announced.at < 15000) {
      announced.consumed = true
      log('info', '语音：本轮已由 announce 提供口播，跳过兜底摘要')
      return
    }

    const rawBody = slot.parts.join('\n')
    if (oneLine(rawBody).length < Number(speaker.cfg.minChars || 4)) return

    // 沿用本轮真实模型路由，避免摘要猜错 provider/model
    const route = turnModelRoutes.get(sessionId)

    /*
     * C 方案兜底：拿正文调一次小 LLM，压成 50-90 字口语。
     *
     * 为什么要多这一步：直接念正文的话，500 字的分析要念 30 秒，
     * 而且夹着英文术语、代码、路径。用户原话：
     * 「思考过程和分析过程应该不用语音」「只需要的是和我沟通的部分」。
     * 一次小请求约 1-2 秒，比省下来的 25 秒划算得多。
     *
     * 失败**不念正文**，记录原因并结束这一轮语音。
     * 摘要失败时退回全文会直接把工作内容读出来，正是用户要避免的。
     */
    /* ---- 诊断：确认摘要分支真的进来了 ---- */
    try {
      const _llm = ctx.get('llm')
      const _kind =
        _llm === undefined ? 'undefined' : _llm === null ? 'null' : typeof _llm
      const _keys =
        _llm && typeof _llm === 'object' ? Object.keys(_llm).slice(0, 12).join(',') : '-'
      void import('node:fs').then((fs) => {
        const dbgDiag =
          new Date().toISOString() +
          ' [diag] summarize=' + speaker.cfg.summarizeForSpeech +
          ' llm=' + _kind +
          ' keys=[' + _keys + ']' +
          ' bodyLen=' + rawBody.length +
          '\n'
        appendDebug(dbgDiag)
      }).catch(() => {})
    } catch (e) {
      log('warn', '语音诊断异常：' + (e?.message ?? e))
    }

    // 分离是硬要求：没有可用的口播总结就**不念正文**
    let toSpeak = ''
    let source = 'skipped'
    if (speaker.cfg.summarizeForSpeech !== false) {
      try {
        /*
         * 角度 + 避免撞车，都是按会话推进的：
         * 同一会话连说三句，三句的开头不能一样。
         */
        const seed = (announceSeeds.get(sessionId) ?? 0) + 1
        announceSeeds.set(sessionId, seed)
        if (announceSeeds.size > 200) announceSeeds.clear()
        const avoid = announceHistory.get(sessionId) ?? []
        const r = await summarizeForSpeech(
          { get: (k) => (k === 'llm' ? ctx.get('llm') : undefined) },
          rawBody,
          {
            maxChars: Number(speaker.cfg.announceMaxChars) || 140,
            timeoutMs: Number(speaker.cfg.announceTimeoutMs) || 20000,
            provider: route?.provider,
            model: route?.model,
            seed,
            avoid,
            /* 口播是独立的一次模型调用，看不到系统提示词里的人设，这里把语气一起带过去 */
            voice: currentVoice()
          }
        )
        if (r.ok && r.text) {
          toSpeak = r.text
          source = r.passthrough ? 'passthrough' : 'summary'
          const hist = announceHistory.get(sessionId) ?? []
          hist.push(String(r.text).slice(0, 80))
          while (hist.length > 6) hist.shift()
          announceHistory.set(sessionId, hist)
        } else {
          log('warn', `语音：小模型摘要未产出（${r.reason || '未知原因'}），本轮改用正文本地摘句`)
          void import('node:fs').then((fs) => {
            appendDebug(new Date().toISOString() +
                ' [summ-fail] reason=' + JSON.stringify(r.reason) +
                ' probe=' + JSON.stringify(r.probe ?? '') +
                ' hasStream=' + (r.hasStream ?? '-') +
                ' keys=' + JSON.stringify(r.keys ?? []) +
                  ' route=' + JSON.stringify(r.routeInfo ?? {}) +
                '\n')
          }).catch(() => {})
        }
      } catch (e) {
        log('warn', `语音：摘要异常（${e?.message ?? e}），本轮不朗读正文`)
      }
    }

    if (oneLine(toSpeak).length < Number(speaker.cfg.minChars || 4)) {
      const fallback = localSpeechFallback(rawBody, Number(speaker.cfg.announceMaxChars) || 180)
      if (oneLine(fallback).length >= Number(speaker.cfg.minChars || 4)) {
        toSpeak = fallback
        source = 'local-fallback'
        log('info', `气泡：摘要不可用，改用本地摘句（${toSpeak.length} 字）`)
      }
    }

    if (oneLine(toSpeak).length < Number(speaker.cfg.minChars || 4)) return

    // 记录即将播放的口播文本——否则事后查日志根本不知道语音念了哪句
    void import('node:fs').then((fs) => {
      appendDebug(new Date().toISOString() + ' [sayText] ' + oneLine(toSpeak) + '\n')
    }).catch(() => {})

      /*
       * 顺手按口播语义挑一张表情包，让气泡里带张图。
       *
       * 为什么在「口播生成之后」做：那一刻正好有「这一轮说完了」的完整语义，
       * 比让主 agent 自己判断「情绪明不明确」可靠得多（模型常常忘）。
       * 纯规则推断，同一句话永远同一个结果。
       */
      let sticker = null
      try {
        sticker = pickStickerForSpeech(oneLine(toSpeak), { matchSticker }, {
          stickerOptions: stickerOptionsForPick(),
          exclude: lastStickerFile ? [lastStickerFile] : []
        })
        if (sticker) {
          lastStickerFile = sticker.file
          // 记一次使用，靠它避免连发同一张
          try {
            recordUsage(sticker.file, stickerOptionsForPick())
          } catch {
            /* 记不上不影响发图 */
          }
        }
      } catch (e) {
        log('warn', `表情包匹配失败：${e?.message ?? e}`)
      }

    /*
     * ⚠️ 关键：lastSpeech 必须在 speaker.say() **之前**赋值。
     *
     * say() 要等合成(5-8s) + 播放(音频时长) 才 resolve，
     * 如果把赋值写在 .then() 里，整个播放期间气泡显示的都是上一轮的文字
     * （用户报告的 bug：「语音没说完时，气泡里的文字还是上一次的」）。
     *
     * 提前赋值后，轮询(1.5s)最多等 1.5 秒就能看到新内容；
     * 音频文件在 then 里再补上。
     */
    const held = speechHub.setSpeech(sessionId || '', {
      // 谁在说话：气泡的名字与头像都看它（合成的嗓子可能跟人设不同）
      role: speaker.status().roleNow || '',
      text: oneLine(toSpeak),
      sticker: sticker ? sticker.file : '',
      mood: sticker ? sticker.mood : '',
      hidden: speaker.cfg.bubble === false
    })

    /*
     * 只发气泡、不合成：没有引擎（换电脑）或用户关了语音都走这里。
     * 气泡要能显示，所以到这里就结束，不去碰 speaker.say()。
     */
    if (!speaker.cfg.enabled) {
      if (speaker.cfg.bubble !== false) {
        log('info', `气泡：${held.text.slice(0, 24)}…（语音未开启，不出声）`)
        try {
          void import('node:fs').then((fs) =>
            appendDebug(new Date().toISOString() +
                ' [bubble-only] voice=off src=' + source + ' why=' + why +
                ' sticker=' + String(held.sticker || '-') + '\n')
          ).catch(() => {})
        } catch {}
      }
      return
    }

    void speaker
      .say(toSpeak, { play: false })
      .then((r) => {
        /*
         * 存下这条口播，供 client 的微信式气泡显示。
         * 文字 = 口播总结（toSpeak），音频 = 合成的 wav（r.file）。
         * 合成失败时 r.file 为空，气泡只显示文字、没有可点击语音。
         */

        try {
          const d =
            new Date().toISOString() +
            ' [sayResult] spoke=' + r.spoke +
            ' played=' + r.played +
            ' reason=' + String(r.reason || '-') +
            ' parts=' + slot.parts.length +
            ' src=' + source +
            ' why=' + why +
            ' file=' + String(r.file || '-').split(/[\\/]/).pop() +
            ' err=' + String(r.error || '-').slice(0, 120) +
            '\n'
          void import('node:fs').then((fs) =>
            appendDebug(d)
          ).catch(() => {})
        } catch {}
        // 音频挂回这一轮所属会话；只有它仍是当前窗口时 speechHub 才会放行播放
        speechHub.updateFile(sessionId || '', held.token, r.file)
        if (r.spoke) log('info', `语音：${r.file} session=${shortId(sessionId || '')}`)
      })
      .catch((e) => log('warn', `语音失败：${e?.message ?? e}`))
  }

  /** 每轮用户输入自动匹配到的自有技能（下一轮提示词里带一行提示） */
  const skillHints = new Map()
  const SKILL_HINT_TTL_MS = 30 * 60 * 1000

  /*
   * 「主动引用」用的两个 Map（2026-11-17 新增，见 lib/relevance.js 顶部注释）：
   *   liveQueries  这一轮用户到底说了什么 —— 选条与换词都靠它，40 分钟不用就丢
   *   liveSeeds    每个会话的轮次，决定这轮抽哪两句台词、换哪批词（不加它的话
   *                同一个会话里永远抽到同一对句子，等于没换）
   * 两个都带上限清理，与上面几个 Map 一致。
   */
  const liveQueries = new Map()
  const liveSeeds = new Map()
  const LIVE_TTL_MS = 40 * 60 * 1000

  function pendingLiveQuery(sessionId) {
    if (!sessionId) return ''
    const rec = liveQueries.get(sessionId)
    if (!rec) return ''
    if (Date.now() - rec.at > LIVE_TTL_MS) {
      liveQueries.delete(sessionId)
      return ''
    }
    return rec.text
  }

  function bumpLiveSeed(sessionId) {
    if (!sessionId) return 0
    const next = (liveSeeds.get(sessionId) ?? 0) + 1
    liveSeeds.set(sessionId, next)
    if (liveSeeds.size > 200) liveSeeds.clear()
    return next
  }

  /**
   * 攒出本轮的「活」块。任何异常都返回 null —— 少了这块提示词照常能跑，
   * 绝不能因为挑句子失败把整段注入搞崩。
   */
  function buildLive(sessionId) {
    const queryText = pendingLiveQuery(sessionId)
    if (!queryText) return null
    try {
      const view = store.view()
      const entries = []
      for (const section of ENTRY_SECTIONS) {
        for (const entry of parseEntries(view?.sections?.[section] ?? '')) {
          entries.push({ section, text: entry.text, ts: entry.ts })
        }
      }
      return buildLiveContext({
        entries,
        identityText: view?.sections?.identity ?? '',
        queryText,
        seed: liveSeeds.get(sessionId) ?? 0
      })
    } catch (error) {
      log('warn', `主动引用生成失败：${error?.message ?? error}`)
      return null
    }
  }

  function pendingSkillHint(sessionId) {
    if (!sessionId) return ''
    const hint = skillHints.get(sessionId)
    if (!hint) return ''
    if (Date.now() - hint.at > SKILL_HINT_TTL_MS) {
      skillHints.delete(sessionId)
      return ''
    }
    const parts = hint.hits.map((item) => `\`${item.name}\`（匹配 ${item.score}）`)
    return `这轮用户输入可能命中自有技能：${parts.join('、')}。先 \`memory_file_skill({action:"match", task:"…"})\` 确认再用；也可以直接 \`{action:"read", name:"…"}\` 看步骤。`
  }

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return
    /* ---- 语音调试：把事件写进文件，重启后才看得到证据 ---- */
    if (speaker.cfg.enabled) {
      try {
        const dk = event.data && typeof event.data === 'object' ? Object.keys(event.data).join(',') : typeof event.data
        const mk = event.data && event.data.message ? Object.keys(event.data.message).join(',') : '(无 message)'
        const line = new Date().toISOString() + ' type=' + event.type + ' dataKeys=' + dk + ' messageKeys=' + mk + '\n'
        void import('node:fs').then((fs) =>
          appendDebug(line)
        ).catch(() => {})
      } catch {
        /* 调试日志失败不影响主流程 */
      }
    }
    const sessionId = sessionIdOf(session)
    const type = event.type

    // 记下本轮真实使用的 provider/model，摘要调用沿用同一路由
    if (type === 'request/header') {
      const config = event.data?.header?.config ?? event.header?.config
      if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
        turnModelRoutes.set(sessionId, { provider: config.provider, model: config.model })
      }
    }

    /* ---------------- 语音朗读：把助手这一轮的回复念出来 ----------------
     *
     * 这里是「自动说」的接线点。之前只做了 memory_file_voice({action:"say"})
     * 那种手动调用 —— 等于「能说」但「不会自己说」，用户开了开关也听不到。
     *
     * 真实事件（从 asar 里的 SessionEventMap 确认）：
     *   'assistant/message': { turn, step, message: AssistantMessage, stream, usage?, interrupted? }
     *   'turn/end':          { turn, reason }
     * message.content 是内容块数组，文本块形如 { type: 'text', text }。
     *
     * 只在 assistant/message 时念 —— turn/end 拿不到文本，仅用来清缓存。
     * 一轮可能有多个 step（工具调用后再答），每个带文本的都会念，这是想要的：
     * 语音对话本来就该一段一段地说。
     */
    if (type === 'assistant/message' && (speaker.cfg.enabled || speaker.cfg.bubble !== false)) {
      try {
        const msg = event.data?.message ?? event.message ?? event.data
        const text = messageText(msg)
        /* ---- 语音细粒度调试（只在真的开着语音时写，免得关语音的机器上日志无限长）---- */
        if (speaker.cfg.enabled) try {
          let btypes = '-'
          if (msg && Array.isArray(msg.content)) btypes = msg.content.map((b) => (b && b.type) || '?').join('|')
          else btypes = typeof (msg && msg.content)
          const dbgLine =
            new Date().toISOString() +
            ' [say] role=' + String(msg && msg.role) +
            ' blocks=' + btypes +
            ' textLen=' + text.length +
            ' oneLine=' + oneLine(text).length +
            ' enabled=' + speaker.cfg.enabled +
            ' cooldown=' + String(speaker.status().cooldownUntil || 'none') +
            ' preview=' + JSON.stringify(oneLine(text).slice(0, 100)) +
            '\n'
          void import('node:fs').then((fs) => appendDebug(dbgLine)).catch(() => {})
        } catch {}
        if (oneLine(text).length >= 2) {
          lastAssistantText.set(sessionId, text)
          lastReplyText = text
          /* 记下这一轮的收尾形状：连着三轮一样，就判定成固定句式 */
          rememberEnding(sessionId, text)
          /* ---- 整轮聚合：先攒，等 turn/end 再念 ---- */
          if (speaker.cfg.aggregateTurn) {
            const slot = turnTextBuffer.get(sessionId) ?? { parts: [], chars: 0 }
            const line = oneLine(text).trim()
            slot.parts.push(line)
            slot.chars += line.length
            turnTextBuffer.set(sessionId, slot)
            /*
             * 不在这里提前念 —— 攒到 turn-end 再统一摘要、统一播放。
             *
             * 为什么：之前攒够 aggregateMaxChars 就 flushTurnBuffer('threshold')，
             * 会在一轮中间先念一截，turn-end 又念一截，断成两段、还可能两段内容
             * 不一致。用户明确要「3 阶段流畅播放，1/2 阶段花多久不管」，
             * 所以只保留 turn-end 这一次触发，一轮只合成一次、只播一次。
             */
            return
          }
          /*
           * aggregateTurn 关掉时才走这里（逐句念正文）。
           * 这条线本来就不是「口播」路线，所以只在真开语音时出声；
           * 语音没开时气泡由 turn-end 的摘要路补上。
           */
          if (!speaker.cfg.enabled) return
          void speaker
            .say(text)
            .then((r) => {
              try {
                const d =
                  new Date().toISOString() +
                  ' [sayResult] spoke=' + r.spoke +
                  ' played=' + r.played +
                  ' reason=' + String(r.reason || '-') +
                  ' file=' + String(r.file || '-').split(/[\\/]/).pop() +
                  ' err=' + String(r.error || '-').slice(0, 120) +
                  '\n'
                void import('node:fs').then((fs) =>
                  appendDebug(d)
                ).catch(() => {})
              } catch {}
              if (r.spoke) log('info', `语音：${r.file} played=${r.played}`)
              else if (r.reason && r.reason !== 'disabled' && r.reason !== 'too-short') {
                log('info', `语音跳过：${r.reason}`)
              }
            })
            .catch((e) => {
              try {
                const d = new Date().toISOString() + ' [sayThrow] ' + String(e && e.message ? e.message : e) + '\n'
                void import('node:fs').then((fs) =>
                  appendDebug(d)
                ).catch(() => {})
              } catch {}
              log('warn', `语音失败：${e?.message ?? e}`)
            })
        }
      } catch (error) {
        log('warn', `语音朗读失败：${error?.message ?? error}`)
      }
      return
    }
    if (type === 'turn/end') {
      /*
       * ⚠️ 顺序不能反：flushTurnBuffer 会在第一个 await 之前**同步**读
       * turnModelRoutes.get(sessionId) 来沿用本轮的模型路由。
       * 以前这里先 delete 再 flush，于是 route 永远是 undefined，
       * "沿用本轮真实模型路由" 从未生效。
       */
      const routesForTurn = turnModelRoutes
      if (speaker.cfg.aggregateTurn) flushTurnBuffer(sessionId, 'turn-end')
      else turnTextBuffer.delete(sessionId)
      lastAssistantText.delete(sessionId)
      /*
       * 这几个 Map 以 sessionId 为键，以前只在「有 turn/end 事件」时清。
       * 轮次被中断（用户按停止、崩溃、子代理半路消失）就永远留着，
       * 长会话开开关关会慢慢堆积。这里顺手清掉，并留一个上限兜底。
       */
      turnModelRoutes.delete(sessionId)
      // 轮次标记也要清：turn/start 建、turn/end 删，中断的会话靠下面的上限兜底
      turnMarks.delete(sessionId)
      if (turnMarks.size > 200) turnMarks.clear()
      if (routesForTurn.size > 200) routesForTurn.clear()
      if (lastAssistantText.size > 200) lastAssistantText.clear()
      if (turnTextBuffer.size > 200) turnTextBuffer.clear()
    }

    if (/^compact/i.test(type)) {
      markReload(sessionId, `session/event ${type}`)
      return
    }

    if (type === 'turn/start') {
      turnMarks.set(sessionId, { awaitingUser: true })
      return
    }

    if (type !== 'user/message') return

    /*
     * 主动引用的原料：这一句必须留在 liveQueries 里，供下一段提示词挑条目。
     * 放在 recordUserTurns / minUserChars 这些闸门**之前**是有意的——
     * 「帮我把这段代码改成异步」这种短句不记流水，但它恰恰是最需要参考的内容。
     */
    try {
      const liveText = messageText(event.data)
      if (liveText && !isInjectedMessage(event.data) && !isCompactionCheckpoint(event.data)) {
        liveQueries.set(sessionId, { at: Date.now(), text: clip(liveText, 600) })
        bumpLiveSeed(sessionId)
        if (liveQueries.size > 200) liveQueries.clear()
      }
    } catch {
      /* 取不到文本就算了，这轮按 voice 模式走 */
    }

    if (!recordUserTurns) return

    const mark = turnMarks.get(sessionId)
    if (!mark || !mark.awaitingUser) return
    mark.awaitingUser = false

    const message = event.data
    if (isInjectedMessage(message)) return
    if (isCompactionCheckpoint(message)) return
    if (isSubagentSession(session) && !recordSubagents) return

    const text = messageText(message)
    if (oneLine(text).length < minUserChars) return

    const summary = clip(text, userSummaryChars)
    if (!summary) return

    /* 自动技能检索：按这轮用户输入匹配自有技能，下一轮提示词里带一行提示（不用模型主动问） */
    try {
      const hits = matchSkills(summary, { limit: 2 }).filter((item) => item.score >= 2)
      if (hits.length) {
        skillHints.set(sessionId, {
          at: Date.now(),
          hits: hits.map((item) => ({ name: item.name, score: item.score, description: clip(item.description, 50) }))
        })
      } else {
        skillHints.delete(sessionId)
      }
    } catch {
      /* 技能目录读失败不影响记录 */
    }

    const cwd = String(session?.header?.cwd ?? '')
    const scope = projectScope(cwd) || GLOBAL_SCOPE

    void ensureReady()
      .then(() => store.appendEntry('requests', entryLine(summary, `自动记录｜session=${shortId(sessionId)}`, scope)))
      .catch((error) => log('warn', `用户输入记录失败：${error?.message ?? error}`))
  })

  /* ---------------- 6) 压缩动作本身（LLM purpose=compaction）
   *      兼：流式语音朗读（边生成边念） ---------------- */
  ctx.on('llm/stream', async function* (options, next) {
    try {
      if (String(options?.purpose ?? '') === 'compaction') {
        markReload(sessionIdOf({ session: { id: options?.sessionId } }), 'llm/stream purpose=compaction')
        await flushBeforeCompaction('llm/stream purpose=compaction')
      }
      /*
       * 记录本轮真实模型路由，供摘要（summarizeForSpeech）复用。
       *
       * 这里比 session/event 的 request/header 更可靠：options 就是本轮真实请求。
       * 只记录带 sessionId 的调用 —— 摘要自己调用 llm.stream 时不传 sessionId，
       * 不会覆盖这里记下的真实路由。
       */
      if (options?.sessionId && typeof options.provider === 'string' && typeof options.model === 'string') {
        turnModelRoutes.set(String(options.sessionId), { provider: options.provider, model: options.model })
      }
    } catch {
      /* 探测失败不影响主流程 */
    }

    /*
     * 流式语音：边生成边念。
     *
     * ★ 硬约束（AGENTS.md 里记的坑）：
     *   `llm/stream` 是 waterfall，必须 `async function*` + `yield* next()`。
     *   写成 async 箭头函数体里直接交回 next()（不带 yield*）会让 DSH 每轮崩；
     *   手写 `for await (…) yield c` 虽然语义等价，
     *   但这个仓库的 smoke 测试认的就是 `yield* next()` 字面写法。
     *   所以**主路径保持 yield* next() 不变**，语音走完全独立的旁路。
     *
     * 旁路怎么拿到文本：next() 只能消费一次，不能既 yield* 又自己遍历。
     * 所以用「包装 next 返回的流」——把 source 塞进一个 tee 里，
     * 主动消费的那一路交给 yield*，镜像那一路只读不阻塞。
     */
    let streamSource = next()

    /*
     * 旁路：如果语音开着，就把 source 包一层 tap 流再交给 yield*。
     * tap 流只做一件事——交出 chunk 的同时把文本丢给句子缓冲。
     * 它内部不 await 任何合成，所以不会拖慢流。
     *
     * 用 typeof 探测而不是直接读 speaker：这个钩子会被测试单独抠出来跑，
     * 那时 speaker 不在作用域里。**语音开不了事小，流断了事大**。
     */
    let narrate = false
    try {
      narrate =
        typeof speaker !== 'undefined' &&
        Boolean(speaker?.cfg?.enabled) &&
        speaker.cfg.streaming !== false &&
        ['', 'chat', 'agent'].includes(String(options?.purpose ?? ''))
    } catch {
      narrate = false
    }

    if (narrate) {
      try {
        const sink = createSentenceBuffer({
          maxChars: Number(speaker.cfg.streamMaxChars) || 90,
          minChars: Number(speaker.cfg.minChars) || 4,
          skipCodeBlocks: speaker.cfg.stripCodeBlocks !== false
        })
        const pushSentence = (s) => {
          try {
            void speaker.say(s, { cooldownMs: 0 }).catch(() => {})
          } catch {
            /* 忽略 */
          }
        }
        const source = streamSource
        streamSource = (async function* tap() {
          try {
            for await (const chunk of source) {
              try {
                const delta = extractChunkText(chunk)
                if (delta) for (const s of sink.push(delta)) pushSentence(s)
              } catch {
                /* 提取失败不影响透传 */
              }
              yield chunk
            }
          } finally {
            try {
              for (const s of sink.flush()) pushSentence(s)
            } catch {
              /* 忽略 */
            }
          }
        })()
      } catch {
        /* 旁路挂掉就退回原始流 */
      }
    }

    yield* streamSource
  })

  /* ---------------- 7) 启动对账 + 定时巡检 ---------------- */
  void ensureReady().catch(() => {
    /* ensureReady 内部已记日志 */
  })
  void ensureMethodbook()
  void maybeInstallSelfTest()
  void scanPacksOnce()
  void ensureReady()
    .then(() => {
      const filled = store.backfillTtl()
      if (filled) log('info', `已给 ${filled} 条流水记忆补上默认过期时间`)
      const emphasized = store.backfillEmphasis()
      if (emphasized) log('info', `已给 ${emphasized} 条历史记忆补上强调权重`)
    })
    .catch(() => {
      /* ensureReady 内部已记日志 */
    })

  const runReconcile = async (reason) => {
    try {
      await ensureReady()
      // 与写路径共用一把锁；顺手清掉并发/崩溃留下的 .tmp 残骸（以前只在启动时扫）
      const result = await store.withLock(async () => {
        const r = await store.reconcile()
        // 顺手回收关键词索引里的孤儿（只增不删会慢慢涨成 1 MB）
        try {
          store.pruneIndexOrphans?.()
        } catch {
          /* 回收失败不影响对账 */
        }
        try {
          store.sweepTmpResidue?.()
        } catch {
          /* 清理是附带的卫生工作 */
        }
        return r
      })
      if (result.action && result.action !== 'in-sync') {
        log('info', `定时对账（${reason}）：${result.action}`)
        await store.reload(true)
      }
    } catch (error) {
      log('warn', `定时对账失败（${reason}）：${error?.message ?? error}`)
    }
  }

  ctx.effect(() => {
    if (typeof ctx.interval !== 'function') {
      log('info', 'timer 服务不可用，跳过定时对账')
      return () => {}
    }
    return ctx.interval(() => {
      void runReconcile('interval')
    }, reconcileIntervalMs)
  })
  /*
   * 卫生工作的定时器：启动 20 秒后扫一次（别和启动抢 IO），之后每 6 小时一次。
   * 合成引擎不会自己清音频，一个 wav 少说几百 KB，长年累月能吃掉好几个 GB。
   */
  ctx.effect(() => {
    const first = setTimeout(() => {
      void pruneAudioCache().catch(() => {})
    }, 20_000)
    if (typeof first.unref === 'function') first.unref()
    const cancelFirst = () => {
      try {
        clearTimeout(first)
      } catch {
        /* 已经触发过就算了 */
      }
    }
    let cancelRepeat = null
    if (typeof ctx.interval === 'function') {
      cancelRepeat = ctx.interval(() => {
        void pruneAudioCache().catch(() => {})
      }, 6 * 60 * 60 * 1000)
    }
    return () => {
      cancelFirst()
      try {
        cancelRepeat?.()
      } catch {
        /* disposer 抛错不影响卸载 */
      }
    }
  })

  /* ---------------- 9) 主动助手：观测库 / 感知 / B站待审 ---------------- */
  /*
   * 三条铁律（docs/proactive-assistant.md）：
   *   1. 默认关：配置里 enabled 不是 true 就一个字节都不写；
   *   2. 只读：B 站模块绝不登录、绝不发帖，只产待审草稿；
   *   3. 观测数据不进 MEMORY.md —— 它是 SQLite，靠 memory_file_timeline 查。
   */
  const obsCfg = { enabled: false, rawKeepHours: 48, eventKeepHours: 2160, ...(raw.observations ?? {}) }
  const sensesCfg = { enabled: false, intervalSec: 10, ...(raw.senses ?? {}) }
  const biliCfg = { enabled: false, popularLimit: 20, maxCandidates: 3, ...(raw.bilibili ?? {}) }
  const obsDir = path.join(stateDir, 'observations')
  const reviewDir = path.join(stateDir, 'review')
  let obsInstance = null
  let obsBroken = false
  let reviewInstance = null

  /** 懒开观测库：没人用就不建文件 */
  function getObs() {
    if (obsInstance || obsBroken) return obsInstance
    try {
      obsInstance = openObservations({ dir: obsDir, logger: { warn: (m) => log('warn', `[观测库] ${m}`) } })
      if (!obsInstance || typeof obsInstance.append !== 'function') {
        obsBroken = true
        obsInstance = null
        log('warn', '观测库不可用（Node 版本太老或缺 node:sqlite），已跳过')
      }
    } catch (error) {
      obsBroken = true
      log('warn', `观测库打不开：${error?.message ?? error}`)
    }
    return obsInstance
  }

  function getReview() {
    if (reviewInstance) return reviewInstance
    try {
      reviewInstance = openReview({ dir: stateDir, logger: { warn: (m) => log('warn', `[待审] ${m}`) } })
    } catch (error) {
      log('warn', `待审队列打不开：${error?.message ?? error}`)
    }
    return reviewInstance
  }

  /**
   * 主动说一句。
   * 和一轮结束时的 flushTurnBuffer 共用 lastSpeech，所以气泡、语音、
   * 面板上的「最近一句」看到的是同一个东西。
   */
  function proactiveSay(text) {
    const body = String(text ?? '').trim()
    if (!body) return
    const sid = speechHub.activeSessionId()
    if (!sid) return
    try {
      const held = speechHub.setSpeech(sid, {
        text: body, sticker: '', mood: '', hidden: speaker.cfg.bubble === false
      })
      if (speaker.cfg.enabled && body.length >= Number(speaker.cfg.minChars ?? 4)) {
        void speaker.say(body, { play: false }).then((r) => {
          speechHub.updateFile(sid, held.token, r.file)
        }).catch(() => {})
      }
    } catch (error) {
      log('warn', `主动播报失败：${error?.message ?? error}`)
    }
  }

  /** 时间参数：ISO / YYYY-MM-DD / 毫秒都收，认不出来就用兜底 */
  function toMs(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const s = String(value).trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      const t = new Date(`${s}T00:00:00`).getTime()
      return Number.isFinite(t) ? t : fallback
    }
    const t = Date.parse(s)
    return Number.isFinite(t) ? t : fallback
  }

  const fmtTime = (ts) => {
    try {
      return new Date(ts).toLocaleString('zh-CN', { hour12: false })
    } catch {
      return String(ts)
    }
  }

  hooks.timeline = async (args = {}) => {
    const obs = getObs()
    if (!obs) {
      return '观测库没开（或者是这台机器的 Node 不支持 node:sqlite），所以现在没有可查的记录。\n想开的话，把配置里 observations.enabled 改成 true 就行。'
    }
    const mode = String(args.mode ?? 'timeline')
    const to = toMs(args.to, Date.now())
    const from = toMs(args.from, to - 24 * 3600 * 1000)
    const kinds = args.kinds
      ? String(args.kinds)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined
    const level = args.level ? String(args.level) : undefined
    const keyword = args.keyword ? String(args.keyword) : undefined

    if (mode === 'stats') {
      const st = obs.stats()
      return [
        `观测库：${st.rows} 条`,
        `最早：${st.firstTs ? fmtTime(st.firstTs) : '（空）'}`,
        `最新：${st.lastTs ? fmtTime(st.lastTs) : '（空）'}`,
        `占用：${(Number(st.bytes || 0) / 1048576).toFixed(1)} MB`,
        `关键词索引：${st.fts ? '可用' : '降级成 LIKE'}`
      ].join('\n')
    }

    if (mode === 'dayProfile') {
      const rows = obs.dayProfile({ from, to }) ?? []
      if (!rows.length) return `${fmtTime(from)} ~ ${fmtTime(to)} 之间没有记录。`
      return rows
        .map((r) => {
          const kindsText = Object.entries(r.byKind || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
            .map(([k, n]) => `${k}:${n}`)
            .join(' ')
          return `${r.day}  ${r.count} 条${r.warnCount ? `（告警 ${r.warnCount}）` : ''}  ${kindsText}`
        })
        .join('\n')
    }

    if (mode === 'query') {
      const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 200)
      const rows = obs.query({ from, to, kinds, level, keyword, limit }) ?? []
      if (!rows.length) return `${fmtTime(from)} ~ ${fmtTime(to)} 之间没有符合条件的记录。`
      return rows.map((r) => `${fmtTime(r.ts)} [${r.kind}/${r.level}] ${r.summary}`).join('\n')
    }

    const bucketMs = Math.max(Number(args.bucketMinutes ?? 60), 1) * 60000
    const buckets = obs.timeline({ from, to, bucketMs, kinds, level, keyword }) ?? []
    if (!buckets.length) return `${fmtTime(from)} ~ ${fmtTime(to)} 之间没有记录。`
    return buckets
      .map((b) => {
        const kindsText = Object.entries(b.kinds || {})
          .sort((a, b2) => b2[1] - a[1])
          .slice(0, 3)
          .map(([k, n]) => `${k}×${n}`)
          .join(' ')
        const sample = (b.samples || []).map((s) => s.summary || s).slice(0, 2).join('；')
        return `${fmtTime(b.bucketStart)}  ${b.count} 条 (${kindsText})${sample ? `\n    ${sample}` : ''}`
      })
      .join('\n')
  }

  /* ---------------- 统计面板：记忆量 + 使用频率 ---------------- */
  /**
   * 面板「统计」页的数据源。只读：不写记忆文件、不动索引。
   * 口径：
   *   · entries/chars/hits 来自「主文件 + 索引」，索引里的 hits 就是累计命中次数；
   *   · usage 来自 usage.js 的日账本（今日 / 近 7 天 / 近 30 天 / 日序列 / 月序列）；
   *   · 两者对不上是正常的——2026-11 之前的命中没有记日账本。
   */
  hooks.stats = async (opts = {}) => {
    try {
      await store.reload(true)
    } catch (error) {
      log('warn', `统计前读盘失败：${error?.message ?? error}`)
    }
    const view = store.view()
    let st = null
    try {
      st = await store.status()
    } catch {
      /* 面板不该因为状态读失败而空掉 */
    }
    let indexData = {}
    try {
      indexData = store.index?.load?.()?.entries ?? {}
    } catch {
      indexData = {}
    }
    /* 自动流水（requests / sessions）不算「记忆」：它们每天自己长，
       混进来会把总量、占比和排名全带偏。用户 m00795 明确要求排除。 */
    const FLOW_SECTIONS = ['requests', 'sessions']
    const sections = []
    const entries = []
    let totalChars = 0
    let totalEntries = 0
    let totalHits = 0
    let idle = 0
    let flowEntries = 0
    let flowChars = 0

    for (const section of SECTIONS) {
      if (FLOW_SECTIONS.includes(section)) {
        const flowBody = String(view.sections?.[section] ?? '')
        flowChars += flowBody.length
        flowEntries += parseEntries(flowBody).length
        continue
      }
      const body = String(view.sections?.[section] ?? '')
      const isEntry = ENTRY_SECTIONS.includes(section)
      const rows = isEntry ? parseEntries(body) : []
      let hits = 0
      let sectionIdle = 0
      for (const row of rows) {
        const key = entryKey(section, row.text)
        const rec = indexData[key]
        const h = Number(rec?.hits) || 0
        hits += h
        if (!h) sectionIdle += 1
        const raw = String(row.text ?? '')
        const parts = raw.split('｜')
        entries.push({
          section,
          key,
          /* text 是这条记忆的「正文」，note 是尾巴上的机器注记（会话号、cwd、自动记录等），
             分开给前端，面板才能把正文放大、注记缩小——不然整行糊成一团谁也看不懂。 */
          text: clip(String(parts[0] ?? '').trim(), 400),
          note: clip(parts.slice(1).join('｜').trim(), 200),
          chars: raw.length,
          hits: h,
          injHits: Number(rec?.injHits) || 0,
          searchHits: Number(rec?.searchHits) || 0,
          lastHit: rec?.lastHit ?? '',
          lastInject: rec?.lastInject ?? '',
          lastSearch: rec?.lastSearch ?? '',
          created: rec?.created ?? row.ts ?? '',
          scope: row.scope ?? GLOBAL_SCOPE
        })
      }
      totalChars += body.length
      totalEntries += rows.length
      totalHits += hits
      idle += sectionIdle
      sections.push({
        key: section,
        chars: body.length,
        entries: rows.length,
        hits,
        idle: sectionIdle,
        kind: isEntry ? 'entry' : 'text'
      })
    }

    entries.sort((a, b) => b.hits - a.hits || String(b.lastHit).localeCompare(String(a.lastHit)))

    let history = []
    try {
      history = await store.listHistory(12)
    } catch {
      history = []
    }
    let indexStats = null
    try {
      indexStats = store.index?.stats?.() ?? null
    } catch {
      indexStats = null
    }
    let usageSnap = null
    try {
      usageSnap = usage.snapshot({
        days: Number(opts.days) || 90,
        months: 12,
        exclude: FLOW_SECTIONS
      })
      usage.prune()
    } catch (error) {
      log('warn', `使用频率统计失败：${error?.message ?? error}`)
    }

    /* 「引用频率」= 全时段次数 ÷ 存在天数，再贴一个近 30 天次数。
       只按总次数排，老条目天然占便宜，用户会觉得「这条我今天根本没碰到，怎么第一」。 */
    const recent30 = usageSnap?.entryRecent ?? {}
    const nowMs = Date.now()
    for (const item of entries) {
      const createdMs = Date.parse(item.created)
      const ageDays = Number.isFinite(createdMs)
        ? Math.max(1, (nowMs - createdMs) / 86_400_000)
        : 1
      item.recent = Number(recent30[item.key]) || 0
      item.rate = item.hits > 0 ? item.hits / ageDays : 0
    }

    /* 人设 / 自我记忆是整块注入的材料：次数来自账本，字数用「实际注入」和「全文」两栏对照 */
    const textFull = {
      identity: String(view.sections?.identity ?? '').length,
      persona: String(view.sections?.persona ?? '').length
    }
    const texts = (Array.isArray(usageSnap?.texts) ? usageSnap.texts : []).map((item) => ({
      id: item.id,
      total: Number(item.total) || 0,
      today: Number(item.today) || 0,
      week: Number(item.week) || 0,
      month: Number(item.month) || 0,
      activeDays: Number(item.activeDays) || 0,
      injectedChars: Number(item.chars) || 0,
      availableChars: Object.prototype.hasOwnProperty.call(textFull, item.id)
        ? (textFull[item.id] || Number(item.chars) || 0)
        : (Number(item.chars) || 0),
      firstAt: item.firstAt || '',
      lastAt: item.lastAt || '',
      days: Array.isArray(item.days) ? item.days : []
    }))

    /* 正文型分区（人设 / 自我记忆 / 方法书）没有条目可数，分区表里的「命中」一直是 0——
       用户看到 61903 字的自我记忆却命中 0，会以为这两块根本没被用上。
       它们的次数在 texts 账本里，这里补回分区行，口径与条目一样是「被用上的次数」。 */
    let textHits = 0
    const textById = new Map(texts.map((item) => [item.id, item]))
    for (const row of sections) {
      if (row.kind !== 'text') continue
      const record = textById.get(row.key)
      if (!record) continue
      row.hits = record.total
      row.lastHit = record.lastAt || ''
      row.rate = record.activeDays > 0 ? record.total / record.activeDays : 0
      textHits += record.total
    }

    return {
      generatedAt: nowIso(),
      file: {
        primaryPath: st?.primaryPath ?? store.primaryPath,
        mirrorPath: st?.mirrorPath ?? store.mirrorPath,
        bytes: st?.primary?.bytes ?? 0,
        mirrorBytes: st?.mirror?.bytes ?? 0,
        inSync: st?.inSync ?? false,
        mtime: st?.primary?.mtime ?? '',
        revision: st?.revision ?? 0,
        updated: st?.updated ?? ''
      },
      totals: {
        chars: totalChars,
        entries: totalEntries,
        hits: totalHits,
        textHits,
        idle,
        used: Math.max(0, totalEntries - idle),
        sections: SECTIONS.length - FLOW_SECTIONS.length,
        archived: Number(indexStats?.archived) || 0,
        /* 被排除的自动流水有多少，说一句，免得用户以为数据丢了 */
        flowEntries,
        flowChars,
        excluded: FLOW_SECTIONS
      },
      sections,
      entries: entries.slice(0, 200),
      texts,
      usage: usageSnap,
      history: Array.isArray(history) ? history : []
    }
  }

  hooks.review = async (args = {}) => {
    const rv = getReview()
    if (!rv) return '待审队列没开（配置里 bilibili.enabled 是关着的）。'
    const action = String(args.action ?? 'list')
    if (action === 'stats') {
      const s = rv.stats() ?? {}
      const pick = ['draft', 'approved', 'posted', 'rejected'].filter((k) => typeof s[k] === 'number')
      if (!pick.length) return Object.entries(s).map(([k, v]) => `${k}: ${v}`).join(' / ')
      return pick.map((k) => `${k}: ${s[k]}`).join(' / ')
    }
    if (action === 'render') {
      return rv.renderMarkdown(rv.list({ status: args.status ?? 'draft', limit: Number(args.limit ?? 20) }))
    }
    if (action === 'approve' || action === 'reject' || action === 'posted') {
      const id = String(args.id ?? '')
      if (!id) return '要给一个 id（先 action=list 看看有哪几条）'
      const target = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'posted'
      const ok = rv.setStatus(id, target)
      return ok
        ? `#${id} → ${target}${action === 'approve' ? '。发布请你自己手动来，我不代发。' : ''}`
        : `改不了：#${id} 不存在，或者这个状态不能直接流转到 ${target}`
    }
    const items = rv.list({ status: args.status ?? 'draft', limit: Number(args.limit ?? 20) })
    if (!items.length) return '待审队列是空的。'
    return items
      .map((it) => `#${it.id} [${it.kind}] ${it.title}\n  ${it.url}\n  ${it.draft}\n  为什么：${it.why}`)
      .join('\n\n')
  }

  /* 感知：可动态开关（设置页能开关）；事件进观测库，同时主动说一句 */
  let sensesInst = null
  let sensesLastReading = null

  function sensesEnabledNow() {
    if (sensesCfg.enabled === true) return true
    try {
      return loadStateSync().sensesEnabled === true
    } catch {
      return false
    }
  }

  /** 阈值：cordis 里的当默认，设置页改的叠在上面 */
  function sensesThresholdsNow() {
    try {
      return normalizeThresholds({ ...(sensesCfg.thresholds ?? {}), ...(loadStateSync().sensesThresholds ?? {}) })
    } catch {
      return normalizeThresholds(sensesCfg.thresholds ?? {})
    }
  }

  function startSenses() {
    if (sensesInst) return
    try {
      const inst = createSenses({
        intervalSec: Number(sensesCfg.intervalSec ?? 10),
        thresholds: sensesThresholdsNow(),
        logger: { warn: (m) => log('warn', `[感知] ${m}`) }
      })
      inst.on('event', (ev) => {
        try {
          const obs = getObs()
          if (obs) obs.append([{ ts: ev.ts, kind: ev.kind, level: ev.level, summary: ev.summary, detail: ev.detail }])
        } catch (error) {
          log('warn', `观测写入失败：${error?.message ?? error}`)
        }
        proactiveSay(ev.summary)
      })
      inst.start()
      sensesInst = inst
      log('info', `感知已启动：每 ${Math.round(Number(sensesCfg.intervalSec ?? 10))} 秒采一次`)
    } catch (error) {
      log('warn', `感知启动失败：${error?.message ?? error}`)
    }
  }

  function stopSenses() {
    try {
      sensesInst?.stop()
      sensesInst?.removeAllListeners?.()
    } catch {
      /* 卸载时静默 */
    }
    sensesInst = null
  }

  /* 设置页用的感知/观测钩子 */
  hooks.sensesStatus = () => {
    let stats = null
    try {
      stats = getObs()?.stats() ?? null
    } catch {
      stats = null
    }
    return {
      enabled: sensesEnabledNow(),
      running: Boolean(sensesInst),
      intervalSec: Number(sensesCfg.intervalSec ?? 10),
      thresholds: sensesThresholdsNow(),
      reading: sensesLastReading,
      obs: stats
    }
  }

  hooks.sensesSetEnabled = async (on) => {
    const next = Boolean(on)
    try {
      await saveState({ sensesEnabled: next })
    } catch (error) {
      log('warn', `保存感知开关失败：${error?.message ?? error}`)
    }
    if (next) startSenses()
    else stopSenses()
    return { enabled: next, running: Boolean(sensesInst) }
  }

  /** 立刻采一次：两次采样相隔 250ms，只为算 CPU 区间占用 */
  hooks.sensesSample = async () => {
    try {
      const first = sampleCheap(null)
      await new Promise((resolve) => setTimeout(resolve, 250))
      const second = sampleCheap(first)
      // 坑：cpuRatioBetween 要的是「累计 tick」，不是样本本身。
      // sampleCheap(prev) 自己就会跟上一份样本算区间，所以直接读它的 cpuRatio。
      const ratio = Number.isFinite(second.cpuRatio) ? Number(second.cpuRatio) : null
      const th = sensesThresholdsNow()
      let freeGB = null
      try {
        const v = readDiskFreeGB(th.diskPath)
        if (Number.isFinite(v)) freeGB = Math.round(v * 10) / 10
      } catch {
        freeGB = null
      }
      sensesLastReading = {
        ts: second.ts,
        cpu: ratio === null ? null : Math.round(ratio * 100),
        mem: Number.isFinite(second.memRatio) ? Math.round(Number(second.memRatio) * 100) : null,
        freeMemGB: Number(second.freeMem) ? Math.round((Number(second.freeMem) / 1024 ** 3) * 10) / 10 : null,
        diskFreeGB: freeGB
      }
      return { ok: true, reading: sensesLastReading }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  hooks.sensesSetThresholds = async (input = {}) => {
    const next = normalizeThresholds({ ...sensesThresholdsNow(), ...(input ?? {}) })
    try {
      await saveState({ sensesThresholds: next })
    } catch (error) {
      log('warn', `保存阈值失败：${error?.message ?? error}`)
    }
    if (sensesInst) {
      stopSenses()
      startSenses()
    }
    return { ok: true, thresholds: next }
  }

  /* ---------- 对话：她说、你说，都在本地判断，不调模型 ---------- */
  const maidThread = []
  function maidPush(from, text) {
    maidThread.push({ ts: Date.now(), from, text: String(text ?? '') })
    if (maidThread.length > 160) maidThread.splice(0, maidThread.length - 160)
  }
  function maidSay(text) {
    maidPush('her', text)
  }
  const mbOf = (n) => Math.round((Number(n) || 0) / 1048576)

  /** 她怎么答：只认几种明确的事，听不懂就直说听不懂 */
  async function maidAnswer(input) {
    const t = String(input || '')
    if (/状态|怎么样|现在|在干嘛|还好吗|忙不忙/.test(t)) {
      const s = await hooks.sensesSample()
      const r = (s && s.reading) || {}
      if (r.cpu === null || r.cpu === undefined) return '这会儿读不到 CPU 呢…换个时间再看看？'
      return `CPU ${r.cpu}%，内存 ${r.mem}%，C 盘还剩 ${r.diskFreeGB} GB。` + (r.cpu > 80 ? '有点烫哦，要不要我按住几个后台？' : '看起来还挺从容的呢')
    }
    if (/体检|盘|磁盘|空间/.test(t)) {
      const s = await hooks.maintScan()
      if (!s || s.ok === false) return `体检没做成：${(s && s.reason) || '原因不明'}`
      return `临时文件 ${mbOf(s.temp && s.temp.bytes)} MB，回收站 ${s.recycle ? mbOf(s.recycle.bytes) + ' MB' : '读不到'}，启动项 ${s.startup ? s.startup.count + ' 条' : '读不到'}。`
    }
    if (/清理|清一下|腾空间|临时文件/.test(t)) {
      const r = await hooks.maintClean({ dryRun: true })
      if (!r || r.ok === false) return `没算出来：${(r && r.reason) || '原因不明'}`
      return `能腾出大约 ${mbOf(r.freedBytes)} MB（${r.deleted} 个文件，一天之内先不动）。真要删，你说「真删」，我再动手。`
    }
    if (/真删|删吧|确认清理/.test(t)) {
      const r = await hooks.maintClean({ dryRun: false })
      if (!r || r.ok === false) return `没删成：${(r && r.reason) || '原因不明'}`
      return `清掉了 ${r.deleted} 个，腾出 ${mbOf(r.freedBytes)} MB。被占用的 ${r.skippedBusy || 0} 个我没动。`
    }
    if (/还原|松开|放开|恢复/.test(t)) {
      if (typeof hooks.gameRestore !== 'function') return '现在还没有被我按住的程序哦'
      const r = await hooks.gameRestore()
      return r && r.ok ? `都松开了（${(r.restored || []).length} 个进程回到原样）` : `没全松开：${(r && r.reason) || '原因不明'}`
    }
    if (/抑制|按住|压一下|别抢/.test(t)) {
      if (typeof hooks.gameThrottle !== 'function') return '这个功能还在装呢，稍等一下下'
      const r = await hooks.gameThrottle()
      return r && r.ok ? `按住了 ${(r.changed || []).length} 个吃资源的，它们现在是 Idle 优先级。` : `没按住：${(r && r.reason) || '现在没什么该按的'}`
    }
    return '这件事我还听不太懂呢…现在能听懂的是：状态、体检、清理（会先问你要不要真删）、按住后台、松开。'
  }

  /* ---------- 游戏模式：实时判断前台，按住抢资源的，退出就还原 ---------- */
  const GAME_PROTECT = new Set(['lsass', 'csrss', 'winlogon', 'services', 'smss', 'system', 'msmpeng', 'memcompression', 'explorer', 'svchost', 'dwm', 'audiodg', 'registry'])
  let gameRecords = []
  let gameActive = false
  let gameLastNote = ''
  let gameLastAt = 0

  /** 挑「该被按住」的：吃内存前几个，剔除保护名单与前台自己 */
  async function pickThrottleNames(foregroundName) {
    const procs = await readTopProcs(12)
    const fg = String(foregroundName || '').toLowerCase()
    const out = []
    for (const p of procs || []) {
      const name = String(p.name || '').replace(/\.exe$/i, '').toLowerCase()
      if (!name || name === fg) continue
      if (GAME_PROTECT.has(name)) continue
      if (/defender|antivirus|security|backup/.test(name)) continue
      if (out.includes(name)) continue
      out.push(name)
      if (out.length >= 3) break
    }
    return out
  }

  hooks.gameThrottle = async (foregroundName) => {
    try {
      const names = await pickThrottleNames(foregroundName)
      if (!names.length) return { ok: false, reason: '这会儿没什么该按的' }
      const r = await suppress({ names, mode: 'idle', affinityCores: 2 })
      if (r && r.ok) {
        gameRecords = [...gameRecords, ...(r.changed || [])]
        gameActive = gameRecords.length > 0
        gameLastNote = `按住了 ${gameRecords.map((x) => x.name).join('、')}`
        gameLastAt = Date.now()
      }
      return r
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  hooks.gameRestore = async () => {
    if (!gameRecords.length) {
      gameActive = false
      return { ok: true, restored: [], failed: [], reason: '现在没有被我按住的' }
    }
    try {
      const r = await restore({ records: gameRecords })
      gameRecords = (r && r.failed) || []
      gameActive = gameRecords.length > 0
      gameLastNote = r && r.ok ? `松开了 ${(r.restored || []).length} 个` : '还原没全成'
      gameLastAt = Date.now()
      return r
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  hooks.gameStatus = () => ({
    active: gameActive,
    names: gameRecords.map((r) => r.name),
    note: gameLastNote,
    at: gameLastAt
  })


  hooks.maidLog = () => ({ ok: true, items: maidThread.slice(-60) })
  hooks.maidChat = async (text) => {
    const input = String(text ?? '').trim()
    if (!input) return { ok: false, reason: '空的' }
    maidPush('you', input.slice(0, 500))
    try {
      const reply = await maidAnswer(input)
      maidSay(reply)
      return { ok: true, reply }
    } catch (error) {
      const reply = `我卡住了：${error?.message ?? error}`
      maidSay(reply)
      return { ok: false, reason: String(error?.message ?? error), reply }
    }
  }

  /* 维护：体检（只读）+ 清理（默认 dryRun，白名单在 maintenance.js 里） */
  hooks.maintScan = async () => {
    try {
      return await maintScan({ budgetMs: 1500, logger: { warn: (m) => log('warn', `[维护] ${m}`) } })
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  hooks.maintClean = async (opts = {}) => {
    const dryRun = opts?.dryRun !== false
    try {
      const result = await maintClean({
        dryRun,
        olderThanDays: Number(opts?.olderThanDays ?? 1),
        budgetMs: 3000,
        logger: { warn: (m) => log('warn', `[维护] ${m}`) }
      })
      if (result && result.ok && !dryRun) {
        try {
          getObs()?.append([{
            ts: Date.now(),
            kind: 'maint',
            level: 'info',
            summary: `清理临时文件：删 ${result.deleted} 个，释放 ${Math.round((result.freedBytes || 0) / 1048576)} MB`,
            detail: { deleted: result.deleted, freedBytes: result.freedBytes }
          }])
        } catch {
          /* 观测库没开就算了 */
        }
      }
      return result
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  /** 实时读数（GET /api/senses 用）：采一次 + 状态一起回 */
  hooks.sensesLive = async () => {
    const sample = await hooks.sensesSample()
    return { ...hooks.sensesStatus(), reading: sample.reading ?? sensesLastReading }
  }

  /** 最近的观测记录（事件优先，没有事件就看时间线） */
  hooks.obsRecent = async (limit = 20) => {
    const obs = getObs()
    if (!obs) return { ok: false, reason: '观测库没开' }
    try {
      const n = Math.min(Math.max(Number(limit) || 20, 1), 100)
      const rows = obs.query({ limit: n }) ?? []
      return {
        ok: true,
        stats: obs.stats(),
        items: rows.map((x) => ({ ts: x.ts, kind: x.kind, level: x.level, summary: x.summary }))
      }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }


  /* B 站：只读抓热门 → 生成待审草稿 → 告诉你。绝不发帖 */
  let biliRunner = null
  let biliLastRun = 0
  let biliLastError = ''

  /**
   * 现在到底该不该跑？
   *
   * 配置里 enabled 是「出厂开关」，但设置页允许用户当场打开/关掉，
   * 那个写进 state.json。两者任一为真就算开——不然用户点了开关
   * 发现要改 YAML 再重启，会以为坏了。
   */
  function biliEnabledNow() {
    if (biliCfg.enabled === true) return true
    try {
      return loadStateSync().biliEnabled === true
    } catch {
      return false
    }
  }

  /** 抓一次热门 → 生成草稿进队列。UI 的「立刻抓一次」和定时器都走它 */
  async function runBiliCollect() {
    const rv = getReview()
    if (!rv) return { ok: false, reason: '待审队列没开' }
    try {
      const r = await fetchPopular({
        limit: Number(biliCfg.popularLimit ?? 20),
        cookie: biliCookie(),
        logger: { warn: (m) => log('warn', `[B站] ${m}`) }
      })
      if (!r || r.ok !== true) {
        biliLastError = String(r?.reason ?? '抓取失败')
        log('warn', `B 站热门抓取失败：${biliLastError}`)
        return { ok: false, reason: biliLastError }
      }
      let added = 0
      const videos = (r.videos ?? []).slice(0, Math.max(Number(biliCfg.maxCandidates ?? 3), 1))
      for (const video of videos) {
        try {
          const candidate = buildCandidate({ video })
          const res = rv.enqueue(candidate)
          if (res && res.added) added++
        } catch (error) {
          log('warn', `生成待审草稿失败：${error?.message ?? error}`)
        }
      }
      biliLastRun = Date.now()
      biliLastError = ''
      if (added > 0) proactiveSay(`妖精爱莉在 B 站摸了 ${added} 条上来，已经放进待审清单啦，要看看吗？`)
      return { ok: true, added, scanned: videos.length }
    } catch (error) {
      biliLastError = String(error?.message ?? error)
      log('warn', `B 站采集失败：${biliLastError}`)
      return { ok: false, reason: biliLastError }
    }
  }

  function startBiliRunner() {
    if (biliRunner) return
    const run = () => {
      void runBiliCollect()
    }
    const first = setTimeout(run, 60_000)
    if (typeof first.unref === 'function') first.unref()
    let cancel = null
    if (typeof ctx.interval === 'function') cancel = ctx.interval(run, 3 * 60 * 60 * 1000)
    biliRunner = {
      stop() {
        try {
          clearTimeout(first)
        } catch {
          /* 已触发 */
        }
        try {
          cancel?.()
        } catch {
          /* 忽略 */
        }
      }
    }
  }

  function stopBiliRunner() {
    try {
      biliRunner?.stop()
    } catch {
      /* 卸载时静默 */
    }
    biliRunner = null
  }

  /* 设置页用的四个钩子：读状态 / 抓一次 / 改草稿状态 / 开关 */
  hooks.biliState = async () => {
    const rv = getReview()
    let stats = {}
    let items = []
    if (rv) {
      try {
        stats = rv.stats() ?? {}
      } catch {
        stats = {}
      }
      try {
        items = rv.list({ status: 'draft', limit: 50 }) ?? []
      } catch {
        items = []
      }
    }
    return {
      enabled: biliEnabledNow(),
      running: Boolean(biliRunner),
      stats,
      items,
      lastRunAt: biliLastRun || null,
      lastError: biliLastError,
      queueFile: path.join(reviewDir, 'queue.json'),
      login: hooks.biliLoginState()
    }
  }
  /** 设置页里的看板娘：武装人偶·妖精爱莉 */
  hooks.biliElfPath = () => {
    try {
      // 和气泡头像同一套算法：从本文件位置往上找 assets/
      const dir = path.dirname(fileURLToPath(import.meta.url))
      return path.join(dir, '..', 'assets', 'elf-dianjiao.jpg')
    } catch {
      return ''
    }
  }
  /* 扫码登录：凭证只落盘，绝不回传页面 */
  const secretsDir = path.join(stateDir, 'secrets')
  let biliCookieCache = null
  /** 登录后 nav 接口带回来的身份（名字/等级），只在内存里 */
  let biliWho = null
  const HEADERS_FOR_NAV = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Referer: 'https://www.bilibili.com',
    Accept: 'application/json, text/plain, */*'
  }
  function biliCookie() {
    if (biliCookieCache !== null) return biliCookieCache
    try {
      const creds = loadCredentials(secretsDir)
      biliCookieCache = creds && creds.sessdata ? credentialsToCookie(creds) : ''
    } catch {
      biliCookieCache = ''
    }
    return biliCookieCache
  }
  hooks.biliLoginState = () => {
    try {
      const creds = loadCredentials(secretsDir)
      const file = path.join(secretsDir, 'bili_cookie.json')
      let exists = false
      try {
        exists = existsSync(file)
      } catch {
        exists = false
      }
      return {
        loggedIn: Boolean(creds && creds.sessdata),
        uid: String(creds?.dedeuserId || ''),
        name: biliWho?.uname || '',
        level: biliWho?.level || 0,
        savedAt: Number(creds?.savedAt || 0),
        dir: secretsDir,
        fileExists: exists
      }
    } catch {
      return { loggedIn: false, uid: '', savedAt: 0 }
    }
  }
  hooks.biliLoginStart = async () => {
    try {
      return await startLogin({ logger: { warn: (m) => log('warn', `[B站登录] ${m}`) } })
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  hooks.biliLoginPoll = async (qrcodeKey) => {
    try {
      const r = await pollLogin({ qrcodeKey: String(qrcodeKey ?? ''), logger: { warn: (m) => log('warn', `[B站登录] ${m}`) } })
      if (r && r.ok && r.status === 'success' && r.credentials) {
        const saved = saveCredentials(secretsDir, r.credentials)
        biliCookieCache = credentialsToCookie(r.credentials)
        log('info', `B 站已登录${saved ? '' : '（凭证落盘失败）'}`)
        // 拉一次 nav 确认身份（也能看出是不是正式会员）
        let who = { uname: '', mid: '', level: 0 }
        try {
          const nav = await fetch('https://api.bilibili.com/x/web-interface/nav', {
            headers: { ...HEADERS_FOR_NAV, Cookie: credentialsToCookie(r.credentials) }
          })
          const navJson = await nav.json().catch(() => ({}))
          if (navJson && navJson.code === 0 && navJson.data) {
            who = {
              uname: String(navJson.data.uname ?? ''),
              mid: String(navJson.data.mid ?? ''),
              level: Number(navJson.data.level_info?.current_level ?? 0)
            }
          }
        } catch {
          /* 验证失败不影响登录本身 */
        }
        biliWho = who
        return { ok: true, status: 'success', saved: Boolean(saved), who }
        // 只回状态，不回凭证
              }
      return r
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  hooks.biliLogout = async () => {
    try {
      clearCredentials(secretsDir)
      biliCookieCache = ''
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  /** 妖精爱莉去看某条视频的评论（要登录，未登录基本是空的） */
  hooks.biliComments = async (oid) => {
    try {
      const num = Number(oid)
      if (!Number.isFinite(num) || num <= 0) return { ok: false, reason: 'oid 不合法' }
      const r = await fetchComments({ oid: num, limit: 20, cookie: biliCookie(), logger: { warn: (m) => log('warn', `[B站] ${m}`) } })
      if (!r || r.ok !== true) return { ok: false, reason: r?.reason ?? '读评论失败' }
      return { ok: true, total: (r.comments ?? []).length, picked: pickInteresting(r.comments, 3) }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  hooks.biliRun = async () => runBiliCollect()
  hooks.biliSetStatus = async (id, status) => {
    const rv = getReview()
    if (!rv) return { ok: false, reason: '待审队列没开' }
    try {
      return { ok: rv.setStatus(String(id ?? ''), String(status ?? '')) === true }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  hooks.biliSetEnabled = async (on) => {
    const next = Boolean(on)
    try {
      await saveState({ biliEnabled: next })
    } catch (error) {
      log('warn', `保存 B 站开关失败：${error?.message ?? error}`)
    }
    if (next) startBiliRunner()
    else stopBiliRunner()
    return { enabled: next, running: Boolean(biliRunner) }
  }

  ctx.effect(() => {
    if (biliEnabledNow()) startBiliRunner()
    return () => stopBiliRunner()
  })

  /**
   * 生成某一天的摘要（写在 observations/daily/YYYY-MM-DD.md）。
   *
   * 为什么要有它：原始记录按小时留着是为了「查一周前」，
   * 但人要看的是「那天大概发生了什么」。摘要体积很小（几百字节），
   * 可以永久留着；原始数据 90 天就清。
   */
  function writeDailyDigest(dayStart) {
    const obs = getObs()
    if (!obs) return null
    const dayEnd = dayStart + 86400000
    const profiles = obs.dayProfile({ from: dayStart, to: dayEnd }) ?? []
    if (!profiles.length) return null
    const p = profiles[0]
    const d = new Date(dayStart)
    const pad = (n) => String(n).padStart(2, '0')
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    const kindText = Object.entries(p.byKind || {})
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => `${k} ${n}`)
      .join('、')
    const warns = obs.query({ from: dayStart, to: dayEnd, level: 'warn', limit: 20 }) ?? []
    const lines2 = [`# ${day}`, '', `- 记录 ${p.count} 条${p.warnCount ? `，其中告警 ${p.warnCount} 条` : ''}`, `- 类型：${kindText || '（无）'}`]
    if (warns.length) {
      lines2.push('', '## 告警')
      for (const w of warns) {
        const t = new Date(w.ts)
        lines2.push(`- ${pad(t.getHours())}:${pad(t.getMinutes())} [${w.kind}] ${w.summary}`)
      }
    }
    try {
      return obs.writeDailySummary(day, `${lines2.join('\n')}\n`)
    } catch (error) {
      log('warn', `写每日摘要失败：${error?.message ?? error}`)
      return null
    }
  }



  /* 观测库保留策略：启动 90 秒后跑一次，之后每 6 小时一次 */
  ctx.effect(() => {
    if (obsCfg.enabled !== true) return () => {}
    const tick = () => {
      try {
        getObs()?.prune({
          rawKeepHours: Number(obsCfg.rawKeepHours ?? 48),
          eventKeepHours: Number(obsCfg.eventKeepHours ?? 2160)
        })
      } catch (error) {
        log('warn', `观测库清理失败：${error?.message ?? error}`)
      }
    }
    const first = setTimeout(tick, 90_000)
    if (typeof first.unref === 'function') first.unref()
    let cancel = null
    if (typeof ctx.interval === 'function') cancel = ctx.interval(tick, 6 * 60 * 60 * 1000)
    return () => {
      try {
        clearTimeout(first)
      } catch {
        /* 已触发 */
      }
      try {
        cancel?.()
      } catch {
        /* 忽略 */
      }
      try {
        obsInstance?.close?.()
      } catch {
        /* 关不掉就算了 */
      }
      obsInstance = null
    }
  })

  log(
    'info',
    `已加载：主=${store.primaryPath} 镜像=${store.mirrorPath || '（未配置）'}；网页 ${MEMORY_PAGE_PREFIX}；巡检 ${Math.round(reconcileIntervalMs / 60000)} 分钟`
  )
}
