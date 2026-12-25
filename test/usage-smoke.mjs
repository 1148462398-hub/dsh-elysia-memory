/**
 * 本地自检：使用频率账本（lib/usage.js）+ MemoryStore 的 onUsage 接线。
 * 用法：node test/usage-smoke.mjs
 */
import path from 'node:path'
import os from 'node:os'
import { promises as fsp } from 'node:fs'
import { writeFileSync } from 'node:fs'

import { openUsage, dayKey, monthKey } from '../lib/usage.js'
import { MemoryStore, entryLine, parseEntries } from '../lib/store.js'
import { entryKey } from '../lib/entryindex.js'

const root = path.join(os.tmpdir(), `usage-smoke-${Date.now()}`)
const problems = []
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

const logger = { info() {}, warn() {}, error() {} }
const DAY = 86_400_000

console.log('1) 账本基本计数')
const usageFile = path.join(root, 'usage.json')
{
  const usage = openUsage({ file: usageFile, keepDays: 30, logger })
  const yesterday = Date.now() - DAY
  usage.record([{ section: 'lessons' }, { section: 'lessons' }, { section: 'methods' }], 1, yesterday)
  usage.record([{ section: 'requirements' }], 1, Date.now())

  const snap = usage.snapshot({ days: 30, months: 2 })
  check('今天 = 1', snap.today === 1, String(snap.today))
  const yKey = dayKey(yesterday)
  const yRow = snap.days.find((d) => d.date === yKey)
  check('昨天桶 = 3', yRow && yRow.n === 3, JSON.stringify(yRow))
  check('日序列长度 = 30', snap.days.length === 30, String(snap.days.length))
  check('月序列长度 = 2', snap.months.length === 2, String(snap.months.length))
  check('最后一个月是本月', snap.months[snap.months.length - 1].month === monthKey(), JSON.stringify(snap.months))
  check('近 7 天 = 4', snap.week === 4, String(snap.week))
  check('总数 = 4', snap.total === 4, String(snap.total))
  check('活跃天数 = 2', snap.activeDays === 2, String(snap.activeDays))
  const lessons = snap.bySection.find((r) => r.section === 'lessons')
  check('lessons 分区 = 2', lessons && lessons.n === 2, JSON.stringify(lessons))
  const req30 = snap.bySection.find((r) => r.section === 'requirements')
  check('requirements 近 30 天 = 1', req30 && req30.recent === 1, JSON.stringify(req30))

  usage.record([{ section: 'docs' }], 2)
  const snap2 = usage.snapshot({ days: 7 })
  check('权重 2 生效（今天 = 3）', snap2.today === 3, String(snap2.today))

  usage.close()
}

console.log('2) 落盘与重载')
{
  const usage = openUsage({ file: usageFile, keepDays: 30, logger })
  const snap = usage.snapshot({ days: 30 })
  check('重开后总数仍在 = 6', snap.total === 6, String(snap.total))
  check('days 非空', Object.keys(usage.data().days).length >= 2, String(Object.keys(usage.data().days).length))
  usage.close()
}

console.log('3) 过期清理')
{
  const usage = openUsage({ file: usageFile, keepDays: 5, logger })
  usage.record([{ section: 'lessons' }], 1, Date.now() - 40 * DAY)
  const removed = usage.prune()
  check('清理掉了 1 个旧日桶', removed === 1, String(removed))
  const snap = usage.snapshot({ days: 30 })
  check('旧桶不再计入', snap.total === 6, String(snap.total))
  usage.close()
}

console.log('4) 坏文件不抛')
{
  const bad = path.join(root, 'bad.json')
  writeFileSync(bad, '{ not json', 'utf8')
  let threw = false
  try {
    const usage = openUsage({ file: bad, logger })
    const snap = usage.snapshot()
    check('坏文件按空账本处理', snap.total === 0, String(snap.total))
    usage.close()
  } catch {
    threw = true
  }
  check('坏文件不抛异常', !threw)
}

console.log('5) MemoryStore 接线：注入与搜索都记一笔')
{
  const dirA = path.join(root, 'A')
  const dirB = path.join(root, 'B')
  await fsp.mkdir(dirA, { recursive: true })
  await fsp.mkdir(dirB, { recursive: true })
  const primary = path.join(dirA, 'MEMORY.md')
  const mirror = path.join(dirB, 'MEMORY.md')
  const calls = []
  const store = new MemoryStore({
    primaryPath: primary,
    mirrorPath: mirror,
    logger,
    onUsage: (entries, amount) => {
      calls.push({ sections: entries.map((e) => e.section), amount })
    }
  })
  store.bootstrapSync()
  await store.appendEntry('lessons', entryLine('统计接线测试：命中要记账', '测试'), { scope: 'global' })
  await store.reload(true)

  const row = store.view().sections.lessons.split('\n').find((l) => l.includes('统计接线测试'))
  check('条目已落盘', Boolean(row), row ?? '(none)')
  /* 落盘后的正文带时间戳与注记，后面的 key 必须用解析出来的文本，不能用原文 */
  const stored = parseEntries(row)[0].text

  const before = calls.length
  store.touchEntries([{ section: 'lessons', text: stored }], 1)
  check('touchEntries 触发 onUsage', calls.length === before + 1, `${before} -> ${calls.length}`)
  const injected = calls[calls.length - 1]
  check('注入权重 = 1', injected && injected.amount === 1, JSON.stringify(injected))
  check('注入带上分区', injected && injected.sections.includes('lessons'), JSON.stringify(injected))

  const hits = store.search('统计接线', { includeArchive: false })
  check('搜索有命中', Array.isArray(hits.hits) && hits.hits.length > 0, JSON.stringify(hits.hits?.length))
  const searchCall = calls[calls.length - 1]
  check('搜索权重 = 2', searchCall && searchCall.amount === 2, JSON.stringify(searchCall))

  const key = entryKey('lessons', stored)
  const rec = store.index.get(key)
  check('索引 hits 累加 = 3', Number(rec?.hits) === 3, JSON.stringify(rec?.hits))
  check('索引有 lastHit', Boolean(rec?.lastHit), JSON.stringify(rec?.lastHit))
  check('索引注入次数 = 1', Number(rec?.injHits) === 1, JSON.stringify(rec?.injHits))
  check('索引搜索次数 = 2', Number(rec?.searchHits) === 2, JSON.stringify(rec?.searchHits))
  check('索引有 lastInject', Boolean(rec?.lastInject), JSON.stringify(rec?.lastInject))
  check('索引有 lastSearch', Boolean(rec?.lastSearch), JSON.stringify(rec?.lastSearch))
}

console.log('6) 会话账本与分区排除')
{
  const usage = openUsage({ file: usageFile, keepDays: 30, logger })
  usage.record([{ section: 'lessons', text: '会话测试条目' }], 1, { kind: 'inject', sessionId: 'session-abcd' })
  usage.record([{ section: 'lessons', text: '会话测试条目' }], 2, { kind: 'search', sessionId: 'session-abcd' })
  usage.record([{ section: 'sessions', text: '自动流水' }], 1, { kind: 'inject', sessionId: 'session-efgh' })

  const snap = usage.snapshot({ days: 30, months: 2, exclude: ['requests', 'sessions'] })
  const abcd = snap.sessions.find((s) => s.id === 'session-abcd')
  check('会话记账 = 3', abcd && abcd.n === 3, JSON.stringify(abcd))
  check('会话占比 = 0.75', abcd && Math.abs(abcd.share - 0.75) < 1e-6, JSON.stringify(abcd?.share))
  check('最多给 12 个会话', snap.sessions.length <= 12, String(snap.sessions.length))
  check('排除分区后不计流水', !snap.bySection.some((r) => r.section === 'sessions'), JSON.stringify(snap.bySection))
  check('entryRecent 有这一条', Number(snap.entryRecent[entryKey('lessons', '会话测试条目')]) > 0, JSON.stringify(Object.keys(snap.entryRecent).length))
  const raw = usage.snapshot({ days: 30, months: 2 })
  check('不排除时流水算进来', raw.bySection.some((r) => r.section === 'sessions'), JSON.stringify(raw.bySection))
  usage.close()
}

console.log('7) 整块文本（人设 / 自我记忆）的注入频率')
{
  const usage = openUsage({ file: usageFile, keepDays: 30, logger })
  const t0 = Date.now()
  check('第一次记 identity', usage.recordText('identity', t0, 61000) === 1, 'recordText 返回 0')
  check('1.5 秒内重复不算', usage.recordText('identity', t0 + 300, 61000) === 0, '重复被计入')
  check('过了窗口再记一次', usage.recordText('identity', t0 + 2400, 61000) === 1, '第二次没记上')
  check('persona 单独成册', usage.recordText('persona', t0 + 2500, 3800) === 1, 'persona 没记上')
  check('非法名字拒绝', usage.recordText('Bad Name!', t0 + 5000, 1) === 0, '非法名字被接受')

  const snap = usage.snapshot({ days: 30, months: 2 })
  const identity = Array.isArray(snap.texts) ? snap.texts.find((t) => t.id === 'identity') : null
  const persona = Array.isArray(snap.texts) ? snap.texts.find((t) => t.id === 'persona') : null
  check('texts 里有 identity', Boolean(identity), JSON.stringify(snap.texts?.map((t) => t.id)))
  check('identity 总次数 = 2', identity && identity.total === 2, JSON.stringify(identity?.total))
  check('identity 今日 = 2', identity && identity.today === 2, JSON.stringify(identity?.today))
  check('identity 近 7 天 = 2', identity && identity.week === 2, JSON.stringify(identity?.week))
  check('identity 注入字数 = 61000', identity && identity.chars === 61000, JSON.stringify(identity?.chars))
  check('identity 日序列 30 天', identity && identity.days.length === 30, JSON.stringify(identity?.days?.length))
  check('persona 总次数 = 1', persona && persona.total === 1, JSON.stringify(persona?.total))
  check('persona 注入字数 = 3800', persona && persona.chars === 3800, JSON.stringify(persona?.chars))
  check('活跃天数 = 1', identity && identity.activeDays === 1, JSON.stringify(identity?.activeDays))
  usage.close()

  /* 落盘再读回来：整块文本的账本要能被持久化 */
  const reloaded = openUsage({ file: usageFile, keepDays: 30, logger })
  const again = reloaded.snapshot({ days: 30, months: 2 }).texts.find((t) => t.id === 'identity')
  check('重载后 identity 还在', again && again.total === 2, JSON.stringify(again?.total))
  check('重载后字数还在', again && again.chars === 61000, JSON.stringify(again?.chars))
  reloaded.close()
}

await fsp.rm(root, { recursive: true, force: true }).catch(() => {})

console.log('')
if (problems.length) {
  console.log(`FAILED ${problems.length}: ${problems.join(' / ')}`)
  process.exitCode = 1
} else {
  console.log('ALL OK')
}
