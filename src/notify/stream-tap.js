/**
 * 流式应答的旁路采集。
 *
 * 通知需要「这个请求回答了什么、花了多少 token」，而这些数据在两条流式路径里
 * 是就地丢弃的：`handleChatStream` / `handleResponsesStream` 逐块转成 SSE 写出去，
 * 聚合后的正文从来不留。
 *
 * 三个可选做法，这里选了第三个：
 *   1. 让 handle*Stream 返回聚合结果 —— 它们已经是导出的公共函数，改签名会
 *      把 `tests/stream-failure.mjs` 和任何外部调用一起改掉，只为通知不值当；
 *   2. 在通知层另写一份协议解析 —— 那是把 SSE 格式知识抄两遍，改协议时必漏一处；
 *   3. 在流对象外面套一层透明的 tap：读一遍、原样转发、顺手记下来。
 *
 * 所以这里只有一层薄壳：`tapStream` 返回的 AsyncIterable 把每个 chunk 原样
 * 交付给下游，同时喂给采集器。它**不改变任何 chunk**——网关的行为在开了通知
 * 之后必须一模一样，这条比「能统计」重要得多。
 */

import { usageFromWire } from './render.js';

/** 只保留正文的前若干字符（渲染时还会再按配置裁一次）。 */
const MAX_CAPTURED_TEXT = 8000;

export function createStreamCollector() {
  const seenToolIds = new Set();
  const collector = {
    text: '',
    reasoning: '',
    toolCalls: 0,
    usage: undefined,
    finish: undefined,
    /** 上游把失败当 chunk 抛出时记在这里（Responses 路径有这种形态）。 */
    failure: undefined,

    /** 记一个 chunk。任何字段异常都只是少记一点，绝不向外抛。 */
    push(chunk) {
      if (chunk === null || typeof chunk !== 'object') return;
      switch (chunk.type) {
        case 'text-delta':
          if (typeof chunk.text === 'string' && chunk.text !== '' && this.text.length < MAX_CAPTURED_TEXT) {
            this.text = (this.text + chunk.text).slice(0, MAX_CAPTURED_TEXT);
          }
          break;
        case 'reasoning-delta':
          if (typeof chunk.text === 'string' && chunk.text !== '' && this.reasoning.length < MAX_CAPTURED_TEXT) {
            this.reasoning = (this.reasoning + chunk.text).slice(0, MAX_CAPTURED_TEXT);
          }
          break;
        case 'tool-call-delta':
          // 同一个工具调用会有多个增量片；只在「第一次见到这个 id」时计数。
          if (chunk.id !== undefined) {
            const key = String(chunk.id);
            if (!seenToolIds.has(key)) {
              seenToolIds.add(key);
              this.toolCalls += 1;
            }
          }
          break;
        case 'block-end':
          if (chunk.block?.type === 'tool-call' && chunk.block?.id !== undefined) {
            const key = String(chunk.block.id);
            if (!seenToolIds.has(key)) {
              seenToolIds.add(key);
              this.toolCalls += 1;
            }
          }
          break;
        case 'usage':
          this.usage = chunk.usage;
          break;
        case 'finish':
          this.finish = chunk.reason;
          break;
        case 'error':
          this.failure = chunk.failure ?? chunk.error;
          break;
        default:
          break;
      }
    },
  };
  return collector;
}

/**
 * 把上游 chunk 流包一层：下游原样收到，采集器同时记一份。
 *
 * 转发用 `for await` 而不是手工 next()：上游是 AsyncIterable，交给引擎推进，
 * 下游 `break` / `throw` 时异步迭代器的 `return()` 会被正确调用，
 * 上游该清理的资源照常清理。
 */
export async function* tapStream(stream, collector) {
  for await (const chunk of stream) {
    collector.push(chunk);
    yield chunk;
  }
}

/**
 * 把采集结果收成通知需要的字段。
 *
 * token 一律经过 `usageFromWire`：响应体里报给客户端的数字用的是同一套换算，
 * 两条路径各写一份的话，通知里的 token 迟早会和客户端看到的对不上。
 */
export function summarizeCollected(collector, usageToOpenAI) {
  const wire = collector.usage === undefined ? undefined : usageToOpenAI(collector.usage);
  return {
    text: collector.text,
    toolCalls: collector.toolCalls,
    usage: usageFromWire(wire),
    finish: collector.finish,
    failure: collector.failure,
  };
}
