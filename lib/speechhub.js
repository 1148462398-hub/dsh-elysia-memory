/**
 * 按会话分开存口播，并且只有「当前正在看的会话」才有声音。
 *
 * 旧实现只有一个全局 lastSpeech，且合成后由服务端无条件播放：
 *   · A 会话说话时，B 窗口的口播数据被覆盖；切回 A 也找不到自己的气泡；
 *   · A 的口播还没播完，切到 B 仍能听见 A 的声音（串台）。
 *
 * 这里把两件事拆开：
 *   1. 气泡数据按 sessionId 永久各存一份（超出上限才淘汰最久没更新的）；
 *   2. 音频只由 setActive(sessionId) 放行：切到谁就停掉旧会话，播谁自己的最新一条。
 * 合成永远不等播放完成，避免一个会话的长语音堵住另一个会话的合成队列。
 */

export function createSpeechHub({ play = null, stop: stopFn = null, maxEntries = 200 } = {}) {
  const entries = new Map()
  let latestSession = null
  let activeSession = ''
  let tokenSeq = 0
  let playSeq = 0
  let playing = null // { sessionId, token, playToken }
  let lastPlayPromise = null

  function latest(sessionId) {
    const sid = String(sessionId ?? '')
    if (sid) return entries.get(sid) || null
    return latestSession !== null ? entries.get(latestSession) || null : null
  }

  /** 发布一条新的口播文字；旧的同会话口播立刻被替换，迟到的旧音频会被 token 拦截。 */
  function setSpeech(sessionId, data = {}) {
    const sid = String(sessionId ?? '')
    const entry = {
      ...data,
      sessionId: sid,
      token: ++tokenSeq,
      file: '',
      played: false,
      at: data.at ?? Date.now()
    }
    entries.delete(sid)
    entries.set(sid, entry)
    latestSession = sid
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      entries.delete(oldest)
    }
    return entry
  }

  function safeStop() {
    try {
      stopFn?.()
    } catch {
      /* 停止失败不能让状态机崩 */
    }
  }

  /** 播放某会话的一条口播。同一会话来了更新的一条，也会先停旧再播新。 */
  function playEntry(sid, entry) {
    if (!entry || !entry.file || typeof play !== 'function') {
      return Promise.resolve({ played: false, reason: 'no-audio' })
    }
    if (playing && (playing.sessionId !== sid || playing.token !== entry.token)) {
      safeStop()
    }
    const playToken = ++playSeq
    playing = { sessionId: sid, token: entry.token, playToken }
    entry.played = true
    let started
    try {
      // 同步发起播放，状态切换不额外等一个微任务；play 本身返回 Promise
      started = Promise.resolve(play(entry.file))
    } catch (e) {
      started = Promise.resolve({ played: false, reason: String(e?.message ?? e) })
    }
    lastPlayPromise = started
      .catch((e) => ({ played: false, reason: String(e?.message ?? e) }))
      .finally(() => {
        if (playing && playing.playToken === playToken) playing = null
      })
    return lastPlayPromise
  }

  /**
   * 合成完成：把音频挂回对应的会话。
   * token 不匹配说明该会话已经说了更新的一句，这个迟到的 wav 只能被丢弃。
   * 只有该会话正好是当前窗口时才立即播放；后台会话先待命，切过去再播。
   */
  function updateFile(sessionId, token, file) {
    const sid = String(sessionId ?? '')
    const entry = entries.get(sid)
    if (!entry || entry.token !== token) return null
    entry.file = typeof file === 'string' ? file : ''
    if (entry.file && activeSession === sid) void playEntry(sid, entry)
    return entry
  }

  /** 前端报告当前窗口切到了哪个会话；空串表示离开会话视图。 */
  function setActive(sessionId) {
    const next = String(sessionId ?? '')
    if (next === activeSession) {
      return { changed: false, activeSession, playing: Boolean(playing && playing.sessionId === activeSession) }
    }
    activeSession = next
    if (playing && playing.sessionId !== next) {
      safeStop()
      playing = null
    }
    const entry = entries.get(next)
    // 切到某个会话时播放它自己的最新口播（即使之前已经听过一次，切换回来仍跟随这个窗口）
    if (next && entry && entry.file) void playEntry(next, entry)
    return { changed: true, activeSession, playing: Boolean(playing && playing.sessionId === activeSession) }
  }

  function stop() {
    if (!playing) return { stopped: false, reason: 'not-playing' }
    const who = playing.sessionId
    safeStop()
    playing = null
    return { stopped: true, sessionId: who }
  }

  return {
    setSpeech,
    updateFile,
    setActive,
    latest,
    stop,
    entries: () => Array.from(entries.values()),
    latestSessionId: () => latestSession ?? '',
    activeSessionId: () => activeSession,
    playingSessionId: () => (playing ? playing.sessionId : ''),
    _lastPlay: () => lastPlayPromise,
    _reset() {
      entries.clear()
      latestSession = null
      activeSession = ''
      playing = null
      lastPlayPromise = null
    }
  }
}
