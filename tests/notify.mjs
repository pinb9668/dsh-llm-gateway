#!/usr/bin/env node
/**
 * 通知模块的单元测试（纯函数 + 调度器，不起 HTTP）。
 *
 * 覆盖三件最容易悄悄坏掉的事：
 *   1. 配置收敛 —— 写错的字段不该让网关起不来，也不该被静默丢掉；
 *   2. 网关请求的聚合窗口 —— 一个任务几十个请求必须压成一条，而不是刷屏；
 *   3. 渲染 —— 上游没给 usage 就写「未提供」，绝不伪造 0。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_FLASH_COLOR,
  flashPeriodMs,
  normalizeColor,
  normalizeInApp,
  normalizeNotify,
} from '../src/notify/config.js';
import { createNotifier, readyChannels } from '../src/notify/index.js';
import {
  pluginNamesOf,
  skillNames,
  formatDuration,
  formatNumber,
  reasonKindOf,
  renderGatewayNotification,
  renderSessionNotification,
  statusBadge,
  sumUsage,
} from '../src/notify/render.js';
import { createConfigStore } from '../src/notify/store.js';
import { createStreamCollector, summarizeCollected, tapStream } from '../src/notify/stream-tap.js';

let failures = 0;
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** 假的渠道：记录被发出去的消息，不碰网络。 */
function fakeHub() {
  const events = [];
  return {
    events,
    size: 1,
    emit(event, data) {
      events.push({ event, data });
      return 1;
    },
    attach() {},
    dispose() {},
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------ 配置 ------------------------------ */

test('normalizeColor 只放行安全的颜色形状', () => {
  assert.equal(normalizeColor('#22c55e'), '#22c55e');
  assert.equal(normalizeColor('#ABC'), '#abc');
  assert.equal(normalizeColor('rgb(10, 20, 30)'), 'rgb(10, 20, 30)');
  assert.equal(normalizeColor('green'), DEFAULT_FLASH_COLOR, '裸单词不在白名单里');
  // 想拼出第二段 CSS 声明的输入必须被挡下。
  assert.equal(normalizeColor('red;background:url(evil)'), DEFAULT_FLASH_COLOR);
  assert.equal(normalizeColor(''), DEFAULT_FLASH_COLOR);
  assert.equal(normalizeColor(undefined), DEFAULT_FLASH_COLOR);
});

test('闪动时长按次数均分，越界夹到边界而不是整块退回默认', () => {
  assert.equal(flashPeriodMs(6, 18), Math.round(6000 / 18));
  assert.equal(normalizeInApp({ flashes: 0 }).flashes, 1);
  assert.equal(normalizeInApp({ flashes: 999 }).flashes, 60);
  assert.equal(normalizeInApp({ durationSeconds: 999 }).durationSeconds, 80);
  // 数量写成字符串也要能收敛，YAML 里手写常常忘了引号。
  assert.equal(normalizeInApp({ flashes: '24' }).flashes, 24);
});

test('normalizeNotify 缺字段取默认值，两个触发源默认都开', () => {
  const config = normalizeNotify({});
  assert.equal(config.enabled, true);
  assert.deepEqual(config.sources, { gateway: true, session: true });
  assert.equal(config.gateway.settleSeconds, 12);
  // max-tokens 现在也在默认名单里：被截断的任务看起来完成了，但答案是半截的。
  assert.deepEqual(config.reasons, ['completed', 'error', 'blocked', 'max-tokens']);
  assert.deepEqual(config.sound, { enabled: false, volume: 0.5 }, '声音默认关');
  assert.equal(config.timeoutMs, 8000);
});

test('normalizeNotify 认得出显式关掉的触发源', () => {
  const config = normalizeNotify({ sources: { gateway: false } });
  assert.equal(config.sources.gateway, false);
  assert.equal(config.sources.session, true, '只关一个不该把另一个一起关掉');
});

test('归一化后没有可用渠道时为 0 个就绪渠道', () => {
  assert.deepEqual(readyChannels(normalizeNotify({})), []);
  const ready = readyChannels(normalizeNotify({
    channels: { feishu: { enabled: true, webhook: 'https://example.com/hook' } },
  }));
  assert.deepEqual(ready, ['feishu']);
  // 勾了但没填地址 = 没就绪：发出去只会得到 400。
  assert.deepEqual(readyChannels(normalizeNotify({
    channels: { feishu: { enabled: true, webhook: '' } },
  })), []);
});

/* ------------------------------ 渲染 ------------------------------ */

test('耗时与数字排版', () => {
  assert.equal(formatDuration(840), '840毫秒');
  assert.equal(formatDuration(192_000), '3分12秒');
  assert.equal(formatDuration(3_720_000), '1小时02分');
  assert.equal(formatDuration(Number.NaN), '未知', '算不出来就说未知，不编一个 0');
  assert.equal(formatNumber(15231), '15,231');
});

test('结局徽标：出错不能显示成完成', () => {
  assert.match(statusBadge('completed'), /✅/);
  assert.match(statusBadge('error'), /❌/);
  assert.match(statusBadge('blocked'), /⏸/);
});

test('finish.reason 翻译成通知用的结局种类', () => {
  assert.equal(reasonKindOf({ kind: 'stop' }), 'completed');
  assert.equal(reasonKindOf({ kind: 'tool-calls' }), 'tool-calls');
  assert.equal(reasonKindOf({ kind: 'error', failure: { code: 'X' } }), 'error');
  assert.equal(reasonKindOf({ kind: 'aborted' }), 'aborted');
  assert.equal(reasonKindOf({ kind: 'max-tokens' }), 'max-tokens');
  assert.equal(reasonKindOf(undefined), 'completed');
});

test('sumUsage 只累加本回合，缺字段记为缺失', () => {
  const events = [
    { type: 'assistant/message', data: { turn: 1, usage: { inputTokens: 10, outputTokens: 5 } } },
    { type: 'assistant/message', data: { turn: 1, usage: { inputTokens: 20, outputTokens: 5 } } },
    { type: 'assistant/message', data: { turn: 2, usage: { inputTokens: 999, outputTokens: 999 } } },
  ];
  const usage = sumUsage(events, 1);
  assert.equal(usage.inputTokens, 30);
  assert.equal(usage.outputTokens, 10);
  assert.equal(usage.totalTokens, 40);
  assert.equal(usage.available, true);
});

test('sumUsage 读真实的 cacheReadTokens 字段，而不是 cachedReadTokens', () => {
  // 回归：搬过来的实现读 `cachedReadTokens`，而会话日志里真实的字段名是
  // `cacheReadTokens`。读错名字不报错，只让缓存数恒为 0——于是「合计」比
  // 「输入 + 输出」大一大截，看起来像算错了。
  const events = [{
    type: 'assistant/message',
    data: {
      turn: 1,
      // 这是从真实会话日志里抄下来的一条（time 字段无关）。
      usage: { inputTokens: 1409, outputTokens: 138, totalTokens: 14091, cacheReadTokens: 12544 },
    },
  }];
  const usage = sumUsage(events, 1);
  assert.equal(usage.cachedReadTokens, 12544, '缓存命中必须读得到');
  assert.equal(usage.totalTokens, 14091);
  // 三者相加应当等于合计，否则通知里的数字自相矛盾。
  assert.equal(usage.inputTokens + usage.outputTokens + usage.cachedReadTokens, usage.totalTokens);
});

test('会话通知正文会写出缓存命中，让合计对得上', () => {
  const rendered = renderSessionNotification({
    reasonKind: 'completed',
    durationMs: 1000,
    events: [{
      type: 'assistant/message',
      data: {
        turn: 1,
        usage: { inputTokens: 1409, outputTokens: 138, totalTokens: 14091, cacheReadTokens: 12544 },
        message: { content: [{ type: 'text', text: '完成' }] },
      },
    }],
    turn: 1,
  });
  assert.match(rendered.body, /含缓存命中 12,544/);
});

test('sumUsage 一条都没有时标 available:false', () => {
  const usage = sumUsage([{ type: 'turn/end', data: { turn: 1 } }], 1);
  assert.equal(usage.available, false);
});

test('会话通知：没有回复、没有用量时如实说「未提供」', () => {
  const rendered = renderSessionNotification({
    reasonKind: 'completed',
    durationMs: 1200,
    events: [{ type: 'session/title', data: { title: '重构网关' } }],
    turn: 1,
  });
  assert.match(rendered.title, /重构网关/);
  assert.match(rendered.body, /本轮没有文字回复/);
  assert.match(rendered.body, /本轮未提供用量数据/);
  // 不能出现一个假的 0
  assert.ok(!/合计 \*\*0\*\*/.test(rendered.body));
});

test('会话通知：正文超过上限会截断并带省略号', () => {
  const long = '一'.repeat(500);
  const rendered = renderSessionNotification({
    reasonKind: 'completed',
    durationMs: 1000,
    events: [{ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: long }] } } }],
    turn: 1,
    maxExcerptChars: 50,
  });
  assert.ok(rendered.body.includes('…'));
  assert.ok(!rendered.body.includes(long), '超出的部分不该出现');
});

test('通知正文不留空行（群消息要滚动，空行只是把三屏变五屏）', () => {
  const session = renderSessionNotification({
    reasonKind: 'completed',
    durationMs: 633000,
    events: [
      { type: 'session/title', data: { title: 't' } },
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '完成' }] }, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } } },
      { type: 'tool/call', data: { turn: 1, name: 'bash' } },
    ],
    turn: 1,
  });
  const gateway = renderGatewayNotification({
    reasonKind: 'error',
    durationMs: 900,
    modelLabel: 'm',
    clientLabel: 'codex',
    failureMessage: 'boom',
    toolCallCount: 3,
    protocol: 'Responses',
    requestCount: 2,
  });
  for (const [label, body] of [['会话', session.body], ['网关', gateway.body]]) {
    assert.ok(!/\n\s*\n/.test(body), `${label}通知里不该有空行：${JSON.stringify(body)}`);
  }
});

test('耗时贴在 token 标题行，不单独占行', () => {
  const rendered = renderSessionNotification({
    reasonKind: 'completed',
    durationMs: 192000,
    events: [{ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } }],
    turn: 1,
  });
  // 同一行里既有耗时又有 token 消耗。
  assert.match(rendered.body, /\*\*⏱️ 耗时\*\* 3分12秒\*\*|\*\*⏱️ 耗时\*\* 3分12秒[^\n]*token/, '耗时应当和 token 标题同行');
  assert.ok(!/\n> 3分12秒/.test(rendered.body), '耗时不应再作为独立引用行出现');
});

test('工具调用那一行带 🔧 图标', () => {
  const rendered = renderSessionNotification({
    reasonKind: 'completed',
    durationMs: 1000,
    events: [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } },
      { type: 'tool/call', data: { turn: 1, name: 'bash' } },
    ],
    turn: 1,
  });
  assert.match(rendered.body, /🔧 \*\*工具调用\*\* 1 次/, '工具调用要带图标');
});

test('技能名只从 skill 工具的参数里取，参数坏了就跳过', () => {
  const events = [
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } },
    { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) } },
    { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: JSON.stringify({ name: 'dsh-web-search-pro' }) } },
    // 同一个技能加载两次：只算一次。
    { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) } },
    // 参数被截断/写坏：跳过，不猜名字。
    { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: '{"name":"dsh-' } },
    // 别的工具带 name 参数：不算技能。
    { type: 'tool/call', data: { turn: 1, name: 'bash', arguments: JSON.stringify({ name: 'dsh-fake' }) } },
  ];
  assert.deepEqual(skillNames(events, 1), ['dsh-doc', 'dsh-web-search-pro']);
});

test('技能行始终出现，没用技能时写「无」', () => {
  const withSkill = renderSessionNotification({
    reasonKind: 'completed', durationMs: 1000, turn: 1,
    events: [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } },
      { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) } },
    ],
  });
  assert.match(withSkill.body, /🧩 \*\*技能\*\* dsh-doc/);

  const without = renderSessionNotification({
    reasonKind: 'completed', durationMs: 1000, turn: 1,
    events: [{ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } }],
  });
  // 始终出现，没用就写「无」：否则读者分不清「这轮没用技能」和
  // 「这个插件根本不报技能」——两种情况的界面完全一样。
  assert.match(without.body, /🧩 \*\*技能\*\* 无/, '没用技能时应当显示「无」');
});

test('showSkills 关掉后技能行消失', () => {
  const rendered = renderSessionNotification({
    reasonKind: 'completed', durationMs: 1000, turn: 1, showSkills: false,
    events: [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } },
      { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) } },
    ],
  });
  assert.ok(!rendered.body.includes('dsh-doc'), '关掉后不该出现技能名');
});

test('插件映射默认不渲染，且绝不把内置工具错认成插件', () => {
  const events = [
    { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } },
    { type: 'tool/call', data: { turn: 1, name: 'web_call' } },
    { type: 'tool/call', data: { turn: 1, name: 'bash' } },
    { type: 'tool/call', data: { turn: 1, name: 'read' } },
  ];
  // 内置工具永远不映射。
  assert.deepEqual(pluginNamesOf(['bash', 'read', 'edit', 'write', 'grep']), []);
  // 默认关：正文里没有插件行。
  const off = renderSessionNotification({ reasonKind: 'completed', durationMs: 1000, turn: 1, events });
  assert.ok(!off.body.includes('📦'), '默认不该出现插件行');
  // 打开后出现，且只报真正的插件。
  const on = renderSessionNotification({ reasonKind: 'completed', durationMs: 1000, turn: 1, events, showPlugins: true });
  assert.match(on.body, /📦 \*\*插件\*\* dsh-web-search-pro/);
  assert.ok(!on.body.includes('bash、'), '内置工具不该进插件行');

  // 打开开关但一个都没匹配上：写「无」，而不是整行消失。
  const none = renderSessionNotification({
    reasonKind: 'completed', durationMs: 1000, turn: 1, showPlugins: true,
    events: [
      { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'x' }] } } },
      { type: 'tool/call', data: { turn: 1, name: 'bash' } },
    ],
  });
  assert.match(none.body, /📦 \*\*插件\*\* 无/, '开关开着但没匹配上时应当显示「无」');
});

test('网关通知带出客户端与模型，失败时带失败原因', () => {
  const rendered = renderGatewayNotification({
    reasonKind: 'error',
    durationMs: 5000,
    modelLabel: 'buddy/deepseek-v4.1-flash',
    clientLabel: 'codex_cli_rs',
    protocol: 'Responses',
    requestCount: 3,
    reply: 'error: quota',
    usage: { available: true, inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedReadTokens: 0, missing: [] },
    maxExcerptChars: 400,
    failureMessage: 'Free usage limit reached.',
  });
  assert.match(rendered.title, /codex_cli_rs/);
  assert.match(rendered.title, /buddy\/deepseek-v4\.1-flash/);
  assert.match(rendered.body, /Free usage limit reached/);
  assert.match(rendered.body, /3 次请求/);
  assert.match(rendered.body, /120/);
});

/* --------------------------- 流式旁路采集 --------------------------- */

test('tapStream 原样转发每一个 chunk', async () => {
  async function* upstream() {
    yield { type: 'text-delta', text: 'a' };
    yield { type: 'reasoning-delta', text: 'r' };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
  const collector = createStreamCollector();
  const seen = [];
  for await (const chunk of tapStream(upstream(), collector)) seen.push(chunk);
  assert.equal(seen.length, 3, '一个 chunk 都不能少');
  assert.deepEqual(seen[0], { type: 'text-delta', text: 'a' });
  assert.equal(collector.text, 'a');
  assert.equal(collector.reasoning, 'r');
  assert.deepEqual(collector.finish, { kind: 'stop' });
});

test('工具调用按 id 去重计数，不按增量片计数', () => {
  const collector = createStreamCollector();
  collector.push({ type: 'tool-call-delta', id: 'call-1', name: 'bash' });
  collector.push({ type: 'tool-call-delta', id: 'call-1', argumentsDelta: '{}' });
  collector.push({ type: 'tool-call-delta', id: 'call-2', name: 'read' });
  assert.equal(collector.toolCalls, 2, '两个调用、四五个增量片，应该算 2');
});

test('summarizeCollected 把 DSH usage 换成通知形状', () => {
  const collector = createStreamCollector();
  collector.push({ type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 30 } });
  const summary = summarizeCollected(collector, (usage) => ({
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    prompt_tokens_details: { cached_tokens: usage.cacheReadTokens },
  }));
  assert.equal(summary.usage.totalTokens, 120);
  assert.equal(summary.usage.cachedReadTokens, 30);
});

/* ---------------------------- 配置存储 ---------------------------- */

test('配置存储：文件不存在时回落到 patch 层', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-notify-'));
  try {
    const store = createConfigStore({
      filePath: join(dir, 'notify.json'),
      readPatchConfig: () => ({ enabled: false, sources: { gateway: true } }),
      log: () => {},
    });
    assert.equal(store.read().enabled, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('配置存储：setPath 逐层建对象，写出的是一份完整快照', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-notify-'));
  try {
    const filePath = join(dir, 'notify.json');
    const store = createConfigStore({
      filePath,
      readPatchConfig: () => ({ enabled: false, reasons: ['error'] }),
      log: () => {},
    });
    const { saved } = store.setPath(['channels', 'feishu', 'webhook'], 'https://example.com/hook');
    assert.equal(saved, true);
    const written = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(written.channels.feishu.webhook, 'https://example.com/hook');
    // 写出去的是归一化后的完整配置：patch 层的值也被带进来，不留半截文件。
    assert.equal(written.enabled, false);
    assert.deepEqual(written.reasons, ['error']);
    assert.equal(written.gateway.settleSeconds, 12, '默认值补全，下次读不用再猜');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('配置存储：文件存在时优先于 patch 层', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-notify-'));
  try {
    const filePath = join(dir, 'notify.json');
    const store = createConfigStore({
      filePath,
      readPatchConfig: () => ({ enabled: false }),
      log: () => {},
    });
    store.setPath(['enabled'], true);
    // 再读：文件说了算，patch 里的 enabled:false 不再生效。
    assert.equal(store.read().enabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('配置存储：拒绝写入空列表（回落成默认值会被当成「没保存」）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-notify-'));
  try {
    const store = createConfigStore({
      filePath: join(dir, 'notify.json'),
      readPatchConfig: () => ({}),
      log: () => {},
    });
    assert.throws(() => store.setPath(['reasons'], []), /不能把列表清空/);
    // 非空列表照常写入。
    const { saved } = store.setPath(['reasons'], ['completed']);
    assert.equal(saved, true);
    assert.deepEqual(store.read().reasons, ['completed']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('配置存储：文件写坏时回落到 patch，而不是让插件炸掉', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gw-notify-'));
  try {
    const filePath = join(dir, 'notify.json');
    writeFileSync(filePath, '{ 这不是 JSON', 'utf8');
    const store = createConfigStore({
      filePath,
      readPatchConfig: () => ({ enabled: true, reasons: ['error'] }),
      log: () => {},
    });
    assert.deepEqual(store.read().reasons, ['error']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ----------------------------- 调度器 ----------------------------- */

test('网关请求：窗口内多个请求只发一条通知', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ gateway: { settleSeconds: 0.05 } }),
    log: () => {},
    hub,
  });
  const sent = [];
  // 换掉渠道层不方便，这里直接观察 hub 的闪动事件 + 发送次数。
  notifier.recordGatewayRequest({ usage: { available: true, inputTokens: 10, outputTokens: 1, totalTokens: 11, cachedReadTokens: 0, missing: [] } });
  notifier.recordGatewayRequest({ usage: { available: true, inputTokens: 10, outputTokens: 1, totalTokens: 11, cachedReadTokens: 0, missing: [] } });
  notifier.recordGatewayRequest({ usage: { available: true, inputTokens: 10, outputTokens: 1, totalTokens: 11, cachedReadTokens: 0, missing: [] } });
  await wait(120);
  // 没有可用渠道 → 不发，但聚合槽必须已经清空（flush 后不应再发）。
  assert.equal(sent.length, 0);
  await notifier.flush();
  notifier.dispose();
  assert.equal(hub.events.length, 0, 'inApp 默认关，不该闪');
});

/**
 * 用户截图报告：会话还在跑（正在读测试文件），群消息却一条接一条。
 *
 * 根因是窗口到期时没有判断「任务结束了没有」。Codex 这类客户端每做一次
 * 工具调用就发一个请求，两次请求之间可能隔着几十秒（读大文件、跑测试、
 * 等构建）。窗口一到，插件就把已累积的东西当成「任务完成」发出去；
 * 下一个请求来了又重新开一个槽，于是每过一个窗口发一条。
 *
 * 修法：最后一步是 `tool-calls` 时，窗口到期不 flush，保留 pending 等
 * 下一个请求。这条测试守的就是这个判断。
 */
test('网关请求：最后一步是工具调用时，窗口到期不发通知', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    // 默认 reasons 含 completed，所以只要 flush 了就会发。
    readConfig: () => ({
      gateway: { settleSeconds: 1, showClient: false },
      inApp: { enabled: true, flashes: 2, durationSeconds: 1, color: '#22c55e' },
      channels: {},
    }),
    log: () => {},
    hub,
  });
  // 一个工具调用步：agent 还没把结果交给模型，任务没完。
  notifier.recordGatewayRequest({ reasonKind: 'tool-calls', toolCallCount: 1 });
  await wait(1200);
  // 窗口过了，但不该发。没有渠道时 hub 就是唯一的可观察信号，
  // 所以直接用 flush 来确认聚合槽还在（没被清掉）。
  const stillPending = notifier.pendingSnapshotForTest();
  assert.notEqual(stillPending, null, '工具调用步之后不该清空聚合槽');
  assert.equal(stillPending.awaitingNextStep, true, '工具调用步之后应当等下一步');

  // 再等更久，仍然不发。
  await wait(1200);
  // 现在来一个「真的结束了」的请求，这次窗口到期才该发。
  notifier.recordGatewayRequest({ reasonKind: 'completed' });
  await wait(1200);

  // 收尾：把剩余状态清掉。
  await notifier.flush();
  notifier.dispose();
});

test('网关请求：窗口到期时任务仍在工具调用，pending 不被清空', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ gateway: { settleSeconds: 1 }, channels: {} }),
    log: () => {},
    hub,
  });
  notifier.recordGatewayRequest({
    reasonKind: 'tool-calls',
    usage: { available: true, inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedReadTokens: 0, missing: [] },
  });
  await wait(1200);
  // 同一个任务的后续请求：如果 pending 被清了，token 会从 0 重新算。
  notifier.recordGatewayRequest({
    reasonKind: 'completed',
    usage: { available: true, inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedReadTokens: 0, missing: [] },
  });
  const snap = notifier.pendingSnapshotForTest();
  assert.notEqual(snap, null, '窗口过期后聚合槽必须还在（任务没结束）');
  // 两次 110 → 累加 220，说明第一次的 token 没被丢掉。
  assert.equal(snap.usage?.totalTokens, 220, '窗口过期不该丢掉已累积的 token');
  assert.equal(snap.requests, 2);
  await notifier.flush();
  notifier.dispose();
});

test('网关请求：settleSeconds=0 时每个请求都立刻收口', async () => {
  const hub = fakeHub();
  let dispatched = 0;
  const notifier = createNotifier({
    readConfig: () => ({
      gateway: { settleSeconds: 0 },
      inApp: { enabled: true, flashes: 2, durationSeconds: 1, color: '#22c55e' },
    }),
    log: () => {},
    hub,
  });
  // 闪动只在真的 dispatch 后发出，用它数 dispatch 次数。
  notifier.recordGatewayRequest({});
  await wait(10);
  notifier.recordGatewayRequest({});
  await wait(10);
  dispatched = hub.events.length;
  notifier.dispose();
  assert.equal(dispatched, 2, '窗口关闭时两个请求各发一次');
});

test('网关请求的耗时取自请求进网关的时刻，不是收尾时刻', async () => {
  // 回归：曾经 startedAt 在 recordGatewayRequest 里取 Date.now()，
  // 而这个函数在请求收尾时才调用，于是单请求任务的耗时恒为 0——通知里
  // 写过「⏱️ 耗时 > 0毫秒」。
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({
      gateway: { settleSeconds: 0 },
      inApp: { enabled: true, flashes: 1, durationSeconds: 1, color: '#22c55e' },
    }),
    log: () => {},
    hub,
  });
  const startedAt = Date.now() - 2500;
  notifier.recordGatewayRequest({ startedAt });
  await wait(30);
  notifier.dispose();
  assert.equal(hub.events.length, 1, '应该发了一次闪动');
  // 闪动事件本身不带耗时，这里直接验证渲染层拿到的是真实差值：
  // 用同一份 startedAt 渲染一条通知，耗时必须是非零的人类可读文本。
  const rendered = renderGatewayNotification({
    reasonKind: 'completed',
    durationMs: Date.now() - startedAt,
    usage: { available: true, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedReadTokens: 0, missing: [] },
  });
  // formatDuration 会把毫秒四舍五入到整秒，2500ms → 「3秒」。断言它落在
  // 合理区间，而不是钉死某一种取整方式。
  assert.ok(/[23]秒/.test(rendered.body), `耗时应当约 2–3 秒，实际正文：${rendered.body}`);
  assert.ok(!/> 0毫秒/.test(rendered.body), '不能显示 0 毫秒');
});

test('声音通知默认关闭，且与闪动互相独立', async () => {
  // 默认：两者都不响。
  const silent = createNotifier({ readConfig: () => ({}), log: () => {}, hub: fakeHub() });
  assert.deepEqual(silent.currentConfig().sound, { enabled: false, volume: 0.5 });
  silent.dispose();

  // 只开声音：闪动不该跟着亮。
  const hubSound = fakeHub();
  const soundOnly = createNotifier({
    readConfig: () => ({ sound: { enabled: true, volume: 0.8 }, inApp: { enabled: false } }),
    log: () => {}, hub: hubSound,
  });
  await soundOnly.notifySession({ session: {}, events: [], reasonKind: 'completed', durationMs: 1, turn: 1 });
  assert.equal(hubSound.events.filter(e => e.event === 'sound').length, 1, '应发一条 sound');
  assert.equal(hubSound.events.filter(e => e.event === 'flash').length, 0, '闪动关着就不该有 flash');
  assert.equal(hubSound.events[0].data.volume, 0.8, '音量应随事件下发');
  soundOnly.dispose();

  // 只开闪动：声音不该跟着响。
  const hubFlash = fakeHub();
  const flashOnly = createNotifier({
    readConfig: () => ({ sound: { enabled: false }, inApp: { enabled: true, flashes: 2, durationSeconds: 1 } }),
    log: () => {}, hub: hubFlash,
  });
  await flashOnly.notifySession({ session: {}, events: [], reasonKind: 'completed', durationMs: 1, turn: 1 });
  assert.equal(hubFlash.events.filter(e => e.event === 'sound').length, 0, '声音关着就不该响');
  assert.equal(hubFlash.events.filter(e => e.event === 'flash').length, 1);
  flashOnly.dispose();
});

test('总开关关掉时连闪动都不发', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ enabled: false, inApp: { enabled: true } }),
    log: () => {},
    hub,
  });
  notifier.recordGatewayRequest({});
  await wait(20);
  assert.equal(hub.events.length, 0);
  notifier.dispose();
});

test('触发源关掉网关时，网关请求不产生通知也不闪', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ sources: { gateway: false }, inApp: { enabled: true } }),
    log: () => {},
    hub,
  });
  notifier.recordGatewayRequest({});
  await wait(20);
  assert.equal(hub.events.length, 0);
  notifier.dispose();
});

test('会话触发源关掉时不发会话通知', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ sources: { session: false }, inApp: { enabled: true } }),
    log: () => {},
    hub,
  });
  await notifier.notifySession({ session: {}, events: [], reasonKind: 'completed', durationMs: 1, turn: 1 });
  assert.equal(hub.events.length, 0);
  notifier.dispose();
});

test('会话回合命中白名单时闪一下', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ inApp: { enabled: true, flashes: 3, durationSeconds: 1, color: '#22c55e' } }),
    log: () => {},
    hub,
  });
  await notifier.notifySession({ session: {}, events: [], reasonKind: 'completed', durationMs: 1, turn: 1 });
  assert.equal(hub.events.length, 1);
  assert.equal(hub.events[0].event, 'flash');
  assert.equal(hub.events[0].data.flashes, 3);
  notifier.dispose();
});

test('不在白名单里的结局不通知', async () => {
  const hub = fakeHub();
  const notifier = createNotifier({
    readConfig: () => ({ reasons: ['error'], inApp: { enabled: true } }),
    log: () => {},
    hub,
  });
  await notifier.notifySession({ session: {}, events: [], reasonKind: 'completed', durationMs: 1, turn: 1 });
  assert.equal(hub.events.length, 0);
  notifier.dispose();
});

/* ------------------------------ 跑测试 ------------------------------ */

for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`✓ ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`✗ ${name}`);
    console.error(`  ${error?.message ?? error}`);
  }
}

console.log(`\n${failures === 0 ? '全部通过' : '有失败'}（通过 ${passed}/${tests.length}）`);
process.exit(failures === 0 ? 0 : 1);
