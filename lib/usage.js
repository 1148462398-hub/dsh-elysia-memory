/**
 * 记忆使用频率账本（按日 / 按月 / 按会话 / 按条）
 *
 * 记的是「这条记忆被用上了」这件事发生的次数——不是被写了多少次。
 * 数据来源只有一个入口：MemoryStore.touchEntries()。
 * 注入系统提示词、memory_file_search 命中、强化命中，最终都会走到那里，
 * 所以这里只要接住它，统计口径天然一致。
 *
 * 文件：<stateDir>/usage.json
 *   {
 *     version: 2,
 *     days: { '2026-11-16': { n: 12, s: { requirements: 3, lessons: 9 } } },
 *     sessions: { 'session-6f3e': { n: 40, lastAt: '...' } },
 *     entryDays: { '2026-11-16': { '<key>': 4 } },   // 只留最近 45 天
 *     firstAt, lastAt
 *   }
 *
 * 设计取舍：
 *  · 「天 × 分区」是主账本，一年 365 个桶，几十 KB。
 *  · 「条」的账本（entryDays）只保留最近 45 天：够看「近一周/近一月被用了几次」，
 *    又不至于让文件随条目数爆炸；全时段次数看记忆索引里的 hits。
 *  · 注入 = 每轮铺底，搜索 = 真的被问到了。两者分开记账，
 *    否则「我几天没碰的条目排第一」会让人看不懂统计。
 *  · 写盘节流 3 秒 + tmp → rename，进程被杀也不会写出半个 JSON。
 *  · 任何一次失败都不抛：统计坏了不能影响每轮注入。
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { entryKey } from './entryindex.js'

const DAY_MS = 86_400_000
const VERSION = 2
const DEFAULT_KEEP_DAYS = 400
const ENTRY_DAYS_KEEP = 45
const SESSION_KEEP = 400

function pad(n) {
  return String(n).padStart(2, '0')
}

/** 本地时区的 YYYY-MM-DD（用本地时间，用户看到的日子才对得上） */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 本地时区的 YYYY-MM */
export function monthKey(ts = Date.now()) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
}

function emptyData() {
  return { version: VERSION, days: {}, sessions: {}, entryDays: {}, texts: {}, firstAt: '', lastAt: '' }
}

function normalizeDays(rawDays) {
  const out = {}
  const days = rawDays && typeof rawDays === 'object' ? rawDays : {}
  for (const [key, value] of Object.entries(days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) continue
    const n = Math.max(0, Math.floor(Number(value?.n) || 0))
    const s = {}
    if (value?.s && typeof value.s === 'object') {
      for (const [section, count] of Object.entries(value.s)) {
        const c = Math.max(0, Math.floor(Number(count) || 0))
        if (c > 0) s[section] = c
      }
    }
    out[key] = { n, s }
  }
  return out
}

function normalize(raw) {
  const out = emptyData()
  if (!raw || typeof raw !== 'object') return out
  out.days = normalizeDays(raw.days)
  if (raw.sessions && typeof raw.sessions === 'object') {
    for (const [id, value] of Object.entries(raw.sessions)) {
      if (typeof id !== 'string' || !id) continue
      out.sessions[id] = {
        n: Math.max(0, Math.floor(Number(value?.n) || 0)),
        lastAt: typeof value?.lastAt === 'string' ? value.lastAt : ''
      }
    }
  }
  if (raw.entryDays && typeof raw.entryDays === 'object') {
    for (const [day, bucket] of Object.entries(raw.entryDays)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !bucket || typeof bucket !== 'object') continue
      const row = {}
      for (const [key, count] of Object.entries(bucket)) {
        const c = Math.max(0, Math.floor(Number(count) || 0))
        if (c > 0) row[key] = c
      }
      if (Object.keys(row).length) out.entryDays[day] = row
    }
  }
  /* 整块文本（人设 / 自我记忆）的注入次数：它们不是「条目」，单独记一册 */
  if (raw.texts && typeof raw.texts === 'object') {
    for (const [name, value] of Object.entries(raw.texts)) {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(name) || !value || typeof value !== 'object') continue
      const days = {}
      if (value.days && typeof value.days === 'object') {
        for (const [day, count] of Object.entries(value.days)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
          const c = Math.max(0, Math.floor(Number(count) || 0))
          if (c > 0) days[day] = c
        }
      }
      out.texts[name] = {
        n: Math.max(0, Math.floor(Number(value.n) || 0)),
        chars: Math.max(0, Math.floor(Number(value.chars) || 0)),
        firstAt: typeof value.firstAt === 'string' ? value.firstAt : '',
        lastAt: typeof value.lastAt === 'string' ? value.lastAt : '',
        days
      }
    }
  }
  out.firstAt = typeof raw.firstAt === 'string' ? raw.firstAt : ''
  out.lastAt = typeof raw.lastAt === 'string' ? raw.lastAt : ''
  return out
}

function dayOffset(ts, deltaDays) {
  const d = new Date(ts)
  d.setHours(12, 0, 0, 0)
  return d.getTime() + deltaDays * DAY_MS
}

/**
 * @param {{ file: string, keepDays?: number, logger?: {warn:(m:string)=>void} }} options
 */
export function openUsage(options = {}) {
  const file = path.resolve(String(options.file || 'usage.json'))
  const keepDays = Number.isFinite(options.keepDays) && options.keepDays > 0
    ? Math.floor(options.keepDays)
    : DEFAULT_KEEP_DAYS
  const logger = options.logger ?? null

  let data = emptyData()
  try {
    if (existsSync(file)) data = normalize(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    logger?.warn?.(`usage.json 读取失败，按空账本继续：${error?.message ?? error}`)
    data = emptyData()
  }

  let dirty = false
  let timer = null
  let lastSaveAt = 0

  function saveNow() {
    if (!dirty) return
    try {
      mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(data), 'utf8')
      renameSync(tmp, file)
      dirty = false
      lastSaveAt = Date.now()
    } catch (error) {
      logger?.warn?.(`usage.json 写入失败：${error?.message ?? error}`)
    }
  }

  function scheduleSave() {
    // 每轮请求都会 record：3 秒内的重复写盘合并成一次
    if (timer) return
    const wait = Math.max(0, 3000 - (Date.now() - lastSaveAt))
    timer = setTimeout(() => {
      timer = null
      saveNow()
    }, wait)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  function prune(now = Date.now()) {
    let removed = 0
    const cutoff = dayKey(now - (keepDays - 1) * DAY_MS)
    for (const key of Object.keys(data.days)) {
      if (key < cutoff) {
        delete data.days[key]
        removed += 1
      }
    }
    const entryCutoff = dayKey(now - (ENTRY_DAYS_KEEP - 1) * DAY_MS)
    for (const key of Object.keys(data.entryDays)) {
      if (key < entryCutoff) {
        delete data.entryDays[key]
        removed += 1
      }
    }
    for (const record of Object.values(data.texts)) {
      for (const key of Object.keys(record.days)) {
        if (key < cutoff) {
          delete record.days[key]
          removed += 1
        }
      }
    }
    if (removed) dirty = true
    return removed
  }

  /**
   * 记一次使用。
   * @param {Array<{section?: string, text?: string}>|string[]} entries 被用上的条目
   * @param {number} amount 命中权重（注入 = 1，搜索命中 = 2，与索引口径一致）
   * @param {{kind?: 'inject'|'search', sessionId?: string, ts?: number}|number} ctx 来源
   */
  function record(entries, amount = 1, ctx = {}) {
    const list = Array.isArray(entries) ? entries : []
    if (!list.length) return 0
    /* 兼容旧调用形态 record(entries, amount, tsNumber) */
    const options = ctx && typeof ctx === 'object' ? ctx : {}
    const ts = typeof ctx === 'number'
      ? ctx
      : Number.isFinite(options.ts) ? options.ts : Date.now()
    const kind = options.kind === 'search' ? 'search' : 'inject'
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : ''
    const weight = Number.isFinite(amount) && amount > 0 ? amount : 1
    const day = dayKey(ts)
    const bucket = data.days[day] ?? (data.days[day] = { n: 0, s: {} })
    const entryBucket = data.entryDays[day] ?? (data.entryDays[day] = {})
    let counted = 0
    for (const item of list) {
      const section = typeof item === 'string' ? item : item?.section
      if (!section) continue
      bucket.n += weight
      bucket.s[section] = (bucket.s[section] ?? 0) + weight
      if (kind === 'inject') {
        bucket.i = (bucket.i ?? 0) + weight
      } else {
        bucket.q = (bucket.q ?? 0) + weight
      }
      const text = typeof item === 'object' ? item?.text : ''
      if (text) {
        const key = entryKey(section, String(text))
        if (key) entryBucket[key] = (entryBucket[key] ?? 0) + weight
      }
      counted += weight
    }
    if (!counted) return 0
    const iso = new Date(ts).toISOString()
    if (sessionId) {
      const session = data.sessions[sessionId] ?? (data.sessions[sessionId] = { n: 0, lastAt: '' })
      session.n += counted
      session.lastAt = iso
      /* 会话只留最近 400 个，防止无限长 */
      const ids = Object.keys(data.sessions)
      if (ids.length > SESSION_KEEP) {
        ids
          .sort((a, b) => String(data.sessions[a].lastAt).localeCompare(String(data.sessions[b].lastAt)))
          .slice(0, ids.length - SESSION_KEEP)
          .forEach((id) => { delete data.sessions[id] })
      }
    }
    if (!data.firstAt) data.firstAt = iso
    data.lastAt = iso
    dirty = true
    scheduleSave()
    return counted
  }

  /* 同一轮里 systemPrompt 可能被取多次，1.5 秒内的重复只算一次 */
  const textSeen = new Map()

  /**
   * 记一次「整块文本」的注入：人设、自我记忆（记忆包正文）这类不拆成条目的材料。
   * 它们每轮都会被铺进提示词，所以频率就是「这条材料今天被用了几轮」。
   * @param {string} name 账本里的名字（identity / persona / ...）
   * @param {number} ts 注入时刻
   * @param {number} chars 这次实际注入的字数（0 = 没注入，只记次数）
   */
  function recordText(name, ts = Date.now(), chars = 0) {
    const id = String(name || '')
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) return 0
    const now = Number.isFinite(ts) ? ts : Date.now()
    const last = textSeen.get(id) ?? 0
    if (now - last < 1500) return 0
    textSeen.set(id, now)
    const record = data.texts[id] ?? (data.texts[id] = { n: 0, chars: 0, firstAt: '', lastAt: '', days: {} })
    const day = dayKey(now)
    record.n += 1
    const size = Math.max(0, Math.floor(Number(chars) || 0))
    if (size > 0) record.chars = size
    record.days[day] = (record.days[day] ?? 0) + 1
    const iso = new Date(now).toISOString()
    if (!record.firstAt) record.firstAt = iso
    record.lastAt = iso
    if (!data.firstAt) data.firstAt = iso
    data.lastAt = iso
    dirty = true
    scheduleSave()
    return 1
  }

  /** 某天这桶里「排除若干分区后」的次数 */
  function countOf(bucket, exclude) {
    if (!bucket) return 0
    if (!exclude || !exclude.length) return Number(bucket.n) || 0
    let n = 0
    for (const [section, count] of Object.entries(bucket.s ?? {})) {
      if (exclude.includes(section)) continue
      n += Number(count) || 0
    }
    return n
  }

  function sectionTotals(days = 0, now = Date.now(), exclude = []) {
    const from = days > 0 ? dayKey(now - (days - 1) * DAY_MS) : ''
    const totals = {}
    for (const [key, bucket] of Object.entries(data.days)) {
      if (from && key < from) continue
      for (const [section, count] of Object.entries(bucket.s ?? {})) {
        if (exclude.includes(section)) continue
        totals[section] = (totals[section] ?? 0) + count
      }
    }
    return totals
  }

  /**
   * 给面板用的快照：今天 / 近 7 天 / 近 30 天 / 全部 + 日序列 + 月序列 + 会话分布。
   * @param {{days?: number, months?: number, exclude?: string[], now?: number}} opts
   */
  function snapshot(opts = {}) {
    const now = Number.isFinite(opts.now) ? opts.now : Date.now()
    const days = Math.max(1, Math.min(730, Number(opts.days) || 90))
    const months = Math.max(1, Math.min(60, Number(opts.months) || 12))
    const exclude = Array.isArray(opts.exclude) ? opts.exclude.filter(Boolean) : []

    let total = 0
    for (const bucket of Object.values(data.days)) total += countOf(bucket, exclude)

    const today = dayKey(now)
    const daySeries = []
    let week = 0
    let month30 = 0
    for (let i = days - 1; i >= 0; i -= 1) {
      const key = dayKey(dayOffset(now, -i))
      const n = countOf(data.days[key], exclude)
      daySeries.push({ date: key, n })
      if (i < 7) week += n
      if (i < 30) month30 += n
    }

    const monthSeries = []
    for (let i = months - 1; i >= 0; i -= 1) {
      const d = new Date(now)
      d.setDate(1)
      d.setHours(12, 0, 0, 0)
      d.setMonth(d.getMonth() - i)
      const key = monthKey(d.getTime())
      let n = 0
      for (const [day, bucket] of Object.entries(data.days)) {
        if (day.startsWith(key)) n += countOf(bucket, exclude)
      }
      monthSeries.push({ month: key, n })
    }

    const allSections = sectionTotals(0, now, exclude)
    const recentSections = sectionTotals(30, now, exclude)

    /* 近 30 天里每条记忆被用了几次：面板要和索引的「全时段次数」并排看 */
    const entryRecent = {}
    for (let i = 29; i >= 0; i -= 1) {
      const key = dayKey(dayOffset(now, -i))
      for (const [entry, count] of Object.entries(data.entryDays[key] ?? {})) {
        entryRecent[entry] = (entryRecent[entry] ?? 0) + count
      }
    }

    /* 每个会话用掉了多少次（占比就是「这个会话里记忆被用到的概率」的近似） */
    let sessionTotal = 0
    for (const session of Object.values(data.sessions)) sessionTotal += Number(session.n) || 0
    const sessions = Object.entries(data.sessions)
      .map(([id, value]) => ({
        id,
        n: Number(value.n) || 0,
        lastAt: value.lastAt || '',
        share: sessionTotal > 0 ? (Number(value.n) || 0) / sessionTotal : 0
      }))
      .sort((a, b) => b.n - a.n)
      .slice(0, 12)

    /* 整块文本（人设 / 自我记忆）的注入频率：今天 / 近 7 天 / 近 30 天 / 全时段 + 日序列 */
    const texts = Object.entries(data.texts)
      .map(([id, record]) => {
        const series = []
        let weekN = 0
        let monthN = 0
        for (let i = days - 1; i >= 0; i -= 1) {
          const key = dayKey(dayOffset(now, -i))
          const n = Number(record.days?.[key]) || 0
          series.push({ date: key, n })
          if (i < 7) weekN += n
          if (i < 30) monthN += n
        }
        return {
          id,
          total: Number(record.n) || 0,
          today: Number(record.days?.[today]) || 0,
          week: weekN,
          month: monthN,
          activeDays: Object.keys(record.days ?? {}).length,
          chars: Number(record.chars) || 0,
          firstAt: record.firstAt || '',
          lastAt: record.lastAt || '',
          days: series
        }
      })
      .sort((a, b) => b.total - a.total)

    return {
      total,
      today: countOf(data.days[today], exclude),
      week,
      month: month30,
      activeDays: Object.values(data.days).filter((b) => countOf(b, exclude) > 0).length,
      firstAt: data.firstAt,
      lastAt: data.lastAt,
      days: daySeries,
      months: monthSeries,
      bySection: Object.entries(allSections)
        .map(([section, n]) => ({ section, n, recent: recentSections[section] ?? 0 }))
        .sort((a, b) => b.n - a.n),
      bySection30: Object.entries(recentSections)
        .map(([section, n]) => ({ section, n }))
        .sort((a, b) => b.n - a.n),
      entryRecent,
      sessions,
      sessionTotal,
      texts,
      exclude
    }
  }

  function close() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    saveNow()
  }

  return { file, record, recordText, snapshot, prune, flush: saveNow, close, data: () => data }
}
