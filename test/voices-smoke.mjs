/**
 * voices-smoke —— 多角色嗓子的清单与解析
 *
 * 这一套只测纯函数（不碰引擎、不碰 GPU）：
 *   1. 没有清单文件时，爱莉希雅仍然可用（她走脚本里写死的常量）
 *   2. 清单里权重或参考音频不在磁盘上的，usable=false 并给出原因
 *   3. 文件全在的，usable=true
 *   4. 清单坏了 / 不是 JSON，不抛错，退回只有爱莉希雅
 *   5. voicesSize 能算出目录字节数
 *
 * 为什么要专门测「文件不在」：清单是生成器写的，换台机器权重没拷过来
 * 就会「面板上有个凯文，点了没声音」——那时用户根本不知道是自己没装权重。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { listVoices, readVoices, voicesFile, voicesSize, avatarOf } from '../lib/voices.js'

const dir = mkdtempSync(path.join(tmpdir(), 'voices-smoke-'))
const pluginRoot = path.join(dir, 'plugin')
mkdirSync(pluginRoot, { recursive: true })

function writeManifest(data) {
  const file = path.join(pluginRoot, 'voices', 'voice_roles.json')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), 'utf8')
  return file
}

function touch(rel) {
  const abs = path.join(pluginRoot, rel)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, 'x')
  return abs
}

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ✓ ' + name)
  } catch (error) {
    failed += 1
    console.log('  ✗ ' + name + ' —— ' + (error?.message ?? error))
  }
}

console.log('1) 没有清单文件')

check('路径落在 <插件>/voices/voice_roles.json', () => {
  const file = voicesFile({ root: pluginRoot })
  assert.equal(path.basename(file), 'voice_roles.json')
  assert.equal(path.basename(path.dirname(file)), 'voices')
})

const empty = listVoices({ root: pluginRoot })
check('只有爱莉希雅一个', () => {
  assert.equal(empty.total, 1)
  assert.equal(empty.voices.length, 1)
  assert.equal(empty.voices[0].id, 'elysia')
})
check('爱莉希雅始终可用，且标记为内置', () => {
  const elysia = empty.voices[0]
  assert.equal(elysia.usable, true)
  assert.equal(elysia.builtin, true)
  assert.equal(elysia.reason, '')
})
check('没有清单时可用数也是 1', () => {
  assert.equal(empty.usable, 1)
})
check('readVoices 读不到时 roles 是空对象', () => {
  const r = readVoices({ root: pluginRoot })
  assert.deepEqual(r.roles, {})
})

console.log('2) 权重或参考音频缺失')

const sovitsOk = touch('weights/kevin_e6_s100_l32.pth')
const gptOk = touch('weights/gpt_v2.ckpt')
const refOk = touch('refs/kevin.wav')
writeManifest({
  version: 1,
  engine: 'D:/tts',
  copy: false,
  roles: {
    kevin: { name: '凯文·卡斯兰娜', sovits: sovitsOk, gpt: gptOk, ref: refOk, refText: '我知道。', n: 338 },
    mei: { name: '雷电芽衣', sovits: path.join(pluginRoot, 'weights/missing.pth'), gpt: gptOk, ref: refOk, refText: '嗯。', n: 1200 },
    sakura: { name: '樱', sovits: sovitsOk, gpt: gptOk, ref: path.join(pluginRoot, 'refs/missing.wav'), refText: '……', n: 589 },
    griseo: { name: '格蕾修', gpt: gptOk, ref: refOk, refText: '星星。', n: 0 }
  }
})

const mixed = listVoices({ root: pluginRoot })
check('五个条目（爱莉希雅 + 四个）', () => {
  assert.equal(mixed.total, 5)
})
check('权重与参考都在 → 可用', () => {
  const k = mixed.voices.find((v) => v.id === 'kevin')
  assert.equal(k.usable, true, 'kevin 应该可用')
  assert.equal(k.reason, '')
  assert.equal(k.chars, 338)
})
check('权重不在 → 不可用，原因写清楚', () => {
  const m = mixed.voices.find((v) => v.id === 'mei')
  assert.equal(m.usable, false)
  assert.match(m.reason, /权重/)
})
check('参考音频不在 → 不可用，原因写清楚', () => {
  const s = mixed.voices.find((v) => v.id === 'sakura')
  assert.equal(s.usable, false)
  assert.match(s.reason, /参考/)
})
check('sovits 字段空 → 不可用', () => {
  const g = mixed.voices.find((v) => v.id === 'griseo')
  assert.equal(g.usable, false)
  assert.match(g.reason, /权重/)
})
check('可用数只数真正能用的（爱莉希雅 + kevin）', () => {
  assert.equal(mixed.usable, 2)
})
check('name 带过来了（面板要显示中文名）', () => {
  assert.equal(mixed.voices.find((v) => v.id === 'kevin').name, '凯文·卡斯兰娜')
})

console.log('3) 清单坏掉')

writeManifest('{ this is not json')
const broken = listVoices({ root: pluginRoot })
check('坏 JSON 不抛错，退回只有爱莉希雅', () => {
  assert.equal(broken.total, 1)
  assert.equal(broken.voices[0].id, 'elysia')
})

writeManifest({ version: 1 })
const noRoles = listVoices({ root: pluginRoot })
check('没有 roles 字段也不抛错', () => {
  assert.equal(noRoles.total, 1)
})

console.log('4) 目录体积')

writeManifest({ version: 1, roles: {} })
check('voicesSize 大于 0（清单本身占字节）', () => {
  assert.ok(voicesSize({ root: pluginRoot }) > 0)
})
check('目录不存在时返回 0', () => {
  assert.equal(voicesSize({ root: path.join(dir, 'nowhere') }), 0)
})

console.log('5) 真实插件目录')

const realRoot = path.resolve(import.meta.dirname, '..')
const real = listVoices({ root: realRoot })
check('真实目录里爱莉希雅排第一且可用', () => {
  assert.equal(real.voices[0].id, 'elysia')
  assert.equal(real.voices[0].usable, true)
})
check('真实目录里每个条目都有 id 与 name', () => {
  for (const v of real.voices) {
    assert.ok(String(v.id || '').length > 0, 'id 不能为空')
    assert.ok(String(v.name || '').length > 0, v.id + ' 的 name 不能为空')
  }
})

console.log('6) 头像解析')

// 假插件根：voices/avatars/ 与 assets/ 两个位置都试
const fake = path.join(dir, 'fake-root')
mkdirSync(path.join(fake, 'voices', 'avatars'), { recursive: true })
mkdirSync(path.join(fake, 'assets'), { recursive: true })
writeFileSync(path.join(fake, 'assets', 'elysia-avatar.png'), 'x')
check('没有该角色头像时退回爱莉希雅那张', () => {
  const p = avatarOf('nosuchrole', { root: fake })
  assert.equal(path.basename(p), 'elysia-avatar.png')
})
writeFileSync(path.join(fake, 'voices', 'avatars', 'mei.png'), 'x')
check('voices/avatars/<id>.png 优先', () => {
  assert.equal(path.basename(avatarOf('mei', { root: fake })), 'mei.png')
})
writeFileSync(path.join(fake, 'voices', 'avatars', 'kevin.jpg'), 'x')
check('jpg 也能认', () => {
  assert.equal(path.basename(avatarOf('kevin', { root: fake })), 'kevin.jpg')
})
check('role 为空时也返回一张兜底图（不返回空串）', () => {
  assert.ok(String(avatarOf('', { root: fake })).length > 0)
})
check('什么都找不到时返回空串，不抛错', () => {
  assert.equal(avatarOf('mei', { root: path.join(dir, 'nowhere') }), '')
})
const realAvatar = avatarOf('mei', { root: path.resolve(import.meta.dirname, '..') })
check('真实插件目录里雷电芽衣有头像', () => {
  assert.equal(path.basename(realAvatar), 'mei.png')
})

rmSync(dir, { recursive: true, force: true })

console.log('')
if (failed) {
  console.log(`voices-smoke: ${failed} 项失败 / ${passed + failed} 项`)
  process.exit(1)
}
console.log(`voices-smoke: ALL OK（${passed} 项）`)
