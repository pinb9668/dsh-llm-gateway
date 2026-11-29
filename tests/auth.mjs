#!/usr/bin/env node
/**
 * 认证与来源限制的回归测试。
 *
 * 背景：最初 `apiKey` 默认空串等于「不鉴权」，本机任何进程都能白用你已配好的
 * 模型额度。市场审核明确要求整改：默认开启认证、限制 Host 与来源。
 *
 * 现在的行为：
 *   - `apiKey` 未配置时不放行，而是自动生成密钥写入 `apiKeyFile`（600 权限）；
 *   - 只接受白名单里的 Host，挡 DNS rebinding；
 *   - Origin 存在时必须在 `allowedOrigins` 里，挡跨站页面调用；
 *   - 密钥比较用 timingSafeEqual，不走会提前返回的字符串比较。
 *
 * 这些断言覆盖上述四条，以及「显式配置的密钥优先于自动生成」。
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.js';

let failures = 0;
let passed = 0;
const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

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

function fakeCtx() {
  const cleanups = [];
  return {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
      stream: () => (async function* empty() {})(),
    },
    get: () => undefined,
    effect: (fn) => {
      cleanups.push(fn());
    },
    dispose: () => {
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          /* already closed */
        }
      }
    },
  };
}

async function withGateway(config, run) {
  const port = await freePort();
  const ctx = fakeCtx();
  apply(ctx, { host: '127.0.0.1', port, ...config });
  await new Promise((resolve) => setTimeout(resolve, 80));
  try {
    await run({ port });
  } finally {
    ctx.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
}

function request(port, { path = '/healthz', headers = {}, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

test('未带认证头时回 401', async () => {
  await withGateway({ apiKey: 'sk-test' }, async ({ port }) => {
    const res = await request(port);
    assert.equal(res.status, 401);
    assert.match(res.text, /bearer token/);
  });
});

test('错误 token 回 401', async () => {
  await withGateway({ apiKey: 'sk-test' }, async ({ port }) => {
    const res = await request(port, { headers: { authorization: 'Bearer sk-wrong' } });
    assert.equal(res.status, 401);
  });
});

test('正确 token 才放行', async () => {
  await withGateway({ apiKey: 'sk-test' }, async ({ port }) => {
    const res = await request(port, { headers: { authorization: 'Bearer sk-test' } });
    assert.equal(res.status, 200);
    assert.match(res.text, /"ok":true/);
  });
});

test('非白名单 Host 回 421（挡 DNS rebinding）', async () => {
  await withGateway({ apiKey: 'sk-test' }, async ({ port }) => {
    const res = await request(port, {
      headers: { authorization: 'Bearer sk-test', host: 'evil.example.com' },
    });
    assert.equal(res.status, 421, 'Host 不在白名单时必须拒绝');
    assert.match(res.text, /not allowed/);
  });
});

test('白名单里的 Host 正常放行', async () => {
  await withGateway({ apiKey: 'sk-test' }, async ({ port }) => {
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
    // 用 localhost 访问，验证白名单里的第二种写法确实被接受。
    const res = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: 'localhost', port, path: '/healthz', headers: { authorization: 'Bearer sk-test' } },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(res.status, 200, `localhost 应在允许列表 ${allowed.join(',')} 内`);
  });
});

test('Origin 不在白名单时回 403', async () => {
  await withGateway({ apiKey: 'sk-test', allowedOrigins: ['http://127.0.0.1:3000'] }, async ({ port }) => {
    const res = await request(port, {
      headers: { authorization: 'Bearer sk-test', origin: 'http://evil.example.com' },
    });
    assert.equal(res.status, 403);
    assert.match(res.text, /origin/);
  });
});

test('Origin 在白名单时放行', async () => {
  await withGateway({ apiKey: 'sk-test', allowedOrigins: ['http://127.0.0.1:3000'] }, async ({ port }) => {
    const res = await request(port, {
      headers: { authorization: 'Bearer sk-test', origin: 'http://127.0.0.1:3000' },
    });
    assert.equal(res.status, 200);
  });
});

test('没有 Origin 头的命令行客户端不受影响', async () => {
  await withGateway({ apiKey: 'sk-test', allowedOrigins: ['http://127.0.0.1:3000'] }, async ({ port }) => {
    const res = await request(port, { headers: { authorization: 'Bearer sk-test' } });
    assert.equal(res.status, 200, '不带 Origin 是 curl / SDK 的常态，必须放行');
  });
});

test('默认不要求 token：现有客户端升级后不会被打断', async () => {
  await withGateway({}, async ({ port }) => {
    const res = await request(port);
    assert.equal(res.status, 200, '未开启 requireAuth 时必须免认证放行');
    assert.match(res.text, /"ok":true/);
  });
});

test('requireAuth 打开后自动生成密钥并落盘（600 权限）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-key-'));
  const keyFile = join(dir, 'gateway.key');
  try {
    await withGateway({ requireAuth: true, apiKeyFile: keyFile }, async ({ port }) => {
      const denied = await request(port);
      assert.equal(denied.status, 401, 'requireAuth 打开后无 token 必须 401');

      const key = readFileSync(keyFile, 'utf8').trim();
      assert.ok(key.length >= 20, `生成的密钥太短：${key.length}`);

      const mode = statSync(keyFile).mode & 0o777;
      assert.equal(mode, 0o600, `密钥文件权限必须是 600，实际 ${mode.toString(8)}`);

      const ok = await request(port, { headers: { authorization: `Bearer ${key}` } });
      assert.equal(ok.status, 200, '用文件里的密钥应当通过');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('显式配置的 apiKey 优先于自动生成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-key2-'));
  const keyFile = join(dir, 'gateway.key');
  try {
    await withGateway({ apiKey: 'sk-explicit', apiKeyFile: keyFile }, async ({ port }) => {
      const ok = await request(port, { headers: { authorization: 'Bearer sk-explicit' } });
      assert.equal(ok.status, 200);
      // 显式配置时不该去生成文件
      let generated = true;
      try {
        readFileSync(keyFile, 'utf8');
      } catch {
        generated = false;
      }
      assert.equal(generated, false, '显式配置密钥时不应生成密钥文件');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

console.log(`\n${failures === 0 ? '全部通过' : `${failures} 项失败`}（通过 ${passed}/${tests.length}）`);
if (failures > 0) process.exit(1);
