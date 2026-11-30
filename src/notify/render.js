/**
 * 通知内容渲染。
 *
 * 两个触发源共用同一套排版（徽标、耗时、token），因为它们最终落在同一个
 * 群聊里，格式不一致只会让人以为是两个插件在说话：
 *
 *   renderGatewayNotification —— 外部客户端（Codex / SDK / 脚本）打完一个任务；
 *   renderSessionNotification —— DSH 自己的会话回合结束。
 *
 * 数据只取确定存在的字段：上游没给 usage 就写「未提供」，绝不补一个 0 出来。
 * 一条编出来的数字比一条「不知道」坏得多——后者能被发现，前者会被当真。
 */

/** 回合结局的中文说法；未收录的原样返回英文，不硬翻。 */
const REASON_LABELS = {
  completed: '已完成',
  error: '出错',
  blocked: '被阻塞',
  'max-tokens': '超出输出上限',
  aborted: '已中止',
  interrupted: '已中断',
};

export function reasonLabel(kind) {
  return REASON_LABELS[kind] ?? String(kind ?? '未知');
}

/** 里程碑文案：不同结局给不同的首要提示，避免「出错」也显示 ✅。 */
export function statusBadge(kind) {
  if (kind === 'completed') return '✅ 任务完成';
  if (kind === 'error') return '❌ 任务出错';
  if (kind === 'blocked') return '⏸️ 任务待处理';
  if (kind === 'max-tokens') return '⚠️ 输出被截断';
  if (kind === 'aborted' || kind === 'interrupted') return '⏹️ 任务已中止';
  return 'ℹ️ 回合结束';
}

/** 毫秒 → 「3分12秒」/「1小时02分」/「840毫秒」。 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < 1000) return `${Math.round(ms)}毫秒`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}小时${String(minutes).padStart(2, '0')}分`;
  if (minutes > 0) return `${minutes}分${String(seconds).padStart(2, '0')}秒`;
  return `${seconds}秒`;
}

/** 数字加千分位。 */
export function formatNumber(value) {
  if (!Number.isFinite(value)) return '—';
  return Math.round(value).toLocaleString('en-US');
}

/**
 * 把上游 finish.reason 翻译成通知用的「结局种类」。
 *
 * 网关内部用的是 DSH 的 reason 形状（`{kind:'stop'|'tool-calls'|'max-tokens'|
 * 'error'|'aborted'}`，失败时还带 failure），通知只需要一个粗粒度的词。
 *
 * `tool-calls` 单独返回：它意味着「这个请求只是整条任务的一步」，
 * 不该被当成任务完成——由调用方决定跳过还是聚合（见 settle 窗口）。
 */
export function reasonKindOf(finish) {
  const kind = finish?.kind;
  if (kind === 'error') return 'error';
  if (kind === 'aborted') return 'aborted';
  if (kind === 'max-tokens') return 'max-tokens';
  if (kind === 'tool-calls') return 'tool-calls';
  return 'completed';
}

/* ------------------------------------------------------------------ *
 * 会话事件渲染（DSH 自己的回合）
 * ------------------------------------------------------------------ */

/**
 * 从事件流里汇总本轮的 token 用量。
 *
 * DSH 的 usage 挂在 assistant/message 上，一个回合可能有多条（多步推理），
 * 所以要累加而不是取最后一条。字段缺失时记进 missing，让渲染层能显示
 * 「未提供」而不是伪造一个 0。
 *
 * **缓存字段名是 `cacheReadTokens`，不是 `cachedReadTokens`。** 这是实测
 * 出来的：从会话日志里读到的真实 usage 只有
 * `{ inputTokens, outputTokens, totalTokens, cacheReadTokens }` 四个字段。
 * 读错名字不会报错，只会让缓存数恒为 0——而 DSH 的 `totalTokens` 是
 * **含缓存命中**的（实测 1409 + 138 + 12544 = 14091），于是通知里的
 * 「合计」比「输入 + 输出」大出一大截，看起来像算错了。
 *
 * 两个拼写都认，是为了兼容其它适配器可能用的 OpenAI 式名字。
 */
export function sumUsage(events, turn) {
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedReadTokens: 0,
    seen: false,
    missing: [],
  };

  for (const event of events) {
    if (event?.type !== 'assistant/message') continue;
    if (turn !== undefined && event?.data?.turn !== undefined && event.data.turn !== turn) continue;
    const usage = event?.data?.usage;
    if (!usage || typeof usage !== 'object') continue;
    totals.seen = true;

    const input = Number(usage.inputTokens);
    const output = Number(usage.outputTokens);
    const total = Number(usage.totalTokens);
    const cached = Number(
      usage.cacheReadTokens ?? usage.cachedReadTokens ?? usage.cached_tokens,
    );

    if (Number.isFinite(input)) totals.inputTokens += input;
    else if (!totals.missing.includes('输入')) totals.missing.push('输入');
    if (Number.isFinite(output)) totals.outputTokens += output;
    else if (!totals.missing.includes('输出')) totals.missing.push('输出');
    if (Number.isFinite(total)) totals.totalTokens += total;
    if (Number.isFinite(cached)) totals.cachedReadTokens += cached;
  }

  if (!totals.seen) return { ...totals, available: false };
  if (totals.totalTokens === 0) {
    // 上游没给合计时自己加：缓存命中已经含在输入里，不再重复相加。
    totals.totalTokens = totals.inputTokens + totals.outputTokens;
  }
  return { ...totals, available: true };
}

/**
 * 从事件流里取出最后一条 assistant 回复的纯文本，并裁到 maxChars。
 * 只取 text 块；reasoning 不进通知正文。
 */
export function lastReplyText(events, maxChars = 400) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type !== 'assistant/message') continue;
    const content = event?.data?.message?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text === '') continue;
    return clampExcerpt(text, maxChars);
  }
  return '';
}

/** 截断一段正文，保留换行结构（调用方按行加引用前缀）。 */
export function clampExcerpt(text, maxChars) {
  const value = typeof text === 'string' ? text.trim() : '';
  if (value === '') return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0) return value;
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars).trimEnd()}…`;
}

/** 统计本轮工具调用次数与名称分布。 */
export function toolSummary(events, turn) {
  const counts = new Map();
  for (const event of events) {
    if (event?.type !== 'tool/call') continue;
    if (turn !== undefined && event?.data?.turn !== undefined && event.data.turn !== turn) continue;
    const name = event?.data?.name;
    if (typeof name !== 'string' || name === '') continue;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => `${name}×${count}`)
    .join('、');
  return { total, top };
}

/**
 * 本轮用到的技能。
 *
 * **只认一条来源**：`skill` 工具调用自己在 `arguments` 里写的 `name`。
 * 那是模型显式加载某个技能时才产生的记录，能被审计、也能在会话日志里复查。
 *
 * 刻意不做的事：不去猜「这个工具大概属于哪个技能」、不读技能目录去反推。
 * 通知里写一句错的「用了 X 技能」，比不写更糟——它会被当真。
 *
 * `arguments` 是模型给的 JSON 字符串，可能被截断或写坏，所以逐个 try
 * 包起来：解析失败就跳过那一条，不影响其它结果。
 */
export function skillNames(events, turn) {
  const seen = new Set();
  for (const event of events) {
    if (event?.type !== 'tool/call') continue;
    if (turn !== undefined && event?.data?.turn !== undefined && event.data.turn !== turn) continue;
    if (event?.data?.name !== 'skill') continue;
    const raw = event?.data?.arguments;
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    try {
      const parsed = JSON.parse(raw);
      const name = parsed?.name;
      if (typeof name === 'string' && name.trim() !== '') seen.add(name.trim());
    } catch {
      /* 参数写坏或截断：跳过这一条，不猜名字 */
    }
  }
  return [...seen];
}

/** 从事件流里找最近的会话标题。 */
export function sessionTitle(events, fallback = 'DSH 任务') {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type !== 'session/title') continue;
    const title = event?.data?.title;
    if (typeof title === 'string' && title.trim() !== '') return title.trim();
  }
  return fallback;
}

/** 正文里的三块内容：概要 / 耗时 / token。两个触发源共用。 */
function bodyLines({ reply, tools, skills, plugins, showSkills, showPlugins, durationMs, usage }) {
  const lines = [];

  /**
   * 排版规则（三处刻意为之，改之前先读这里）：
   *
   * 1. **不留空行。** 群消息的阅读成本主要在滚动，空行只是一种「高级感」，
   *    却让一条三屏的消息变成五屏。区块之间靠加粗标题和引用块区分就够了。
   * 2. **耗时贴在 token 标题行右侧。** 单独占一行（`**⏱️ 耗时**` + `> 3分12秒`）
   *    要花两行去说一个词，而它和 token 一样属于「这次跑了多久 / 花了多少」
   *    的计量信息，合在同一个标题行最自然。
   * 3. **工具调用带 🔧 图标**，放在概要下面一行；它原本是裸文本，在一堆
   *    标题里容易被当成正文漏看。
   */
  lines.push('**📋 任务概要**');
  if (reply !== '') {
    for (const line of reply.split('\n').slice(0, 6)) {
      const trimmed = line.trim();
      if (trimmed !== '') lines.push(`> ${trimmed}`);
    }
  } else {
    lines.push('> 本轮没有文字回复');
  }
  if (tools !== undefined && tools.total > 0) {
    lines.push(`🔧 **工具调用** ${tools.total} 次${tools.top ? `（${tools.top}）` : ''}`);
  }
  /**
   * 技能/插件这两行**只要功能开着就始终出现**，没用就写「无」。
   *
   * 之前是「没有就整行省略」，理由是少占地方。但省略会带来一个真实的困惑：
   * 收到一条没有技能行的通知时，读者无法区分「这一轮确实没用技能」和
   * 「这个插件根本不报技能」——两种情况的界面完全一样。写「无」是一次性的
   * 一个词，却把这件事说清楚了。
   *
   * 开关关掉时仍然整行不出现：那是用户明确选择不要这个信息，不是「没有」。
   */
  if (showSkills === true) {
    lines.push(`🧩 **技能** ${Array.isArray(skills) && skills.length > 0 ? skills.join('、') : '无'}`);
  }
  // 插件默认不显示：工具名到插件包的映射只能靠约定，猜错会被当真。
  if (showPlugins === true) {
    lines.push(`📦 **插件** ${Array.isArray(plugins) && plugins.length > 0 ? plugins.join('、') : '无'}`);
  }

  // 耗时不再单独占行：贴在 token 标题行右侧。
  lines.push(`**⏱️ 耗时** ${formatDuration(durationMs)}　**🔢 token 消耗**`);
  if (usage === undefined || usage.available === false) {
    lines.push('> 本轮未提供用量数据');
  } else {
    lines.push(
      `> 输入 ${formatNumber(usage.inputTokens)}　输出 ${formatNumber(usage.outputTokens)}`,
      `> 合计 **${formatNumber(usage.totalTokens)}**`
        + `${usage.cachedReadTokens > 0 ? `（含缓存命中 ${formatNumber(usage.cachedReadTokens)}）` : ''}`,
    );
    if (Array.isArray(usage.missing) && usage.missing.length > 0) {
      lines.push(`> 注：上游未提供 ${usage.missing.join('、')} token 数`);
    }
  }
  return lines;
}

/**
 * 渲染 DSH 会话回合的通知。
 *
 * 与上一版（task-notify）的正文完全一致：用户已经习惯这个格式，
 * 换插件没必要连排版一起换。
 */
export function renderSessionNotification(input) {
  const {
    reasonKind,
    durationMs,
    events = [],
    turn,
    maxExcerptChars = 400,
    modelLabel = '',
    showSkills = true,
    showPlugins = false,
  } = input;

  const usage = sumUsage(events, turn);
  const reply = lastReplyText(events, maxExcerptChars);
  const tools = toolSummary(events, turn);
  // 开关在调度器里判过一次，这里按结果决定取不取——取不到自然就不渲染。
  const skills = showSkills ? skillNames(events, turn) : [];
  const plugins = showPlugins ? pluginNamesOf(toolNamesUsed(events, turn)) : [];
  const title = sessionTitle(events);

  // 第一行就是结论徽标，紧接着正文——不留空行。
  const lines = [`**${statusBadge(reasonKind)}**　${reasonLabel(reasonKind)}`];
  lines.push(...bodyLines({ reply, tools, skills, plugins, showSkills, showPlugins, durationMs, usage }));

  const titleLine = modelLabel ? `${title} · ${modelLabel}` : title;
  return { title: titleLine, body: lines.join('\n') };
}

/* ------------------------------------------------------------------ *
 * 网关请求渲染（外部客户端）
 * ------------------------------------------------------------------ */

/**
 * 把网关侧的 usage（OpenAI 字段名）换算成渲染层用的形状。
 *
 * 网关内部已经统一成 `usageToOpenAI()` 的产物，这里只做字段改名，
 * 不再重新推导——否则两条路径的 token 数字会对不上。
 */
export function usageFromWire(usage) {
  if (usage === undefined || usage === null || typeof usage !== 'object') return undefined;
  const input = Number(usage.prompt_tokens);
  const output = Number(usage.completion_tokens);
  const total = Number(usage.total_tokens);
  const cached = Number(
    usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0,
  );
  const missing = [];
  if (!Number.isFinite(input)) missing.push('输入');
  if (!Number.isFinite(output)) missing.push('输出');
  return {
    available: true,
    inputTokens: Number.isFinite(input) ? input : 0,
    outputTokens: Number.isFinite(output) ? output : 0,
    totalTokens: Number.isFinite(total) ? total : (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0),
    cachedReadTokens: Number.isFinite(cached) ? cached : 0,
    missing,
  };
}

/**
 * 渲染一条网关请求的通知。
 *
 * 标题带客户端与模型：同一个群聊里可能同时有 Codex、一个脚本和别人的 SDK，
 * 「哪来的、用的哪个模型」是这条消息最该先说清的两件事。
 */
export function renderGatewayNotification(input) {
  const {
    reasonKind,
    durationMs,
    modelLabel = '',
    clientLabel = '',
    protocol = '',
    requestCount = 1,
    reply = '',
    toolCallCount = 0,
    skills,
    plugins,
    usage,
    maxExcerptChars = 400,
    failureMessage = '',
  } = input;

  const lines = [`**${statusBadge(reasonKind)}**　${reasonLabel(reasonKind)}`];
  if (reasonKind === 'error' && failureMessage !== '') {
    lines.push('**❌ 失败原因**', `> ${failureMessage}`);
  }
  lines.push(...bodyLines({
    reply: clampExcerpt(reply, maxExcerptChars),
    tools: toolCallCount > 0 ? { total: toolCallCount, top: '' } : undefined,
    skills,
    plugins,
    // 网关这条链路是外部客户端直接调模型，不经过 skill 工具，也没有插件
    // 工具的归属概念，所以这两行恒不出现——写「无」会让人以为本该有。
    showSkills: false,
    showPlugins: false,
    durationMs,
    usage,
  }));

  if (protocol !== '' || requestCount > 1) {
    lines.push('**🔌 请求**', `> ${[
      protocol !== '' ? protocol : '网关',
      requestCount > 1 ? `${requestCount} 次请求` : '',
    ].filter(Boolean).join(' · ')}`);
  }

  const suffix = [clientLabel, modelLabel].filter((part) => part !== '').join(' · ');
  const title = suffix !== '' ? `网关任务 · ${suffix}` : '网关任务';
  return { title, body: lines.join('\n') };
}

/** 网关的只读状态文本，设置页顶部用它告诉用户「网关现在是什么样」。 */
export function formatGatewayStatus(status) {
  if (status === undefined || status === null) return { ok: false, text: '网关状态未知' };
  const where = `${status.host}:${status.port}`;
  if (status.listening === false) {
    return { ok: false, text: `未监听（${where}）；绑定失败时日志里有原因` };
  }
  const auth = status.auth === true ? '需 Bearer 认证' : '免认证（仅回环）';
  return { ok: true, text: `监听 ${where} · ${status.models} 个模型 · ${auth}` };
}

/* ------------------------------------------------------------------ *
 * 插件（可选，默认关）
 * ------------------------------------------------------------------ */

/**
 * 工具名 → 插件包的保守映射。
 *
 * **这是全文件唯一一处「猜」**，所以默认关闭（见 config.js 的 showPlugins）。
 *
 * 为什么只能猜：DSH 的 `tools.register()` 不记录注册者，会话事件里也没有
 * 插件字段。要精确回答「用了哪个插件」，只能改 DSH 核心，那不是插件该做的事。
 *
 * 所以这里只收录**工具名与插件一一对应、且改名会在上游立刻暴露**的几项，
 * 并且：
 *   · 只认明确的前缀/全名，不做模糊匹配；
 *   · 内置工具（bash/read/edit/…）一律不在此表，绝不会被错认成插件；
 *   · 匹配不上就返回空，宁可不显示，也不写一个错的包名。
 *
 * 已知的错判风险（打开开关前值得知道）：
 *   · 同一个工具名如果被另一个插件抢占（DSH 允许覆盖），这里仍报旧插件；
 *   · 插件改版换了工具名，这里会漏报（表现为那一行少一个名字）。
 */
const TOOL_PLUGIN_HINTS = [
  // 工具名前缀 → npm 包名
  { prefix: 'web_', pkg: 'dsh-web-search-pro' },
  { prefix: 'browser_', pkg: '@anweat/dsh-browser' },
  { prefix: 'gh_', pkg: '@perrylink/dsh-github' },
  { names: ['pr_create', 'pr_merge', 'pr_update', 'issue_open', 'issue_comment', 'issue_close', 'review_post'], pkg: '@perrylink/dsh-github' },
  { names: ['workflow'], pkg: '@deepseek-ai/dsh-workflow-ptc' },
];

/** 从一堆工具名里反推插件包名（保守，匹配不上就不返回）。 */
export function pluginNamesOf(toolNames) {
  const found = new Set();
  for (const name of Array.isArray(toolNames) ? toolNames : []) {
    if (typeof name !== 'string' || name === '') continue;
    for (const hint of TOOL_PLUGIN_HINTS) {
      if (hint.names !== undefined && hint.names.includes(name)) { found.add(hint.pkg); continue }
      if (hint.prefix !== undefined && name.startsWith(hint.prefix)) found.add(hint.pkg);
    }
  }
  return [...found];
}

/** 本轮调用过的所有工具名（去重）。插件映射的输入。 */
export function toolNamesUsed(events, turn) {
  const names = new Set();
  for (const event of events) {
    if (event?.type !== 'tool/call') continue;
    if (turn !== undefined && event?.data?.turn !== undefined && event.data.turn !== turn) continue;
    const name = event?.data?.name;
    if (typeof name === 'string' && name !== '') names.add(name);
  }
  return [...names];
}
