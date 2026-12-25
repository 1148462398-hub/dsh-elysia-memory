/**
 * dsh-shared-memory / relevance.js
 *
 * 「主动引用」：把**本轮用户说了什么**变成注进提示词的一小段真实引用。
 *
 * 为什么要有这个文件（2026-11-17）：
 *   原来三段注入全是「铺底」——
 *     · 记忆段按 `weightOf()` 排序，而 weightOf 是**累计被注入次数**，
 *       于是前 4 条垄断预算（实测 hits 14733 / 14727 / 13927 / 13705，
 *       872 条里 162 条一次都没露过面）；
 *     · identity / persona 连选条都没有，逐轮整段铺底。
 *   用户的原话是「这两个注入有没有比较被动」——就是这里。
 *
 * 现在的做法：
 *   1. 每轮拿用户那句话分词，跟所有记忆条目打分（纯字符串包含，337 条 1.2 ms）
 *   2. 命中的挑 2–3 条，每条**截到 70 字以内**，塞进记忆段开头
 *   3. 一条都没命中 → 不硬凑，改引 2 句她自己的真话（说话风格 / 情绪表达那几章），
 *      保证「哪怕无关，也在引性格和说话方式」
 *   4. 另外给一份**轮换词表**：从语料里挖出来的词，每轮换一批，
 *      专治「老是回那几句设定好的词」
 *
 * 全部零依赖、纯函数，不联网、不调模型。
 */

/** 高频虚词：既不能当查询词，也不能当扩展词 */
const STOP = new Set(
  ('的了是在和与就也都而及或把被让从到对为以这那我你他她它们个之其又再很更吧呢吗啊呀哦啦嘛嗯哎唔哇嘿嘿噗嘘' +
    '什么怎么这样那样一些一下一定一样一直一切以及之后之前而且然后不过当然因为所以如果虽然但是可是还是已经'
  ).split('')
)

/** 中文里不算「词」的碎片：以虚词开头的 2-gram 基本都是切词噪声 */
const LEAD_STOP = new Set('的了是在和与就也都而及或把被让从到对为以这那我你他她它们个之其又再很更么什怎吧呢吗啊呀哦啦嘛嗯'.split(''))

/** 人名与专有名词：不是「用词」，引进来只会让她反复念名字 */
const NAMES = [
  '芽衣', '凯文', '梅比', '比乌', '乌斯', '爱莉', '莉希', '希雅', '伊甸', '阿波', '波尼', '尼亚',
  '格蕾', '蕾修', '科斯', '斯魔', '维尔', '尔薇', '千劫', '帕朵', '菲莉', '菲莉丝', '苏莎娜',
  '逐火', '之蛾', '英桀', '乐土', '往世', '始源', '真我', '律者', '刻印', '融合战士'
]

/**
 * 专名跨词边界切出来的假词：把专名首尾相接求 2-gram。
 * 「往世乐土」会切出「世乐」这种谁都不用的碎片，只按 2-gram 过滤是挡不住的。
 */
const NAME_BIGRAMS = (() => {
  const bag = new Set()
  const blob = NAMES.join('|')
  for (const run of blob.matchAll(/[\u4e00-\u9fa5]+/g)) {
    const chunk = run[0]
    for (let i = 0; i + 2 <= chunk.length; i += 1) bag.add(chunk.slice(i, i + 2))
  }
  return bag
})()

/**
 * 功能性的 2-gram：语法上用得到，但拿来当「换个说法」的提示毫无意义。
 * 实测从 1060 句台词里挖出来，排前几名的全是这一类（没有/知道/自己/应该/时候…）。
 */
const FUNCTION_2 = new Set([
  '没有', '知道', '自己', '不会', '应该', '觉得', '时候', '起来', '下来', '会有', '一点', '大家',
  '所有', '可能', '不要', '不能', '好好', '别人', '一次', '告诉', '回来', '相信', '看见', '开始',
  '一起', '还有', '好像', '有点', '样子', '确实', '永远', '原来', '刚才', '奇怪', '不好', '不是',
  '就是', '这么', '那么', '什么', '怎么', '这样', '那样', '一个', '这个', '那个', '因为', '所以'
])

const CJK_RUN = /[\u4e00-\u9fa5]+/g
const ASCII_WORD = /[a-z][a-z0-9_#.@/-]{1,}/g
const QUOTED = /「([^」]{4,80})」/g

/** 说话风格 / 性格 / 情绪那几章，用来当「无关时的引用来源」 */
const VOICE_TITLE = /说话|口头禅|语言习惯|口癖|语气|情绪表达|性格|表达方式|称呼/

export const LIVE_BUDGET = 300

/* ------------------------------------------------------------------ */
/* 查询分词                                                            */
/* ------------------------------------------------------------------ */

/**
 * 用户这句话 → 检索词。ASCII 词（插件名、命令）整词保留；
 * 中文用 2-gram（中文没有分词器，这是最稳的兜底，与 keywords.js 同一套切法）。
 */
export function queryTokens(text, max = 28) {
  const src = String(text ?? '').toLowerCase()
  const out = []
  const seen = new Set()
  for (const match of src.matchAll(ASCII_WORD)) {
    const word = match[0].replace(/[./-]+$/, '')
    if (word.length < 3 || seen.has(word)) continue
    seen.add(word)
    out.push(word)
  }
  for (const run of src.matchAll(CJK_RUN)) {
    const chunk = run[0]
    if (chunk.length < 2) continue
    for (let i = 0; i + 2 <= chunk.length; i += 1) {
      const gram = chunk.slice(i, i + 2)
      if (STOP.has(gram[0]) || STOP.has(gram[1]) || seen.has(gram)) continue
      seen.add(gram)
      out.push(gram)
    }
  }
  return out.slice(0, Math.max(1, max))
}

/**
 * 时间词。它们几乎每句都会出现，但在本库里出现次数很少（df=1），
 * IDF 反而给它们最高权重——于是「今天天气怎么样」会靠一个「今天」
 * 命中一条完全无关的旧记录。这类词不构成话题，直接剔。
 */
const TIME_WORDS = new Set([
  '今天', '明天', '昨天', '后天', '前天', '现在', '最近', '刚才', '刚刚',
  '今年', '去年', '明年', '早上', '晚上', '上午', '下午', '中午', '待会', '一会'
])

/**
 * 话题词 = 从查询词里剔掉人名/专有名词/时间词。
 *
 * 为什么单列：问「爱莉希雅你觉得我这个人怎么样」时，「爱莉」「希雅」这两个
 * 2-gram 会命中大量提到她的条目，把「气泡怎么渲染」「怎么抓原图」顶到前排——
 * 名字不是话题，谁都会在句子里出现。剔掉后这句只剩「觉得」「这个」「个人」，
 * 全被 STOP 挡掉，于是正确地落到 voice 模式。
 */
export function topicTokens(text, max = 28) {
  return queryTokens(text, max).filter(
    (token) => !TIME_WORDS.has(token) && !NAMES.some((name) => name.includes(token))
  )
}

/** 一条文本被这组词命中了几个（朴素计数；2-gram 本身就是词组，不需要 BM25 的文档长度归一） */
export function scoreFor(text, tokens) {
  const hay = String(text ?? '').toLowerCase()
  let score = 0
  for (const token of tokens) if (hay.includes(token)) score += 1
  return score
}

/**
 * 每个词的 IDF 权重。
 *
 * 为什么需要：朴素计数会让「插件」「记忆」这种到处都是的词顶起一堆不相关的条目。
 * 权重取 `log(1 + N/df)`，全库都有的词权重小、只在本条出现的词权重大。
 *
 * 注意**不要**把高频词直接丢掉：实测「插件记忆怎么存到D盘」里最有信息量的词
 * 恰恰是出现 11 次的「记忆」，丢掉它这句就一个词都不剩，直接掉进 voice 模式。
 */
export function tokenWeights(entries, tokens) {
  const list = Array.isArray(entries) ? entries : []
  // 只拿「可能被引用的条目」算统计量：流水区根本不入选，算进去会把
  // 「今天」「插件」这类词的 df 抬高（实测 requests 有 160 条，占近半壁）。
  const pool = list.filter((entry) => entry?.text && !FLOW_SECTIONS.has(entry.section))
  const total = Math.max(1, pool.length)
  const weights = new Map()
  const dfMap = new Map()
  for (const token of tokens) {
    let df = 0
    for (const entry of pool) {
      if (String(entry.text).toLowerCase().includes(token)) df += 1
    }
    if (!df) continue
    dfMap.set(token, df)
    weights.set(token, Math.log(1 + total / df))
  }
  return { weights, dfMap, pool: total }
}

/**
 * 加权命中分。词出现在**开头**（前 32 字）额外加权：
 * 一条记忆的主题词通常在开头就说完了，尾部提到的多半是顺手带一句。
 * 实测「插件记忆怎么存到 D 盘」里，标注标准库那条把「记忆」放在末尾，
 * 加权后就让位给真正讲记忆存储的那条。
 */
const PREAMBLE = 32
const PREAMBLE_BOOST = 1.6
/*
 * 一条记忆是 `结论 ｜ 触发场景` 两段。结论才是这条记忆在讲什么，
 * 后面那段是当初为什么记下它；只在后半段出现的词，多半是顺手提了一句。
 * 实测「侧边栏面板怎么改颜色」时，cad-draw 那条只因为后半段用户原话里
 * 有「侧边栏里的页面…」就被顶到第一，其实它在讲启动路径不是配色。
 */
const ASIDE_SPLIT = '｜'
const ASIDE_FACTOR = 0.45
export function weightedScore(text, weights) {
  const raw = String(text ?? '').toLowerCase()
  const splitAt = raw.indexOf(ASIDE_SPLIT)
  const main = splitAt >= 0 ? raw.slice(0, splitAt) : raw
  const aside = splitAt >= 0 ? raw.slice(splitAt) : ''
  const head = main.slice(0, PREAMBLE)
  let score = 0
  for (const [token, weight] of weights) {
    if (head.includes(token)) {
      score += weight * PREAMBLE_BOOST
    } else if (main.includes(token)) {
      score += weight
    } else if (aside.includes(token)) {
      score += weight * ASIDE_FACTOR
    }
  }
  return score
}

/* ------------------------------------------------------------------ */
/* 记忆条目相关性                                                       */
/* ------------------------------------------------------------------ */

/** 这几个分区是机器流水，引进来没意义（与统计口径一致） */
const FLOW_SECTIONS = new Set(['requests', 'sessions', 'docs'])

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`
}

/**
 * 从候选条目里挑与本轮最相关的。
 * @param {Array<{section:string,text:string,ts?:string}>} entries
 * @param {string[]} tokens
 * @param {{limit?:number,minScore?:number,clip?:number}} options
 */
export function pickRelevant(entries, tokens, options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : 3
  const max = Number.isFinite(options.clip) ? options.clip : 70
  const list = Array.isArray(entries) ? entries : []
  if (!list.length || !tokens.length) return []
  /*
   * 用 IDF 加权而不是裸计数。minScore 同步改成「加权分」量纲：
   * 一个只在本条出现的词就能拿 5–6 分，两个词就够。
   */
  const { weights } = tokenWeights(list, tokens)
  if (!weights.size) return []
  /*
   * 覆盖率 = 命中的词权重 / 查询词总权重。
   * 为什么还要这一道：只卡「≥1 个稀有词」不够——实测问「今天天气怎么样」时，
   * 「今天」在一个无关条目里出现过，就把它顶上来了。覆盖率是比值，
   * 对句子长短不敏感：一句话只要能覆盖一半以上权重才算真在聊这件事。
   */
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 3
  const minCover = Number.isFinite(options.minCover) ? options.minCover : 0.65
  const totalWeight = [...weights.values()].reduce((sum, n) => sum + n, 0)
  const scored = []
  for (const entry of list) {
    if (!entry?.text || FLOW_SECTIONS.has(entry.section)) continue
    const score = weightedScore(entry.text, weights)
    if (score < minScore) continue
    if (totalWeight > 0 && score / totalWeight < minCover) continue
    scored.push({ section: entry.section, text: clip(entry.text, max), score: Math.round(score * 10) / 10, ts: entry.ts ?? '' })
  }
  scored.sort((a, b) => b.score - a.score || String(b.ts).localeCompare(String(a.ts)))
  return scored.slice(0, Math.max(1, limit))
}

/* ------------------------------------------------------------------ */
/* 说话方式 / 性格引用（无关时的兜底）                                   */
/* ------------------------------------------------------------------ */

/** 按 `## ` 切章（identity 文档是三层结构，`##` 才是章节） */
function chapters(text) {
  const src = String(text ?? '')
  const out = []
  let title = ''
  let body = []
  for (const line of src.split('\n')) {
    if (/^##\s+/.test(line)) {
      if (title) out.push({ title, body: body.join('\n') })
      title = line.replace(/^##\s+/, '').trim()
      body = []
    } else if (title) {
      body.push(line)
    }
  }
  if (title) out.push({ title, body: body.join('\n') })
  return out
}

/**
 * 从说话风格 / 情绪表达 / 性格那几章里抽出**真正的台词行**。
 * 只留 `- 「…」` 开头的行：统计结论（句长、词频表）是给分析用的，
 * 引给模型看的是**她本人怎么说话**。
 */
export function buildVoiceBank(identityText) {
  const bank = []
  const seen = new Set()
  for (const chapter of chapters(identityText)) {
    if (!VOICE_TITLE.test(chapter.title)) continue
    for (const rawLine of chapter.body.split('\n')) {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('- ')) continue
      // 先掐掉 `<sub>出处</sub>` 再取引号：出处里也可能带引号，混进来会截错
      const bare = trimmed.replace(/<sub>.*?<\/sub>/g, '').trim()
      /*
       * 贪婪匹配到**行内最后一个** 」：台词里常常再套一层引号
       * （`「能看到芽衣这么开心，身为「导游爱莉」的我也很开心呢。」`），
       * 用 `[^」]+` 会在内层引号处截断，引出来是半句。
       */
      const match = bare.match(/「(.+)」/)
      if (!match) continue
      const quote = match[1].replace(/\s+/g, ' ').trim()
      if (quote.length < 8 || seen.has(quote)) continue
      // 括号里的是旁白/心理活动（「（哎呀，这边在聊女孩子的话题呢…）」），
      // 引给模型看会被当成台词照抄，语气反而不对
      if (/^[（(]/.test(quote)) continue
      if (quote.includes('……（') || quote.includes('…（')) continue
      /*
       * 一排并列的短引号不是台词，是统计行（实测这一条来自
       * `MEMORY.md` 的 `（含「？」「吗」「呢」「吧」「对不对」「不是吗」）`），
       * 贪婪匹配会把它整串收进来。真正的嵌套引号中间不会紧跟 `」「`。
       */
      if (quote.includes('」「')) continue
      seen.add(quote)
      bank.push({ chapter: chapter.title, quote })
    }
  }
  return bank
}

/** 确定性轮换：同一 seed 永远取同一批，不同 seed 换一批（不随机、可测试） */
export function rotate(list, seed, count) {
  const items = Array.isArray(list) ? list : []
  if (!items.length) return []
  const want = Math.max(1, Math.min(count, items.length))
  const start = ((Number(seed) || 0) * 7) % items.length
  const step = 3
  const out = []
  for (let i = 0; i < want; i += 1) {
    const idx = (start + i * step) % items.length
    if (!out.includes(items[idx])) out.push(items[idx])
  }
  // step 与长度不互质时可能提前取完，补足剩余的
  for (let i = 0; out.length < want && i < items.length; i += 1) {
    if (!out.includes(items[i])) out.push(items[i])
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 扩展词库                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从 1072 句真台词里挖「用词」。挖的是 2-gram，再剔掉虚词碎片和人名，
 * 留下的是她真实会用、但我们平时想不起来的词（好看/原来/说不定/干脆…）。
 *
 * 三层过滤，每一层都是被实测打回一次才加的：
 *   · 按句去重计数 —— 一个词要在 `minQuotes` 句以上出现过（跨词边界的假词
 *     常在一句里凑出好几次，「游爱」= 游/爱莉、「爱佑」= 爱佑/赐予）
 *   · 掐掉专名切出的碎片（「世乐」来自「往世乐土」）
 *   · 掐掉功能性 2-gram（没有/知道/应该…）
 * 唯一保留的专名场景：`赐予「空梦」的自由` 这种誓词句，词本身是内容的。
 */
export function mineLexicon(identityText, options = {}) {
  const minQuotes = Number.isFinite(options.minQuotes) ? options.minQuotes : 3
  const limit = Number.isFinite(options.limit) ? options.limit : 160
  const quotes = new Set()
  const spread = new Map()
  for (const match of String(identityText ?? '').matchAll(QUOTED)) {
    const quote = match[1]
    if (quotes.has(quote)) continue
    quotes.add(quote)
    const seen = new Set()
    for (const run of quote.matchAll(CJK_RUN)) {
      const chunk = run[0]
      for (let i = 0; i + 2 <= chunk.length; i += 1) {
        const gram = chunk.slice(i, i + 2)
        if (LEAD_STOP.has(gram[0]) || STOP.has(gram[1])) continue
        if (NAME_BIGRAMS.has(gram) || FUNCTION_2.has(gram)) continue
        seen.add(gram)
      }
    }
    for (const gram of seen) spread.set(gram, (spread.get(gram) ?? 0) + 1)
  }
  return [...spread.entries()]
    .filter(([, n]) => n >= minQuotes)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word]) => word)
}

/**
 * 扩展词表（离线挖 + 人工筛，来自 1060 句真台词）。
 *
 * 为什么固化成常量而不是运行时挖：2-gram 挖出来的碎片太多（「爱佑」= 爱佑其身、
 * 「世乐」= 往世乐土、「种事」= 这种事），机器筛不干净，人眼一眼就能挑。
 * 语料是固定的，挖一次就够；要重挖跑 `scripts/mine-lexicon.mjs`，再人工过一遍。
 *
 * 用法：每轮轮换 8 个，目的是「这轮别老用设定里那几句词，换着说」。
 */
export const LEXICON = [
  '故事', '可爱', '人类', '毕竟', '记忆', '孩子', '女孩', '开心', '美丽', '喜欢',
  '世界', '发生', '希望', '谢谢', '妖精', '有趣', '少女', '漂亮', '关系', '地方',
  '宴会', '愿意', '答案', '甚至', '担心', '温柔', '难道', '如此', '名字', '诞生',
  '秘密', '过去', '博士', '结束', '记得', '发现', '成熟', '哈哈', '一位', '不用',
  '比起', '档案', '表情', '重要', '想要', '明白', '每次', '选择', '真相', '变成',
  '美貌', '明明', '感觉', '办法', '事情', '改变', '文明', '至少', '想想', '准备',
  '忘记', '愉快', '出现', '特别', '结局', '令人', '慢慢', '厉害', '意识', '比较',
  '命运', '特殊', '需要', '事实', '完全', '没错', '大胆', '不管', '记住', '现实',
  '只要', '礼物', '原本', '朋友', '看来', '带来', '至于', '小心', '答应', '认识',
  '未来', '拒绝', '当时', '回答', '消失', '真正', '耳朵', '不同', '可惜', '期待',
  '出发', '客人', '管理', '导游', '加入', '关于', '意义'
]

/* ------------------------------------------------------------------ */
/* 组装                                                                */
/* ------------------------------------------------------------------ */

/** 分区 → 中文标签（提示词里显示用） */
const SECTION_LABEL = {
  lessons: '教训',
  methods: '方法',
  corrections: '指正',
  requirements: '要求'
}

/**
 * 本轮注入的全部「活」内容。
 *
 * @param {object} args
 * @param {Array<{section:string,text:string,ts?:string}>} args.entries 全部记忆条目
 * @param {string} args.identityText 自我记忆正文
 * @param {string} args.queryText 本轮用户输入
 * @param {number} [args.seed] 轮次（决定引用哪几句、换哪批词）
 * @param {number} [args.budget] 引用块字数上限
 * @returns {{mode:'memory'|'voice'|'none', block:string, words:string, hits:number}}
 */
export function buildLiveContext(args = {}) {
  const queryText = String(args.queryText ?? '')
  const seed = Number(args.seed) || 0
  const budget = Number.isFinite(args.budget) ? args.budget : LIVE_BUDGET
  const entries = Array.isArray(args.entries) ? args.entries : []
  const identityText = String(args.identityText ?? '')

  const tokens = topicTokens(queryText)
  const hits = pickRelevant(entries, tokens, { limit: 3, minScore: 2, clip: 70 })

  let mode = 'none'
  let block = ''
  if (hits.length) {
    mode = 'memory'
    const lines = []
    let used = 0
    for (const hit of hits) {
      const label = SECTION_LABEL[hit.section] ?? hit.section
      const line = `- [${label}] ${hit.text}`
      if (used + line.length > budget) break
      used += line.length + 1
      lines.push(line)
    }
    if (lines.length) {
      block =
        `#### 这轮可能用得上（按本轮话题挑的 ${lines.length} 条，不是全量）\n` +
        lines.join('\n')
    } else {
      mode = 'none'
    }
  }

  if (mode === 'none') {
    const bank = buildVoiceBank(identityText)
    /*
     * 只挑短句。台词被截一半很难看（实测 `…成为「爱莉希雅` 引号都没收口），
     * 而 55 句里 ≤46 字的有 53 句，短句够用，没必要为了长句去截。
     */
    const short = bank.filter((item) => item.quote.length <= 46)
    const picked = rotate(short.length >= 2 ? short : bank, seed, 2)
    if (picked.length) {
      mode = 'voice'
      const lines = []
      let used = 0
      for (const item of picked) {
        const line = `- 「${item.quote.length <= 46 ? item.quote : clip(item.quote, 46)}」`
        if (used + line.length > budget) break
        used += line.length + 1
        lines.push(line)
      }
      block =
        '#### 这轮没有旧账要对上（那就借两句她自己的话找语气）\n' +
        `${lines.join('\n')}\n` +
        '> 不是要你复读这两句，是让你这轮的说法和它一个调子。'
    }
  }

  const lexicon = Array.isArray(args.lexicon) && args.lexicon.length ? args.lexicon : LEXICON
  const words = rotate(lexicon, seed + 1, 8).join('、')

  return { mode, block: block.slice(0, budget + 120), words, hits: hits.length }
}
