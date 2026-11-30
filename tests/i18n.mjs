#!/usr/bin/env node
/**
 * 双语支持的测试。
 *
 * 守三件事：
 *   1. 通知正文在 zh / en 下都完整，且没有漏翻的硬编码中文；
 *   2. 语言收敛规则（zh-CN → zh、未知语言 → en）；
 *   3. 两种语言的行数一致——少一行往往意味着某个分支只写了一种语言。
 */

import assert from 'node:assert/strict';

import { normalizeLang, translate, translator } from '../src/notify/i18n.js';
import { renderGatewayNotification, renderSessionNotification } from '../src/notify/render.js';

let failures = 0;
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const events = [
  { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'done' }] }, usage: { inputTokens: 1234, outputTokens: 567, totalTokens: 1801 } } },
  { type: 'tool/call', data: { turn: 1, name: 'bash' } },
  { type: 'tool/call', data: { turn: 1, name: 'skill', arguments: JSON.stringify({ name: 'dsh-doc' }) } },
];

test('语言收敛：认主标签，未知回落英文', () => {
  assert.equal(normalizeLang('zh'), 'zh');
  assert.equal(normalizeLang('zh-CN'), 'zh');
  assert.equal(normalizeLang('EN-us'), 'en');
  assert.equal(normalizeLang(''), 'zh', '空值给确定的中文，不留空让下游猜');
  assert.equal(normalizeLang('fr'), 'en', '没翻译过的语言回落英文（与 DSH 的 fallback 一致）');
  assert.equal(normalizeLang(undefined), 'zh');
});

test('插值：占位符按名字替换，缺失的保留原样', () => {
  assert.equal(translate('zh', 'body.inputOutput', { input: '1', output: '2' }), '> 输入 1　输出 2');
  assert.equal(translate('en', 'body.inputOutput', { input: '1', output: '2' }), '> Input 1　Output 2');
  assert.equal(translate('en', 'label.tools'), '🔧 **Tool calls**');
  // 未翻译的 key 原样返回，便于发现漏配。
  assert.equal(translate('en', 'no.such.key'), 'no.such.key');
});

test('会话通知：zh 与 en 行数一致，且各自完整', () => {
  const zh = renderSessionNotification({ reasonKind: 'completed', durationMs: 192000, events, turn: 1, lang: 'zh' }).body;
  const en = renderSessionNotification({ reasonKind: 'completed', durationMs: 192000, events, turn: 1, lang: 'en' }).body;
  assert.equal(zh.split('\n').length, en.split('\n').length, '两种语言的行数应当一致');
  assert.match(zh, /任务完成/);
  assert.match(en, /Task completed/);
  assert.match(en, /Summary/);
  assert.match(en, /Elapsed/);
  // 英文版里不该残留中文标签。
  for (const cn of ['任务概要', '工具调用', '技能', '耗时', '合计']) {
    assert.ok(!en.includes(cn), `英文通知里不该出现「${cn}」：${en}`);
  }
});

test('通知正文里的时长单位也跟随语言', () => {
  const zh = renderSessionNotification({ reasonKind: 'completed', durationMs: 5000, events, turn: 1, lang: 'zh' }).body;
  const en = renderSessionNotification({ reasonKind: 'completed', durationMs: 5000, events, turn: 1, lang: 'en' }).body;
  assert.ok(zh.includes('5秒'), zh);
  assert.ok(en.includes('5s'), en);
  assert.ok(!en.includes('秒'), '英文版不该出现中文单位');
});

test('网关通知：失败原因与请求块也跟随语言', () => {
  const zh = renderGatewayNotification({ reasonKind: 'error', durationMs: 900, failureMessage: 'boom', protocol: 'Responses', requestCount: 2, lang: 'zh' }).body;
  const en = renderGatewayNotification({ reasonKind: 'error', durationMs: 900, failureMessage: 'boom', protocol: 'Responses', requestCount: 2, lang: 'en' }).body;
  assert.match(zh, /失败原因/);
  assert.match(en, /Failure reason/);
  assert.match(zh, /2 次请求/);
  assert.match(en, /2 requests/);
});

test('首行不重复写结局（Task completed 后面不再跟 Completed）', () => {
  // 用户截图确认的问题：徽标「Task completed」后面又拼了一个「Completed」。
  for (const lang of ['en', 'zh']) {
    for (const kind of ['completed', 'error', 'blocked', 'max-tokens', 'aborted']) {
      const first = renderSessionNotification({
        reasonKind: kind, durationMs: 1000, events, turn: 1, lang,
      }).body.split('\n')[0];
      // 首行只应有一个「结局」概念：去掉 ** 与全角空格后，不应再出现第二个词。
      const plain = first.replace(/\*\*/g, '').trim();
      const words = plain.split(/\u3000|\s+/).filter(Boolean);
      // 形如「✅ Task completed」= 3 段（图标 + Task + completed）；
      // 中文「✅ 任务完成」= 2 段。出现更多段就说明拼了 second 词。
      assert.ok(words.length <= 3, `${lang}/${kind} 首行重复了结局：${first}`);
    }
  }
});

test('未知结局才补出原始 kind', () => {
  const first = renderSessionNotification({
    reasonKind: 'weird-kind', durationMs: 1000, events, turn: 1, lang: 'en',
  }).body.split('\n')[0];
  assert.ok(first.includes('weird-kind'), `未知结局应当带出原始 kind：${first}`);
});

test('网关通知有工具名明细（不是只报次数）', () => {
  // 用户截图对比：task-notify 报「工具调用 58 次（bash×55、job_output×2…）」，
  // 网关只报「工具调用 17 次」。读者要的是「跑了什么」，不是「跑了几次」。
  const out = renderGatewayNotification({
    reasonKind: 'completed',
    durationMs: 1000,
    toolCallCount: 5,
    toolNames: ['bash', 'bash', 'bash', 'edit', 'job_output'],
    usage: { available: true, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedReadTokens: 0 },
    lang: 'zh',
  }).body;
  assert.ok(out.includes('bash×3'), `应汇总成 bash×3：${out}`);
  assert.ok(out.includes('edit'), '一次性工具也要出现');
  assert.ok(out.includes('job_output'), '只出现一次的工具不该被吞掉');
});

test('网关通知有技能行（与 task-notify 对齐）', () => {
  const withSkill = renderGatewayNotification({
    reasonKind: 'completed', durationMs: 1000, toolCallCount: 1,
    toolNames: ['skill'], skills: ['dsh-doc'],
    usage: { available: true, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedReadTokens: 0 },
    lang: 'zh',
  }).body;
  assert.ok(withSkill.includes('🧩'), `应有技能行：${withSkill}`);
  assert.ok(withSkill.includes('dsh-doc'));

  // 没用技能时写「无」，而不是整行消失——两条链路要一致。
  const noSkill = renderGatewayNotification({
    reasonKind: 'completed', durationMs: 1000, toolCallCount: 1,
    toolNames: ['bash'], skills: [],
    usage: { available: true, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedReadTokens: 0 },
    lang: 'zh',
  }).body;
  assert.ok(noSkill.includes('🧩'), '没用技能时也该有这一行');
  assert.ok(noSkill.includes('无'));
});

test('网关通知的插件行按配置开关，默认不出现', () => {
  const base = {
    reasonKind: 'completed', durationMs: 1000, toolCallCount: 1, toolNames: ['web_search'],
    usage: { available: true, inputTokens: 1, outputTokens: 1, totalTokens: 2, cachedReadTokens: 0 },
    lang: 'zh',
  };
  assert.ok(!renderGatewayNotification(base).body.includes('📦'), '默认不该有插件行');
  assert.ok(renderGatewayNotification({ ...base, showPlugins: true }).body.includes('📦'), '开了就该有');
});

test('缺省语言是中文（不传 lang 时行为不变）', () => {
  const withDefault = renderSessionNotification({ reasonKind: 'completed', durationMs: 1000, events, turn: 1 }).body;
  const explicitZh = renderSessionNotification({ reasonKind: 'completed', durationMs: 1000, events, turn: 1, lang: 'zh' }).body;
  assert.equal(withDefault, explicitZh);
});

test('每种语言的词表 key 集合一致（漏翻会在这里暴露）', () => {
  // 用同一批 key 各取一次，任何一边缺失都会返回 key 本身。
  const keys = [
    'reason.completed', 'reason.error', 'reason.blocked', 'reason.max-tokens',
    'reason.aborted', 'reason.interrupted', 'reason.unknown',
    'badge.completed', 'badge.error', 'badge.blocked', 'badge.max-tokens',
    'badge.aborted', 'badge.default',
    'label.summary', 'label.tools', 'label.skills', 'label.plugins',
    'label.timing', 'label.tokens', 'label.request', 'label.failure',
    'body.noReply', 'body.noUsage', 'body.inputOutput', 'body.total',
    'body.cached', 'body.missingUsage', 'body.toolTimes', 'body.none',
    'body.unknown', 'body.requests', 'body.gateway',
    'unit.ms', 'unit.seconds', 'unit.minutes', 'unit.hours', 'unit.input', 'unit.output',
  ];
  for (const lang of ['zh', 'en']) {
    const t = translator(lang);
    for (const key of keys) {
      assert.notEqual(t(key), key, `${lang} 缺少词条：${key}`);
    }
  }
});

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
