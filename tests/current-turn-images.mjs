#!/usr/bin/env node
/**
 * 「只重发本轮图片」的回归测试。
 *
 * 背景：Codex 每轮把整段历史重发一遍，历史里的截图会一直跟到本次请求里。
 * 旧实现把落成附件的位置不做区分，于是：
 *   1. 早就不相关的历史图每轮重新占掉图片预算，新图反而被 applyImageBudget 挤掉；
 *   2. 更糟的是模型会把历史图当成“用户这次刚贴的图”，顺着历史话头编出
 *      “截图里金币仍是 500” 这类当次请求里根本没发生过的观察。
 *
 * 现在的口径：**本轮 = 最后一条 user 消息及其之后**（含本轮用户贴图与本轮工具截图）。
 * 更早的图片一律降级成 ``[image from an earlier turn: …, you cannot see it]``。
 * 这些用例直接驱动协议转换函数，断言：
 *   1. 本轮无图 → 历史图不产生任何待落地图片块；
 *   2. 本轮用户贴图 → 落地；
 *   3. 本轮工具截图 → 落地（Playwright / view_image 这条链路不能被误伤）；
 *   4. 全程无图 → 不追加合成 user 消息；
 *   5. Chat Completions 路径与 Responses 同口径；
 *   6. 历史占位文本必须明说“看不到”，不能被写成“已省略原始数据”。
 */

import assert from 'node:assert/strict';

import { chatMessagesToDsh, responsesToDsh } from '../index.js';

let failures = 0;
let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

/** 内联图片 part（Responses 形状）。 */
const img = (tag) => ({ type: 'input_image', image_url: `data:image/png;base64,${tag}` });

/** 统计转换结果里还剩多少张待落地图片（materializeImages 会处理它们）。 */
function pendingImages(messages) {
  let count = 0;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'image-url' || block?.type === 'input_image') count += 1;
    }
  }
  return count;
}

/** 收集所有历史图片占位文本。 */
function historyTexts(messages) {
  const out = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.includes('earlier turn')) {
        out.push(block.text);
      }
    }
  }
  return out;
}

test('本轮无图：历史图片一张都不落地', async () => {
  const messages = responsesToDsh({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '上一轮：看这张截图' }, img('AAAA')] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我看了' }] },
      { type: 'function_call', call_id: 'c1', name: 'screenshot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: [img('BBBB')] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '截图里金币是 500' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '本轮：加个下雨天气' }] },
    ],
  }, { provider: 'g', model: 'm' });

  assert.equal(pendingImages(messages), 0, '本轮没有图时不应有任何待落地图片');
  assert.equal(messages.at(-1).role, 'user', '最后一条仍是本轮的 user 消息');
  assert.equal(
    JSON.stringify(messages.at(-1).content).includes('image'),
    false,
    '不该往末尾追加图片',
  );
});

test('本轮用户贴图：照常落地', async () => {
  const messages = responsesToDsh({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧轮' }, img('AAAA')] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '本轮贴图' }, img('CCCC')] },
    ],
  }, { provider: 'g', model: 'm' });

  assert.equal(pendingImages(messages), 1, '只应落地本轮这一张');
});

test('本轮工具截图：照常落地（不能误伤截图验收链路）', async () => {
  const messages = responsesToDsh({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧轮' }, img('AAAA')] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑一遍 Playwright 截图' }] },
      { type: 'function_call', call_id: 'c9', name: 'screenshot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c9', output: [img('DDDD')] },
    ],
  }, { provider: 'g', model: 'm' });

  assert.equal(pendingImages(messages), 1, '本轮工具截图应作为附件送上去');
});

test('历史图片降级为明确的“看不到”占位，而不是“已省略原始数据”', async () => {
  const messages = responsesToDsh({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧轮' }, img('AAAA')] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '本轮纯文本' }] },
    ],
  }, { provider: 'g', model: 'm' });

  const texts = historyTexts(messages);
  assert.equal(texts.length, 1, '历史那张图应留下一条占位文本');
  assert.match(texts[0], /cannot see it/u, '占位必须明说模型看不到这张图');
  assert.equal(texts[0].includes('已省略原始数据'), false, '不能沿用含糊的旧措辞');
  assert.equal(texts[0].includes('base64'), false, '占位里不能夹带 base64');
});

test('全程无图：不追加任何合成 user 消息', async () => {
  const messages = responsesToDsh({
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '纯文本请求' }] }],
  }, { provider: 'g', model: 'm' });

  assert.equal(messages.length, 1, '只有原始那条消息');
  assert.equal(messages[0].role, 'user');
  assert.equal(pendingImages(messages), 0);
});

test('Chat Completions 路径与 Responses 同口径', async () => {
  const messages = chatMessagesToDsh([
    { role: 'user', content: [{ type: 'text', text: '旧轮' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'user', content: [{ type: 'text', text: '本轮纯文本' }] },
  ], { provider: 'g', model: 'm' });

  assert.equal(pendingImages(messages), 0, 'Chat 路径的历史图同样不重发');
  assert.equal(historyTexts(messages).length, 1);
});

test('本轮既有贴图又有工具截图：两张都落地', async () => {
  const messages = responsesToDsh({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看看这个' }, img('NOW1')] },
      { type: 'function_call', call_id: 'c2', name: 'screenshot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c2', output: [img('NOW2')] },
    ],
  }, { provider: 'g', model: 'm' });

  assert.equal(pendingImages(messages), 2, '本轮的两张图都要送上去');
});

test('字符串形式的 input 不炸，也不会被当成有图', async () => {
  const messages = responsesToDsh({ input: '只问一句' }, { provider: 'g', model: 'm' });
  assert.equal(messages.length, 1);
  assert.equal(pendingImages(messages), 0);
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
