# Changelog

本文件记录可见的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

### 修复（Round 8）

- **账号池曾是空壳**：`pool` 只用于管理和展示，`credential()` 从不读它。
  现在池开启时真的按健康度选号，账号级失败（401/403/429）会让该号冷却，
  非账号级失败（格式错、空回复）不会误冷却好号；全冷却时回落到本机登录态。
- **签到端点全错**：按 `/api/activity/v1/activities/<key>/status` 猜的路径全部 404。
  从网页 bundle（`26793.67194027edd21198.js`）读出真实端点：
  `GET /api/commerce/activity/v1/sign-in/status?scene_codes=desktop_pet`，
  `POST /api/commerce/activity/v1/sign-in`，body 必须带 `request_no`（缺了 422）。
  实测签到成功，二次确认通过。

### 修复（Round 9）

- **国际版实际不可用**：`protocol.js` 仍把源写死成 `web.tabbit.com`，
  `region: 'global'` 的对话、用量、建房间、签到、附件上传全部打到国内域名。
  现在六处都跟随凭据的版本选源；`verify-editions.mjs` 用拦截 fetch 的方式
  断言国际版请求里不出现 .com 域名。
- **新增接线审计**（`verify-wiring.mjs`）：逐条检查九个功能是否真的接在
  执行路径上，并反向检查三个旧缺陷（写死源、trace 报错值、settings.section
  缺 label）不再复现。起因是账号池曾经「功能齐全但从不被调用」这类空壳问题，
  单元测试抓不到。

### 测试（Round 10）

- **客户端渲染测试加深**（`verify-client-render.mjs`，26 项）：上一版只测
  「加载中」首帧，那是一小段代码；真正复杂的是 status 拿到数据后的渲染分支。
  现在用带状态的 React 桩（`useState` 真的存值、`useEffect` 真的执行），
  覆盖完整数据、未登录、缺 usage、空模型、账号冷却、错误、四种签到状态，
  逐一断言不抛错且输出含预期文本。
- 测试套件增至 12 套。

## [0.2.1] - 2026-12-04

### 修复

- **cookie-db 凭据静默变乱码**：Tabbit 新版用 Chromium App-Bound 加密 cookie，AES-GCM 的 authTag 校验仍能通过，但解出的是二进制封装，`,toString('utf8')` 得到含 U+FFFD（65533）的废值。原代码不校验就去请求，表现为「已登录、模型 (0)、目录报 Cannot convert argument to a ByteString ... 65533 > 255」。现在 `readFromCookieDb` 在返回前校验凭据必须是纯可见 ASCII，不合格就抛错，由 `resolveTabbitCredential` 自动回落到官方 `tabbit-cli` 路径。
- 该问题同时会污染账号池（显示 `cookie-db-<乱码>`），修复后账号池不再写入无效凭据。

## [0.2.0] - 2026-12-01

对齐 `maoyaoweii/dsh-connect-tabbit` 的能力面，新增：

### 新增

- **工具调用**（`lib/tool-protocol.js`）：把 `<dsh_function_call>` 文本信封解析成 DSH 的
  `tool-call-delta`。长字符串参数走 CDATA（`<dsh_string>`），源码与命令不需要转义。
  两道 JSON 修复（裸控制字符、未转义引号）只在严格解析失败后启用。
- **长上下文文档附件**（`lib/attachment.js`）：请求超过 18K 字符时走官方
  presign → PUT → complete 流程，把完整上下文作为文档附件上传，不再截断。
  字段名 `original_filename` / `content_type` 是逐个 422 实测补出来的。
- **账号池**（`lib/account-pool.js`）：多账号保存、健康度排序、失败冷却、自动换号。
- **每日签到**（`lib/checkin.js`）：先读状态再领取，领完二次确认。
- **Token 统计**（`lib/token-usage.js`）：本地估算账本，明确标注 `estimated`，
  不冒充官方账单。
- **模型上下文长度**（`lib/model-context.js`）：优先读上游结构化字段，其次说明文本，
  最后保守默认。实测识别出 6 个 1M 模型。
- **长任务续接**（`lib/continuation.js`）：识别「只有承诺、没有工具调用」的结束，
  有界续接（最多 2 次），真实完成报告不会被强行继续。
- **国际版**：`TABBIT_EDITIONS` 支持 `web.tabbit.com` 与 `web.tabbit.ai`，
  凭据按域名分别解析。
- **设置卡片**（`client/client.js`）：`settings.section` 一张卡片，显示登录、额度、
  模型、Token、账号池、签到。
- **统一测试入口**（`run-all.mjs`）：6 套测试一键跑完。

### 修复

- `webServer.register` 的 `resource` 形式只支持 GET/HEAD，POST 必须用 `handler`
  自己接管 req/res。
- 附件上传的 `TABBIT_ORIGIN` 曾写死国内域名，国际版会把上传打到错误主机。

### 实测记录（2026-12-01）

- 工具往返：模型 `write` → 真实写入 13 字节 → `read` 读回原文 → 正确收尾。
- 附件上传：28.1K 正文上传成功，返回 `file_id`。
- 工具调用：`write({"file_path":...,"content":...})` 参数完整，协议无泄漏。


## [0.1.0] - 2026-12-01

首个可用版本。

### 新增

- 把本机已登录的 Tabbit 模型接入 DeepSeek Harness 的模型选择器。
- 凭据三档解析：环境变量 → Chromium cookie 库（v10/v11 AES-GCM + Windows DPAPI）→ 官方 `tabbit-cli`。
- 按上游目录列出全部 25 个模型，逐个标注积分倍率；`×0` 标为免费。
- 思考过程映射为独立推理块，与正文分开；正文与推理的 block index 全局唯一。
- 只读积分用量读数：会员档位、本期已用百分比、计费周期。
- 只读状态路由 `GET /plugins/dsh-connect-tabbit/status`，仅回环可访问。
- 插件详情页配图与中英文案。

### 修复

- **首轮发送量过大导致上游拒绝**：system prompt 只在房间首轮发送，之后每轮只发增量（实测 10941 → 27 字符）；单轮仍有 18K 字符上限，超出即截断并在回复里说明。
- **HTTP 409「already has an active room run」**：上游收到 `run_completed` 后房间尚未收尾，紧接着提交下一轮会冲突。加约 1.2 秒收尾等待，仍冲突时自动换新房间重试。
- **空回复被当作成功**：改为明确报 `EMPTY_RESPONSE`，而不是返回一条空消息。
- **429 被误判为额度耗尽**：按 `code:492` 区分「输入超限」与「额度用尽」，前者报 `INVALID_REQUEST`，后者报 `QUOTA` 且不做原地重试。
- **模型列表不完整**：早期版本按 `display_multiplier === 0` 只暴露免费档，实测各档实际消耗都是 0.37–0.38%，倍率并不决定消耗，遂改为暴露上游全部模型。

### 已知限制

- 不下发工具调用：Tabbit 的对话协议里没有与 DSH `tool-call` 对齐的通道。
- 不上传图片：目录里标了 `supports_images`，但这一版只发文本。
- 上游按输入 token 计费，长对话的历史会持续消耗额度；不同模型的实际消耗差异远小于倍率标示的差异。
