#!/usr/bin/env node
/**
 * Codex 目录自动同步的回归测试。
 *
 * 背景（用户报的真问题）：网关把模型目录写坏之后，ChatGPT 桌面端启动时弹
 * 「无法加载 ChatGPT 配置」，正文是
 *
 *     failed to parse model_catalog_json path
 *     `~/.codex/dsh-llm-gateway-models.json` as JSON:
 *     missing field `slug` at line 80 column 5
 *
 * 根因是两份调用方拿到的模型形状不同：
 *   - `build-dsh-catalog.cjs` 走 HTTP 拉 `/v1/models`（OpenAI 形状）；
 *   - `syncCodexCatalog()` 用内存里的 `listModels()`（内部形状）。
 *
 * 内部条目直接喂给 `catalogEntryFor`，`entry.slug = model.id` 就是 undefined，
 * 而 `JSON.stringify` 会丢掉值为 undefined 的字段 —— 于是整份目录没有一个
 * `slug`，Codex 解析到第一个模型的结尾就失败。
 *
 * 这些用例锁死三件事：
 *   1. `fromInternalEntry()` 的字段映射不许漂移；
 *   2. 映射后的条目经 `catalogEntryFor` 必须产出合法的 `slug` 等关键字段；
 *   3. 未经映射的内部条目会被显式识别为「坏的」——防止有人图省事又抄近路。
 */

import assert from 'node:assert/strict';

import { catalogEntryFor, fromInternalEntry } from '../src/codex-catalog.js';

let failures = 0;
let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

/** `listModels()` 真实返回的内部条目形状（字段名以 index.js 为准）。 */
const INTERNAL = {
  provider: 'workbuddy',
  model: 'deepseek-v4.1-flash',
  publicId: 'buddy/deepseek-v4.1-flash',
  name: 'DeepSeek-V4.1-Flash',
  group: 'buddy',
  contextWindow: 1048576,
  maxTokens: 256000,
  slots: ['low', 'medium', 'high', 'xhigh'],
  slotDefault: 'high',
};

/** 最简模板，字段由规则本体补齐。 */
const TEMPLATE = { slug: 'template', display_name: 'template', tool_mode: null };

const build = (model) => catalogEntryFor(TEMPLATE, model, 0);

test('字段映射：内部形状 → catalogEntryFor 认的 OpenAI 形状', async () => {
  const mapped = fromInternalEntry(INTERNAL);
  assert.equal(mapped.id, 'buddy/deepseek-v4.1-flash');
  assert.equal(mapped.name, 'DeepSeek-V4.1-Flash');
  assert.equal(mapped.context_length, 1048576);
  assert.equal(mapped.max_output_tokens, 256000);
  assert.deepEqual(mapped.reasoning_supported_efforts, ['low', 'medium', 'high', 'xhigh']);
  // 内部字段名不该泄漏到契约形状里
  assert.equal(mapped.publicId, undefined);
  assert.equal(mapped.contextWindow, undefined);
});

test('核心回归：映射后必须产出字符串 slug，且 JSON 里真的存在该键', async () => {
  const entry = build(fromInternalEntry(INTERNAL));
  assert.equal(typeof entry.slug, 'string', 'slug 不是字符串，Codex 会拒绝加载整份目录');
  assert.equal(entry.slug, 'buddy/deepseek-v4.1-flash');
  // 真正踩坑的地方：值是 undefined 时 JSON.stringify 会静默丢掉这个键
  assert.ok(
    Object.hasOwn(JSON.parse(JSON.stringify(entry)), 'slug'),
    'slug 键在序列化后消失了，这正是 Codex 报 missing field `slug` 的原因',
  );
});

test('映射后 display_name / description 不许出现 undefined', async () => {
  const entry = build(fromInternalEntry(INTERNAL));
  assert.ok(!entry.display_name.includes('undefined'), `display_name 脏了：${entry.display_name}`);
  assert.ok(!entry.description.includes('undefined'), `description 脏了：${entry.description}`);
  // 分组前缀按 publicId 的第一段推导
  assert.equal(entry.display_name, 'Buddy · DeepSeek-V4.1-Flash');
});

test('映射后上下文窗口与档位不丢', async () => {
  const entry = build(fromInternalEntry(INTERNAL));
  assert.equal(entry.context_window, 1048576);
  assert.equal(entry.max_context_window, 1048576);
  assert.equal(entry.supported_reasoning_levels.length, 4, '4 档不该被压成别的数量');
});

test('直连路径（HTTP 形状）不受影响', async () => {
  // build-dsh-catalog.cjs 走的就是这条：入参已经是契约形状
  const entry = build({
    id: 'deepseek/deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    context_length: 1048576,
    max_output_tokens: 256000,
    reasoning_supported_efforts: ['low', 'medium', 'high', 'xhigh'],
  });
  assert.equal(entry.slug, 'deepseek/deepseek-flash');
  assert.equal(entry.display_name, 'DeepSeek · DeepSeek-V4.1-Flash');
});

test('反面用例：未经映射的内部条目会丢掉 slug（解释事故成因）', async () => {
  const entry = build(INTERNAL); // 故意不映射
  assert.equal(entry.slug, undefined);
  assert.ok(
    !Object.hasOwn(JSON.parse(JSON.stringify(entry)), 'slug'),
    '这条用例固定的是 bug 的表现；如果它开始失败，说明规则层被改成兼容内部形状了',
  );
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

console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}（通过 ${passed}/${tests.length}）`);
if (failures > 0) process.exit(1);
