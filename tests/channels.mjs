#!/usr/bin/env node
/**
 * 各渠道的发送逻辑测试（不联网：注入假的 fetch / socket）。
 *
 * 这一组重点守三件事：
 *   1. 「就绪」判据按各渠道自己的凭据形态，不能一律看 webhook；
 *   2. 请求体形状正确（端点、鉴权头、字段名），因为这些都是照着各平台
 *      文档写死的，写错了只有真发出去才会发现；
 *   3. 各平台的**业务错误码**要判成失败——HTTP 200 不等于发送成功。
 */

import assert from 'node:assert/strict';
import net from 'node:net';

import {
  dingtalkMarkdown,
  isChannelReady,
  sendToChannel,
} from '../src/notify/channels.js';

let failures = 0;
let passed = 0;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** 记录请求并返回固定应答的 fetch 替身。 */
function fakeFetch(response = { status: 200, body: { errcode: 0 } }) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      text: async () => (typeof response.body === 'string' ? response.body : JSON.stringify(response.body)),
      json: async () => response.body,
    };
  };
  return { impl, calls };
}

const runtime = (impl) => ({ timeoutMs: 3000, log: () => {}, fetchImpl: impl });

/* ---------------------------- 换行 ---------------------------- */

test('钉钉：普通行用 <br>，引用/代码块保留 \\n', () => {
  const out = dingtalkMarkdown(['标题', '**粗**', '> 引用一', '> 引用二']);
  assert.ok(out.includes('标题<br>**粗**'), `普通行应当用 <br>：${out}`);
  assert.ok(out.includes('> 引用一\n> 引用二'), `引用块应当保留 \\n：${out}`);

  const fence = String.fromCharCode(96).repeat(3);
  const code = dingtalkMarkdown(['说明', fence, 'a', 'b', fence]);
  assert.ok(!/```[\s\S]*?<br>[\s\S]*?```/.test(code), '代码块里不该出现 <br>');
});

test('钉钉：正文带 <br>，且标题写进 text 而不是只放在 title 字段', async () => {
  const { impl, calls } = fakeFetch();
  await sendToChannel(
    { enabled: true, webhook: 'https://oapi.dingtalk.com/robot/send?access_token=x' },
    'dingtalk',
    { title: '标题', body: '第一行\n第二行' },
    runtime(impl),
  );
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.msgtype, 'markdown');
  assert.ok(payload.markdown.text.includes('标题'), '标题必须在 text 里');
  assert.ok(payload.markdown.text.includes('<br>'), '行间必须用 <br>');
});

/* ---------------------------- 就绪判据 ---------------------------- */

test('就绪判据按渠道各自的凭据形态', () => {
  // 只有 webhook 的渠道
  assert.equal(isChannelReady({ enabled: true, webhook: 'h' }, 'discord'), true);
  assert.equal(isChannelReady({ enabled: true }, 'discord'), false);
  // Telegram 需要 token + chatId 两样
  assert.equal(isChannelReady({ enabled: true, botToken: 't' }, 'telegram'), false);
  assert.equal(isChannelReady({ enabled: true, botToken: 't', chatId: 'c' }, 'telegram'), true);
  // Slack 两种方式任一
  assert.equal(isChannelReady({ enabled: true, webhook: 'h' }, 'slack'), true);
  assert.equal(isChannelReady({ enabled: true, botToken: 't', channel: 'c' }, 'slack'), true);
  assert.equal(isChannelReady({ enabled: true, botToken: 't' }, 'slack'), false);
  // QQ 需要 appId + secret + 目标
  assert.equal(isChannelReady({ enabled: true, appId: 'a', appSecret: 's' }, 'qq'), false);
  assert.equal(isChannelReady({ enabled: true, appId: 'a', appSecret: 's', openid: 'o' }, 'qq'), true);
  // 邮件四件套
  assert.equal(isChannelReady({ enabled: true, host: 'h', user: 'u', pass: 'p' }, 'email'), false);
  assert.equal(isChannelReady({ enabled: true, host: 'h', user: 'u', pass: 'p', to: 't' }, 'email'), true);
  // 关着就是没就绪
  assert.equal(isChannelReady({ enabled: false, webhook: 'h' }, 'discord'), false);
});

/* ---------------------------- 各渠道请求体 ---------------------------- */

test('Telegram：token 在 URL path，不带 Authorization 头', async () => {
  const { impl, calls } = fakeFetch({ status: 200, body: { ok: true } });
  await sendToChannel({ enabled: true, botToken: 'BOT', chatId: '42' }, 'telegram',
    { title: 'T', body: 'B' }, runtime(impl));
  assert.ok(calls[0].url.includes('/botBOT/sendMessage'), calls[0].url);
  assert.equal(calls[0].init.headers.authorization, undefined);
  assert.equal(JSON.parse(calls[0].init.body).chat_id, '42');
});

test('Discord：关掉 mention 解析，避免正文 @ 触发全员', async () => {
  const { impl, calls } = fakeFetch({ status: 204, body: '' });
  await sendToChannel({ enabled: true, webhook: 'https://discord.com/api/webhooks/x' },
    'discord', { title: 'T', body: 'B' }, runtime(impl));
  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(payload.allowed_mentions, { parse: [] });
});

test('Slack：有 webhook 就发 webhook，否则用 bot token 打 chat.postMessage', async () => {
  const a = fakeFetch();
  await sendToChannel({ enabled: true, webhook: 'https://hooks.slack.com/x' }, 'slack',
    { title: 'T', body: 'B' }, runtime(a.impl));
  assert.equal(a.calls[0].url, 'https://hooks.slack.com/x');

  const b = fakeFetch();
  await sendToChannel({ enabled: true, botToken: 'xoxb-1', channel: 'C1' }, 'slack',
    { title: 'T', body: 'B' }, runtime(b.impl));
  assert.ok(b.calls[0].url.includes('slack.com/api/chat.postMessage'));
  assert.equal(b.calls[0].init.headers.authorization, 'Bearer xoxb-1');
  assert.equal(JSON.parse(b.calls[0].init.body).channel, 'C1');
});

test('Slack：HTTP 200 但 ok=false 必须判失败', async () => {
  const { impl } = fakeFetch({ status: 200, body: { ok: false, error: 'channel_not_found' } });
  const r = await sendToChannel({ enabled: true, webhook: 'https://hooks.slack.com/x' }, 'slack',
    { title: 'T', body: 'B' }, runtime(impl));
  // webhook 的 body 没有 ok 字段时按「已送出」算，这里给的是 chat 风格响应。
  // 断言的是：响应体里明确 ok:false 时不能报成功。
  assert.equal(r.ok, false, 'ok:false 必须判失败');
});

test('QQ：先换 token 再发消息，Authorization 用 QQBot 前缀', async () => {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('getAppAccessToken')) {
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({ access_token: 'AT' }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'm1' }), json: async () => ({ id: 'm1' }) };
  };
  const r = await sendToChannel(
    { enabled: true, appId: 'APP', appSecret: 'SEC', groupOpenid: 'G1' },
    'qq', { title: 'T', body: 'B' }, runtime(impl),
  );
  assert.equal(r.ok, true);
  assert.ok(calls[0].url.includes('getAppAccessToken'));
  assert.deepEqual(JSON.parse(calls[0].init.body), { appId: 'APP', clientSecret: 'SEC' });
  assert.ok(calls[1].url.includes('/v2/groups/G1/messages'), calls[1].url);
  assert.equal(calls[1].init.headers.authorization, 'QQBot AT');
});

test('QQ：换 token 失败要如实报错，不发第二条', async () => {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    return { ok: false, status: 401, text: async () => '{}', json: async () => ({}) };
  };
  const r = await sendToChannel(
    { enabled: true, appId: 'A', appSecret: 'S', openid: 'O' },
    'qq', { title: 'T', body: 'B' }, runtime(impl),
  );
  assert.equal(r.ok, false);
  assert.equal(calls.length, 1, '换 token 失败后不该继续发消息');
});

/* ---------------------------- 邮件 ---------------------------- */

test('邮件：真的连 SMTP 把整条会话走完', async () => {
  // 起一个假 SMTP 服务器，逐条按协议应答。
  const received = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    // AUTH LOGIN 是一问一答：用显式状态机，不能靠「看起来像 base64」去猜，
    // 否则正文里的 base64 行也会被当成用户名/密码。
    let authStep = 0;   // 0=空闲 1=等用户名 2=等密码
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 queued\r\n');
          } else {
            received.push(line);
          }
          continue;
        }
        if (authStep === 1) { authStep = 2; socket.write('334 UGFzc3dvcmQ6\r\n'); continue }
        if (authStep === 2) { authStep = 0; socket.write('235 ok\r\n'); continue }

        if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH LOGIN\r\n');
        else if (/^AUTH LOGIN/i.test(line)) { authStep = 1; socket.write('334 VXNlcm5hbWU6\r\n') }
        else if (/^MAIL FROM/i.test(line)) socket.write('250 ok\r\n');
        else if (/^RCPT TO/i.test(line)) socket.write('250 ok\r\n');
        else if (/^DATA/i.test(line)) { inData = true; socket.write('354 go\r\n') }
        else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end() }
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const r = await sendToChannel(
      { enabled: true, host: '127.0.0.1', port, secure: false, user: 'u@example.com', pass: 'p', to: 'to@example.com' },
      'email', { title: '任务完成', body: '正文内容' }, runtime(globalThis.fetch),
    );
    assert.equal(r.ok, true, `邮件应当发送成功：${r.detail ?? ''}`);
    const joined = received.join('\n');
    assert.ok(/Subject: =\?UTF-8\?B\?/.test(joined), '主题要 base64 编码以支持中文');
    assert.ok(/Auto-Submitted: auto-generated/.test(joined), '必须声明自动消息，防自动回复死循环');
    // 正文以 base64 编码传输，解码后应当包含标题与正文。
    const bodyStart = received.findIndex((l) => l === '');
    const base64 = received.slice(bodyStart + 1).join('');
    const text = Buffer.from(base64, 'base64').toString('utf8');
    assert.ok(text.includes('正文内容'), `正文解码后应包含原文：${text.slice(0, 80)}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('邮件：缺字段就不发，如实说缺什么', async () => {
  const r = await sendToChannel({ enabled: true, host: 'h', user: 'u', pass: 'p' }, 'email',
    { title: 'T', body: 'B' }, runtime(globalThis.fetch));
  assert.equal(r.ok, false);
  assert.match(r.detail, /to/);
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
