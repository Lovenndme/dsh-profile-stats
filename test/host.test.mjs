import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply, createController, readCache, HEAVY_REFRESH_MS, HEAVY_SESSION_EVENTS, isHeavySession } from '../index.js'
import {
  assistantEvent,
  createFakeHost,
  createFakeLiveSession,
  turnEndEvent,
  turnStartEvent,
  waitFor,
  withTemporaryHome,
} from './helpers/fake-host.mjs'

const SNAPSHOT = '/api/dsh-profile-stats/snapshot'
const REFRESH = '/api/dsh-profile-stats/refresh'
const UPDATE = '/api/dsh-profile-stats/update'
const ALIAS = '/api/dsh-profile-stats/alias'
const BILLING = '/api/dsh-profile-stats/billing'

const at = (month, day, hour = 12) => new Date(2026, month - 1, day, hour, 0, 0, 0).getTime()

function makeSessions() {
  return [
    {
      header: { id: 's1', createdAt: at(11, 5) },
      live: false,
      events: [
        assistantEvent({ seq: 0, time: at(11, 5), input: 100, output: 50, total: 150, provider: 'alpha', model: 'deepseek-v4-1-flash' }),
        turnStartEvent({ seq: 1, time: at(11, 5), turn: 't1' }),
        turnEndEvent({ seq: 2, time: at(11, 5) + 45000, turn: 't1' }),
      ],
    },
    {
      header: { id: 's2', createdAt: at(11, 6) },
      live: false,
      events: [
        assistantEvent({ seq: 0, time: at(11, 6), input: 150, output: 50, total: 200, provider: 'bravo', model: 'deepseek-v4-pro' }),
      ],
    },
  ]
}

async function boot(t, options = {}) {
  withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions(), ...options })
  const controller = createController(host.ctx)
  t.after(() => host.dispose())
  return { host, controller }
}

test('identity：profile.json 覆盖系统账户，坏文件 / 空字段回落到 os', async (t) => {
  withTemporaryHome(t)
  const dir = path.join(process.env.DSH_HOME, 'dsh-profile-stats')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'profile.json')
  const host = createFakeHost({ sessions: makeSessions() })
  t.after(() => host.dispose())
  const controller = createController(host.ctx)

  fs.writeFileSync(file, JSON.stringify({ name: '张三', handle: 'zhangsan', avatar: 'z' }))
  const full = controller.identity()
  assert.equal(full.name, '张三')
  assert.equal(full.handle, '@zhangsan', 'handle 缺 @ 时自动补上')
  assert.equal(full.avatar, 'Z', '头像取首字母大写')
  assert.equal(full.source, 'file')
  assert.equal(full.file, file)

  // 只覆盖一部分：其余字段各自回落
  fs.writeFileSync(file, JSON.stringify({ handle: '@someone' }))
  const partial = controller.identity()
  assert.equal(partial.handle, '@someone')
  assert.equal(partial.source, 'file')
  assert.ok(partial.name.length > 0, '没写 name 时用系统账户名')
  assert.equal(partial.avatar.length, 1)

  // 写坏的 JSON：当作没有覆盖，绝不抛错
  fs.writeFileSync(file, '{not json')
  const broken = controller.identity()
  assert.equal(broken.source, 'os')
  assert.ok(broken.handle.startsWith('@'))

  // 全是空字符串：同样当作没有覆盖
  fs.writeFileSync(file, JSON.stringify({ name: '   ', handle: '', avatar: '' }))
  assert.equal(controller.identity().source, 'os')
})

test('createController：一次扫描把会话折成快照，并落盘完整缓存', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('test')

  assert.equal(controller.state.scanning, false)
  assert.ok(controller.state.generatedAt > 0)
  assert.equal(controller.state.cache.complete, true)
  assert.deepEqual(Object.keys(controller.state.cache.sessions).sort(), ['s1', 's2'])
  assert.deepEqual(host.reads, ['s1', 's2'])

  const body = controller.snapshotBody()
  assert.equal(body.ok, true)
  assert.equal(body.scanning, false)
  assert.equal(body.firstScan, false)
  assert.equal(body.failedSessions, 0)
  assert.equal(body.totals.tokens, 350)
  assert.equal(body.totals.calls, 2)
  assert.equal(body.totals.sessions, 2)
  assert.equal(body.totals.longestTurnMs, 45000)
  assert.equal(body.daily.length, 2)
  assert.match(body.update.installed, /^\d+\.\d+\.\d+/)

  const cache = readCache()
  assert.equal(cache.complete, true)
  assert.deepEqual(Object.keys(cache.sessions).sort(), ['s1', 's2'])

  const identity = controller.identity()
  assert.equal(typeof identity.name, 'string')
  assert.ok(identity.name.length > 0)
  assert.ok(identity.handle.startsWith('@'))
  assert.equal(identity.avatar.length, 1)
})

test('createController：第二次扫描只重读活着的会话，已落盘的会话不再读', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('first')

  host.sessions[0].live = true
  host.sessions[0].events.push(
    assistantEvent({ seq: 3, time: at(11, 7), input: 60, output: 40, total: 100, provider: 'alpha', model: 'deepseek-v4-1-flash' }),
  )
  await controller.scan('second')

  assert.deepEqual(host.reads, ['s1', 's2', 's1'], '只有 live 的 s1 需要重读')
  assert.equal(controller.snapshotBody().totals.tokens, 450)
})

test('createController：会话被删掉后折叠结果留着，总量不往回掉', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('first')
  assert.equal(controller.snapshotBody().totals.tokens, 350)

  host.setSessions(makeSessions().slice(1))
  await controller.scan('second')

  // 日志已经不在磁盘上，重折不出来：折叠结果留着，只打一个 retired 标记，继续计入总量。
  // （旧实现直接 delete，删一次会话就让累计总量、花费、活跃天数往回掉。）
  assert.deepEqual(Object.keys(controller.state.cache.sessions).sort(), ['s1', 's2'])
  assert.equal(controller.state.cache.sessions.s1.retired, true, '退役记录要能读回缓存')
  const body = controller.snapshotBody()
  assert.equal(body.totals.tokens, 350, '删掉会话不等于那笔花费没发生过')
  assert.equal(body.totals.sessions, 2)
  assert.equal(body.totals.retiredSessions, 1)
  assert.equal(body.daily.length, 2, '那天还在，热力图不会自己消失')

  // 会话又出现在列表里：整份重折一次，退役标记清掉，数字不重复。
  host.setSessions(makeSessions())
  await controller.scan('third')
  assert.equal(controller.state.cache.sessions.s1.retired, undefined)
  assert.equal(controller.snapshotBody().totals.tokens, 350)
  assert.equal(controller.snapshotBody().totals.retiredSessions, 0)
})

test('createController：改「不统计名单」时，退役记录不落在新排除的供应商上就留着', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('first')
  host.setSessions(makeSessions().slice(1))
  await controller.scan('second')
  assert.equal(controller.snapshotBody().totals.tokens, 350)

  // 清空缓存重扫会把退役记录一起清掉，除非它和新名单无关：s1 用的是 alpha，排除 bravo 不该动它。
  const dir = path.join(process.env.DSH_HOME, 'dsh-profile-stats')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'aliases.json'), JSON.stringify({ providers: {}, excluded: ['bravo'] }))

  await controller.scan('excluded')
  assert.equal(controller.state.cache.sessions.s1.retired, true, 'alpha 的退役记录留着')
  assert.equal(controller.snapshotBody().totals.tokens, 150, 's2 用的是 bravo，被排掉了；s1 的 150 还在')

  // 排除的正好是退役记录用过的供应商：这条没法重折（日志没了），只能丢。
  fs.writeFileSync(path.join(dir, 'aliases.json'), JSON.stringify({ providers: {}, excluded: ['alpha', 'bravo'] }))
  await controller.scan('excluded-alpha')
  assert.equal(controller.state.cache.sessions.s1, undefined)
  assert.equal(controller.snapshotBody().totals.tokens, 0, '两家都被排掉')
})

test('createController：会话列表突然空了先不清缓存，持续一分钟还是空的才当真', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('first')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  host.setSessions([])
  await controller.scan('blip')
  assert.deepEqual(Object.keys(controller.state.cache.sessions).sort(), ['s1', 's2'], '空一下多半是宿主还没准备好')
  assert.equal(controller.snapshotBody().totals.tokens, 350)
  // 恢复了：计时清零
  host.setSessions(makeSessions())
  await controller.scan('back')
  host.setSessions([])
  await controller.scan('empty-starts')
  t.mock.timers.tick(59000)
  await controller.scan('still-grace')
  assert.equal(Object.keys(controller.state.cache.sessions).length, 2)
  t.mock.timers.tick(2000)
  await controller.scan('really-empty')
  // 名单真的空了才动手：这些会话的日志已经没了，折叠结果退役保留，数字不往回掉。
  assert.equal(Object.keys(controller.state.cache.sessions).length, 2)
  t.mock.timers.tick(3000)
  assert.equal(controller.snapshotBody().totals.tokens, 350)
  assert.equal(controller.snapshotBody().totals.retiredSessions, 2)
})

test('createController：扫描时还活着的会话结束后再读一次，补上最后一次扫描之后写下的那段', async (t) => {
  const sessions = makeSessions()
  sessions[0].live = true
  const { host, controller } = await boot(t, { sessions })
  await controller.scan('first')
  assert.equal(controller.snapshotBody().totals.tokens, 350)
  assert.equal(controller.state.cache.sessions.s1.live, true)

  // 两次扫描之间：又写了一步，然后会话结束
  host.sessions[0].events.push(assistantEvent({ seq: 3, time: at(11, 5, 13), input: 6000, output: 200, provider: 'alpha', model: 'deepseek-v4-1-flash' }))
  host.sessions[0].live = false
  host.reads.length = 0
  await controller.scan('ended')
  assert.deepEqual(host.reads, ['s1'], '结束后补读一次')
  assert.equal(controller.snapshotBody().totals.tokens, 6550)
  assert.equal(controller.state.cache.sessions.s1.live, false)

  // 之后不再重读，重启后也是完整的
  host.reads.length = 0
  await controller.scan('after')
  assert.deepEqual(host.reads, [])
  assert.equal(readCache().sessions.s1.tokens, 6350)
})

/** 造一个超长会话：seq 从 0 连续排到 count - 1，每一步都带用量。 */
function bigSession(id, count, live = true) {
  const events = []
  for (let seq = 0; seq < count; seq += 1) {
    events.push(assistantEvent({ seq, time: at(11, 5) + seq, input: 1, output: 1, provider: 'alpha', model: 'deepseek-v4-1-flash' }))
  }
  return { header: { id, createdAt: at(11, 5) }, live, events }
}

test('isHeavySession：按上次折叠的最大事件序号判断超长会话', () => {
  assert.equal(isHeavySession(undefined), false, '没折过的会话不知道大小，按普通会话走')
  assert.equal(isHeavySession({ complete: false, seq: HEAVY_SESSION_EVENTS + 10 }), false, '不完整的折叠结果是旧的，不算数')
  assert.equal(isHeavySession({ complete: true, seq: HEAVY_SESSION_EVENTS - 2 }), false)
  assert.equal(isHeavySession({ complete: true, seq: HEAVY_SESSION_EVENTS - 1 }), true, 'seq + 1 条事件到线就算超长')
})

test('createController：超长存活会话独占读取，冷却期内不再整份重读', async (t) => {
  const big = bigSession('big', HEAVY_SESSION_EVENTS)
  const small = {
    header: { id: 'small', createdAt: at(11, 6) },
    live: true,
    events: [assistantEvent({ seq: 0, time: at(11, 6), input: 5, output: 5, provider: 'alpha', model: 'deepseek-v4-1-flash' })],
  }
  const { host, controller } = await boot(t, { sessions: [big, small] })

  // 首次扫描：还没有缓存，不知道谁大，都按普通会话读。
  await controller.scan('first')
  assert.equal(controller.snapshotBody().totals.calls, HEAVY_SESSION_EVENTS + 1)

  // 之后 big 有了 seq，算超长会话。用假时钟拨冷却，别真等 30 分钟。
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

  host.reads.length = 0
  await controller.scan('background')
  assert.deepEqual(host.reads, ['small'], '冷却期内的超长存活会话不重读，其它活会话照常')
  assert.equal(controller.snapshotBody().totals.calls, HEAVY_SESSION_EVENTS + 1, '跳过的会话照旧用缓存里的折叠结果')

  // 冷却到期：这一轮两个都该读，但 big 在途时不能有别的 readSession 同时在途。
  // 假的 readSession 平时是同步返回的，这里让每次读先等一个宏任务，才观察得到「在途时有没有别人挤进来」。
  let inflight = 0
  let peakDuringBig = 0
  const read = host.ctx.sessionQuery.readSession
  host.ctx.sessionQuery.readSession = async (id) => {
    inflight += 1
    if (id === 'big') peakDuringBig = Math.max(peakDuringBig, inflight)
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (id === 'big') peakDuringBig = Math.max(peakDuringBig, inflight)
      return await read(id)
    } finally {
      inflight -= 1
    }
  }
  t.mock.timers.tick(HEAVY_REFRESH_MS)
  host.reads.length = 0
  await controller.scan('background')
  assert.deepEqual(host.reads, ['big', 'small'], '冷却到期后重读，超长会话排在前面')
  assert.equal(peakDuringBig, 1, '超长会话在途时没有别的 readSession 同时在途')

  // 手动刷新（forced）不受冷却限制。
  host.reads.length = 0
  await controller.scan('forced')
  assert.deepEqual(host.reads, ['big', 'small'], '手动刷新照样重读超长会话')

  // 宿主重启（重建控制器）：冷却只记在内存里，重启后的首轮要重读一次拿最新数字。
  host.reads.length = 0
  const restarted = createController(host.ctx)
  await restarted.scan('restart')
  assert.deepEqual(host.reads, ['big', 'small'])
})

test('createController：超长会话结束后即使还在冷却期也补读一次尾巴', async (t) => {
  const big = bigSession('big', HEAVY_SESSION_EVENTS)
  const { host, controller } = await boot(t, { sessions: [big] })
  await controller.scan('first')
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

  host.reads.length = 0
  await controller.scan('cooling')
  assert.deepEqual(host.reads, [], '冷却期内的超长存活会话不重读')

  // 结束前又写了一步：这一轮必须补读，不能因为还在冷却期把它落下。
  big.events.push(assistantEvent({ seq: HEAVY_SESSION_EVENTS, time: at(11, 6), input: 10, output: 5, provider: 'alpha', model: 'deepseek-v4-1-flash' }))
  big.live = false
  await controller.scan('ended')
  assert.deepEqual(host.reads, ['big'], '结束后补读一次')
  assert.equal(controller.state.cache.sessions.big.live, false)
  assert.equal(controller.snapshotBody().totals.calls, HEAVY_SESSION_EVENTS + 1)

  host.reads.length = 0
  await controller.scan('after')
  assert.deepEqual(host.reads, [], '结束并补读之后不再重读')
})

/** 让出一次宏任务：等 finalizeLive 里 readEvents 的微任务链跑完。 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('createController：活会话走内存事件续折，不调用 readSession 整份重读', async (t) => {
  const header = { id: 'live1', createdAt: at(11, 5) }
  const sessions = [{ header, live: true, events: [] }]
  const liveById = new Map()
  const { host, controller } = await boot(t, { sessions, services: { sessions: { get: (id) => liveById.get(id) } } })
  const live = createFakeLiveSession(host, {
    header,
    events: [
      assistantEvent({ seq: 0, time: at(11, 5), input: 100, output: 50, total: 150, provider: 'alpha', model: 'deepseek-v4-1-flash' }),
      turnStartEvent({ seq: 1, time: at(11, 5), turn: 't1' }),
    ],
  })
  liveById.set('live1', live)

  // 首次扫描：从活会话内存里的事件折基线，不走 sessionQuery.readSession（那条路要整份解压 + 克隆）
  await controller.scan('first')
  assert.deepEqual(host.reads, [], '活会话不调用 readSession')
  assert.deepEqual(live.readCalls, [[0, 2]])
  assert.equal(controller.snapshotBody().totals.tokens, 150)
  assert.equal(controller.state.cache.sessions.live1.seq, 1)
  assert.equal(controller.state.cache.sessions.live1.live, true)

  // 新提交一条事件：session/event 当场折进去，下一轮扫描一条也不用再读
  live.append(assistantEvent({ seq: 2, time: at(11, 6), input: 60, output: 40, total: 100, provider: 'alpha', model: 'deepseek-v4-1-flash' }))
  await controller.scan('second')
  assert.deepEqual(live.readCalls, [[0, 2]], '监听器已把新事件折完，扫描无需再读')
  assert.deepEqual(host.reads, [])
  assert.equal(controller.state.cache.sessions.live1.seq, 2)
  assert.equal(controller.snapshotBody().totals.tokens, 250)

  // 监听器漏掉的（没派发 session/event）：扫描只补读尾部那几条，不整份重读
  live.events.push(
    assistantEvent({ seq: 3, time: at(11, 6), input: 10, output: 5, provider: 'alpha', model: 'deepseek-v4-1-flash' }),
    assistantEvent({ seq: 4, time: at(11, 6), input: 10, output: 5, provider: 'alpha', model: 'deepseek-v4-1-flash' }),
  )
  await controller.scan('third')
  assert.deepEqual(live.readCalls, [[0, 2], [3, 5]], '只补读了漏掉的那一段')
  assert.deepEqual(host.reads, [])
  assert.equal(controller.snapshotBody().totals.tokens, 280)
})

test('createController：活会话结束（session/disposed）时用内存续折收尾，不再整份重读', async (t) => {
  const header = { id: 'live1', createdAt: at(11, 5) }
  const sessions = [{ header, live: true, events: [] }]
  const liveById = new Map()
  const { host, controller } = await boot(t, { sessions, services: { sessions: { get: (id) => liveById.get(id) } } })
  const live = createFakeLiveSession(host, {
    header,
    events: [assistantEvent({ seq: 0, time: at(11, 5), input: 100, output: 50, total: 150, provider: 'alpha', model: 'deepseek-v4-1-flash' })],
  })
  liveById.set('live1', live)
  await controller.scan('first')

  // 结束前最后写了一条（没走 session/event）：disposed 收尾时把这段尾巴折进去并标成结束
  live.events.push(assistantEvent({ seq: 1, time: at(11, 6), input: 40, output: 10, total: 50, provider: 'alpha', model: 'deepseek-v4-1-flash' }))
  liveById.delete('live1')
  host.sessions[0].live = false
  host.emit('session/disposed', live)
  await tick()

  host.reads.length = 0
  await controller.scan('ended')
  assert.deepEqual(host.reads, [], '结束收尾后不再整份重读')
  assert.deepEqual(live.readCalls, [[0, 1], [1, 2]])
  const fold = controller.state.cache.sessions.live1
  assert.equal(fold.live, false)
  assert.equal(fold.seq, 1)
  assert.equal(controller.snapshotBody().totals.tokens, 200)
})

test('createController：活会话内存续折失败时退回 readSession 整份读', async (t) => {
  const header = { id: 'live1', createdAt: at(11, 5) }
  const events = [assistantEvent({ seq: 0, time: at(11, 5), input: 100, output: 50, total: 150, provider: 'alpha', model: 'deepseek-v4-1-flash' })]
  const sessions = [{ header, live: true, events }]
  const liveById = new Map()
  const { host, controller } = await boot(t, { sessions, services: { sessions: { get: (id) => liveById.get(id) } } })
  const live = createFakeLiveSession(host, { header, events })
  live.readEvents = async () => {
    throw new Error('readEvents boom')
  }
  liveById.set('live1', live)

  await controller.scan('first')
  assert.deepEqual(host.reads, ['live1'], '内存续折走不通就退回整份读取')
  assert.equal(controller.snapshotBody().totals.tokens, 150)
  assert.equal(controller.state.errors.live1, undefined)
  assert.equal(controller.snapshotBody().failedSessions, 0)
})

test('createController：删掉的坏会话不再一直算「读失败」', async (t) => {
  const sessions = makeSessions()
  sessions.push({ header: { id: 'broken', createdAt: at(11, 6) }, live: false, broken: true })
  const { host, controller } = await boot(t, { sessions })
  await controller.scan('first')
  assert.equal(controller.snapshotBody().failedSessions, 1)
  host.setSessions(makeSessions())
  await controller.scan('second')
  assert.equal(controller.snapshotBody().failedSessions, 0)
})

test('createController：会话 id 叫 __proto__、事件里有 __proto__ 供应商也不会改到对象原型', async (t) => {
  const sessions = makeSessions()
  sessions.push({ header: { id: '__proto__' }, live: false, events: [assistantEvent({ seq: 0, time: at(11, 6), input: 1, output: 1 })] })
  sessions.push({
    header: { id: 'p', cwd: '__proto__' },
    live: false,
    events: [assistantEvent({ seq: 0, time: at(11, 6), input: 100, output: 10, provider: '__proto__', model: '__proto__' })],
  })
  const { controller } = await boot(t, { sessions })
  await controller.scan('first')
  assert.equal({}.inputTokens, undefined)
  assert.equal(Object.getPrototypeOf(controller.state.cache.sessions), Object.prototype)
  const body = controller.snapshotBody()
  assert.equal(body.totals.tokens, 460, '__proto__ 会话跳过；__proto__ 供应商照常计数')
  assert.equal(body.totals.byProvider['(__proto__)'], 110)
})

test('createController：单个会话读失败不影响其它会话，且下次扫描会重试', async (t) => {
  const sessions = makeSessions()
  sessions.push({ header: { id: 'broken', createdAt: at(11, 6) }, live: false, broken: true })
  const { host, controller } = await boot(t, { sessions })

  await controller.scan('first')
  const body = controller.snapshotBody()
  assert.equal(body.failedSessions, 1)
  assert.equal(body.totals.tokens, 350, '坏掉的会话不参与聚合，其它会话照常')
  assert.deepEqual(Object.keys(controller.state.cache.sessions).sort(), ['s1', 's2'])

  host.reads.length = 0
  await controller.scan('second')
  assert.deepEqual(host.reads, ['broken'], '没有缓存记录的失败会话必须重试（而不是被当成已完成）')
})

test('createController：首次扫描中途暴露 firstScan + 进度，结束后归零', async (t) => {
  const { host, controller } = await boot(t)
  host.holdReads()
  const running = controller.scan('first')

  await waitFor(() => controller.state.scanning, { label: '进入扫描' })
  const during = controller.snapshotBody()
  assert.equal(during.scanning, true)
  assert.equal(during.firstScan, true, '缓存为空的首次扫描要让页面显示进度')
  assert.deepEqual(during.progress, { done: 0, total: 2 })

  host.releaseReads()
  await running

  const after = controller.snapshotBody()
  assert.equal(after.scanning, false)
  assert.equal(after.firstScan, false)
  assert.deepEqual(after.progress, { done: 0, total: 0 })
})

test('createController：并发调用 scan 只会真正扫一次', async (t) => {
  const { host, controller } = await boot(t)
  await Promise.all([controller.scan('a'), controller.scan('b'), controller.scan('c')])
  assert.deepEqual(host.reads, ['s1', 's2'])
})

test('createController：kick 的保鲜门禁（刚扫完不重复扫）', async (t) => {
  const { host, controller } = await boot(t)
  controller.kick('view')
  await waitFor(() => controller.state.generatedAt > 0, { label: '首次扫描完成' })
  assert.deepEqual(host.reads, ['s1', 's2'])

  for (const reason of ['forced', 'view', 'background']) {
    controller.kick(reason)
  }
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(host.reads, ['s1', 's2'], '刚扫过的快照不该被三个入口各重扫一次')
})

test('createController：缓存已存在时冷启动直接用缓存，不等扫描', async (t) => {
  const { controller } = await boot(t)
  await controller.scan('first')
  const scannedAt = controller.state.generatedAt

  // 再起一个控制器（模拟插件重启）：应当立刻能从缓存算出聚合。
  const second = createController(createFakeHost().ctx)
  const body = second.snapshotBody()
  assert.equal(body.generatedAt, scannedAt, '生成的时刻跟着缓存走，页面能判断数据新旧')
  assert.equal(body.totals.tokens, 350, '缓存里的折叠结果启动即可用，不依赖本次扫描')
  assert.equal(body.totals.sessions, 2)
})

test('createController：首次扫描被打断（complete=false）时重启立刻补扫并显示进度', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('first')

  // 模拟「首扫写到一半就被关掉」：缓存里有部分会话，但显式标了 complete=false。
  const cacheFile = path.join(process.env.DSH_HOME, 'dsh-profile-stats', 'cache.json')
  const partial = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
  partial.complete = false
  fs.writeFileSync(cacheFile, JSON.stringify(partial))

  const restartedHost = createFakeHost({ sessions: makeSessions() })
  t.after(() => restartedHost.dispose())
  const restarted = createController(restartedHost.ctx)
  assert.equal(restarted.state.cache.complete, false)
  restartedHost.holdReads()
  restarted.kick('view')
  await waitFor(() => restarted.state.scanning, { label: '不完整缓存立刻补扫' })
  assert.equal(restarted.snapshotBody().firstScan, true, '补扫期间页面要显示进度（数字还不完整）')
  restartedHost.releaseReads()
  await waitFor(() => !restarted.state.scanning && restarted.state.cache.complete === true, { label: '补扫完成' })
})

test('createController：listSessions 抛错时扫描不卡死，恢复后能继续用', async (t) => {
  const { host, controller } = await boot(t)
  const original = host.ctx.sessionQuery.listSessions
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  t.after(() => {
    console.warn = originalWarn
  })

  host.ctx.sessionQuery.listSessions = async () => {
    throw new Error('listSessions boom')
  }
  await controller.scan('broken')
  assert.equal(controller.state.scanning, false)
  assert.equal(controller.state.inflight, null)
  assert.equal(controller.state.generatedAt, 0)
  assert.equal(controller.snapshotBody().ok, true, '扫描失败也要能回一份空快照，页面不能白屏')
  assert.equal(controller.snapshotBody().totals.tokens, 0)
  assert.ok(warnings.some((line) => line.includes('扫描失败')), '失败要留下日志')

  host.ctx.sessionQuery.listSessions = original
  await controller.scan('recover')
  assert.equal(controller.snapshotBody().totals.tokens, 350)
})

test('createController：同一个会话连续失败只报一次，换错因或恢复后再错会重新报', async (t) => {
  const { host, controller } = await boot(t)
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  t.after(() => {
    console.warn = originalWarn
  })
  const foldWarnings = () => warnings.filter((line) => line.includes('折叠失败'))
  const s1 = host.sessions.find((session) => session.header.id === 's1')

  // 一条永远读不出来的老会话：每轮都会重试、页面的失败数一直显示，但日志只留一次。
  s1.broken = 'cannot safely transform unclassified message source'
  s1.live = true // 活着的会话每轮都会重读，才能验证「恢复成功之后又坏」这一条
  await controller.scan('first')
  assert.equal(foldWarnings().length, 1, '第一次失败要留完整日志')
  assert.match(foldWarnings()[0], /s1/)
  assert.equal(controller.snapshotBody().failedSessions, 1)

  await controller.scan('second')
  assert.equal(foldWarnings().length, 1, '同一会话同一个错误再失败不重复打日志')
  assert.equal(host.reads.filter((id) => id === 's1').length, 2, '日志不重复，但读取照样每轮重试')
  assert.equal(controller.snapshotBody().failedSessions, 1, '失败数照旧显示')

  // 错因变了：要重新报一次，否则改坏的方式变了也看不出来。
  s1.broken = 'cannot safely transform unclassified message source (v2)'
  await controller.scan('third')
  assert.equal(foldWarnings().length, 2)
  assert.match(foldWarnings()[1], /v2/)

  // 恢复成功以后再失败：同样要重新报，不能被之前的去重挡掉。
  delete s1.broken
  await controller.scan('fourth')
  assert.equal(controller.snapshotBody().failedSessions, 0, '成功后失败数归零')
  s1.broken = 'disk read timeout'
  await controller.scan('fifth')
  assert.equal(foldWarnings().length, 3)
  assert.match(foldWarnings()[2], /disk read timeout/)
})

test('createController：缓存写不进去也照常出数（缓存只是加速层）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-blocker-'))
  const blocker = path.join(dir, 'not-a-dir')
  fs.writeFileSync(blocker, 'x')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = blocker
  const originalWarn = console.warn
  console.warn = () => {}
  t.after(() => {
    console.warn = originalWarn
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const host = createFakeHost({ sessions: makeSessions() })
  t.after(() => host.dispose())
  const controller = createController(host.ctx)
  await controller.scan('no-disk')

  assert.equal(controller.snapshotBody().totals.tokens, 350)
  assert.equal(controller.state.cache.complete, true, '内存里的缓存状态仍然完整，下次还能接着用')
})

test('createController：继承前缀的会话在扫描后按「原件是否还在」正确归类', async (t) => {
  // 记下这一轮之前的 DSH_HOME：本用例需要第二个「干净的家目录」，收尾时统一还原到它，
  // 这样无论 t.after 的执行顺序如何，结束时都不会留下一个指向已删除目录的环境变量。
  const outerHome = process.env.DSH_HOME
  const prefixEvents = [
    assistantEvent({ seq: 0, time: at(11, 1), input: 200, output: 100, total: 300, provider: 'alpha', model: 'deepseek-v4-1-flash' }),
  ]
  const sessions = [
    { header: { id: 'origin', createdAt: at(11, 1) }, live: false, events: prefixEvents },
    {
      header: { id: 'copy', createdAt: at(11, 2), parentSession: 'origin' },
      live: false,
      inheritedEventCount: 1,
      events: [
        ...prefixEvents,
        assistantEvent({ seq: 1, time: at(11, 2), input: 400, output: 100, total: 500, provider: 'bravo', model: 'deepseek-v4-pro' }),
      ],
    },
  ]
  const { controller } = await boot(t, { sessions })
  await controller.scan('first')
  const totals = controller.snapshotBody().totals
  assert.equal(totals.inheritedTokens, 300, '原件还在语料里 → 前缀只记账')
  assert.equal(totals.tokens, 800, '300（原件本体）+ 500（副本本体）')

  // 原件不在语料里时，副本的前缀就是唯一记录，必须补回总量，否则少算 300。
  // 换一个空缓存的新家目录：模拟这台机器上从来没有过原件（它不是「刚被删掉、折叠结果还在」）。
  const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-orphan-'))
  process.env.DSH_HOME = freshHome
  t.after(() => {
    // 还原到用例开始前的值（boot() 自己的清理也会还原到同一个值），再删目录。
    if (outerHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = outerHome
    fs.rmSync(freshHome, { recursive: true, force: true })
  })
  const orphanHost = createFakeHost({ sessions: [sessions[1]] })
  const orphan = createController(orphanHost.ctx)
  t.after(() => orphanHost.dispose())
  await orphan.scan('orphan')
  const orphanTotals = orphan.snapshotBody().totals
  assert.equal(orphanTotals.tokens, 800)
  assert.equal(orphanTotals.orphanedTokens, 300)
  assert.equal(orphanTotals.orphanedSessions, 1)
})

test('apply：注册五条同源路由，方法不对返回 405', async (t) => {
  withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())

  assert.deepEqual([...host.routes.keys()].sort(), [ALIAS, BILLING, REFRESH, SNAPSHOT, UPDATE].sort())
  assert.equal((await host.request(BILLING, 'GET')).json.error, 'method-not-allowed')
  assert.equal((await host.request(SNAPSHOT, 'POST')).json.error, 'method-not-allowed')
  assert.equal((await host.request(REFRESH, 'GET')).json.error, 'method-not-allowed')
  assert.equal((await host.request(UPDATE, 'GET')).json.error, 'method-not-allowed')
  assert.equal((await host.request(ALIAS, 'GET')).json.error, 'method-not-allowed')
  // HEAD 与 GET 同权（浏览器 / 探活脚本会发 HEAD）
  assert.equal((await host.request(SNAPSHOT, 'HEAD')).status, 200)
})

test('apply：GET 快照在扫描完成后给出完整数据，缓存落在 $DSH_HOME', async (t) => {
  withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())

  const first = await host.request(SNAPSHOT, 'GET')
  assert.equal(first.status, 200)
  assert.match(first.headers['content-type'], /application\/json/)
  assert.equal(first.headers['cache-control'], 'no-cache')
  assert.match(first.headers.etag, /^"[\w-]+"$/)
  assert.equal(first.json.ok, true)

  // 首次 GET 会顺带在后台起一次扫描；等它落盘后再取一次快照。
  await waitFor(() => readCache().complete === true, { label: '缓存落盘' })
  const second = await host.request(SNAPSHOT, 'GET')
  assert.equal(second.json.totals.tokens, 350)
  assert.equal(second.json.scanning, false)
})

test('apply：POST /refresh 接受请求；/update 在没有 pluginManager 时安全拒绝', async (t) => {
  withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())

  const refresh = await host.request(REFRESH, 'POST')
  assert.equal(refresh.status, 200)
  assert.equal(refresh.json.accepted, true)

  const update = await host.request(UPDATE, 'POST')
  assert.equal(update.status, 200)
  assert.deepEqual(update.json, { ok: false, error: 'manager-unavailable' })
})

test('apply：卸载时清掉定时器和路由（不留下后台扫描）', async (t) => {
  withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  host.dispose()
  assert.equal(host.routes.size, 0)
  assert.equal(host.disposers.length, 0)
  await assert.rejects(() => host.request(SNAPSHOT, 'GET'), /route not registered/)
})

/* ------------------------------------------------------------ 一键升级（假 registry） */

function fakeManager(overrides = {}) {
  const calls = { remove: 0, install: [] }
  const manager = {
    async listBundles() {
      return [{ name: 'dsh-profile-stats', version: '0.0.1', source: 'dsh-profile-stats', installed: true }]
    },
    async removeBundle(name) {
      calls.remove += 1
      return { application: 'applied', name }
    },
    async installBundle(spec, options) {
      calls.install.push({ spec, options })
      return { application: 'applied', version: '9.9.9' }
    },
    ...overrides,
  }
  return { manager, calls }
}

function stubRegistry(version, { ok = true } = {}) {
  const previous = globalThis.fetch
  globalThis.fetch = async () => {
    if (!ok) throw new Error('network down')
    return { ok: true, async json() { return { version } } }
  }
  return () => {
    globalThis.fetch = previous
  }
}

test('update：registry 有新版时 /update 完成 remove → install，并写结果文件', async (t) => {
  const { manager, calls } = fakeManager()
  const host = createFakeHost({ sessions: makeSessions(), services: { pluginManager: manager } })
  withTemporaryHome(t)
  t.after(() => host.dispose())
  const controller = createController(host.ctx)

  const restore = stubRegistry('9.9.9')
  t.after(restore)
  await controller.refreshUpdateInfo(true)

  const info = controller.updateInfo()
  assert.equal(info.latest, '9.9.9')
  assert.equal(info.installed, '0.0.1')
  assert.equal(info.canUpdate, true)
  assert.equal(info.available, true)

  assert.deepEqual(controller.startUpdate(), { ok: true, target: '9.9.9' })
  // 防重入
  assert.equal(controller.startUpdate().error, 'in-progress')

  await waitFor(() => fs.existsSync(path.join(process.env.DSH_HOME, 'dsh-profile-stats', 'update.json')), {
    label: '升级结果落盘',
  })
  const result = JSON.parse(fs.readFileSync(path.join(process.env.DSH_HOME, 'dsh-profile-stats', 'update.json'), 'utf8'))
  assert.equal(result.ok, true)
  assert.equal(result.target, '9.9.9')
  assert.equal(result.from, '0.0.1')
  assert.equal(result.step, 'install')
  assert.equal(calls.remove, 1)
  assert.equal(calls.install.length, 1)
  assert.equal(calls.install[0].spec, 'dsh-profile-stats@9.9.9')
  assert.equal(calls.install[0].options.saveExact, true)
  assert.equal(calls.install[0].options.enabled, true)
})

test('update：安装失败后写失败结果并放开重入锁（不能卡在 running 上）', async (t) => {
  const { manager } = fakeManager({
    async installBundle() {
      throw new Error('registry 502')
    },
  })
  const host = createFakeHost({ sessions: makeSessions(), services: { pluginManager: manager } })
  withTemporaryHome(t)
  t.after(() => host.dispose())
  const controller = createController(host.ctx)

  const restore = stubRegistry('9.9.9')
  t.after(restore)
  await controller.refreshUpdateInfo(true)

  assert.equal(controller.startUpdate().ok, true)
  const resultFile = path.join(process.env.DSH_HOME, 'dsh-profile-stats', 'update.json')
  await waitFor(() => fs.existsSync(resultFile), { label: '失败结果落盘' })
  await waitFor(() => controller.updateInfo().running === false, { label: 'running 复位' })

  const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  assert.equal(result.ok, false)
  assert.match(result.error, /registry 502/)
  assert.equal(controller.updateInfo().available, true, '失败后仍应显示「有新版」，让用户能再试一次')
})

test('update：非 registry 安装 / 没有新版 / registry 不可达都不升级', async (t) => {
  const linkManager = fakeManager({
    async listBundles() {
      return [{ name: 'dsh-profile-stats', version: '0.0.1', source: 'link:C:\\dev\\dsh-profile-stats', installed: true }]
    },
  })
  const host = createFakeHost({ sessions: makeSessions(), services: { pluginManager: linkManager.manager } })
  withTemporaryHome(t)
  t.after(() => host.dispose())
  const controller = createController(host.ctx)

  const restore = stubRegistry('9.9.9')
  t.after(restore)
  await controller.refreshUpdateInfo(true)
  assert.equal(controller.updateInfo().canUpdate, false)
  assert.equal(controller.updateInfo().available, false)
  assert.deepEqual(controller.startUpdate(), { ok: false, error: 'not-registry-install' })

  // registry 不可达：不炸，保持「没有新版」。
  const broken = fakeManager()
  const host2 = createFakeHost({ sessions: [], services: { pluginManager: broken.manager } })
  t.after(() => host2.dispose())
  const controller2 = createController(host2.ctx)
  const restore2 = stubRegistry('0.0.0', { ok: false })
  t.after(restore2)
  await controller2.refreshUpdateInfo(true)
  assert.equal(controller2.updateInfo().latest, '')
  assert.equal(controller2.updateInfo().available, false)
  assert.deepEqual(controller2.startUpdate(), { ok: false, error: 'no-target' })
})

test('update：6 小时内不重复问 registry（打开面板不该每次都联网）', async (t) => {
  const { manager } = fakeManager()
  const host = createFakeHost({ sessions: makeSessions(), services: { pluginManager: manager } })
  withTemporaryHome(t)
  t.after(() => host.dispose())
  const controller = createController(host.ctx)

  let calls = 0
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => {
    calls += 1
    return { ok: true, async json() { return { version: '9.9.9' } } }
  }
  t.after(() => {
    globalThis.fetch = previousFetch
  })

  await controller.refreshUpdateInfo(false)
  assert.equal(calls, 1)
  await controller.refreshUpdateInfo(false)
  assert.equal(calls, 1, 'TTL 内不再问 registry')
  await controller.refreshUpdateInfo(true)
  assert.equal(calls, 2, 'force 才再问一次')
  assert.equal(controller.updateInfo().latest, '9.9.9')
})

test('改名接口：名字存在本机 aliases.json，快照带出来；名字留空就删掉，坏请求不写文件', async (t) => {
  const home = withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  const file = path.join(home, 'dsh-profile-stats', 'aliases.json')

  const saved = await host.request(ALIAS, 'POST', { provider: 'relay-x', name: '  实验中转  ' })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json, { ok: true, aliases: { providers: { 'relay-x': '实验中转' }, excluded: [] } })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { providers: { 'relay-x': '实验中转' }, excluded: [] })
  assert.deepEqual((await host.request(SNAPSHOT, 'GET')).json.aliases, { providers: { 'relay-x': '实验中转' }, excluded: [] })

  // 超过 40 个字截断
  const long = await host.request(ALIAS, 'POST', { provider: 'beta', name: 'x'.repeat(60) })
  assert.equal(long.json.aliases.providers.beta.length, 40)

  // 名字留空 = 删掉，回到原始 id
  const cleared = await host.request(ALIAS, 'POST', { provider: 'relay-x', name: '' })
  assert.deepEqual(cleared.json.aliases.providers, { beta: 'x'.repeat(40) })

  // 坏请求：不是 JSON / 没有 provider / 名字不是字符串 / 请求体太大
  assert.equal((await host.request(ALIAS, 'POST', '{not json')).status, 400)
  assert.equal((await host.request(ALIAS, 'POST', { name: 'x' })).json.error, 'invalid-provider')
  assert.equal((await host.request(ALIAS, 'POST', { provider: 'a', name: 42 })).json.error, 'invalid-name')
  assert.equal((await host.request(ALIAS, 'POST', { provider: 'a', name: 'y'.repeat(20000) })).status, 413)
  // 字段拼错（没带 name）不能当成「删掉」；__proto__ 不能当 id
  assert.equal((await host.request(ALIAS, 'POST', { provider: 'beta', nmae: 'x' })).json.error, 'invalid-name')
  assert.equal((await host.request(ALIAS, 'POST', { provider: '__proto__', name: 'x' })).json.error, 'invalid-provider')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { providers: { beta: 'x'.repeat(40) }, excluded: [] })
  // 按字符截断，不把 emoji 切成半个
  const emoji = await host.request(ALIAS, 'POST', { provider: 'gamma', name: `${'a'.repeat(39)}\u{1F600}\u{1F600}` })
  assert.equal(emoji.json.aliases.providers.gamma, `${'a'.repeat(39)}\u{1F600}`)
})

test('POST 只接受同源请求；带请求体的只接受 JSON', async (t) => {
  const home = withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  const file = path.join(home, 'dsh-profile-stats', 'billing.json')
  const body = { provider: 'relay-x', billing: { mode: 'free' } }
  const crossSite = { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example', host: '127.0.0.1:4100' }
  for (const route of [BILLING, ALIAS, REFRESH, UPDATE]) {
    const response = await host.request(route, 'POST', body, crossSite)
    assert.equal(response.status, 403, route)
    assert.equal(response.json.error, 'cross-origin')
  }
  // 没有 Sec-Fetch-Site 的老浏览器：看 Origin 和 Host
  assert.equal((await host.request(BILLING, 'POST', body, { origin: 'https://evil.example', host: '127.0.0.1:4100' })).status, 403)
  assert.equal((await host.request(BILLING, 'POST', body, { origin: 'null', host: '127.0.0.1:4100' })).status, 403)
  // 跨站表单发得出的 text/plain 不收
  assert.equal((await host.request(BILLING, 'POST', JSON.stringify(body), { 'content-type': 'text/plain' })).status, 415)
  assert.equal(fs.existsSync(file), false, '上面这些都不能写文件')
  // 同源（页面自己）照常
  assert.equal((await host.request(BILLING, 'POST', body, { 'sec-fetch-site': 'same-origin' })).status, 200)
  assert.equal((await host.request(BILLING, 'POST', body, { origin: 'http://127.0.0.1:4100', host: '127.0.0.1:4100' })).status, 200)
  assert.equal((await host.request(REFRESH, 'POST', undefined, { 'sec-fetch-site': 'same-origin' })).status, 200)
})

test('快照：带 ETag，内容没变时回 304；slots 里的名字换成编号，对照表在 slotKeys', async (t) => {
  withTemporaryHome(t)
  const sessions = makeSessions()
  sessions[0].header.cwd = 'C:\\code\\atlas'
  const host = createFakeHost({ sessions })
  const controller = createController(host.ctx)
  t.after(() => host.dispose())
  await controller.scan('first')
  const body = controller.snapshotBody()
  assert.deepEqual(body.slotKeys, { providers: ['alpha', 'bravo'], models: ['deepseek-v4-1-flash', 'deepseek-v4-pro'], projects: ['c:/code/atlas', ''] })
  const decoded = body.daily.flatMap((entry) => entry.slots.map(([hour, p, m, project, ...parts]) => [hour, body.slotKeys.providers[p], body.slotKeys.models[m], body.slotKeys.projects[project], ...parts]))
  assert.deepEqual(decoded.map((row) => row.slice(1, 4)), [['alpha', 'deepseek-v4-1-flash', 'c:/code/atlas'], ['bravo', 'deepseek-v4-pro', '']])
  assert.ok(controller.snapshotBody().daily === body.daily, '聚合没变就不重新编码')

  apply(host.ctx)
  await waitFor(async () => (await host.request(SNAPSHOT, 'GET')).json.totals.tokens === 350, { label: '扫描完成' })
  const first = await host.request(SNAPSHOT, 'GET')
  const again = await host.request(SNAPSHOT, 'GET', undefined, { 'if-none-match': first.headers.etag })
  assert.equal(again.status, 304)
  assert.equal(again.body, '')
  assert.equal(again.headers.etag, first.headers.etag)
  const stale = await host.request(SNAPSHOT, 'GET', undefined, { 'if-none-match': '"old"' })
  assert.equal(stale.status, 200)
  assert.equal(stale.json.ok, true)
})

test('aliases.json 被手改坏也不影响快照：非对象、非字符串、空名字都被丢掉', async (t) => {
  const home = withTemporaryHome(t)
  fs.mkdirSync(path.join(home, 'dsh-profile-stats'), { recursive: true })
  fs.writeFileSync(path.join(home, 'dsh-profile-stats', 'aliases.json'), JSON.stringify({ providers: { a: 'A', b: 7, c: '   ', '': 'x' } }))
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  assert.deepEqual((await host.request(SNAPSHOT, 'GET')).json.aliases, { providers: { a: 'A' }, excluded: [] })
  fs.writeFileSync(path.join(home, 'dsh-profile-stats', 'aliases.json'), '{broken')
  assert.deepEqual((await host.request(SNAPSHOT, 'GET')).json.aliases, { providers: {}, excluded: [] })
})

test('计费接口：每家的计费方式存在本机 billing.json，快照带出来；null 删掉；不认识的写法被拒', async (t) => {
  const home = withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  const file = path.join(home, 'dsh-profile-stats', 'billing.json')

  const multiplier = await host.request(BILLING, 'POST', { provider: 'relay-x', billing: { mode: 'multiplier', factor: 0.12, extra: 'ignored' } })
  assert.equal(multiplier.status, 200)
  assert.deepEqual(multiplier.json.billing.providers, { 'relay-x': { mode: 'multiplier', factor: 0.12 } })
  await host.request(BILLING, 'POST', { provider: 'plan-x', billing: { mode: 'plan', monthly: 199, since: '2026-10-20' } })
  await host.request(BILLING, 'POST', { provider: 'work', billing: { mode: 'free' } })
  assert.deepEqual((await host.request(SNAPSHOT, 'GET')).json.billing.providers, {
    'relay-x': { mode: 'multiplier', factor: 0.12 },
    'plan-x': { mode: 'plan', monthly: 199, since: '2026-10-20' },
    work: { mode: 'free' },
  })

  // null = 回到默认
  const cleared = await host.request(BILLING, 'POST', { provider: 'work', billing: null })
  assert.equal(cleared.json.billing.providers.work, undefined)

  // 坏请求不写文件
  const before = fs.readFileSync(file, 'utf8')
  assert.equal((await host.request(BILLING, 'POST', { provider: 'a', billing: { mode: 'magic' } })).json.error, 'invalid-billing')
  // 早期版本的「自定义单价」已经去掉
  assert.equal((await host.request(BILLING, 'POST', { provider: 'a', billing: { mode: 'custom', miss: 2, hit: 0.2, output: 8 } })).json.error, 'invalid-billing')
  assert.equal((await host.request(BILLING, 'POST', { provider: 'a', billing: { mode: 'multiplier', factor: -1 } })).json.error, 'invalid-billing')
  assert.equal((await host.request(BILLING, 'POST', { provider: 'a', billing: { mode: 'plan', monthly: 'x' } })).json.error, 'invalid-billing')
  assert.equal((await host.request(BILLING, 'POST', { billing: { mode: 'free' } })).json.error, 'invalid-provider')
  assert.equal((await host.request(BILLING, 'POST', '{oops')).status, 400)
  // 字段拼错（没带 billing）不能当成「删掉」
  assert.equal((await host.request(BILLING, 'POST', { provider: 'relay-x', biling: { mode: 'free' } })).json.error, 'invalid-billing')
  // 包月起始日：不存在的日子、离谱的年份都拒绝
  for (const since of ['2026-02-31', '2026-13-01', '0202-06-01', '0000-00-00', 'yesterday']) {
    assert.equal((await host.request(BILLING, 'POST', { provider: 'p', billing: { mode: 'plan', monthly: 99, since } })).json.error, 'invalid-since', since)
  }
  // 超过上限的月费、倍数
  assert.equal((await host.request(BILLING, 'POST', { provider: 'p', billing: { mode: 'plan', monthly: 100001 } })).json.error, 'invalid-billing')
  assert.equal((await host.request(BILLING, 'POST', { provider: 'p', billing: { mode: 'multiplier', factor: 101 } })).json.error, 'invalid-billing')
  assert.equal((await host.request(BILLING, 'POST', { provider: '__proto__', billing: { mode: 'free' } })).json.error, 'invalid-provider')
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(JSON.parse(before).providers['relay-x'].mode, 'multiplier')
})

test('billing.json 被手改坏也不影响快照：只留合法条目', async (t) => {
  const home = withTemporaryHome(t)
  fs.mkdirSync(path.join(home, 'dsh-profile-stats'), { recursive: true })
  fs.writeFileSync(
    path.join(home, 'dsh-profile-stats', 'billing.json'),
    JSON.stringify({ providers: { a: { mode: 'free' }, b: { mode: 'multiplier' }, c: 'x', d: { mode: 'plan', monthly: 10, since: 'yesterday' }, e: { mode: 'custom', miss: 2, hit: 0.2, output: 8 } } }),
  )
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  assert.deepEqual((await host.request(SNAPSHOT, 'GET')).json.billing.providers, { a: { mode: 'free' }, d: { mode: 'plan', monthly: 10 } })
})

test('汇率：billing.json 里手写的 usdCny 随快照带出，不合理的值丢掉；改计费方式时保留它；接口不能改汇率', async (t) => {
  const home = withTemporaryHome(t)
  const file = path.join(home, 'dsh-profile-stats', 'billing.json')
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  const snapshot = (await host.request(SNAPSHOT, 'GET')).json
  assert.equal(snapshot.billing.usdCny, undefined)
  assert.equal(snapshot.prices.defaultUsdCny, 6.7168, '默认值：中国外汇交易中心 2026-11-06 中间价')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const [rate, expected] of [[7.2, 7.2], [0, undefined], ['x', undefined], [1000, undefined]]) {
    fs.writeFileSync(file, JSON.stringify({ usdCny: rate, providers: {} }))
    assert.equal((await host.request(SNAPSHOT, 'GET')).json.billing.usdCny, expected, String(rate))
  }
  fs.writeFileSync(file, JSON.stringify({ usdCny: 7.2, providers: {} }))
  assert.equal((await host.request(BILLING, 'POST', { provider: 'relay-x', billing: { mode: 'free' } })).json.billing.usdCny, 7.2)
  assert.equal((await host.request(BILLING, 'POST', { usdCny: 8 })).json.error, 'invalid-provider')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).usdCny, 7.2)
})

test('价格表：快照只带用到的模型；名字带 -thinking / -high 之类后缀时退回基础模型；找不到的不带', async (t) => {
  withTemporaryHome(t)
  const { priceRowOf, pricesFor } = await import('../index.js')
  const table = { fetchedAt: '2026-11-09', models: { 'claude-sonnet-5-5': [2, 10, 0.1, 2.5], 'gpt-6-astra': [10, 50, 1, null], broken: ['x', 1] } }
  assert.deepEqual(priceRowOf('claude-sonnet-5-5', table), [2, 10, 0.1, 2.5])
  assert.deepEqual(priceRowOf('claude-sonnet-5-5-thinking', table), [2, 10, 0.1, 2.5])
  assert.deepEqual(priceRowOf('gpt-6-astra-high', table), [10, 50, 1, null])
  assert.equal(priceRowOf('gpt-6-astra-turbo', table), null, '不认识的后缀不乱猜')
  assert.equal(priceRowOf('broken', table), null)
  assert.equal(priceRowOf('nobody', table), null)
  // 上游还没定价的占位行（输入输出都是 0、缓存是 null）当未定价；四项全 0 才是官方标明的免费
  const zeros = { models: { placeholder: [0, 0, null, null], free: [0, 0, 0, 0], 'claude-opus-4-6': [5, 25, 0.5, 6.25] } }
  assert.equal(priceRowOf('placeholder', zeros), null)
  assert.deepEqual(priceRowOf('free', zeros), [0, 0, 0, 0])
  // -fast / -free 是另一档价格，不退回基础模型
  assert.equal(priceRowOf('claude-opus-4-6-fast', zeros), null)
  assert.equal(priceRowOf('claude-opus-4-6-free', zeros), null)
  assert.equal(priceRowOf('constructor', zeros), null, '原型上的名字不算价格表里的模型')
  const daily = [{ slots: [[1, 'p', 'claude-sonnet-5-5-thinking', '', 1, 0, 0, 0], [1, 'p', 'nobody', '', 1, 0, 0, 0]] }]
  assert.deepEqual(pricesFor(daily, table).models, { 'claude-sonnet-5-5-thinking': [2, 10, 0.1, 2.5] })

  // 随包的 prices.json：常见的几家都在
  const real = JSON.parse(fs.readFileSync(new URL('../prices.json', import.meta.url), 'utf8'))
  for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5', 'gpt-6-astra', 'gemini-3-1-pro', 'kimi-k3', 'glm-5-2', 'qwen-max']) {
    assert.ok(Array.isArray(real.models[id]), `${id} 应该在 prices.json 里`)
  }
  assert.match(real.license, /MIT/)
  for (const [id, row] of Object.entries(real.models)) {
    assert.ok(row[0] > 0 || row[1] > 0 || (row[2] === 0 && row[3] === 0), `${id}：不能有输入输出都是 0 的占位行`)
  }
})


test('不统计名单：{ provider, excluded } 写进 aliases.json，整份重扫后快照、按供应商、按天都不再算它；移出名单算回来', async (t) => {
  const home = withTemporaryHome(t)
  const host = createFakeHost({ sessions: makeSessions() })
  apply(host.ctx)
  t.after(() => host.dispose())
  const file = path.join(home, 'dsh-profile-stats', 'aliases.json')
  const snapshot = async () => (await host.request(SNAPSHOT, 'GET')).json
  await waitFor(async () => (await snapshot()).totals.tokens === 350, { label: '首次扫描完成' })

  const saved = await host.request(ALIAS, 'POST', { provider: 'bravo', excluded: true })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.json, { ok: true, aliases: { providers: {}, excluded: ['bravo'] } })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { providers: {}, excluded: ['bravo'] })
  const after = await waitFor(async () => {
    const body = await snapshot()
    return !body.scanning && body.totals.tokens === 150 ? body : null
  }, { label: '按新名单重扫完成' })
  assert.deepEqual(after.aliases.excluded, ['bravo'])
  assert.equal(after.totals.calls, 1)
  assert.equal(after.daily.every((day) => !day.byProvider || !Object.prototype.hasOwnProperty.call(day.byProvider, 'bravo')), true)
  assert.equal(readCache().excluded, 'bravo', '缓存记下按哪份名单折的')

  // 重复放进名单：不改文件、不重扫
  const again = await host.request(ALIAS, 'POST', { provider: 'bravo', excluded: true })
  assert.deepEqual(again.json, { ok: true, aliases: { providers: {}, excluded: ['bravo'] } })

  // 坏请求不写文件
  assert.equal((await host.request(ALIAS, 'POST', { provider: 'bravo', excluded: 'yes' })).status, 400)
  assert.equal((await host.request(ALIAS, 'POST', { provider: '__proto__', excluded: true })).status, 400)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).excluded, ['bravo'])

  // 改名不会把名单冲掉
  await host.request(ALIAS, 'POST', { provider: 'alpha', name: '甲' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { providers: { alpha: '甲' }, excluded: ['bravo'] })

  await host.request(ALIAS, 'POST', { provider: 'bravo', excluded: false })
  const back = await waitFor(async () => {
    const body = await snapshot()
    return !body.scanning && body.totals.tokens === 350 ? body : null
  }, { label: '移出名单后重扫完成' })
  assert.deepEqual(back.aliases.excluded, [])
})

test('不统计名单：手改 aliases.json 后下一轮扫描发现和缓存不一致，整份重扫；扫描途中改名单，这一轮结束后再扫一轮', async (t) => {
  const { host, controller } = await boot(t)
  await controller.scan('first')
  assert.equal(controller.snapshotBody().totals.tokens, 350)

  const file = path.join(process.env.DSH_HOME, 'dsh-profile-stats', 'aliases.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ providers: {}, excluded: ['alpha', 'alpha', '', 42] }))
  host.reads.length = 0
  await controller.scan('hand-edited')
  assert.deepEqual(host.reads.sort(), ['s1', 's2'], '名单变了，已结束的会话也要重折')
  assert.equal(controller.snapshotBody().totals.tokens, 200)
  assert.equal(controller.state.cache.excluded, 'alpha')

  // 扫描途中把 alpha 移出名单：这一轮按旧名单折完，紧接着按新名单再扫一轮
  host.holdReads()
  fs.writeFileSync(file, JSON.stringify({ providers: {}, excluded: [] }))
  controller.state.cache.excluded = 'stale'
  const running = controller.scan('during')
  await waitFor(() => controller.state.scanning, { label: '进入扫描' })
  controller.rescanExcluded()
  host.releaseReads()
  await running
  await waitFor(() => !controller.state.scanning && controller.snapshotBody().totals.tokens === 350, { label: '补扫完成' })
  assert.equal(controller.state.cache.excluded, '')
})
