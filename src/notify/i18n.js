/**
 * 通知正文的双语文案。
 *
 * ## 为什么通知正文的语言要单独处理
 *
 * 设置页的文案走客户端 `ctx.locale`（跟随 DSH 语言）。但**通知正文是 Host
 * 侧生成的**——群消息发出去的时候，没有浏览器在场，也没有 `ctx.locale`。
 *
 * Host 侧也拿不到用户选的界面语言：语言偏好存在浏览器侧，Host 的
 * `settings` 服务里没有这一项。所以只能由客户端把当前语言写进配置，
 * Host 渲染通知时读它。
 *
 * 这也是为什么 `lang` 是个普通配置字段而不是运行时探测：它必须能被
 * 明确地存下来、跨越进程重启、也能被用户手工覆盖。
 */

/** 支持的语言。目前两种，值就是 DSH 的 locale id。 */
export const SUPPORTED_LANGS = ['zh', 'en'];

/**
 * 把任意 locale id 收敛成我们支持的一种。
 *
 * DSH 的语言 id 可能带地区（`zh-CN`、`en-US`），也可能有别的语言。
 * 规则：认语言主标签；不认识就回落英文——英文是所有 locale 的兜底，
 * 这一点和 DSH 自己的 fallback 链一致。
 */
export function normalizeLang(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === '') return 'zh';
  const primary = value.split(/[-_]/)[0];
  return SUPPORTED_LANGS.includes(primary) ? primary : 'en';
}

const ZH = {
  'reason.completed': '已完成',
  'reason.error': '出错',
  'reason.blocked': '被阻塞',
  'reason.max-tokens': '超出输出上限',
  'reason.aborted': '已中止',
  'reason.interrupted': '已中断',
  'reason.unknown': '未知',

  'badge.completed': '✅ 任务完成',
  'badge.error': '❌ 任务出错',
  'badge.blocked': '⏸️ 任务待处理',
  'badge.max-tokens': '⚠️ 输出被截断',
  'badge.aborted': '⏹️ 任务已中止',
  'badge.default': 'ℹ️ 回合结束',

  'label.summary': '**📋 任务概要**',
  'label.tools': '🔧 **工具调用**',
  'label.skills': '🧩 **技能**',
  'label.plugins': '📦 **插件**',
  'label.timing': '**⏱️ 耗时**',
  'label.tokens': '**🔢 token 消耗**',
  'label.request': '**🔌 请求**',
  'label.failure': '**❌ 失败原因**',

  'body.noReply': '> 本轮没有文字回复',
  'body.noUsage': '> 本轮未提供用量数据',
  'body.inputOutput': '> 输入 {input}　输出 {output}',
  'body.total': '> 合计 **{total}**',
  'body.cached': '（含缓存命中 {cached}）',
  'body.missingUsage': '> 注：上游未提供 {fields} token 数',
  'body.toolTimes': ' {count} 次',
  'body.none': '无',
  'body.unknown': '未知',
  'body.requests': '{count} 次请求',
  'body.gateway': '网关',

  'unit.ms': '{value}毫秒',
  'unit.seconds': '{value}秒',
  'unit.minutes': '{minutes}分{seconds}秒',
  'unit.hours': '{hours}小时{minutes}分',
  'unit.input': '输入',
  'unit.output': '输出',
};

const EN = {
  'reason.completed': 'Completed',
  'reason.error': 'Failed',
  'reason.blocked': 'Blocked',
  'reason.max-tokens': 'Output limit reached',
  'reason.aborted': 'Aborted',
  'reason.interrupted': 'Interrupted',
  'reason.unknown': 'Unknown',

  'badge.completed': '✅ Task completed',
  'badge.error': '❌ Task failed',
  'badge.blocked': '⏸️ Task blocked',
  'badge.max-tokens': '⚠️ Output truncated',
  'badge.aborted': '⏹️ Task aborted',
  'badge.default': 'ℹ️ Turn ended',

  'label.summary': '**📋 Summary**',
  'label.tools': '🔧 **Tool calls**',
  'label.skills': '🧩 **Skills**',
  'label.plugins': '📦 **Plugins**',
  'label.timing': '**⏱️ Elapsed**',
  'label.tokens': '**🔢 Token usage**',
  'label.request': '**🔌 Request**',
  'label.failure': '**❌ Failure reason**',

  'body.noReply': '> No text reply this turn',
  'body.noUsage': '> Usage was not provided for this turn',
  'body.inputOutput': '> Input {input}　Output {output}',
  'body.total': '> Total **{total}**',
  'body.cached': ' (cached {cached})',
  'body.missingUsage': '> Note: upstream did not provide {fields} tokens',
  'body.toolTimes': ' ×{count}',
  'body.none': 'none',
  'body.unknown': 'unknown',
  'body.requests': '{count} requests',
  'body.gateway': 'gateway',

  'unit.ms': '{value}ms',
  'unit.seconds': '{value}s',
  'unit.minutes': '{minutes}m {seconds}s',
  'unit.hours': '{hours}h {minutes}m',
  'unit.input': 'input',
  'unit.output': 'output',
};

const DICTS = { zh: ZH, en: EN };

/**
 * 取一条文案并填占位符。
 *
 * 占位符写成 `{name}`，只做简单替换——跨语言插值最稳的形态，
 * 不用考虑语序问题（整条文案由译者重写）。
 */
export function translate(lang, key, vars = {}) {
  const dict = DICTS[normalizeLang(lang)] ?? EN;
  const template = dict[key] ?? DICTS.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (whole, name) =>
    (vars[name] === undefined ? whole : String(vars[name])));
}

/** 绑一个语言，返回 `t(key, vars)`。渲染函数里用这个，避免到处传 lang。 */
export function translator(lang) {
  const normalized = normalizeLang(lang);
  return (key, vars) => translate(normalized, key, vars);
}
