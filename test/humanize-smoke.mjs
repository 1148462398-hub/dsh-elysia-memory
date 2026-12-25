/**
 * test/humanize-smoke.mjs —— 「去 AI 味」层的自检
 *
 * 不联网、不写记忆文件，纯函数测试，随时可跑：
 *   node test/humanize-smoke.mjs
 *
 * 守的是两件事：
 *   1. **该抓的抓得到**：典型大模型八股必须被点名，且能说清踩了哪一条
 *   2. **不该杀的不杀**：人设里的口癖、方言、短句、破折号不是 AI 味，
 *      误杀等于把人味一起去掉——那是比不做还糟的结果
 */
import assert from 'node:assert/strict'
import {
  detectSlop,
  endingSignature,
  lastSentence,
  repetitionOf,
  pickClosingVariant,
  buildAntiSlopRules,
  slopFeedback,
  slopLineForSpeech,
  CLOSING_VARIANTS,
  SLOP_CLOSERS,
  SLOP_OPENERS
} from '../lib/humanize.js'
import { buildPersonaPrompt } from '../lib/prompt.js'

let passed = 0
function ok(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    console.error(`FAIL  ${name}\n      ${error?.message ?? error}`)
    process.exitCode = 1
  }
}

/* ---------- 样本 ---------- */

/** 典型大模型八股：黑话 + 填充词 + 对偶句 + 套路收尾，一次性踩满 */
const AI_TEXT = `
值得注意的是，本次升级不仅是功能层面的迭代，而是对用户体验的全面重塑。
首先，我们打通了从感知到转化的全链路闭环；其次，通过多维度协同实现了效率、
体验与安全的平衡；最后，这套方案具有里程碑意义。
希望以上内容对您有所帮助，如果还有问题，欢迎随时提问。
`

/** 真人写法：有口癖、有短句、有具体锚点、说完就停 */
const HUMAN_TEXT = `
那个 token 我又试了一遍，还是 403 呢。
不是权限问题哦——我看了响应头，是 npm 拦 Automation 类型。
你换 Granular 再发一次就行啦，我在这边等着看。
`

/** 爱莉希雅的原句（带破折号、省略号、口癖，绝不能判成 AI 味） */
const ELYSIA_TEXT = '哎呀，也不是什么不能说的秘密——只是我还想多欣赏一会儿你好奇的表情呢？'

/* ---------- 1. 抓得到 ---------- */

ok('典型八股：命中多类、分数够高', () => {
  const r = detectSlop(AI_TEXT)
  assert.ok(r.score >= 0.5, `score 应 >= 0.5，实际 ${r.score}`)
  const kinds = new Set(r.hits.map((h) => h.kind))
  for (const want of ['filler', 'closer', 'antithesis', 'triad', 'threesome']) {
    assert.ok(kinds.has(want), `应命中 ${want}，实际命中 ${[...kinds].join(',')}`)
  }
})

ok('每条命中都带原因（运行时提醒要用它点名）', () => {
  const r = detectSlop(AI_TEXT)
  for (const h of r.hits) {
    assert.ok(h.why && h.why.length >= 6, `命中项缺 why：${JSON.stringify(h)}`)
  }
})

ok('客服开场单独识别', () => {
  const r = detectSlop('好的，没问题！我来帮你看看这个问题怎么处理。')
  assert.ok(r.hits.some((h) => h.kind === 'opener'), '客服开场应被识别')
})

ok('用户点名的几句全部在表里', () => {
  for (const p of ['工作做完了', '这样够不够', '你看行不行']) {
    assert.ok(SLOP_CLOSERS.includes(p), `${p} 应该在 SLOP_CLOSERS 里`)
  }
})

/* ---------- 2. 不该杀的不杀 ---------- */

ok('真人写法：不命中开场/收尾套话', () => {
  const r = detectSlop(HUMAN_TEXT)
  assert.ok(!r.hits.some((h) => h.kind === 'opener' || h.kind === 'closer'), JSON.stringify(r.hits))
  assert.ok(r.score < 0.5, `真人样本分数应 < 0.5，实际 ${r.score}`)
})

ok('爱莉希雅原句：破折号与省略号不算 AI 味', () => {
  const r = detectSlop(ELYSIA_TEXT)
  assert.equal(r.hits.length, 0, `不该命中，实际：${JSON.stringify(r.hits)}`)
  assert.equal(r.score, 0)
})

ok('短回复从轻处理（一句话没有结构可言）', () => {
  const r = detectSlop('好呀')
  assert.equal(r.hits.length, 0)
})

/* ---------- 3. 收尾变奏 ---------- */

ok('变奏池：连续 8 轮覆盖全部结构，且相邻不同', () => {
  const seen = []
  for (let i = 0; i < CLOSING_VARIANTS.length; i += 1) {
    const v = pickClosingVariant(i)
    if (seen.length) assert.notEqual(seen[seen.length - 1].index, v.index, '相邻两轮不能同一种收尾')
    seen.push(v)
  }
  assert.equal(new Set(seen.map((v) => v.index)).size, CLOSING_VARIANTS.length)
})

ok('变奏池条目描述的是结构，不是话术模板', () => {
  for (const v of CLOSING_VARIANTS) {
    assert.ok(/[：:]/.test(v), `条目应形如「名字：做法」，实际「${v}」`)
    assert.ok(!/说「/.test(v), `不要给可直接照抄的例句：「${v}」`)
  }
})

/* ---------- 4. 收尾同构检测 ---------- */

ok('endingSignature：同样以「呢？」收尾得到同一指纹', () => {
  const a = endingSignature('我试过了呢？')
  const b = endingSignature('这个我没意见呢？')
  assert.equal(a.split(':')[0], 'Q')
  assert.equal(a, b)
})

ok('endingSignature：长短档位要分开（不是同一个收尾形状）', () => {
  const short = endingSignature('我试过了呢？')
  const long = endingSignature('我把那九个吃资源的进程都降成 Idle 了，现在再看一眼吧？')
  assert.notEqual(short.split(':')[2], long.split(':')[2])
})

ok('endingSignature：陈述句与问句要分开', () => {
  assert.notEqual(endingSignature('我试过了。').split(':')[0], endingSignature('我试过了？').split(':')[0])
})

ok('repetitionOf：三轮同一形状就报出来', () => {
  const r = repetitionOf(['搞定了呢？', '都接好了呢？', '已经跑通了呢？'])
  assert.equal(r.total, 3)
  assert.equal(r.count, 3)
  assert.equal(r.distinct, 1)
})

ok('repetitionOf：三种不同收尾不算重复', () => {
  const r = repetitionOf(['我试过了。', '你要不要看看？', '就这样吧'])
  assert.ok(r.count <= 2, `不该有 3 条重复，实际 ${JSON.stringify(r)}`)
})

/* ---------- 5. 提示词片段 ---------- */

ok('规则块：含具体锚点要求与收尾变奏', () => {
  const closing = pickClosingVariant(3)
  const t = buildAntiSlopRules({ roleName: '爱莉希雅', closing })
  assert.ok(t.includes('具体锚点'), '必须要求具体锚点')
  assert.ok(t.includes(closing.text), '必须带上这一轮的收尾形状')
  assert.ok(t.includes('爱莉希雅'), '必须声明不覆盖人设语气')
  assert.ok(t.includes('去 AI 味是去掉'), '必须写清分寸：不抹掉人设口音')
})

ok('规则块：列出被禁的具体词，而不是一句「请自然一点」', () => {
  const t = buildAntiSlopRules({ closing: pickClosingVariant(0) })
  assert.ok(t.includes('值得注意的是'), '填充词要列出来')
  assert.ok(t.includes('赋能'), '黑话要列出来')
  assert.ok(t.includes(SLOP_OPENERS[0]), '客服开场要列出来')
})

ok('规则块：不给可直接照抄的完整例句', () => {
  const t = buildAntiSlopRules({ closing: pickClosingVariant(1) })
  /* 禁止清单里当然会出现套话本身，但正例不能成句——成句就会被照抄 */
  assert.ok(!/例如：「[^」]{12,}」/.test(t), '不要给长例句')
})

ok('口播片段：一句话压住套话与填充词', () => {
  const t = slopLineForSpeech()
  assert.ok(t.includes('收尾不许是这些'))
  assert.ok(t.includes('工作做完了'))
  assert.ok(t.includes('具体'))
})

/* ---------- 6. 运行时提醒 ---------- */

ok('slopFeedback：点名上一轮的具体问题', () => {
  const fb = slopFeedback(AI_TEXT, { roleName: '爱莉希雅', closing: pickClosingVariant(2) })
  assert.ok(fb.includes('味道跑偏'), '应有提醒标题')
  assert.ok(fb.includes('命中：'), '应点名具体命中')
  assert.ok(fb.includes('爱莉希雅'), '应保留角色名')
  /* 同一类只报一条，不要刷屏 */
  const lines = fb.split('\n').filter((l) => l.startsWith('> - '))
  assert.ok(lines.length <= 3, `最多三条，实际 ${lines.length}`)
})

ok('slopFeedback：干净文本返回空串（不制造噪音）', () => {
  assert.equal(slopFeedback(HUMAN_TEXT), '')
})

ok('slopFeedback：不写死人设口癖（换记忆包也成立）', () => {
  const fb = slopFeedback(AI_TEXT, { roleName: '凯文' })
  assert.ok(!fb.includes('呢/呀/吧/哦/啦'), '提醒里不该出现写死的口癖清单')
  assert.ok(fb.includes('凯文'))
})

/* ---------- 7. 接进 persona ---------- */

const view = {
  sections: {
    persona: '你是爱莉希雅（Elysia），《崩坏3》前文明纪元的天生律者。\n\n凡事听凭心意而为，自由自在的少女。\n'
  }
}

ok('buildPersonaPrompt：默认带上反 AI 味块', () => {
  const t = buildPersonaPrompt(view, { injectChars: 6000 })
  assert.ok(t.includes('反 AI 味'), '应带反 AI 味段')
  assert.ok(t.includes('具体锚点'))
})

ok('buildPersonaPrompt：antiSlop:false 可以关掉', () => {
  const t = buildPersonaPrompt(view, { injectChars: 6000, antiSlop: false })
  assert.ok(!t.includes('反 AI 味'))
})

ok('buildPersonaPrompt：换 seed 就换收尾形状', () => {
  const a = buildPersonaPrompt(view, { injectChars: 6000, closingSeed: 0 })
  const b = buildPersonaPrompt(view, { injectChars: 6000, closingSeed: 1 })
  assert.notEqual(a, b, '不同 seed 的输出必须不同')
  assert.ok(a.includes(pickClosingVariant(0).text))
  assert.ok(b.includes(pickClosingVariant(1).text))
})

ok('buildPersonaPrompt：花括号被打断（防止被当模板变量求值）', () => {
  const t = buildPersonaPrompt(
    { sections: { persona: '你是某某\n\n说话带 {{ 和 ${ 的时候要小心。\n' } },
    { injectChars: 6000 }
  )
  assert.ok(!/\{\{/.test(t), '裸 {{ 必须被打断')
  assert.ok(!/\$\{/.test(t), '裸 ${ 必须被打断')
})

ok('buildPersonaPrompt：把最近用过的末句原文喂回去（模型要看得懂）', () => {
  const t = buildPersonaPrompt(view, {
    injectChars: 6000,
    closingSeed: 0,
    avoidClosings: ['我试过了呢？', '都接好了呢？']
  })
  assert.ok(t.includes('最近用过的收尾'), '应有防撞车段')
  assert.ok(t.includes('我试过了呢？'), '应出现上一轮的原句')
  assert.ok(!/D:[？?]:S/.test(t), '不要塞指纹给模型看')
})

ok('buildPersonaPrompt：反 AI 味块不超过 900 字（每轮常驻，得省）', () => {
  const block = buildAntiSlopRules({ roleName: '爱莉希雅', closing: pickClosingVariant(0) })
  assert.ok(block.length <= 900, `实际 ${block.length} 字，超预算了`)
})

ok('buildPersonaPrompt：同一个 seed 两次渲染逐字一致（prompt 缓存不能碎）', () => {
  const a = buildPersonaPrompt(view, { injectChars: 6000, closingSeed: 5 })
  const b = buildPersonaPrompt(view, { injectChars: 6000, closingSeed: 5 })
  assert.equal(a, b, '同轮内多次渲染必须完全一致，否则每步都要重算缓存')
})

ok('lastSentence：取最后一句原句', () => {
  assert.equal(lastSentence('我先看了日志。然后发现是 token 类型不对呢？'), '然后发现是 token 类型不对呢？')
  assert.equal(lastSentence(''), '')
})

console.log(`\n${passed} 项通过${process.exitCode ? '（有失败项，见上）' : ''}`)
