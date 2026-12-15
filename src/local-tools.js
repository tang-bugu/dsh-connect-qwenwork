/**
 * 本地工具协议：让千问办公上游模型「调用」DSH 宿主的本地工具。
 *
 * 背景（issue #1）：千问办公自己的工具在远程沙箱里跑；DSH 的本地工具
 * （读写文件、执行命令等）如果直接写进 OpenAI `tools` 字段，上游 ACP 协议
 * 根本没有这个字段，会被静默忽略。桥这一层于是把 DSH 的工具表渲染成一段
 * 纯文本说明，约定上游模型输出一个带标记的 JSON 块；桥再把文本里的块解析
 * 成 OpenAI `tool_calls` 回给 DSH。**执行与审批完全由 DSH 负责**：桥只
 * 做协议翻译，从不自行执行任何工具，也不赋予权限。
 *
 * 这个模块只做两件事：渲染协议说明（`renderToolProtocol`）与增量解析
 * 文本流里的调用块（`createLocalToolStreamParser` / `parseLocalToolText`）。
 *
 * @module dsh-connect-qwenwork/local-tools
 */

/** 调用块起止标记。选一个正常对话里几乎不可能出现的形状。 */
export const LOCAL_TOOL_START = '[[LOCAL_TOOL_CALL]]'
export const LOCAL_TOOL_END = '[[/LOCAL_TOOL_CALL]]'

/** 协议说明默认字节预算（线上 JSON 转义后约等于原文的两倍以内，留足余量）。 */
export const MAX_TOOL_PROTOCOL_BYTES = 8000

/** 单个工具 schema / 描述最多渲染多少字符；超出的截断并注明。 */
const MAX_SCHEMA_CHARS = 800
const MAX_DESCRIPTION_CHARS = 200

/** 一个调用块最多缓存多少字符；超过就当作普通文本透传，防止坏流吃光内存。 */
const MAX_BLOCK_CHARS = 256 * 1024

/**
 * 把 OpenAI `tools` 数组归一化成 `{name, description, parameters}[]`。
 * 也接受裸的 `{name, description, parameters}` 形状。
 */
export function normalizeTools(tools) {
  const out = []
  for (const item of Array.isArray(tools) ? tools : []) {
    if (item === null || typeof item !== 'object') continue
    const fn = item.function !== null && typeof item.function === 'object' ? item.function : item
    const name = typeof fn.name === 'string' ? fn.name.trim() : ''
    if (name.length === 0) continue
    out.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters !== undefined ? fn.parameters : undefined,
    })
  }
  return out
}

function clip(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}…`
}

function schemaText(parameters) {
  try {
    const text = JSON.stringify(parameters ?? {})
    return text.length === 0 ? '{}' : text
  } catch {
    return '{}'
  }
}

/**
 * 渲染本地工具协议说明。
 *
 * @param {unknown} tools OpenAI `tools` 字段
 * @param {{maxBytes?: number}} [options]
 * @returns {string} 空字符串表示没有工具可用、不需要注入协议
 */
export function renderToolProtocol(tools, options = {}) {
  const list = normalizeTools(tools)
  if (list.length === 0) return ''
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_TOOL_PROTOCOL_BYTES

  const header = [
    '[本地工具协议]',
    '除了你自己的远程能力，你还可以请求在 DSH 宿主（用户本机）上执行下面列出的本地工具。',
    '需要调用本地工具时，在回复中输出一个或多个如下格式的块（标记必须完全一致，块内是单个 JSON 对象）：',
    LOCAL_TOOL_START,
    '{"name":"<工具名>","arguments":{...}}',
    LOCAL_TOOL_END,
    '规则：',
    '- 只能使用下列工具名；不要编造不存在的工具。',
    '- arguments 必须是符合该工具参数 schema 的 JSON 对象。',
    '- 如果不需要调用任何工具，就正常回答，不要输出上述标记。',
    '- 工具由 DSH 在本地执行，可能需要用户审批；执行结果会在下一轮以 Tool result 形式返回。',
    '- 不要在普通回答里解释或复述这个协议。',
    '',
  ].join('\n')

  const rendered = ['可用本地工具：']
  let used = Buffer.byteLength(header, 'utf8')
  for (const tool of list) {
    const description = clip(tool.description, MAX_DESCRIPTION_CHARS)
    const schema = clip(schemaText(tool.parameters), MAX_SCHEMA_CHARS)
    const entry = `- ${tool.name}${description.length > 0 ? `：${description}` : ''}\n  参数 schema：${schema}`
    const cost = Buffer.byteLength(`${entry}\n`, 'utf8')
    if (used + cost > maxBytes) {
      rendered.push('- （其余工具因说明过长已省略）')
      break
    }
    rendered.push(entry)
    used += cost
  }
  const text = `${header}${rendered.join('\n')}`
  return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : text.slice(0, maxBytes)
}

/** 解析一个块内的内容，返回 `{name, arguments}` 或 `{calls:[...]}`；失败返回 undefined。 */
function parseBlockBody(body) {
  let value
  try {
    value = JSON.parse(body.trim())
  } catch {
    return undefined
  }
  const items = Array.isArray(value) ? value : [value]
  const calls = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (name.length === 0) continue
    let args = item.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        args = undefined
      }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) args = {}
    calls.push({ name, arguments: args })
  }
  return calls.length === 0 ? undefined : calls
}

function longestPrefixSuffix(buffer, marker) {
  const max = Math.min(buffer.length, marker.length - 1)
  for (let length = max; length > 0; length -= 1) {
    if (buffer.endsWith(marker.slice(0, length))) return length
  }
  return 0
}

/**
 * 增量解析上游文本流。
 *
 * `push(text)` 返回事件数组：`{type:'text', text}` 或
 * `{type:'tool_call', name, arguments}`；`finish()` 把未完成的内容收尾。
 * 不完整的标记会被缓冲到下一块，不会被当成正文泄漏出去。
 */
export function createLocalToolStreamParser(options = {}) {
  const allowed = Array.isArray(options.toolNames) && options.toolNames.length > 0
    ? new Set(options.toolNames)
    : undefined
  let buffer = ''
  let inBlock = false

  const drain = (final) => {
    const events = []
    for (;;) {
      if (!inBlock) {
        const index = buffer.indexOf(LOCAL_TOOL_START)
        if (index === -1) {
          if (final) {
            if (buffer.length > 0) events.push({ type: 'text', text: buffer })
            buffer = ''
          } else {
            const keep = longestPrefixSuffix(buffer, LOCAL_TOOL_START)
            const emit = buffer.slice(0, buffer.length - keep)
            if (emit.length > 0) events.push({ type: 'text', text: emit })
            buffer = buffer.slice(buffer.length - keep)
          }
          break
        }
        const before = buffer.slice(0, index)
        if (before.trim().length > 0) events.push({ type: 'text', text: before })
        buffer = buffer.slice(index + LOCAL_TOOL_START.length)
        inBlock = true
      } else {
        const end = buffer.indexOf(LOCAL_TOOL_END)
        if (end === -1) {
          if (buffer.length > MAX_BLOCK_CHARS) {
            // 坏流：把未完成的内容当普通文本交出去，别无限缓存。
            events.push({ type: 'text', text: `${LOCAL_TOOL_START}${buffer}` })
            buffer = ''
            inBlock = false
          }
          break
        }
        const body = buffer.slice(0, end)
        buffer = buffer.slice(end + LOCAL_TOOL_END.length)
        inBlock = false
        const calls = parseBlockBody(body)
        const permitted = calls !== undefined
          && (allowed === undefined || calls.every((call) => allowed.has(call.name)))
        if (!permitted) {
          events.push({ type: 'text', text: `${LOCAL_TOOL_START}${body}${LOCAL_TOOL_END}` })
        } else {
          for (const call of calls) events.push({ type: 'tool_call', name: call.name, arguments: call.arguments })
        }
      }
    }
    if (final && inBlock) {
      if (buffer.length > 0) {
        events.push({ type: 'text', text: `${LOCAL_TOOL_START}${buffer}` })
      }
      buffer = ''
      inBlock = false
    }
    return events
  }

  return {
    push(text) {
      if (typeof text === 'string' && text.length > 0) buffer += text
      return drain(false)
    },
    finish() {
      return drain(true)
    },
    reset() {
      buffer = ''
      inBlock = false
    },
  }
}

/**
 * 非流式文本的一次性解析。
 * @returns {{text: string, calls: Array<{name: string, arguments: object}>}}
 */
export function parseLocalToolText(text, options = {}) {
  const parser = createLocalToolStreamParser(options)
  const events = [...parser.push(typeof text === 'string' ? text : ''), ...parser.finish()]
  let out = ''
  const calls = []
  for (const event of events) {
    if (event.type === 'text') out += event.text
    else if (event.type === 'tool_call') calls.push(event)
  }
  return { text: out, calls }
}
