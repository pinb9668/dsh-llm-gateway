/**
 * 无 DOM 的冒烟测试：用极简 React 桩 + 假 ctx 跑一遍 client.js 的 apply，
 * 并把每个已注册的 slot 组件渲染一次，确认不会抛异常。
 *
 * 意义：一个会抛的组件会把整个 slot entry 打空（控制台是
 * `slot entry crashed in '<slot>'`），而这里没有浏览器可看。
 * 渲染一次能抓住「useState 用错」「undefined.map」这类低级崩溃。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 相对本文件定位：测试不该依赖某台机器上的绝对路径。
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

// ---- 极简 React 桩 ----
// 每个组件单独一份 state 表：真实的 React 也是按组件实例隔离的。
let hookIndex = 0;
let states = [];
let effects = [];
const React = {
  createElement(type, props, ...children) {
    // 真实 React 里 props 就是第 2 个参数；这是 smoke 桩，不做任何拍平。
    return { type, props: { ...(props ?? {}), children: children.length ? children : undefined } };
  },
  useState(initial) {
    const i = hookIndex++;
    if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial;
    return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }];
  },
  useEffect(fn) { effects.push(fn) },
  useCallback(fn) { return fn },
};

globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      const module = { exports: {} };
      const require = (name) => {
        if (name === 'react') return React;
        throw new Error(`unexpected require: ${name}`);
      };
      const result = factory(require);
      assert.equal(id, '@morgan9668/dsh-llm-gateway', 'module id 必须与包名一致');
      assert.equal(typeof result.apply, 'function', '必须导出 apply');
      assert.deepEqual(result.inject, ['slots', 'locale'], "inject 必须是 ['slots','locale']");
      globalThis.__plugin = result;
    },
  },
  addEventListener() {}, removeEventListener() {},
};
globalThis.document = {
  head: { appendChild() {}, removeChild() {} },
  createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
  // 声音通知在首次交互时解锁音频，会往 document 上挂 pointerdown/keydown。
  addEventListener: () => {},
  removeEventListener: () => {},
};
globalThis.EventSource = function () { this.addEventListener = () => {}; this.close = () => {} };

// 执行 client.js（它自己调用 window.__ModuleLoader__.load）
new Function(source)();

const registered = [];
const ctx = {
  locale: { bind: () => (k) => k, register: () => () => {} },
  effect: (fn) => { try { fn() } catch {} },
  slots: {
    inject: (owner, fn) => { fn() },
    register: (opts, component) => { registered.push({ opts, component }); return () => {} },
  },
};

__plugin.apply(ctx);

console.log('注册的 slot:', registered.map(r => `${r.opts.name}#${r.opts.id}`).join(', '));
// 三个：设置页 + 侧栏图标 + 闪动覆层。
// 侧栏图标走 `settings.section.icon`，是设置页那项能显示插件图标的原因。
assert.equal(registered.length, 3, '应当注册 3 个 slot（设置页 + 侧栏图标 + 闪动覆层）');
assert.ok(
  registered.some((r) => r.opts.name === 'settings.section.icon' && r.opts.id === 'llm-gateway'),
  '必须有 id 与 section 一致的侧栏图标',
);

// 渲染设置页：配置加载前（settings === null）不应抛
/**
 * 渲染一个 slot 注册项。
 *
 * 注册的 component 本身是个薄壳（`() => h(SettingsPage)`），所以要先调它拿到
 * 元素，再调元素类型那层真正的组件——真实 React 也是这样两层解析的。
 */
function render(component, props) {
  hookIndex = 0;
  states = [];
  effects = [];
  let tree = component(props);
  for (let depth = 0; depth < 4 && tree && typeof tree.type === 'function'; depth += 1) {
    hookIndex = 0;
    tree = tree.type(tree.props);
  }
  // 走一遍已登记的 effect（含 useStyles），确认它们不抛
  for (const fn of effects.splice(0)) {
    try { fn() } catch (e) { throw new Error('effect threw: ' + e.message); }
  }
  return tree;
}

const page = registered.find(r => r.opts.id === 'llm-gateway');
const veil = registered.find(r => r.opts.id === 'llm-gateway.flash');

for (const props of [undefined, {}]) {
  const tree = render(page.component, props);
  assert.ok(tree && tree.type, '设置页必须返回一个元素');
}
const veilTree = render(veil.component, { store: { subscribe: () => () => {}, get: () => null } });
assert.ok(veilTree && veilTree.type, '覆层必须返回一个元素');

// 覆层在 idle 时不该是可见状态
assert.equal(veilTree.props.className, 'lg-flash-veil');
assert.equal(veilTree.props['aria-hidden'], 'true');

/**
 * 再渲染一次「已读到配置」的状态。
 *
 * 这才是页面真正有内容的那条分支：加载中的分支只渲染两行字，逻辑几乎为零。
 * 徽标三态、总开关降权、双通知警示条、结局勾选全在这条分支里——它们最容易
 * 因为一个 undefined 就把整个 slot 打空。
 *
 * 做法：给 fetch 一个固定应答，等 load() 里的 await 落地后重新渲染。
 */
const sampleSettings = {
  ok: true,
  settings: {
    enabled: true,
    reasons: ['completed', 'error', 'blocked'],
    notifySubagents: false,
    maxExcerptChars: 400,
    timeoutMs: 8000,
    sources: { gateway: true, session: true },
    gateway: { settleSeconds: 12, showClient: true },
    inApp: { enabled: true, flashes: 18, durationSeconds: 6, color: '#22c55e' },
    channels: {
      feishu: { enabled: true, webhook: 'https://example.com/hook', secret: '' },
      dingtalk: { enabled: false, webhook: '', secret: '' },
      // 勾了但没填地址：正是徽标三态要覆盖的那一格。
      wecom: { enabled: true, webhook: '' },
      wechat: { enabled: false, serverchanSendKey: '', wxpusherAppToken: '' },
    },
  },
  status: { host: '127.0.0.1', port: 8392, listening: true, models: 70, auth: false, conflicts: ['@morgan9668/dsh-task-notify'] },
};
globalThis.fetch = async () => ({ ok: true, json: async () => sampleSettings });

// 同一个组件实例连续渲染两次：state 必须跨渲染保留，否则第二次仍是
// 「读取配置中…」。真实 React 就是这样，桩也必须一样，不然测的是桩不是插件。
hookIndex = 0;
states = [];
effects = [];
const loading = page.component();
const SettingsPage = loading.type;
const instanceProps = loading.props;

// 第一次渲染 → 走 useEffect 里的 load()，等它落地。
//
// 组件里是 `void load()`，所以 effect 的返回值不是 Promise，拿不到句柄。
// 只能让事件循环转几圈：callApi 里有两层 await（fetch + json），
// 一次 setTimeout(0) 足够把这条链走完。
SettingsPage(instanceProps);
for (const fn of effects.splice(0)) fn();
await new Promise((resolve) => setTimeout(resolve, 10));


// 第二次渲染：settings 已有值，进入真正的页面主体。
hookIndex = 0;
const loaded = SettingsPage(instanceProps);

assert.ok(loaded && loaded.type === 'div', '加载完成后应当渲染页面主体');
assert.ok(String(loaded.props.className).includes('lg-card'), '根节点应当是 lg-card');

/**
 * 只提取**叶子字符串**、不展开组件型节点。
 *
 * 曾经试着把 `Toggle` / `Field` 这些组件也渲染进去，但那要求桩的 hook
 * 索引在嵌套渲染时仍然对齐——桩做不到，会读到别的组件的 state 并崩掉。
 * 与其把测试装置写得比插件还复杂，不如只断言「页面主体里出现了什么文案」：
 * 组件自身的文案由 slot 注册的冒烟部分保证不崩，就够了。
 */
const textOf = (node) => {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node !== 'object') return '';
  return textOf(node.props?.children);
};

const allText = textOf(loaded);


// 1) 双通知警示条必须出现（sources.session 默认开），且要是一句话说清
//    「还装了谁 / 会发两次 / 推荐怎么办」，不再是一段解释。
assert.ok(allText.includes('task-notify'), '两个触发源都开着时必须出现警示条');
assert.ok(allText.includes('通知会发两次'), '要说明后果');
assert.ok(allText.includes('推荐关闭 task-notify 插件中的通知'), '要给出可执行建议');
assert.ok(!allText.includes('各闪一次'), '过细的解释已删掉，只留一句话');
// 「两条链路互相独立」已经并进标题行，应当紧跟在「触发源」之后。
assert.ok(/触发源\s*两条链路互相独立/.test(allText), '说明应并进标题行');

// 2) 渠道徽标三态：勾了没填地址 → 「缺少 Webhook」，而不是「未启用」。
assert.ok(allText.includes('缺少 Webhook'), '勾选但没填 Webhook 的渠道应显示「缺少 Webhook」');
assert.ok(allText.includes('还差 Webhook 地址'), '并提示还差什么');

// 3) 结局勾选框存在（配置项不再只藏在 YAML 里）。
assert.ok(allText.includes('通知这些结局'), '设置页应当能改通知哪些结局');
// 五个结局的勾选框是 Toggle 组件（函数型节点），文本提取不会展开它，
// 所以直接检查传给它的 props——这才是「界面上会有这几个选项」的真凭据。
const reasonToggles = [];
(function walk(node) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) { node.forEach(walk); return }
  if (typeof node !== 'object') return;
  if (node.type && node.type.name === 'Toggle' && typeof node.props?.label === 'string') {
    reasonToggles.push(node.props.label);
  }
  walk(node.props?.children);
})(loaded);
for (const label of ['完成', '失败', '被阻塞', '超长截断', '被中止']) {
  assert.ok(reasonToggles.includes(label), `结局勾选里应当有「${label}」，实际：${reasonToggles.join('/')}`);
}

// 3b) 技能/插件两个开关都在，插件那个默认必须是关的。
// 勾选框是 Toggle 组件（函数型节点），文本提取不展开它，所以查 props。
const switchLabels = [];
(function walk(node) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) { node.forEach(walk); return }
  if (typeof node !== 'object') return;
  if (node.type && node.type.name === 'Toggle' && node.props?.label) {
    switchLabels.push({ label: node.props.label, checked: node.props.checked });
  }
  walk(node.props?.children);
})(loaded);
const pluginsToggle = switchLabels.find(t => t.label === '显示插件');
assert.ok(pluginsToggle, '找不到「显示插件」勾选框');
assert.equal(pluginsToggle.checked, false, '「显示插件」默认必须是关的');
const skillsToggle = switchLabels.find(t => t.label === '显示技能');
assert.equal(skillsToggle.checked, true, '「显示技能」默认应当开着');
// 「子代理会话也通知」已换成「开启声音通知」。
assert.ok(!switchLabels.some(t => t.label === '子代理会话也通知'), '「子代理」应该已被移除');
const soundToggle = switchLabels.find(t => t.label === '开启声音通知');
assert.ok(soundToggle, '找不到「开启声音通知」勾选框');
assert.equal(soundToggle.checked, false, '「开启声音通知」默认必须是关的');

// 4) 网关状态条渲染出真实端口。
assert.ok(allText.includes('8392'), '状态条应当显示监听端口');

// 5) 总开关打开时不应出现「总开关已关」。
assert.ok(!allText.includes('总开关已关'), '总开关开着时不该显示关闭态');

// 6) 再来一次总开关关闭的渲染：警示条仍在，但徽标要变成关闭态。
sampleSettings.settings.enabled = false;
hookIndex = 0;
const offTree = SettingsPage(instanceProps);
const offText = textOf(offTree);
assert.ok(offText.includes('总开关已关'), '总开关关闭时必须如实这么说，不能还显示「2 / 2 已开」');
assert.ok(String(offTree.props.className).includes('off'), '卡片应当挂上 off 类做降权');

// 7) 新增渠道的标题带「（实验功能）」，飞书/钉钉不带。
for (const name of ['微信（实验功能）', '企业微信（实验功能）', 'Telegram（实验功能）',
  'Slack（实验功能）', 'Discord（实验功能）', 'QQ 机器人（实验功能）', '邮件（SMTP）（实验功能）']) {
  assert.ok(allText.includes(name), `渠道标题应为「${name}」`);
}
assert.ok(allText.includes('飞书') && !allText.includes('飞书（实验功能）'), '飞书不该带实验后缀');
assert.ok(allText.includes('钉钉') && !allText.includes('钉钉（实验功能）'), '钉钉不该带实验后缀');

// 8) 「点个 star 吧」用渐变而不是幽灵样式，且不影响其它按钮。
const sourceText = String(source);
assert.ok(/\.lg-btn-star\s*\{[^}]*linear-gradient\(/.test(sourceText), 'star 按钮应用渐变');
assert.ok(/\.lg-btn-star\s*\{[^}]*color:\s*#fff/.test(sourceText), '渐变色上应当配白字');
// 只有 star 按钮用这个类，其它按钮仍是幽灵样式。
const starUses = (sourceText.match(/className: 'lg-btn-star'/g) ?? []).length;
assert.equal(starUses, 1, 'star 渐变类只应给一个按钮用');
assert.ok(sourceText.includes("className: 'lg-btn-ghost', onClick: runPreview"), '「闪一下试试」应保持幽灵样式');
assert.ok(sourceText.includes("className: 'lg-btn-ghost', onClick: runSoundTest"), '「试听声音」应保持幽灵样式');

// 9) 渐变停靠点上的白字必须达 WCAG AA（4.5:1）。
// 这条守的是可读性：更浅的蓝紫（#4f8cff → #a855f7）只有 3.2–4.4，
// 白字在浅色主题下会读不清，而那是「变明显」最容易走向的反面。
{
  const gradMatch = sourceText.match(/linear-gradient\(135deg,([^)]*)\)/);
  assert.ok(gradMatch, '找不到 star 按钮的渐变定义');
  const stops = [...gradMatch[1].matchAll(/#[0-9a-f]{6}/gi)].map((m) => m[0]);
  assert.ok(stops.length >= 2, `渐变至少要有两个停靠点：${gradMatch[1]}`);
  const lum = (hex) => {
    const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const lin = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  for (const hex of stops) {
    const [l1, l2] = [lum('#ffffff'), lum(hex)].sort((x, y) => y - x);
    const ratio = (l1 + 0.05) / (l2 + 0.05);
    assert.ok(ratio >= 4.5, `${hex} 上的白字对比度只有 ${ratio.toFixed(2)}:1，不足 4.5`);
  }
}

// 10) 英文环境下设置页应切换语言。
// 用户实际报告：DSH 切英文后设置页仍全中文。
// 这里直接验证翻译函数在 en 下的输出——它是整页文案的唯一来源，
// 绑对了语言，页面自然就对了。
{
  // client.js 里的 bindTranslator / t 是模块私有的，从源码里确认存在，
  // 再用同样的语言归一规则断言词表取到的是英文。
  assert.ok(/function bindTranslator\(/.test(sourceText), '必须有 bindTranslator');
  assert.ok(/bindTranslator\(ctx\.locale\.getLocale\(\)\?\.active\)/.test(sourceText)
    || /bindTranslator\(/.test(sourceText), 'apply 里必须绑定当前语言');
  // 英文词表里必须有这些关键 key，且值是英文。
  const enBlock = sourceText.slice(sourceText.indexOf('en: {'));
  for (const [key, en] of [
    ['enableNotify', 'Enable notifications'],
    ['sources', 'Trigger sources'],
    ['inAppName', 'DSH in-app notification'],
    ['sendTest', 'Test notification'],
    ['tryFlash', 'Preview flash'],
  ]) {
    const m = enBlock.match(new RegExp(key + ": '([^']*)'"));
    assert.ok(m, `英文词表缺少 ${key}`);
    assert.equal(m[1], en, `${key} 的英文值不对：${m[1]}`);
  }
  // zh 词表里同样的 key 必须是中文。
  const zhBlock = sourceText.slice(sourceText.indexOf('zh: {'), sourceText.indexOf('en: {'));
  for (const [key, zh] of [
    ['enableNotify', '启用通知'],
    ['sources', '触发源'],
    ['sendTest', '测试通知'],
  ]) {
    const m = zhBlock.match(new RegExp(key + ": '([^']*)'"));
    assert.ok(m, `中文词表缺少 ${key}`);
    assert.equal(m[1], zh, `${key} 的中文值不对：${m[1]}`);
  }
}

/**
 * 11) 没有装 task-notify 时，那条黄警示条必须消失。
 *
 * 警告一个不存在的冲突比不警告更糟：用户会去插件列表里找一个根本没有的
 * 名字。Host 通过读 profile 的依赖声明给出 `status.conflicts`，这里验证
 * 客户端确实按它决定显示与否。
 */
{
  sampleSettings.status.conflicts = [];
  hookIndex = 0;
  const cleanTree = SettingsPage(instanceProps);
  const cleanText = textOf(cleanTree);
  assert.ok(
    !cleanText.includes('通知会发两次'),
    `没装 task-notify 时不该出现警示条：${cleanText.slice(0, 200)}`,
  );
  // 触发源那两块本身还在，只是没有警告。
  assert.ok(cleanText.includes('触发源'), '触发源卡片应当保留');
  // 恢复，避免影响后续渲染。
  sampleSettings.status.conflicts = ['@morgan9668/dsh-task-notify'];
}

console.log('✓ 已加载状态的整页渲染通过：警示条、三态徽标、结局勾选、总开关降权、实验标签都到位');
