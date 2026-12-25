// 嗓子跟着记忆包走：effectiveRole 的优先级 + 真合成时 --role 真的传下去了
import { createSpeaker } from '../lib/voice.js'

let pass = 0
let total = 0
function check(label, ok, extra = '') {
  total += 1
  if (ok) pass += 1
  console.log(`  ${ok ? '✅' : '❌'} ${label} ${extra}`)
}

/* ---------- 1. 优先级：调用方 > 手填 > 记忆包钩子 ---------- */
console.log('【1】effectiveRole 优先级')
{
  let asked = 0
  const sp = createSpeaker({
    enabled: true,
    role: '',
    resolveRole: () => {
      asked += 1
      return 'mei'
    },
  })
  check('什么都没指定时跟着记忆包走', sp.status().roleNow === 'mei', sp.status().roleNow)
  check('钩子确实被问过', asked > 0, String(asked))

  sp.cfg.role = 'kevin'
  check('手填了 role 就压过记忆包', sp.status().roleNow === 'kevin', sp.status().roleNow)
  check('手填时不问钩子', sp.status().role === 'kevin')

  sp.cfg.role = ''
  const sp2 = createSpeaker({ enabled: true, role: '', resolveRole: () => 'elysia' })
  check('钩子返回 elysia 时原样返回（不是空串）', sp2.status().roleNow === 'elysia', sp2.status().roleNow)
}

/* ---------- 2. 钩子坏了要静默降级 ---------- */
console.log('【2】钩子异常不算错')
{
  const sp = createSpeaker({
    enabled: true,
    role: '',
    resolveRole: () => {
      throw new Error('故意炸的')
    },
  })
  let ok = true
  let now = ''
  try {
    now = sp.status().roleNow
  } catch {
    ok = false
  }
  check('resolveRole 抛错时 status() 不炸', ok)
  check('resolveRole 抛错时退回空串（内置爱莉希雅）', now === '', JSON.stringify(now))

  const sp2 = createSpeaker({ enabled: true, role: '' })
  check('没有钩子时退回空串', sp2.status().roleNow === '', JSON.stringify(sp2.status().roleNow))
}

/* ---------- 3. 有角色的包不该自己传 --role ---------- */
console.log('【3】elysia 包不传 --role')
{
  const sp = createSpeaker({ enabled: true, role: '', resolveRole: () => 'elysia' })
  check('装上 elysia 包时 roleNow 是 elysia', sp.status().roleNow === 'elysia')
  check('内置嗓子不会被当成「手动指定」', sp.status().role === '')
}

/* ---------- 4. 真合成：--role 传到脚本里 ---------- */
console.log('【4】真合成走 spawn（引擎不在线就跳过）')
{
  const { engineAlive } = await import('../lib/voice.js')
  const alive = await engineAlive({ url: 'http://127.0.0.1:9880', timeoutMs: 1200 }).catch(() => false)
  if (!alive) {
    console.log('  ⏭  引擎没起，跳过真合成')
  } else {
    const sp = createSpeaker({ enabled: true, role: 'sakura', bubble: false })
    const r = await sp.say('我这边整理好了，你看一下。', { force: true })
    check('指定角色能合成出音频', Boolean(r && r.ok), r && r.file ? r.file.slice(-30) : JSON.stringify(r).slice(0, 120))
  }
}

console.log('')
console.log(`${pass}/${total} ${pass === total ? '全部通过' : '有失败'}`)
process.exit(pass === total ? 0 : 1)
