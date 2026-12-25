/**
 * 本地自检：主动引用（lib/relevance.js）。
 * 用法：node test/relevance-smoke.mjs
 *
 * 这套测的是「提示词里那 150–300 字到底从哪来」，不是測语气好坏——
 * 语气测不了，但「该引相关的」「无关就该引性格」「字数别超」能测。
 */
import { readFileSync, existsSync } from 'node:fs'

import {
  LIVE_BUDGET,
  LEXICON,
  queryTokens,
  topicTokens,
  scoreFor,
  weightedScore,
  pickRelevant,
  buildVoiceBank,
  rotate,
  mineLexicon,
  buildLiveContext
} from '../lib/relevance.js'
import { parseSections } from '../lib/store.js'

const problems = []
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

/* ------------------------------------------------------------------ */
console.log('1) 分词：ASCII 整词 + 中文 2-gram，虚词与单字全丢')
{
  const tokens = queryTokens('把 dsh-shared-memory 插件的 relevance.js 改一下')
  check('ASCII 整词保留', tokens.includes('dsh-shared-memory'), tokens.join(','))
  check('文件名保留（含点）', tokens.some((t) => t.startsWith('relevance')), tokens.join(','))
  check('中文 2-gram 有「插件」', tokens.includes('插件'), tokens.join(','))
  check('没有单字虚词', !tokens.some((t) => t.length === 1), tokens.join(','))
  check('没有「的」开头的碎片', !tokens.some((t) => t.startsWith('的')), tokens.join(','))
  const capped = queryTokens('一'.repeat(200), 5)
  check('max 生效', capped.length <= 5, String(capped.length))
  check('空输入不炸', queryTokens('').length === 0 && queryTokens(null).length === 0)
}

/* ------------------------------------------------------------------ */
console.log('2) 话题词剔掉人名：名字不是话题')
{
  const all = queryTokens('爱莉希雅你说说芽衣这个人怎么样')
  const topic = topicTokens('爱莉希雅你说说芽衣这个人怎么样')
  check('原始词里有「爱莉」', all.includes('爱莉'), all.join(','))
  check('话题词里没有「爱莉」', !topic.includes('爱莉'), topic.join(','))
  check('话题词里没有「希雅」', !topic.includes('希雅'), topic.join(','))
  check('话题词里没有「芽衣」', !topic.includes('芽衣'), topic.join(','))
  check('话题词比原始少', topic.length < all.length, `${topic.length}/${all.length}`)
}

/* ------------------------------------------------------------------ */
console.log('3) 打分与选条：命中多的排前面，流水区一律跳过')
{
  const tokens = ['插件', '面板', '提示词']
  check('scoreFor 计数', scoreFor('插件面板的提示词', tokens) === 3, String(scoreFor('插件面板的提示词', tokens)))

  const entries = [
    { section: 'lessons', text: '插件面板显示命中 0 时先看宿主启动时间', ts: '2026-11-01' },
    { section: 'methods', text: '插件面板的提示词按权重排序，权重靠注入次数累加', ts: '2026-11-02' },
    { section: 'requirements', text: '今天中午吃了面', ts: '2026-11-03' },
    { section: 'requests', text: '插件面板 插件面板 插件面板', ts: '2026-11-04' },
    { section: 'sessions', text: '插件面板', ts: '2026-11-05' },
    { section: 'docs', text: '插件面板', ts: '2026-11-06' }
  ]
  const got = pickRelevant(entries, tokens, { limit: 3, minScore: 2 })
  check('命中 2 条（流水与无关都被挡）', got.length === 2, String(got.length))
  check('分高的在前', got[0].section === 'methods', JSON.stringify(got.map((x) => x.section)))
  check('每条截到 70 字内', got.every((x) => x.text.length <= 70), JSON.stringify(got.map((x) => x.text.length)))
  check('不带 requests', !got.some((x) => x.section === 'requests'))
  check('不带 sessions', !got.some((x) => x.section === 'sessions'))
  check('不带 docs', !got.some((x) => x.section === 'docs'))

  const none = pickRelevant(entries, [], { minScore: 2 })
  check('空 tokens 返回空', none.length === 0, String(none.length))
  const low = pickRelevant(entries, ['面'], { minScore: 1 })
  check('minScore 可调', low.length >= 1, String(low.length))

  /*
   * 记忆条目的格式是 `结论 ｜ 触发场景`。只出现在「｜」之后的词要打折：
   * 实测「侧边栏面板怎么改颜色」时，cad-draw 那条只因为后半段用户原话里
   * 有「侧边栏里的页面…」就被顶到第一，其实它在讲启动路径不是配色。
   */
  const w = new Map([['侧边', 3]])
  const main = weightedScore('侧边栏面板的配色改成粉色', w)
  const aside = weightedScore('插件新增可配置启动路径 ｜ 用户说侧边栏里的页面没有设置', w)
  check('结论段的词权重更高', main > aside, `${main} vs ${aside}`)
  check('只有场景段时打折到 1 以下', aside > 0 && aside < 3, String(aside))
}

/* ------------------------------------------------------------------ */
console.log('4) 说话方式库：只收台词行，旁白与括号心理活动不要')
{
  const text = [
    '## 二、口头禅与语言习惯',
    '- 「我是爱莉希雅，如你所见，是一位人如其名的美丽少女。」',
    '- 这一行不是台词，应该被跳过',
    '## 五、情绪表达方式',
    '- 「哎呀，看到美少女突然来访，比起惊讶，要表现得更开心一些才行哦？」',
    '- 「（哎呀，这边在聊女孩子的话题呢，我就不去打扰啦。）」',
    '- 「太短」',
    '- **问句 / 征询语气**（含「？」「吗」「呢」「吧」）占 **52.1%**',
    '- 「同样的，你也是独一无二的你，为什么一定要成为「爱莉希雅」呢？」  <sub>出处里也可能有「引号」</sub>',
    '## 六、高频短语 TOP 50',
    '- 「这一章的引号不该被收进来，因为标题不含说话风格」'
  ].join('\n')
  const bank = buildVoiceBank(text)
  check('收进 3 句', bank.length === 3, JSON.stringify(bank.map((b) => b.quote.slice(0, 10))))
  check('跳过非台词行', !bank.some((b) => b.quote.includes('不是台词')))
  check('跳过括号旁白', !bank.some((b) => b.quote.startsWith('（')))
  check('跳过过短的', !bank.some((b) => b.quote === '太短'))
  // 统计行里一排并列的短引号不是台词，贪婪匹配会把它整串收进来
  check('跳过并列引号串', !bank.some((b) => b.quote.includes('」「')), JSON.stringify(bank.map((b) => b.quote)))
  // 台词里可以套内层引号，得一直取到行内最后一个 」
  check('嵌套引号取全句', bank.some((b) => b.quote === '同样的，你也是独一无二的你，为什么一定要成为「爱莉希雅」呢？'), JSON.stringify(bank.map((b) => b.quote)))
  check('只收风格章', bank.every((b) => /口头禅|情绪表达/.test(b.chapter)), JSON.stringify(bank.map((b) => b.chapter)))
}

/* ------------------------------------------------------------------ */
console.log('5) 轮换：同 seed 同结果，不同 seed 换一批，且不重复')
{
  const list = Array.from({ length: 20 }, (_, i) => `w${i}`)
  const a = rotate(list, 3, 5)
  const b = rotate(list, 3, 5)
  const c = rotate(list, 4, 5)
  check('同 seed 稳定', JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a))
  check('换 seed 换一批', JSON.stringify(a) !== JSON.stringify(c), `${a} vs ${c}`)
  check('取够数量', a.length === 5, String(a.length))
  check('不重复', new Set(a).size === a.length, JSON.stringify(a))
  check('长度不足时全取', rotate(['x', 'y'], 0, 5).length === 2)
  check('空表安全', rotate([], 0, 2).length === 0 && rotate(null, 0, 2).length === 0)
}

/* ------------------------------------------------------------------ */
console.log('6) 扩展词库：内置表干净，挖词器能滤掉碎片')
{
  check('内置词表非空', LEXICON.length >= 80, String(LEXICON.length))
  check('没有单字', LEXICON.every((w) => w.length === 2), LEXICON.filter((w) => w.length !== 2).join(','))
  check('没有虚词', !LEXICON.includes('没有') && !LEXICON.includes('知道'), '含功能性词')
  check('没有专名碎片', !LEXICON.includes('世乐') && !LEXICON.includes('爱佑'), '含专名碎片')
  check('词表去重', new Set(LEXICON).size === LEXICON.length)

  const sample = [
    '「往世乐土的故事，我来讲给你听。」',
    '「往世乐土的故事，我来讲给你听。」',
    '「往世乐土的故事，真好看呢。」',
    '「愿掠集之兽爱佑其身，赐予空梦的自由。」',
    '「愿掠集之兽爱佑其身，赐予浮生的坚忍。」',
    '「愿掠集之兽爱佑其身，赐予繁星的纯真。」'
  ].join('\n')
  const mined = mineLexicon(sample, { minQuotes: 3, limit: 40 })
  check('跨词边界碎片被滤（世乐）', !mined.includes('世乐'), mined.join(','))
  check('功能性词组被滤（没有/知道）', !mined.includes('没有') && !mined.includes('知道'))
  check('低于 minQuotes 的丢掉', mined.length > 0 && mined.length <= 40, String(mined.length))
}

/* ------------------------------------------------------------------ */
console.log('7) 组装：相关→记忆，无关→语气，字数有上限')
{
  const identityText = [
    '## 五、情绪表达方式',
    '- 「哎呀，怎么了？是这里让你觉得寂寞了吗？」',
    '- 「猜错啦！要不要再猜一次呢？」',
    '- 「唔……还是算了吧！总觉得由你来描述，会变成很奇怪的东西。」',
    '- 「同样的，你也是独一无二的你，为什么一定要成为别人呢？」',
    '- 「在这里待了这么久，熟悉了每个地方后，再次回到起点，一定也会触景生情的。」'
  ].join('\n')
  const entries = [
    { section: 'lessons', text: '插件面板显示命中 0 时先比对宿主启动时间与文件 mtime，否则看到的是旧代码', ts: '2026-11-01' },
    { section: 'requirements', text: '人设注入要短，每次引用的字数不能太多免得占上下文', ts: '2026-11-02' },
    { section: 'methods', text: '无关时改引性格与说话方式，不要硬凑记忆', ts: '2026-11-03' }
  ]

  const rel = buildLiveContext({ entries, identityText, queryText: '插件面板命中总是 0 怎么办', seed: 1 })
  check('相关时走记忆模式', rel.mode === 'memory', rel.mode)
  check('挑到了条目', rel.hits >= 1, String(rel.hits))
  check('引用块含分区标签', /^#### 这轮可能用得上/.test(rel.block), rel.block.slice(0, 40))
  check('引用块不含头部大段', !rel.block.includes('记忆使用协议'))

  const voice = buildLiveContext({ entries, identityText, queryText: '今天天气怎么样', seed: 1 })
  check('无关时走语气模式', voice.mode === 'voice', voice.mode)
  check('语气模式给台词', voice.block.includes('「'), voice.block.slice(0, 60))
  check('语气模式说明不是复读', voice.block.includes('不是要你复读'), voice.block.slice(-40))

  const differentSeed = buildLiveContext({ entries, identityText, queryText: '今天天气怎么样', seed: 7 })
  check('不同轮次换句子', differentSeed.block !== voice.block, 'seed 1 与 7 抽到同一对')

  const tiny = buildLiveContext({ entries, identityText, queryText: '插件面板命中总是 0 怎么办', seed: 1, budget: 60 })
  check('预算小就少引', tiny.block.length <= 60 + 120, String(tiny.block.length))

  check('字数上限', rel.block.length <= LIVE_BUDGET + 120, String(rel.block.length))
  check('换词一行有 8 个词', rel.words.split('、').length === 8, rel.words)
  check('换词随 seed 变化',
    buildLiveContext({ entries, identityText, queryText: 'x', seed: 1 }).words !==
      buildLiveContext({ entries, identityText, queryText: 'x', seed: 2 }).words)
  check('空输入也不炸', typeof buildLiveContext({}).block === 'string')
  check('没有条目也给出语气块', buildLiveContext({ identityText, queryText: '随便聊聊' }).mode === 'voice')
  check('什么都没有时安全', buildLiveContext({ queryText: '随便聊聊' }).mode === 'none')
}

/* ------------------------------------------------------------------ */
console.log('8) 真记忆实测：能挑到、不挑流水、总字数可控')
{
  const file = 'C:/Users/123/.dsh/dsh-shared-memory/MEMORY.md'
  if (!existsSync(file)) {
    console.log('  skip 本机没有记忆文件')
  } else {
    const sections = parseSections(readFileSync(file, 'utf8'))
    const entries = []
    for (const section of ['lessons', 'methods', 'corrections', 'requirements']) {
      const body = String(sections[section] ?? '')
      for (const line of body.split('\n')) {
        const m = line.match(/^- (?:\[[^\]]*\]\s*)?(.+)$/)
        if (m && m[1].length > 8) entries.push({ section, text: m[1], ts: '' })
      }
    }
    check('真记忆条目 > 50', entries.length > 50, String(entries.length))
    const rel = buildLiveContext({
      entries,
      identityText: String(sections.identity ?? ''),
      queryText: '插件面板的统计页面显示不对，命中次数一直是 0',
      seed: 2
    })
    check('真问题命中记忆', rel.mode === 'memory', `${rel.mode} / hits ${rel.hits}`)
    check('真记忆块不超 420 字', rel.block.length <= 420, String(rel.block.length))
    check('真记忆块里没有 requests 标签', !rel.block.includes('[requests]'), rel.block.slice(0, 80))
  }
}

/* ------------------------------------------------------------------ */
console.log('')
if (problems.length) {
  console.log(`FAILED ${problems.length} 项：${problems.join('；')}`)
  process.exit(1)
}
console.log('ALL OK')
