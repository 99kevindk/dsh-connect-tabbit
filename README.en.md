# dsh-connect-tabbit

[![license](https://img.shields.io/badge/license-MIT-4D6BFE?style=flat-square)](LICENSE)
[![dsh plugin](https://img.shields.io/badge/dsh-plugin-4D6BFE?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![tabbit](https://img.shields.io/badge/tabbit-models-F07B2E?style=flat-square)](https://web.tabbit.com)
[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[中文](README.md) | English

Connects the **Tabbit** models signed in on this machine to [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). Once installed, Tabbit models appear in the DSH model selector and can be used for chat directly. Each model shows the credit multiplier reported by upstream, and the plugin provides a read-only usage reading.

![Tabbit models in the DeepSeek Harness model selector, each row showing its upstream credit multiplier](docs/preview.svg)

> Inspired by the approach in [dingminhua/dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) (MIT): treat a third-party browser session as the credential, build the model list from the upstream catalog, and map upstream streaming events onto DSH's `StreamChunk`.
> The two protocols, however, are **entirely different**. WorkBuddy exposes an OpenAI-compatible endpoint, so a local shim plus pi-ai forwards it. Tabbit has **no** OpenAI-compatible endpoint, so this plugin implements its "room + run + SSE" protocol directly and emits `StreamChunk` natively — no shim, no pi-ai, and no peer dependencies.

## What it is

A DSH bundle plugin, plain JavaScript with no build step:

```
dsh-connect-tabbit/
├── index.js            # entry: adapter / catalog / discovery, refresh, read-only status route
├── cordis.patch.yml    # inserts one loader row
├── package.json
├── lib/
│   ├── auth.js         # credentials: env → browser cookie DB → tabbit-cli
│   ├── protocol.js     # Tabbit protocol: create room, submit run, parse SSE, catalog, usage
│   ├── adapter.js      # event → DSH StreamChunk mapping (the core)
│   └── schema.js       # minimal Standard Schema for Cordis Config validation
├── locale/{zh,en}.json # plugin card title and description
├── icon.svg
└── docs/               # detail page, preview image, privacy notes
```

## Install with an agent (one-paste prompt)

Copy the whole block below to your coding agent (DSH, Claude Code, Codex, Cursor, any agent that can run commands). It will install and verify the plugin itself.

````markdown
Install and verify the DSH plugin dsh-connect-tabbit for me.

Background: this plugin connects the Tabbit models signed in on this machine
to DeepSeek Harness. It reuses the local Tabbit session, needs no API key,
and never uploads credentials.

Work through these steps in order. If a step fails, stop and show me the
exact error; do not skip ahead:

1. Check prerequisites
   - Is DSH installed? `dsh --version`
   - Is Tabbit signed in? If there is no TABBIT_TOKEN env var, make sure the
     Tabbit browser is running (the plugin reads the session through its CLI).

2. Install the plugin (prefer a local directory if you have one)
   - Local: `dsh plugin --profile <profile> add <local-path>`
   - GitHub: `dsh plugin --profile <profile> add github:99kevindk/dsh-connect-tabbit`
   Replace <profile> with the real profile name (usually desktop or web).

3. Restart DSH so it loads the new plugin.

4. Verify (you must see ok=True)
   `Invoke-WebRequest http://127.0.0.1:<dsh-port>/plugins/dsh-connect-tabbit/status -UseBasicParsing`
   The response should contain:
   - `ok` is true
   - `credential.source` has a value (cli / env / cookie)
   - `models` lists several models (25 is normal)

5. Select a Tabbit model in the DSH model selector and send "reply with: ok".
   Confirm you get a reply. Picking Default (x0) costs no credits.

6. Report back: which version was installed, what credential.source is,
   the model count, and whether the test chat succeeded.

Notes:
- Do not modify anything under the plugin's lib/
- Never print tokens or cookies to logs or to me
- On 429, that is an upstream short-window limit: wait 60 seconds. Do not retry in a loop.
````

## Install

```bash
dsh plugin --profile <your-profile> add C:/path/to/dsh-connect-tabbit
```

Restart `dsh` (or reopen Desktop) afterwards. You can also use **Plugins → Add plugin** with a local directory.

From GitHub once published:

```bash
dsh plugin --profile <your-profile> add github:99kevindk/dsh-connect-tabbit
```

## Requirements

The **Tabbit browser must be signed in** on this machine. The plugin resolves credentials in this order:

| Order | Source | When it works |
| --- | --- | --- |
| 1 | env `TABBIT_TOKEN` + `TABBIT_USER_ID` | Always (explicit wins) |
| 2 | the browser profile's cookie database | **Tabbit fully quit** (the file is locked while it runs) |
| 3 | the official `tabbit-cli` | Tabbit **running** (the CLI reads the decrypted value from the open page) |

In practice path 3 is what happens, with no manual configuration.

## Verify it works

```powershell
Invoke-WebRequest http://127.0.0.1:<dsh-port>/plugins/dsh-connect-tabbit/status -UseBasicParsing
```

The response carries `credential.source` (where the credential came from), `models` (upstream models and multipliers), and `usage`. A real sample:

```
ok=True provider=tabbit
credential: {"source":"cli"}
models=25
usage: {"memberLevel":"standard","usagePercentage":"3.99%","cycleStart":"2026.11.30","cycleEnd":"2026.12.07"}
```

## What this is

A bridge that brings the **models you are already signed in to in the Tabbit browser** into DSH. Tabbit is itself an AI agent product shipping 25 built-in models (Default, GLM, Qwen, Kimi, DeepSeek, Doubao, MiniMax, MiMo, LongCat and more) that are normally only usable inside Tabbit's own UI. With this plugin they appear in the DSH model selector and chat like any other provider.

### Who it is for

- You already have a Tabbit account and want to reuse its model allowance in your own workflow
- You want another set of models in DSH without buying a separate API key
- You want Tabbit's **Default** tier (x0, measured at zero consumption) as an everyday model

### Typical uses

| Scenario | What to pick |
| --- | --- |
| Everyday chat and writing | Default (x0), no credit change |
| Stronger reasoning | GLM-5.4 / Qwen4-Max, billed at real upstream rates |
| Long context | the Kimi family |
| Checking remaining credit | the plugin card readout, or `GET /status` |

### How cost actually works

This is the most misunderstood part, so it gets its own section.

**The multiplier does not determine actual consumption.** Measured per tier on the same question:

```
Default      x0    consumed 0.00%
DeepSeek     x0.2  consumed 0.38%
GLM-5.4      x0.6  consumed 0.38%
Kimi-K3      x1.5  consumed 0.37%
```

Real cost comes from **reasoning tokens per turn**, not from the tier. So:

- Default is the only confirmed zero-cost option (the only x0 model)
- Other models consume similarly; pick for capability, not to save credit
- Long histories keep billing — the plugin already sends everything on the first turn and only the increment afterwards (measured: 10941 chars down to 27)

## What it does

- **Reuses the local session**: no OAuth, no pasting an API key.
- **Lists every upstream model**: read from Tabbit's own `model_config` catalog (`scene=chat`, 25 models). It must be `chat`, not `agent` — the agent scene returns only 6.
- **Shows credit multipliers**: taken verbatim from upstream `display_multiplier`, never hard-coded or guessed. `×0` is treated as free.
- **Streams reasoning**: upstream thinking tiers map to model reasoning tiers; reasoning arrives as its own block, never mixed into the reply.
- **Read-only usage**: membership tier, percentage used this cycle, billing period.
- **Per-model selection**: `selected_model` uses `model_key` (`mdl_…` or `default`), so the model actually switches.
- **Room reuse**: one upstream room per session, so context carries over and only increments are sent.

## Tool calls (0.2.0 and later)

Tabbit's chat endpoint has **no** function-calling channel; it only sends and receives text. Tool calls
therefore travel as a **text protocol**: the model writes a structured envelope in its reply, the plugin
parses it into DSH `tool-call-delta` chunks, and the host executes the call.

```text
<dsh_function_call>{"name":"read","arguments":{"file_path":"package.json"}}</dsh_function_call>
```

Long string arguments (source code, shell commands, Windows paths) use CDATA and need **no escaping**:

```text
<dsh_function_call name="write"><dsh_arguments>{"file_path":"a.py"}</dsh_arguments><dsh_string name="content"><![CDATA[print("hi")]]></dsh_string></dsh_function_call>
```

Two JSON repairs (raw control characters, unescaped quotes) run only after a strict parse has already
failed, and the result still goes through full validation — a repair can never smuggle through a call
the strict path would reject.

Measured round trip (2026-12-01): model `write` → 13 bytes really written to disk → `read` returned
the original text → clean finish.

## Long context

Requests above 18,000 characters use the official **document attachment** flow
(presign → PUT → complete): the full context is uploaded as an attachment and the message body keeps
only the current request. If the upload fails the plugin falls back to truncation and records it in the
trace rather than failing the turn. Measured: a 28.1K body uploaded successfully.

## Accounts and check-in

- **Account pool**: multiple saved accounts, health-based ordering, failure cooldown, automatic rotation (off by default).
- **Daily check-in**: reads state before claiming, then re-reads to confirm.

## Token accounting

A local estimate ledger, explicitly marked `estimated`. **It is not a bill**: Tabbit's `run_completed`
carries no official token counters, so these numbers are operational readings only and are never
presented as official usage.

## Long-task continuation

Detects turns that end with only a promise and no tool call (for example "next I will write the file"
while nothing happened) and continues them within a bound of 2 attempts. Real completion reports,
requests for user input, and optional suggestions all pass through untouched.

## What it does not do

- **No image upload.** The catalog marks `supports_images`, but this version sends text only; image blocks in history become a one-line placeholder rather than being silently dropped.
- **Never writes the session.** Credentials are read-only, never modified, never written to config or logs.
- **Starts no extra process.** A pure-JavaScript native adapter: no local gateway, no shim, no peer dependencies.
- **No image upload.** The catalog marks `supports_images`, but this version sends text only; image blocks in history become a one-line placeholder rather than being silently dropped.
- **Never writes the session.** Credentials are read-only, never modified, never written to config or logs.

## FAQ

**Q: No Tabbit models in the selector after installing?**
Check whether `/status` reports `ok=true`. If `models` is empty, the credential was not resolved — make sure the Tabbit browser is running (the plugin reads the session through its CLI).

**Q: 429?**
That is an upstream account-level short-window limit, not quota exhaustion. The plugin holds a 60-second local cooldown and does not touch upstream during it. Wait a minute; do not retry in a loop.

**Q: 409 "already has an active run"?**
The upstream room has not finished the previous turn. The plugin waits ~1.2s for it to settle and falls back to a fresh room on conflict. If it persists, restart DSH.

**Q: The reply is empty?**
Early versions treated "reasoning only, no reply" as success. It now reports `EMPTY_RESPONSE` explicitly and suggests rephrasing.

**Q: Credit drains fast?**
Check whether you are using a paid model with a long history. Default (x0) consumes nothing.

**Q: Do credentials expire?**
Yes. The JWT lasts about 7 days. Afterwards requests fail with `AUTH`; sign in to Tabbit again.


## Architecture notes

### Why there is no shim

The WorkBuddy route needs a local HTTP shim because its upstream is "OpenAI-like but not compatible", so a pi-ai OpenAI client has to bridge it. Tabbit has no OpenAI endpoint (`/proxy/v1/chat/completions` and friends all 404), so bridging is impossible. Writing a native adapter removes an HTTP server, a translation layer, and a dependency set.

### Protocol

| Purpose | Endpoint |
| --- | --- |
| Create session | `POST /panel/session` → `chat_session_id` |
| Submit input | `POST /api/v3/chat/rooms/{room}/runs` → `run_id` |
| Stream events | `POST /api/v3/chat/rooms/{room}/join` (SSE) |
| Model catalog | `GET /proxy/v1/model_config/models?scene=chat` |
| Usage | `GET /api/commerce/quota/v1/usage` |

Event flow: `user_message_created` → `assistant_message_started` → (`event_message_chunk`/`thinking`) → (`assistant_message_delta`) → `assistant_message_finished` → `run_completed`.

### Chunk mapping

`adapter.js` maps those semantic events onto DSH `StreamChunk`:

```
reasoning → block-start(reasoning, index=N) + reasoning-delta* + block-end(N)
text      → block-start(text,      index=N) + text-delta*      + block-end(N)
finish    → finish{kind:'stop'}            (no chunks after this)
```

All blocks share one globally increasing index — see the pitfall below.

## Three costly pitfalls

### 1. A duck-typed adapter must supply `LlmAdapter`'s default methods

The host unconditionally calls `adapter.imageRequestPricing(...)` and `adapter.imageRequestTarget(...)` (on model switch and context compaction). A class extending `LlmAdapter` inherits them; a plain object must implement them, or you get `this.adapters.get(...).adapter.imageRequestPricing is not a function`, which looks like "the model list is fine but selecting one fails". `verify.mjs` has a check for exactly this.

### 2. Block `index` must be globally unique

The first version kept a separate counter for reply and reasoning, both starting at `-1` and both reaching `0`, so the two blocks collided: `BlockAssembler` ignores a `block-start` with a duplicate index, and later `text-delta`s falling into the already-closed reasoning block were dropped — **reasoning present, reply entirely missing**. Only the host's real `BlockAssembler` reveals this; the adapter's own output looks correct.

### 3. Don't build history with `Assistant:` / `System:` labels

Those English role labels made Tabbit treat the prompt as its own earlier tool context and call its internal `agent_v2_subagent`, producing a turn with reasoning only and no reply. Using `助手：` / `系统：` / `工具结果：` fixed it.

### 429 must not be auto-retried

Tabbit's 429 is an **account-level short-window limit**, not quota exhaustion. The first version classified it as `RATE_LIMIT`, which the host retries in place: five retries, five more 429s, and the user saw "still failing after 5 retries". It is now a non-retryable `QUOTA` with a 60-second local cooldown that fails fast without touching the network.

## Known limitations

- **Unofficial interface**: this uses Tabbit's own web endpoints. Upstream may change at any time; compatibility is not guaranteed. Changes surface as explicit errors, never silent wrong results.
- **Context length is an estimate**: Tabbit does not publish per-model context windows, so a conservative 200k is used. If upstream is smaller, long sessions truncate upstream first.
- **No generated settings form**: `Config` uses a minimal Standard Schema (only `~standard`, deliberately no `toJSON`), so the host does not render a form. The plugin runs on defaults.
- **Credentials expire**: the JWT has a lifetime (about 7 days). Afterwards `credential.source` still resolves but requests fail with `AUTH`; sign in to Tabbit again or trigger a `loader/volatile-update` to refresh.

## Privacy

The plugin does not collect, upload, or store your credentials. It reads the Tabbit session already on this machine and uses it to call your own Tabbit account. See [docs/PRIVACY.md](docs/PRIVACY.md). Run `node scripts/check-pii.mjs` before publishing; it fails on any UUID, email, phone number, JWT, user path, hard-coded token, or private key.

## License

MIT. Upstream interfaces and trademarks belong to Tabbit; this project is not affiliated with Tabbit.

---

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
