/**
 * 回环 HTTP 桥：OpenAI 兼容  ⇄  千问办公 ACP。
 *
 * 为什么要有这一层。pi-ai（DSH 的模型适配层的底层）只会说 OpenAI 兼容协议；
 * 千问办公只会说 ACP over WebSocket（见 `acp.js` 的模块头）。两边协议不重合，
 * 就需要一个翻译点。参考插件 `dsh-connect-workbuddy` 选的也是同一个接缝：
 * 在 `127.0.0.1` 上起一个只监听回环的 HTTP 服务，把它交给 pi-ai 当作
 * `openai-completions` 的 `baseUrl`。
 *
 * 为什么是回环而不是直接实现一个 DSH adapter：
 *   - 回环桥让"协议翻译"与"DSH 适配器契约"彻底解耦。DSH 的 adapter 契约
 *     （`LlmAdapter`、`StreamChunk`、replay 状态）是内部 API，随版本移动；
 *     而 OpenAI 兼容 HTTP 是外部稳定契约。
 *   - 出错的定位也更清楚：桥的日志能单独讲"这条请求在上游发生了什么"。
 *
 * 安全边界（重要）：
 *   - 只 `listen('127.0.0.1')`，不接受外部连接；
 *   - 每个进程启动时生成一个随机 bearer token，pi-ai 侧的 `apiKey` 就是它，
 *     桥校验 `Authorization`。没有这个 token 的本机进程也能猜到端口，
 *     所以只靠"绑定回环"是不够的。
 *
 * @module dsh-connect-qwenwork/bridge
 */

import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'

import {
  AcpError,
  detectSessionTitleRequest,
  finishReasonOf,
  jsonBytesOf,
  MAX_PROMPT_BYTES,
  PROMPT_TRUNCATION_NOTE,
  QwenWorkAcpClient,
  messagesToPrompt,
  systemScaffoldingNote,
} from './acp.js'
import {
  createLocalToolStreamParser,
  normalizeTools,
  parseLocalToolText,
  renderToolProtocol,
} from './local-tools.js'

/**
 * 拼 prompt 时的字节预算（沿用 `acp.js` 的线上字节口径）。
 *
 * 上游一条消息只收 32 KB（`UPSTREAM_MESSAGE_LIMIT_BYTES`），但真正决定成败的
 * 是 **JSON 转义后** 的帧长度：`MAX_FRAME_BYTES` 是从实测"能发出去的最大帧"
 * 反推的安全线，`PROMPT_FRAME_OVERHEAD_BYTES` 是空 `new_prompt` 信封本身的
 * 开销。两者相减就是纯文本能占的字节数，`messagesToPrompt` 与这里的兜底
 * 共用同一个数值，免得两处口径漂移。
 */
export const PROMPT_BUDGET_BYTES = MAX_PROMPT_BYTES

/** 桥只监听这个地址。改成 `0.0.0.0` 会把用户的登录态暴露给局域网。 */
export const BIND_ADDRESS = '127.0.0.1'

/** 一次 SSE 响应的 keep-alive 注释间隔：防止中间的代理或 DSH 侧读超时。 */
export const HEARTBEAT_MS = 15000

/**
 * 千问办公的模型目录 —— 上游**真正接受**的 `mode` 值。
 *
 * ## 怎么得到的（实测，2026-12-04）
 *
 * 上游没有"列出模型"的 REST 端点（试过 `/api/chat-models`、`/api/models`、
 * `/api/v1/models`、`/api/chat/config` 等八个路径，全 404）。真正的清单藏在
 * **建会话接口的报错里**：`POST /api/chat-sessions` 传一个非法 `mode` 会返回
 *
 *   422 {"code":"MODE_UNAVAILABLE","detail":{"allowed":[...15 个 mode...]}}
 *
 * 也就是说 `mode` 就是模型选择器，`allowed` 就是完整清单。这个探测**不留
 * 残留会话**（前后会话数不变），所以 `refreshCatalog()` 直接用它。
 *
 * ## 为什么叫 `mode` 而不是 `model`
 *
 * 上游会话对象里这个字段落在 `extra_data.mode`。实测：传 `{"model":...}` /
 * `{"model_id":...}` / `{"extra_data":{"mode":...}}` 都会被**忽略**且仍返回
 * 201（默认 `flash`），只有顶层 `mode` 生效。
 *
 * ## 这份清单是**离线回落**
 *
 * 联通时 `refreshCatalog()` 会用上游返回的 `allowed` 覆盖它。留这份静态副本
 * 是为了在拿不到目录时（未登录、断网、上游改接口）模型选择器不是一片空白。
 * `source` 标明每条来自上游实测还是静态回落，免得把猜测当事实。
 *
 * 上下文窗口与 maxTokens 上游不返回，按各家的常见规格保守填；它们只影响
 * DSH 的预算估算，不影响上游行为。
 */
export const FALLBACK_MODELS = Object.freeze([
  {
    id: 'flash',
    name: '标准',
    description: '日常任务：问答、格式转换、文案润色、信息查询',
    contextWindow: 131072,
    maxTokens: 16384,
    source: 'upstream-mode',
  },
  {
    id: 'pro',
    name: '高级',
    description: '面向复杂任务的顶级性能：复杂分析、多步骤任务、研究报告、创意写作',
    contextWindow: 200000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'qwen3.8-flash',
    name: 'Qwen 3.8 Flash',
    description: '快速档通义千问，低延迟对话与轻量任务',
    contextWindow: 131072,
    maxTokens: 16384,
    source: 'upstream-mode',
  },
  {
    id: 'qwen3.8-max-preview',
    name: 'Qwen 3.8 Max（预览）',
    description: '最强通义千问，进阶推理；长文创作与高难度分析',
    contextWindow: 1000000,
    maxTokens: 65536,
    source: 'upstream-mode',
  },
  {
    id: 'qwen4-max',
    name: 'Qwen 4-Max',
    description: '新一代通义千问旗舰，超长上下文与复杂推理',
    contextWindow: 1000000,
    maxTokens: 65536,
    source: 'upstream-mode',
  },
  {
    id: 'glm-5.4',
    name: 'GLM 5.4',
    description: '智谱最新旗舰，中文理解与工具调用见长',
    contextWindow: 200000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'glm-5.3',
    name: 'GLM 5.3',
    description: '智谱旗舰，综合能力强，适合长文与复杂任务',
    contextWindow: 200000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM 5.3 Flash',
    description: '智谱快速档，成本低、响应快',
    contextWindow: 131072,
    maxTokens: 16384,
    source: 'upstream-mode',
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    description: '深度求索旗舰，代码与推理强项',
    contextWindow: 200000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    description: '深度求索快速档，低延迟、低成本',
    contextWindow: 131072,
    maxTokens: 16384,
    source: 'upstream-mode',
  },
  {
    id: 'minimax-m4',
    name: 'MiniMax M4',
    description: 'MiniMax 旗舰，长上下文与多轮对话',
    contextWindow: 200000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'minimax-m3.1-flash',
    name: 'MiniMax 3.1 Flash',
    description: 'MiniMax 快速档，适合高频轻量任务',
    contextWindow: 131072,
    maxTokens: 16384,
    source: 'upstream-mode',
  },
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    description: '月之暗面旗舰，超长文本与检索型任务',
    contextWindow: 256000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'step-5',
    name: 'Step 5（预览）',
    description: '阶跃星辰预览模型，多模态理解与推理',
    contextWindow: 200000,
    maxTokens: 32768,
    source: 'upstream-mode',
  },
  {
    id: 'ling-3.1-flash',
    name: 'Ling 3.1 Flash',
    description: '蚂蚁百灵快速档，中文任务性价比高',
    contextWindow: 131072,
    maxTokens: 16384,
    source: 'upstream-mode',
  },
])

/** 已知 mode 的静态元数据，按 id 索引；未知 mode 走保守默认值。 */
const MODE_METADATA = new Map(FALLBACK_MODELS.map((model) => [model.id, model]))

/** 上游新加了我们还不认识的档位时用的保守规格。 */
const UNKNOWN_MODE_METADATA = Object.freeze({ contextWindow: 131072, maxTokens: 16384 })

/**
 * 把上游返回的 `mode` 列表变成模型目录。
 *
 * **必须保持上游顺序**：`defaultModelId()` 取第一项，而这个顺序是上游自己的
 * 推荐顺序（`flash` 打头）。
 *
 * 未知 mode 也要保留——它可能正是上游刚上线的模型，把它滤掉等于让用户
 * 看不到新模型。规格用保守默认值，只影响 DSH 侧的预算估算。
 */
export function modelsFromModes(modes) {
  const out = []
  const seen = new Set()
  for (const raw of modes ?? []) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)
    const known = MODE_METADATA.get(id)
    if (known !== undefined) {
      out.push(known)
      continue
    }
    out.push({
      id,
      name: id,
      description: '千问办公上游提供的模型档位',
      contextWindow: UNKNOWN_MODE_METADATA.contextWindow,
      maxTokens: UNKNOWN_MODE_METADATA.maxTokens,
      source: 'upstream-mode',
    })
  }
  return out
}

/**
 * 桥的对外身份。
 *
 * `owned_by` 用 `qwenwork` 而不是 `openai`：下游有些工具会按这个字段做
 * 模型家族的判断，冒充 OpenAI 会引出错误的分支。
 */
const MODEL_OWNER = 'qwenwork'

/**
 * 启动桥。
 *
 * @param {object} options
 * @param {() => object} options.resolveInventory 返回当前模型目录（`{id,name,...}[]`）
 * @param {() => string} [options.defaultModelId] 配置里的默认模型 id（空串表示用目录第一项）
 * @param {(options: object) => AsyncIterable<object>} options.stream 上游流（通常是 `acp.prompt`）
 * @param {(message: string, error?: unknown) => void} [options.log]
 * @returns {Promise<{baseUrl: string, token: string, close: () => Promise<void>, port: number}>}
 */
export async function startBridge(options) {
  const token = randomBytes(32).toString('base64url')
  const log = options.log ?? (() => {})

  /** 所有活动连接，供 `close()` 直接断开（见那里的说明）。 */
  const connections = new Set()

  const server = createServer((request, response) => {
    handleRequest(request, response, { ...options, token, log }).catch((error) => {
      log('qwenwork bridge: unhandled request failure', error)
      if (!response.headersSent) {
        writeJson(response, 500, { error: { message: messageOf(error), type: 'internal_error' } })
      } else {
        try {
          response.end()
        } catch {
          // 已经断了，无事可做。
        }
      }
    })
  })

  server.on('connection', (socket) => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
  })

  // 上游的流可能远长于 Node 默认的 keep-alive，显式放宽，避免桥自己把
  // 长对话掐断——那会表现成"聊到一半突然断"，很难归因。
  server.keepAliveTimeout = 120000
  server.headersTimeout = 130000
  server.requestTimeout = 0

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(0, BIND_ADDRESS, () => {
      server.off('error', onError)
      resolve()
    })
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('qwenwork bridge: could not determine the listening port')
  }
  const port = address.port

  return {
    port,
    baseUrl: `http://${BIND_ADDRESS}:${port}/v1`,
    token,
    /**
     * 关掉桥。
     *
     * `server.close()` 只停止接受**新**连接；已建立的 keep-alive 连接会让
     * 它的回调永远不触发。而 pi-ai 侧用的是 `fetch`（底层 keep-alive 池），
     * 桥被反复卸载/重挂时必然还有存活的连接。所以先显式断开所有活动连接，
     * 再等服务器真正关闭。
     *
     * 这不只是测试问题：插件被热重载时若 close 挂住，旧桥的端口会一直
     * 被占着，新的桥再起来就出现两个桥同时服务、一个已经没人管的局面。
     */
    async close() {
      /**
       * 断开所有连接，**然后**再关服务器。
       *
       * 顺序不能反：`server.close()` 在还有活动连接时只是"停止接受新连接"，
       * 它的回调要等最后一个连接结束才触发。先调 close 再断连接，中间那个
       * 窗口里 `await` 会一直挂着。而且即使断了，若某个响应正写到一半，
       * 回调也可能迟迟不来——所以再加一个有上限的等待兜底：卸载一个本地
       * 回环服务不值得无限期阻塞宿主。
       */
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      for (const socket of connections) socket.destroy()
      connections.clear()
      await new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          resolve()
        }
        server.close(finish)
        const timer = setTimeout(finish, 2000)
        timer.unref?.()
      })
    },
  }
}

/**
 * 一条请求的分发。
 *
 * 只实现两个端点：
 *   `GET  /v1/models`            模型目录
 *   `POST /v1/chat/completions`  对话（`stream: true` 时走 SSE）
 *
 * 其余一律 404，且**不**回显路径——回显会让本机能探测到桥在跑什么版本。
 */
async function handleRequest(request, response, context) {
  const url = new URL(request.url ?? '/', `http://${BIND_ADDRESS}`)

  // 健康检查：不需要 bearer，因为它不泄露任何东西，而 DSH 启动时的
  // "桥起来了没"探测如果也要带 token，会让时序问题变得难查。
  if (request.method === 'GET' && url.pathname === '/healthz') {
    writeJson(response, 200, { ok: true })
    return
  }

  if (!authorize(request, context.token)) {
    writeJson(response, 401, {
      error: { message: 'invalid or missing bearer token for the qwenwork bridge', type: 'authentication_error' },
    })
    return
  }

  if (request.method === 'GET' && url.pathname === '/v1/models') {
    const inventory = await context.resolveInventory()
    writeJson(response, 200, {
      object: 'list',
      data: inventory.map((model) => ({
        id: model.id,
        object: 'model',
        created: 0,
        owned_by: MODEL_OWNER,
        ...(model.name === undefined ? {} : { name: model.name }),
      })),
    })
    return
  }

  if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
    const body = await readJsonBody(request)
    if (body === undefined) {
      writeJson(response, 400, { error: { message: 'request body is not valid JSON', type: 'invalid_request_error' } })
      return
    }
    await handleCompletions(request, response, body, context)
    return
  }

  writeJson(response, 404, { error: { message: 'not found', type: 'not_found_error' } })
}

/**
 * 常量时间比较 bearer。
 *
 * 长度不同也必须走同一条路径：先比长度再比内容是常见的写法，但那会让
 * "长度对不对"变成一个可观测信号。这里把两边都补齐到同一长度再比。
 */
function authorize(request, token) {
  const header = request.headers.authorization
  if (typeof header !== 'string') return false
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (match === null) return false
  const offered = Buffer.from(match[1], 'utf8')
  const expected = Buffer.from(token, 'utf8')
  const length = Math.max(offered.length, expected.length)
  const left = Buffer.alloc(length, 0)
  const right = Buffer.alloc(length, 0)
  offered.copy(left)
  expected.copy(right)
  return timingSafeEqual(left, right) && offered.length === expected.length
}

/**
 * 读请求体。
 *
 * 上限 32 MiB：DSH 的上下文可能很大，但无上限会让一个坏客户端把桥吃光内存。
 * 超限直接 413，而不是截断——截断会让模型收到半截上下文并"合理"地答错。
 */
const MAX_BODY_BYTES = 32 * 1024 * 1024

async function readJsonBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      throw new BridgeError(`request body exceeds ${MAX_BODY_BYTES} bytes`, 'PAYLOAD_TOO_LARGE')
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * `POST /v1/chat/completions`。
 *
 * 流式与非流式走**同一条**上游路径，只是出口不同：
 *   - `stream: true`  → SSE，逐 chunk 转发；
 *   - 否则            → 攒完再回一个完整 `chat.completion`。
 * 两条路共享 `context.stream`，所以不存在"流式能用、非流式走另一套"的分叉，
 * 那种分叉最容易让其中一个悄悄腐烂。
 */
async function handleCompletions(request, response, body, context) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const model = typeof body.model === 'string' && body.model.length > 0 ? body.model : defaultModelId(context)
  const stream = body.stream === true
  const id = `chatcmpl-${randomBytes(12).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)

  // 起名请求不是用户在对话：它只是要一句标题，却会真的在上游开一个会话
  // （实测 /api/chat-sessions 里 575/576/581 字符各一条）。就地答掉，
  // 但留一条日志——上游每多一个会话都是用户的配额，静默处理查不出账。
  const titleRequest = detectSessionTitleRequest(messages)
  if (titleRequest !== undefined) {
    context.log?.('qwenwork bridge: answered a session-title request locally (no upstream session)')
    writeLocalCompletion(response, titleRequest.prompt, { id, created, model }, stream)
    return
  }

  // DSH 把本地工具放在 OpenAI `tools` 字段里，但千问办公的 ACP 协议没有
  // 这个字段——不处理就会被静默忽略（issue #1）。这里把工具表渲染成一段
  // 文本协议说明，随 prompt 一起送给上游；上游输出的调用块再由下面解析成
  // OpenAI `tool_calls` 交回 DSH。执行与审批都在 DSH，桥只做翻译。
  const toolProtocol = renderToolProtocol(body.tools)
  // 只有客户端声明过的工具名才允许翻译成 tool_calls：模型编造的名字
  // 按普通文本回退，免得把无效调用交给 DSH。
  const toolNames = normalizeTools(body.tools).map((tool) => tool.name)
  const prompt = toolProtocol.length === 0
    ? messagesToPrompt(messages)
    : composePromptWithTools(messages, toolProtocol)
  // 剥掉了多少脚手架要能从日志里看见：剥过头会把用户自己的指令一起吞掉，
  // 那时候模型会答非所问，而 prompt 本身看起来完全正常。
  const scaffolding = systemScaffoldingNote(messages)
  if (scaffolding !== undefined) context.log?.(`qwenwork bridge: ${scaffolding}`)
  // 截断是静默的、且会让模型看不到早期上下文，出事时必须能从日志里看出来。
  if (prompt.includes(PROMPT_TRUNCATION_NOTE)) {
    context.log?.(
      `qwenwork bridge: prompt trimmed to ${Buffer.byteLength(prompt, 'utf8')} bytes `
      + '(upstream closes the socket at 32 KiB)',
    )
  }
  if (prompt.trim().length === 0) {
    writeJson(response, 400, {
      error: { message: 'no user-visible text in messages', type: 'invalid_request_error' },
    })
    return
  }

  // 客户端断开（DSH 取消、用户按停止）时必须让上游也停，否则会继续
  // 消耗用户的积分。`AbortController` 挂在 response 的 close 上。
  const controller = new AbortController()
  response.on('close', () => {
    if (!response.writableEnded) controller.abort()
  })

  const upstream = context.stream({
    prompt,
    modelId: model,
    signal: controller.signal,
    maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
  })

  if (!stream) {
    await writeBufferedCompletion(response, upstream, { id, created, model }, toolNames)
    return
  }
  await writeStreamingCompletion(response, upstream, { id, created, model }, toolNames)
}

/**
 * 把对话与本地工具协议拼成一条 prompt，并保证总线上字节不超过预算。
 * 工具协议放在末尾（离模型最近），预算不足时先压对话历史。
 */
function composePromptWithTools(messages, toolProtocol) {
  const sepCost = jsonBytesOf('\n\n')
  const protocolCost = jsonBytesOf(toolProtocol)
  const room = Math.max(0, MAX_PROMPT_BYTES - protocolCost - sepCost)
  const body = messagesToPrompt(messages, { maxBytes: room })
  return body.length === 0 ? toolProtocol : `${body}\n\n${toolProtocol}`
}

/**
 * 本地作答（不走上游）：起名请求用它。
 *
 * 两种出口都要覆盖，因为 DSH 起标题时用的是流式——只写非流式的话请求会
 * 卡在那儿等一个永远不来的 SSE。
 */
export function writeLocalCompletion(response, content, meta, stream) {
  if (!stream) {
    writeJson(response, 200, {
      id: meta.id,
      object: 'chat.completion',
      created: meta.created,
      model: meta.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    })
    return
  }
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const base = { id: meta.id, object: 'chat.completion.chunk', created: meta.created, model: meta.model }
  const chunk = (delta, finishReason) => `data: ${JSON.stringify({
    ...base,
    choices: [{ index: 0, delta, finish_reason: finishReason ?? null }],
  })}\n\n`
  response.write(chunk({ role: 'assistant' }))
  response.write(chunk({ content }))
  response.write(chunk({}, 'stop'))
  response.write('data: [DONE]\n\n')
  response.end()
}

/** 非流式：攒齐再回。`usage` 只在真的收到时才写，不编数字。 */
async function writeBufferedCompletion(response, upstream, meta, toolNames = []) {
  const allowToolCalls = toolNames.length > 0
  let rawText = ''
  let reasoning = ''
  let usage
  let stopReason = 'end_turn'
  try {
    for await (const event of upstream) {
      if (event.type === 'text') rawText += event.text
      else if (event.type === 'reasoning') reasoning += event.text
      else if (event.type === 'usage') usage = event.usage
      else if (event.type === 'done') stopReason = event.stopReason
    }
  } catch (error) {
    writeJson(response, 502, {
      error: { message: messageOf(error), type: 'upstream_error' },
    })
    return
  }
  const { text, calls } = allowToolCalls
    ? parseLocalToolText(rawText, { toolNames })
    : { text: rawText, calls: [] }
  const toolCalls = calls.map((call, index) => ({
    id: `call_${randomBytes(12).toString('hex')}_${index}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
  writeJson(response, 200, {
    id: meta.id,
    object: 'chat.completion',
    created: meta.created,
    model: meta.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: text,
        ...(reasoning.length === 0 ? {} : { reasoning_content: reasoning }),
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
      },
      finish_reason: toolCalls.length === 0 ? finishReasonOf(stopReason) : 'tool_calls',
    }],
    ...(usage === undefined ? {} : { usage: openAiUsage(usage) }),
  })
}

/**
 * 流式：写 SSE。
 *
 * 首个 chunk 先发 `role`，再逐段发 `content`，最后发 `finish_reason` +
 * `[DONE]`。顺序不是可选的：pi-ai 的组装器以"第一个带 role 的 delta"确立
 * 消息身份，中途补 role 会让它新建一条消息。
 *
 * `reasoning_content` 是 DeepSeek 系的扩展字段，pi-ai 认得它并映射成思考块。
 * 千问办公的 `agent_thought_chunk` 正好对应，所以思考内容不会丢。
 */
async function writeStreamingCompletion(response, upstream, meta, toolNames = []) {
  const allowToolCalls = toolNames.length > 0
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // 关闭 nginx 之类的缓冲：不关的话增量会被攒住，表现为"不流式"。
    'X-Accel-Buffering': 'no',
  })

  const heartbeat = setInterval(() => {
    try {
      response.write(': keep-alive\n\n')
    } catch {
      clearInterval(heartbeat)
    }
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  const base = { id: meta.id, object: 'chat.completion.chunk', created: meta.created, model: meta.model }

  const send = (payload) => {
    response.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  const delta = (value, finishReason) => send({
    ...base,
    choices: [{ index: 0, delta: value, finish_reason: finishReason ?? null }],
  })

  try {
    delta({ role: 'assistant' })
    let usage
    let stopReason = 'end_turn'
    const parser = allowToolCalls ? createLocalToolStreamParser({ toolNames }) : undefined
    let toolCallCount = 0
    const emitToolCall = (call) => {
      const index = toolCallCount
      toolCallCount += 1
      delta({
        tool_calls: [{
          index,
          id: `call_${randomBytes(12).toString('hex')}_${index}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
        }],
      })
    }
    const emitText = (text) => {
      for (const event of parser.push(text)) {
        if (event.type === 'text') delta({ content: event.text })
        else if (event.type === 'tool_call') emitToolCall(event)
      }
    }
    for await (const event of upstream) {
      if (event.type === 'text') {
        if (parser === undefined) delta({ content: event.text })
        else emitText(event.text)
      }
      else if (event.type === 'reasoning') delta({ reasoning_content: event.text })
      else if (event.type === 'usage') usage = event.usage
      else if (event.type === 'done') stopReason = event.stopReason
    }
    if (parser !== undefined) {
      for (const event of parser.finish()) {
        if (event.type === 'text') delta({ content: event.text })
        else if (event.type === 'tool_call') emitToolCall(event)
      }
    }
    if (usage !== undefined) {
      send({ ...base, choices: [], usage: openAiUsage(usage) })
    }
    delta({}, toolCallCount > 0 ? 'tool_calls' : finishReasonOf(stopReason))
    response.write('data: [DONE]\n\n')
  } catch (error) {
    // 已经发了 200 和 SSE 头，没法再改状态码；用一条 error 事件把原因
    // 交给下游，然后正常收尾，避免下游读到一个永不结束的流。
    try {
      send({ error: { message: messageOf(error), type: 'upstream_error', code: errorCodeOf(error) } })
      response.write('data: [DONE]\n\n')
    } catch {
      // 下游已经断了，忽略。
    }
  } finally {
    clearInterval(heartbeat)
    try {
      response.end()
    } catch {
      // 同上。
    }
  }
}

function openAiUsage(usage) {
  return {
    prompt_tokens: usage.inputTokens ?? 0,
    completion_tokens: usage.outputTokens ?? 0,
    total_tokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
  }
}

function defaultModelId(context) {
  // 用户在设置里指定的默认档优先；空串才回落到目录第一项。
  const configured = typeof context.defaultModelId === 'function' ? context.defaultModelId() : context.defaultModelId
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  const inventory = context.resolveInventorySync?.()
  return inventory?.[0]?.id ?? FALLBACK_MODELS[0].id
}

function writeJson(response, status, payload) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  })
  response.end(body)
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error) {
  return error instanceof AcpError ? error.code : 'UPSTREAM_ERROR'
}

/** 桥内部的错误（与上游错误区分开，便于定位是哪一侧的问题）。 */
export class BridgeError extends Error {
  constructor(message, code = 'BRIDGE_ERROR') {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}

/**
 * 造一个直接对外的客户端，把桥的两个依赖（目录、流）绑到 ACP 客户端上。
 *
 * 单独抽出来，是为了让"桥"和"上游"能各自被测试：桥的测试注入一个假的
 * `stream`，上游的测试注入一个假的 socket。
 */
export function createUpstream(options) {
  const client = new QwenWorkAcpClient(options)
  return {
    client,
    stream: ({ prompt, modelId, signal }) => client.prompt(prompt, { mode: modelId, signal }),
    inventory: () => FALLBACK_MODELS,
    close: () => client.close(),
  }
}

/** 供测试注入。 */
export const internal = Object.freeze({
  authorize,
  readJsonBody,
  modelOwner: MODEL_OWNER,
  maxBodyBytes: MAX_BODY_BYTES,
})
