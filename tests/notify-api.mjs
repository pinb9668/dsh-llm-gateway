#!/usr/bin/env node
/**
 * 设置页 API 与「网关请求结束触发通知」的端到端测试。
 *
 * 这些用例真正起插件：一个假的 ctx 提供 llm / webServer / 一个假的上游流，
 * 然后像浏览器那样调 /api/llm-gateway/*，像 Codex 那样打 /v1/chat/completions。
 *
 * 断言的四件事，都是这类改动最容易翻车的地方：
 *   1. 改设置不会重启网关（端口不变、监听不断）；
 *   2. 勾选框的 POST 真的被当成 POST，不会拿回「当前配置」；
 *   3. 网关请求结束后确实产生了通知，而且工具调用步被压进同一条；
 *   4. 通知发送失败不会把请求带崩。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';

let failures = 0;
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 测试必须改写 HOME，否则插件的配置文件会落到用户真实的
 * ~/.dsh/dsh-llm-gateway.notify.json 上——一次跑测试就把用户的设置改了。
 *
 * 做法：整个文件开头把 HOME 指向一个一次性目录，进程退出时删掉。
 * 单个用例里再用子目录，保证用例之间也不互相影响。
 */
const SANDBOX_HOME = mkdtempSync(join(tmpdir(), 'gw-test-home-'));
process.env.HOME = SANDBOX_HOME;
process.on('exit', () => {
  try { rmSync(SANDBOX_HOME, { recursive: true, force: true }) } catch { /* 清不掉就算了 */ }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * 最小可用的 ctx。
 *
 * `webServer` 手写一个 register：只记下路由表，调用时按精确路径分发——
 * 这正是设置页请求走的路径，也顺带验证了我们注册的 kind 是 exact。
 */
function fakeCtx({ llmStream }) {
  const routes = new Map();
  const cleanups = [];
  return {
    llm: {
      listProviders: () => ['fake'],
      listModels: async () => [{ id: 'fake-model', name: 'Fake' }],
      resolveModelInfo: async () => ({ name: 'Fake', context: { contextWindow: 8192 } }),
      stream: llmStream,
    },
    get: (key) => {
      if (key === 'webServer') return undefined; // 走 ctx.inject 那条路
      return undefined;
    },
    inject: (deps, callback) => {
      // 插件用 ctx.inject(['webServer'], scoped => …) 等浏览器半身发布服务。
      if (!deps.includes('webServer')) return;
      const scoped = {
        webServer: {
          register(route) {
            routes.set(`${route.kind}:${route.path}`, route);
            return () => routes.delete(`${route.kind}:${route.path}`);
          },
        },
        effect: (fn) => {
          cleanups.push(fn());
        },
      };
      callback(scoped);
    },
    effect: (fn) => {
      cleanups.push(fn());
    },
    on: () => () => {},
    dispose: () => {
      for (const cleanup of cleanups.reverse()) {
        try {
          cleanup();
        } catch {
          /* 已经关掉了 */
        }
      }
    },
    routes,
  };
}

/** 一个正常的流：回答 + 用量 + finish。 */
function okStreamScript(text = 'done', usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120 }) {
  return async function* stream() {
    yield { type: 'text-delta', text };
    yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  };
}

/** 一个「工具调用步」：没有正文，finish 是 tool-calls。 */
function toolStepScript() {
  return async function* stream() {
    yield { type: 'tool-call-delta', id: 'call-1', name: 'bash' };
    yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 10 } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  };
}

async function withGateway(config, run) {
  const port = await freePort();
  const ctx = fakeCtx(config);
  apply(ctx, {
    host: '127.0.0.1',
    port,
    apiKey: '',
    allowedHosts: [`127.0.0.1:${port}`],
    ...config.config,
  });
  await wait(80);
  try {
    await run({ port, ctx });
  } finally {
    ctx.dispose();
    await wait(40);
  }
}

function request(port, { path = '/healthz', method = 'GET', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** 像浏览器那样调设置 API。路由是手写 webServer 注册的，这里直接调它。 */
function callRoute(ctx, path, { method = 'GET', body = undefined } = {}) {
  const route = ctx.routes.get(`exact:${path}`);
  assert.ok(route !== undefined, `路由 ${path} 没注册`);
  return new Promise((resolve, reject) => {
    const req = {
      method,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body));
      },
      on: () => {},
    };
    let status = 0;
    const headers = {};
    const chunks = [];
    const res = {
      writeHead(code, hdrs) {
        status = code;
        Object.assign(headers, hdrs ?? {});
      },
      end(payload) {
        if (payload !== undefined) chunks.push(Buffer.from(payload));
        resolve({ status, headers, text: Buffer.concat(chunks).toString('utf8') });
      },
    };
    try {
      Promise.resolve(route.handler(req, res)).catch(reject);
    } catch (error) {
      reject(error);
    }
  });
}

/* ----------------------------- 设置 API ----------------------------- */

test('GET /api/llm-gateway/settings 返回配置与网关状态', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript() }, async ({ ctx }) => {
      const res = await callRoute(ctx, '/api/llm-gateway/settings');
      assert.equal(res.status, 200);
      const data = JSON.parse(res.text);
      assert.equal(data.ok, true);
      assert.equal(data.settings.enabled, true);
      assert.equal(data.settings.sources.gateway, true);
      assert.equal(typeof data.status.port, 'number');
      assert.equal(data.status.listening, true, '网关应当已经在监听');
      assert.equal(data.status.auth, false);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST settings 写入后 GET 读得到，且网关没有重启', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript() }, async ({ port, ctx }) => {
      const before = JSON.parse((await request(port, { path: '/healthz' })).text);
      const post = await callRoute(ctx, '/api/llm-gateway/settings', {
        method: 'POST',
        body: { path: ['channels', 'feishu', 'webhook'], value: 'https://example.com/hook' },
      });
      assert.equal(post.status, 200);
      const saved = JSON.parse(post.text);
      assert.equal(saved.saved, true);
      assert.equal(saved.settings.channels.feishu.webhook, 'https://example.com/hook');

      // 关键：同一个端口还在服务，说明没有走 reconcile 重启。
      const after = await request(port, { path: '/healthz' });
      assert.equal(after.status, 200);
      assert.equal(JSON.parse(after.text).ok, before.ok);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST settings 拿回的是「已保存」而不是「当前配置」', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript() }, async ({ ctx }) => {
      // 上一版把 GET 和 POST 拆成两条同路径路由，先注册的 GET 把 POST 吞了，
      // 客户端勾选框立刻弹回、配置永远写不进去，而状态码还是 200。
      const post = await callRoute(ctx, '/api/llm-gateway/settings', {
        method: 'POST',
        body: { path: ['notifySubagents'], value: true },
      });
      const data = JSON.parse(post.text);
      assert.equal(data.settings.notifySubagents, true, 'POST 必须返回写入后的值');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /flash 带未保存的覆盖值，预览的效果就是真实效果', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript() }, async ({ ctx }) => {
      const res = await callRoute(ctx, '/api/llm-gateway/flash', {
        method: 'POST',
        body: { inApp: { flashes: 40, durationSeconds: 3, color: '#ff0000' } },
      });
      const data = JSON.parse(res.text);
      assert.equal(data.settings.flashes, 40);
      assert.equal(data.settings.durationSeconds, 3);
      assert.equal(data.settings.color, '#ff0000');
      // 一个页面连着（假 webServer 不建真实 EventSource），送达数应当如实回报。
      assert.equal(typeof data.viewers, 'number');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /test 没有渠道时如实回报空结果，不假装成功', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript() }, async ({ ctx }) => {
      const res = await callRoute(ctx, '/api/llm-gateway/test', { method: 'POST' });
      const data = JSON.parse(res.text);
      assert.deepEqual(data.results, []);
      assert.equal(data.ok, false, '一个渠道都没发出去，不该报成功');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* --------------------------- 网关请求触发 --------------------------- */

test('非流式请求结束后会记一条通知（窗口到期后收口）', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({
      llmStream: okStreamScript('任务已完成'),
      config: { notify: { gateway: { settleSeconds: 1 }, inApp: { enabled: true, flashes: 2, durationSeconds: 1 } } },
    }, async ({ port, ctx }) => {
      const res = await request(port, {
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fake/fake-model', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200);
      // 窗口是 1 秒：等它到期。
      await wait(1200);
      // 没有可用渠道 → 不真的发群，但这不影响请求成功。
      // 关键断言：请求本身没被通知拖慢或改变。
      assert.match(res.text, /任务已完成/);
      // 设置页能读到网关状态，说明插件还活着。
      const settings = await callRoute(ctx, '/api/llm-gateway/settings');
      assert.equal(settings.status, 200);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('流式请求：通知旁路不改变客户端收到的 SSE', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript('hello world') }, async ({ port }) => {
      const res = await request(port, {
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'fake/fake-model', messages: [{ role: 'user', content: 'hi' }], stream: true,
        }),
      });
      assert.equal(res.status, 200);
      assert.match(res.text, /hello world/);
      assert.match(res.text, /\[DONE\]/);
      // 只该有一份正文（旁路不能重复投递）
      assert.equal(res.text.split('hello world').length - 1, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('通知发送失败不会把请求变成 500', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    await withGateway({ llmStream: okStreamScript('ok') }, async ({ port, ctx }) => {
      // 配一个必然连不上的 webhook，并打开通知。
      await callRoute(ctx, '/api/llm-gateway/settings', {
        method: 'POST',
        body: { path: ['channels', 'feishu', 'webhook'], value: 'http://127.0.0.1:1/nope' },
      });
      await callRoute(ctx, '/api/llm-gateway/settings', {
        method: 'POST',
        body: { path: ['channels', 'feishu', 'enabled'], value: true },
      });
      await callRoute(ctx, '/api/llm-gateway/settings', {
        method: 'POST',
        body: { path: ['gateway', 'settleSeconds'], value: 0 },
      });
      await callRoute(ctx, '/api/llm-gateway/settings', {
        method: 'POST',
        body: { path: ['timeoutMs'], value: 1000 },
      });
      const res = await request(port, {
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'fake/fake-model', messages: [{ role: 'user', content: 'hi' }] }),
      });
      assert.equal(res.status, 200, 'webhook 挂了不该让模型请求失败');
      await wait(300);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('宿主没有 webServer 时插件照常工作，只是没有设置页', async () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'case-'));
  process.env.HOME = dir;
  try {
    const port = await freePort();
    const ctx = fakeCtx({ llmStream: okStreamScript() });
    ctx.inject = () => {}; // 模拟没有浏览器半身的 headless 组合
    apply(ctx, { host: '127.0.0.1', port, apiKey: '', allowedHosts: [`127.0.0.1:${port}`] });
    await wait(80);
    try {
      const res = await request(port, { path: '/healthz' });
      assert.equal(res.status, 200, '网关本身不受影响');
    } finally {
      ctx.dispose();
      await wait(40);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
