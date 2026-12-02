/**
 * Codex 模型目录条目的构造规则 —— 唯一实现。
 *
 * 两份调用方共用这里，**不允许各写一份**：
 *   1. `build-dsh-catalog.cjs` —— 手工/脚本一次性生成整个目录；
 *   2. `index.js` 的 `syncCodexCatalog()` —— 网关启动时按真实模型列表增量同步。
 *
 * 为什么必须共享：这两处产出的条目会被 Codex 当成同一份数据。一旦规则漂移，
 * 手工跑一次脚本和网关自动同步一次，写出来的文件内容就会不一样，Codex 的
 * 下拉框会随「谁最后写的」而变，那种 bug 极难复现。所以规则只有这一份。
 *
 * 模块本身是纯函数：不读文件、不发网络、不碰全局状态，便于单独测试。
 */

/**
 * 会让 Codex 把第三方模型当成 Codex 原生模型的字段。必须剔除，
 * 否则它会按原生模型的协议（code_mode_only、多 agent）去驱动，而这些模型不会说。
 */
const CODEX_ONLY_FIELDS = ['multi_agent_version', 'multi_agent_reasoning_effort'];

/**
 * Codex 认识的推理档位强弱次序。
 *
 * 实测自 `codex debug models --bundled`：6 档模型的声明顺序是
 * low → medium → high → xhigh → max → ultra（`max` 在 `ultra` 之前）。
 * 顺序错了，Codex 画出来的滑块档位就排错。
 */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/**
 * 上游的别名 → Codex 的规范名。
 *
 * 为什么必须映射：Codex 的档位枚举是固定的，读目录时**静默丢弃**不认识的名字。
 * 而网关会把上游的原始叫法原样透传，于是 `disabled`、`off`、`light`、
 * `balanced`、`deep` 这些全被吞掉，滑块只剩零星几个落点
 * （实测 free 组的 deepseek-v4.1-flash-free 声明 4 档却只画 2 个）。
 *
 * 映射原则：保留语义与先后顺序，不改变强弱关系。
 *   disabled / off → none   （关闭思考；Codex 唯一的「关」档）
 *   light          → low    （rank 表里 light=2、low=3，最弱的有档位档）
 *   balanced       → medium （中档）
 *   deep           → high   （高档）
 */
const EFFORT_ALIAS = {
  disabled: 'none',
  off: 'none',
  light: 'low',
  balanced: 'medium',
  deep: 'high',
};

const CANONICAL_EFFORTS = new Set(['none', ...EFFORT_ORDER, 'persistent']);

/** 上游档位声明 → Codex 规范档位列表（保持上游给出的先后，去重）。 */
export function normalizeEfforts(declared) {
  const source = Array.isArray(declared)
    ? declared.filter((e) => typeof e === 'string' && e !== '')
    : [];
  const levels = [];
  for (const raw of source) {
    const mapped = EFFORT_ALIAS[raw] ?? raw;
    if (!CANONICAL_EFFORTS.has(mapped)) continue; // 不认识的直接丢，避免脏数据进目录
    if (!levels.includes(mapped)) levels.push(mapped);
  }
  if (levels.length === 0) levels.push('low', 'medium', 'high', 'max');
  return levels;
}

/**
 * Codex 真正会渲染的档位名。
 *
 * 实测 `codex debug models --bundled`：Codex 自带的 14 个模型里出现过的档位
 * 只有这六个 —— **没有 `minimal`**。`CANONICAL_EFFORTS` 里的 `minimal` 只是
 * 「上游可能这么说」，Codex 侧的界面并不认它。
 *
 * 这就是「上游 4 档、Codex 只显示 3 档」的真正原因：上游第 1 档若是 `minimal`，
 * 它进了目录也会被 Codex 静默丢弃，滑块永远少一个落点。
 */
const CODEX_VISIBLE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/**
 * 把上游档位投影到 Codex 真正会渲染的六个名字上。
 *
 * 关键点：**按序号映射，不按名字映射**。
 *
 * 用户提的正是这个：Codex 的档位 code 和模型自己的档位 code 大多数时候对不上，
 * 靠名字匹配会漏档、错序。所以这里只保留「第几档」这件事：
 *
 *   - 上游说有 n 档（去掉 `none` 这类关闭态之后）；
 *   - 就分配前 min(n, 6) 个 Codex 可见名；
 *   - 第 k 个可见名 ↔ 上游第 k 档，强弱关系只在**序号**上保持一致。
 *
 * 真实档位名由网关的 `slotize()` 在转发时按同一个序号换回去（`slotMap`），
 * 所以这里用哪个名字都不影响发给上游的请求体——名字只负责让 Codex 画出来。
 *
 * 为什么不用 `minimal`：Codex 不认，写了也会被丢，等于白掉一档。
 *
 * @param {string[]} levels `normalizeEfforts()` 的输出
 * @returns {string[]} Codex 可见的档位名，长度 = min(上游档位数, 6)
 */
export function projectToCodexEfforts(levels) {
  // 关闭态单独处理：`none` 在 Codex 里是合法的一档，且必须排最前。
  const off = levels.includes('none') ? ['none'] : [];
  const active = levels.filter((level) => level !== 'none' && level !== 'persistent');
  const room = CODEX_VISIBLE_EFFORTS.length - off.length;
  const visible = CODEX_VISIBLE_EFFORTS.slice(0, Math.min(active.length, room));
  // 上游一档都没声明时，别造出一个空档位表（Codex 会当成「不支持思考」）。
  return visible.length === 0 && off.length === 0
    ? ['low', 'medium', 'high', 'max']
    : [...off, ...visible];
}

/**
 * 由一条模板 + 一条网关模型描述，产出一个 Codex 目录条目。
 *
 * @param {object} template 来自 `codex debug models --bundled` 的一条条目
 * @param {object} model    网关 `/v1/models` 的一条（OpenAI 形状）
 * @param {number} index    该条目在列表中的下标（决定 priority）
 */
export function catalogEntryFor(template, model, index) {
  const id = model.id;
  const group = String(id).split('/')[0];
  const entry = JSON.parse(JSON.stringify(template));
  entry.slug = id;
  const groupLabel = group === 'buddy' ? 'Buddy' : group === 'deepseek' ? 'DeepSeek' : 'Free';
  const rawName = typeof model.name === 'string' && model.name !== '' ? model.name : id;
  entry.display_name = `${groupLabel} · ${rawName}`;
  entry.visibility = 'list';
  entry.supported_in_api = true;
  entry.description = `${group} group model exposed by the local DSH LLM gateway`;
  // `priority` orders the picker and is required by the catalog schema; keep one
  // unique, deterministic value per entry instead of dropping it.
  entry.priority = index + 1;
  // Plain function calling and ordinary text responses only.
  entry.tool_mode = null;
  entry.use_responses_lite = false;
  entry.apply_patch_tool_type = null;
  entry.web_search_tool_type = 'text_and_image';
  for (const field of CODEX_ONLY_FIELDS) delete entry[field];
  entry.experimental_supported_tools = [];
  entry.supports_search_tool = false;
  entry.supports_experimental_context = false;
  entry.supports_reasoning_effort_updates = false;
  entry.include_skills_usage_instructions = false;
  entry.include_plugin_usage_instructions = false;
  entry.include_apps_usage_instructions = false;
  if ('upgrade' in entry) entry.upgrade = null;
  if ('availability_nux' in entry) entry.availability_nux = null;

  const levels = normalizeEfforts(model.reasoning_supported_efforts);
  // 按序号投影到 Codex 真正会渲染的档位名（详见 projectToCodexEfforts）。
  // 上游第 k 档 ↔ 第 k 个可见名；真档位由网关 slotMap 在转发时换回去。
  const visibleEfforts = projectToCodexEfforts(levels);
  entry.supported_reasoning_levels = visibleEfforts.map((effort) => ({ effort, description: effort }));
  // 默认取该模型最高档，而不是拍一个固定值。
  const rankable = visibleEfforts.filter((e) => e !== 'none');
  entry.default_reasoning_level =
    rankable.length > 0 ? rankable[rankable.length - 1] : visibleEfforts.includes('none') ? 'none' : 'high';

  // 上下文窗口用模型标称值；拿不到才用模板兜底。
  if (typeof model.context_length === 'number' && model.context_length > 0) {
    entry.context_window = model.context_length;
    entry.max_context_window = model.context_length;
  }
  // 输出上限优先用上游自述；没有就按窗口 1/4 收口（Codex 会当 truncation limit）。
  const contextWindow = entry.context_window ?? 1_000_000;
  const declaredOut = typeof model.max_output_tokens === 'number' && model.max_output_tokens > 0
    ? model.max_output_tokens
    : Math.min(64_000, Math.floor(contextWindow / 4));
  entry.max_output_tokens = Math.min(declaredOut, Math.floor(contextWindow / 4));
  entry.truncation_policy = { mode: 'tokens', limit: entry.max_output_tokens };
  return entry;
}

/**
 * 网关**内部**模型条目 → `catalogEntryFor` 认识的 OpenAI 形状。
 *
 * **这条适配层来自一次真实事故**：`catalogEntryFor` 的入参契约是 `/v1/models`
 * 的响应（`id` / `context_length` / `max_output_tokens` /
 * `reasoning_supported_efforts`）。两份调用方拿到的并不是同一种东西：
 *
 *   - `build-dsh-catalog.cjs` 走 HTTP 拉 `/v1/models`，天然就是契约形状；
 *   - `index.js` 的 `syncCodexCatalog()` 用的是内存里的 `listModels()`，
 *     字段是 `publicId` / `contextWindow` / `maxTokens` / `slots`。
 *
 * 早期版本把内部条目直接喂进 `catalogEntryFor`，于是 `entry.slug = model.id`
 * 取到 `undefined` —— `JSON.stringify` 会把值为 `undefined` 的字段整个丢掉，
 * 落盘的目录里一条 `slug` 都没有。Codex 启动时解析这个文件，报
 * ``missing field `slug` `` 并拒绝加载配置，界面上就是那句
 * 「无法加载 ChatGPT 配置」。
 *
 * 翻译放在这里而不是调用方，是为了让两个入口继续共用同一份形状定义：
 * 谁再往 `catalogEntryFor` 里塞内部条目，都只可能经过这个函数。
 *
 * @param {object} entry `listModels()` 返回的内部条目
 * @returns {{id: string, name: string|undefined, context_length: number|undefined,
 *            max_output_tokens: number|undefined, reasoning_supported_efforts: string[]}}
 */
export function fromInternalEntry(entry) {
  return {
    id: entry?.publicId,
    name: entry?.name,
    context_length: entry?.contextWindow,
    max_output_tokens: entry?.maxTokens,
    reasoning_supported_efforts: entry?.slots,
  };
}

export { CODEX_ONLY_FIELDS, EFFORT_ORDER, EFFORT_ALIAS, CODEX_VISIBLE_EFFORTS };
