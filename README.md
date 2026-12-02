# dsh-llm-gateway

把 DeepSeek Harness（DSH）里**已经接好的每一个模型**，用一个本机 OpenAI 兼容端点暴露出来。
Codex、ChatGPT 桌面端、任何 OpenAI SDK 都能直接用它，模型就是 DSH 模型选择器里那一批。

> 网关自己不持有账号、不保存上游凭据、也不直接对模型上游说话。每个请求都通过
> `ctx.llm.stream()` 交回 DSH，所以凭据、重试策略、token 计量、供应商适配器都留在 DSH 里。

```text
Codex / ChatGPT 桌面端 / OpenAI SDK
        │  http://127.0.0.1:8392/v1
        ▼
   dsh-llm-gateway（协议翻译 + 历史整形 + 失败分类）
        │  ctx.llm.stream()
        ▼
   DSH llm 服务 → deepseek / workbuddy / our-free-model …
```

## 目录

- [它解决什么问题](#它解决什么问题)
- [能力](#能力)
- [安装](#安装)
- [配置](#配置)
- [端点](#端点)
- [任务完成通知](#任务完成通知)
- [模型 id 与分组](#模型-id-与分组)
- [推理档位：槽位映射](#推理档位槽位映射)
- [快速验证](#快速验证)
- [接 Codex](#接-codex)
- [故障对照表](#故障对照表)
- [已知限制](#已知限制)
- [排障](#排障)
- [开发与测试](#开发与测试)
- [要求](#要求)
- [许可](#许可)

## 它解决什么问题

DSH 里通常同时挂着好几家模型：官方 DeepSeek、腾讯 WorkBuddy、our-free-model 的免费聚合通道……
但 Codex 这类外部工具只接受**一个** OpenAI 兼容端点。过去要么二选一，要么在中间再叠一层自制代理，
然后把上游协议里的坑重新踩一遍。

这个插件把「多供应商」这层复杂度关在网关内部：对客户端只呈现一个 `/v1`，模型 id 用分组前缀区分来源。
协议翻译、工具调用历史整形、错误分类这些容易踩坑的部分全在网关里做掉。

## 能力

- **统一目录** —— `GET /v1/models` 列出 `ctx.llm` 里所有 provider 的 model，按来源分组
  （`deepseek/`、`buddy/`、`free/`），并带上真实的上下文窗口、输出上限与推理档位。
- **两套协议** —— `/v1/chat/completions` 与 `/v1/responses`，都支持流式（SSE）与非流式。Codex 用后者。
- **推理档位不丢** —— 模型声明几档就暴露几档名为 `low/medium/high/xhigh/ultra` 的槽位，
  客户端选第 N 档，网关换回该模型自己的第 N 个真档位。细节见[槽位映射](#推理档位槽位映射)。
- **工具调用历史可靠** —— 补缺结果的调用、删孤儿结果、按发起者重排、空 text 段补位，
  四件事各自都会触发上游 `11148` / `11151`。
- **工具返回的截图能进模型** —— 图片从 `function_call_output` 里摘出来，经 DSH 附件服务落成真实附件，
  另起一条 user 消息送上（Chat 协议的 tool 消息不允许带图），并顺手把它压成附件的原消息里补一句占位，
  避免 tool 结果变空。
- **图片只送本轮** —— 范围是“最后一条 user 消息及其之后”：本轮用户贴图与本轮工具截图都会送到模型眼前，
  历史轮次的图只留一句“你看不到它”的占位文本。既不让旧图每轮重新占预算，也不给模型留下
  “这张图我看过了”的错觉（否则它会顺着历史话头编出当次根本没发生过的观察）。
- **失败可执行** —— 上游错误码映射成有意义的状态（402 余额 / 429 限流 / 400 上下文超长 / 400 工具不匹配 …），
  每条只带一句「重发有没有用、现在该做什么」。
- **不该重试的明说不重试** —— 命中确定性失败时响应带 `x-should-retry: false`，
  免得客户端把同一份请求重打五轮换回同一句拒绝。
- **缓存命中如实上报** —— `cached_tokens` 同时写进 OpenAI 与国内网关两种字段名，两边都不会显示成 0。
- **任务完成通知** —— 外部客户端（Codex / SDK / 脚本）打完一个任务、或 DSH 自己的会话回合结束时，
  把**概要 + 耗时 + token 消耗**推到飞书 / 钉钉 / 企业微信 / 微信群机器人，也可以只让 DSH 界面闪动。
  一个任务连发几十个请求只发一条。细节见[任务完成通知](#任务完成通知)。

### 一次请求会经过哪些整形

| 步骤 | 处理 | 为什么 |
|---|---|---|
| 协议转换 | Chat `messages` / Responses `input` → DSH 消息数组；`developer` 与 `system` 都作为 system 提示词 | 两条协议的形状差异全部在这里抹平 |
| 工具配对修复 | 补缺结果的调用（占位正文 `(tool call was interrupted before it returned)`）、删孤儿 tool 结果、把 tool 结果挪到发起它的 assistant 之后 | 上游对不成对调用一律 `11148` |
| 空段补位 | 空的 text 段填一个空格，整条消息没有块时补一个空格块 | 上游对空 text 段判 `11151 empty content` |
| 图片落地 | 只把**本轮**（最后一条 user 消息及其之后）的内联 `data:image/` 与 http(s) 图片摘出来，走 `ctx.attachments.saveImage()`，合成一条 user 消息追加到末尾；更早轮次的图片降级成一句「你看不到这张图」的占位文本 | tool 消息不能带图；base64 混在正文里会撑爆上下文；历史图每轮重发既挤占预算，又会让模型把旧图当成用户这次刚贴的图 |
| 图片预算 | 超出路由预算（默认 50 张 / 20 MB base64）时**从最老的开始省略**，换成占位文本 | 否则 DSH 适配器抛 `IMAGE_OFFLOAD_REQUIRED`，而它的会话级恢复链在无状态网关上永远修不好同一份历史 |
| 调用上游 | `ctx.llm.stream({ provider, model, messages, reasoningEffort, maxTokens, temperature, tools })` | 唯一出口，凭据不经过网关 |
| 回写 | 流式逐块转 SSE；非流式聚合后一次性返回；usage 按协议换算 | 客户端看到的永远是标准 OpenAI 形状 |

## 安装

### 从源码目录安装

```bash
git clone https://github.com/pinb9668/dsh-llm-gateway.git
dsh plugin --profile desktop add ./dsh-llm-gateway
```

### 在 DSH 界面里安装

**设置 → 插件 → 添加插件**，选中克隆下来的目录。

### 从插件市场安装

社区插件市场都是独立索引，收录靠各站自己的抓取或人工审核，**不是发布到 npm 就自动出现**。
下面是当前状态（揽取有延迟，以站内搜索 `dsh-llm-gateway` 为准）：

| 市场 | 索引地址 | 收录状态 | 如何装市场本体 |
|---|---|---|---|
| dsh-market | `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` | ✅ 已收录 | `dsh plugin --profile <profile> add dshmarket` |
| 开放插件市场 dshopen.org | `https://dshopen.org/index.json` | 已提交收录申请 | `dsh plugin --profile <profile> add dsh-open-market` |
| dsh.so | `https://cdn.dsh.so/market/index.json` | 仓库符合收录条件，待在 `/submit/` 提交 | 在「发现 → 索引源」里添加该地址 |

也可以在 **插件 → 发现 → 添加索引源** 里粘贴上面任一地址，再搜索安装。

> 还没出现在索引里时，用上面的「克隆 + 本地安装」或直接
> `dsh plugin --profile <profile> add @morgan9668/dsh-llm-gateway` 从 npm 装，不依赖任何市场。

bundle 自带 `cordis.patch.yml`，安装时自动插入插件行，不需要手改 profile。
装完 **重启 DSH**，网关才会开始监听。

## 配置

默认值（需要时在 profile 的 `cordis.patch.yml` 里覆盖）：

```yaml
- insert:
    - id: dsh-llm-gateway
      name: '@morgan9668/dsh-llm-gateway'
      config:
        host: '127.0.0.1'
        port: 8392
        # apiKey 留空即可：首次启动会自动生成密钥写入 apiKeyFile
        # （默认 ~/.dsh/dsh-llm-gateway.key，权限 600），日志会打路径。
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 绑定地址。默认只绑回环，局域网内其它机器访问不到 |
| `port` | `8392` | 监听端口；非法值静默回退到默认值，不会报错 |
| `apiKey` | 空 | 留空且 `requireAuth` 关闭时不校验 token；填了值则要求 `Authorization: Bearer <该值>` |
| `requireAuth` | `false` | 设为 `true` 强制校验 token；此时 `apiKey` 留空会自动生成并落盘 |
| `apiKeyFile` | `~/.dsh/dsh-llm-gateway.key` | `requireAuth` 打开时自动生成密钥的保存位置 |
| `allowedHosts` | 回环的几种写法（含端口） | 允许的 `Host` 头，挡 DNS rebinding；非白名单回 421 |
| `allowedOrigins` | 空（只允许不带 Origin 的请求） | 允许的 `Origin`，挡跨站页面调用；不匹配回 403 |
| `maxBodyBytes` | 256 MiB | 单个请求体上限。Codex 每轮重发整段历史，带图会话会很大；超过就回 413。缩小它是给暴露到公网的实例加一道闸 |
| `maxRequestImages` | `50` | 一条请求允许携带的图片数量上限；超过时省略最老的。与 DSH pi-ai 适配器的默认值对齐 |
| `maxRequestImageBytes` | `20 MiB` | 一条请求的图片 base64 载荷总量上限；超过时省略最老的。留 5% 余量以吸收适配器重新编码的差异 |

> 网关**不导出 Config schema**：所有值从插件行的 `config` 里读，缺字段就用默认值。
> 因此写错字段名不会报错，只会被忽略——改完记得看日志里的 `listening on http://…`。

### 安全边界

默认配置下，**不需要任何凭据**就能用——这一点是有意保持的，因为现成的客户端
（Codex、SDK、脚本）都是零配置直连，升级不该把它们打断。真正危险的两类场景由另外两道
校验挡住，它们默认就开着：

1. **绑定**只到 `127.0.0.1`，外部网络进不来。改 `host` 前先想清楚：这个端点会让调用方
   以你的账号配额随意调用模型。
2. **Host 必须白名单**。只接受回环的几种写法（`127.0.0.1` / `localhost` / `[::1]`，
   带配置端口），否则回 421。这条挡的是 DNS rebinding：攻击者把自己的域名解析到
   `127.0.0.1`，浏览器就会把请求当成同源发过来。
3. **Origin 存在时必须白名单**，否则回 403。这条挡的是浏览器里的跨站页面。命令行客户端
   一般不带 `Origin`，不受影响。空列表表示「不接受任何跨站调用」，不是「全部放行」。

需要更强隔离（比如同机还有别的用户或不可信程序）时，打开认证：

```yaml
config:
  requireAuth: true          # 首次启动生成密钥到 ~/.dsh/dsh-llm-gateway.key（600）
```

```bash
curl -H "Authorization: Bearer $(cat ~/.dsh/dsh-llm-gateway.key)" \
     http://127.0.0.1:8392/v1/models
```

也可以在 `apiKey` 里直接填一个自己的值。密钥比较用 `timingSafeEqual`，不是会提前返回的
字符串比较。

跨源访问需要放行时，把来源写进 `allowedOrigins`，不要改成放行 `*`：

```yaml
config:
  allowedOrigins:
    - 'http://127.0.0.1:3000'
```

其余说明：网关不落盘任何上游凭据；持久副作用只有日志、开启认证时的密钥文件，
以及设置页里保存过的通知配置（`~/.dsh/dsh-llm-gateway.notify.json`）。

## 端点

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/healthz` | 存活检查，返回 `{ok, service, models}`，`models` 是当前可见模型条目数 |
| GET | `/v1/models` | 模型目录 |
| POST | `/v1/chat/completions` | OpenAI Chat Completions |
| POST | `/v1/responses` | OpenAI Responses API（Codex 用这条） |

所有路径都吃掉尾部斜杠；其它方法/路径返回 404 `no route for <METHOD> <path>`。
配了 `apiKey` 时**任何路径都要带上 Bearer**，`/healthz` 也不例外。

### `/v1/models` 的字段

```json
{
  "object": "list",
  "data": [
    {
      "id": "buddy/deepseek-v4.1-flash",
      "object": "model",
      "created": 0,
      "owned_by": "buddy",
      "name": "DeepSeek-V4.1-Flash",
      "context_length": 1048576,
      "max_output_tokens": 256000,
      "reasoning_supported_efforts": ["low", "medium", "high", "xhigh"],
      "reasoning_default_effort": "high"
    }
  ]
}
```

- `owned_by` 是**分组名**（`deepseek` / `buddy` / `free`），不是 provider id。
- `created` 恒为 `0`，是占位字段。
- `context_length` / `max_output_tokens` / 两个 `reasoning_*` 字段在拿不到模型详情时**整字段缺席**，
  不会出现 `null`。后两个是给 Codex 目录生成器读的非标准扩展字段。

### 请求参数支持情况

| 参数 | Chat | Responses | 说明 |
|---|---|---|---|
| `model` | ✅ 必填 | ✅ 必填 | 见[模型 id 与分组](#模型-id-与分组) |
| `stream` | ✅ | ✅ | 只认布尔 `true`；字符串 `"true"` 无效 |
| `max_tokens` | ✅ | ⚠️ 用 `max_output_tokens` | Responses 体里的 `max_tokens` 会被忽略 |
| `temperature` | ✅ | ✅ 透传 | |
| `reasoning_effort` / `reasoning.effort` | ✅ | ✅ | 传的是槽位名，不是上游真档位名 |
| `tools` | ✅ | ✅ | 只支持 function 工具，两种写法都认 |
| `instructions` / `input` | — | ✅ | `instructions` 变成首条 system 消息 |
| `n`、`stop`、`top_p`、`seed`、`presence_penalty`、`frequency_penalty`、`response_format`、`logprobs`、`user`、`metadata`、`tool_choice`、`parallel_tool_calls`、`previous_response_id`、`store`、`include`、`background` | ❌ | ❌ | **静默忽略**，不报错也不生效 |

`tools` 只接受两种形状：`{"type":"function","function":{...}}` 与裸 `{name, description, parameters}`。
`strict`、`web_search`、`file_search`、`computer_use`、`custom` 等一并丢弃。

## 任务完成通知

网关跑完一个任务，把概要、耗时与 token 消耗推到你配的群机器人；也可以只让 DSH 界面闪一下。
设置页在 **设置 → 网关与通知**（紧挨着「任务完成通知」，两个都是通知类设置）。

### 两条触发源

| 触发源 | 什么时候发 | 说明 |
|---|---|---|
| 网关请求结束 | 外部客户端（Codex / ChatGPT 桌面端 / SDK / 脚本）通过本网关打完任务 | 默认按**静默窗口**聚合：安静 12 秒才算任务结束，整段压成一条 |
| DSH 会话回合结束 | 本机 agent 的一个回合 `turn/end` | 与 `@morgan9668/dsh-task-notify` 功能重叠，见下面 |

两个勾选框互相独立，共用同一份渠道配置。

> **与 `dsh-task-notify` 的关系。** 那个插件也在听 `turn/end`。两个都开时，
> **DSH 会话的每个回合会各发一条群消息、各闪一次**——这是有意保留的行为，不是 bug：
> 想只留一处，就关掉其中一个的触发源（网关设置页的「DSH 会话回合结束」，
> 或者 task-notify 的「启用通知」）。网关请求那条链路只有本插件有。
>
> 设置页在「DSH 会话回合结束」勾选开着时会显式显示一条警示条说明这件事——
> 因为它看起来非常像 bug，藏在 12px 灰字里没人会读到。关掉那个勾选，警示条消失。

**通知哪些结局**也可以勾选（完成 / 失败 / 被阻塞 / 超长截断 / 被中止）。
默认是前三个；被打断或超长截断的任务默认**不会**发通知，这是从 task-notify 继承的默认值。
至少保留一项，否则永远不会通知（设置页会挡住并提示）。

### 通知里有哪些内容

正文固定这几段，**不留空行**（群消息的阅读成本主要在滚动）：

```
**✅ 任务完成**　已完成
**📋 任务概要**
> 本轮最后一段回复
🔧 **工具调用** 12 次（bash×8、read×4）
🧩 **技能** dsh-doc、dsh-web-search-pro
**⏱️ 耗时** 3分12秒　**🔢 token 消耗**
> 输入 12,562　输出 13,869
> 合计 **13,327,935**（含缓存命中 13,301,504）
```

- **耗时与 token 同行**：两者都是「这次跑了多久、花了多少」的计量信息，
  合在一行省掉两行。
- **技能**（默认开）：取自 `skill` 工具调用自己声明的名称。会话日志里这条
  记录是模型显式加载技能时才产生的，可审计；参数损坏就跳过那一条，不猜名字。
  **没用技能时写「无」而不是省略整行**——省略会让读者分不清「这轮没用技能」
  和「这个插件根本不报技能」，两种情况的界面完全一样。关掉开关才整行不出现。
- **插件**（默认**关**，设置页可开）：见下。

#### 关于「插件」这一项

DSH 的 `tools.register()` **不记录**工具归属哪个插件，会话事件里也没有插件
字段。要精确回答「用了哪个插件」只能改 DSH 核心，那不是插件该做的事。

所以这一项默认关闭，打开后按工具名约定保守反推，并且：

- 只收录工具名与包名一一对应、改名会立刻暴露的几项（`web_*`、`browser_*`、
  `gh_*` 等）；
- 内置工具（`bash`/`read`/`edit`/`write`/`grep`…）一律不在表内，**绝不会**
  被错认成插件；
- 匹配不上写「无」，宁可不写名字，也不写一个错的包名。

已知的错判风险（打开前值得知道）：同一个工具名被另一个插件抢占时仍报旧插件；
插件改版换了工具名会漏报。设置页的 tooltip 里也写了这一句。

### 静默窗口

Codex 跑一个任务会为每次工具调用发一个请求，一个 40 步的任务就是 40 次调用。
逐个通知等于刷屏，所以网关把窗口内的请求压成一条：

- **耗时**取首尾两个请求的时间差；
- **token** 累加；
- **正文与结局**取最后一条——最后一步才是结论；
- **请求数**写在正文里，让你知道这背后是几次调用。

设成 `0` 就是每个请求都发（调试时有用）。设置页里这一格叫「静默窗口」。

### 渠道

| 渠道 | 需要的凭据 | 备注 |
|---|---|---|
| 飞书 | 群机器人 Webhook，可选签名密钥 | 群里 → 设置 → 群机器人 → 添加 → 自定义机器人 |
| 钉钉 | 群机器人 Webhook，加签时填密钥 | 智能群助手 → 添加机器人 → 自定义 |
| 企业微信 | 群机器人 Webhook | 群设置 → 群机器人 → 添加 |
| 微信 | Server酱 SendKey 或 WxPusher appToken | 微信不开放直接推个人号，只能经服务商通道 |

发送是 **fire-and-forget**：任何失败只写日志，绝不阻塞或改写模型请求的结果。
配好之后点「发送测试」验证；一个渠道都没配时，按钮会如实说「没有已启用的渠道」，
而不是假装成功。

### 声音通知

任务结束时响一声提示音。**默认关**——声音比视觉打扰强得多（戴着耳机开会时
突然响一声是很糟的体验），所以这个能力由用户主动打开，设置页里有「试听声音」。

实现上是 Web Audio 合成的双音（880→660Hz、指数衰减），不内置音频文件：
省掉许可、体积、以及模块加载器能否取到资源这三条故障面，也不需要网络请求。

声音与界面闪动是**两个独立事件**，开关互不影响——可以只要声音、只要视觉，
或都要。音量随事件下发，关掉开关后服务端不再发事件，已打开的页面立即安静。

浏览器要求音频必须由用户手势解锁：未解锁时页面会提示「先点一下页面」，
而不是假装播放成功。

### DSH 内部通知（界面闪动）

勾上之后，网关请求结束或会话回合结束时整个程序背景闪一下——不需要任何 Webhook。
四项配置：开关、次数（1–60）、时长（1–80 秒）、颜色。

**次数与时长是两个独立的数字**，总时长均分给每一次：6 秒 18 次 = 每 333 毫秒一个
明暗周期。设置页里的「闪一下试试」带当前编辑中的值预览，看到的效果就是真实效果。

实现上：Host 在事件发生时往 `/api/llm-gateway/events`（SSE）广播一条 `flash` 事件，
Client 半身把事件流接在插件挂载时（所以**不打开设置页也会闪**），在 `shell.overlay` 里渲染
一层 `pointer-events: none` 的覆层。不改主题变量、不碰 `document.body`；系统开了
「减少动态效果」时动画关闭，只留一层静态罩子。

### 配置存在哪里

设置页的写入落在 `~/.dsh/dsh-llm-gateway.notify.json`（`600`），**不是**插件的 `config`。

原因很直接：改插件 `config` 会让它 reconcile —— 对这个插件来说就是 `server.close()`
再重新 listen，正在跑的外部客户端请求会被掐断。在设置页里勾一个「启用通知」就把 Codex
跑到一半的任务打掉，这是不能接受的。

文件存在时它整份优先于 patch 里的 `notify:`；想全部用 YAML 管理，就删掉这个文件。
建议先在设置页配好、再决定要不要把它搬进 YAML。

### YAML 里的默认值

```yaml
config:
  notify:
    enabled: true
    # max-tokens 默认也通知：被截断的任务「看起来完成了」，但答案是半截的。
    reasons: [completed, error, blocked, max-tokens]
    notifySubagents: false
    maxExcerptChars: 400
    timeoutMs: 8000
    sources:
      gateway: true          # 外部客户端打完请求
      session: true          # DSH 自己的会话回合
    showSkills: true         # 通知里显示用到的技能
    sound:                   # 声音通知：任务结束时响一声（默认关）
      enabled: false
      volume: 0.5
    showPlugins: false       # 显示插件（靠工具名反推，见上文）
    gateway:
      settleSeconds: 12      # 安静这么久算任务结束；0 = 每个请求都发
      showClient: true       # 通知标题里带客户端标识（UA 第一段）
    inApp:
      enabled: false
      flashes: 18
      durationSeconds: 6
      color: '#22c55e'
    channels:
      feishu:   { enabled: false, webhook: '', secret: '' }
      dingtalk: { enabled: false, webhook: '', secret: '' }
      wecom:    { enabled: false, webhook: '' }
      wechat:   { enabled: false, serverchanSendKey: '', wxpusherAppToken: '' }
```

### 设置页 API

设置页走宿主进程的 `webServer`（和页面同源），不是网关监听的 8392——把配置接口挂到
8392 上等于让任何能访问网关的客户端改配置。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/llm-gateway/settings` | 当前配置 + 网关只读状态（监听地址、模型数、认证开关） |
| POST | `/api/llm-gateway/settings` | `{ path: ['channels','feishu','webhook'], value: '...' }` |
| POST | `/api/llm-gateway/test` | 发送一条测试通知 |
| POST | `/api/llm-gateway/flash` | 预览闪动，可带未保存的覆盖值 |
| GET | `/api/llm-gateway/events` | 闪动事件流（SSE） |

## 模型 id 与分组

公共 id 是 `<分组>/<模型>`：

| 来源 provider | 前缀 | 示例 |
|---|---|---|
| `deepseek-official`、`deepseek-account`、`deepseek-flash`、`deepseek-v4.1-flash`、`deepseek-v4.1-flash-free` | `deepseek/` | `deepseek/deepseek-flash` |
| `workbuddy`、`workbuddy-global` | `buddy/` | `buddy/deepseek-v4.1-flash` |
| 其余（`our-free-model` 及其聚合通道） | `free/` | `free/opencode/beam-free` |

- 模型 id 自带的 `/` 原样保留在前缀之后，所以 `free/opencode/beam-free` 和 `free/reflection/beam-free` 不冲突。
- 分组是**硬编码集合**，新加的 provider 默认落进 `free/`，不按名字猜。
- 目录缓存 **10 秒**，期间并发请求共用一次加载；上游增删模型最迟 10 秒后可见。

请求里的 `model` 按三步解析，命中多条立刻 400 `ambiguous`：

1. 精确匹配公共 id（`buddy/deepseek-v4.1-flash`）；
2. 匹配裸模型 id（`deepseek-v4.1-flash`，可绕过分组）；
3. 按 `<provider>/<model>` 拆分（`workbuddy/deepseek-v4.1-flash`）。

`deepseek` / `buddy` / `free` 是分组前缀，**不能**当 provider 名寻址，这样写会明确报错而不是静默落到某个 provider。
找不到模型时返回 404 并提示去 `GET /v1/models` 查可用 id。

## 推理档位：槽位映射

Codex 桌面端对档位名有两道闸门，都不受网关控制：固定枚举 `ReasoningEffort` 会**静默丢弃**不认识的档位名；
模型选择器的可见档位再过一道白名单，`none` / `max` / `minimal` 都不在里面。
于是「上游有 4 档」的模型在界面上经常只剩两档。

网关因此不再转发上游的原始档位名，而是发**固定槽位序列**：

```text
槽位: low → medium → high → xhigh → ultra
```

模型有几档就发几个槽位，第 N 个槽位始终叫同一个名字。客户端选第 k 个槽位，网关转发时换回该模型自己的第 k 个档位。
档位数超过 5 个时按等距抽样取 5 个代表，保证最强档与两端一定被覆盖。

所以 `/v1/models` 里的 `reasoning_supported_efforts` 是**槽位名**，不是上游真档位名；
客户端传真档位名（`none`、`max`）不会被映射，请求仍然成功，只是不指定档位。

## 快速验证

```bash
curl http://127.0.0.1:8392/healthz
curl http://127.0.0.1:8392/v1/models | jq '.data[].id'
```

一次真实补全：

```bash
curl http://127.0.0.1:8392/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"buddy/deepseek-v4.1-flash","input":"只回复两个字：就绪","stream":false}'
```

流式（能看到 `event: response.created` … `response.completed`）：

```bash
curl -N http://127.0.0.1:8392/v1/responses \
  -H 'content-type: application/json' \
  -d '{"model":"buddy/deepseek-v4.1-flash","input":"说一句你好","stream":true}'
```

## 接 Codex

Codex 的模型选择器读的是本地目录文件，不是 `/v1/models`。用仓库里的 `build-dsh-catalog.cjs`
从运行中的网关生成一份：

```bash
node build-dsh-catalog.cjs
# 或显式指定：
node build-dsh-catalog.cjs --gateway http://127.0.0.1:8392 --out ~/.codex/dsh-llm-gateway-models.json
```

脚本做的事：读网关 `/v1/models` → 用 `codex debug models --bundled` 取一份目录模板 →
逐个模型克隆并覆写（窗口、输出上限、档位、可见性）→ 原子写回。

参数与环境变量：

| 项 | 默认 | 说明 |
|---|---|---|
| `--gateway` | `$DSH_LLM_GATEWAY` 或 `http://127.0.0.1:8392` | 网关地址，尾部 `/` 会自动去掉 |
| `--out` | 从 `~/.codex/config.toml` 的 `model_catalog_json` 里解析 | 找不到该键直接报错 |
| `CODEX_CLI_PATH` | 依次尝试 `codex`（PATH）与 macOS 上 ChatGPT.app 内置的 CLI | 其它平台必须设这个或把 `codex` 放进 PATH |

> 脚本**不发送认证头**。网关配了 `apiKey` 时会拿到 401，此时要么临时清空 `apiKey`，要么手工导出目录。

然后：

```toml
# 顶层，必须在任何 [table] 之前
model = "buddy/deepseek-v4.1-flash"
model_provider = "dsh"
model_catalog_json = "/Users/you/.codex/dsh-llm-gateway-models.json"

[model_providers.dsh]
name = "DSH Gateway"
base_url = "http://127.0.0.1:8392/v1"
wire_api = "responses"
```

三个容易踩的坑：

1. **顶层三个键必须写在任何 `[table]` 之前**。TOML 里裸 key 归属于最后一个已声明的表，
   放到 `[mcp_servers.*]` 后面就变成那个 MCP 的字段，Codex 会报 `provider: openai` 然后一直重连 OpenAI。
2. **目录是生成物**。上游模型增删、改了档位之后要重跑脚本，再重启 ChatGPT
   （它的 app-server 只在启动时读一次）。
3. **默认档位以脚本为准**。脚本取 `EFFORT_ORDER` 里出现的最高档作为默认，不读网关的
   `reasoning_default_effort`；想换默认档就在 Codex 里手选。
4. **`missing field \`slug\`` = 目录被写坏了**。ChatGPT 启动时弹「无法加载 ChatGPT 配置」，
   报错指向 `dsh-llm-gateway-models.json` 的第 N 行，多半是这个原因。网关启动时会自动
   同步这份目录（不用手动跑脚本），1.9.10 的自动同步曾经把内部字段（`publicId` /
   `contextWindow` / `slots`）直接当成 `/v1/models` 的形状用，`slug` 写成 `undefined`
   又被 `JSON.stringify` 丢掉，整份目录因此没有一条 `slug`。1.9.11 修掉了：
   跑一次 `node build-dsh-catalog.cjs` 重新生成即可恢复，不用动 `config.toml`。

## 故障对照表

每一条都对应一次真实故障，不是凭空加的防护。

| 上游症状 | 网关怎么处理 | 客户端看到什么 |
|---|---|---|
| `11115 prompt is too long` | 图片先被摘出正文走附件，另起 user 消息 | 400 `PROMPT_TOO_LONG` + 「压缩历史或新建任务，重发没用」 |
| `11148 tool invocation …` | 补占位结果 / 删孤儿 / 重排顺序 / 空段补位 | 400 `TOOL_MISMATCH` + 「新建任务，重发还是被拒」 |
| `11151 empty content` | 出站前把空 text 段补成一个空格（不删段） | 400 `EMPTY_CONTENT`（说明这是网关修不了的那种形态） |
| `11128 unapproved channel` | 不做自动绕过，如实上报 | 400 `CHANNEL_REJECT` + 「改系统提示或换模型」 |
| `11135 invalid image` | 图片体积/类型在入站就卡（8 MB、png/jpeg/webp/gif） | 400 `IMAGE_INVALID` + 「换小图或去掉图」 |
| 余额不足 / 额度用尽 | 归为账号失败 | 402 `ACCOUNT_QUOTA` + 「充值或换模型组」 |
| 429 / 冷却中 | 归为限流 | 429 `RATE_LIMIT` + 「等冷却，立刻重发还是同一句」 |
| 只有思考没有正文 | 判为空回答，不当成功 | 502 `empty_reasoning_only`，让客户端按自己的策略重试 |
| 请求体过大 | `content-length` 与实际字节各卡一次，边读边计不缓冲整个 body | 413 `request body too large (limit 268435456 bytes)` + `x-should-retry: false` |
| 请求体不是合法 JSON | 直接拒绝 | 400 `request body is not valid JSON` |
| 确定性失败被反复重试 | 响应头显式拒绝 | `x-should-retry: false`、`retry-after: 0` |

前七条（`PROMPT_TOO_LONG`、`TOOL_MISMATCH`、`CHANNEL_REJECT`、`IMAGE_INVALID`、`EMPTY_CONTENT`、
`ACCOUNT_QUOTA`、`RATE_LIMIT`）都带 `x-should-retry: false`，**413 也带**；5xx 与网络类**不带**，保持可重试。

> 这个头只能出现在**非流式**响应上：流式响应头早就发出去了，收尾时只能改事件体的内容。

> 413 这一条值得单独说：同一份历史重发还是超限，重试没有任何意义。缺了这个头时
> Codex 会按状态码策略重连五轮（界面上显示「正在重新连接 5/5」），每轮把几十 MB
> 重新传一遍，最后仍拿到同一句拒绝。请求体上限默认 256 MiB，可用 `maxBodyBytes` 调整。

## 已知限制

写下来是为了省掉你的排查时间，不是待办清单：

- **无状态**：不支持 `previous_response_id` / `store` / 服务端会话，每轮都要重放完整历史。
- **入站 `reasoning` 项被丢弃**：上游推理内容是加密私有载荷，不能回放；客户端要保留就自己存。
- **出站推理只有 `summary`**：不产出 `encrypted_content`，严格校验该字段的客户端会认为没有推理内容。
- **只有本轮的图片会真的送到模型眼前**：范围是**最后一条 user 消息及其之后**，
  所以本轮你贴的图和本轮工具返回的截图都算。更早轮次的图片换成占位文本
  `[image from an earlier turn: …, not attached to this request, you cannot see it]`，
  模型据此知道“这张图我看不到”，不会顺着历史话头编出当次没发生过的观察。
- **所有本轮图片都被集中到最后一条合成 user 消息**，原始出现位置不再保留。
- **`max-tokens` 截断在 Responses 里报 `completed`**，不报 `incomplete`。
- **被省略的图片不会自己回来**：图片总量超过 `maxRequestImages` / `maxRequestImageBytes` 时，
  网关从最老的开始换成占位文本 `[image omitted: over the route image budget]`。这是每次请求
  重新计算的确定性结果，不是持久标记——历史变短后，新请求里更老的图仍会被省略。
- **非流式「半截正文 + 上游失败」按成功返回**：可能是 `stop` 且带半截答案，客户端无法从 `finish_reason` 区分。
- **同分组内两个 provider 暴露同名 model 时该模型不可达**：精确匹配命中多条即 400，拆分寻址又被分组前缀规则挡住。
- **流式无心跳帧**：长思考模型可能让连接长时间静默，中间代理可能先断。
- **Chat 流式不处理适配器以 `{type:'error'}` chunk 上报的错误**，这种情况下会退化成空的 `stop`。

## 排障

- 日志写在 `/tmp/dsh-llm-gateway.log`（带时间戳，只记启动、目录加载与失败原因）。
- 想看完整堆栈：设环境变量 `DSH_GATEWAY_DEBUG=1`，异常栈会打到 DSH 的 stderr。
- 端口被占用时插件不会崩，但也不会换端口——看日志里有没有 `listening on http://…`。
- 模型列表空：说明 `ctx.llm.listProviders()` 没返回任何 provider，或 `listModels` 全失败，
  日志里会有 `listModels(<provider>) failed`。目录加载失败也会缓存 10 秒，别急着反复重启。

## 开发与测试

```bash
npm test        # 等价于下面七条
node tests/stream-failure.mjs
node tests/body-limit.mjs
node tests/image-budget.mjs
node tests/current-turn-images.mjs
node tests/auth.mjs
node tests/notify.mjs
node tests/notify-api.mjs
node tests/client.mjs
```

`stream-failure.mjs` 六个用例覆盖流式失败上报的回归：上游失败必须发 `response.failed` / `error` 帧
而不是伪装成 `response.completed` / `finish_reason: stop`，有半截正文时也一样；正常回答不受影响。

`body-limit.mjs` 四个用例真正起一个网关，覆盖请求体上限：超限必须回 413 且带
`x-should-retry: false` 与 `retry-after: 0`；`content-length` 缺失（分块上传）时仍按实际字节拦截；
上限可由 `maxBodyBytes` 调整；默认值容得下几十 MB 的带图历史。

`image-budget.mjs` 四个用例覆盖路由图片预算：数量超限时省略最老的并保留最新的；
base64 字节超限时同样触发省略；未超限时一张不动；省略后确实落在预算内。

`current-turn-images.mjs` 八个用例覆盖「只重发本轮图片」：本轮无图时历史图片一张都不落地
（只留一句“你看不到它”的占位）；本轮用户贴图、本轮工具截图都照常落地；两张混合也都在；
Chat Completions 与 Responses 同口径；全程无图时不追加任何合成 user 消息。

`auth.mjs` 十一个用例覆盖认证与来源限制：默认不要求 token（升级不打断现有客户端）；
`requireAuth` 打开后无 token / 错误 token 回 401；非白名单 Host 回 421；Origin 不在白名单
回 403；不带 Origin 的命令行客户端不受影响；`requireAuth` 下自动生成密钥并以 `600` 权限
落盘；显式配置的密钥优先。

`notify.mjs` 三十一例覆盖通知的纯函数与调度器：颜色/数值收敛、结局徽标、按回合累加用量、
缺数据时写「未提供」而不是伪造 0、流式旁路采集不增不减地转发每个 chunk、工具调用按 id 去重计数、
配置存储的文件优先与坏文件回落、拒绝写入空列表、网关聚合窗口（一个任务只发一条 /
`settleSeconds: 0` 时每个都发），以及两个踩过的真实回归：耗时不能恒为 0、
缓存命中必须读 `cacheReadTokens`（读错名字会让「合计」看起来算错）。

`client.mjs` 用极简 React 桩把 `client.js` 的两个 slot 组件各渲染一次：注册成功、
模块 id 与 `inject` 正确、加载中与已加载两种状态都不抛异常，并断言已加载状态下
警示条、渠道三态徽标、结局勾选、总开关降权都真的出现在元素树里。它的意义是
「一个会抛的组件会把整个 slot 打空」，而这种崩溃在本机没有浏览器可看。

`notify-api.mjs` 九例真正起插件，覆盖设置页 API 与网关触发：GET/POST 设置、改设置后网关端口不变
（说明没走 reconcile 重启）、POST 拿回「已保存」而不是「当前配置」的回归、带未保存覆盖值的闪动预览、
没有渠道时 `POST /test` 如实回报空结果、流式请求的 SSE 不被旁路改写、webhook 挂掉不会把模型请求
变成 500、以及没有 `webServer` 的组合里网关照常工作。

未覆盖的部分（改代码时自己补测）：请求转换与配对修复、槽位换算、路由解析、附件落地、状态码映射表、
认证、设置页以外的 UI 交互细节。

零依赖：`index.js` 加 `src/notify/*`，只用到 Node 内建模块与 Web 标准（`fetch`、`Response`、`ReadableStream`）。

## 要求

- 一个已经挂好目标 provider 的 DSH 安装。本插件只把它们本地暴露出来，不提供账号或上游凭据。
- Node.js `>=22.14.0`。在 DSH `0.2.2-rc.5` 上验证；声明兼容范围 `>=0.2.2-rc.1 <0.3.0-0`。

## 许可

MIT
