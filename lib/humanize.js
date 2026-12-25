/**
 * lib/humanize.js —— 「去 AI 味」：让正文与口播别再套固定句式
 *
 * ## 为什么要有这一层
 *
 * 用户原话（两次，隔了一周）：
 *   1.「最后的总结口播里特别喜欢用『工作做完了、这样够不够、你看行不行』这种用词，
 *      非常单一，能否多扩展用词可能性，不要使用固定句式。」
 *   2.「现在对话和口播经常套用固定句式，真正的情感少了一点。」
 *
 * 第一次只改了口播（`announce.js` 的 ANNOUNCE_ANGLES / ANNOUNCE_BANNED）。
 * 第二次说明根子不在口播，在**正文**：
 *
 *   · `index.js` 的 `styleDrifted()` 只用「语气词密度 + 有没有问句」判断走样。
 *     模型为了证明「我还是她」，只能每句尾巴都挂呢/呀/吧/哦/啦 —— 判据本身
 *     就在生产固定句式。
 *   · 系统提示词里没有一条规则拦得住「不是A，而是B」「首先/其次/最后」
 *     「值得注意的是」「希望这对你有帮助」这类大模型母语。
 *
 * ## 做法（借 humanizer-zh / Wikipedia:Signs of AI writing 的思路，落到代码里）
 *
 * 分三层，缺一层都会退回去：
 *
 *   1. **拦**：`SLOP_*` 规则表 —— 高频套话、报幕开头、假升华收尾、对偶/排比/清单病。
 *      拦截要用「点名」而不是「请自然一点」，后者等于没说。
 *   2. **换**：`CLOSING_VARIANTS` —— 每轮换一种**收尾结构**（不是换措辞）。
 *      固定句式的本质是每轮从同一个分布里取最高频那一项；只给更多模板会更糟
 *      （示例越具体越容易照抄，这一点 2026-11-17 已经踩过）。
 *   3. **测**：`detectSlop()` / `endingSignature()` —— 能对一段文字打分。
 *      没有度量就没法验证「是不是真的少了」，也没法在运行时按需提醒。
 *
 * ## 一条重要的分寸
 *
 * 去 AI 味 ≠ 去人味。人设里的口癖、方言、破折号、突然的短句，都是**人**的特征，
 * 不在拦截范围内。所以 `SLOP_PATTERNS` 只拦「大模型母语」，不拦「这个人的说话方式」，
 * 且 `detectSlop` 对短回复（< 20 字）从轻处理——一句话的回复本来就没有结构可言。
 */

/* ------------------------------------------------------------------ */
/* 1) 规则表                                                           */
/* ------------------------------------------------------------------ */

/**
 * 高危词：大模型与职场黑话的公共词表。
 *
 * 分四组不是为了好读，是因为它们的处理方式不同：
 *   jargon   —— 直接换成人话（「赋能」→「帮上忙」）
 *   filler   —— 直接删（「值得注意的是」删掉语义不变）
 *   grand    —— 直接删或降级（「里程碑式的一步」→ 交代事实）
 *   meta     —— 直接删（「接下来我将从三个维度」这种报幕）
 */
export const SLOP_WORDS = {
  jargon: [
    '赋能', '抓手', '闭环', '底层逻辑', '护城河', '生态链路', '顶层设计',
    '多维度', '全方位', '深层次', '矩阵式', '协同效应', '战略布局',
    '全面推进', '持续发力', '深度融合', '有效提升', '极大改善'
  ],
  filler: [
    '值得注意的是', '不可否认的是', '毋庸置疑的是', '显而易见的是',
    '正如前文所述', '在此背景下', '与此同时', '不难发现', '不难看出',
    '归根结底', '总而言之', '总的来说', '综上所述', '从某种意义上说',
    '需要指出的是', '值得一提的是', '换句话说'
  ],
  grand: [
    '里程碑', '生动诠释', '生动展现', '不可磨灭的印记', '崭新篇章',
    '谱写', '腾飞', '强劲韧性', '机遇与挑战并存', '指明了方向',
    '奠定了坚实基础', '注入了新的活力'
  ],
  meta: [
    '接下来我将', '下面让我们', '话不多说', '直接上干货', '让我们一探究竟',
    '本文将从', '我将从以下', '以下几个维度', '深度剖析', '一探究竟'
  ]
}

/** 客服腔 / 报幕开头：第一句就能认出是机器人 */
export const SLOP_OPENERS = [
  '好的，没问题',
  '好的，我来',
  '这个问题问得好',
  '这是个好问题',
  '非常好的问题',
  '让我来帮你',
  '我来帮你分析',
  '感谢您的提问',
  '感谢你的提问',
  '很高兴为你解答',
  '根据我的理解'
]

/**
 * 假升华 / 追问式收尾。
 *
 * 「这样够不够」「你看行不行」「还有什么需要」是用户亲自点名的那几条，
 * 它们共同的特征是：**把决定权推回给对方，自己不下判断**。
 * 真人说完一件事通常就停了，或者给一个明确的态度。
 */
export const SLOP_CLOSERS = [
  '工作做完了',
  '工作做完',
  '任务完成',
  '搞定了',
  '这样够不够',
  '够不够',
  '你看行不行',
  '行不行呀',
  '还有什么需要',
  '还需要我做什么',
  '需要我继续吗',
  '希望这对你有帮助',
  '希望以上内容对您有所帮助',
  '如果还有问题',
  '随时告诉我',
  '随时提问',
  '请随时',
  '祝你顺利',
  '祝一切顺利',
  '让我们一起',
  '携手共进'
]

/**
 * 结构性 AI 味：不是词汇问题，是「形状」问题。
 *
 * 每一条都带 `why`，因为运行时要把命中的**原因**回灌给模型。
 * 只说「有 AI 味」，模型不知道改哪里；说「你用了『不是…而是…』的对偶句」，
 * 它下一次就会绕开。
 */
export const SLOP_PATTERNS = [
  {
    id: 'antithesis',
    re: /(?:不只是|不仅是|不仅|不是)[^。！？\n]{1,24}[，,]\s*(?:而|反而|其实|恰恰)是[^。！？\n]{1,24}/g,
    why: '「不是A，而是B」对偶句——大模型最爱的假深刻，说一次是修辞，一轮里两次就是模板'
  },
  {
    id: 'escalation',
    re: /不仅[^。！？\n]{1,30}[，,]\s*(?:而且|更|还)[^。！？\n]{1,30}/g,
    why: '「不仅…而且/更是…」强行递进，凑气势'
  },
  {
    /* 允许跨行：AI 常常把「首先…其次…最后」折行排版，但不该跨过句号 */
    id: 'triad',
    re: /首先[^。！？]{0,60}其次[^。！？]{0,60}(?:最后|最终)/g,
    why: '「首先/其次/最后」三段论——条目多于三条才需要编号，通常两个点就够'
  },
  {
    id: 'boldlist',
    re: /(?:^|\n)\s*[-*]\s*\*\*[^*\n]{2,14}[：:]\*\*/g,
    why: '「加粗小标题 + 冒号」清单体，把叙述降维成 PPT'
  },
  {
    id: 'emdash',
    re: /——[^—\n]{1,40}——/g,
    why: '双破折号插话，中文里读起来是翻译腔；一个破折号够用'
  },
  {
    /*
     * 三元组。这里只认「三个并列项」这个形状，**不做语义判断**——
     * 所以它是弱信号（detectSlop 里权重 0.4），只用来在提醒里点一句
     * 「你这轮又在凑三元组」，不单独裁定"这段是 AI 写的"。
     * 参数表、清单里也会出现三项并列，那是正常的，不该被定罪。
     */
    id: 'threesome',
    re: /[\u4e00-\u9fa5]{2,4}、\s*[\u4e00-\u9fa5]{2,4}(?:、|与|和)\s*[\u4e00-\u9fa5]{2,4}/g,
    weak: true,
    why: '三个并列项凑三元组（效率、体验与安全 那种），中文里两个点通常就够'
  },
  {
    id: 'selfask',
    re: /(?:那么|究竟|到底)[^。！？\n]{2,30}[？?]\s*(?:答案|其实)/g,
    why: '自问自答制造假悬念'
  },
  {
    id: 'aitalk',
    re: /作为(?:一个)?(?:AI|人工智能|语言模型|助手)|我是一个?(?:AI|语言模型)/g,
    why: 'AI 自称话术'
  },
  {
    id: 'authority',
    re: /(?:业内专家|相关报告|许多观察家|众所周知)[^。！？\n]{0,20}(?:认为|指出|表示|显示)/g,
    why: '模糊信源背书'
  }
]

/* ------------------------------------------------------------------ */
/* 2) 检测                                                             */
/* ------------------------------------------------------------------ */

function countOccurrences(text, needle) {
  if (!needle) return 0
  let n = 0
  let i = text.indexOf(needle)
  while (i !== -1) {
    n += 1
    i = text.indexOf(needle, i + needle.length)
  }
  return n
}

/**
 * 给一段文字打「AI 味」分。
 *
 * @param {string} text
 * @returns {{score:number, hits:Array<{kind:string, sample:string, why:string}>, length:number}}
 *
 * score 是 0..1 的粗略强度，不是概率：
 *   每个命中按「种类权重 × 出现次数」累加，再用文字长度归一（短文本更敏感）。
 * 它的用途不是给用户看分数，是让运行时能问一句「这一轮要不要提醒」。
 */
export function detectSlop(text) {
  const s = String(text ?? '')
  const hits = []
  if (!s.trim()) return { score: 0, hits, length: 0 }

  const push = (kind, sample, why, weak = false) =>
    hits.push({ kind, sample: String(sample).slice(0, 40), why, weak })

  for (const [group, words] of Object.entries(SLOP_WORDS)) {
    for (const w of words) {
      if (s.includes(w)) push(group, w, `黑话/填充词「${w}」，删掉语义不变`)
    }
  }
  for (const w of SLOP_OPENERS) {
    if (s.trimStart().startsWith(w)) push('opener', w, `客服式开场「${w}」`)
  }
  for (const w of SLOP_CLOSERS) {
    if (s.includes(w)) push('closer', w, `套路收尾「${w}」——不把决定权推回给对方`)
  }
  for (const p of SLOP_PATTERNS) {
    p.re.lastIndex = 0
    const m = p.re.exec(s)
    if (m) push(p.id, m[0].replace(/\s+/g, ' '), p.why, p.weak === true)
  }

  /*
   * 归一：字数越多，同样的套话越不该算重。
   * 200 字以下按 200 算——一段 20 字的回复里出现一条套话，比 800 字里出现三条更糟。
   * 弱信号（三元组那种只认形状的）权重减半，免得把正常列举判成 AI 味。
   */
  const norm = Math.max(200, Math.min(s.length, 1200))
  const weightOf = (h) => {
    if (h.weak) return 0.4
    return h.kind === 'closer' || h.kind === 'opener' ? 1.4 : 1
  }
  const raw = hits.reduce((acc, h) => acc + weightOf(h), 0)
  const score = Math.min(1, raw / Math.max(1.2, norm / 120))
  return { score: Number(score.toFixed(3)), hits, length: s.length }
}

/**
 * 末句「结构指纹」：用来判断这几轮是不是同一个收尾。
 *
 * 固定句式最典型的形态不是「用了同一个词」，而是**每轮的收尾形状一样**：
 * 都以「呢？」结尾、都以一个反问结尾、都以「要不要我…」结尾。
 * 所以指纹取：最后一句的最后一个字 + 是否为问句 + 句长档位。
 */
export function endingSignature(text) {
  const s = String(text ?? '').trim()
  if (!s) return ''
  const last = lastSentence(s)
  const tail = last.replace(/[\s"'」』）)]+$/, '')
  const ch = tail.slice(-1) || ''
  const isQ = /[？?]$/.test(tail) || /(?:吗|呢|吧)$/.test(tail)
  const lenBucket = last.length <= 12 ? 'S' : last.length <= 28 ? 'M' : 'L'
  return `${isQ ? 'Q' : 'D'}:${ch}:${lenBucket}`
}

/** 最后一句（保留原句，供提醒里给人看；endingSignature 只取形状） */
export function lastSentence(text) {
  const s = String(text ?? '').trim()
  if (!s) return ''
  const parts = s.split(/(?<=[。！？!?…])/).filter((x) => x.trim())
  return (parts.length ? parts[parts.length - 1] : s).trim()
}

/**
 * 连续性：最近几条结尾有多像。
 * 返回 { distinct, total, repeated } —— repeated 是重复次数最多的那个指纹。
 */
export function repetitionOf(texts = []) {
  const sigs = texts.map(endingSignature).filter(Boolean)
  if (!sigs.length) return { distinct: 0, total: 0, repeated: '', count: 0 }
  const tally = new Map()
  for (const s of sigs) tally.set(s, (tally.get(s) ?? 0) + 1)
  let repeated = ''
  let count = 0
  for (const [k, v] of tally) {
    if (v > count) {
      count = v
      repeated = k
    }
  }
  return { distinct: tally.size, total: sigs.length, repeated, count }
}

/* ------------------------------------------------------------------ */
/* 3) 换结构：每轮换一种收尾方式                                        */
/* ------------------------------------------------------------------ */

/**
 * 收尾变奏池。
 *
 * 每条描述的是**结构**，不是话术：
 * 「说完就停」和「说一句留给对方的话」是两种不同的结束方式，
 * 换成一百句「工作做完啦」的变体也还是同一个结构。
 *
 * 用 seed 轮换而不是随机：可测（同样的 seed 得同样的结果），
 * 而且能保证相邻两轮不同（index.js 会把上一轮的 index 传进来 +1）。
 */
export const CLOSING_VARIANTS = [
  '说完就停：最后一句是事实本身，不总结、不客套、不追问',
  '收在一句判断上：给出你的态度（我觉得值不值、要不要做），不推回给对方',
  '收在一个具体动作上：下一句该干什么，一句话讲完',
  '收在一句反问上：把问题抛回去，但要是真问题，不是「还需要我做什么」',
  '收在一个细节上：留一个数字、文件名、现象，不升华',
  '收在一句自我评价上：这次哪里做得顺、哪里别扭，说一句就够',
  '收在对方的处境上：他接下来会遇到什么，提一句',
  '不收尾：话说完直接结束，允许最后一句是不完整的短句'
]

export function pickClosingVariant(seed) {
  const n = CLOSING_VARIANTS.length
  const i = Math.abs(Math.trunc(Number(seed) || 0)) % n
  return { index: i, text: CLOSING_VARIANTS[i] }
}

/* ------------------------------------------------------------------ */
/* 4) 提示词片段                                                       */
/* ------------------------------------------------------------------ */

/**
 * 正文侧的「反 AI 味」规则块。
 *
 * 写法上有意克制：
 *   · 全部是命令句（禁止/必须/不许），不用「尽量」「建议」——软话模型会忽略
 *   · 每条都带正例或可操作的动作，不只说「不要怎样」
 *   · **不给完整例句**，只给结构。2026-11-17 的教训：给具体例句，模型照抄，
 *     越具体的示例越容易变成新的固定句式。
 *
 * @param {object} opts { roleName?:string, closing?:{index,text}, avoid?:string[] }
 */
export function buildAntiSlopRules(opts = {}) {
  const roleName = String(opts?.roleName ?? '').trim()
  const closing = opts?.closing
  const avoid = Array.isArray(opts?.avoid) ? opts.avoid.filter(Boolean).slice(0, 4) : []

  /*
   * 字数是有代价的：这一段每轮常驻。
   * 所以词表只取前若干个最有代表性的（列举的作用是"让模型知道边界在哪"，
   * 列 10 个和列 6 个效果差不多，但每轮差 60 字），描述一律用短句。
   * 当前约 800 字 ≈ 600 tokens。
   */
  const lines = [
    '## 反 AI 味（硬要求，和上面的语气要求同等优先）',
    '',
    '人味不在措辞华丽，在**具体**和**不整齐**。下面这些是大模型的母语，逐条禁止。',
    '',
    '**开头**：不许客服报幕（' +
      SLOP_OPENERS.slice(0, 6).map((w) => `「${w}」`).join('/') +
      '），不许复述对方的问题再答——直接答。',
    '',
    '**收尾**：不许把决定权推回去（' +
      SLOP_CLOSERS.slice(0, 8).map((w) => `「${w}」`).join('/') +
      '）；不许假升华、喊口号、打气。事情说完就停。',
    '',
    '**句式**',
    '- 「不是A，而是B」一轮最多一次，第二次就是套路。',
    '- 「不仅…而且/更是…」、三句排比、三个词并排（效率、体验与安全），都不凑。',
    '- 「首先/其次/最后」只在真的三条以上时用。',
    '- 填充词删掉：' + SLOP_WORDS.filler.slice(0, 8).map((w) => `「${w}」`).join('/') + '。',
    '- 黑话换人话：' + SLOP_WORDS.jargon.slice(0, 8).map((w) => `「${w}」`).join('/') + '。',
    '- 不借模糊信源（「业内专家认为」）；一句话不塞两个破折号。',
    '',
    '**形状**：叙述不要改成「加粗小标题+冒号」清单（除非本身就是参数表）；不要装饰性 emoji。',
    '',
    '**必须**',
    '- 至少一处**具体锚点**：数字、文件名、报错原文、路径、现象。全是形容词没有可指认的东西，就是 AI 味。',
    '- 句长有长有短，允许一句话只有四五个字。',
    '- 该下判断就下判断（「我觉得不行」），不用「视情况而定」圆场。'
  ]

  if (roleName) {
    lines.push('')
    lines.push(`这些不覆盖${roleName}的说话方式——口癖、语气词、称呼、突然的短句照人设来。去 AI 味是去掉大模型的母语，不是去掉她的口音。`)
  }

  if (closing?.text) {
    lines.push('')
    lines.push(`**这一轮怎么收尾** —— ${closing.text}。这是结构变奏，不是话术模板，别写成一句固定的话。`)
  }

  if (avoid.length) {
    lines.push('')
    lines.push('**最近用过的收尾（换形状）**：' + avoid.map((a) => String(a).slice(0, 24)).join('；'))
  }

  return lines.join('\n')
}

/**
 * 运行时提醒：上一轮被判定有 AI 味时，生成一句**点名具体问题**的短提醒。
 *
 * 为什么不写死一句「回到她的语气」：
 *   1. 那句会自己变成固定句式（模型每轮都看到同一句提醒，就照着同一句回答）
 *   2. 写死人设口癖会在换记忆包之后变成错误指令（`buildPersonaPrompt` 已经踩过）
 *
 * @param {string} text 上一轮回复正文
 * @param {object} opts { roleName?:string, closing?:{index,text}, limit?:number }
 */
export function slopFeedback(text, opts = {}) {
  const roleName = String(opts?.roleName ?? '').trim()
  const limit = Number(opts?.limit) || 3
  const { hits } = detectSlop(text)
  if (!hits.length) return ''

  // 同类只留一条，避免「不值得注意 + 值得一提 + 总的来说」刷屏三条一样的
  const seen = new Set()
  const picked = []
  for (const h of hits) {
    if (seen.has(h.kind)) continue
    seen.add(h.kind)
    picked.push(h)
    if (picked.length >= limit) break
  }

  const lines = ['', '>', '> **这一轮的味道跑偏了**（上一段回复里的具体问题）：']
  for (const h of picked) lines.push(`> - ${h.why}${h.sample ? `（命中：${h.sample}）` : ''}`)
  const closing = opts?.closing
  if (closing?.text) {
    lines.push(`> 收尾换个形状：${closing.text}。`)
  } else {
    lines.push('> 收尾别把决定权推回去，事情说完就停。')
  }
  if (roleName) lines.push(`> 内容照旧，语气照${roleName}。`)
  return lines.join('\n')
}

/** 给 announce.js 用：把规则压成一行（口播提示词里位置有限） */
export function slopLineForSpeech() {
  const closers = SLOP_CLOSERS.slice(0, 10).map((w) => `「${w}」`).join(' / ')
  const fillers = SLOP_WORDS.filler.slice(0, 6).map((w) => `「${w}」`).join(' / ')
  return [
    `- 收尾不许是这些：${closers}，也别用近义的说法。`,
    `- 不用 ${fillers} 这类填充词；不要「不是A而是B」的对偶句。`,
    '- 至少有一处具体的东西：一个数字、一个文件名、一个现象。'
  ].join('\n')
}
