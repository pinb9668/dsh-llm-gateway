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
  wechat: 3000,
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
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: { title, text: `${title}\n${body}` },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await judge(response, kind, log);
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

  const code = payload?.errcode ?? payload?.code ?? payload?.StatusCode;
  if (code === undefined) return { ok: true, channel: kind, detail: '已送出' };
  if (Number(code) === 0) return { ok: true, channel: kind };

  const message = payload?.errmsg ?? payload?.msg ?? payload?.StatusMessage ?? '';
  const detail = `业务错误码 ${code}${message ? `：${message}` : ''}`;
  log(`gateway 通知：${kind} 发送失败 — ${detail}`);
  return { ok: false, channel: kind, detail };
}

/** 渠道是否具备发送条件（用于「有没有可用渠道」的判断，不发请求）。 */
export function isChannelReady(channel, kind) {
  if (!channel || channel.enabled !== true) return false;
  if (kind === 'wechat') {
    return Boolean(channel.serverchanSendKey) || Boolean(channel.wxpusherAppToken);
  }
  if (!channel.webhook) return false;
  return true;
}

/** 稳定标识，用于日志去重与「同一事件只发一次」。 */
export function eventFingerprint(sessionId, turn, reason) {
  return createHash('sha256')
    .update(`${sessionId}\u0000${turn ?? ''}\u0000${reason ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}
