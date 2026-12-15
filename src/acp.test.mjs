/**
 * ACP 客户端自测：`node src/acp.test.mjs`
 *
 * 用假的 WebSocket 实现替换真实连接，验证**协议行为**：信封分流、
 * `session/update` 归一化、prompt 生命周期、以及"上游发来请求时怎么回"。
 *
 * 这里的每个方法名都是 2026-10-22 在真机上验证过的，不是从 ACP 标准抄的：
 * 标准里的 `initialize` / `session/new` / `session/prompt` 一律被上游以
 * `Unknown control method` 拒绝（见 `acp.js` 模块头的对照表）。
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import {
  CATALOG_PROBE_MODE,
  CONTROL,
  clipPromptText,
  controlEnvelope,
  contentToText,
  DEFAULT_LOCAL_TITLE,
  detectSessionTitleRequest,
  finishReasonOf,
  fitPromptForUpstream,
  isInjectedTurnText,
  messagesToPrompt,
  modesFromProbeBody,
  newPromptFrameBytes,
  normalizeUpdate,
  promptParams,
  QwenWorkAcpClient,
  sanitizeSystemText,
  systemScaffoldingNote,
  truncateToBytes,
} from './acp.js'

const results = []
let failures = 0

async function test(name, body) {
  process.stdout.write(`  ... ${name}\n`)
  try {
    await body()
    results.push(`PASS  ${name}`)
  } catch (error) {
    failures += 1
    results.push(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}

/* ------------------------------------------------------------------ *
 * 测试辅助
 * ------------------------------------------------------------------ */

class FakeSocket extends EventEmitter {
  constructor(url, options) {
    super()
    this.url = url
    this.options = options
    this.isOpen = false
    this.sent = []
    this.onSend = undefined
  }

  async connect() {
    this.isOpen = true
    this.emit('open')
    return undefined
  }

  sendText(text) {
    if (!this.isOpen) throw new Error('socket is not open')
    const frame = JSON.parse(text)
    this.sent.push(frame)
    this.onSend?.(frame, this)
  }

  close() {
    this.isOpen = false
    this.emit('close', 1000, '', true)
  }

  terminate() {
    this.isOpen = false
    this.emit('close', 1006, '', false)
  }

  deliver(payload) {
    this.emit('message', JSON.stringify(payload))
  }
}

/**
 * 造一个客户端与它的假 socket。
 *
 * 桩的 REST 侧也被替换：`createSession` 走 HTTP，而本测试不联网。
 */
function makeClient(overrides = {}) {
  let socket
  const holder = { onSend: undefined }
  const credential = {
    token: 'test-token',
    authorization: () => 'Bearer test-token',
    isExpired: () => false,
    describe: () => ({ source: 'test' }),
  }
  const client = new QwenWorkAcpClient({
    resolveCredential: () => credential,
    log: () => {},
    restOrigin: 'https://qwenwork.invalid',
    wsUrl: 'wss://qwenwork.invalid/api/chat-ws',
    ...overrides,
  })
  client.WebSocketImpl = class extends FakeSocket {
    constructor(url, options) {
      super(url, options)
      socket = this
      this.onSend = (frame) => holder.onSend?.(frame, this)
    }
  }
  const socketOf = () => socket
  const setOnSend = (fn) => {
    holder.onSend = fn
    if (socket !== undefined) socket.onSend = (frame) => holder.onSend?.(frame, socket)
  }
  return { client, socketOf, setOnSend }
}

/** 替换 `fetch`，只应答建会话。返回 restore。 */
function stubFetch(options = {}) {
  const { status = 201, body = { id: 'sess-1' } } = options
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/chat-sessions')) {
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    }
    return new Response('{"error":"not found"}', { status: 404 })
  }
  return () => {
    globalThis.fetch = original
  }
}

/**
 * 按第几次调用决定应答的 `fetch` 桩。
 *
 * `responder(attempt)` 从 1 开始计数：用来模拟"先 409、后成功"这种
 * 需要看顺序的场景（`stubFetch` 只能给固定应答）。
 */
function stubFetchResponder(responder) {
  const original = globalThis.fetch
  let attempt = 0
  globalThis.fetch = async () => {
    attempt += 1
    return responder(attempt)
  }
  return () => {
    globalThis.fetch = original
  }
}

/**
 * 假上游的标准应答：ping→pong、join→join_ack、new_prompt→result。
 *
 * `script(update, status, socket)` 负责产出增量与 idle。
 */
function autoAnswer(setOnSend, options = {}) {
  const { script } = options
  setOnSend((frame, socket) => {
    if (frame.type !== 'control') return
    const method = frame.payload?.method
    const params = frame.payload?.params ?? {}
    if (method === CONTROL.PING) {
      queueMicrotask(() => socket.deliver({
        type: 'control', payload: { jsonrpc: '2.0', method: CONTROL.PONG },
      }))
      return
    }
    if (method === CONTROL.JOIN) {
      queueMicrotask(() => socket.deliver({
        type: 'control',
        payload: { jsonrpc: '2.0', method: CONTROL.JOIN_ACK, params: { accepted: true, sessionId: params.sessionId } },
      }))
      return
    }
    if (method === CONTROL.NEW_PROMPT) {
      /**
       * 顺序刻意做成"增量先、响应后"。
       *
       * 真机上两者都在同一条连接上，谁先到不确定；本模块必须两种顺序都
       * 对。测试固定成"增量先到"这一种，因为它是最容易写错的：若实现是
       * "先 await 响应、再读队列"，这里就会变成"攒完再吐"，而下面那条
       * `deltas reach the consumer BEFORE ...` 用例正是钉这个的。
       */
      queueMicrotask(() => socket.deliver({
        type: 'control',
        payload: { jsonrpc: '2.0', id: frame.payload.id, result: { promptId: 'p1', sessionId: params.sessionId, turnId: 't1' } },
      }))
      /**
       * 增量与 status 必须在**响应之后**再推。
       *
       * 真机上 "prompt 响应" 与 "第一条增量/running" 都在同一条连接上，
       * 顺序不确定；而客户端把 `armed` 设在响应落定之后。若测试在上一条
       * microtask 里就把 `running` 推完，那条 `running` 会因为 `armed`
       * 还是 false 被丢掉，于是本轮的 idle 永远不满足结束条件——测试会挂住
       * 而不是失败（这正是本文件第一次运行时踩到的坑）。
       *
       * 用 `setTimeout(0)`（宏任务）保证跑到响应落定之后。
       */
      setTimeout(() => {
        const update = (body) => socket.deliver({
          type: 'data',
          seq: 1,
          payload: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: body } },
        })
        const status = (sessionStatus) => socket.deliver({
          type: 'control',
          payload: { jsonrpc: '2.0', method: CONTROL.SESSION_STATUS, params: { sessionId: params.sessionId, sessionStatus } },
        })
        status('running')
        script?.(update, status, socket)
      }, 0)
      return
    }
  })
}

const idle = (status) => status('idle')

/* ------------------------------------------------------------------ *
 * 纯函数
 * ------------------------------------------------------------------ */

await test('finishReasonOf maps every documented stopReason', () => {
  assert.equal(finishReasonOf('end_turn'), 'stop')
  assert.equal(finishReasonOf('max_tokens'), 'length')
  assert.equal(finishReasonOf('max_turn_requests'), 'stop')
  assert.equal(finishReasonOf('refusal'), 'content_filter')
  assert.equal(finishReasonOf('cancelled'), 'stop')
  assert.equal(finishReasonOf('something-new'), 'stop')
})

await test('controlEnvelope builds the exact shape the upstream accepts', () => {
  // 真机：裸 JSON-RPC 会被回 unknown envelope type，必须包一层 control。
  assert.deepEqual(controlEnvelope('ping'), { type: 'control', payload: { jsonrpc: '2.0', method: 'ping' } })
  assert.deepEqual(controlEnvelope('join', { sessionId: 's' }), {
    type: 'control',
    payload: { jsonrpc: '2.0', method: 'join', params: { sessionId: 's' } },
  })
  assert.deepEqual(controlEnvelope('new_prompt', { sessionId: 's' }, 7), {
    type: 'control',
    payload: { jsonrpc: '2.0', method: 'new_prompt', params: { sessionId: 's' }, id: 7 },
  })
})

await test('contentToText joins text blocks and keeps tool traces', () => {
  assert.equal(contentToText('plain'), 'plain')
  assert.equal(contentToText([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]), 'one\ntwo')
  const withTool = contentToText([
    { type: 'tool-call', name: 'read', arguments: { path: 'a.txt' } },
    { type: 'tool-result', content: [{ type: 'text', text: 'ok' }] },
  ])
  assert.match(withTool, /tool call read/)
  assert.match(withTool, /tool result/)
  assert.match(withTool, /ok/)
})

await test('contentToText marks images instead of silently dropping them', () => {
  const text = contentToText([{ type: 'image', mediaType: 'image/png' }])
  assert.match(text, /image omitted/)
  assert.match(text, /image\/png/)
})

await test('messagesToPrompt labels assistant and tool turns', () => {
  const prompt = messagesToPrompt([
    { role: 'system', content: 'you are helpful' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'tool', content: 'result' },
  ])
  assert.match(prompt, /^you are helpful/)
  assert.match(prompt, /Assistant: hello/)
  assert.match(prompt, /Tool result: result/)
})

await test('messagesToPrompt skips empty turns entirely', () => {
  const prompt = messagesToPrompt([
    { role: 'user', content: '' },
    { role: 'user', content: [{ type: 'text', text: '' }] },
    { role: 'user', content: 'real' },
  ])
  assert.equal(prompt, 'real')
})

await test('messagesToPrompt keeps the whole thing under the upstream byte budget', () => {
  // 模拟 DSH 的真实形状：一条大 system + 一串历史 + 大工具输出，
  // 单条就远超上游 32 KiB 的读缓冲。渲染后必须落在预算内，否则上游 1009。
  const big = 'x'.repeat(20000)
  // 工具输出要足够大：system 现在会被剥到 3 KiB 以内（脚手架剥离），
  // 光靠大 system 已经顶不到预算，得让真正的大块历史来触发截断。
  const huge = 'y'.repeat(60000)
  const messages = [
    { role: 'system', content: big },
    { role: 'user', content: 'first question' },
    { role: 'tool', content: huge },
    { role: 'assistant', content: 'an answer' },
    { role: 'user', content: 'latest question' },
  ]
  const prompt = messagesToPrompt(messages, { maxBytes: 31 * 1024 })
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 31 * 1024, 'prompt exceeds the byte budget')
  // 最新的用户输入必须留下——丢它不是压缩，是失忆。
  assert.match(prompt, /latest question/)
  // 被丢的部分要有痕迹，模型才知道自己看到的是残缺上下文。
  assert.match(prompt, /较早的内容已省略/)
})

await test('messagesToPrompt counts multi-byte characters in bytes, not code units', () => {
  // 中文每字 3 字节：5000 个汉字 = 15000 字节，按字符数算会严重低估。
  const chinese = '千'.repeat(5000)
  const prompt = messagesToPrompt([{ role: 'user', content: chinese }], { maxBytes: 3000 })
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 3000, 'byte budget violated on CJK text')
  // 截断不能切出半个汉字（那样会变成 U+FFFD，上游看到的是乱码）。
  assert.ok(!prompt.includes('\uFFFD'), 'truncation produced a replacement character')
})
await test('messagesToPrompt strips harness scaffolding from the system turn', () => {
  // 真实形状：DSH 的 system 里塞着工具 SDK 声明和上下文压缩策略。
  // 原样转发时上游直接答「你这条消息里只有一段工具类型定义」。
  const prompt = messagesToPrompt([
    {
      role: 'system',
      content: [
        '你是 lead，一个 coding agent。',
        'interface ToolArgsMap { ops_bash: { command: string } }',
        'You have a status bar. 你有一个状态栏展示给用户。',
        'Paths beginning with @ are the ones the user referenced.',
      ].join('\n\n'),
    },
    { role: 'user', content: '你是谁？' },
  ])
  assert.equal(prompt, '你是 lead，一个 coding agent。\n\n你是谁？')
  assert.ok(!prompt.includes('ToolArgsMap'), 'tool schema leaked into the prompt')
  assert.ok(!prompt.includes('状态栏'), 'status-bar rules leaked into the prompt')
})

await test('a system turn made only of scaffolding becomes a neutral preamble', () => {
  const prompt = messagesToPrompt([
    { role: 'system', content: 'interface ToolArgsMap { x: string }' },
    { role: 'user', content: 'hi' },
  ])
  // 剥空了不能留空字符串：上游会把空 system 当成没有设定。
  assert.match(prompt, /对话助手/)
  assert.ok(!prompt.includes('ToolArgsMap'))
})

await test('systemScaffoldingNote reports only when something was removed', () => {
  const clean = [{ role: 'system', content: '你是助手。' }]
  assert.equal(systemScaffoldingNote(clean), undefined)
  const dirty = [{ role: 'system', content: 'x'.repeat(500) + ' ops_bash ' + 'y'.repeat(500) }]
  const note = systemScaffoldingNote(dirty)
  assert.ok(typeof note === 'string' && note.includes('stripped'), 'expected a stripping note')
})

await test('messagesToPrompt leaves a short conversation untouched', () => {
  const messages = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
  ]
  assert.equal(messagesToPrompt(messages), 'sys\n\nhi')
})

await test('truncateToBytes never splits a code point', () => {
  const text = '千问办公'
  for (let limit = 0; limit <= Buffer.byteLength(text, 'utf8') + 3; limit += 1) {
    const out = truncateToBytes(text, limit)
    assert.ok(Buffer.byteLength(out, 'utf8') <= Math.max(limit, 0), `limit ${limit} exceeded`)
    assert.ok(!out.includes('\uFFFD'), `limit ${limit} produced a replacement character`)
    assert.ok(text.startsWith(out), `limit ${limit} did not produce a prefix`)
  }
})

await test('promptParams only carries text blocks', () => {
  const params = promptParams('sess-1', 'hello')
  assert.equal(params.sessionId, 'sess-1')
  assert.deepEqual(params.prompt, [{ type: 'text', text: 'hello' }])
})

/* ------------------------------------------------------------------ *
 * 上游 32 KB 单条消息上限
 *
 * 2026-10-29 实测：33000 字节的 new_prompt 会让对端以 1009 关闭连接，
 * reason 是 `read limited at 32769 bytes`。DSH 的对话会无限长，而插件把整段
 * 历史压成一条消息，所以"放不下"是常态，必须主动裁剪。
 * ------------------------------------------------------------------ */

await test('newPromptFrameBytes measures the encoded frame, not the text', () => {
  const plain = newPromptFrameBytes('sess-1', 'a'.repeat(1000))
  const quoted = newPromptFrameBytes('sess-1', '"'.repeat(1000))
  // 1000 个引号在 JSON 里会变成 2000 字节——上限按线上字节算，不是按字符数。
  assert.ok(quoted > plain)
  assert.ok(newPromptFrameBytes('sess-1', '') > 0, 'the envelope itself has a size')
})

await test('clipPromptText keeps both ends and reports what it dropped', () => {
  const text = `HEAD-${'x'.repeat(4000)}-TAIL`
  const clipped = clipPromptText(text, 1000)
  assert.ok(Buffer.byteLength(clipped.text, 'utf8') <= 1000)
  assert.match(clipped.text, /^HEAD-/)
  assert.match(clipped.text, /-TAIL$/)
  assert.match(clipped.text, /省略/)
  assert.ok(clipped.omittedBytes > 3000)
})

await test('clipPromptText leaves short text untouched', () => {
  const clipped = clipPromptText('short', 1000)
  assert.equal(clipped.text, 'short')
  assert.equal(clipped.omittedBytes, 0)
})

await test('fitPromptForUpstream always lands under the frame limit', () => {
  const limit = 8 * 1024
  const text = `${'开头'.repeat(2000)}${'补'.repeat(20000)}${'结尾'.repeat(500)}`
  const fitted = fitPromptForUpstream('sess-1', text, 1, limit)
  assert.ok(newPromptFrameBytes('sess-1', fitted.text) <= limit, 'the fitted frame must fit')
  assert.ok(fitted.omittedBytes > 0)
  // 头尾都要留：系统提示在头，结论在尾。
  assert.match(fitted.text, /^开头/)
  assert.match(fitted.text, /结尾$/)
})

await test('fitPromptForUpstream does not touch a prompt that already fits', () => {
  const fitted = fitPromptForUpstream('sess-1', 'hello', 1, 8 * 1024)
  assert.equal(fitted.text, 'hello')
  assert.equal(fitted.omittedBytes, 0)
})

await test('messagesToPrompt drops the oldest turns first when over budget', () => {
  const prompt = messagesToPrompt([
    { role: 'system', content: 'SYSTEM-PROMPT' },
    { role: 'user', content: `OLD-${'a'.repeat(4000)}` },
    { role: 'assistant', content: `MID-${'b'.repeat(2000)}` },
    { role: 'user', content: 'NEWEST-QUESTION' },
  ], { maxBytes: 3000 })
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 3000, `over budget: ${Buffer.byteLength(prompt, 'utf8')}`)
  // 系统提示与最新一条必须在；最老的整条被丢掉。
  assert.match(prompt, /SYSTEM-PROMPT/)
  assert.match(prompt, /NEWEST-QUESTION/)
  assert.doesNotMatch(prompt, /OLD-/)
  assert.match(prompt, /较早的内容已省略/)
})

await test('messagesToPrompt clips a single oversized newest turn instead of dropping it', () => {
  const prompt = messagesToPrompt([
    { role: 'system', content: 'SYSTEM-PROMPT' },
    { role: 'user', content: `HUGE-${'z'.repeat(9000)}-TAIL` },
  ], { maxBytes: 3000 })
  assert.ok(Buffer.byteLength(prompt, 'utf8') <= 3000)
  // 头 60% + 尾 40%：两头都要留，中间才是被省略的。
  assert.match(prompt, /HUGE-/)
  assert.match(prompt, /TAIL/)
  assert.match(prompt, /…/)
})

await test('normalizeUpdate keeps agent text and drops the user echo', () => {
  assert.deepEqual(
    normalizeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } }),
    { type: 'text', text: 'a' },
  )
  assert.equal(
    normalizeUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'a' } }),
    undefined,
  )
})

await test('normalizeUpdate separates thought chunks from body text', () => {
  assert.deepEqual(
    normalizeUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't' } }),
    { type: 'reasoning', text: 't' },
  )
})

await test('normalizeUpdate ignores updates with no usable text', () => {
  assert.equal(normalizeUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } }), undefined)
  assert.equal(normalizeUpdate({ sessionUpdate: 'plan' }), undefined)
  assert.equal(normalizeUpdate(null), undefined)
})

await test('usage_update maps token counts and never invents zeros', () => {
  assert.deepEqual(
    normalizeUpdate({ sessionUpdate: 'usage_update', inputTokens: 3, outputTokens: 4 }),
    { type: 'usage', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } },
  )
  assert.equal(normalizeUpdate({ sessionUpdate: 'usage_update' }), undefined)
})

await test('tool_call updates are surfaced as text, never executed', () => {
  const call = normalizeUpdate({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-1',
    title: 'write file',
    kind: 'edit',
    status: 'pending',
    rawInput: { path: '/workspace/x/index.html', content: 'SECRET-BODY' },
  })
  assert.ok(call !== undefined)
  assert.equal(call.type, 'text')
  assert.match(call.text, /调用工具/)
  assert.match(call.text, /write file/)
  assert.match(call.text, /pending/)
  assert.ok(!call.text.includes('SECRET-BODY'), 'rawInput must not leak into the transcript')

  const update = normalizeUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    title: 'write file',
    status: 'completed',
  })
  assert.ok(update !== undefined)
  assert.match(update.text, /completed/)
  assert.equal(normalizeUpdate({ sessionUpdate: 'tool_call' }), undefined)
})

/* ------------------------------------------------------------------ *
 * 连接与鉴权
 * ------------------------------------------------------------------ */

await test('a missing credential fails with MISSING_CREDENTIAL before any I/O', async () => {
  const client = new QwenWorkAcpClient({ resolveCredential: () => undefined, log: () => {} })
  await assert.rejects(() => client.ensureConnected(), (error) => error.code === 'MISSING_CREDENTIAL')
})

await test('the handshake sends Authorization: Bearer, never a Cookie', async () => {
  const { client, socketOf } = makeClient()
  autoAnswer(() => {})
  await client.ensureConnected()
  const headers = socketOf().options.headers
  assert.equal(headers.Authorization, 'Bearer test-token')
  assert.equal(headers.Cookie, undefined, 'the real upstream authenticates with Bearer, not a cookie')
  client.close()
})

/* ------------------------------------------------------------------ *
 * prompt 生命周期
 * ------------------------------------------------------------------ */

await test('a prompt yields deltas then a done event', async () => {
  const restore = stubFetch()
  const { client, setOnSend } = makeClient()
  autoAnswer(setOnSend, {
    script: (update, status) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
      idle(status)
    },
  })
  const events = []
  try {
    for await (const event of client.prompt('hi', {})) events.push(event)
  } finally {
    restore()
    client.close()
  }
  assert.deepEqual(events.filter((event) => event.type === 'text').map((event) => event.text), ['done'])
  assert.equal(events.at(-1).type, 'done')
})

await test('deltas reach the consumer BEFORE the prompt response settles', async () => {
  const restore = stubFetch()
  const { client, setOnSend } = makeClient()
  let promptReplied = false
  setOnSend((frame, socket) => {
    if (frame.type !== 'control') return
    const method = frame.payload?.method
    const params = frame.payload?.params ?? {}
    if (method === CONTROL.PING) {
      queueMicrotask(() => socket.deliver({ type: 'control', payload: { jsonrpc: '2.0', method: CONTROL.PONG } }))
      return
    }
    if (method === CONTROL.JOIN) {
      queueMicrotask(() => socket.deliver({
        type: 'control',
        payload: { jsonrpc: '2.0', method: CONTROL.JOIN_ACK, params: { accepted: true, sessionId: params.sessionId } },
      }))
      return
    }
    if (method === CONTROL.NEW_PROMPT) {
      // 故意延后响应，模拟真实上游："先推增量，响应稍后到"。
      setTimeout(() => {
        promptReplied = true
        socket.deliver({
          type: 'control',
          payload: { jsonrpc: '2.0', id: frame.payload.id, result: { promptId: 'p1' } },
        })
      }, 80)
      queueMicrotask(() => {
        socket.deliver({
          type: 'data', seq: 1,
          payload: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'early' } } } },
        })
      })
      return
    }
  })
  const order = []
  const pending = (async () => {
    for await (const event of client.prompt('hi', {})) {
      if (event.type === 'text') order.push(`text:${event.text}`)
      if (event.type === 'done') order.push('done')
    }
  })()
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.deepEqual(order, ['text:early'], 'the delta must reach the consumer before the response settles')
  assert.equal(promptReplied, false, 'the response should still be in flight at this point')
  await new Promise((resolve) => setTimeout(resolve, 90))
  client.socket.deliver({
    type: 'control',
    payload: { jsonrpc: '2.0', method: CONTROL.SESSION_STATUS, params: { sessionId: 'sess-1', sessionStatus: 'idle' } },
  })
  await pending
  restore()
  client.close()
  assert.deepEqual(order, ['text:early', 'done'])
})

await test('a stale idle (before any activity) does not end the turn', async () => {
  // 真机踩到的坑：join 之后立刻收到一条上一轮遗留的 `idle`，把它当成本轮
  // 结束，就会在正文到达之前关掉队列 —— 表现是"成功但正文为空"。
  const restore = stubFetch()
  const { client, setOnSend } = makeClient()
  /**
   * 完全按实测的时间线推：`idle`（遗留）→ `running` → 正文 → `idle`。
   *
   * 用固定的宏任务节奏（而不是 autoAnswer 的 script 回调）是为了保证四条
   * 消息**按顺序**到达消费者，中间不被响应落定打断。
   */
  setOnSend((frame, socket) => {
    if (frame.type !== 'control') return
    const method = frame.payload?.method
    const params = frame.payload?.params ?? {}
    if (method === CONTROL.PING) {
      queueMicrotask(() => socket.deliver({ type: 'control', payload: { jsonrpc: '2.0', method: CONTROL.PONG } }))
      return
    }
    if (method === CONTROL.JOIN) {
      queueMicrotask(() => socket.deliver({
        type: 'control',
        payload: { jsonrpc: '2.0', method: CONTROL.JOIN_ACK, params: { accepted: true, sessionId: params.sessionId } },
      }))
      return
    }
    if (method !== CONTROL.NEW_PROMPT) return
    const status = (sessionStatus) => socket.deliver({
      type: 'control',
      payload: { jsonrpc: '2.0', method: CONTROL.SESSION_STATUS, params: { sessionId: params.sessionId, sessionStatus } },
    })
    const update = (body) => socket.deliver({
      type: 'data',
      seq: 1,
      payload: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update: body } },
    })
    // 遗留 idle 抢在响应之前到 —— 这是实测的形状。
    status('idle')
    socket.deliver({
      type: 'control',
      payload: { jsonrpc: '2.0', id: frame.payload.id, result: { promptId: 'p1' } },
    })
    status('running')
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'real' } })
    status('idle')
  })
  const events = []
  try {
    for await (const event of client.prompt('hi', {})) events.push(event)
  } finally {
    restore()
    client.close()
  }
  const text = events.filter((event) => event.type === 'text').map((event) => event.text).join('')
  assert.equal(text, 'real', 'an idle that arrives before any activity must not close the turn')
})

await test('updates for another session are ignored', async () => {
  const restore = stubFetch()
  const { client, setOnSend } = makeClient()
  autoAnswer(setOnSend, {
    script: (update, status, socket) => {
      socket.deliver({
        type: 'data', seq: 9,
        payload: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'other-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'nope' } } } },
      })
      idle(status)
    },
  })
  const events = []
  try {
    for await (const event of client.prompt('hi', {})) events.push(event)
  } finally {
    restore()
    client.close()
  }
  assert.equal(events.filter((event) => event.type === 'text').length, 0)
})

await test('an upstream request for permission is answered with a rejection', async () => {
  const restore = stubFetch()
  const { client, setOnSend } = makeClient()
  autoAnswer(setOnSend, {
    script: (update, status) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      idle(status)
    },
  })
  const pending = (async () => {
    for await (const _ of client.prompt('hi', {})) { /* drain */ }
  })()
  // 先等这一轮跑起来，再模拟上游在会话中途发来一个带 id 的请求。
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (client.socket?.sent.some((frame) => frame.payload?.method === CONTROL.NEW_PROMPT)) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  client.socket.deliver({
    type: 'control',
    payload: { jsonrpc: '2.0', id: 'server-1', method: 'session/request_permission', params: { sessionId: 'sess-1' } },
  })
  await pending
  const answer = client.socket.sent.find((frame) => frame.payload?.id === 'server-1')
  restore()
  client.close()
  assert.ok(answer !== undefined, 'the client must answer a server request')
  assert.equal(answer.payload.result.outcome, 'rejected')
})

await test('a non-JSON frame does not break the connection', async () => {
  const { client, socketOf } = makeClient()
  autoAnswer(() => {})
  await client.ensureConnected()
  const socket = socketOf()
  socket.emit('message', 'this is not json')
  socket.emit('message', '{"type":"control","payload":{}}')
  assert.equal(socket.isOpen, true)
  client.close()
})

await test('a socket that dies mid-turn fails the turn instead of hanging', async () => {
  const restore = stubFetch()
  const { client, setOnSend } = makeClient()
  /**
   * 场景：`new_prompt` 还没被应答，连接就断了。
   *
   * 这是断线**必须**报错的形状：上游从没确认过这一轮，等待方若被当成
   * "正常结束"，调用方会拿到一个空回复并以为模型什么都没说。
   *
   * 反过来说，若 `new_prompt` 已经应答、只是正文没推完就断线，本模块的
   * 处理是"以已收到的内容收尾"——那是可接受的（内容是真的），所以那个
   * 形状不在本用例里。
   */
  setOnSend((frame, socket) => {
    if (frame.type !== 'control') return
    const method = frame.payload?.method
    const params = frame.payload?.params ?? {}
    if (method === CONTROL.PING) {
      queueMicrotask(() => socket.deliver({ type: 'control', payload: { jsonrpc: '2.0', method: CONTROL.PONG } }))
      return
    }
    if (method === CONTROL.JOIN) {
      queueMicrotask(() => socket.deliver({
        type: 'control',
        payload: { jsonrpc: '2.0', method: CONTROL.JOIN_ACK, params: { accepted: true, sessionId: params.sessionId } },
      }))
      return
    }
    // new_prompt：故意不应答。
  })
  const pending = (async () => {
    for await (const _ of client.prompt('hi', {})) { /* drain */ }
  })()
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (client.socket?.sent.some((frame) => frame.payload?.method === CONTROL.NEW_PROMPT)) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  client.socket.terminate()
  await assert.rejects(pending, (error) => error.code === 'STREAM_CLOSED' || error.code === 'CLIENT_CLOSED' || /closed/i.test(error.message))
  restore()
  client.close()
})

await test('createSession surfaces an HTTP failure as MISSING_CREDENTIAL on 401', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{"error":"unauthorized"}', { status: 401 })
  try {
    const client = new QwenWorkAcpClient({
      resolveCredential: () => ({ token: 't', authorization: () => 'Bearer t' }),
      log: () => {},
      restOrigin: 'https://qwenwork.invalid',
    })
    await assert.rejects(() => client.createSession(), (error) => error.code === 'MISSING_CREDENTIAL')
  } finally {
    globalThis.fetch = original
  }
})

await test('verifyCredential reports a rejected token as ok:false', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 401 })
  try {
    const client = new QwenWorkAcpClient({
      resolveCredential: () => ({ token: 't' }),
      log: () => {},
      restOrigin: 'https://qwenwork.invalid',
    })
    const verdict = await client.verifyCredential({ token: 't' })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.status, 401)
  } finally {
    globalThis.fetch = original
  }
})

await test('verifyCredential returns the identity on success', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ user_id: 'u1', username: 'bugu' }), { status: 200 })
  try {
    const client = new QwenWorkAcpClient({
      resolveCredential: () => ({ token: 't' }),
      log: () => {},
      restOrigin: 'https://qwenwork.invalid',
    })
    const verdict = await client.verifyCredential({ token: 't' })
    assert.equal(verdict.ok, true)
    assert.equal(verdict.identity.userId, 'u1')
    assert.equal(verdict.identity.displayName, 'bugu')
  } finally {
    globalThis.fetch = original
  }
})


/* ------------------------------------------------------------------ *
 * 模型目录与整轮串行（都是真机上踩出来的约束）
 * ------------------------------------------------------------------ */

await test('modesFromProbeBody reads detail.allowed and de-duplicates', () => {
  const body = JSON.stringify({
    code: 'MODE_UNAVAILABLE',
    detail: { allowed: ['flash', 'pro', 'pro', ' ', 'glm-5.3-flash'], mode: 'x' },
  })
  assert.deepEqual(modesFromProbeBody(body), ['flash', 'pro', 'glm-5.3-flash'])
  // 不是 JSON、没有 allowed、allowed 不是数组：一律空，不抛。
  assert.deepEqual(modesFromProbeBody('not json'), [])
  assert.deepEqual(modesFromProbeBody('{"code":"X"}'), [])
  assert.deepEqual(modesFromProbeBody('{"detail":{"allowed":"flash"}}'), [])
})

await test('fetchModeCatalog probes with a sentinel mode and returns the list', async () => {
  const original = globalThis.fetch
  let sentBody
  globalThis.fetch = async (_url, init) => {
    sentBody = JSON.parse(String(init?.body ?? '{}'))
    return new Response(JSON.stringify({ code: 'MODE_UNAVAILABLE', detail: { allowed: ['flash', 'qwen4-max'] } }), { status: 422 })
  }
  try {
    const client = new QwenWorkAcpClient({
      resolveCredential: () => ({ token: 't', authorization: () => 'Bearer t' }),
      log: () => {},
      restOrigin: 'https://qwenwork.invalid',
    })
    const modes = await client.fetchModeCatalog()
    assert.deepEqual(modes, ['flash', 'qwen4-max'])
    // 探测**必须是**一个不可能撞上真名的 mode：否则上游会把探测当成正常建会话。
    assert.equal(sentBody.mode, CATALOG_PROBE_MODE)
  } finally {
    globalThis.fetch = original
  }
})

await test('a 409 CONCURRENT_OPERATION is retried instead of failing the turn', async () => {
  const restore = stubFetchResponder((attempt) => (attempt < 3
    ? new Response('{"code":"CONCURRENT_OPERATION"}', { status: 409 })
    : new Response(JSON.stringify({ id: 'sess-late' }), { status: 201 })))
  const { client, setOnSend } = makeClient({ sessionBusyBackoffMs: 1 })
  autoAnswer(setOnSend, {
    script: (update, status) => {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
      idle(status)
    },
  })
  const events = []
  try {
    for await (const event of client.prompt('hi', {})) events.push(event)
  } finally {
    restore()
    client.close()
  }
  assert.equal(events.at(-1).type, 'done')
})

await test('a second turn waits for the first one to finish', async () => {
  const restore = stubFetch()
  const { client, setOnSend } = makeClient({ sessionBusyBackoffMs: 1 })
  /** 每次 new_prompt 的时刻，用来判断两轮有没有重叠。 */
  const order = []
  let running = 0
  let overlapped = false
  autoAnswer(setOnSend, {
    script: (update, status, socket) => {
      running += 1
      if (running > 1) overlapped = true
      order.push('start')
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' } })
      // 故意拖一拍再收尾：让"并发"有机会真的重叠。
      setTimeout(() => {
        running -= 1
        order.push('end')
        idle(status)
      }, 30)
    },
  })
  try {
    await Promise.all([
      (async () => { for await (const _ of client.prompt('one', {})) { /* drain */ } })(),
      (async () => { for await (const _ of client.prompt('two', {})) { /* drain */ } })(),
    ])
  } finally {
    restore()
    client.close()
  }
  // 上游按用户只支持一轮对话在飞：两轮必须**先起后完**，不能交叉。
  assert.equal(overlapped, false, `two turns overlapped: ${order.join(',')}`)
  assert.deepEqual(order, ['start', 'end', 'start', 'end'])
})

/* ------------------------------------------------------------------ */

await test('messagesToPrompt drops harness turns that arrive as user messages', () => {
  // 实测形状：技能目录挂在 <system-reminder> 里、批处理提示以 "# Batch tool calls"
  // 开头、压缩检查点以 "This is an automatically generated checkpoint" 开头。
  // 它们全是 user 角色，只过滤 system 的话会原样发给上游（22187 字符里的 21835）。
  const skillCatalog = '<system-reminder>\nThe available skill catalog changed.\n<available_skills>\n- office: ...'
  const batching = '# Batch tool calls\n\nGroup independent calls in one run_code program\n' + 'x'.repeat(5000)
  const checkpoint = 'This is an automatically generated checkpoint condensing an earlier span of the conversation.'
  const stamp = 'Time sampled while preparing turn 3, step 45: 2026-12-04T21:20:39+08:00[Asia/Shanghai]'
  const prompt = messagesToPrompt([
    { role: 'user', content: skillCatalog },
    { role: 'user', content: '你是谁' },
    { role: 'user', content: batching },
    { role: 'user', content: checkpoint },
    { role: 'user', content: stamp },
  ])
  assert.equal(prompt, '你是谁')
})

await test('isInjectedTurnText leaves a human question alone', () => {
  assert.equal(isInjectedTurnText('说一说你对我的认识'), false)
  assert.equal(isInjectedTurnText('看起来可以了，但千问的回复好像表明中转得没有那么干净，你修复一下'), false)
  // 用户自己提到这个词不算插入项：锚点要求出现在开头。
  assert.equal(isInjectedTurnText('这个 <system-reminder> 是干什么的'), false)
})

await test('a session-title request is answered locally instead of opening an upstream session', () => {
  // 实测：DSH 开新会话先让模型起标题，route 是 provider: qwenwork —— 于是每次
  // 新开会话都在上游白烧一个会话（575/576/581 字符各一条）。
  const messages = [
    { role: 'system', content: 'Create a concise title for an AI coding-assistant session from the supplied human messages.\nReturn only the title on one line.' },
    {
      role: 'user',
      source: { kind: 'dsh-session-title-llm' },
      content: [{ type: 'text', text: 'Generate the session title from this JSON array of human messages:\n[{"seq":10,"text":"你是谁"}]' }],
    },
  ]
  const title = detectSessionTitleRequest(messages)
  assert.equal(title.prompt, '你是谁')
  assert.deepEqual(title.texts, ['你是谁'])
  assert.equal(messagesToPrompt(messages), '你是谁')
})

await test('a normal conversation is not mistaken for a title request', () => {
  assert.equal(detectSessionTitleRequest([
    { role: 'system', content: 'sys' },
    { role: 'user', content: '帮我给这个函数起个名字' },
  ]), undefined)
})

await test('the local title falls back and clips when it has to', () => {
  const unparsable = detectSessionTitleRequest([
    { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: 'Generate the session title from this JSON array of human messages:\nnot json' },
  ])
  assert.equal(unparsable.prompt, DEFAULT_LOCAL_TITLE)
  const long = '一'.repeat(80)
  const clipped = detectSessionTitleRequest([
    { role: 'user', source: { kind: 'dsh-session-title-llm' }, content: 'Generate the session title from this JSON array of human messages:\n[{"seq":1,"text":"' + long + '"}]' },
  ])
  assert.equal([...clipped.prompt].length, 24)
})

await test('a realistic dirty conversation keeps the human question and drops the rest', () => {
  const messages = [
    { role: 'system', content: 'You are a coding agent powered by the qwen4-max model.\n\nOn Windows, workdir accepts D:/repo or /d/repo; drive-less /tmp or / is not a Windows workdir.' },
    { role: 'user', content: '说明一下\n' + 'z'.repeat(100) },
    { role: 'user', content: '<system-reminder>\nThe available skill catalog changed.\n<available_skills>' + 'k'.repeat(22000) },
    { role: 'user', content: '接着说' },
    { role: 'user', content: '说一说你对我的认识' },
  ]
  const prompt = messagesToPrompt(messages)
  assert.ok(prompt.includes('说一说你对我的认识'), 'the human question must survive')
  assert.ok(!prompt.includes('available_skills'))
  assert.ok(!prompt.includes('coding agent powered by'))
  assert.ok(!prompt.includes('较早的内容已省略'), 'nothing should need truncating any more')
  assert.ok(Buffer.byteLength(prompt, 'utf8') < 400, `prompt is ${Buffer.byteLength(prompt, 'utf8')} bytes`)
})

process.stdout.write(`\n${results.join('\n')}\n\n`)
process.stdout.write(failures === 0
  ? `acp: all ${results.length} cases passed\n`
  : `acp: ${failures} of ${results.length} cases FAILED\n`)
process.exitCode = failures === 0 ? 0 : 1
