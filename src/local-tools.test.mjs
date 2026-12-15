/**
 * 本地工具桥接自测：`node src/local-tools.test.mjs`
 *
 * 覆盖三件事：工具协议渲染、增量解析（含标记跨 chunk 分割、坏 JSON、
 * 未闭合块），以及桥把解析结果变成合法的 OpenAI `tool_calls` / SSE。
 */

import assert from 'node:assert/strict'
import { startBridge, FALLBACK_MODELS } from './bridge.js'
import {
  LOCAL_TOOL_END,
  LOCAL_TOOL_START,
  createLocalToolStreamParser,
  normalizeTools,
  parseLocalToolText,
  renderToolProtocol,
} from './local-tools.js'
import { messagesToPrompt, sanitizeSystemText } from './acp.js'

const results = []
let failures = 0

async function test(name, body) {
  try {
    await body()
    results.push(`PASS  ${name}`)
  } catch (error) {
    failures += 1
    results.push(`FAIL  ${name}\n        ${error instanceof Error ? error.message : String(error)}`)
  }
}

function block(call) {
  return `${LOCAL_TOOL_START}\n${JSON.stringify(call)}\n${LOCAL_TOOL_END}`
}

/** 收集解析器对若干片段的全部事件。 */
function parseChunks(chunks) {
  const parser = createLocalToolStreamParser()
  const events = []
  for (const chunk of chunks) events.push(...parser.push(chunk))
  events.push(...parser.finish())
  return events
}

/* ------------------------------------------------------------------ */

await test('renderToolProtocol renders tools and stays empty without tools', () => {
  assert.equal(renderToolProtocol([]), '')
  assert.equal(renderToolProtocol(undefined), '')
  const text = renderToolProtocol([
    { type: 'function', function: { name: 'read_file', description: 'read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } },
  ])
  assert.match(text, /\[本地工具协议\]/)
  assert.match(text, /read_file/)
  assert.match(text, /LOCAL_TOOL_CALL/)
  assert.match(text, /read a file/)
})

await test('renderToolProtocol trims to its byte budget without breaking JSON', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({
    type: 'function',
    function: { name: `tool_${i}`, description: 'x'.repeat(100), parameters: { type: 'object' } },
  }))
  const text = renderToolProtocol(many, { maxBytes: 1200 })
  assert.ok(text.length > 0)
  assert.match(text, /其余工具因说明过长已省略/)
  assert.match(text, /tool_0/)
})

await test('normalizeTools accepts both OpenAI and bare shapes', () => {
  const tools = normalizeTools([
    { type: 'function', function: { name: 'a', parameters: { type: 'object' } } },
    { name: 'b', description: 'd' },
    { function: { name: '  ' } },
    null,
  ])
  assert.deepEqual(tools.map((tool) => tool.name), ['a', 'b'])
})

await test('a plain answer passes through unchanged', () => {
  const { text, calls } = parseLocalToolText('你好，世界。')
  assert.equal(text, '你好，世界。')
  assert.equal(calls.length, 0)
})

await test('a tool call block becomes a call and is removed from the text', () => {
  const { text, calls } = parseLocalToolText(`先读取文件。\n${block({ name: 'read_file', arguments: { path: 'a.txt' } })}\n完成后回答。`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, 'read_file')
  assert.deepEqual(calls[0].arguments, { path: 'a.txt' })
  assert.match(text, /先读取文件。/)
  assert.match(text, /完成后回答。/)
  assert.ok(!text.includes('LOCAL_TOOL_CALL'))
})

await test('multiple blocks and a JSON array in one block are all parsed', () => {
  const { calls } = parseLocalToolText(`${block([{ name: 'a', arguments: {} }, { name: 'b', arguments: { n: 1 } }])}${block({ name: 'c', arguments: {} })}`)
  assert.deepEqual(calls.map((call) => call.name), ['a', 'b', 'c'])
  assert.deepEqual(calls[1].arguments, { n: 1 })
})

await test('markers split across chunks never leak as text', () => {
  const raw = `前言${block({ name: 'write_file', arguments: { path: 'b.txt', content: 'hi' } })}后语`
  for (let size = 1; size <= 8; size += 1) {
    const chunks = []
    for (let index = 0; index < raw.length; index += size) chunks.push(raw.slice(index, index + size))
    const events = parseChunks(chunks)
    const text = events.filter((event) => event.type === 'text').map((event) => event.text).join('')
    const calls = events.filter((event) => event.type === 'tool_call')
    assert.equal(text, '前言后语', `chunk size ${size}`)
    assert.equal(calls.length, 1, `chunk size ${size}`)
    assert.equal(calls[0].name, 'write_file')
    assert.deepEqual(calls[0].arguments, { path: 'b.txt', content: 'hi' })
  }
})

await test('a bracket that only looks like a marker prefix is emitted as text', () => {
  const events = parseChunks(['a[1, 2]b', '[not a marker]'])
  const text = events.map((event) => event.text ?? '').join('')
  assert.equal(text, 'a[1, 2]b[not a marker]')
})

await test('invalid JSON inside a block falls back to literal text', () => {
  const raw = `${LOCAL_TOOL_START}not json${LOCAL_TOOL_END}`
  const { text, calls } = parseLocalToolText(raw)
  assert.equal(calls.length, 0)
  assert.equal(text, raw)
})

await test('an unclosed block at end of stream is surfaced, not dropped', () => {
  const raw = `正文${LOCAL_TOOL_START}{"name":"read_file"}`
  const { text, calls } = parseLocalToolText(raw)
  assert.equal(calls.length, 0)
  assert.equal(text, raw)
})

await test('arguments given as a JSON string are parsed', () => {
  const { calls } = parseLocalToolText(block({ name: 'run', arguments: '{"cmd":"whoami"}' }))
  assert.deepEqual(calls[0].arguments, { cmd: 'whoami' })
})

await test('messagesToPrompt renders assistant tool_calls and tool result names', () => {
  const prompt = messagesToPrompt([
    { role: 'user', content: '读一下 a.txt' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: '文件内容' },
  ])
  assert.match(prompt, /\[tool call read_file\] \{"path":"a\.txt"\}/)
  assert.match(prompt, /Tool result \(read_file\): 文件内容/)
})

await test('messagesToPrompt handles malformed tool_call arguments without throwing', () => {
  const prompt = messagesToPrompt([
    { role: 'assistant', content: '', tool_calls: [{ function: { name: 'x', arguments: '{bad' } }] },
  ])
  assert.match(prompt, /\[tool call x\]/)
})

/* ------------------------------------------------------------------ */

async function withBridge(events, run) {
  const bridge = await startBridge({
    log: () => {},
    resolveInventory: () => FALLBACK_MODELS,
    resolveInventorySync: () => FALLBACK_MODELS,
    stream: async function* () {
      for (const event of events) yield event
    },
  })
  try {
    await run(bridge)
  } finally {
    await bridge.close()
  }
}

function post(bridge, body) {
  return fetch(`${bridge.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridge.token}` },
    body: JSON.stringify(body),
  })
}

const TOOLS = [{
  type: 'function',
  function: {
    name: 'read_file',
    description: 'read a local file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
}]

function sseChunks(text) {
  return text
    .split('\n\n')
    .map((part) => part.trim())
    .filter((part) => part.startsWith('data: ') && !part.includes('[DONE]'))
    .map((part) => JSON.parse(part.slice(6)))
}

await test('non-streaming: a tool call block becomes message.tool_calls with finish_reason tool_calls', async () => {
  await withBridge([
    { type: 'text', text: `好的，先读文件。${block({ name: 'read_file', arguments: { path: 'a.txt' } })}` },
    { type: 'done', stopReason: 'end_turn' },
  ], async (bridge) => {
    const response = await post(bridge, { model: 'advanced', messages: [{ role: 'user', content: '读文件' }], tools: TOOLS })
    assert.equal(response.status, 200)
    const body = await response.json()
    const message = body.choices[0].message
    assert.equal(message.content, '好的，先读文件。')
    assert.equal(message.tool_calls.length, 1)
    assert.equal(message.tool_calls[0].type, 'function')
    assert.equal(message.tool_calls[0].function.name, 'read_file')
    assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { path: 'a.txt' })
    assert.match(message.tool_calls[0].id, /^call_/)
    assert.equal(body.choices[0].finish_reason, 'tool_calls')
  })
})

await test('non-streaming without tools keeps literal markers as text', async () => {
  await withBridge([
    { type: 'text', text: block({ name: 'read_file', arguments: { path: 'a.txt' } }) },
    { type: 'done', stopReason: 'end_turn' },
  ], async (bridge) => {
    const body = await (await post(bridge, { model: 'advanced', messages: [{ role: 'user', content: 'x' }] })).json()
    assert.equal(body.choices[0].message.tool_calls, undefined)
    assert.match(body.choices[0].message.content, /LOCAL_TOOL_CALL/)
    assert.equal(body.choices[0].finish_reason, 'stop')
  })
})

await test('streaming: tool calls are emitted as deltas and end with finish_reason tool_calls', async () => {
  const raw = `读文件。${block({ name: 'read_file', arguments: { path: 'a.txt' } })}${block({ name: 'read_file', arguments: { path: 'b.txt' } })}`
  await withBridge([
    { type: 'text', text: raw.slice(0, 25) },
    { type: 'text', text: raw.slice(25) },
    { type: 'done', stopReason: 'end_turn' },
  ], async (bridge) => {
    const response = await post(bridge, {
      model: 'advanced', stream: true, messages: [{ role: 'user', content: '读文件' }], tools: TOOLS,
    })
    const text = await response.text()
    const chunks = sseChunks(text)
    assert.equal(chunks[0].choices[0].delta.role, 'assistant')
    const deltas = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? [])
    assert.equal(deltas.length, 2)
    assert.deepEqual(deltas.map((item) => item.index), [0, 1])
    assert.ok(deltas.every((item) => item.type === 'function' && item.function.name === 'read_file'))
    assert.deepEqual(JSON.parse(deltas[0].function.arguments), { path: 'a.txt' })
    assert.deepEqual(JSON.parse(deltas[1].function.arguments), { path: 'b.txt' })
    const content = chunks.map((chunk) => chunk.choices[0]?.delta?.content ?? '').join('')
    assert.equal(content, '读文件。')
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
    assert.match(text, /\[DONE\]/)
  })
})

await test('a tool name the client did not declare is kept as text, not a tool call', async () => {
  await withBridge([
    { type: 'text', text: block({ name: 'not_a_real_tool', arguments: {} }) },
    { type: 'done', stopReason: 'end_turn' },
  ], async (bridge) => {
    const body = await (await post(bridge, {
      model: 'advanced', messages: [{ role: 'user', content: 'x' }], tools: TOOLS,
    })).json()
    assert.equal(body.choices[0].message.tool_calls, undefined)
    assert.match(body.choices[0].message.content, /LOCAL_TOOL_CALL/)
    assert.equal(body.choices[0].finish_reason, 'stop')
  })
})

await test('the upstream prompt carries the rendered local tool protocol', async () => {
  const seen = []
  const bridge = await startBridge({
    log: () => {},
    resolveInventory: () => FALLBACK_MODELS,
    resolveInventorySync: () => FALLBACK_MODELS,
    stream: async function* ({ prompt }) {
      seen.push(prompt)
      yield { type: 'text', text: 'ok' }
      yield { type: 'done', stopReason: 'end_turn' }
    },
  })
  try {
    await post(bridge, {
      model: 'advanced',
      messages: [{ role: 'user', content: '读文件' }],
      tools: TOOLS,
    })
    assert.equal(seen.length, 1)
    assert.match(seen[0], /读文件/)
    assert.match(seen[0], /\[本地工具协议\]/)
    assert.match(seen[0], /read_file/)
  } finally {
    await bridge.close()
  }
})

/* ------------------------------------------------------------------ */

process.stdout.write(`${results.join('\n')}\n\n`)
process.stdout.write(failures === 0
  ? `local-tools: all ${results.length} cases passed\n`
  : `local-tools: ${failures} of ${results.length} cases FAILED\n`)
process.exitCode = failures === 0 ? 0 : 1
