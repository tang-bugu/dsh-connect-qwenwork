/**
 * 千问办公上游客户端 —— 真机协议实现（2026-10-22 实测）。
 *
 * ## 这份文件是根据实测重写的，不是从 bundle 推断的
 *
 * 早期版本按 ACP 标准实现：`initialize` / `session/new` / `session/prompt`，
 * 裸 JSON-RPC 帧，Cookie 认证。真机验证**逐条推翻了它们**：
 *
 * | 假设 | 实测结果 |
 * |---|---|
 * | 裸 JSON-RPC 帧 | `{"code":-32700,"message":"unknown envelope type"}` |
 * | `initialize` | `{"code":-32700,"message":"Unknown control method: initialize"}` |
 * | `session/prompt` | `{"code":-32700,"message":"Unknown control method: session/prompt"}` |
 * | Cookie 认证 | 401 |
 *
 * 真实的握手是一串**命名控制帧**，成功路径如下（全部实测通过）：
 *
 *   POST /api/chat-sessions  → 201 { id }        建会话（REST，Bearer）
 *   → wss://qwenwork.cn/api/chat-ws              Bearer 认证，握手成功
 *   → {type:"control", payload:{method:"ping"}}  → pong
 *   → {type:"control", payload:{method:"join", params:{sessionId}}}
 *                                               → join_ack { accepted:true }
 *   → {type:"control", payload:{method:"new_prompt",
 *                               params:{sessionId, prompt:[{type:"text",…}]}}}
 *                                               → result { promptId, turnId }
 *                                               → new_prompt_ack { accepted:true }
 *   → {type:"data", seq, payload:{method:"session/update",
 *                                 params:{update:{sessionUpdate:"agent_message_chunk",
 *                                                 content:{type:"text", text:"…"}}}}}
 *                                               ← 正文增量（可多段）
 *   → session_status → idle                      本轮结束
 *
 * 实测的一次完整回复（要求模型回答 `PONG123`）依次收到
 * `agent_thought_chunk("The user wants me to…")`、
 * `agent_message_chunk("P")`、`agent_message_chunk("ONG123")`。
 *
 * ## 两层结构
 *
 * 1. **信封层**（control / data）：服务器只认 `{type, payload}`，裸 JSON-RPC
 *    一律 -32700。这一层是本模块自己的事。
 * 2. **载荷层**：`payload` 还是 JSON-RPC 2.0（`jsonrpc/id/method/params`）。
 *    只有 `session/update` 这类**通知**才走 `data` 帧，且带 `seq`。
 *
 * @module dsh-connect-qwenwork/acp
 */

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'

import { WsClient } from './wsclient.js'

/** 上游站点。 */
export const QWENWORK_ORIGIN = 'https://qwenwork.cn'

/** 会话通道路径（实测）。 */
export const QWENWORK_WS_PATH = '/api/chat-ws'

/** 建会话 / 身份探测的 REST 路径。 */
export const QWENWORK_SESSIONS_PATH = '/api/chat-sessions'
export const QWENWORK_IDENTITY_PATH = '/biz/user/v1/auth/me'

/** 信封类型。实测枚举只此两个。 */
export const ENVELOPE = Object.freeze({ CONTROL: 'control', DATA: 'data' })

/**
 * 控制方法。实测自客户端 bundle 的 `Cr` 常量表，并在真机上逐个验证过
 * 实际用到的那几个（`ping`/`join`/`new_prompt` 均成功）。
 */
export const CONTROL = Object.freeze({
  PING: 'ping',
  PONG: 'pong',
  JOIN: 'join',
  JOIN_ACK: 'join_ack',
  LEAVE: 'leave',
  NEW_PROMPT: 'new_prompt',
  NEW_PROMPT_ACK: 'new_prompt_ack',
  CANCEL: 'cancel',
  CANCEL_ACK: 'cancel_ack',
  REPLAY_START: 'replay_start',
  REPLAY_END: 'replay_end',
  SESSION_STATUS: 'session_status',
  SANDBOX_STATUS: 'sandbox_status',
  REFRESH_PROMPT_QUEUE: 'refresh_prompt_queue',
  QUESTION_RESPONSE: 'question_response',
  PUBLISH: 'publish',
  PUBLISH_ACK: 'publish_ack',
  RENEW_TIMEOUT: 'renew_timeout',
  RESTART_ACP: 'restart_acp',
  CONTENT_BLOCKED: 'content_blocked',
})

/** 会话状态（`session_status` 的取值）。`idle` 表示本轮已完成。 */
export const SESSION_STATUS = Object.freeze({
  STARTING: 'starting', RUNNING: 'running', IDLE: 'idle',
})

/** `session/update` 的 `sessionUpdate` 取值里本插件消费的那些。 */
export const SESSION_UPDATE_KINDS = Object.freeze({
  AGENT_MESSAGE: 'agent_message_chunk',
  AGENT_THOUGHT: 'agent_thought_chunk',
  USER_MESSAGE: 'user_message_chunk',
  USAGE: 'usage_update',
  TOOL_CALL: 'tool_call',
  TOOL_CALL_UPDATE: 'tool_call_update',
  PLAN: 'plan',
})

/** 建会话超时。REST，正常几百毫秒。 */
export const SESSION_TIMEOUT_MS = 60000

/**
 * 一轮 prompt 的总超时。
 *
 * 实测：一次只要求输出 `PONG123` 的回复约 9 秒（会话是"启动沙箱"型，
 * 有固定开销）。给足余量，因为真实任务可能长得多。
 */
export const PROMPT_TIMEOUT_MS = 15 * 60 * 1000

/**
 * 一条 idle 在没有任何活动迹象时要等多久才认。
 *
 * 实测 `idle → running` 会串行到达，要区分「上一轮遗留的 idle」与「真的结束」
 * 只能靠"后面还有没有东西"。几十毫秒对真实延迟没有感知，但足以分开两者。
 */
export const IDLE_GRACE_MS = 60

/** 等 `idle` 的超时；比总超时短一点，好先报"卡住了"而不是"超时了"。 */
export const IDLE_TIMEOUT_MS = 14 * 60 * 1000

/**
 * 异步 `question_response` 控制请求等 ACK 的超时。
 *
 * 与千问办公桌面端一致：问卷 ACK 本该很快，10 秒没回就当失败，别让
 * 一个悬着的回答占住整条轮次锁。
 */
export const QUESTION_RESPONSE_TIMEOUT_MS = 10_000

/**
 * 把桥层给出的回答折成异步 `updatedInput.answers`：键是问题文本，
 * 值是所选标签（连同自定义输入）以 `, ` 连接——与桌面端 `dse` 一致。
 */
export function questionAnswersRecord(questions, answers) {
  const list = Array.isArray(answers) ? answers : []
  const out = {}
  for (const answer of list) {
    if (answer === null || typeof answer !== 'object') continue
    const questionId = typeof answer.questionId === 'string' ? answer.questionId : answer.id
    if (typeof questionId !== 'string') continue
    const question = (Array.isArray(questions) ? questions : []).find((q) => q?.questionId === questionId)
    if (question === undefined || typeof question.question !== 'string') continue
    const values = Array.isArray(answer.values) ? answer.values.filter((v) => typeof v === 'string') : []
    const text = values.join(', ')
    if (text.length > 0) out[question.question] = text
  }
  return out
}

/**
 * 上游 WS 一条消息的硬上限：32768 字节。
 *
 * 实测（2026-10-29）：发一条 **33000 字节**的 `new_prompt`，660 ms 后连接被
 * 对端以 `1009` 关闭，reason 是 `read limited at 32769 bytes`。1009 就是
 * "message too big"，32769 = 32768 + 1——对端读到上限就掐断，不是网络抖动。
 *
 * 两个容易踩错的细节：
 *
 *   1. 上限按**未压缩的消息字节数**算。同一轮探测的载荷是几万个重复字符
 *      （permessage-deflate 能压到几百字节），照样被拒——所以"开压缩"救不了。
 *   2. 它限制的是**一条消息**，不是一轮对话。而本插件把整段对话压成一条
 *      `new_prompt`，于是 DSH 的会话一长（系统提示 + 历史），每条请求都会
 *      撞上它，报出来的就是上面那句 1009。
 */
export const UPSTREAM_MESSAGE_LIMIT_BYTES = 32 * 1024

/** 给 JSON-RPC 外壳、sessionId 与 JSON 转义留的余量。 */
export const PROMPT_FRAME_RESERVE_BYTES = 512

/** 上游 `stopReason` → OpenAI `finish_reason`。 */
export function finishReasonOf(stopReason) {
  switch (stopReason) {
    case 'end_turn':
    case 'max_turn_requests':
    case 'cancelled':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'refusal':
      return 'content_filter'
    default:
      return 'stop'
  }
}

/**
 * 组装一个 **control** 信封。实测：不带 id 是通知，带 id 是请求。
 */
export function controlEnvelope(method, params, id) {
  const payload = { jsonrpc: '2.0', method }
  if (params !== undefined) payload.params = params
  if (id !== undefined) payload.id = id
  return { type: ENVELOPE.CONTROL, payload }
}

/** `new_prompt` 的参数。实测形状。 */
export function promptParams(sessionId, text) {
  return { sessionId, prompt: [{ type: 'text', text }] }
}

/** 这一条 `new_prompt` 在线上会占多少字节（转义后的 JSON，正是对端数的那些）。 */
export function newPromptFrameBytes(sessionId, text, id = 1) {
  return Buffer.byteLength(
    JSON.stringify(controlEnvelope(CONTROL.NEW_PROMPT, promptParams(sessionId, text), id)),
    'utf8',
  )
}

/** 按 UTF-8 字节数取头部，不切出半个字符。 */
function utf8Head(buffer, maxBytes) {
  let end = Math.max(0, Math.min(maxBytes, buffer.length))
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

/** 按 UTF-8 字节数取尾部，不切出半个字符。 */
function utf8Tail(buffer, maxBytes) {
  let start = Math.max(0, buffer.length - Math.max(0, maxBytes))
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1
  return buffer.subarray(start).toString('utf8')
}

/** 截断标记本身要占的字节数（给二分留出空间）。 */
const CLIP_MARKER_BYTES = 160

/**
 * 把一段文本裁到 `maxBytes` 字节以内，保留**头尾两端**。
 *
 * 保留头尾而不是只留头部：一段太长而必须裁掉的东西，既可能是"开头就说清楚的
 * 指令"，也可能是"结尾才给出的结论"（工具结果的最后一行往往就是答案）。
 * 只留一头在另一头上会静默丢信息。
 */
export function clipPromptText(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return { text, omittedBytes: 0 }

  const budget = Math.max(0, maxBytes - CLIP_MARKER_BYTES)
  const headBytes = Math.floor(budget * 0.6)
  const tailBytes = budget - headBytes
  const head = utf8Head(buffer, headBytes)
  const tail = utf8Tail(buffer, tailBytes)
  const omittedBytes = buffer.length - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
  const marker = `\n\n…[内容过长：中间省略约 ${Math.round(omittedBytes / 1024)} KB（上游单条消息上限 ${Math.round(UPSTREAM_MESSAGE_LIMIT_BYTES / 1024)} KB）]…\n\n`
  return { text: `${head}${marker}${tail}`, omittedBytes }
}

/**
 * 让一条 prompt 一定能塞进上游的单条消息上限。
 *
 * 为什么要有这一层：上限是**对端**的，超了只会得到一个 1009，用户看到的是
 * "websocket closed"，完全无法行动。这里宁可让模型少看一段，也要让这一轮
 * 能发出去——并且在正文里留下省略标记，模型能自己知道信息不全。
 *
 * 用二分找"能塞进去的最大文本"，因为 JSON 转义让字节数不是线性的
 * （换行、引号会膨胀），估算不如直接量。
 */
export function fitPromptForUpstream(
  sessionId,
  text,
  id = 1,
  limit = UPSTREAM_MESSAGE_LIMIT_BYTES - PROMPT_FRAME_RESERVE_BYTES,
) {
  if (newPromptFrameBytes(sessionId, text, id) <= limit) return { text, omittedBytes: 0 }
  const totalBytes = Buffer.byteLength(text, 'utf8')
  let low = 0
  let high = totalBytes
  let best = { text: clipPromptText(text, 0).text, omittedBytes: totalBytes }
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = clipPromptText(text, mid)
    if (newPromptFrameBytes(sessionId, candidate.text, id) <= limit) {
      best = candidate
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return best
}

/**
 * 探测模型清单用的假 `mode`。
 *
 * 上游对非法 `mode` 的应答是 422 + `detail.allowed`（完整合法清单），比
 * "能不能列出模型"这种猜测可靠得多。取一个不可能撞上真名的值，免得某天
 * 上游真的加了个叫 probe 的档位、探测反而变成"建了个会话"。
 */
export const CATALOG_PROBE_MODE = '__dsh_catalog_probe__'

/**
 * 撞上 409 `CONCURRENT_OPERATION` 时的重试节奏。
 *
 * 实测上游那把锁是**按用户**且跨越"建会话 + 对话起步"整段的：一次对话开始
 * 后前几秒里另一次 session start 仍会 409，约 4 秒后才放行。4 次退避
 * （1+2+3+4=10 秒）足够越过它，又不会让用户等太久。
 */
export const SESSION_BUSY_RETRIES = 4
export const SESSION_BUSY_BACKOFF_MS = 1000

/** 可被 signal 打断的 sleep；被打断时抛 ABORTED。 */
function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(new AcpError('aborted', 'ABORTED'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    // **不能** `unref()`：退避期里事件循环可能只剩这个定时器（还没连
    // WebSocket 时就是如此），unref 会让进程直接退出、promise 永远悬着。
    // 实测表现是 node --test 报 "unsettled top-level await"。
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AcpError('aborted', 'ABORTED'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 从 422 的报错体里抠出合法 mode 列表。
 *
 * 宽容一点：只要 body 里能找到 `allowed`（顶层或 `detail` 里）且是非空
 * 字符串数组就当成功。上游换外壳时不至于让整条刷新链断掉。
 */
export function modesFromProbeBody(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return []
  }
  const candidate = body?.detail?.allowed ?? body?.allowed ?? body?.data?.allowed
  if (!Array.isArray(candidate)) return []
  const out = []
  const seen = new Set()
  for (const item of candidate) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/**
 * 单条 prompt 的**实发帧**字节预算。
 *
 * 为什么要有：上游 `chat-ws` 对入站消息的读缓冲卡在 32 KiB，超了直接
 * `close(1009, "read limited at 32769 bytes")` —— 连接当场死，一个字的回复
 * 都拿不到。DSH 按无状态模型设计，每轮都重发全量上下文（含大工具输出、
 * 整份文件），几千 token 就会越过这条线，所以必须在发送前截。
 *
 * 实测边界（2026-12-04 二分法，帧长按 `JSON.stringify` 之后的整帧量）：
 * 帧 32604 字节成功，帧 34012 字节被 `close(1009)` 打掉，取 32000 作上限。
 *
 * **口径**：这里算的是 JSON 编码后的字节数，不是原文 UTF-8 字节数。两者差
 * 得很远——中文每字仍 3 字节，但换行 `\n` 在 JSON 里是 `\\n`（2 字节）、
 * 双引号是 `\\"`（2 字节）、控制字符是 `\\u00XX`（6 字节）。早前按原文
 * UTF-8 计数，遇到换行密集的上下文（工具输出、代码块）会低估三四成，
 * 截到"31 KiB"实发帧照样 1009。
 */
export const MAX_FRAME_BYTES = 32000

/**
 * `new_prompt` 信封的固定开销：sessionId、JSON-RPC id、字段名、`type`。
 *
 * 实测 `Buffer.byteLength(JSON.stringify(controlEnvelope('new_prompt',
 * promptParams('x'.repeat(36), ''), 12345)))` = **178**。
 */
export const PROMPT_FRAME_OVERHEAD_BYTES = 178

/** 留给 prompt 文本本身的线上预算（JSON 编码后字节）。 */
export const MAX_PROMPT_BYTES = MAX_FRAME_BYTES - PROMPT_FRAME_OVERHEAD_BYTES

/** 字节预算被触发时写在 prompt 里的说明，免得模型以为自己看的是全文。 */
export const PROMPT_TRUNCATION_NOTE = '[上下文过长，较早的内容已省略]'

/** 各角色在 prompt 里的前缀；算预算时一起算进去。 */
function rolePrefixOf(role, message) {
  if (role === 'assistant') return 'Assistant: '
  if (role === 'tool') {
    // OpenAI 的 Tool 消息用 name / tool_call_id 指回是哪次调用；带上它，
    // 模型才分得清多条工具结果分别属于哪次调用。
    const name = typeof message?.name === 'string' ? message.name.trim() : ''
    const id = typeof message?.tool_call_id === 'string' ? message.tool_call_id.trim() : ''
    const label = name.length > 0 ? name : id
    return label.length > 0 ? `Tool result (${label}): ` : 'Tool result: '
  }
  return ''
}

/**
 * 把 OpenAI 的 `tool_calls` 渲染成文本。
 *
 * OpenAI 协议把 assistant 的工具调用放在独立的 `tool_calls` 字段里，而不是
 * content 数组；`contentToText` 只认 Anthropic 式的 `tool_use` 块。不单独
 * 处理的话，上一轮的调用历史会在 prompt 里消失，模型看到孤零零一条
 * `Tool result: ...` 却不知道它来自哪次调用。
 */
function openAiToolCallsText(toolCalls) {
  if (!Array.isArray(toolCalls)) return ''
  const out = []
  for (const call of toolCalls) {
    if (call === null || typeof call !== 'object') continue
    const fn = call.function !== null && typeof call.function === 'object' ? call.function : call
    const name = typeof fn.name === 'string' ? fn.name : ''
    let args = fn.arguments
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        // 参数不是合法 JSON：原样保留，至少让模型看到调用意图。
      }
    }
    out.push(`[tool call ${name}] ${stringify(args ?? {})}`)
  }
  return out.join('\n')
}

/**
 * DSH 的 system 消息里绝大部分是 **harness 自己的脚手架**：工具 SDK 的
 * TypeScript 声明、上下文压缩策略、状态栏规则、技能目录……
 *
 * 原样转发的后果实测过：用户只问了一句「你是谁？」，千问办公回的是
 * 「你这条消息里只有一段工具类型定义和一套上下文压缩说明，看起来像是从
 * 其他系统粘过来的残留内容」——它把脚手架当成了用户的话。
 *
 * 所以按段落过滤：命中特征的段落整段丢掉；整段都是脚手架时换成一句中性
 * 说明。用户真正写下的短指令不含这些特征，不会被误伤。
 */
export const SYSTEM_PROMPT_BUDGET_BYTES = 3000

/** 脚手架全被剥掉时的替身：保住「在跟人对话」的前提，但不虚构人设。 */
export const DEFAULT_SYSTEM_PREAMBLE = '你是千问办公的对话助手，请直接回答用户的问题。'

/**
 * 「给会话起个名字」请求的标记。
 *
 * DSH 开一个新会话会先让模型起标题，而这条请求**走的是同一个 provider**
 * （实测 `session/title-llm-request` 的 route 就是 `provider: qwenwork`）。
 * 于是每次新开会话都白烧一个上游会话：上游 `/api/chat-sessions` 里对应出现
 * 了 575/576/581 字符的三条 `Create a concise title for ...`。
 *
 * 识别锚点两层：消息自带的 `source.kind` 最准；缺失时退回「system 首句 +
 * user 开头」这一对特征。
 */
export const TITLE_REQUEST_SOURCE_KIND = 'dsh-session-title-llm'

const TITLE_REQUEST_SYSTEM = /^\s*Create a concise title for an AI coding-assistant session/i
const TITLE_REQUEST_USER = /^\s*Generate the session title from this JSON array of human messages:/i

/** 本地兜底标题的最大码点数（标题是给人看的，按字算不按字节算）。 */
export const LOCAL_TITLE_MAX_CHARS = 24

/** 起名请求里连人类消息都解析不出来时的兜底。 */
export const DEFAULT_LOCAL_TITLE = '新会话'

/**
 * 落在 **user 角色**上的 harness 插入项。
 *
 * 这是「中转不干净」真正的主源（实测）：只过滤 system 之后，上游仍收到
 * 22187 字符，其中 `<system-reminder>` 技能目录 21835 字节、批处理指引
 * 8203 字节、压缩检查点 15027 字节、时间戳 262 字节。它们不是用户说的话。
 */
export const INJECTED_TURN_PATTERNS = [
  /^\s*<system-reminder>/i,
  /<available_skills>/i,
  /^\s*This is an automatically generated checkpoint/i,
  /^\s*The following information describes your current session/i,
  /^\s*\[model changed:/i,
  /^\s*Time sampled while preparing/i,
  /^\s*# Batch tool calls/i,
  /^\s*Your last program\b/i,
]

/**
 * harness 自述行为规则的行。
 *
 * 这些句子按段挂在 system 里，段级过滤挡不住（每段第一句离特征词隔着几行）
 * 而 3000 字节预算又刚好给它们留了位置——实测回放真实 system 后仍剩 16 块
 * 全是这类英文规则。它们是给 coding agent 的契约，跟聊天用户毫无关系。
 */
export const SCAFFOLDING_RULE_LINE_PATTERNS = [
  // 实测两种措辞：'You are an AI agent powered by DeepSeek Harness.' 与
  // 'You are a coding agent powered by the qwen4-max model.'——冠词在，别漏。
  /^\s*You are an? (?:coding )?agent\b/i,
  /^\s*You are a coding agent running on/i,
  /^\s*On Windows, workdir accepts/i,
  /^\s*The host session sandbox remains authoritative/i,
  /^\s*A missing exitCode or failed status is not success/i,
  /^\s*Promotion is not command completion/i,
  /^\s*Non-zero exits are reported as/i,
  /^\s*Read an existing file before overwriting/i,
  /^\s*Read a file before editing it/i,
  /^\s*Track every background job id/i,
  /^\s*web_search results are external/i,
  /^\s*web_fetch returns external/i,
  /^\s*create_goal may infer goal intent/i,
  /^\s*Only create or modify scheduled tasks/i,
  /^\s*Start independent delegations with/i,
  /^\s*Bash, formatters, code generators, and scripts/i,
]

/**
 * 只在 harness 自己生成的文本里出现的特征。
 *
 * 挑得比较硬：工具函数名、内部模块名、宿主文件名。用户自己写的 system
 * 指令不会包含 ops_bash 或 app.asar 这类词。
 */
export const SCAFFOLDING_PATTERNS = [
  /\bops_[a-z][a-z0-9_]*/i,
  /\brun_code\b/,
  /\bbillion-context\b/i,
  /\bDeepSeek\s+Harness\b/i,
  /\bacp_status\b/,
  /\bdecompress\b/i,
  /interface\s+ToolArgsMap/,
  /interface\s+ToolOutputMap/,
  // 类型声明的残片：`[K in ToolName]: (args: ToolArgsMap[K]) => ...` 这种行
  // 出现在 system 里而所在段落不含 `interface`，段级过滤漏掉过它（实测）。
  /\bToolArgsMap\b/,
  /\bToolOutputMap\b/,
  /\bToolName\b/,
  /\bToolCallError\b/,
  /available_skills|available skills/i,
  /app\.asar/i,
  /状态栏/,
  /Current working directory/i,
  /workspace root/i,
  /Paths\s+(?:that\s+)?begin(?:s|ning)?\s+with\s+@/i,
]

/**
 * 只剥段不够：harness 的 system 里挂着大量工具文档的碎句，它们跟正文之间
 * 未必有空行，段级过滤会整段留下。实测 residue 就长这样——
 * 「You are an AI agent running inside the harness.」「Provide exactly one of
 * command or script_path.」「Program-only SDK bindings:」——每一句都够把上游
 * 带进「你是不是粘错了东西」的思路里，所以再逐行过一遍。
 */
export const SCAFFOLDING_LINE_PATTERNS = [
  /inside the harness/i,
  /running on the [\w.\-]+ model/i,
  /Program-only SDK bindings/i,
  /Provide exactly one of/i,
  /^\s*declare (?:const|class|function) /,
  /^\s*(?:interface|type|export)\s+[A-Za-z_$]/,
  /reach every tool the SDK declares/i,
  /call tools as `await tools/i,
  /^\s*Inside the program:?\s*$/,
  /^\s*Prefer showing the primary results/i,
  /^\s*The program is the body of an async function/i,
  /^\s*Program-only SDK bindings/i,
]

function lineLooksLikeScaffolding(line) {
  return SCAFFOLDING_LINE_PATTERNS.some((pattern) => pattern.test(line))
    || SCAFFOLDING_RULE_LINE_PATTERNS.some((pattern) => pattern.test(line))
}

/** 这条内容是不是 harness 自己插进来的（而不是用户在说话）。 */
export function isInjectedTurnText(content) {
  const text = contentToText(content)
  if (text.length === 0) return false
  const head = text.trimStart().slice(0, 400)
  return INJECTED_TURN_PATTERNS.some((pattern) => pattern.test(head))
    || INJECTED_TURN_PATTERNS.some((pattern) => pattern.test(text.slice(0, 400)))
}

/** 从起名请求的正文里抠出人类消息原文。[{"seq":10,"text":"你是谁"}] */
function parseTitleTexts(userText) {
  if (typeof userText !== 'string') return []
  const at = userText.indexOf('[')
  if (at < 0) return []
  try {
    const parsed = JSON.parse(userText.slice(at))
    if (!Array.isArray(parsed)) return []
    return parsed.map((entry) => entry?.text).filter((text) => typeof text === 'string')
  } catch {
    return []
  }
}

/** 本地标题：直接用用户自己说的话，不虚构。 */
function localTitlePrompt(userText) {
  const seed = parseTitleTexts(userText).find((text) => text.trim().length > 0)
  if (seed === undefined) return DEFAULT_LOCAL_TITLE
  const flat = seed.replace(/\s+/g, ' ').trim()
  const chars = [...flat]
  return chars.length <= LOCAL_TITLE_MAX_CHARS ? flat : chars.slice(0, LOCAL_TITLE_MAX_CHARS).join('')
}

/**
 * 识别 DSH 的「给会话起个名字」请求；识别到就返回本地算好的标题。
 *
 * 实测形状（本会话 `session/title-llm-request` 记录，2026-12-04）：
 *
 *   system:   'Create a concise title for an AI coding-assistant session from the supplied human messages. ...'
 *   messages: [{ role: 'user', source: { kind: 'dsh-session-title-llm' },
 *                content: [{ type: 'text', text: 'Generate the session title from this JSON array of human messages:\n[{"seq":10,"text":"你是谁"}]' }] }]
 *   maxTokens: 4096
 */
export function detectSessionTitleRequest(messages) {
  const list = Array.isArray(messages) ? messages : []
  let marked = false
  let systemHit = false
  let userHit
  for (const message of list) {
    if (message?.source?.kind === TITLE_REQUEST_SOURCE_KIND) marked = true
    const text = contentToText(message?.content)
    if (text.length === 0) continue
    const role = String(message?.role ?? '')
    if (role === 'system' && TITLE_REQUEST_SYSTEM.test(text)) systemHit = true
    if (role === 'user' && TITLE_REQUEST_USER.test(text)) userHit = text
  }
  if (!marked && !(systemHit && userHit !== undefined)) return undefined
  return { prompt: localTitlePrompt(userHit), texts: parseTitleTexts(userHit) }
}

/** 剥掉 harness 脚手架，只留下用户真正想让模型看到的那部分 system 指令。 */
export function sanitizeSystemText(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  // 一整坨、内部没有空行可切：命中特征就整段换掉，而不是截一段残渣过去。
  const blocks = text.split(/\n{2,}/)
  const survivorBlocks = []
  for (const block of blocks) {
    if (SCAFFOLDING_PATTERNS.some((pattern) => pattern.test(block))) continue
    // 段没整体命中，但里面可能夹着工具文档的碎句：逐行再筛一次。
    const survivors = block.split('\n').filter((line) => !lineLooksLikeScaffolding(line))
    const joined = survivors.join('\n').trim()
    if (joined.length === 0) continue
    // 只剩一个悬空的代码围栏（工具文档被切碎后的残渣，实测就剩过 ```ts）：
    // 它给上游的信号是「这里本来有段代码，但没了」，比空更糟。
    if (/^`{3,}[\w-]*$/.test(joined)) continue
    survivorBlocks.push(joined)
  }
  if (survivorBlocks.length === 0) return DEFAULT_SYSTEM_PREAMBLE
  let cleaned = survivorBlocks.join('\n\n').trim()
  if (cleaned.length === 0) return DEFAULT_SYSTEM_PREAMBLE
  if (jsonBytesOf(cleaned) > SYSTEM_PROMPT_BUDGET_BYTES) {
    cleaned = `${truncateToJsonBytes(cleaned, SYSTEM_PROMPT_BUDGET_BYTES)}…`
  }
  return cleaned
}

/** 供桥侧记日志：system 里被剥掉了多少字节。全没剥时返回 undefined。 */
export function systemScaffoldingNote(messages) {
  let stripped = 0
  let kept = 0
  for (const message of messages ?? []) {
    const role = String(message?.role ?? 'user')
    if (role !== 'system' && role !== 'developer') continue
    const raw = contentToText(message?.content)
    const clean = sanitizeSystemText(raw)
    stripped += Math.max(0, jsonBytesOf(raw) - jsonBytesOf(clean))
    kept += jsonBytesOf(clean)
  }
  if (stripped <= 0) return undefined
  return `stripped ${stripped} bytes of harness scaffolding from system prompt (kept ${kept})`
}

/**
 * 一个字符在 JSON 字符串里的线上字节数。
 *
 * JSON 只字面保留 `U+0020`–`U+007E` 的子集；其余规则：
 *  - `"` 与 `\` 转义成两字节（`\"`、`\\`）；
 *  - 退格/换页/换行/回车/制表转成 `\n` 这类两字节；
 *  - 其余控制字符走 `\u00XX`，六字节；
 *  - 非 ASCII（中文等）原样输出，按 UTF-8 计（中文 3 字节）。
 *
 * 用逐码点累加而不是 `JSON.stringify(text).length` 是因为要能"边装边算"，
 * 不需要为了量一次就把整段前缀再编码一遍。
 */
function jsonCharBytes(char) {
  const code = char.codePointAt(0)
  if (char === '"' || char === '\\') return 2
  if (code < 0x20) return (char === '\n' || char === '\r' || char === '\t' || char === '\b' || char === '\f') ? 2 : 6
  return Buffer.byteLength(char, 'utf8')
}

/** 一段文本在 JSON 字符串里的线上字节数（不含两端引号）。 */
export function jsonBytesOf(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  // 纯 ASCII 且无需要转义的字符时，线上字节数就是长度。
  if (/^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/.test(text)) return text.length
  let total = 0
  for (const char of text) total += jsonCharBytes(char)
  return total
}

/**
 * 按**线上字节**（JSON 编码后）截断，不切断多字节字符，也不留下半个转义。
 *
 * 逐码点累加（`for...of` 按码点迭代，代理对不会被劈开），一旦超预算就停。
 * 早前的写法按"超出量除以 3 回退字符数"估算，遇到 `maxBytes` 比单个汉字还小
 * 时会退化成原地不动——死循环，实测直接把测试进程挂住。
 */
export function truncateToJsonBytes(text, maxBytes) {
  if (!(maxBytes > 0)) return ''
  if (jsonBytesOf(text) <= maxBytes) return text
  let used = 0
  let end = 0
  for (const char of text) {
    const size = jsonCharBytes(char)
    if (used + size > maxBytes) break
    used += size
    end += char.length
  }
  return text.slice(0, end)
}

/** 兼容旧名：按线上字节截断（`maxBytes` 现在指 JSON 编码后的字节）。 */
export const truncateToBytes = truncateToJsonBytes

/**
 * 从**尾部**按线上字节截断（system 自己就超预算时用：约束通常压在末尾）。
 */
export function tailToJsonBytes(text, maxBytes) {
  if (!(maxBytes > 0)) return ''
  if (jsonBytesOf(text) <= maxBytes) return text
  let used = 0
  let begin = text.length
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const char = text[index]
    // 代理对的后半：连同前半一起量。
    const start = index > 0 && char >= '\udc00' && char <= '\udfff' ? index - 1 : index
    const piece = text.slice(start, index + 1)
    const size = jsonCharBytes(piece)
    if (used + size > maxBytes) break
    used += size
    begin = start
    index = start
  }
  return text.slice(begin)
}

/**
 * 把 DSH 的 `messages` 压成一条 prompt 文本。
 *
 * 为什么压：`new_prompt` 是"新一轮用户输入"，不是完整对话。DSH 每轮会把
 * 完整历史发过来（它按无状态模型设计），两者的接缝就在这里。
 *
 * 保留角色与工具痕迹——丢掉它们模型就看不懂上下文里的工具结果。但**不**
 * 伪装成多轮结构（那需要复用同一个上游会话，见 `prompt()` 的说明）。
 *
 * **装不下时从最新的往回装**：上游 32 KiB 的硬限在那里，宁可丢掉最早的历史，
 * 也不能整轮发不出去。system 消息优先保留（它是行为约束），但同样受预算约束。
 */
export function messagesToPrompt(messages, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MAX_PROMPT_BYTES
  // 起名请求不是用户在说话：就地作答，别为了一句标题去上游开一个会话。
  const title = detectSessionTitleRequest(messages)
  if (title !== undefined) return title.prompt
  const rendered = []
  for (const message of messages ?? []) {
    // 落在 user 角色上的插入项（技能目录、批处理提示、时间戳、压缩检查点）
    // 是泄漏的主源，而它们混在历史里、量大（实测一次 22 KB + 8 KB），
    // 还会把预算吃光，把用户真正说的那句挤出去。
    if (isInjectedTurnText(message?.content)) continue
    const role = String(message?.role ?? 'user')
    const raw = contentToText(message?.content)
    // harness 的 system 里塞满了工具 schema 和压缩说明，原样转发会让上游
    // 把脚手架当成用户的话（实测：用户只问「你是谁」，模型回「你这条消息
    // 里只有一段工具类型定义」）。用户自己写的那部分要留着。
    const text = role === 'system' || role === 'developer' ? sanitizeSystemText(raw) : raw
    const toolCalls = role === 'assistant' ? openAiToolCallsText(message?.tool_calls) : ''
    let body = text
    if (toolCalls.length > 0) body = body.length > 0 ? `${body}\n${toolCalls}` : toolCalls
    if (body.length === 0) continue
    rendered.push({ role, text: `${rolePrefixOf(role, message)}${body}` })
  }
  const full = rendered.map((entry) => entry.text).join('\n\n')
  // 口径是**线上字节**：这一段最终会进 JSON.stringify，转义后的字节才是上游
  // 读缓冲真正看到的量。
  if (jsonBytesOf(full) <= maxBytes) return full

  // 分隔符是 `'\n\n'` 两个换行：**线上是 4 字节**（每个换行转义成两字节），
  // 不是 2。早前按 2 算，攒满预算时实际拼出来会多出几十字节——正好把
  // 上游的 32 KiB 硬限顶破。
  const SEP = jsonBytesOf('\n\n')
  const noteCost = SEP + jsonBytesOf(PROMPT_TRUNCATION_NOTE)
  const pinned = rendered.filter((entry) => entry.role === 'system' || entry.role === 'developer')
  const rest = rendered.filter((entry) => entry.role !== 'system' && entry.role !== 'developer')

  const pinnedText = pinned.map((entry) => entry.text).join('\n\n')
  const pinnedCost = pinnedText.length === 0 ? 0 : jsonBytesOf(pinnedText) + SEP

  // system 自己就把预算吃光：只能截它，但保后半段（约束通常写在末尾，而且
  // 认人设的段落反而在开头——这里选择留尾，因为越靠后越接近当前指令）。
  if (pinnedCost + noteCost >= maxBytes) {
    const room = Math.max(0, maxBytes - noteCost)
    const tail = tailToJsonBytes(pinnedText, room)
    return `${PROMPT_TRUNCATION_NOTE}\n\n${tail}`
  }

  const kept = []
  // `used` 始终等于"目前攒下的文本 + 它们之间的 \n\n 分隔符"的线上字节数，
  // 这样每加一条前都能精确判断还装不装得下——早前把这笔账算漏了 3 字节的
  // 省略号，结果渲染出来比预算多一点点，上游照样 1009。
  let used = pinnedCost + noteCost
  for (let index = rest.length - 1; index >= 0; index -= 1) {
    const entry = rest[index]
    const cost = jsonBytesOf(entry.text) + SEP
    if (used + cost <= maxBytes) {
      kept.push(entry.text)
      used += cost
      continue
    }
    // 装不下的更老一条：整条丢弃（连同它更早的所有），**不要**把它截一半留下。
    // 早前对谁都截一半，结果为了保住旧消息的开头，把最新那条的话挤掉了一半。
    if (index !== rest.length - 1) break
    // 最新的一条单独就装不下（典型：一个巨大的工具输出）：截断它，
    // 保**头 60% + 尾 40%**。开头交代这是什么，结尾往往才是结论或诉求。
    const ellipsis = '…'
    const ellipsisBytes = jsonBytesOf(ellipsis)
    const room = maxBytes - used - SEP - ellipsisBytes
    if (room > 128) {
      const headRoom = Math.floor(room * 0.6)
      const tailRoom = room - headRoom
      const clipped = `${truncateToJsonBytes(entry.text, headRoom)}${ellipsis}${tailToJsonBytes(entry.text, tailRoom)}`
      kept.push(clipped)
      used += jsonBytesOf(clipped) + SEP
    }
    break
  }
  kept.reverse()

  const head = pinnedText.length === 0 ? [] : [pinnedText]
  return [...head, PROMPT_TRUNCATION_NOTE, ...kept].join('\n\n')
}

/** 把一个 content 数组/字符串折成纯文本。 */
export function contentToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') out.push(block.text)
        break
      case 'tool-call':
      case 'tool_use':
        out.push(`[tool call ${block.name ?? block.toolName ?? ''}] ${stringify(block.arguments ?? block.input ?? {})}`)
        break
      case 'tool-result':
      case 'tool_result':
        out.push(`[tool result] ${contentToText(block.content) || stringify(block.result ?? {})}`)
        break
      case 'image':
      case 'file':
        // 不进入文本 prompt：模型能力未知，DSH 已在不支持图片的模型上降级。
        // 但显式留标记，免得模型对"这里原本有张图"一无所知。
        out.push(`[${block.type} omitted: ${block.mediaType ?? block.mimeType ?? 'unknown'}]`)
        break
      default:
        break
    }
  }
  return out.join('\n')
}

function stringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** 上游/协议层错误。`code` 是稳定分类。 */
export class AcpError extends Error {
  constructor(message, code = 'ACP_ERROR', data) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    if (data !== undefined) this.data = data
  }
}

/**
 * 等一个 promise，但可被 `signal` 提前打断。
 *
 * 排队等锁时不能让取消一直挂在后面：前一轮可能跑十分钟，用户已经按了
 * 停止，请求却还占着连接与资源。abort 时直接以 ABORTED 拒绝。
 */
function awaitAbortable(promise, signal) {
  if (signal === undefined || signal === null) return promise
  if (signal.aborted) return Promise.reject(new AcpError('aborted', 'ABORTED'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(new AcpError('aborted', 'ABORTED'))
    }
    const cleanup = () => {
      if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
    }
    if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { cleanup(); resolve(value) },
      (error) => { cleanup(); reject(error) },
    )
  })
}

/**
 * 千问办公上游客户端。
 *
 * @param {object} options
 * @param {() => (object | undefined)} options.resolveCredential
 *   每次建连时调用（不缓存），返回带 `token` 的凭证对象。用户重新登录后
 *   无需重启。
 * @param {(message: string, error?: unknown) => void} [options.log]
 * @param {string} [options.wsUrl] 覆盖通道地址（诊断/测试用）
 * @param {string} [options.restOrigin] 覆盖 REST 站点（诊断/测试用）
 * @param {typeof WsClient} [options.WebSocketImpl]
 */
export class QwenWorkAcpClient extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.log = options.log ?? (() => {})
    this.restOrigin = options.restOrigin ?? QWENWORK_ORIGIN
    this.wsUrl = options.wsUrl ?? wsUrlFor(this.restOrigin)
    this.WebSocketImpl = options.WebSocketImpl ?? WsClient

    this.socket = undefined
    /** 已 join 的会话，按 sessionId 索引。 */
    this.sessions = new Map()
    /** 未完成的 JSON-RPC 请求，按 id 索引。 */
    this.pending = new Map()
    this.nextId = 1
    this.connectInflight = undefined
    this.closed = false
    /**
     * 建会话的串行链。
     *
     * 上游对"同一用户同时只允许一次 session start"是硬约束：并发建会话时
     * 后来的直接 409 `CONCURRENT_OPERATION`。实测三个 prompt 并发 → 一个
     * 成功、两个在 0.4–0.7 秒内 409。DSH 侧可能同时有多个请求在飞（用户
     * 连发、或者桥在做 selftest），所以在**本进程内**把它们排成队，而不是
     * 指望上游放宽。
     *
     * 只串行"建会话"这一步：建完之后 join/prompt 是各自会话上的独立事件，
     * 再串行会让并发对话退化成串行。
     */
    this.sessionStartChain = Promise.resolve()
    /**
     * 整轮对话的串行链。
     *
     * 上游是**按用户单轮**的模型：同一条 WebSocket 上并发跑两个会话，第二个
     * `join`/`new_prompt` 会把连接搞死（实测三个并发 → 两个 STREAM_CLOSED、
     * 一个成功）。这不是"我们没排队"的问题，而是上游根本不支持同一用户
     * 并行两轮对话。所以在客户端把它们排成队：后来的请求等前一轮结束。
     *
     * 排队发生在**整轮**上而不是只排队建会话——只排建会话时，两个会话仍会
     * 同时处于 running，上游照样关连接。
     */
    this.turnChain = Promise.resolve()
    /** 409 退避的基准间隔；测试注入 1ms 免得真等十秒。 */
    this.sessionBusyBackoffMs = options.sessionBusyBackoffMs ?? SESSION_BUSY_BACKOFF_MS
  }

  /**
   * 在"一整轮对话"上加锁。
   *
   * 返回 release 函数；调用方必须放在 `finally` 里。用 promise 链而不是布尔
   * 锁：链天然按调用顺序排队，且前一段失败不影响后面的。
   */
  async acquireTurnSlot(signal) {
    const previous = this.turnChain
    let release
    this.turnChain = new Promise((resolve) => { release = resolve })
    try {
      await awaitAbortable(previous.catch(() => {}), signal)
    } catch (error) {
      // 排队期间被取消：释放自己抢占的链尾，让后面的等待者继续。
      release()
      throw error instanceof AcpError ? error : new AcpError('aborted', 'ABORTED')
    }
    if (signal?.aborted) {
      release()
      throw new AcpError('aborted', 'ABORTED')
    }
    return release
  }

  /**
   * 在"建会话"这一个动作上加锁。
   *
   * 用 promise 链而不是布尔锁：链天然按调用顺序排队，且每段失败都不影响
   * 后面的（`finally` 里只推进链条，不吞异常）。
   */
  async withSessionStartSlot(signal, run) {
    const previous = this.sessionStartChain
    let release
    this.sessionStartChain = new Promise((resolve) => { release = resolve })
    try {
      try {
        await awaitAbortable(previous.catch(() => {}), signal)
      } catch (error) {
        throw error instanceof AcpError ? error : new AcpError('aborted', 'ABORTED')
      }
      if (signal?.aborted) throw new AcpError('aborted', 'ABORTED')
      return await run()
    } finally {
      release()
    }
  }

  /** 认证头。实测上游要 Bearer，不是 Cookie。 */
  authorization() {
    const credential = this.options.resolveCredential()
    if (credential === undefined || credential === null) {
      throw new AcpError(
        'qwenwork: not signed in — no desktop credential was found. '
        + 'Sign in once through the QwenWork desktop app (or paste a token in this plugin\'s settings).',
        'MISSING_CREDENTIAL',
      )
    }
    const token = credential.token
    if (typeof token !== 'string' || token.length === 0) {
      throw new AcpError('qwenwork: the local credential holds no token', 'MISSING_CREDENTIAL')
    }
    return `Bearer ${token}`
  }

  /** 确保连接可用。并发调用共享同一次握手。 */
  async ensureConnected(signal) {
    if (this.closed) throw new AcpError('client is closed', 'CLIENT_CLOSED')
    if (this.socket !== undefined && this.socket.isOpen) return this.socket
    if (this.connectInflight !== undefined) return this.connectInflight
    this.connectInflight = this.connectOnce(signal).finally(() => {
      this.connectInflight = undefined
    })
    return this.connectInflight
  }

  async connectOnce(signal) {
    const authorization = this.authorization()
    const socket = new this.WebSocketImpl(this.wsUrl, {
      headers: {
        Authorization: authorization,
        Origin: this.restOrigin,
        'User-Agent': userAgent(),
        'Cache-Control': 'no-cache',
      },
      handshakeTimeoutMs: 20000,
      pingIntervalMs: 25000,
      pongTimeoutMs: 90000,
      perMessageDeflate: false,
    })
    this.socket = socket
    this.wireSocket(socket)
    await socket.connect()
    if (signal?.aborted) {
      socket.terminate()
      throw new AcpError('aborted', 'ABORTED')
    }
    // 实测：连上后服务器先给 pong（如果发过 ping）。这里主动 ping 一次，
    // 用它当作"链路真的活了"的确认——比只看 TCP 握手可靠。
    await this.ping().catch((error) => this.log('qwenwork: initial ping failed', error))
    return socket
  }

  wireSocket(socket) {
    socket.on('message', (text) => this.onWireMessage(text))
    socket.on('error', (error) => {
      this.log('qwenwork: websocket error', error)
      this.failAllPending(error)
      // `error` 没有监听器时 Node 会抛；本客户端常驻后台，连接被重置是常态。
      if (this.listenerCount('error') > 0) this.emit('error', error)
    })
    socket.on('close', (code, reason) => {
      for (const [sessionId] of this.sessions) this.emit('session-closed', sessionId)
      this.sessions.clear()
      this.failAllPending(new AcpError(`websocket closed (${code}) ${reason}`, 'STREAM_CLOSED'))
      if (this.socket === socket) this.socket = undefined
      this.emit('closed', code, reason)
    })
  }

  /**
   * 解一层信封，再按 content/method 分流。
   *
   * 三种入站形状（全部实测到）：
   *   - 对请求的响应：`{type:'control', payload:{jsonrpc, id, result|error}}`
   *   - 控制通知：    `{type:'control', payload:{jsonrpc, method, params}}`
   *   - 数据通知：    `{type:'data', seq, payload:{jsonrpc, method, params}}`
   */
  onWireMessage(text) {
    let envelope
    try {
      envelope = JSON.parse(text)
    } catch (error) {
      this.log('qwenwork: non-JSON frame ignored', error)
      return
    }
    if (envelope === null || typeof envelope !== 'object') return
    const type = envelope.type
    const payload = envelope.payload
    if (payload === null || typeof payload !== 'object') return

    // 响应：带 id 且带 result/error。
    if (payload.id !== undefined && ('result' in payload || 'error' in payload)) {
      const waiter = this.pending.get(payload.id)
      if (waiter === undefined) return
      this.pending.delete(payload.id)
      if (payload.error !== undefined && payload.error !== null) {
        waiter.reject(new AcpError(
          String(payload.error.message ?? 'upstream error'),
          String(payload.error.code ?? 'UPSTREAM_ERROR'),
          payload.error.data,
        ))
        return
      }
      waiter.resolve(payload.result)
      return
    }

    // 通知。
    if (typeof payload.method === 'string') {
      const method = payload.method
      const params = payload.params ?? {}
      if (method === 'session/update') {
        const sessionId = params.sessionId
        const update = params.update
        if (typeof sessionId === 'string' && update !== null && typeof update === 'object') {
          if (update.sessionUpdate === 'question_request' && update.async === true) {
            this.emitQuestion({
              sessionId,
              kind: 'question',
              async: true,
              requestId: undefined,
              toolCallId: update.toolCallId,
              questions: update.questions,
              options: [],
              title: undefined,
            })
            return
          }
          this.emit('update', sessionId, update)
        }
        return
      }
      if (method === 'session/request_permission' && payload.id !== undefined) {
        const requestKind = params?._meta?.requestKind
        if (requestKind === 'question' || requestKind === 'hitl') {
          const toolCall = params?.toolCall !== null && typeof params?.toolCall === 'object' ? params.toolCall : {}
          this.emitQuestion({
            sessionId: params?.sessionId,
            kind: requestKind,
            async: false,
            requestId: payload.id,
            toolCallId: toolCall.toolCallId,
            questions: toolCall?.rawInput?.questions,
            options: params?.options,
            title: typeof toolCall.title === 'string' ? toolCall.title : undefined,
          })
          return
        }
      }
      this.emit('control', method, params, type)
      // 上游发来的**请求**（带 id 但没有 result/error）：必须回一个响应，
      // 否则上游会一直等，表现为挂起而不是报错。
      if (payload.id !== undefined) this.answerServerRequest(payload)
      return
    }

    if (payload.id !== undefined) this.answerServerRequest(payload)
  }

  /**
   * 发出一个需要用户回答的交互（问题选项或 HITL 确认），并给出一把
   * 应答钥匙 `respond(decision)`。
   *
   * 决策形状：
   *   - `{ cancel: true }` → 取消（不回答）
   *   - `{ answers: [{ questionId, values }] }` → question 类回答
   *   - `{ optionId }` → hitl 类选项回答
   */
  emitQuestion(details) {
    let answered = false
    const respond = (decision = {}) => {
      if (answered) return Promise.resolve()
      answered = true
      return Promise.resolve(this.respondQuestion(details, decision))
    }
    this.emit('question', {
      type: 'question',
      sessionId: details.sessionId,
      kind: details.kind,
      async: details.async === true,
      requestId: details.requestId,
      toolCallId: details.toolCallId,
      questions: Array.isArray(details.questions) ? details.questions : [],
      options: Array.isArray(details.options) ? details.options : [],
      title: details.title,
      respond,
    })
  }

  /** 把用户决策写回上游：同步交互回 JSON-RPC result，异步问卷发控制请求。 */
  respondQuestion(details, decision) {
    const cancelled = decision?.cancel === true || decision === 'cancel'
    if (details.async === true) {
      const selected = !cancelled && Array.isArray(decision?.answers)
      const answers = selected
        ? (decision.answers !== null && typeof decision.answers === 'object' && !Array.isArray(decision.answers)
            ? decision.answers
            : questionAnswersRecord(details.questions, decision.answers))
        : {}
      const params = selected
        ? {
            sessionId: details.sessionId,
            toolCallId: details.toolCallId,
            outcome: 'selected',
            optionId: 'allow',
            updatedInput: { questions: details.questions, answers },
          }
        : {
            sessionId: details.sessionId,
            toolCallId: details.toolCallId,
            outcome: 'cancelled',
            optionId: 'allow',
            updatedInput: { questions: [], answers: {} },
          }
      return this.request(CONTROL.QUESTION_RESPONSE, params, undefined, QUESTION_RESPONSE_TIMEOUT_MS).then((ack) => {
        if (ack?.accepted !== true) {
          throw new AcpError(String(ack?.error ?? 'question_response rejected by upstream'), 'QUESTION_REJECTED')
        }
        return ack
      })
    }

    const socket = this.socket
    if (socket === undefined || !socket.isOpen) {
      throw new AcpError('qwenwork: the socket closed before the question was answered', 'STREAM_CLOSED')
    }
    let result
    if (cancelled) {
      result = { outcome: { outcome: 'cancelled' } }
    } else if (details.kind === 'hitl') {
      result = { outcome: { outcome: 'selected', optionId: String(decision?.optionId ?? '') } }
    } else {
      result = {
        outcome: { outcome: 'selected', optionId: 'submit' },
        _meta: { answers: Array.isArray(decision?.answers) ? decision.answers : [] },
      }
    }
    socket.sendText(JSON.stringify({
      type: ENVELOPE.CONTROL,
      payload: { jsonrpc: '2.0', id: details.requestId, result },
    }))
  }

  /**
   * 回应上游发起的请求。
   *
   * 上游会问 `session/request_permission`（工具执行权限）。本插件把工具
   * **全部在本地执行**，上游不该拿到任何工具，也就永远不会合法地请求权限；
   * 真收到就拒绝——同意等于让上游在本插件不知情时驱动本地工具，那是错的
   * 授权方向。
   */
  answerServerRequest(payload) {
    const socket = this.socket
    if (socket === undefined || !socket.isOpen) return
    socket.sendText(JSON.stringify({
      type: ENVELOPE.CONTROL,
      payload: {
        jsonrpc: '2.0',
        id: payload.id,
        result: { outcome: 'rejected', reason: 'tools are executed locally by the host; no permission is granted' },
      },
    }))
  }

  failAllPending(error) {
    for (const [, waiter] of this.pending) waiter.reject(error)
    this.pending.clear()
  }

  /**
   * 发一个带 id 的控制请求并等响应。
   *
   * `signal` 只控制**等待**，不发 cancel：调用方超时后自己决定是否取消，
   * 因为"等太久了"与"不要这个结果了"是两回事。
   */
  async request(method, params, signal, timeoutMs = SESSION_TIMEOUT_MS) {
    const socket = await this.ensureConnected(signal)
    const id = this.nextId++
    const frame = controlEnvelope(method, params, id)
    return new Promise((resolve, reject) => {
      let timer
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(new AcpError('aborted', 'ABORTED'))
      }
      if (signal?.aborted) {
        reject(new AcpError('aborted', 'ABORTED'))
        return
      }
      timer = setTimeout(() => {
        cleanup()
        reject(new AcpError(`qwenwork: "${method}" timed out after ${timeoutMs} ms`, 'TIMEOUT'))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: (result) => {
          cleanup()
          resolve(result)
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
      })
      try {
        socket.sendText(JSON.stringify(frame))
      } catch (error) {
        cleanup()
        reject(error instanceof Error ? error : new AcpError(String(error), 'SEND_FAILED'))
      }
    })
  }

  /**
   * 拉上游**真正接受**的模型清单。
   *
   * 上游没有"列出模型"的端点（八个候选路径全 404），但建会话接口会把
   * 合法清单塞进**错误**里：传一个非法 `mode` 返回
   *
   *   422 {"code":"MODE_UNAVAILABLE","detail":{"allowed":["flash","pro",…]}}
   *
   * 这个探测不产生残留会话（实测前后会话数不变），而且和真正建会话走同一
   * 把锁，不会跟正常请求抢 session start 配额。
   */
  async fetchModeCatalog(signal) {
    const authorization = this.authorization()
    const response = await this.withSessionStartSlot(signal, () => fetch(new URL(QWENWORK_SESSIONS_PATH, this.restOrigin), {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: this.restOrigin,
        Referer: `${this.restOrigin}/`,
        'User-Agent': userAgent(),
      },
      body: JSON.stringify({ mode: CATALOG_PROBE_MODE }),
      signal,
    }))
    const text = await response.text().catch(() => '')
    const allowed = modesFromProbeBody(text)
    if (allowed.length > 0) return allowed
    throw new AcpError(
      `qwenwork: could not read the model catalog (HTTP ${response.status})${text.length === 0 ? '' : `: ${text.slice(0, 200)}`}`,
      'CATALOG_UNAVAILABLE',
    )
  }

  /** 发一个**不带 id** 的通知（不等响应）。 */
  async notify(method, params) {
    const socket = await this.ensureConnected()
    socket.sendText(JSON.stringify(controlEnvelope(method, params)))
  }

  /** 心跳。实测 `ping` → `pong`。 */
  async ping() {
    // 不用 `request()`：`pong` 是不带 id 的通知，没有响应可等。
    const socket = await this.ensureConnected()
    socket.sendText(JSON.stringify(controlEnvelope(CONTROL.PING)))
  }

  /**
   * 用 REST 建一个会话。
   *
   * 实测：`POST /api/chat-sessions` 带 Bearer 返回 201，body 里 `id` 是
   * 会话 id。WS 侧的 `join` 用的就是它。
   *
   * `_meta` 里那个 `{"mode":"flash"}` 是上游自己写的（`extra_data.mode`），
   * 不传也可以——所以这里只发一个最小 body，不猜上游的内部字段。
   */
  async createSession(signal, mode) {
    const authorization = this.authorization()
    // `mode` 是**模型选择器**：上游把模型档位放在会话的 `extra_data.mode` 上，
    // 建会话时传什么就是什么（实测 `{"mode":"glm-5.3-flash"}` → 201 且
    // `extra_data.mode` 原样回写；不传则上游塞默认 `flash`）。
    //
    // 同一个用户同时只能有**一次** session start（并发会 409
    // `CONCURRENT_OPERATION: Already handling session start request for this user`），
    // 所以建会话这一段在本进程内串行化，见 `withSessionStartSlot`。
    const requestBody = typeof mode === 'string' && mode.length > 0 ? { mode } : {}
    const post = () => this.withSessionStartSlot(signal, () => fetch(new URL(QWENWORK_SESSIONS_PATH, this.restOrigin), {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: this.restOrigin,
        Referer: `${this.restOrigin}/`,
        'User-Agent': userAgent(),
      },
      body: JSON.stringify(requestBody),
      signal,
    }))

    /**
     * 409 要**退避重试**，不能当失败。
     *
     * 实测：本进程内串行化只挡住了自己发的请求，但上游那把锁是**按用户**
     * 的，且不只在"建会话"时持有——真机测下来一次正常对话开始后的头几秒
     * 里，另一个建会话请求仍然 409，直到约 4 秒后才放行。所以外部还有
     * 别的持有者（另一个 DSH 窗口、桌面端本体、上一次请求的收尾）。
     *
     * 退避总时长控制在十几秒内：上游一轮对话本身就要 13–16 秒，用户感知
     * 到的是"排队"，而不是卡死。
     */
    let response = await post()
    let text = response.ok ? '' : await response.text().catch(() => '')
    for (let attempt = 0; response.status === 409 && attempt < SESSION_BUSY_RETRIES; attempt += 1) {
      if (signal?.aborted) throw new AcpError('aborted', 'ABORTED')
      await sleep(this.sessionBusyBackoffMs * (attempt + 1), signal)
      response = await post()
      text = response.ok ? '' : await response.text().catch(() => '')
    }
    if (!response.ok) {
      const credentialProblem = response.status === 401 || response.status === 403
      // 409 = 同一用户已有一个 session start 在飞。重试过仍失败才报出来，
      // 单独给个 code 让上层能区分"忙"与"配置错"。
      const code = credentialProblem
        ? 'MISSING_CREDENTIAL'
        : (response.status === 409 ? 'SESSION_BUSY' : 'SESSION_CREATE_FAILED')
      throw new AcpError(
        `qwenwork: could not create a chat session (HTTP ${response.status})${text.length === 0 ? '' : `: ${text.slice(0, 200)}`}`,
        code,
      )
    }
    const payload = await response.json().catch(() => undefined)
    const sessionId = payload?.id ?? payload?.sessionId ?? payload?.data?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new AcpError('qwenwork: the session endpoint returned no id', 'BAD_UPSTREAM_RESPONSE')
    }
    return sessionId
  }

  /**
   * join 一个会话并等 `join_ack`。
   *
   * 实测：`join_ack` 是**通知**（`params.accepted`），不是对某个 id 的响应，
   * 所以不能走 `request()`，要等事件。
   */
  async joinSession(sessionId, signal, timeoutMs = SESSION_TIMEOUT_MS) {
    const socket = await this.ensureConnected(signal)
    return new Promise((resolve, reject) => {
      const onControl = (method, params) => {
        if (method !== CONTROL.JOIN_ACK) return
        if (params?.sessionId !== sessionId) return
        cleanup()
        if (params.accepted === true) resolve(params)
        else reject(new AcpError('qwenwork: the upstream refused to join the session', 'JOIN_REJECTED', params))
      }
      const onClose = () => {
        cleanup()
        reject(new AcpError('qwenwork: the socket closed while joining', 'STREAM_CLOSED'))
      }
      let timer
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        this.off('control', onControl)
        this.off('closed', onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(new AcpError('aborted', 'ABORTED'))
      }
      timer = setTimeout(() => {
        cleanup()
        reject(new AcpError(`qwenwork: join timed out after ${timeoutMs} ms`, 'TIMEOUT'))
      }, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', onAbort, { once: true })
      this.on('control', onControl)
      this.on('closed', onClose)
      socket.sendText(JSON.stringify(controlEnvelope(CONTROL.JOIN, { sessionId }, this.nextId++)))
    })
  }

  /**
   * 一轮对话。
   *
   * 产出归一化事件：
   *   `{ type: 'text', text }` / `{ type: 'reasoning', text }`
   *   `{ type: 'usage', usage }` / `{ type: 'done', stopReason, sessionId }`
   *
   * ## 结束条件
   *
   * 实测：`new_prompt` 的响应立刻回来（`{promptId, turnId}`），**正文靠
   * `session/update` 推送**，本轮真正结束的标志是 `session_status: idle`。
   * 所以这里等 idle，而不是等那个响应——等响应会立刻结束，什么也收不到。
   *
   * ## 每条请求一个新会话
   *
   * 复用会话会把上一轮的完整历史再跑一遍（上游会话是有状态的 agent 会话），
   * 等于重复计费。DSH 自己就是"每轮发完整 messages"，压成一条 prompt 才是
   * 正确的接缝。
   */
  async *prompt(text, options = {}) {
    const { signal } = options
    // 整轮串行：上游按用户只支持一次对话在飞，并发会让连接被关掉。
    const release = await this.acquireTurnSlot(signal)
    try {
      yield* this.runTurn(text, options)
    } finally {
      release()
    }
  }

  /**
   * 真正跑一轮：建会话 → join → new_prompt → 消费增量。
   *
   * 单独拆出来是为了让 `prompt` 只负责排队。**不要**直接调它——绕过了
   * 整轮锁，并发时会和别的轮次抢同一条连接。
   */
  async *runTurn(text, options = {}) {
    const { signal, mode } = options
    const sessionId = await this.createSession(signal, mode)
    const queue = createUpdateQueue(this, sessionId)

    /**
     * 本轮的结束判据（三种，全部来自实测）。
     *
     * 实测的时间线是：
     *
     *   join            -> join_ack
     *   new_prompt      -> result{promptId,turnId}     只是"接受了"
     *                   -> session_status: idle          **上一轮遗留，必须忽略**
     *                   -> session_status: running       本轮真的开始
     *                   -> session/update: agent_thought_chunk
     *                   -> session/update: agent_message_chunk
     *                   -> session_status: idle           **本轮结束**
     *
     * 所以判据是"本轮出现过 running 或正文增量之后的 idle"。
     * 只看 idle 会把那条遗留的当作结束，表现为"成功但正文为空"——这是
     * 本文件历史上真实发生过的 bug。
     *
     * 另外两条结束路径：
     *   - 断线：置 closedEarly，必须报错而不是假装成功；
     *   - 超时：IDLE_TIMEOUT_MS 兜底，防止上游干脆不发收尾。
     */
    let progress = false
    /**
     * "本轮跑过之后"的那条 idle 是否已经到达。
     *
     * 单独记一个标志，是因为它有**两种到达时机**：可能在 `new_prompt` 的
     * 响应落定之前就冲进来（短回复），也可能在之后。前者若不记下来，响应
     * 落定后的补判会以为"还没收尾"，然后等满 IDLE_TIMEOUT——而真正的收尾
     * 早就过去了。
     */
    let idleAfterProgress = false
    let closedEarly = false
    let finished = false
    let timedOut = false

    const finish = () => {
      if (finished) return
      finished = true
      queue.end()
    }

    /**
     * 空闲超时：**每次有活动就重置**。
     *
     * 早先这里是一个只在进入循环前 arm 一次的固定截止时间，结果任何持续
     * 超过 IDLE_TIMEOUT_MS 的长回复都会在中途被无声截断，还照样报
     * `end_turn`——用户拿到的是残缺答案，却看不出哪里不对。真正的语义是
     * "上游多久没动静才算卡死"，所以有增量/状态变化就重新计时；到点时
     * 由 `timedOut` 让调用方收到明确的 TIMEOUT 错误，而不是假装成功。
     */
    let idleTimer
    const armIdleTimer = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        timedOut = true
        finish()
      }, IDLE_TIMEOUT_MS)
      idleTimer.unref?.()
    }

    /**
     * 活动证据不要求收到过 `new_prompt` 的响应。
     *
     * 实测里短回复的时间线是 `running` → 正文 → `idle` → **响应**，
     * 即响应反而是最后到的那一个。若把响应当作记录活动的前提，这三条
     * 证据会全被丢掉，然后真正的收尾 idle 因为"没见过活动"被忽略，
     * 本轮到空闲超时才结束——表现为"卡住"。
     *
     * 唯一的噪声是**遗留 idle**，它由"必须见过活动"这条挡掉。
     */
    const onControl = (method, params) => {
      if (method !== CONTROL.SESSION_STATUS) return
      if (params?.sessionId !== sessionId) return
      if (params.sessionStatus === SESSION_STATUS.RUNNING) {
        progress = true
        armIdleTimer()
        return
      }
      if (params.sessionStatus !== SESSION_STATUS.IDLE) return
      // 只有"本轮确实跑过"之后的 idle 才是收尾。
      if (progress) {
        idleAfterProgress = true
        finish()
      }
    }
    const onUpdate = (id, update) => {
      if (id !== sessionId) return
      const kind = update?.sessionUpdate
      if (kind !== SESSION_UPDATE_KINDS.AGENT_MESSAGE && kind !== SESSION_UPDATE_KINDS.AGENT_THOUGHT) return
      // 只记"本轮真的产出过内容"，**不**在这里结束：增量可以有很多条，
      // 在第一条就 finish 会把回复截断成第一个字。
      progress = true
      armIdleTimer()
    }
    const onClosed = () => {
      // 先置标志再关队列：queue.end() 会同步唤醒等待者。
      closedEarly = true
      finish()
    }

    this.on('control', onControl)
    this.on('update', onUpdate)
    this.on('closed', onClosed)
    armIdleTimer()

    let failure
    try {
      await this.joinSession(sessionId, signal)

      /**
       * 请求与消费**并发**，不能先 await 再读队列。
       *
       * 先 await 的写法会让整条流退化成"等响应落定后一次性吐出"——在长
       * 回复上表现为界面上几分钟没有任何输出，然后突然全文出现。而
       * `session/prompt` 的响应本来就要等到整轮结束才回来，正文是靠
       * `session/update` 在它**之前**陆续推来的。
       *
       * 所以：把请求的落定值接进一个 promise（不阻塞生成器），同时开始
       * 消费队列。队列的结束由 onControl/onUpdate/onClosed/超时驱动。
       */
      /**
       * 发之前把体积压到上游上限以内。
       *
       * 桥已经按预算拼过 prompt 了，这里是第二道网：任何绕过桥的调用方
       * （doctor、测试、以后新增的入口）也不该把 1009 变成用户的问题。
       * 省略的字节数写进 trace，方便事后判断"是不是又撞上限了"。
       */
      const fitted = fitPromptForUpstream(sessionId, text)
      if (fitted.omittedBytes > 0) {
        this.options.log?.(`prompt 超上游上限，已省略 ${fitted.omittedBytes} 字节（上限 ${UPSTREAM_MESSAGE_LIMIT_BYTES} 字节/条）`)
      }

      const settled = this.request(
        CONTROL.NEW_PROMPT,
        promptParams(sessionId, fitted.text),
        signal,
        PROMPT_TIMEOUT_MS,
      ).then(
        () => {
          if (idleAfterProgress) finish()
          return { ok: true }
        },
        (error) => {
          finish()
          return { ok: false, error }
        },
      )

      try {
        for await (const event of queue.iterate()) yield event
      } finally {
        clearTimeout(idleTimer)
      }

      if (timedOut) {
        // new_prompt 的响应可能还在路上；别让一个被放弃的轮次挂住生成器。
        settled.catch(() => {})
        throw new AcpError(
          `qwenwork: no upstream activity for ${IDLE_TIMEOUT_MS} ms; the turn was abandoned`,
          'TIMEOUT',
        )
      }
      const outcome = await settled
      if (!outcome.ok) {
        throw outcome.error instanceof Error
          ? outcome.error
          : new AcpError(String(outcome.error), 'PROMPT_REJECTED')
      }
    } catch (error) {
      failure = error
      finish()
    } finally {
      clearTimeout(idleTimer)
      this.off('control', onControl)
      this.off('update', onUpdate)
      this.off('closed', onClosed)
      await this.leaveSession(sessionId).catch(() => {})
    }

    if (failure !== undefined) throw failure
    if (closedEarly) {
      // 断线不能假装成功：调用方需要知道这一轮没跑完。
      throw new AcpError('qwenwork: the connection closed before the turn finished', 'STREAM_CLOSED')
    }
    yield { type: 'done', sessionId, stopReason: 'end_turn' }
  }

  /** 退出会话。失败不抛：会话是服务端资源，超时会自己回收。 */
  async leaveSession(sessionId) {
    if (!this.sessions.has(sessionId)) {
      // 即使没在 sessions 表里也发一次：服务端可能记着。
      try {
        await this.notify(CONTROL.LEAVE, { sessionId })
      } catch {
        // 连接已断，忽略。
      }
      return
    }
    this.sessions.delete(sessionId)
    try {
      await this.notify(CONTROL.LEAVE, { sessionId })
    } catch (error) {
      this.log('qwenwork: leave failed (the upstream reaps it eventually)', error)
    }
  }

  /** 只读身份探测。实测：Bearer → 200，body 含 `user_id`/`username`。 */
  async verifyCredential(credential, signal) {
    const target = new URL(QWENWORK_IDENTITY_PATH, this.restOrigin)
    const response = await fetch(target, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.token}`,
        Origin: this.restOrigin,
        Referer: `${this.restOrigin}/`,
        'User-Agent': userAgent(),
      },
      signal,
    })
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: response.status, reason: 'the upstream rejected the token' }
    }
    if (!response.ok) {
      return { ok: false, status: response.status, reason: `unexpected status ${response.status}` }
    }
    const body = await response.json().catch(() => undefined)
    return {
      ok: true,
      status: response.status,
      identity: {
        userId: body?.user_id ?? body?.userId ?? body?.id,
        displayName: body?.username ?? body?.name,
        email: body?.email,
        phone: body?.phone,
      },
    }
  }

  close() {
    this.closed = true
    this.failAllPending(new AcpError('client closed', 'CLIENT_CLOSED'))
    const socket = this.socket
    this.socket = undefined
    if (socket !== undefined) {
      try {
        socket.close(1000, 'client shutdown')
      } catch {
        socket.terminate()
      }
    }
  }
}

/**
 * 把一个"推送"变成"拉取"的队列。
 *
 * 上游的 `session/update` 是事件，而调用方要 `for await`。直接由事件驱动
 * 生成器会丢事件：从"发出 prompt"到"调用方开始迭代"之间有空窗。所以这里
 * 有显式缓冲。
 */
function createUpdateQueue(client, sessionId) {
  const buffered = []
  let waiter
  let finished = false

  const pump = () => {
    if (waiter === undefined) return
    const next = buffered.shift()
    if (next !== undefined) {
      const resolve = waiter
      waiter = undefined
      resolve({ value: next, done: false })
      return
    }
    if (finished) {
      const resolve = waiter
      waiter = undefined
      resolve({ value: undefined, done: true })
    }
  }

  const onUpdate = (id, update) => {
    if (id !== sessionId) return
    const event = normalizeUpdate(update)
    if (event === undefined) return
    buffered.push(event)
    pump()
  }
  client.on('update', onUpdate)

  return {
    end() {
      client.off('update', onUpdate)
      finished = true
      pump()
    },
    /**
     * 按到达顺序吐事件，**永不**抛异常。
     *
     * 错误不进这条通道：`prompt()` 在拿到请求的落定值后自己 throw，让错误
     * 只有一个来源。若这里也 throw，调用方会看到两个错误，而栈上那个
     * 往往不是真正的原因。
     */
    async *iterate() {
      for (;;) {
        const next = buffered.shift()
        if (next !== undefined) {
          yield next
          continue
        }
        if (finished) return
        const result = await new Promise((resolve) => {
          waiter = resolve
        })
        if (result.done === true) return
        yield result.value
      }
    },
  }
}

/** 轮询等到 `predicate()` 为真，或 aborted。 */
function waitFor(predicate, signal, intervalMs = 50) {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (signal?.aborted) {
        clearInterval(timer)
        resolve(undefined)
        return
      }
      if (predicate()) {
        clearInterval(timer)
        resolve(undefined)
      }
    }, intervalMs)
    timer.unref?.()
    signal?.addEventListener('abort', () => clearInterval(timer), { once: true })
  })
}

/**
 * 把一个 `session/update` 归一化。
 *
 * 返回 `undefined` 表示"与文本生成无关，丢掉"。丢掉而不是透传：桥的出口是
 * OpenAI 兼容流，非文本事件没有合法的表达形式，硬塞会让下游解析失败。
 */
export function normalizeUpdate(update) {
  if (update === null || typeof update !== 'object') return undefined
  const kind = update.sessionUpdate
  switch (kind) {
    case SESSION_UPDATE_KINDS.AGENT_MESSAGE: {
      const text = textOf(update.content)
      return text.length === 0 ? undefined : { type: 'text', text }
    }
    case SESSION_UPDATE_KINDS.AGENT_THOUGHT: {
      const text = textOf(update.content)
      return text.length === 0 ? undefined : { type: 'reasoning', text }
    }
    case SESSION_UPDATE_KINDS.USAGE: {
      const usage = usageOf(update)
      return usage === undefined ? undefined : { type: 'usage', usage }
    }
    case SESSION_UPDATE_KINDS.TOOL_CALL:
    case SESSION_UPDATE_KINDS.TOOL_CALL_UPDATE: {
      // 上游在自己的远程沙箱里执行工具，本插件不会（也不能）在本地执行。
      // 这里仍然把工具活动透传到界面，避免用户误以为「模型在写本地文件」
      // 而看不到任何过程（issue #1）。文本形式而不是新的 OpenAI 流事件：
      // 桥的出口是 OpenAI 兼容协议，非文本事件没有合法的表达形式。
      const line = toolUpdateText(update, kind === SESSION_UPDATE_KINDS.TOOL_CALL)
      return line.length === 0 ? undefined : { type: 'text', text: line }
    }
    case SESSION_UPDATE_KINDS.USER_MESSAGE:
      // 上游会回显用户消息；转发会让正文重复。
      return undefined
    default:
      return undefined
  }
}

/**
 * 把一条工具更新压成一行可读文本，供界面展示。
 *
 * 只取标题与状态（不展开 `rawInput` / `rawOutput`）：那些字段可能很大，
 * 也可能包含上游沙箱里的完整文件内容，没有理由塞进对话正文。
 */
function toolUpdateText(update, isCall) {
  const title = typeof update.title === 'string' && update.title.trim().length > 0
    ? update.title.trim()
    : (typeof update.kind === 'string' && update.kind.trim().length > 0
      ? update.kind.trim()
      : (typeof update.toolCallId === 'string' && update.toolCallId.length > 0 ? update.toolCallId : ''))
  const status = typeof update.status === 'string' && update.status.trim().length > 0 ? update.status.trim() : ''
  if (title.length === 0 && status.length === 0) return ''
  const label = isCall ? '调用工具' : '工具状态'
  const detail = [title, status].filter((part) => part.length > 0).join(' · ')
  return `\n[${label}] ${detail}\n`
}

function textOf(content) {
  if (content === null || typeof content !== 'object') return ''
  if (typeof content.text === 'string') return content.text
  if (Array.isArray(content)) return content.map(textOf).join('')
  return ''
}

function usageOf(update) {
  const input = numberOrUndefined(update.inputTokens ?? update.input_tokens ?? update.promptTokens)
  const output = numberOrUndefined(update.outputTokens ?? update.output_tokens ?? update.completionTokens)
  const total = numberOrUndefined(update.totalTokens ?? update.total_tokens)
  if (input === undefined && output === undefined && total === undefined) return undefined
  return {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(total === undefined && input !== undefined && output !== undefined
      ? { totalTokens: input + output }
      : total === undefined ? {} : { totalTokens: total }),
  }
}

function numberOrUndefined(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 默认 WS 地址。 */
export function wsUrlFor(origin = QWENWORK_ORIGIN) {
  const url = new URL(QWENWORK_WS_PATH, origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/** 与桌面客户端一致的 UA。 */
function userAgent() {
  return 'QwenWork/1.0 (dsh-connect-qwenwork)'
}

export const internal = Object.freeze({
  createUpdateQueue,
  textOf,
  usageOf,
  userAgent,
  waitFor,
  randomUUID,
})
