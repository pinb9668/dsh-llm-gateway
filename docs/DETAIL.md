# DSH LLM gateway

A local, OpenAI-compatible gateway that exposes **every model registered in DSH**
through `ctx.llm` — no upstream protocol is reimplemented here. Codex, the ChatGPT
desktop app and other OpenAI-compatible clients can use the models DSH already
knows about.

The gateway holds no credentials and never talks to a model upstream itself:
every request goes through `ctx.llm.stream()`, so credentials, retry policy,
token accounting and provider adapters stay inside DSH.

## Endpoints

- `GET /healthz` — liveness: `{ok, service, models}`; `models` counts visible entries.
- `GET /v1/models` — the model list; ids use the prefixes `deepseek/`, `buddy/`, `free/`.
  Entries also carry `context_length`, `max_output_tokens`,
  `reasoning_supported_efforts` and `reasoning_default_effort`.
- `POST /v1/chat/completions` — Chat Completions (streaming and non-streaming).
- `POST /v1/responses` — Responses API (streaming and non-streaming), used by Codex.
- `GET`/`POST /api/llm-gateway/*` — settings API served by the host's own web server,
  for the settings page (see Task notifications).

By default the server listens on `127.0.0.1:8392`. Configuration lives in the
bundle patch (`host`, `port`, `apiKey`, `maxBodyBytes`); the gateway does not define
a Config schema, so all values are read from the plugin config with defaults.
Unknown keys are ignored silently. `maxBodyBytes` defaults to 256 MiB: Codex resends
the whole history every turn, and image-heavy conversations get large quickly.

## Authentication and origin checks

Authentication is **off by default**, deliberately: existing clients (Codex,
SDKs, scripts) connect with no credentials, and upgrading a gateway should not
break them. The dangerous cases are covered by two checks that are on by default
instead — Host and Origin, below.

Turning it on takes one setting:

```yaml
config:
  requireAuth: true
```

An empty `apiKey` then generates a random key into `apiKeyFile` (default
`~/.dsh/dsh-llm-gateway.key`, mode `600`) and logs the path; clients send
`Authorization: Bearer <that key>`. Setting `apiKey` directly pins your own value.
The comparison uses `timingSafeEqual`, not an early-returning string compare.

Two more checks run before routing:

- **Host** must be in `allowedHosts`, which defaults to the loopback spellings
  with the configured port. A mismatch returns 421. This blocks DNS rebinding:
  an attacker's domain resolving to `127.0.0.1` makes the browser treat the
  request as same-origin.
- **Origin**, when present, must be in `allowedOrigins` (403 otherwise). Command
  line clients and SDKs normally send no Origin, so they are unaffected. An empty
  `allowedOrigins` means "no cross-origin callers" rather than "allow all".

The gateway sets no CORS headers and has no `OPTIONS` handler; to permit a
same-machine page, list it in `allowedOrigins` rather than loosening this.

## Grouped model ids

Codex's model selector shows the public id, so DSH internal provider ids are not
used as prefixes. Providers are grouped as:

| Providers | Prefix | Example id |
| --- | --- | --- |
| `deepseek-official`, `deepseek-account`, `deepseek-flash`, `deepseek-v4.1-flash`, `deepseek-v4.1-flash-free` | `deepseek/` | `deepseek/deepseek-flash` |
| `workbuddy`, `workbuddy-global` | `buddy/` | `buddy/deepseek-v4.1-flash` |
| everything else (the `our-free-model` aggregator lanes) | `free/` | `free/opencode/beam-free` |

If a model id already contains `/`, it is kept intact after the prefix, so
`opencode/beam-free` and `reflection/beam-free` do not collide.

The model catalog is cached for 10 seconds. A request resolves the wire id by
exact public id, then raw model id, then a `<provider>/<model>` split; a group
prefix is explicitly rejected as a provider. Two models sharing one group and the
same model id cannot be addressed — the exact match is ambiguous and the split
form is blocked by the prefix rule.

## Reasoning slots

Codex silently drops reasoning-effort names it does not know and then filters the
visible levels through a whitelist that excludes `none`, `max` and `minimal`. To
keep every upstream level reachable, the gateway never forwards raw level names.
It publishes a fixed five-name ladder —

```text
low → medium → high → xhigh → ultra
```

— with as many slots as the model declares levels, and maps slot *k* back to that
model's *k*-th real level. Models with more than five levels are sampled evenly
so both ends stay covered. `reasoning_supported_efforts` therefore lists slot
names, not upstream level names; sending a real level name (`none`, `max`) is not
mapped and simply selects no effort.

## Tool-call history

Responses `function_call` items are merged into the preceding assistant message
as tool-call blocks (`call_id` is preserved), and `function_call_output` becomes a
`role: tool` message with the matching `toolCallId`. Reasoning items are skipped
because their encrypted payloads are upstream-private. Developer messages are
kept as system prompts. This prevents the upstream 11148 "tool call records do
not match" error.

Chat Completions history is converted the same way: assistant `tool_calls`
become tool-call blocks and `role: tool` messages keep their `call_id`. Before
sending, the gateway repairs the pairing: calls without a result get an
`isError` placeholder, orphan tool results are dropped, and tool results are
moved directly behind the assistant that issued them. Empty text parts are padded
with a single space to avoid upstream 11151 "empty content".

## Images

Current-turn inline `data:image/…` and http(s) images are pulled out of the
message body, saved through `ctx.attachments.saveImage()` and re-sent as one
extra `user` message at the end of the turn, because Chat `tool` messages may not
carry image blocks. The message they came from keeps a short placeholder so it
does not become empty. Limits: 8 MB per image, `png` / `jpeg` / `webp` / `gif`, and a
15-second timeout when fetching a remote URL.

Images are re-sent **only for the current turn**, defined as the last `user`
message and everything after it. That keeps both images the user attached in
this request and screenshots the tools returned during this request, while
images from earlier turns are replaced with
`[image from an earlier turn: …, not attached to this request, you cannot see it]`.
Re-sending old images every turn used to burn the route image budget on stale
screenshots and, worse, let the model mistake them for something the user just
attached — it would then confidently describe a screenshot that this request
never contained.

## Image budget

DSH's pi-ai adapter caps one request at `maxRequestImages` (50) image occurrences and
`maxRequestImageBytes` (20 MiB) of accumulated base64. Over that it throws
`IMAGE_OFFLOAD_REQUIRED`, and `dsh-compaction-image-offload` recovers by recording an
`image/offload` event in the **session** and retrying. That recovery cannot work through
the gateway: every turn is a fresh HTTP request and the image blocks are rebuilt from the
wire history, so the same oversized request is reconstructed every time and the client
sees `stream disconnected before completion: ... N more oldest occurrence(s) must be
offloaded` on a loop.

The gateway therefore applies the same budget itself, deterministically within one
request: the oldest occurrences become `[image omitted: over the route image budget]`
until the request fits. Both limits are configurable (`maxRequestImages`,
`maxRequestImageBytes`), and the byte check keeps a 5% margin because the adapter
re-encodes each image to its own target before measuring. Omissions are recomputed per
request, not persisted, so an image that was omitted stays omitted only while the
history remains oversized.

## Errors

Upstream failures map to a status plus one actionable sentence:

| Upstream signal | Status | Code |
| --- | --- | --- |
| `ACCOUNT_QUOTA`, insufficient balance | 402 | `ACCOUNT_QUOTA` |
| `RATE_LIMIT`, 429, cooling down | 429 | `RATE_LIMIT` |
| `11148`, tool invocation mismatch | 400 | `TOOL_MISMATCH` |
| `11128`, unapproved channel | 400 | `CHANNEL_REJECT` |
| `11135`, invalid image | 400 | `IMAGE_INVALID` |
| `11115`, prompt too long | 400 | `PROMPT_TOO_LONG` |
| `11151`, empty content | 400 | `EMPTY_CONTENT` |
| anything else | 502 | upstream code or `UPSTREAM_ERROR` |

The first six plus `EMPTY_CONTENT` are deterministic, so the response carries
`x-should-retry: false` and `retry-after: 0`; 5xx and transport failures stay
retryable. That header only reaches non-streaming responses — once an SSE stream
has started, headers are already on the wire.

Non-streaming errors are shaped `{error: {message, type}}`; `type` is
`invalid_request_error`, `authentication_error`, `not_found_error`,
`server_error` or `upstream_error`. Streaming errors carry `message`, `type`,
`code` and `gateway_hint` in the event body.

A request body over `maxBodyBytes` (256 MiB by default) returns 413 with
`x-should-retry: false` and `retry-after: 0` — resending the same history is just
as oversized, and without that header Codex retries five times, re-uploading tens
of megabytes each round. The size is counted while reading, and the remaining bytes
are drained before the reply, so the client actually reads the 413 instead of a
broken pipe. Malformed JSON returns 400; a turn that produced reasoning but no text
returns 502 `empty_reasoning_only` so the client retries instead of receiving an
empty success.

Cached token counts are written to both `prompt_tokens_details.cached_tokens` and
`prompt_cache_hit_tokens` (Responses: `input_tokens_details.cached_tokens`), and
reasoning tokens to `completion_tokens_details.reasoning_tokens`
(`output_tokens_details.reasoning_tokens`).

## Unsupported parameters

`n`, `stop`, `top_p`, `seed`, `presence_penalty`, `frequency_penalty`,
`response_format`, `logprobs`, `tool_choice`, `parallel_tool_calls`,
`previous_response_id`, `store`, `include`, `background` and `metadata` are
ignored silently — no error, no effect. Only function tools are forwarded;
`strict`, `web_search`, `file_search` and `custom` tools are dropped. The gateway
is stateless: every turn must resend the full history.

## Codex

`build-dsh-catalog.cjs` fetches `/v1/models`, clones the bundled model catalog
schema from `codex debug models --bundled`, and writes the configured
`model_catalog_json` path. It sends no auth headers, so clear `apiKey` or export
the catalog by hand when auth is on.

```bash
node build-dsh-catalog.cjs --gateway http://127.0.0.1:8392 --out ~/.codex/dsh-llm-gateway-models.json
```

Point Codex at:

```toml
model = "buddy/deepseek-v4.1-flash"
model_provider = "dsh"
model_catalog_json = "/Users/zhaochen/.codex/dsh-llm-gateway-models.json"

[model_providers.dsh]
base_url = "http://127.0.0.1:8392/v1"
wire_api = "responses"
```

Keep those three top-level keys above every `[table]`, and regenerate the catalog
after the upstream model set or effort levels change. The script picks the
highest level it knows as the default and ignores `reasoning_default_effort`.

## Task notifications

When a task finishes, the gateway can push a summary, elapsed time and token usage
to a Feishu, DingTalk or WeCom group bot, or flash the DSH window instead. The
settings page is **Settings → Gateway & notifications** (next to "Task completion
notifier"; both are notification settings).

There are two independent trigger sources, sharing one channel configuration:

| Source | Fires when | Notes |
|---|---|---|
| Gateway request | An external client (Codex, the ChatGPT desktop app, an SDK, a script) finishes a task through this gateway | Aggregated by a settle window: only after 12 quiet seconds is the whole task reported as one message |
| DSH session turn | A local agent turn reaches `turn/end` | Overlaps `@morgan9668/dsh-task-notify`; see below |

> **Relation to `dsh-task-notify`.** That plugin also listens to `turn/end`. With
> both enabled, every DSH session turn sends **one message from each plugin and
> flashes twice**. This is deliberate, not a defect: turn off one of the two
> sources to keep a single notifier (the gateway's "DSH session turn" checkbox,
> or task-notify's enable switch). Only this plugin can report gateway requests.
>
> While the session source is on, the settings page shows an explicit warning
> about this. It looks enough like a bug that hiding it in 12px grey text would
> be dishonest; the warning disappears when the checkbox is cleared.

Which outcomes are reported can be chosen (completed / error / blocked /
max-tokens / aborted). The first three are the default, inherited from
task-notify: interrupted or truncated tasks send nothing unless enabled. At
least one must stay selected, which the settings page enforces.

### Settle window

Codex sends one request per tool call, so a 40-step task is 40 requests. To avoid
forty group messages the gateway folds every request inside the window into one
notification: elapsed time spans first to last, token usage is summed, the body
and outcome come from the last request (the last step is the conclusion), and the
request count is reported. Setting it to `0` reports every request instead.

### Channels

| Channel | Credential | Where to get it |
|---|---|---|
| Feishu | Group-bot webhook, optional signature secret | Group → Settings → Bots → Add → Custom bot |
| DingTalk | Group-bot webhook, secret when signing is on | Group assistant → Add bot → Custom |
| WeCom | Group-bot webhook | Group settings → Group bots → Add |
| WeChat | ServerChan SendKey or WxPusher appToken | WeChat has no direct personal-bot push; a relay service is required |

Sending is fire-and-forget: a failure is only logged and never changes or blocks
the model response. "Send test" verifies the webhooks; with no enabled channel it
reports "no enabled channel" rather than pretending to succeed.

### In-app flashes

With this on, the whole window flashes when a gateway request or session turn
ends — no webhook needed. Four settings: enable, count (1–60), duration (1–80 s),
and colour. Count and duration are independent; the total duration is split
evenly, so 18 flashes in 6 seconds is one 333 ms light/dark cycle.

The Host broadcasts a `flash` event over `GET /api/llm-gateway/events` (SSE); the
Client half subscribes when the plugin mounts (so it flashes even with the
settings page closed) and renders a `pointer-events: none` overlay in
`shell.overlay`. It never touches theme variables or `document.body`, and with
`prefers-reduced-motion: reduce` the animation is replaced by a static veil.

### Where the settings live

The settings page writes to `~/.dsh/dsh-llm-gateway.notify.json` (mode 600), not
to the plugin's `config`. Changing `config` reconciles the plugin, which for this
plugin means `server.close()` and a fresh listen — that would cut off external
clients mid-task, so it is not acceptable for a checkbox. When the file exists it
takes precedence over the `notify:` block in the patch; delete it to manage
everything from YAML.

### Settings API

The settings page uses the host process's `webServer` (same origin as the page),
not the gateway port, so configuration cannot be changed by anything that can
reach `127.0.0.1:8392`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/llm-gateway/settings` | Current config plus read-only gateway state |
| POST | `/api/llm-gateway/settings` | `{ path: ['channels','feishu','webhook'], value: '...' }` |
| POST | `/api/llm-gateway/test` | Send a test notification |
| POST | `/api/llm-gateway/flash` | Preview a flash, optionally with unsaved overrides |
| GET | `/api/llm-gateway/events` | Flash event stream (SSE) |

## Logs

Startup, catalog failures and request failures are appended to
`/tmp/dsh-llm-gateway.log`. Set `DSH_GATEWAY_DEBUG=1` to send full stacks to the
DSH stderr. There is no health heartbeat and no request timeout; a long thinking
turn can leave an SSE connection quiet.

## Tests

`node tests/stream-failure.mjs` runs six regression cases for streaming failure
reporting: an upstream failure must emit `response.failed` / an `error` frame
rather than a `response.completed` or `finish_reason: stop`, including after
partial text; normal answers are unaffected.

`node tests/body-limit.mjs` starts a real gateway and runs four cases for the
request-body limit: an oversized body must return 413 with `x-should-retry: false`
and `retry-after: 0`; a missing `content-length` (chunked upload) is still counted;
`maxBodyBytes` is honoured; and the default accepts tens of megabytes.

`node tests/image-budget.mjs` runs four cases for the route image budget: oldest
occurrences are omitted first while the newest are kept; a byte overflow also triggers
omission; nothing is touched below the budget; and the result really fits.

`node tests/current-turn-images.mjs` runs eight cases for the current-turn image
rule: with no image in the current turn, historical images are degraded to a
"you cannot see it" placeholder instead of being re-sent; this turn's user images
and this turn's tool screenshots are both still delivered; the two mix correctly;
Chat Completions and Responses behave identically; and a request that never had
an image gets no extra synthetic `user` message.

`node tests/auth.mjs` runs eleven cases for authentication and origin checks: the
default requires no token; with `requireAuth` a missing or wrong token returns 401;
a non-allowlisted Host returns 421; an origin outside `allowedOrigins` returns 403;
clients without an Origin header still work; `requireAuth` generates a key file with
mode 600; and an explicit key wins.

`node tests/notify.mjs` runs thirty-one cases over the notification pure functions
and scheduler: colour and number clamping, outcome badges, per-turn usage sums,
"not provided" instead of a fabricated zero, the stream tap forwarding every chunk
unchanged, tool calls counted once per id, config-store file precedence with a
corrupt-file fallback, and the gateway settle window.

`node tests/client.mjs` renders both `client.js` slot components once through a
minimal React stub: registration succeeds, the module id and `inject` are right,
both the loading and loaded states render without throwing, and the loaded state
really contains the warning bar, the three-state channel badge, the outcome
checkboxes and the global-switch dimming. A throwing component blanks its whole
slot entry, and there is no browser here to notice.

`node tests/notify-api.mjs` starts the plugin and runs nine cases over the settings
API and gateway triggering: GET/POST settings, the gateway staying on the same port
after a save (so no reconcile restart), POST returning the saved value, a flash
preview with unsaved overrides, an honest empty result from `POST /test` with no
channel, SSE output unchanged by the tap, a dead webhook not turning a model
request into a 500, and the gateway working without any `webServer`.

Conversion, pairing repair, slots, routing, attachments, the status map and UI
interaction details beyond the settings page are not covered.
