/**
 * 多会话口播隔离：每个会话各存各的气泡；只有当前 active 的会话能出声。
 * 用可控的 fake player 验证停旧播新、后台待命、迟到音频拦截。
 */
import { createSpeechHub } from '../lib/speechhub.js'

const problems = []
function check(name, cond, detail) {
  if (cond) console.log(`  ok   ${name}`)
  else {
    problems.push(name)
    console.log(`  FAIL ${name}${detail ? ` -> ${detail}` : ''}`)
  }
}
const plays = []
const stops = []
const pending = new Map()
function fakePlay(file) {
  plays.push(file)
  return new Promise((resolve) => {
    pending.set(file, () => resolve({ played: true, file }))
  })
}
function finish(file) {
  const done = pending.get(file)
  if (done) {
    pending.delete(file)
    done()
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

const hub = createSpeechHub({ play: fakePlay, stop: () => { stops.push(Date.now()); return { stopped: true } } })

console.log('1) 两个会话各自保存，后说的 B 不会覆盖 A 的气泡')
{
  hub._reset()
  hub.setActive('')
  plays.length = 0
  const a = hub.setSpeech('s-A', { text: 'A 的口播' })
  hub.updateFile('s-A', a.token, 'A.wav')
  const b = hub.setSpeech('s-B', { text: 'B 的口播' })
  hub.updateFile('s-B', b.token, 'B.wav')
  check('未激活任何会话时合成了也不自动播', plays.length === 0, JSON.stringify(plays))
  check('A 仍能拿到自己的文字和音频', hub.latest('s-A')?.text === 'A 的口播' && hub.latest('s-A')?.file === 'A.wav')
  check('B 拿到自己的，不是 A 的', hub.latest('s-B')?.text === 'B 的口播' && hub.latest('s-B')?.file === 'B.wav')
  check('无会话参数的旧接口拿最近一条 B', hub.latest()?.sessionId === 's-B')
}

console.log('2) 切到 A 只播 A；A 没播完切到 B 会停 A 并播 B')
{
  hub._reset()
  hub.setActive('')
  plays.length = 0
  stops.length = 0
  const a = hub.setSpeech('s-A', { text: 'A' })
  hub.updateFile('s-A', a.token, 'A.wav')
  const b = hub.setSpeech('s-B', { text: 'B' })
  hub.updateFile('s-B', b.token, 'B.wav')
  hub.setActive('s-A')
  check('激活 A 播放 A.wav', plays.length === 1 && plays[0] === 'A.wav', JSON.stringify(plays))
  check('playingSession=A', hub.playingSessionId() === 's-A')
  hub.setActive('s-B')
  check('切到 B 立刻停止 A', stops.length >= 1)
  check('切到 B 播放 B.wav', plays.length === 2 && plays[1] === 'B.wav', JSON.stringify(plays))
  check('playingSession=B', hub.playingSessionId() === 's-B')
  await tick()
  finish('A.wav')
  await tick()
  await tick()
  check('迟到的 A 播放结束不会把正在播的 B 状态清掉', hub.playingSessionId() === 's-B')
  hub.setActive('s-B')
  check('同一会话重复上报不会重播', plays.length === 2, JSON.stringify(plays))
}

console.log('3) 后台会话的新口播只待命，切过去才播；后台会话合成完不能打断当前会话')
{
  hub._reset()
  hub.setActive('s-A')
  plays.length = 0
  stops.length = 0
  const a = hub.setSpeech('s-A', { text: 'A' })
  hub.updateFile('s-A', a.token, 'A.wav')
  check('当前 A 开始播', plays.join(',') === 'A.wav', JSON.stringify(plays))
  const b = hub.setSpeech('s-B', { text: 'B' })
  hub.updateFile('s-B', b.token, 'B.wav')
  check('B 在后台合成完不播放也不停 A', plays.join(',') === 'A.wav' && stops.length === 0, JSON.stringify({ plays, stops }))
  hub.setActive('s-B')
  check('切到 B 才播放 B 的待命音频', plays.join(',') === 'A.wav,B.wav', JSON.stringify(plays))
  check('切会话会停掉 A', stops.length === 1)
}

console.log('4) 切回旧会话会再次跟随该会话自己的最新语音')
{
  hub._reset()
  hub.setActive('s-A')
  plays.length = 0
  const a = hub.setSpeech('s-A', { text: 'A' })
  hub.updateFile('s-A', a.token, 'A.wav')
  finish('A.wav')
  await hub._lastPlay()
  const b = hub.setSpeech('s-B', { text: 'B' })
  hub.updateFile('s-B', b.token, 'B.wav')
  finish('B.wav')
  await tick()
  hub.setActive('s-B')
  finish('B.wav')
  await hub._lastPlay()
  hub.setActive('s-A')
  check('切回 A 播放 A.wav 而不是 B', plays.includes('A.wav') && plays.includes('B.wav'), JSON.stringify(plays))
  check('最后一段属于 A', hub.playingSessionId() === 's-A')
}

console.log('5) 同会话来了更新的一句：旧音频或旧合成结果不能覆盖新口播')
{
  hub._reset()
  hub.setActive('s-A')
  plays.length = 0
  stops.length = 0
  const old = hub.setSpeech('s-A', { text: '旧话' })
  hub.updateFile('s-A', old.token, 'old.wav')
  const newest = hub.setSpeech('s-A', { text: '新话' })
  check('新文字发布后 latest 已是新话', hub.latest('s-A').text === '新话')
  hub.updateFile('s-A', old.token, 'late-old.wav')
  check('迟到的旧 token 不能把音频挂到新气泡', hub.latest('s-A').file === '', hub.latest('s-A').file)
  hub.updateFile('s-A', newest.token, 'new.wav')
  check('新音频会替换同会话正在播的旧音频', plays.at(-1) === 'new.wav' && stops.length >= 1, JSON.stringify({ plays, stops }))
  finish('old.wav')
  await tick()
  check('旧播放结束不清除新播放状态', hub.playingSessionId() === 's-A' && hub.latest('s-A').file === 'new.wav')
}

console.log('6) 离开会话视图（active 为空）立即停止当前语音')
{
  hub._reset()
  hub.setActive('s-A')
  const a = hub.setSpeech('s-A', { text: 'A' })
  hub.updateFile('s-A', a.token, 'A.wav')
  const stopsBefore = stops.length
  hub.setActive('')
  check('上报空会话后停止并清空 playing', stops.length > stopsBefore && hub.playingSessionId() === '')
  finish('A.wav')
  await tick()
}

console.log('')
if (problems.length) {
  console.log(`speech-sessions-smoke: ${problems.length} 项失败`)
  for (const p of problems) console.log('  - ' + p)
  process.exit(1)
}
console.log('speech-sessions-smoke: 全部通过')
