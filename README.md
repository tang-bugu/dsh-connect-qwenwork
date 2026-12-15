# dsh-connect-qwenwork

把 **千问办公（QwenWork）** 接入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）。

插件读取本机已登录的千问办公桌面客户端凭证，在 `127.0.0.1` 上起一个 OpenAI 兼容的
回环桥，把 DSH 的模型请求翻译成千问办公真正使用的**会话协议**。

---

## 这份文档的协议结论是实测出来的

本文写于 **2026-10-22**，当时机器上装着千问办公桌面客户端并已登录，因此下面的
协议与凭证格式都在**真实上游**上跑通过（不是从 bundle 推断的）。三个关键结论
与早期的猜测相反：

| 早期猜测 | 实测结果 |
|---|---|
| 会话凭证在 Chromium 的 `Cookies` 库里 | **不在**。那个库里只有一个统计 Cookie（`.mmstat.com / cna`）。真凭证在 `auth-v2.dat` |
| 上游用 `Cookie:` 鉴权 | **用 `Authorization: Bearer <JWT>`**。同一 token 放 Cookie 里无效 |
| 会话协议是标准 ACP（`initialize`/`session/new`/`session/prompt`） | **是带信封的 JSON-RPC**，方法名叫 `join` / `new_prompt`。标准 ACP 的方法名一律被拒：`Unknown control method: initialize` |

---

## 一条真实的对话回合（实测时间线）

```
REST   POST /api/chat-sessions            Authorization: Bearer <jwt>   → 201 { id }
WS     wss://qwenwork.cn/api/chat-ws      Authorization: Bearer <jwt>   → 101
  →    {type:"control", payload:{method:"ping"}}                        → pong
  →    {type:"control", payload:{method:"join",  params:{sessionId}}}   → join_ack {accepted:true}
  →    {type:"control", payload:{method:"new_prompt", id:1,
                                 params:{sessionId, prompt:[{type:"text",text}]}}}
                                            ← result { promptId, turnId }   只是"接受了"
                                            ← new_prompt_ack {accepted:true}
                                            ← session_status: idle          **上一轮遗留，必须忽略**
                                            ← session_status: running       本轮真的开始
                                            ← session/update: agent_thought_chunk     思考增量
                                            ← session/update: agent_message_chunk     正文增量
                                            ← session_status: idle          **本轮结束**
```

一次「一句话 + 单独一行 DONE-OK」的回合实测约 15–17 秒（上游是 agent 型会话，
有固定的沙箱启动开销）。

**信封很重要**：裸 JSON-RPC 会被回
`{"code":-32700,"message":"unknown envelope type"}`，必须包一层
`{"type":"control"|"data", "payload":{...}}`。带 `seq` 的 `data` 帧承载
`session/update` 通知，`control` 帧承载方法与响应。

**结束判据**（最容易写错的地方）：`idle` 在本轮开始前也会来一条，单看"有没有
idle"会把回复截断成空。判据必须是「**见过 `running` 或正文增量之后**的 idle」。

**还有一条硬限制：一条消息最多 32768 字节。** 2026-10-29 实测，发一条 33000
字节的 `new_prompt`，660 ms 后连接被对端以 `1009` 关闭，reason 是
`read limited at 32769 bytes`（1009 = message too big）。上限按**未压缩**的
消息字节数算——同一轮探测的载荷是几万个重复字符，permessage-deflate 能压到
几百字节，照样被拒，所以**压缩救不了**。

**真正卡住的不是文本长度，是 JSON 转义之后的帧长度。** 2026-12-04 用逐级加长
的帧扫了一遍：32604 字节的帧发得出去，34012 字节的帧 660 ms 后被 `close(1009)`
打掉。也就是说上游数的不是「文本有几个字节」，而是整帧序列化后的字节数，中文
一个字符转义后仍是 3 字节，但换行、引号、反斜杠会翻倍。所以预算按**线上字节**
算，三个常量彼此咬合：

| 常量 | 值 | 含义 |
|---|---|---|
| `MAX_FRAME_BYTES` | 32000 | 从实测能发出的最大帧反推的安全线（32604 成功、34012 失败，取整数留余量） |
| `PROMPT_FRAME_OVERHEAD_BYTES` | 178 | 空 `new_prompt` 信封本身的字节数 |
| `MAX_PROMPT_BYTES` | 31822 | 两者相减，纯文本能占的上限 |

`jsonBytesOf()` / `truncateToJsonBytes()` / `tailToJsonBytes()` 按码点累加线上
字节：双引号与反斜杠记 2，`\n` `\r` `\t` `\b` `\f` 记 2，其余控制字符记 6，
非 ASCII 交给 `Buffer.byteLength`。当初有个隐蔽 bug：段落分隔符按 2 字节算，
而两个换行转义后其实是 4 字节，于是「攒满预算」渲染出来反而顶破上限——现在
`const SEP = jsonBytesOf('\n\n')` 得 4。

DSH 每轮都把整段对话发过来，而这个插件必须把它压成**一条** `new_prompt`，于是
对话一长就会撞上限。处理办法在 `messagesToPrompt(messages, { maxBytes })`：
保住系统提示与最新消息，从最老的一侧开始整条丢弃，并在正文里插入
`[上下文过长，较早的内容已省略]`（`PROMPT_TRUNCATION_NOTE`）。最新的那条如果
自己就超了，则按**头 60% + 尾 40%** 截断并加省略号——结论常在尾部，但开头
往往带着用户在问什么，两边都要留。`acp.js` 发送前还有一道
`fitPromptForUpstream()` 兜底，保证不会把 1009 变成用户看到的错误。

---

## 只把用户的话发给上游

早期版本把 DSH 的 `system` 消息**整段**拼进 prompt。上游看到的是一份
「工具类型定义 + 状态栏规则 + 上下文压缩说明」的说明书，于是第一句话就问
「你是不是粘错了东西？」——它不是答错，而是把脚手架当成了用户的话。实测更糟：
一份 31569 字节的 prompt 里，「说一下你对我的认识」这句用户原话**一个字节都没
进去**，全被脚手架挤掉了。而预算紧张时 `pinned` 恰好优先保留 `system`——
最该裁的那一段最抗裁。

所以发出去之前要做三层清扫：

1. **注入回合整条丢弃。** DSH 会把批处理指引、技能目录、时间上下文、模型切换
   通告、压缩检查点这些内容**当成 `user` 消息**塞进来（实测一条技能目录就有
   22 KB）。它们不是用户说的话，`isInjectedTurnText()` 按开头特征识别后整条跳过。
2. **system 段级过滤。** `sanitizeSystemText()` 按空行切段，命中 `SCAFFOLDING_PATTERNS`
   （`ops_*`、`run_code`、`interface ToolArgsMap`、`app.asar`、`状态栏`、`billion-context`
   等）的段整段删掉。
3. **行级过滤。** 工具文档是成段贴的，但每段第一句离特征词隔着好几行，段级正则
   打不到——而这些碎句恰恰最伤人（`You are a coding agent powered by the … model.`、
   `On Windows, workdir accepts D:/repo`、`The host session sandbox remains authoritative`…）。
   存活的段再逐行过一遍 `SCAFFOLDING_LINE_PATTERNS` 与 `SCAFFOLDING_RULE_LINE_PATTERNS`。

全被剥空时替换成 `DEFAULT_SYSTEM_PREAMBLE`（一句中性中文），而不是空串——
「没有 system」和「system 是空的」在上游是两件事。剥完仍超 `SYSTEM_PROMPT_BUDGET_BYTES`
（3000 字节）就截断加省略号。

**刻意不做的**：不删 markdown 标题与代码围栏。曾经加过一条 `^\s*#{1,6}\s` 的规则，
它会连用户自己 `AGENTS.md` 里的标题一起吞掉——那是真实指令，不是脚手架。宁可漏
一点，也不能把用户的规矩删了。同理，真剥掉了多少字节会写进日志
（`stripped N bytes of harness scaffolding from system prompt (kept M)`）：
过滤过头时模型答非所问，而 prompt 本身看起来完全正常，没有这条日志根本查不出来。

### 顺带：会话标题在桥里就地答掉

DSH 每开一个新会话都会发一次「给这段对话起个标题」的请求，走的是同一个
provider。以前它被当成普通对话，于是**每开一个新会话就白烧一个上游会话**，
用户侧看到的就是「只问了一句，怎么多出两三个会话」。

现在 `detectSessionTitleRequest()` 认得这个请求（`dsh-session-title-llm` 来源 +
固定的 system 首句），`writeLocalCompletion()` 直接从第一条人类消息里裁一个
标题就地返回——流式与非流式两种形态都覆盖，**不碰上游**。

---

## 三层结构

```
DSH / pi-ai                本插件                       千问办公
──────────────         ───────────────────         ──────────────
chat/completions  ──►   bridge.js   (回环 HTTP)
                          │  压成一条 prompt 文本
                          ▼
                        acp.js      (控制信封)   ──►  wss://qwenwork.cn/api/chat-ws
                          ▲                            join / new_prompt
                          │                            session/update …
                        SSE delta   ◄──  data 帧
desktop-auth.js   ◄──  读取本机 %APPDATA%\QwenWorkCN\auth-v2.dat
```

**接缝的选择**与参考插件 [`dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)
一致：回环 HTTP + pi-ai 适配器。理由也一致——DSH 的 adapter 契约是内部 API，
而回环地址 + OpenAI 兼容协议是稳定的外部契约。

---

## 凭证从哪来

按优先级：

1. **插件设置里的 `token`** —— 手填 Bearer 之后的那段 JWT，最高优先。
2. **环境变量 `QWENWORK_TOKEN`** —— 同上，适合脚本化环境。
3. **千问办公桌面客户端**的 `auth-v2.dat`（推荐，复用客户端的登录）。

### auth-v2.dat 的解密链

实测的文件在 `%APPDATA%\QwenWorkCN\auth-v2.dat`（Electron 的 `userData`）：

```
Local State → os_crypt.encrypted_key     base64("DPAPI" + DPAPI(<32 字节>))
                                        ──DPAPI──► 32 字节主密钥
auth-v2.dat  = "v10" + nonce(12) + AES-256-GCM 密文 + tag(16)
                                        ──AES-GCM──► 明文 JSON
明文 JSON    = { token, refreshToken, expiresAt, user: { name, planName, … } }
```

解出来的 `token` 是 JWT，`iss: qwenwork.cn`、`aud: oauth_app`、
`app_id: qwenwork-desktop-app`。同目录下还有一份更老的 `auth.dat`，它的 `token`
是 `"placeholder-token-for-claudecode-sdk"` 占位值——插件用"看起来像 JWT"这条
检查把它筛掉，避免把占位值发给上游（那会得到 401，然后用户被告知"没登录"）。

同目录还有两个取值名（`QwenWork` / `QwenWorkCN`），插件都扫。

### 一个必须知道的限制

DPAPI 解密需要起一个 `powershell` 子进程（`ProtectedData::Unprotect`）。
**在禁止派生子进程的执行环境里这一步会失败**（实测到 `spawnSync powershell EPERM`）。
那时插件会明确报 `cannot spawn powershell (EPERM); this process is not allowed to
start child processes`——不是"登录态坏了"，重新登录没有用。此时用方式 1 手填 token。

同理，客户端**正在运行**时它的 Cookie 库被独占打开，任何方式都读不到（实测
`File.Copy` / `cmd copy` / `esentutl` 全被系统拒绝）。不过 `auth-v2.dat` 不在
那条路径上，所以凭证读取不受影响。

失败分类（每条指向**不同**的修复动作）：

| `reason` | 含义 | 怎么办 |
|---|---|---|
| `missing` | 该路径不存在 | 装客户端，或先登录一次 |
| `unreadable` | 文件存在但打不开 | 退出占用它的程序 |
| `invalid` | 解开后不是 JSON / 不是库 | 文件已损坏 |
| `encrypted` | 容器解不开 | 见上文的 DPAPI 限制，或改手填 token |
| `no-session` | 能读，但 `token` 不是 JWT | 该文件是旧格式/未登录 |
| `unsupported-platform` | 该平台的密钥取法未实现 | 手填 token |

---

## 一个必须遵守的接入约束

本插件用**静态 import** 引宿主的 `@earendil-works/pi-ai` 等包。这不是风格选择：
那些包只在 DSH 的 `app.asar` 里，profile 的 `node_modules` 中不存在，只有宿主的
模块系统认得。改成动态 `await import()` 会 `ERR_MODULE_NOT_FOUND`，让 `apply()`
静默放弃注册——表现为「插件装了但模型列表里没有」，且没有报错。

细节与实测证据见 [`docs/HOST_IMPORTS.md`](docs/HOST_IMPORTS.md)。

---

## 安装

```bash
# 从 GitHub 安装（npm 发布前先走这条）
dsh plugin --profile <你的 profile> add github:tang-bugu/dsh-connect-qwenwork

# 或从本地目录安装
dsh plugin --profile <你的 profile> add "file:/path/to/dsh-connect-qwenwork"
```

`dsh plugin add` 会同时写 `dependencies` 与 `dsh.profile.bundles`——后者才是
Cordis 树真正读取的列表，手改 `node_modules` 不够。

本包自带的 `cordis.patch.yml` 会随 bundle 层一起生效，把插件挂进 Cordis 树，
**不需要**再手改 profile 的 `cordis.patch.yml`。装好重启 DSH 即可在模型选择器
里看到 `qwenwork`。

> ⚠️ 用 `file:` 安装时**不要**跑 `dsh plugin remove`：`file:` 是复制而非链接，
> remove 会把源目录清空。详见 [`docs/INSTALL.md`](docs/INSTALL.md)。

---

## 设置卡片

插件自带一张卡片，注册在设置页侧栏的 **千问办公 (QwenWork)** 分区里
（DSH 0.3 的 `settings.section` 槽位；旧版 `plugins.row.config` 在 0.3 已不再是插件设置页入口）。它显示：

- 是否找到登录态、账号名与套餐、凭证文件在哪；
- 桥是否就绪、它的回环地址；
- 每一条读取尝试的**失败分类**，并给出对应的修复动作；
- 可用的模型档位。

卡片上可以**手填 Bearer token**，写入 `token` 字段。留空并保存等于 `unset`
（恢复自动读取），而不是写空串——后者会存一个"存在但为空"的覆盖层。

卡片上还有两个**会改变运行状态**的按钮，分工是刻意分开的：

| 按钮 | 走哪条路由 | 做什么 | 用在哪 |
|---|---|---|---|
| **快捷重启** | `POST /plugins/dsh-connect-qwenwork/reload` | 让 DSH **重新加载本插件**（插件代码、版本、桥全部重来） | 升级了插件、改了插件代码、刚更新过 `node_modules` |
| **重启桥** | `POST /plugins/dsh-connect-qwenwork/restart` | 只关掉回环桥与上游会话再重开（重新读登录态、重连上游） | 客户端重新登录了、上游断了、桥卡住了 |

「快捷重启」靠的是 DSH 自带的 HMR（`@deepseek-ai/dsh-hmr`）：它的 profile 重算
会用磁盘上**已改动**的文件替换正在运行的插件模块，不需要重启进程——也就是
以前"退出应用再打开"的那个动作。所以它是**先回 202 再异步触发**重载：重载会
把这条路由所在的 Loader 条目一起停掉，等重载完成再写响应就没有人接了。宿主
没有 `hmr` 服务（headless、没开 `profileContext`）时这条路明确回 503，并告诉
用户去重启，而不是假装成功。

两条路由都只收 `POST`，都要求回环对端，并且都要求 `Origin` 与 `Host` 同源——
它们能停掉正在跑的会话里的请求，不该被任意网页触发（CSRF：同机任意网页都能
向回环地址发 POST）。

卡片本身**不接触任何 token**：它读 Host 的只读路由
`/plugins/dsh-connect-qwenwork/status`，那份 JSON 只给来源、身份片段与字节数。

> 为什么是手写卡片：`@deepseek-ai/dsh-settings` 文档的原话是「`autoGenerate`
> …供客户端按 schema 建页面；**目前还没有客户端这样做**」。只声明 schema 等于
> 用户没有界面可填，所以插件自带一个。schema 仍要声明——设置页的写入校验走
> 序列化后的 Config schema。

---

## 诊断

```bash
npx dsh-connect-qwenwork doctor        # 本机状态 + 上游验证
npx dsh-connect-qwenwork doctor --json # 机器可读
npx dsh-connect-qwenwork status        # 只读，不联网
```

`doctor` 分两段报告：本地能看见什么（不联网，永远有答案），以及上游认不认
（联网，可能因网络本身失败）。混在一起会让「网络不通」看起来像「没登录」。

输出**绝不**包含 token：只给路径、来源与身份片段。身份信息也脱敏（邮箱保留
首字母与域，用户 id 只留前 6 位）。

---

## 模型目录

上游**没有**「列出模型」的 REST 端点：`/api/chat-models`、`/api/models`、
`/api/v1/models`、`/api/chat/config` 等八个路径全 404。真正的清单藏在**建会话
接口的报错里**——`POST /api/chat-sessions` 传一个非法 `mode` 会回：

```
422 {"code":"MODE_UNAVAILABLE","detail":{"allowed":[...15 个 mode...]}}
```

这个探测**不留残留会话**（前后会话数不变），所以 `refreshCatalog()` 直接用它，
`fetchModeCatalog()` 负责发那一次故意失败的建会话请求。2026-12-04 实测 435 ms
返回 15 个 mode，顺序与上游一致：

`flash` / `pro` / `qwen4-max` / `qwen3.8-max-preview` / `qwen3.8-flash` / `minimax-m4` /
`step-5` / `glm-5.4` / `ling-3.1-flash` / `deepseek-flash` / `deepseek-v4-pro` /
`glm-5.3` / `glm-5.3-flash` / `kimi-k3.1-pro` / `minimax-m3.1-flash`。

要点：

- 叫 `mode` 不叫 `model`——上游会话对象里这个字段落在 `extra_data.mode`，
  传 `{"model":…}` / `{"model_id":…}` / `{"extra_data":{"mode":…}}` 都会被
  **忽略**且仍返回 201（默认 `flash`），只有顶层 `mode` 生效；
- **必须保持上游顺序**：`defaultModelId()` 取第一项，而这个顺序是上游自己的
  推荐顺序（`flash` 打头）；
- 未知 mode 也保留（它可能正是上游刚上线的模型，滤掉等于让用户看不到），规格
  用保守默认值，只影响 DSH 侧的预算估算；
- 联通时用上游的 `allowed` 覆盖 `FALLBACK_MODELS`；拿不到目录时回落这份 15 档
  静态清单，而不是给空列表；
- 每档带 `source: 'upstream-mode'`，标明来自上游实测而不是文档推断；上下文窗口
  与 maxTokens 上游不返回，按各家常见规格保守填。

选中哪个档位，就**真的**用哪个档位建会话：`index.js` 里 `stream` 把 DSH 传来的
`modelId` 透传成 `client.prompt(prompt, { mode: modelId, signal })`。早期这里把
`modelId` 丢掉了，于是选什么都跑 `flash`。

---

## 安全边界

- 桥只 `listen('127.0.0.1')`，不接受外部连接；
- 每次进程启动生成随机 bearer token，pi-ai 侧用它作 `apiKey`，桥做**常量时间**
  校验（绑定回环不够：同机进程能猜端口，但猜不到 token）；
- `/healthz` 不需要 token，且不泄露任何信息；
- 未知路径回 404 **不回显路径**；
- 客户端断开时立即 abort 上游，避免继续消耗用户的额度；
- 插件**不**写上游的登录态，也不启动任何 OAuth 流程。

---

## 已知限制

- **每条 DSH 请求开一个新的上游会话。** 复用会话会把 DSH 已经组装好的上下文
  重复跑一遍（上游会话是有状态的 agent 会话），等于重复计费；代价是上游侧
  会留下较多短会话。会话级的标题生成请求是个例外：它在桥里就地答掉，不建会话。
- **只发送文本。** 图片与文件标注为 `[image omitted: …]` 占位符而不是静默丢弃，
  但也不会上传。
- **模型档位在建会话时确定**，`new_prompt` 本身不接受逐轮切换；所以换模型等于
  换一个新会话（与上一条同源）。
- **并发对话靠排队。** 同一张 WS 上并行跑多个会话会被上游关掉连接，因此建会话
  这一步用 promise 链串行，整轮对话也串行；代价是并发请求的延迟叠加，而不是失败。
- **空回合由超时兜底。** 上游若只回一条 `idle` 而没有正文，本轮要等到 idle
  超时才收尾（这是"上一轮遗留的 idle"与"这一轮真的空回复"在消息层面无法
  区分所致）。
- **工具：远程沙箱 + 可选的本地工具桥接。** 千问办公自己的工具在远程沙箱里
  执行，写出的文件落在上游 `/workspace/<session>/...`，不会出现在本机目录。
  上游的 `session/request_permission` 一律被拒绝（本插件不把本地工具暴露给
  上游的远程沙箱），`tool_call` / `tool_call_update` 以 `[调用工具] ...` 文本
  形式透传到回复里。
- **本地工具协议（默认启用，需客户端传入 `tools` 字段）。** DSH 的本地工具
  定义会渲染成一段 `[本地工具协议]` 文本随 prompt 发给上游；模型想调用本地
  工具时输出 `[[LOCAL_TOOL_CALL]]{...}[[/LOCAL_TOOL_CALL]]` 块，桥把它解析成
  OpenAI `tool_calls`（流式为增量 delta，`finish_reason: "tool_calls"`）交回
  DSH。**执行与审批完全在 DSH 本地完成**，桥只做协议翻译、从不执行工具；
  结果以 `Tool result (<name>)` 形式回到下一轮 prompt。若上游没有按协议输出，
  模型仍只在自己的远程沙箱里工作。

---

## 模块地图

| 文件 | 职责 |
|---|---|
| `src/index.js` | 插件入口：配置 schema、provider 注册、状态路由、生命周期 |
| `src/desktop-auth.js` | 读 `auth-v2.dat`（DPAPI → os_crypt → AES-GCM → JWT） |
| `src/auth.js` | 旧的 Cookie 发现/解密层，保留供诊断对照 |
| `src/acp.js` | 会话客户端：控制信封、`join`/`new_prompt`、事件归一化 |
| `src/local-tools.js` | 本地工具协议：渲染工具表、增量解析调用块 |
| `src/bridge.js` | 回环 HTTP 桥（OpenAI 兼容 → 会话协议） |
| `src/wsclient.js` | 无依赖的 RFC 6455 WebSocket 客户端（需要自定义握手头） |
| `src/sqlite.js` | 无依赖的只读 SQLite 读取器（供 `auth.js` 用） |
| `src/bin.js` | `doctor` / `status` 诊断 CLI |
| `lib/client.js` | 浏览器侧设置卡片（`window.__ModuleLoader__` 自注册脚本，不需打包） |

---

## 发布

发布由 **tag 驱动**：推一个 `v*` 标签，GitHub Actions 自动跑测试、发布 npm
并建 Release。

```bash
npm run release        # 测试 -> bump patch -> 打 tag -> 推送
```

一次性的 secret 配置与完整说明见 [`docs/RELEASE-CI.md`](docs/RELEASE-CI.md)。
合并代码不会发布——npm 的版本号一旦发布不可覆盖，所以「发布」必须是一次显式声明。

## 开发

```bash
cd dsh-connect-qwenwork
npm test
```

九个套件、**181** 个用例，全部不联网、不依赖 npm 包。

| 套件 | 用例 | 覆盖 |
|---|---|---|
| `wsclient.test.mjs` | 13 | 握手、分片、控制帧、掩码、超大帧、UTF-8 校验 |
| `sqlite.test.mjs` | 32 | 头部、序列类型、rowid、溢出页、损坏输入 |
| `bridge.test.mjs` | 17 | token 鉴权、SSE 顺序、finish_reason、错误路径、标题请求就地答 |
| `acp.test.mjs` | 47 | 控制信封、事件归一化、流式时序、遗留 idle、断线、线上字节预算、脚手架过滤、起名请求识别 |
| `e2e.test.mjs` | 6 | 假会话上游 → 真客户端 → 真桥 → OpenAI 客户端 |
| `auth.test.mjs` | 19 | Cookie 组头、主机匹配、路径、失败分类 |
| `host.test.mjs` | 25 | `apply()` 的 provider 注册、pi-ai profile 契约、重启桥/快捷重启路由、目录、模型发现 |
| `card.test.mjs` | 20 | 状态路由脱敏；`lib/client.js` 真实执行；字段名/路径对账 |
| `cli.test.mjs` | 2 | CLI 模块顶层求值、help 里的子命令与实现对账 |

两个值得单独说的：

- `host.test.mjs` 需要 `@earendil-works/pi-ai` 等宿主依赖才**能真正注册**。
  测试用 `test/fixtures/stubs` 里形状一致的桩包，运行前后自动链接/拆除
  （`tools/link-test-stubs.mjs`），跑完不留会骗过 `pnpm install` 的 `node_modules`。
- `cli.test.mjs` 覆盖 `bin.js` ——那是**用户跑的第一条命令**，且它引用的函数名没有编译期保障。
  本会话里真的发生过：Host 把 `readSession`/`verifySession` 换成 `readCredential`/
  `verifyCredential` 后，`bin.js` 还在调旧名字，`doctor` 一跑就抛；没有测试
  覆盖到它，因为其它套件根本不碰 CLI。
- `card.test.mjs` 里有两条**字段名对账**测试：把 `lib/client.js` 当文本读，
  取出它引用的配置字段与状态字段，跟 Host 的 schema/状态文档逐个比。这类
  bug（Host 改名、卡片没跟上）会**静默**渲染成"未登录"，没有任何报错——
  值得钉死。

## 许可

MIT
