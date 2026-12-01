# dsh-connect-tabbit

[![license](https://img.shields.io/badge/license-MIT-4D6BFE?style=flat-square)](LICENSE)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4D6BFE?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![tabbit](https://img.shields.io/badge/tabbit-models-F07B2E?style=flat-square)](https://web.tabbit.com)
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

把本机已登录的 **Tabbit** 模型接入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）。装上之后，Tabbit 的模型会出现在 DSH 的模型选择器里，可以直接用来对话；每个模型标出上游给的积分倍率，插件还提供一个只读的积分用量读数。

![Tabbit 模型出现在 DeepSeek Harness 模型选择器里，每行标注上游积分倍率](docs/preview.svg)

> 参考了 [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT）的接入思路：把第三方登录态当作凭据、按上游目录动态生成模型列表、把上游流式事件映射成 DSH 的 `StreamChunk`。
> 但两者**协议完全不同** —— WorkBuddy 有 OpenAI 兼容端点，用「本地 shim + pi-ai」转发即可；Tabbit **没有** OpenAI 兼容端点，所以这里自己实现了它的「房间 + run + SSE」协议，直接原生产出 `StreamChunk`，不需要 shim、不需要 pi-ai、也没有任何 peer 依赖。

## 装什么

一个 DSH bundle 插件，主体是纯 JavaScript（无构建步骤）：

```
dsh-connect-tabbit/
├── index.js            # 插件入口：注册适配器 / 目录 / 发现，刷新目录，挂只读状态路由
├── cordis.patch.yml    # 插入一条 loader 行
├── package.json
├── lib/
│   ├── auth.js         # 凭据：env → 浏览器 cookie 库 → tabbit-cli
│   ├── protocol.js     # Tabbit 协议：建房间、提交 run、解析 SSE、拉目录与用量
│   ├── adapter.js      # 事件 → DSH StreamChunk 的映射（核心）
│   └── schema.js       # 极小的 Standard Schema，供 Cordis 校验 Config
├── locale/{zh,en}.json # 插件卡片标题与描述
├── icon.svg
├── docs/
│   ├── DETAIL.md       # 插件详情页（单图）
│   ├── preview.svg     # 详情页配图
│   └── PRIVACY.md      # 隐私说明
├── scripts/check-pii.mjs  # 发布前脱敏检查
└── marketplace/index.json # 供 DSH「添加索引源」使用
```

## 让智能体帮你安装（一键提示词）

把下面整段复制给你的智能体（DSH / Claude Code / Codex / Cursor 等任何能执行命令的编码智能体），它会自己完成安装与验证。

````markdown
帮我安装并验证 DSH 插件 dsh-connect-tabbit。

背景：这是把本机已登录的 Tabbit 浏览器模型接入 DeepSeek Harness 的插件。
它复用本机 Tabbit 登录态，不需要 API key，也不会上传任何凭据。

请按顺序执行，每步失败就停下并把错误原文告诉我，不要跳过：

1. 确认前提
   - 检查本机是否装了 DSH：`dsh --version`
   - 检查 Tabbit 是否已登录：若无 `TABBIT_TOKEN` 环境变量，
     确认 Tabbit 浏览器正在运行（插件会通过它的 CLI 读登录态）

2. 安装插件（二选一，优先用你本地已有的目录）
   - 本地目录：`dsh plugin --profile <profile> add <本地路径>`
   - GitHub：`dsh plugin --profile <profile> add github:99kevindk/dsh-connect-tabbit`
   把 <profile> 换成实际的 profile 名（常见是 desktop 或 web）

3. 重启 DSH，让它加载新插件

4. 验证（必须看到 ok=True）
   `Invoke-WebRequest http://127.0.0.1:<dsh端口>/plugins/dsh-connect-tabbit/status -UseBasicParsing`
   期望返回里包含：
   - `ok` 为 true
   - `credential.source` 有值（cli / env / cookie 之一）
   - `models` 里有多条模型（正常是 25 条）

5. 在 DSH 的模型选择器里选中一个 Tabbit 模型，发一句「只回复：ok」，
   确认能收到回复。选 Default（×0）不会消耗额度。

6. 把结果告诉我：安装了哪个版本、credential.source 是什么、
   模型数量、以及测试对话是否成功。

注意：
- 不要修改插件的 lib/ 下任何文件
- 不要把 token 或 cookie 打印到日志或发给我
- 如果 429，是上游短时限流，等 60 秒再试，不要连续重试
````

## 安装

```bash
dsh plugin --profile <你的 profile> add C:\path\to\dsh-connect-tabbit
```

装完重启 `dsh`（或重开 Desktop）。也可以在 **插件** 面板用「添加本地目录」指向这个文件夹。

从 GitHub 安装：

```bash
dsh plugin --profile <你的 profile> add github:99kevindk/dsh-connect-tabbit
```

## 使用前提

本机 **Tabbit 浏览器已登录**。插件会按这个顺序取凭据：

| 顺序 | 来源 | 什么时候生效 |
| --- | --- | --- |
| 1 | 环境变量 `TABBIT_TOKEN` + `TABBIT_USER_ID` | 总是（手动指定优先） |
| 2 | 浏览器 profile 的 cookie 库 | **Tabbit 已完全退出**时（运行中该文件被独占锁定） |
| 3 | 官方 `tabbit-cli` | Tabbit **开着**时（CLI 从已登录页面读明文） |

实测最常见的情况是走第 3 条，无需任何手工配置。

## 验证它真的在工作

```powershell
Invoke-WebRequest http://127.0.0.1:<dsh 端口>/plugins/dsh-connect-tabbit/status -UseBasicParsing
```

返回里有 `credential.source`（凭据从哪来）、`models`（上游模型与倍率）、`usage`（积分用量）。实测样例：

```
ok=True provider=tabbit
credential: {"source":"cli"}
models=25
usage: {"memberLevel":"standard","usagePercentage":"3.99%","cycleStart":"2026.11.30","cycleEnd":"2026.12.07"}
```

## 项目说明

### 这是什么

一个把 **Tabbit 浏览器里已登录的模型**接进 DSH 的桥。Tabbit 本身是个 AI Agent 产品，内置了 25 款模型（Default、GLM、Qwen、Kimi、DeepSeek、Doubao、MiniMax、MiMo、LongCat 等），这些模型平时只能在 Tabbit 自己的界面里用。装上这个插件后，它们会出现在 DSH 的模型选择器里，和其他提供者一样直接对话。

### 适合谁

- 已经有 Tabbit 账号、想在自己的工作流里复用它的模型额度
- 想在不额外买 API key 的前提下，给 DSH 多挂一组模型
- 需要把 Tabbit 的 **Default** 档（×0，实测不消耗额度）当日常模型用

### 典型用法

| 场景 | 怎么做 |
| --- | --- |
| 日常对话、写作 | 选 Default（×0），额度不变 |
| 需要更强推理 | 选 GLM-5.4 / Qwen4-Max，消耗按上游实际计算 |
| 需要长上下文 | 选 Kimi 系列 |
| 看还剩多少额度 | 看插件卡片的用量读数，或 GET `/status` |

### 成本是怎么回事

这是最容易误解的一点，值得单独说：

**倍率不决定实际消耗。** 逐档实测同一条问题：

```
Default      ×0    消耗 0.00%
DeepSeek     ×0.2  消耗 0.38%
GLM-5.4      ×0.6  消耗 0.38%
Kimi-K3      ×1.5  消耗 0.37%
```

真正的成本来自**每轮的思考 token**，与档位无关。所以：

- Default 是唯一确定不消耗的（是唯一 ×0 的模型）
- 其他模型消耗相近，选哪个主要看能力而非省额度
- 长对话的历史会持续计费 —— 插件已做到「首轮发全部、之后只发增量」，实测从 10941 字符降到 27 字符

### 它做什么

- **复用本机登录态**：不启动 OAuth，不要粘贴 API key。
- **列出上游全部模型**：按 Tabbit 自己的 `model_config` 目录读取（`scene=chat`，25 个）。注意必须用 `chat` 而不是 `agent`：agent 场景上游只回 6 个。
- **标注积分倍率**：倍率完全由上游 `display_multiplier` 给出，插件不写死不猜。`×0` 视为不消耗（标「免费」）。
- **透传思考内容**：上游思考档位映射为模型的推理档位；思考作为独立推理块流入，与正文互不混淆。
- **只读积分用量**：会员档位、本期已用百分比、计费周期。
- **按模型选**：`selected_model` 用 `model_key`（`mdl_…` 或 `default`），确保真的切换了模型。
- **房间复用**：同一会话复用同一上游房间，上下文自然延续，且只发增量。

### 工具调用（0.2.0 起）

Tabbit 的对话接口**没有** function calling 通道，只收发文本。所以工具调用走**文本协议**：
模型在正文里写出结构化信封，插件解析后转成 DSH 的 `tool-call-delta`，交给宿主执行。

```text
<dsh_function_call>{"name":"read","arguments":{"file_path":"package.json"}}</dsh_function_call>
```

长字符串参数（源码、命令、Windows 路径）走 CDATA，**不需要转义**：

```text
<dsh_function_call name="write"><dsh_arguments>{"file_path":"a.py"}</dsh_arguments><dsh_string name="content"><![CDATA[print("hi")]]></dsh_string></dsh_function_call>
```

两道 JSON 修复（裸控制字符、未转义引号）只在严格解析失败后启用，修完仍要过完整校验，
所以修复不可能把本该被拒的调用偷偷放行。

实测闭环（2026-12-01）：模型 `write` → 真实写入 13 字节 → `read` 读回原文 → 正确收尾。

### 长上下文

请求超过 18,000 字符时走官方**文档附件**流程（presign → PUT → complete），
把完整上下文作为附件上传，输入框只留当前请求。附件失败时退回截断并记进 trace，
不让整轮失败。实测 28.1K 正文上传成功。

### 多账号与签到

- **账号池**：多账号保存、健康度排序、失败冷却、自动换号（默认关闭）。
- **每日签到**：先读状态再领取，领完二次确认。

### Token 统计

本地估算账本，明确标注 `estimated`。**不是账单**：Tabbit 的 `run_completed`
不返回官方 token 计数，所以这些数字只用于运维观察，绝不冒充官方用量。

### 长任务续接

识别「只有承诺、没有工具调用」的结束（例如「接下来我会写入文件」却什么都没做），
有界续接最多 2 次。真实的完成报告、需要用户输入、可选建议都放行，不强行继续。

### 它不做什么

- **不上传图片**。目录里虽标了 `supports_images`，这一版只发文本；历史里的图片块会变成一行占位说明，不会静默丢弃。
- **不写登录态**。只读凭据，从不修改，也从不把 token 写进配置或日志。
- **不启动额外进程**。纯 JavaScript 原生适配器，没有本地网关、没有 shim、没有 peer 依赖。

## 常见问题

**Q：装上后模型选择器里没有 Tabbit 模型？**
先看 `/status` 是否 `ok=true`。如果 `models` 为空，是凭据没拿到 —— 确认 Tabbit 浏览器在运行（插件走它的 CLI 读登录态）。

**Q：报 429？**
是上游账号级短时限流，不是额度用尽。插件已有 60 秒本地冷却，冷却期内不会打上游。等一分钟再试，不要连续重试。

**Q：报 409「already has an active run」？**
上游房间上一轮还没收尾。插件已加 1.2 秒收尾等待，仍冲突会自动换新房间。若持续出现，重启 DSH。

**Q：回复是空的？**
早期版本会把「只有思考没有正文」当成成功。现在会明确报 `EMPTY_RESPONSE` 并提示换个问法。

**Q：额度掉得很快？**
检查是不是用了付费模型 + 长对话。改用 Default（×0）可以完全不消耗。

**Q：凭据会过期吗？**
会。JWT 约 7 天有效。过期后请求会以 `AUTH` 失败，重新登录 Tabbit 即可。


## 架构要点

### 为什么没有 shim

WorkBuddy 那条路需要本地 HTTP shim，是因为它的上游「像 OpenAI 但不兼容」，要用 pi-ai 的 OpenAI 客户端去凑。Tabbit 没有 OpenAI 端点（`/proxy/v1/chat/completions` 等全 404），凑不出来，所以直接写原生适配器 —— 少一个 HTTP 服务、少一层转换、少一组依赖。

### 协议

| 用途 | 端点 |
| --- | --- |
| 建会话 | `POST /panel/session` → `chat_session_id` |
| 提交输入 | `POST /api/v3/chat/rooms/{room}/runs` → `run_id` |
| 流式事件 | `POST /api/v3/chat/rooms/{room}/join`（SSE） |
| 模型目录 | `GET /proxy/v1/model_config/models?scene=chat` |
| 积分用量 | `GET /api/commerce/quota/v1/usage` |

事件流：`user_message_created` → `assistant_message_started` →（`event_message_chunk`/`thinking`）→（`assistant_message_delta`）→ `assistant_message_finished` → `run_completed`。

### chunk 映射

`adapter.js` 把上面的语义事件映射成 DSH 的 `StreamChunk`：

```
推理 → block-start(reasoning, index=0) + reasoning-delta* + block-end(0)
正文 → block-start(text,      index=1) + text-delta*      + block-end(1)
收尾 → finish{kind:'stop'}         （之后不再有任何 chunk）
```

**踩过的坑**：最初给正文和推理各留一个 index 计数器，两个都从 `-1` 起步、各自加到 `0`，于是两块撞在同一个 index 上 —— `BlockAssembler` 会忽略重复 index 的 `block-start`，而后续 `text-delta` 落到那个已被 `block-end` 封住的推理块上会被直接丢弃。表现是「推理在、正文整段消失」。现在所有块共用一条全局递增的 index。

这条 bug 只有用宿主真实的 `BlockAssembler` 才能发现 —— 单看适配器自己的输出是「正确」的。

### 为什么每轮重建上下文

DSH 每次请求发送**全量历史**（且 deep-frozen），而 Tabbit 的会话自带上下文。两者对齐需要增量同步，一旦某轮失败状态就会分叉。所以每轮新开房间、把历史拼进正文。代价是上游前缀缓存命中率低，收益是每次请求都能由 DSH 的会话日志完整重建 —— 符合 DSH 的「model-visible ⟺ logged」不变量。

### 为什么每轮重建上下文（已改为房间复用）

**初版**每轮新开房间、把整段历史压进正文。代价很高：上游前缀缓存不命中，且
被限流的概率随历史长度上升——实测就是这么撞上 429 的。

**现在**按 `sessionId` 复用上游房间，只发增量。实测同一房间第二轮只问「刚才
那个数字是多少」能答出第一轮给的 4242，第三轮还能继续算 4242+1。历史是只追加
的，所以用「已发送条数」作游标切分是安全的；历史变短或换模型时退回发送完整
历史并重开房间。

只有**拿到可见正文**才会把房间标记为可复用：一轮失败或空回复之后，房间状态与
DSH 侧已经对不上，下次重开更安全。

## 三个付出过代价的坑

### 1. 鸭子类型适配器必须补齐 `LlmAdapter` 的默认方法

宿主会无条件调用 `adapter.imageRequestPricing(...)` 与 `imageRequestTarget(...)`
（**切换模型 / 上下文压缩时**都会走）。用 `class extends LlmAdapter` 时这些由基类
提供；手写普通对象则必须自己实现，否则报
`this.adapters.get(...).adapter.imageRequestPricing is not a function`，表现为
「模型列表正常，一选中就失败」。`verify.mjs` 里有一条检查专门守这件事。

### 2. block 的 `index` 必须全局唯一

最初给正文和推理各留一个计数器，两个都从 `-1` 起步、各自加到 `0`，于是两块撞在
同一个 index 上：`BlockAssembler` 会忽略重复 index 的 `block-start`，后续
`text-delta` 落到已封住的推理块上被丢弃——**推理在、正文整段消失**。
这条只有用宿主真实的 `BlockAssembler` 才能发现，单看适配器自己的输出是"正确"的。

### 3. 别用 `Assistant:` / `System:` 标签拼历史

实测这两个英文 role 标签会让 Tabbit 误判这是它自己之前的工具上下文，转去调用
它内置的 `agent_v2_subagent`，整轮只有思考、没有正文。改用 `助手：` / `系统：` /
`工具结果：` 之后就正常了。

### 429 不应该被自动重试

Tabbit 的 429 是**账号级短时窗口限流**，不是额度耗尽。初版把它归类成 `RATE_LIMIT`
——宿主认可这个码并自动重试，于是 5 次重试全部再次 429，用户看到「重试了 5 次还是
失败」。现在归类成不可重试的 `QUOTA`，并记一个 60 秒本地冷却窗口：冷却期内直接
快速失败，一次网络都不发。

## 已知限制

- **接口非公开**：走的是 Tabbit 网页端自己的接口。上游随时可能改动，兼容性不由本项目保证；变动时会以明确错误失败，而不是静默返回错误结果。
- **上下文长度是估计值**：Tabbit 不公开每个模型的上下文窗口，这里用保守的 200k。若上游实际更小，长会话会在上游侧先被截断。
- **没有自动生成的设置页**：`Config` 用极小的 Standard Schema（只实现 `~standard`，刻意不提供 `toJSON`），宿主因此不渲染表单。功能按默认值运行。
- **凭据会过期**：JWT 有有效期（约 7 天）。过期后 `credential.source` 仍在，但请求会以 `AUTH` 失败；重新登录 Tabbit 或触发一次 `loader/volatile-update` 即可刷新。

## 许可

MIT。上游接口与商标归 Tabbit 所有，本项目与 Tabbit 官方无关。

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

