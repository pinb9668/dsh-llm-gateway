/**
 * 渠道适配层：把一条结构化通知渲染成各平台自己的消息形状并发送。
 *
 * 四个渠道的差异集中在这里，上层（index.js）只负责收集数据与调度：
 *
 *   企业微信   群机器人 webhook，POST {"msgtype":"markdown","markdown":{"content":...}}
 *   飞书       群机器人 webhook，POST {"msg_type":"interactive",...}，可选签名
 *   钉钉       群机器人 webhook，POST {"msgtype":"markdown",...}，加签必填
 *   微信       预留（Server酱 / WxPusher 两种凭据形态）
 *
 * 所有发送都是 fire-and-forget：失败只写日志，永不向上抛，绝不阻塞 agent 主循环。
 */

import { createHmac, createHash } from 'node:crypto';

/** 各渠道对单条正文的安全上限；超长先截断再发，避免整条被拒。 */
export const BODY_LIMITS = {
  wecom: 3800,
  feishu: 3800,
  dingtalk: 4800,
  wechat: 1800,
  telegram: 3900,
  slack: 3800,
  discord: 1900,
  qq: 1800,
  email: 20000,
};

/**
 * 钉钉加签：HmacSHA256(timestamp + "\n" + secret, secret) 再 base64。
 * 签名必须放在 query 上，且 timestamp 与签名的组合有效期只有 1 小时。
 */
export function dingtalkSignature(timestamp, secret) {
  const stringToSign = `${timestamp}\n${secret}`;
  return createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64');
}

/** 飞书加签：HmacSHA256(key = timestamp + "\n" + secret, data = "")，结果 base64。 */
export function feishuSignature(timestamp, secret) {
  const key = `${timestamp}\n${secret}`;
  return createHmac('sha256', key).update('', 'utf8').digest('base64');
}

/** 拼接带签名的钉钉地址；未配 secret 时原样返回（钉钉会拒绝，如实报错）。 */
export function signedDingtalkUrl(webhook, secret, now = Date.now()) {
  if (!secret) return webhook;
  const timestamp = String(now);
  const sign = dingtalkSignature(timestamp, secret);
  const url = new URL(webhook);
  url.searchParams.set('timestamp', timestamp);
  url.searchParams.set('sign', sign);
  return url.toString();
}

/** 把任意 Markdown 裁到渠道上限，附加一行截断说明。 */
export function clampBody(text, limit) {
  if (typeof text !== 'string') return '';
  if (text.length <= limit) return text;
  const note = '\n\n> 内容过长，已截断';
  return `${text.slice(0, Math.max(0, limit - note.length)).trimEnd()}${note}`;
}

/**
 * 把一段按 `\n` 分行的 markdown 转成钉钉能正确渲染的形态。
 *
 * 规则（照 dsh-im 的 `normalizeDingtalkCardMarkdown`）：
 *   · 代码块内、空行、以及**下一行**是列表/标题/表格/引用时，保留 `\n`；
 *   · 其余普通行的行尾换成 `<br>`。
 *
 * 为什么要区分：`<br>` 塞进代码块会变成字面文本，而在列表/引用之间插入
 * `<br>` 会让渲染器把它们拆成两段。判据比「一律替换」多几行，但避免了
 * 「代码块里出现字面 <br>」这种更难解释的 bug。
 */
export function dingtalkMarkdown(lines) {
  const input = Array.isArray(lines) ? lines : [];
  let inCodeBlock = false;
  const out = [];
  for (let index = 0; index < input.length; index += 1) {
    const line = String(input[index] ?? '');
    const fenced = /^\s{0,3}```/.test(line);
    const wasInCode = inCodeBlock;
    if (fenced) inCodeBlock = !inCodeBlock;
    // 最后一行不需要行尾分隔。
    if (index === input.length - 1) { out.push(line); continue }
    const next = input[index + 1] ?? '';
    const keepNewline = wasInCode || fenced || inCodeBlock
      || line === '' || next === ''
      // 下一行是块级结构：保留换行，让渲染器自己分段。
      || /^\s{0,3}(?:[-*+] |\d+[.)] |#{1,6} |\||> )/.test(next);
    out.push(keepNewline ? `${line}\n` : `${line}<br>`);
  }
  return out.join('');
}

/** 飞书的富文本卡片体：比纯 Markdown 更能保证中文换行与层级。 */
function feishuCard(title, body) {
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: {
        title: { tag: 'plain_text', content: title },
        template: 'green',
      },
      elements: [
        {
          tag: 'div',
          text: { tag: 'lark_md', content: body },
        },
      ],
    },
  };
}

/**
 * 渲染并发送一条通知。
 *
 * @param {object} channel - 该渠道的配置片段（含 enabled / webhook / secret …）
 * @param {'wecom'|'feishu'|'dingtalk'|'wechat'} kind - 渠道种类
 * @param {{title: string, body: string}} message - 已渲染好的标题与正文
 * @param {{timeoutMs: number, log: (msg: string) => void, fetchImpl?: Function}} runtime
 * @returns {Promise<{ok: boolean, channel: string, detail?: string}>}
 */
export async function sendToChannel(channel, kind, message, runtime) {
  const { timeoutMs, log } = runtime;
  const doFetch = runtime.fetchImpl ?? globalThis.fetch;
  const limit = BODY_LIMITS[kind] ?? 3800;
  const body = clampBody(message.body, limit);
  const title = message.title;

  try {
    if (kind === 'wechat') {
      // 预留通道：两种凭据都支持，但当前不内置自建服务号。
      const sendKey = channel?.serverchanSendKey ?? '';
      const appToken = channel?.wxpusherAppToken ?? '';
      if (sendKey) {
        const url = sendKey.startsWith('sctp')
          ? `https://${sendKey.slice(4).match(/^\d+/)?.[0] ?? ''}.push.ft07.com/send/${sendKey}.send`
          : `https://sctapi.ftqq.com/${sendKey}.send`;
        const response = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ title, desp: body }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return await judge(response, kind, log);
      }
      if (appToken) {
        const response = await doFetch('https://wxpusher.zjiecode.com/api/send/message', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            appToken,
            content: body,
            summary: title.slice(0, 20),
            contentType: 3,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return await judge(response, kind, log);
      }
      return { ok: false, channel: kind, detail: '微信通道未配置凭据' };
    }

    if (kind === 'wecom') {
      if (!channel?.webhook) return { ok: false, channel: kind, detail: '未配置 Webhook' };
      const response = await doFetch(channel.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { content: `${title}\n${body}` },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
    }

    if (kind === 'feishu') {
      if (!channel?.webhook) return { ok: false, channel: kind, detail: '未配置 Webhook' };
      const payload = feishuCard(title, body);
      if (channel.secret) {
        const timestamp = String(Math.floor(Date.now() / 1000));
        payload.timestamp = timestamp;
        payload.sign = feishuSignature(timestamp, channel.secret);
      }
      const response = await doFetch(channel.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
    }

    if (kind === 'dingtalk') {
      if (!channel?.webhook) return { ok: false, channel: kind, detail: '未配置 Webhook' };
      const url = signedDingtalkUrl(channel.webhook, channel.secret);
      /**
       * 钉钉的 markdown 把 `title` 当作**会话列表里的标题**，不是正文标题；
       * 正文只有 `text`。所以标题必须自己写进 text，否则群消息里看不到它。
       *
       * **换行必须用 `<br>`。** 钉钉官方示例里确实用单个 `\n`，但实际渲染
       * 会把它吃掉——`a\nb` 显示成 `ab`。这正是上一版「去掉空行」之后整条
       * 消息挤成一团的根因：我们省掉了空行，而钉钉本来只靠空行断行。
       *
       * 参考 dsh-im（@xmanrui/dsh-im）的做法：它对钉钉卡片 markdown 做了
       * 同样的事——普通行尾换成 `<br>`，只在代码块、空行、以及下一行是
       * 列表/标题/表格/引用时保留 `\n`。这里照搬那套判据，因为它是踩过
       * 同一个坑之后的产物。
       *
       * 钉钉的 markdown 子集支持行内 HTML（官方示例里就用 `<font color>`），
       * 所以 `<br>` 是安全的。
       */
      const text = dingtalkMarkdown([title, ...body.split('\n')].map((line) => line.trimEnd()));
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
    }

    if (kind === 'telegram') {
      /**
       * Telegram Bot API：token 直接嵌在 URL path 里，没有 Authorization 头。
       * 这是官方设计，不是偷懒——所以这个 token 一旦泄漏就等于整个 bot 被别人接管。
       */
      if (!channel?.botToken || !channel?.chatId) {
        return { ok: false, channel: kind, detail: '需要 botToken 与 chatId' };
      }
      const response = await doFetch(
        `https://api.telegram.org/bot${channel.botToken}/sendMessage`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            chat_id: channel.chatId,
            // Telegram 默认按 Markdown 解析会因半截标记报错，这里用 HTML 更稳，
            // 但正文里的 * ** 是 Markdown 语法……所以干脆纯文本：通知要的是
            // 可读，不是排版。
            text: `${title}\n${body}`,
            link_preview_options: { is_disabled: true },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
      return await judge(response, kind, log);
    }

    if (kind === 'slack') {
      // 两种接入方式：incoming webhook（最简单）或 bot token + channel。
      if (channel?.webhook) {
        const response = await doFetch(channel.webhook, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `${title}\n${body}` }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return await judge(response, kind, log);
      }
      if (!channel?.botToken || !channel?.channel) {
        return { ok: false, channel: kind, detail: '需要 webhook，或 botToken + channel' };
      }
      // chat.postMessage 的成功判据是 body.ok === true，HTTP 200 不代表成功。
      const response = await doFetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${channel.botToken}`,
        },
        body: JSON.stringify({ channel: channel.channel, text: `${title}\n${body}`, mrkdwn: true }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
    }

    if (kind === 'discord') {
      if (!channel?.webhook) return { ok: false, channel: kind, detail: '未配置 Webhook' };
      // Discord 的 webhook 走 content 字段；allowed_mentions 刻意关掉，
      // 免得通知正文里的 @ 触发全员提醒。
      const response = await doFetch(channel.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content: `${title}\n${body}`,
          allowed_mentions: { parse: [] },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
    }

    if (kind === 'qq') {
      /**
       * QQ 官方机器人开放平台（Bot API）。
       *
       * 两步：先用 appId + appSecret 换 access_token，再发消息。
       * 目标二选一：openid（单聊）或 groupOpenid（群聊）。
       *
       * 注意这里**不缓存 token**：通知是低频事件，每次多一次往返换来的
       * 是不用管过期与刷新，比省那一次请求划算得多。
       */
      if (!channel?.appId || !channel?.appSecret) {
        return { ok: false, channel: kind, detail: '需要 appId 与 appSecret' };
      }
      const target = channel.openid
        ? `https://api.sgroup.qq.com/v2/users/${channel.openid}/messages`
        : channel.groupOpenid
          ? `https://api.sgroup.qq.com/v2/groups/${channel.groupOpenid}/messages`
          : '';
      if (target === '') return { ok: false, channel: kind, detail: '需要 openid（单聊）或 groupOpenid（群聊）' };

      const tokenResponse = await doFetch('https://bots.qq.com/app/getAppAccessToken', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: channel.appId, clientSecret: channel.appSecret }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      let accessToken = '';
      try {
        const payload = await tokenResponse.json();
        accessToken = typeof payload?.access_token === 'string' ? payload.access_token : '';
      } catch {
        return { ok: false, channel: kind, detail: '换取 access_token 失败（响应不是 JSON）' };
      }
      if (accessToken === '') return { ok: false, channel: kind, detail: '换取 access_token 失败' };

      const response = await doFetch(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `QQBot ${accessToken}`,
        },
        body: JSON.stringify({
          // msg_type 0 = 纯文本。markdown(2) 需要平台开通，纯文本更通用。
          content: `${title}\n${body}`.slice(0, BODY_LIMITS.qq),
          msg_type: 0,
          // msg_seq 是 16 位序号，用于同一条用户消息的多次回复去重。
          msg_seq: Math.floor(Math.random() * 0xffff),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
    }

    if (kind === 'email') {
      /**
       * 邮件：走 SMTP。
       *
       * `nodemailer` 不在依赖里（这个插件零运行时依赖），所以这里自己说
       * SMTP 协议。复杂度是真实的，但需求就是「邮件通知」，不引入依赖
       * 意味着安装更快、体积更小、也少一个供应链面。
       *
       * 只实现发送必需的最小子集：EHLO / AUTH LOGIN / MAIL FROM / RCPT TO /
       * DATA。TLS 分两种：465 直接 TLS，587/25 用 STARTTLS。
       */
      return await sendEmail(channel, { title, body }, { timeoutMs, log });
    }

    return { ok: false, channel: kind, detail: `未知渠道 ${kind}` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log(`gateway 通知：${kind} 发送失败 — ${detail}`);
    return { ok: false, channel: kind, detail };
  }
}

/**
 * 判定一次响应是否真的成功。
 *
 * 这三个平台都会用 HTTP 200 + 业务错误码回话，只看 status 会把「webhook
 * 已失效」当成成功，所以必须读错误码：
 *   企业微信 errcode === 0
 *   钉钉     errcode === 0
 *   飞书     code === 0（旧版 StatusCode === 0）
 */
async function judge(response, kind, log) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }

  if (!response.ok) {
    const detail = `HTTP ${response.status} ${text.slice(0, 200)}`;
    log(`gateway 通知：${kind} 发送失败 — ${detail}`);
    return { ok: false, channel: kind, detail };
  }

  let payload;
  try {
    payload = text === '' ? {} : JSON.parse(text);
  } catch {
    // 200 但正文不是 JSON：如实记为「已送出不可确认」，不冒充成功。
    return { ok: true, channel: kind, detail: '已送出，响应非 JSON，结果不可确认' };
  }

  /**
   * 各平台的业务成功判据不同，逐类处理：
   *   · Slack / Telegram —— `{ok: true|false}`，失败时带 error 描述；
   *   · 企业微信 / 钉钉 —— `errcode === 0`；
   *   · 飞书 —— `code === 0`（旧版 `StatusCode`）。
   *
   * 只看 HTTP 200 会把「webhook 已失效」当成成功——这些平台都会用 200
   * 回一个业务错误。
   */
  if (typeof payload?.ok === 'boolean') {
    if (payload.ok) return { ok: true, channel: kind };
    const detail = `平台返回 ok=false${payload.error ? `：${payload.error}` : ''}`;
    log(`gateway 通知：${kind} 发送失败 — ${detail}`);
    return { ok: false, channel: kind, detail };
  }

  const code = payload?.errcode ?? payload?.code ?? payload?.StatusCode;
  if (code === undefined) return { ok: true, channel: kind, detail: '已送出' };
  if (Number(code) === 0) return { ok: true, channel: kind };

  const message = payload?.errmsg ?? payload?.msg ?? payload?.StatusMessage ?? '';
  const detail = `业务错误码 ${code}${message ? `：${message}` : ''}`;
  log(`gateway 通知：${kind} 发送失败 — ${detail}`);
  return { ok: false, channel: kind, detail };
}

/** 渠道是否具备发送条件（用于「有没有可用渠道」的判断，不发请求）。 */
/**
 * 各渠道「具备发送条件」的判据。
 *
 * 不能一律用 `webhook`：不同平台的凭据形态差别很大——Discord/Slack 用
 * incoming webhook，Telegram 用 bot token + chat id，邮件用 SMTP 四件套，
 * QQ 用 appId + appSecret + 会话 id。一张表把这件事写清楚，比在
 * isChannelReady 里堆 if 更容易看懂，也更容易加新渠道。
 */
const READY_RULES = {
  wecom: (c) => Boolean(c.webhook),
  feishu: (c) => Boolean(c.webhook),
  dingtalk: (c) => Boolean(c.webhook),
  wechat: (c) => Boolean(c.serverchanSendKey) || Boolean(c.wxpusherAppToken),
  telegram: (c) => Boolean(c.botToken) && Boolean(c.chatId),
  slack: (c) => Boolean(c.webhook) || (Boolean(c.botToken) && Boolean(c.channel)),
  discord: (c) => Boolean(c.webhook),
  // QQ 的目标二选一：单聊 openid 或群 groupOpenid。
  qq: (c) => Boolean(c.appId) && Boolean(c.appSecret)
    && (Boolean(c.openid) || Boolean(c.groupOpenid)),
  email: (c) => Boolean(c.host) && Boolean(c.user) && Boolean(c.pass) && Boolean(c.to),
};

export function isChannelReady(channel, kind) {
  if (!channel || channel.enabled !== true) return false;
  const rule = READY_RULES[kind];
  return rule === undefined ? false : rule(channel);
}

/** 稳定标识，用于日志去重与「同一事件只发一次」。 */
export function eventFingerprint(sessionId, turn, reason) {
  return createHash('sha256')
    .update(`${sessionId}\u0000${turn ?? ''}\u0000${reason ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

/* ------------------------------------------------------------------ *
 * 邮件（SMTP）
 * ------------------------------------------------------------------ */

/**
 * 最小 SMTP 客户端。
 *
 * 为什么自己写：这个插件刻意保持零运行时依赖——安装快、体积小、也少一个
 * 供应链面。为了一个「发通知」引入 nodemailer（连同它的依赖树）不划算。
 *
 * 只实现发送必需的最小子集：
 *   EHLO →（STARTTLS）→ AUTH LOGIN → MAIL FROM → RCPT TO → DATA → QUIT
 *
 * 两种加密形态都支持：
 *   · 465 端口 —— 连接即 TLS（`secure: true` 的语义）；
 *   · 587/25 —— 明文连接后 STARTTLS 升级。
 * 其它端口按配置的 `secure` 字段走。
 *
 * 刻意不做的事：不处理附件、不做 MIME 多部分、不解析响应里的错误码分类
 * （只判断 2xx/3xx），也不重试——通知失败就失败了，重试只会拖长收尾。
 */
async function sendEmail(channel, message, runtime) {
  const { timeoutMs, log } = runtime;
  const { connect } = await import('node:net');
  const { connect: connectTls } = await import('node:tls');

  const host = String(channel.host ?? '').trim();
  const port = Number(channel.port) || 465;
  const user = String(channel.user ?? '').trim();
  const pass = String(channel.pass ?? '');
  const from = String(channel.from ?? user).trim();
  const to = String(channel.to ?? '').trim();
  // 465 默认直连 TLS；587/25 用 STARTTLS。显式配了 secure 就以配置为准。
  const secure = typeof channel.secure === 'boolean' ? channel.secure : port === 465;

  if (host === '' || user === '' || pass === '' || to === '') {
    return { ok: false, channel: 'email', detail: '需要 host / user / pass / to' };
  }

  /** 一行响应可能分多行（`250-` 续行），读到没有 `-` 的那行为止。 */
  const readReply = (socket) => new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1];
      if (last === undefined || /^\d{3} /.test(last) === false) return;
      cleanup();
      resolve({ code: Number(last.slice(0, 3)), text: buffer });
    };
    const onError = (error) => { cleanup(); reject(error); };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
    };
    socket.on('data', onData);
    socket.on('error', onError);
  });

  /** 发一行命令并等回复；只要 2xx/3xx，否则抛错带上服务器原话。 */
  const command = async (socket, line, expect = [2, 3]) => {
    socket.write(`${line}\r\n`);
    const reply = await readReply(socket);
    const family = Math.floor(reply.code / 100);
    if (!expect.includes(family)) {
      throw new Error(`SMTP ${line.split(' ')[0]} 失败：${reply.text.trim().slice(0, 160)}`);
    }
    return reply;
  };

  let socket;
  try {
    socket = secure
      ? connectTls({ host, port, servername: host, timeout: timeoutMs })
      : connect({ host, port, timeout: timeoutMs });
    await new Promise((resolve, reject) => {
      socket.once(secure ? 'secureConnect' : 'connect', resolve);
      socket.once('error', reject);
      socket.once('timeout', () => reject(new Error('SMTP 连接超时')));
    });

    await readReply(socket);                       // 220 问候
    const ehlo = await command(socket, `EHLO dsh-notify`);   // 250

    /**
     * STARTTLS 只在**服务器声明支持**时才升级。
     *
     * 之前是无条件发 STARTTLS：对不支持它的服务器（本地中继、测试用假
     * 服务器、某些内网邮件网关）会把整条会话卡死——命令发出去了，对方
     * 不知道该怎么回，而我们在等一个永不到来的响应。
     *
     * 判据：EHLO 的响应里是否出现 STARTTLS 关键字。服务器没开这项能力时
     * 就明文继续——是否允许明文由用户在 `secure` 里明确选择。
     */
    if (!secure && /STARTTLS/i.test(ehlo.text)) {
      await command(socket, 'STARTTLS');           // 220
      socket = connectTls({ socket, servername: host });
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      await command(socket, 'EHLO dsh-notify');
    }

    // AUTH LOGIN：先用户名（base64），再密码。
    await command(socket, 'AUTH LOGIN', [3]);
    await command(socket, Buffer.from(user, 'utf8').toString('base64'), [3]);
    await command(socket, Buffer.from(pass, 'utf8').toString('base64'), [2]);

    await command(socket, `MAIL FROM:<${from}>`);
    await command(socket, `RCPT TO:<${to}>`);
    await command(socket, 'DATA', [3]);

    // 正文：只发纯文本（通知用不到 HTML），但保留中文需要 base64 编码。
    const bodyText = `${message.title}\n\n${message.body}`;
    const encoded = Buffer.from(bodyText, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    const headers = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: =?UTF-8?B?${Buffer.from(message.title, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      // RFC 3834：声明这是自动消息，避免对方邮箱自动回复造成死循环。
      'Auto-Submitted: auto-generated',
    ];
    const data = `${headers.join('\r\n')}\r\n\r\n${encoded}`;
    // SMTP 的 dot-stuffing：正文里以 . 开头的行要变成 ..。
    const stuffed = data.split('\r\n').map((line) => (line.startsWith('.') ? `.${line}` : line)).join('\r\n');
    await command(socket, `${stuffed}\r\n.`);
    await command(socket, 'QUIT', [2]);

    return { ok: true, channel: 'email' };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log(`email 发送失败：${detail}`);
    return { ok: false, channel: 'email', detail };
  } finally {
    try { socket?.destroy?.() } catch { /* 已经断了 */ }
  }
}
