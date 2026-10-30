/**
 * LX 同步客户端重连退避回归测试。
 *
 * 缺陷（src/main/modules/sync/client.ts:294）：reconnectAttempts 在 ws 的 open 事件里清零。
 * 服务器「接受后立刻关闭」（鉴权被拒、配额用尽、正在重启）时，每次重连都能重新从
 * 3s 起步，scheduleReconnect 的 3/5/10/20/30s 指数退避退化成恒定 3s 无限重连——
 * 退避本来就是为了不把服务器打垮，这里等于自己把它废掉了。
 *
 * 另一个缺陷（同文件 callAuth :243-253 与 connect :77-91）：/hello 与 /ah 的 requestRaw
 * 都没传 idleTimeout，而 request.ts 在响应头到达后就 clearTimeout，body 空闲超时默认 0
 * 等于不启用。服务端回了头却不再发 body 时 r.text() 永久挂起，连接卡在 connecting；
 * 而 connect() 在 busy 且参数相同时直接 return，用户点「重连」没有任何效果。
 *
 * 断言行为（下一次重连的定时器延迟、body 卡住时是否还能重试），不匹配源码文本。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const STUBS = new Map()
STUBS.set('stub:ws', "export default class FakeWebSocket {\n  static OPEN = 1\n  static instances = []\n  constructor(url) {\n    this.url = url\n    this.readyState = 1\n    this.closed = false\n    this.terminated = false\n    this.handlers = new Map()\n    FakeWebSocket.instances.push(this)\n  }\n  on(event, fn) {\n    const list = this.handlers.get(event) || []\n    list.push(fn)\n    this.handlers.set(event, list)\n    return this\n  }\n  emit(event, ...args) {\n    for (const fn of this.handlers.get(event) || []) fn(...args)\n    return this\n  }\n  send() {}\n  close() { this.closed = true }\n  terminate() { this.terminated = true; this.closed = true }\n}")
STUBS.set('stub:net-request', "export const ctl = { handler: null, calls: [], inits: [] }\nexport function requestRaw(url, init) {\n  ctl.calls.push(url)\n  ctl.inits.push({ url, init })\n  if (!ctl.handler) throw new Error('测试未设置 requestRaw 响应')\n  return ctl.handler(url, init)\n}")

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'ws') return { url: 'stub:ws', shortCircuit: true, format: 'module' }
    if (specifier.endsWith('net/request'))
      return { url: 'stub:net-request', shortCircuit: true, format: 'module' }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith('.') || !context.parentURL) throw error
      for (const suffix of ['.ts', '/index.ts']) {
        try {
          return nextResolve(specifier + suffix, context)
        } catch {
          /* 继续试下一个后缀 */
        }
      }
      throw error
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:'))
      return { format: 'module', source: STUBS.get(url), shortCircuit: true }
    if (url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), {
        mode: 'transform'
      })
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

// ── 接管定时器：只记录不真正等待，退避延迟因此可以被直接断言 ──
const realSetTimeout = globalThis.setTimeout
const timers = []
let timerId = 0
globalThis.setTimeout = (fn, ms) => {
  const t = { id: ++timerId, fn, ms, cleared: false }
  timers.push(t)
  return t
}
globalThis.setInterval = (fn, ms) => {
  const t = { id: ++timerId, fn, ms, cleared: false }
  timers.push(t)
  return t
}
globalThis.clearTimeout = (t) => {
  if (t && typeof t === 'object') t.cleared = true
}
globalThis.clearInterval = (t) => {
  if (t && typeof t === 'object') t.cleared = true
}

const tick = (ms = 20) => new Promise((resolve) => realSetTimeout(resolve, ms))
const BACKOFF_MS = [3000, 5000, 10000, 20000, 30000]

function pendingReconnectTimers() {
  return timers.filter((t) => !t.cleared && BACKOFF_MS.includes(t.ms))
}
function lastReconnectDelay() {
  const list = pendingReconnectTimers()
  return list.length ? list[list.length - 1].ms : null
}
async function fireLastReconnect() {
  const list = pendingReconnectTimers()
  const t = list[list.length - 1]
  assert.ok(t, '应当已排入一个重连定时器')
  t.cleared = true
  t.fn()
  await tick()
  await tick()
}

const { SyncClient } = await import('../src/main/modules/sync/client.ts')
const { aesEncrypt, deriveAESKey } = await import('../src/main/modules/sync/crypto.ts')
const { ctl } = await import('stub:net-request')
const { default: FakeWebSocket } = await import('stub:ws')

const HELLO_MSG = 'Hello~::^-^::~v4~'
const SESSION = { clientId: 'cid-1', aesKey: deriveAESKey('cdk-1'), serverName: 'srv' }

function setup({ saved = SESSION } = {}) {
  ctl.handler = null
  ctl.calls.length = 0
  ctl.inits.length = 0
  FakeWebSocket.instances.length = 0
  timers.length = 0
  const state = { load: () => saved, save: () => {}, clearSession: () => {} }
  const bridge = { registerHandlers() {}, unregisterHandlers() {} }
  return new SyncClient(state, bridge)
}

/** 让一次连接走完 /hello 与 /ah，返回已建好的假 socket。 */
async function connectAndGetSocket(client) {
  ctl.handler = async (url) => {
    if (url.endsWith('/hello')) return { ok: true, text: async () => HELLO_MSG }
    if (url.endsWith('/ah')) return { ok: true, text: async () => aesEncrypt(HELLO_MSG, SESSION.aesKey) }
    throw new Error('unexpected ' + url)
  }
  client.connect('http://sync.test', 'cdk-1', 'dev')
  await tick()
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  assert.ok(ws, '应当已建立 socket')
  return ws
}

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++;
    console.log('  ok   ' + name)
  } catch (e) {
    failed++;
    const m = e && e.message ? e.message.split(String.fromCharCode(10))[0] : e
    console.log('  FAIL ' + name + ' -> ' + m)
  }
}

console.log('1. 首次断线：从 3s 起退避');
{
  const client = setup();
  const ws = await connectAndGetSocket(client);
  ws.emit('open');
  ws.emit('close');
  check('首次断线排入 3000ms 重连', () => assert.equal(lastReconnectDelay(), 3000));
}

console.log('');
console.log('2. 服务器接受后立刻关闭：退避必须继续增长，不得被 open 清零');
{
  const client = setup();
  const ws1 = await connectAndGetSocket(client);
  ws1.emit('open');
  ws1.emit('close');
  check('第一次断线 -> 3000ms', () => assert.equal(lastReconnectDelay(), 3000));

  await fireLastReconnect();
  const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  ws2.emit('open');
  ws2.emit('close');
  check('接受后立刻关闭 -> 第二次必须退避到 5000ms', () => assert.equal(lastReconnectDelay(), 5000));

  await fireLastReconnect();
  const ws3 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  ws3.emit('open');
  ws3.emit('close');
  check('再断一次 -> 第三次退避到 10000ms', () => assert.equal(lastReconnectDelay(), 10000));
}

console.log('');
console.log('3. 服务端真的在说话（收到消息）：退避必须重置回 3s');
{
  const client = setup();
  const ws1 = await connectAndGetSocket(client);
  ws1.emit('open');
  ws1.emit('close');
  await fireLastReconnect();
  const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  ws2.emit('open');
  ws2.emit('message', 'pong', false);
  ws2.emit('close');
  check('收到服务端消息后断线 -> 重置回 3000ms', () => assert.equal(lastReconnectDelay(), 3000));
}

console.log('');
console.log('4. 握手响应体必须带空闲超时，否则连接会永久停在 connecting')
{
  const client = setup()
  await connectAndGetSocket(client)
  const hello = ctl.inits.find((c) => c.url.endsWith('/hello'))
  const ah = ctl.inits.find((c) => c.url.endsWith('/ah'))
  check('/hello 传了正整数 idleTimeout', () => {
    assert.ok(hello, '没有发出 /hello')
    assert.ok(
      Number.isInteger(hello.init.idleTimeout) && hello.init.idleTimeout > 0,
      `idleTimeout 应为正整数，实际 ${JSON.stringify(hello.init.idleTimeout)}`
    )
  })
  check('/ah 传了正整数 idleTimeout', () => {
    assert.ok(ah, '没有发出 /ah')
    assert.ok(
      Number.isInteger(ah.init.idleTimeout) && ah.init.idleTimeout > 0,
      `idleTimeout 应为正整数，实际 ${JSON.stringify(ah.init.idleTimeout)}`
    )
  })
  check('空闲超时不能长到用户等不起（<= 30s）', () => {
    assert.ok(hello.init.idleTimeout <= 30000, `实际 ${hello.init.idleTimeout}`)
    assert.ok(ah.init.idleTimeout <= 30000, `实际 ${ah.init.idleTimeout}`)
  })
}

console.log('')
console.log('5. CDK 激活被拒时，错误提示必须带上 HTTP 状态')
{
  const client = setup({ saved: null })
  ctl.handler = async (url) => {
    if (url.endsWith('/hello')) return { ok: true, text: async () => HELLO_MSG }
    if (url.endsWith('/ah')) return { ok: false, status: 401, text: async () => '' }
    throw new Error('unexpected ' + url)
  }
  client.connect('http://sync.test', 'bad-cdk', 'dev')
  await tick()
  check('鉴权失败后状态为 failed', () => assert.equal(client.status, 'failed'))
  check('错误提示里带 401', () => {
    const msg = String(client.lastError || '')
    assert.ok(msg.includes('401'), '实际提示: ' + msg)
  })
}

console.log('重连退避：' + passed + ' 通过，' + failed + ' 失败');
if (failed > 0) process.exit(1)
