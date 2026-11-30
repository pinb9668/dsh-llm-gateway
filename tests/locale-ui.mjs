/**
 * 设置页的本地化回归测试。
 *
 * 用户实际报告：DSH 切成英文后，设置页仍全是中文。
 *
 * 根因有两个，都被这条测试守住：
 *   1. 词表里只有导航名，设置页正文全是硬编码中文；
 *   2. `apply()` 里写了 `const t = ctx.locale.bind(NS)`，遮蔽了模块级的 `t`，
 *      于是设置页用的仍是硬编码。
 *
 * 做法：用 `active: 'en-US'` 渲染整页，断言**输出里不出现任何中日韩字符**。
 * 这条比逐个断言单词更可靠——漏翻一处就会红。
 */
import { readFileSync } from 'node:fs';

const source = readFileSync(
  '/Users/zhaochen/Documents/deepseek-harness/default-workspace/bundles/dsh-llm-gateway/client.js', 'utf8');

let hookIndex = 0;
let states = [];
let effects = [];
const React = {
  createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length ? children : undefined } }),
  useState(initial) {
    const i = hookIndex++;
    if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
    return [states[i], (n) => { states[i] = typeof n === 'function' ? n(states[i]) : n }];
  },
  useEffect(fn) { effects.push(fn) },
  useCallback(fn) { return fn },
};

globalThis.window = { __ModuleLoader__: { load({ factory }) { globalThis.__p = factory((n) => n === 'react' ? React : {}); } } };
globalThis.document = {
  head: { appendChild() {}, removeChild() {} },
  createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
  addEventListener() {}, removeEventListener() {},
};
globalThis.EventSource = function () { this.addEventListener = () => {}; this.close = () => {} };

new Function(source)();

const registered = [];
const ctx = {
  locale: {
    bind: () => (k) => k,
    register: () => () => {},
    getLocale: () => ({ active: 'en-US' }),   // ← 英文
    subscribe: () => () => {},
  },
  effect: (fn) => { try { fn() } catch {} },
  slots: { inject: (o, fn) => fn(), register: (o, c) => { registered.push({ o, c }); return () => {} } },
  get: () => undefined,
};
__p.apply(ctx);

const page = registered.find((r) => r.o.id === 'llm-gateway');
const SAMPLE = {
  ok: true,
  settings: {
    enabled: true, reasons: ['completed','error','blocked','max-tokens'], notifySubagents: false,
    showSkills: true, showPlugins: false, lang: 'en',
    sources: { gateway: true, session: true },
    gateway: { settleSeconds: 12, showClient: true },
    inApp: { enabled: true, flashes: 18, durationSeconds: 6, color: '#22c55e' },
    sound: { enabled: false, volume: 0.5 },
    channels: {
      feishu: { enabled: false, webhook: '', secret: '' },
      dingtalk: { enabled: false, webhook: '', secret: '' },
      wecom: { enabled: false, webhook: '' },
      wechat: { enabled: false, serverchanSendKey: '', wxpusherAppToken: '' },
      telegram: { enabled: false, botToken: '', chatId: '' },
      slack: { enabled: false, webhook: '', botToken: '', channel: '' },
      discord: { enabled: false, webhook: '' },
      qq: { enabled: false, appId: '', appSecret: '', openid: '', groupOpenid: '' },
      email: { enabled: false, host: '', port: 465, user: '', pass: '', to: '' },
    },
  },
  status: { host: '127.0.0.1', port: 8392, listening: true, models: 70, auth: false, conflicts: ['@morgan9668/dsh-task-notify'] },
};
globalThis.fetch = async () => ({ ok: true, json: async () => SAMPLE });

const root = page.c(undefined);
const Settings = root.type;
Settings(root.props);
for (const fn of effects.splice(0)) fn();
await new Promise((r) => setTimeout(r, 20));
hookIndex = 0;
const tree = Settings(root.props);

const textOf = (node) => {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (typeof node !== 'object') return '';
  return textOf(node.props?.children);
};
const text = textOf(tree);

/**
 * 只检查渲染出来的文本还不够：`Toggle` / `Field` 的 label 是组件 props，
 * 文本提取器不会展开它们。红框里那排「完成 / 失败 / 被阻塞 / 超长截断 /
 * 被中止」正是 Toggle 的 label——只查 text 会漏掉，那正是这个 bug。
 *
 * 所以再收集整棵树里所有字符串型 props 值，一起查。
 */
const propStrings = [];
(function walkProps(node) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach(walkProps); return }
  for (const value of Object.values(node.props ?? {})) {
    if (typeof value === 'string') propStrings.push(value);
    else if (typeof value === 'object') walkProps(value);
    else if (Array.isArray(value)) walkProps(value);
  }
  walkProps(node.props?.children);
})(tree);
const allStrings = propStrings.join(' ') + ' ' + text;

const cjk = [...new Set((allStrings.match(/[\u4e00-\u9fff]+/g) ?? []))];
if (cjk.length > 0) {
  console.error('英文界面里仍有中文：', cjk.join(' | '));
  process.exit(1);
}
// 关键位置确实换成了英文（取直接渲染在叶子上的文案；Toggle 的 label
// 是组件 props，文本提取不展开它，所以不在此列）。
for (const en of ['Gateway & notifications', 'Trigger sources', 'Test notification', 'in-app notification']) {
  if (!text.includes(en)) {
    console.error(`英文界面缺少「${en}」`);
    process.exit(1);
  }
}
console.log(`✓ 英文环境下整页无中文残留（${text.length} 字符）`);
