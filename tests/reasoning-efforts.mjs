#!/usr/bin/env node
/**
 * 推理档位「不丢档」的回归测试。
 *
 * 背景（用户报的真问题）：WorkBuddy 的 DeepSeek-V4.1-Flash 有 4 个推理档位，
 * 但 Codex 的下拉框里只显示 3 个。
 *
 * 根因有两层，缺一不可：
 *
 *   1. **网关侧**：`SLOT_LADDER` 只有 5 个槽位名，而上游（pi-ai）的完整档位是
 *      `minimal/low/medium/high/xhigh/max` 六档。`slotize()` 在「档位数 > 槽位数」
 *      时走等距抽样，4 档本该能一对一却被抽掉了首尾。
 *   2. **目录侧**：`minimal` 根本不在 Codex 的可见档位里。就算把 `minimal` 写进
 *      目录，Codex 读的时候也会**静默丢弃**，滑块照样少一个落点。
 *
 * 修复后两侧都必须「按序号映射」而不是「按名字映射」——用户的诉求原话是
 * 「通过数字映射转换，而不是推理等级的英文 code」。
 *
 * 这些用例断言的是**档位数量与顺序**，不是具体档位名：上游第 k 档永远对应
 * Codex 第 k 个可见档，强弱关系只在序号上保持一致。
 */

import assert from 'node:assert/strict';

import {
  catalogEntryFor,
  normalizeEfforts,
  projectToCodexEfforts,
  CODEX_VISIBLE_EFFORTS,
} from '../src/codex-catalog.js';

let failures = 0;
let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

/** Codex 实际会渲染的档位（实测自 `codex debug models --bundled`，无 minimal）。 */
const CODEX_REAL = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** 上游 pi-ai 的完整档位（除 off 外）。 */
const UPSTREAM = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 造一个最简模板与模型。 */
function entryFor(efforts) {
  return catalogEntryFor(
    { slug: 'template', display_name: 'template', tool_mode: null },
    { id: 'buddy/deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', reasoning_supported_efforts: efforts },
    0,
  );
}

test('核心回归：上游 4 档 → Codex 必须画出 4 档', async () => {
  const entry = entryFor(['minimal', 'low', 'medium', 'high']);
  assert.equal(
    entry.supported_reasoning_levels.length,
    4,
    '上游 4 档被压成了更少的档位，这正是用户报的 bug',
  );
});

test('任意 2..6 档都一一对应，一个不丢', async () => {
  for (let n = 2; n <= 6; n += 1) {
    const upstream = UPSTREAM.slice(0, n);
    const entry = entryFor(upstream);
    assert.equal(
      entry.supported_reasoning_levels.length,
      n,
      `上游 ${n} 档（${upstream.join('/')}）应产出 ${n} 档，实际 ${entry.supported_reasoning_levels.length}`,
    );
  }
});

test('目录里的档位名全部是 Codex 真正认识的，不会有一个被静默丢弃', async () => {
  for (let n = 1; n <= 6; n += 1) {
    const entry = entryFor(UPSTREAM.slice(0, n));
    for (const level of entry.supported_reasoning_levels) {
      assert.ok(
        CODEX_REAL.includes(level.effort),
        `"${level.effort}" 不在 Codex 可见档位里，会被静默丢弃`,
      );
    }
  }
});

test('绝不再产出 minimal —— 它是 Codex 丢弃档位的元凶', async () => {
  for (let n = 1; n <= 6; n += 1) {
    const entry = entryFor(UPSTREAM.slice(0, n));
    const names = entry.supported_reasoning_levels.map((x) => x.effort);
    assert.equal(names.includes('minimal'), false, `上游 ${n} 档时目录里仍出现了 minimal`);
  }
});

test('按序号映射：第 k 档位置稳定，与上游叫什么无关', async () => {
  // 同一档位数，上游用不同名字，产出的 Codex 档位必须完全一致。
  const a = entryFor(['minimal', 'low', 'medium', 'high']);
  const b = entryFor(['light', 'balanced', 'deep', 'max']);
  assert.deepEqual(
    a.supported_reasoning_levels.map((x) => x.effort),
    b.supported_reasoning_levels.map((x) => x.effort),
    '4 档模型换一套上游叫法后，Codex 侧档位表发生了变化',
  );
});

test('档位顺序单调递增，不会把强度排错', async () => {
  const entry = entryFor(UPSTREAM.slice(0, 6));
  const names = entry.supported_reasoning_levels.map((x) => x.effort);
  const ranks = names.map((n) => CODEX_REAL.indexOf(n));
  for (let i = 1; i < ranks.length; i += 1) {
    assert.ok(ranks[i] > ranks[i - 1], `档位顺序不是递增的：${names.join(' → ')}`);
  }
});

test('默认档位取该模型最高档，且必须是它自己的合法档位', async () => {
  for (let n = 1; n <= 6; n += 1) {
    const entry = entryFor(UPSTREAM.slice(0, n));
    const names = entry.supported_reasoning_levels.map((x) => x.effort);
    assert.ok(
      names.includes(entry.default_reasoning_level),
      `默认档 "${entry.default_reasoning_level}" 不在该模型自己的档位表里`,
    );
    assert.equal(entry.default_reasoning_level, names[names.length - 1], '默认档应是最强档');
  }
});

test('项目函数本身：4 个上游档位投影后仍是 4 个', async () => {
  const out = projectToCodexEfforts(normalizeEfforts(['minimal', 'low', 'medium', 'high']));
  assert.equal(out.length, 4);
  assert.deepEqual(out, ['low', 'medium', 'high', 'xhigh']);
});

test('关闭态 none 排在最前，且不占掉正经档位的名额', async () => {
  const withOff = normalizeEfforts(['off', 'low', 'medium', 'high']);
  assert.ok(withOff.includes('none'), 'off 应被规范成 none');
  const projected = projectToCodexEfforts(withOff);
  assert.equal(projected[0], 'none', 'none 必须在最前');
  // off + 3 个真实档位 → 1 个 none + 3 个可见档（不是被吃掉一个）
  assert.equal(projected.length, 4, `期望 none + 3 档，实际 ${projected.join('/')}`);
});

test('上游一档都没声明时给出可用的默认档位表，而不是空表', async () => {
  const entry = entryFor([]);
  assert.ok(
    entry.supported_reasoning_levels.length > 0,
    '空档位表会让 Codex 当成「不支持思考」',
  );
});

test('可见档位阶梯与 Codex 实测一致', async () => {
  assert.deepEqual(
    CODEX_VISIBLE_EFFORTS,
    CODEX_REAL,
    '槽位顺序必须与 codex debug models --bundled 的顺序相同（max 在 ultra 之前）',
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
