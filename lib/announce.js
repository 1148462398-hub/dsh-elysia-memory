/**
 * lib/announce.js —— 「口播」：把回复压成一句适合念出来的话
 *
 * ## 为什么需要这一层
 *
 * 用户原话：「思考过程和分析过程应该不用语音」「只需要的是和我沟通的部分」。
 * 直接念正文的问题：
 *   - 500 字的分析念 30 秒，跟不上对话
 *   - 夹英文术语（`messageText`、`type === 'text'`），念出来是灾难
 *   - 代码、表格、路径全在
 *
 * ## 两条路（B + C）
 *
 *   B. 模型主动调 memory_file_voice({action:"announce", text:"…"})
 *      —— 最快，跟正文一致，但依赖模型记得调
 *
 *   C. 插件在 turn/end 时兜底：拿正文再调一次 LLM，压成 60 字口语
 *      —— 保证不漏，代价是多一次小请求（约 1-2 秒）
 *
 * 谁先到用谁；B 调过之后，C 这一轮就跳过。
 *
 * ## 硬规矩
 *
 * 口播**只能压缩正文，不能超出正文**。
 * 正文说「做不到」，口播不能变成「可以试试」——那是欺骗。
 * 所以给 LLM 的提示词里明确要求「不新增任何信息」。
 */

import { slopLineForSpeech } from './humanize.js'

/**
 * 口播的「角度」池。
 *
 * 为什么不再给模板句：原来这里列了「工作做完啦。」「忙完啦。」这类示例，
 * 模型会照着抄——示例越具体，越容易变成固定句式。用户原话：
 * 「最后的总结口播里特别喜欢用工作做完了，这样够不够，你看行不行这种用词，
 * 非常单一，能否多扩展用词可能性，不要使用固定句式。」
 *
 * 现在只给「从哪个角度说」，不给句子；每轮按 seed 换一个角度。
 */
export const ANNOUNCE_ANGLES = [
  '只给结论，一句话到底，不铺垫不招呼',
  '先摆一个具体细节（数字、文件、现象），再给结论',
  '用对自己的评价或一句自我吐槽把结论带出来',
  '先把对方心里的疑问点破，再回答',
  '用一句短短的感叹起头，接着说正事',
  '直接回答「行不行 / 能不能」，不绕圈子',
  '说这轮里最意外的一件小事，收在态度上',
  '把结果说成一句给对方的话（接下来要注意什么）',
  '用一个小比喻或画面把结论讲清楚',
  '先说「本来以为」，再说「结果」，最后落结论'
]

/** 按 seed 取一个角度（确定性，便于测试；调用方每次传不同的 seed） */
export function pickAngle(seed) {
  const n = ANNOUNCE_ANGLES.length
  const i = Math.abs(Math.trunc(Number(seed) || 0)) % n
  return ANNOUNCE_ANGLES[i]
}

/**
 * 被点名要避开的句式。
 * 用户原话：「特别喜欢用工作做完了，这样够不够，你看行不行这种用词」。
 *
 * 2026-11-26：单子本身留在这里（有测试和外部调用依赖），
 * 但**扩充的部分**统一收到 `lib/humanize.js` 的 SLOP_CLOSERS 里——
 * 正文和口播共用一张表，才不会出现"口播改了、正文还在犯"。
 */
export const ANNOUNCE_BANNED = [
  '工作做完了',
  '工作做完',
  '做完了',
  '搞定了',
  '任务完成',
  '这样够不够',
  '够不够',
  '你看行不行',
  '行不行呀',
  '还有什么需要'
]

/** 返回命中的那句套话（没命中返回空串） */
export function hasBannedPhrase(text) {
  const s = String(text ?? '')
  if (!s) return ''
  return ANNOUNCE_BANNED.find((p) => s.includes(p)) || ''
}

/**
 * 口播的系统提示词。
 *
 * @param {string} angle 这一轮的角度（来自 ANNOUNCE_ANGLES）
 * @param {string[]} avoid 最近几轮已经念过的口播，用来说「别撞车」
 * @param {object} voice 可选：`{name, style}`（角色名 + 人设里「怎么说话」那一节）
 *
 * 2026-11-17：原来这里写死「你是爱莉希雅」「她爱用呢/呀/吧/哦/啦」。
 * 装上别人的记忆包之后，口播还在用爱莉希雅的语气念凯文的话——所以改成从人设里取：
 * 取不到才回退成中性的说法，绝不预设任何人的口癖。
 */
export function buildAnnounceSystem(angle, avoid = [], voice = {}) {
  const who = String(voice?.name ?? '').trim()
  const style = String(voice?.style ?? '').trim()
  const lines = [
    who ? `你是${who}，在跟一位熟悉的老朋友说话。` : '你在跟一位熟悉的老朋友说话。',
    '',
    '对方刚看完一段工作内容，你要把它**核心意思**说给他听。',
    '',
    '## 这一轮怎么开头',
    `**从「${angle}」这个角度说。**`,
    '这只是一种角度，不是模板——不要写成套话，也不要每轮都用同一个花样。',
    '',
    '## 语气',
    style || '照这个人平时说话的方式，句长、语气词、问句比例都保持一致。',
    '像跟人聊天，不像在汇报工作。',
    '',
    '## 结论必须如实',
    '- 把正文的结论和态度讲清楚，**不许改变结论**',
    '- 正文说失败就说失败，说成功就说成功，不许美化或掩盖',
    '- 丢过程、步骤、参数、列表',
    '',
    '## 不许说的话（这些句式已经用烂了）',
    ANNOUNCE_BANNED.map((p) => `「${p}」`).join(' / '),
    '也别用它们的近义套话。',
    '',
    '## 也不许是「AI 腔」',
    slopLineForSpeech(),
    '',
    '## 硬规矩',
    '1. **只用纯中文**，不出现任何英文单词、代码、路径、变量名。',
    '2. 全篇 **40-110 字**，短句为主，能一口气念完。',
    '3. 结论**不许新增正文里没有的信息**，只压缩不发挥。',
    '4. 语气自然，别用学术腔、别用「作为AI」这类话术。',
    '5. **绝对不要输出你的思考过程**。不要写「我需要」「用户要求」「把下面这段」',
    '   「等等」「实际上」这类话——那些是给你自己看的，用户会直接听到。',
    '6. 不要任何前缀、引号、解释，直接输出那句话本身。'
  ]
  if (Array.isArray(avoid) && avoid.length) {
    lines.push('')
    lines.push('## 最近几轮念过的（别撞车：换开头、换说法、换收尾）')
    for (const a of avoid.slice(0, 6)) {
      const s = String(a ?? '').trim()
      if (s) lines.push(`- ${s.slice(0, 80)}`)
    }
  }
  return lines.join('\n')
}

/** 兜底常量：别的代码 import 它时也要有个合法值 */
export const ANNOUNCE_SYSTEM = buildAnnounceSystem(pickAngle(0))

/**
 * 调 LLM 把正文压成口播。
 *
 * @param {object} ctx  cordis 上下文（用来 ctx.get('llm')）
 * @param {string} bodyText  完整正文
 * @param {object} options  { provider, model, timeoutMs, maxChars, angle, avoid, seed }
 * @returns {Promise<{ok:boolean, text?:string, reason?:string}>}
 */
export async function summarizeForSpeech(ctx, bodyText, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || 20000
  const maxChars = Number(options.maxChars) || 140

  const text = String(bodyText ?? '').trim()
  if (text.length < 20) {
    // 本来就很短，不用压
    return { ok: true, text: text.slice(0, maxChars), passthrough: true }
  }

  let llm
  let probe = 'unknown'
  try {
    llm = ctx?.get?.('llm')
    probe = llm === undefined ? 'undefined' : llm === null ? 'null' : typeof llm
  } catch (e) {
    llm = undefined
    probe = 'throw:' + (e?.message ?? e)
  }
  if (!llm || typeof llm.stream !== 'function') {
    return {
      ok: false,
      reason: 'llm-unavailable',
      // 把探测结果带出去，方便定位是「service 没注入」还是「注入了一个没 stream 的对象」
      probe,
      hasStream: Boolean(llm && typeof llm.stream === 'function'),
      keys: llm && typeof llm === 'object' ? Object.keys(llm).slice(0, 20) : []
    }
  }

  // 自动挑一个便宜的模型：优先 deepseek flash 一类
  let route = { provider: options.provider, model: options.model }
  if (!route.provider || !route.model) {
    try {
      const picked = await pickCheapModel(llm)
      if (picked) route = picked
    } catch {
      /* 挑不到就让 llm.stream 自己报错 */
    }
  }

  // 记录最终选用的 provider/model，失败时能一眼看出路由
  let routeInfo = { provider: route.provider ?? null, model: route.model ?? null }

  /*
   * 角度：调用方按轮次给 seed，这里换成一句「从哪个角度说」。
   * 没给 seed 就随机取一个——随机也比固定好。
   */
  const angle =
    typeof options.angle === 'string' && options.angle.trim()
      ? options.angle.trim()
      : pickAngle(
          Number.isFinite(Number(options.seed))
            ? Number(options.seed)
            : Math.floor(Math.random() * ANNOUNCE_ANGLES.length)
        )

  const avoid = Array.isArray(options.avoid) ? options.avoid.filter(Boolean) : []

  const messages = [
    {
      role: 'user',
      content: [{ type: 'text', text: `把下面这段压成一句口播（40-110 字）：\n\n${text.slice(0, 6000)}` }]
      /*
       * RequestUserInput 明确是 source?: never，**不能带 source**。
       * 之前照 better-sidebar 的 createUserMessage 手写 source 是错的；
       * 那是完整 UserMessage 的构造入口，不是这里的裸 RequestUserInput。
       */
    }
  ]

  /*
   * 最多两次：第一次跑了套话就换一句更有约束的话重来一次。
   * 只重试一次——口播不值得为了一句措辞多花两倍延迟。
   */
  let out = ''
  let banned = ''
  let attempt = 0
  while (attempt < 2) {
    attempt++
    const system = buildAnnounceSystem(angle, attempt === 1 ? avoid : [...avoid, out], options.voice || {})
    out = ''
    try {
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        messages,
        system,
        maxTokens: 300,
        signal: AbortSignal.timeout(timeoutMs)
      })
      let chunkCount = 0
      let firstChunkShape = ''
      let finishReason = null
      let errorChunk = null
      for await (const chunk of stream) {
        chunkCount++
        if (!firstChunkShape) {
          firstChunkShape =
            typeof chunk === 'string'
              ? 'string'
              : chunk && typeof chunk === 'object'
                ? `type=${chunk.type ?? '-'} keys=${Object.keys(chunk).slice(0, 6).join(',')}`
                : String(chunk)
        }
        if (chunk && chunk.type === 'finish') finishReason = chunk.reason ?? null
        if (chunk && chunk.type === 'error') errorChunk = chunk
        out += extractChunkText(chunk)
      }
      routeInfo = { ...routeInfo, chunkCount, firstChunkShape, outLen: out.length, finishReason, errorChunk, attempt }
    } catch (e) {
      return { ok: false, reason: `llm-error: ${e?.message ?? e}`, routeInfo }
    }

    out = cleanAnnounce(out, maxChars)
    banned = hasBannedPhrase(out)
    if (!banned) break
  }

  if (!out) return { ok: false, reason: 'empty', routeInfo }
  if (banned) {
    // 两次都还在说套话：与其念一句样板，不如这轮不念
    return { ok: false, reason: `banned-phrase: ${banned}`, routeInfo }
  }
  return { ok: true, text: out, angle, routeInfo }
}

/** 从模型清单里挑一个便宜的（flash/mini/turbo 优先） */
async function pickCheapModel(llm) {
  if (typeof llm.listProviders !== 'function') return null
  const providers = await llm.listProviders()
  if (!Array.isArray(providers) || !providers.length) return null

  /*
   * DSH 的 provider / model 对象字段不固定（对照 better-sidebar 的 providerEntryOf /
   * modelEntryOf：provider 的 id 可能是 provider/route/id，model 的 id 可能是 id/model/name）。
   * 用容错读取，读不到就跳过，绝不猜。
   */
  const firstStr = (...vals) => {
    for (const v of vals) if (typeof v === 'string' && v.trim() !== '') return v.trim()
    return ''
  }

  // 优先 deepseek 系
  const preferred =
    providers.find((p) => /deepseek/i.test(firstStr(p?.provider, p?.route, p?.id, p?.name, String(p ?? '')))) ??
    providers[0]
  const providerId = firstStr(preferred?.provider, preferred?.route, preferred?.id)
  if (!providerId || typeof llm.listModels !== 'function') return null

  const models = await llm.listModels(providerId)
  if (!Array.isArray(models) || !models.length) return null

  const CHEAP = /flash|mini|turbo|lite|fast|small/i
  const hit =
    models.find((m) => CHEAP.test(firstStr(m?.id, m?.model, m?.name))) ?? models[0]
  const modelId = firstStr(hit?.id, hit?.model, hit?.name)
  if (!modelId) return null
  return { provider: providerId, model: modelId }
}

/** 从 chunk 里抽文本（DSH 的 StreamChunk 协议，不是 OpenAI 的 delta 格式） */
function extractChunkText(chunk) {
  if (!chunk) return ''
  try {
    if (typeof chunk === 'string') return chunk

    /*
     * DSH 的 llm.stream 直接 yield StreamChunk：
     *   { type: 'text-delta', index, text }
     *   { type: 'reasoning-delta', index, text }
     *   { type: 'block-start' | 'block-end' | 'usage' | 'finish' }
     *
     * ⚠️ 之前按 OpenAI 的 chunk.choices[0].delta.content 解析，永远拿不到东西。
     *
     * ⚠️⚠️ 更严重的坑（2026-11-07 实测）：曾经把 `reasoning-delta` 也一起收进正文，
     * 理由是「口播模型应该不带思考」——**这个判断是错的**。
     * 日志证据（[sayText] 原样念出来的）：
     *   「我们需要回答用户。要求：把下面这段压成一句口播（50-90字）……」
     *   「用户说"把下面这段压成一句口播"……等等，这是对话里嵌套的指令？」
     * 模型把**思考过程**输出成了 reasoning-delta，又被并进口播文本念给用户听，
     * 听起来就是「怎么老在总结里听到这句指令」。
     *
     * 所以：**只收 text-delta，reasoning-delta 一律丢弃。**
     */
    if (chunk.type === 'reasoning-delta') return ''
    if (chunk.type === 'text-delta') {
      return typeof chunk.text === 'string' ? chunk.text : ''
    }

    // 兼容：有些适配器可能包装成 { time, chunk }
    if (chunk.chunk && typeof chunk.chunk === 'object') {
      return extractChunkText(chunk.chunk)
    }

    // 兜底：老格式（OpenAI delta / 直接 content / 直接 text）
    if (typeof chunk.text === 'string') return chunk.text
    const choice = chunk.choices?.[0]
    if (choice) {
      const d = choice.delta ?? choice.message
      if (typeof d?.content === 'string') return d.content
    }
  } catch {
    /* 提取失败就当没这一块 */
  }
  return ''
}

/** 清洗模型输出：去引号、去 markdown、限长 */
export function cleanAnnounce(text, maxChars = 140) {
  let s = String(text ?? '').trim()
  // 去掉可能的包装
  s = s.replace(/^["'「『]|["'」』]$/g, '').trim()
  s = s.replace(/^口播[：:]\s*/i, '').trim()
  // 去 markdown
  s = s.replace(/```[\s\S]*?```/g, '')
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/(\*\*|__)(.*?)\1/g, '$2')
  s = s.replace(/[*_#>]/g, '')
  /*
   * 只保留第一段（模型有时会多写）。
   * ⚠️ 必须在「空白收敛」**之前**做——否则 \s+ 会先把换行压成空格，
   * 后面再按 \n 找分段就永远找不到（实测「嗯。\n\n第二段不该有」这句没被截断）。
   */
  const paras = s
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (paras.length > 1 && paras[0].length >= 8) s = paras[0]
  // 空白收敛
  s = s.replace(/\s+/g, ' ').trim()

  /*
   * 第二道保险：如果文本里还残留「思考腔」或「被复述的指令」，直接判空。
   *
   * 为什么需要：只丢弃 reasoning-delta 还不够 —— 模型有时会把思考写进正文
   * （text-delta），比如开头一句「我们需要回答用户。」。那种东西念出来就是
   * 「怎么老在总结里听到这句话」。宁可这一轮不念，也不能念出一段说明书。
   *
   * 实测命中的原文（2026-11-07 日志）：
   *   「我们需要回答用户。要求：把下面这段压成一句口播（50-90字）……」
   *   「用户说"把下面这段压成一句口播"……等等，这是对话里嵌套的指令？」
   */
  const THINKING_TALK =
    /我们需要回答|我们需要|用户要求|用户说|把下面这段|压成一句口播|50-90\s*字|50-120\s*字|系统给的|系统提示|硬规矩|三段结构|等等[，,]?\s*这是|实际上我要|我要扮演/
  if (THINKING_TALK.test(s)) return ''

  return s.slice(0, maxChars)
}

/**
 * 本地兜底嘴替：小模型摘要失败时，直接从正文里摘一句能读的话。
 *
 * 气泡和口播不能因为摘要服务挂了就一起消失。这里只做确定性的清洗，
 * 不发任何网络请求；优先取正文最后一段有内容的文字（通常是收尾的话）。
 */
export function localSpeechFallback(bodyText, maxChars = 140) {
  const raw = String(bodyText ?? '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  const paras = raw
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
  const candidates = []
  for (const p of paras) {
    const one = cleanAnnounce(p, Math.max(maxChars * 4, 600))
    if (one && one.replace(/[\s*_#>|`~\-]/g, '').length >= 4 && !hasBannedPhrase(one)) candidates.push(one)
  }
  const pick = candidates.length ? candidates[candidates.length - 1] : cleanAnnounce(raw, maxChars)
  if (!pick) return ''
  const one = oneLine(pick).trim()
  if (one.length <= maxChars) return one
  const head = one.slice(0, maxChars)
  const cut = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('；'))
  return (cut >= Math.floor(maxChars * 0.45) ? head.slice(0, cut + 1) : head).trim()
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ')
}
