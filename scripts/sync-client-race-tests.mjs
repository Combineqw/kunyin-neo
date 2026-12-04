/**
 * LX 同步客户端「连接过程中断开」竞态回归测试。
 *
 * client.ts 经 net/request 间接依赖 electron，裸 node 无法直接加载，这里用 registerHooks
 * 把 ws 与 net/request 换成可控桩、把 .ts 就地转译，然后对真实的 SyncClient 跑时序场景——
 * 断言的是行为（有没有建 socket、有没有落盘、状态有没有被改成 failed），不是源码文本匹配。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const STUBS = new Map()

// 假的 ws：只记录创建，不发任何事件（不触发 open，就不会留下心跳定时器）。
STUBS.set('stub:ws', "export default class FakeWebSocket {\n  static OPEN = 1\n  static instances = []\n  static onConstruct = null\n  constructor(url) { this.url = url; this.readyState = 1; this.closed = false; this.terminated = false; FakeWebSocket.instances.push(this); if (FakeWebSocket.onConstruct) FakeWebSocket.onConstruct(this) }\n  on() { return this }\n  send() {}\n  close() { this.closed = true }\n  terminate() { this.terminated = true; this.closed = true }\n}")

// 假的 net/request：由用例逐条设置响应，从而把连接卡在指定的 await 上。
STUBS.set('stub:net-request', "export const ctl = { handler: null, calls: [] }\nexport function requestRaw(url, init) {\n  ctl.calls.push(url)\n  if (!ctl.handler) throw new Error('测试未设置 requestRaw 响应')\n  return ctl.handler(url, init)\n}")

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'ws') return { url: 'stub:ws', shortCircuit: true, format: 'module' }
    if (specifier.endsWith('net/request')) {
      return { url: 'stub:net-request', shortCircuit: true, format: 'module' }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      // 与 scripts/typescript-test-loader.mjs 一致：补 .ts / /index.ts 再解析。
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
    if (url.startsWith('stub:')) {
      return { format: 'module', source: STUBS.get(url), shortCircuit: true }
    }
    if (url.endsWith('.ts')) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), {
        mode: 'transform'
      })
      return { format: 'module', source, shortCircuit: true }
    }
    return nextLoad(url, context)
  }
})

const { SyncClient, shouldAbandonConnect } = await import('../src/main/modules/sync/client.ts')
const { aesEncrypt, deriveAESKey } = await import('../src/main/modules/sync/crypto.ts')
const { ctl } = await import('stub:net-request')
const { default: FakeWebSocket } = await import('stub:ws')

const HELLO_OK = { ok: true, text: async () => 'Hello~::^-^::~v4~' }
// requestRaw 的响应形如 { ok, text() }；/ah 的正文必须是密文。
const AUTH_OK = (cipher) => ({ ok: true, text: async () => cipher })
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

/** 每个用例自带干净的桩状态，避免用例之间互相污染。 */
function setup(savedSession = null) {
  const saves = []
  const state = {
    load: () => savedSession,
    save: (s) => saves.push(s),
    clearSession: () => {}
  }
  const bridge = { registerHandlers() {}, unregisterHandlers() {} }
  ctl.handler = null
  ctl.calls.length = 0
  FakeWebSocket.instances.length = 0
  return { client: new SyncClient(state, bridge), saves }
}

// 与生产一致：aesKey 是 deriveAESKey 产出的 16 字节 base64。
const SESSION = { clientId: 'cid-1', aesKey: deriveAESKey('cdk-1'), serverName: 'srv' }

const passed = []
function ok(name) {
  passed.push(name)
  console.log('  ok  ' + name)
}

// ---------------------------------------------------------------- 纯函数真值表
console.log('shouldAbandonConnect 真值表')

assert.equal(shouldAbandonConnect(7, 7, true), false, '世代未变且仍想连应继续')
ok('世代未变 + 仍然想连 -> 继续')

assert.equal(shouldAbandonConnect(7, 8, false), true, '断开后旧连接必须放弃')
ok('世代已变 + 已不想连 -> 放弃（断开后旧连接不得复活）')

assert.equal(shouldAbandonConnect(7, 8, true), true, '断开后立刻重连时旧尝试仍须让位')
ok('世代已变 + 已重新想连 -> 放弃（断连后立刻重连，旧尝试仍须让位）')

assert.equal(shouldAbandonConnect(7, 7, false), true, '只靠布尔也要拦')
ok('世代未变 + 已不想连 -> 放弃（纯布尔场景仍然要拦）')

assert.equal(shouldAbandonConnect(1, 9, true), true, '跨多轮世代应放弃')
ok('世代相差多轮 -> 放弃')

// ---------------------------------------------------------------- 行为场景
console.log('SyncClient 时序场景')

// 场景 1：卡在 probeHello 期间用户断开。
{
  const { client, saves } = setup()
  const gate = deferred()
  ctl.handler = async (url) => {
    assert.ok(url.endsWith('/hello'), '首个请求应是 /hello')
    await gate.promise
    return HELLO_OK
  }
  client.connect('http://sync.test', 'cdk-1', 'dev')
  await tick()
  assert.equal(client.status, 'connecting')
  assert.equal(FakeWebSocket.instances.length, 0)

  client.disconnect()
  assert.equal(client.status, 'idle')

  gate.resolve()
  await tick(40)
  assert.equal(FakeWebSocket.instances.length, 0, '断开后不得再建 WebSocket')
  assert.equal(saves.length, 0, '断开后不得落盘会话')
  assert.equal(ctl.calls.filter((u) => u.endsWith('/ah')).length, 0, '断开后不得继续密钥协商')
  assert.equal(client.status, 'idle', '主动断开不是失败，状态不得变成 failed')
  assert.equal(client.lastError, null, '主动断开不应留下错误信息')
  assert.equal(client.reconnectTimer, null, '主动断开不应安排重连')
  assert.equal(client.reconnectAttempts, 0)
  ok('hello 等待期间 disconnect -> 安静退出')
}

// 场景 2：卡在 ensureSession 的 /ah 协商期间用户断开。
{
  const { client, saves } = setup(SESSION)
  const gate = deferred()
  ctl.handler = async (url) => {
    if (url.endsWith('/hello')) return HELLO_OK
    assert.ok(url.endsWith('/ah'), 'probeHello 之后应进入 /ah 协商')
    await gate.promise
    return AUTH_OK(aesEncrypt('Hello~::^-^::~v4~', SESSION.aesKey))
  }
  client.connect('http://sync.test', 'cdk-1', 'dev')
  await tick()
  assert.equal(client.status, 'connecting')

  client.disconnect()
  gate.resolve()
  await tick(40)
  assert.equal(FakeWebSocket.instances.length, 0, '断开后不得再建 WebSocket')
  assert.equal(saves.length, 0, '断开后不得落盘会话')
  assert.equal(client.status, 'idle', '密钥协商中途断开同样不是失败')
  assert.equal(client.reconnectTimer, null)
  ok('ah 等待期间 disconnect -> 安静退出')
}

// 场景 3：断开后立刻重连，旧尝试的 hello 才回来——它必须让位，不能把 socket 建出来。
{
  const { client, saves } = setup(SESSION)
  const firstGate = deferred()
  const secondGate = deferred()
  let helloCount = 0
  ctl.handler = async (url) => {
    if (url.endsWith('/hello')) {
      helloCount++
      await (helloCount === 1 ? firstGate.promise : secondGate.promise)
      return HELLO_OK
    }
    return AUTH_OK(aesEncrypt('Hello~::^-^::~v4~', deriveAESKey('cdk-1')))
  }

  client.connect('http://sync.test', 'cdk-1', 'dev')
  await tick()
  client.disconnect()
  client.connect('http://sync.test', 'cdk-1', 'dev')
  await tick()
  assert.equal(helloCount, 2, '第二次 connect 应发起自己的 hello')

  firstGate.resolve()
  await tick(40)
  assert.equal(FakeWebSocket.instances.length, 0, '被取代的旧连接不得建 WebSocket')
  assert.equal(saves.length, 0, '被取代的旧连接不得落盘')
  assert.equal(client.status, 'connecting', '新一轮仍在连接中，不应被旧尝试改写成 failed/idle')

  secondGate.resolve()
  await tick(60)
  assert.equal(FakeWebSocket.instances.length, 1, '当前世代应正常建连')
  assert.equal(saves.length, 1, '当前世代正常落盘')
  // 已存会话分支解出 HELLO_MSG 才会只协商一次；若解不出会掉进 CDK 分支再请求一次 /ah。
  assert.equal(
    ctl.calls.filter((u) => u.endsWith('/ah')).length,
    1,
    '旧尝试未发起协商，新一轮只协商一次（未掉进 CDK 分支）'
  )
  assert.equal(client.status, 'syncing')
  client.disconnect()
  ok('断开后立即重连 -> 旧尝试让位，新尝试正常建连')
}

// 场景 4：正常路径语义不变。
{
  const { client, saves } = setup(SESSION)
  ctl.handler = async (url) =>
    url.endsWith('/hello') ? HELLO_OK : AUTH_OK(aesEncrypt('Hello~::^-^::~v4~', SESSION.aesKey))
  client.connect('http://sync.test', 'cdk-1', 'dev')
  await tick(60)
  assert.equal(FakeWebSocket.instances.length, 1)
  assert.equal(saves.length, 1)
  assert.equal(client.status, 'syncing')
  assert.equal(client.reconnectAttempts, 0)
  assert.equal(
    ctl.calls.filter((u) => u.endsWith('/ah')).length,
    1,
    '已存会话分支应一次协商成功，不得掉进 CDK 分支'
  )
  client.disconnect()
  ok('正常连接语义不变')
}

// 场景 5：openWebSocket 自身的守卫，过期世代不得认领 this.ws。
{
  const { client } = setup(SESSION)
  client.connectEpoch = 5
  client.shouldStayConnected = false
  client.openWebSocket('http://sync.test', SESSION, 4)
  assert.equal(FakeWebSocket.instances.length, 0, '过期世代不得建 WebSocket')
  assert.equal(client.ws, null)
  client.shouldStayConnected = true
  client.openWebSocket('http://sync.test', SESSION, 5)
  assert.equal(FakeWebSocket.instances.length, 1, '当前世代应能建连')
  assert.ok(client.ws, '当前世代应认领 this.ws')
  client.disconnect()
  ok('openWebSocket 建连前比对世代')
}

// 场景 6：socket 已构造、但认领前世代就变了——必须就地销毁，不能留成孤儿。
{
  const { client } = setup(SESSION)
  client.connectEpoch = 5
  client.shouldStayConnected = true
  FakeWebSocket.onConstruct = () => {
    client.connectEpoch = 6
  }
  client.openWebSocket('http://sync.test', SESSION, 5)
  FakeWebSocket.onConstruct = null

  assert.equal(FakeWebSocket.instances.length, 1, '检查点通过后就该构造 socket')
  assert.equal(FakeWebSocket.instances[0].terminated, true, '世代变了的 socket 必须被销毁')
  assert.equal(client.ws, null, '不得把孤儿 socket 认领成 this.ws')
  client.disconnect()
  ok('构造后世代已变 -> 就地销毁，不认领')
}

console.log('')
console.log(passed.length + ' 项通过')
