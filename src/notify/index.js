/**
 * 通知调度器：把「什么时候发」和「怎么发」从 apply() 里拿出来。
 *
 * 这一层只做三件事：
 *   1. 决定该不该发（总开关、结局白名单、触发源开关）；
 *   2. 网关请求的**静默窗口聚合**——一个任务连发几十个请求只发一条；
 *   3. 交给渠道层发送、把闪动推给页面，失败只写日志。
 *
 * 硬约束：**任何路径都不许抛给调用方**。通知是旁路，它没有资格让一个
 * 正在正常工作的网关请求失败。
 */

import { isChannelReady, sendToChannel } from './channels.js';
import {
  flashPeriodMs,
  normalizeInApp,
  normalizeNotify,
  shouldNotify,
} from './config.js';
import {
  renderGatewayNotification,
  renderSessionNotification,
  statusBadge,
} from './render.js';

/**
 * 全部渠道，顺序决定通知发送时的尝试顺序。
 *
 * 有 Webhook 的排在前面（配置成本最低），需要一整套凭据的（SMTP、QQ
 * 机器人）排后面。这个顺序只影响日志可读性，不影响「是否发送」。
 */
const CHANNEL_KINDS = [
  'feishu', 'dingtalk', 'wecom', 'discord', 'slack',
  'telegram', 'qq', 'email', 'wechat',
];

/** 当前真正可发送的渠道列表。 */
export function readyChannels(config) {
  return CHANNEL_KINDS.filter((kind) => isChannelReady(config.channels[kind], kind));
}

/** 一条闪动事件的内容。设置页的预览与真实触发走同一个函数，效果不会分叉。 */
function flashPayload(inApp, extra = {}) {
  const { flashes, durationSeconds, color } = inApp;
  return {
    // 每条带自己的 id：页面据此去重，EventSource 断线重连会重发最后一帧。
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    flashes,
    durationSeconds,
    color,
    periodMs: flashPeriodMs(durationSeconds, flashes),
    reasonKind: '',
    title: '',
    badge: '',
    at: Date.now(),
    ...extra,
  };
}

/**
 * 建一个通知调度器。
 *
 * @param {object} options
 * @param {() => object} options.readConfig 每次现读配置（设置页改完要立刻生效）
 * @param {(message: string) => void} options.log
 * @param {object} options.hub 事件流中枢（见 hub.js）
 */
export function createNotifier({ readConfig, log, hub }) {
  const currentConfig = () => normalizeNotify(readConfig());

  /**
   * 网关请求的聚合槽。
   *
   * 为什么需要它：Codex 跑一个任务会为每次工具调用发一个请求，一个 40 步的
   * 任务就是 40 条群消息。用户要的是「这个任务做完了」，不是「第 23 个请求
   * 完成了」。所以把窗口内所有请求压成一条：耗时取首尾、token 累加、正文与
   * 结局取最后一条（最后一步才是结论）。
   */
  let pending = null;
  let settleTimer;

  const clearPending = () => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
    pending = null;
  };

  /** 把一条已渲染的消息发到当前所有可用渠道。 */
  async function deliver(rendered) {
    const config = currentConfig();
    if (!config.enabled) return [];
    const ready = readyChannels(config);
    if (ready.length === 0) return [];

    const results = await Promise.all(
      ready.map((kind) =>
        sendToChannel(config.channels[kind], kind, rendered, {
          timeoutMs: config.timeoutMs,
          log,
        }),
      ),
    );
    for (const result of results) {
      if (result.ok) log(`通知已送达：${result.channel}`);
      else log(`通知未送达：${result.channel} — ${result.detail ?? '未知原因'}`);
    }
    return results;
  }

  /**
   * 把一条闪动事件推给所有打开的页面。
   *
   * 返回送达的页面数：设置页的「闪一下试试」直接用它，一个页面都没连着时
   * 用户看到的是 0，而不是一个假装成功的提示。
   */
  function emitFlash({ reasonKind, title, inApp } = {}) {
    const config = currentConfig();
    if (!config.enabled) return 0;
    const settings = normalizeInApp(inApp ?? config.inApp);
    if (settings.enabled !== true) return 0;
    return hub.emit('flash', flashPayload(settings, {
      reasonKind: reasonKind ?? '',
      title: typeof title === 'string' ? title : '',
      badge: statusBadge(reasonKind),
    }));
  }

  /**
   * 声音通知：与闪动用**两个独立事件**。
   *
   * 不并进 flash 事件里，是因为两者是独立的开关：用户可以只要声音、
   * 只要视觉，或都要。并成一个事件就得在客户端再拆，而那意味着客户端要
   * 知道一份服务端配置——设置一改，已经打开的页面就会用旧规则继续响。
   *
   * 开关值随事件一起下发（`volume`），客户端不需要自己读配置：关掉之后
   * 服务端不再发这个事件，页面自然安静，不用等刷新。
   */
  function emitSound({ reasonKind } = {}) {
    const config = currentConfig();
    if (!config.enabled) return 0;
    if (config.sound.enabled !== true) return 0;
    return hub.emit('sound', {
      // 每条带自己的 id：页面据此去重，EventSource 断线重连会重发最后一段帧。
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      volume: config.sound.volume,
      reasonKind: reasonKind ?? '',
      badge: statusBadge(reasonKind),
      at: Date.now(),
    });
  }

  /** 把一条渲染好的通知发出去：先闪屏，再发群。 */
  async function dispatch(rendered, reasonKind) {
    // 闪屏是本机的，不该等网络。deliver 最长要等 timeoutMs（默认 8 秒），
    // 排在它后面会让界面延迟到那时才闪，而那时用户早就切走看别的了。
    // 闪动与声音互相独立：任意一个关掉都不影响另一个。
    emitFlash({ reasonKind, title: rendered.title });
    emitSound({ reasonKind });
    await deliver(rendered);
  }

  /**
   * 发掉一个聚合槽。
   *
   * 这里是网关请求唯一的出口：无论是窗口到期、还是插件卸载时被动冲刷，
   * 都走这一条，避免「到期发了、冲刷又发一遍」。
   */
  async function flushGateway() {
    const task = pending;
    pending = null;
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
    if (task === null) return;

    const config = currentConfig();
    if (!config.enabled || config.sources.gateway !== true) return;
    if (!shouldNotify(config, task.reasonKind)) return;

    const rendered = renderGatewayNotification({
      reasonKind: task.reasonKind,
      durationMs: task.lastAt - task.startedAt,
      modelLabel: task.modelLabel,
      clientLabel: config.gateway.showClient ? task.clientLabel : '',
      protocol: task.protocol,
      requestCount: task.requests,
      reply: task.reply,
      toolCallCount: task.toolCallCount,
      toolNames: task.toolNames,
      skills: task.skillNames,
      showPlugins: config.showPlugins,
      usage: task.usage,
      maxExcerptChars: config.maxExcerptChars,
      failureMessage: task.failureMessage,
      lang: config.lang,
    });
    await dispatch(rendered, task.reasonKind);
  }

  /**
   * 记一次网关请求。
   *
   * 不 await、不抛错：调用方（HTTP 处理器）只管记录，通知自己在后台完成。
   * 工具调用步（`tool-calls`）也记进来——它是任务的一部分，只是不发通知；
   * 它的耗时与 token 会累进最终那条。
   */
  function recordGatewayRequest(info) {
    try {
      const config = currentConfig();
      if (!config.enabled || config.sources.gateway !== true) return;

      const now = Date.now();
      if (pending === null) {
        // 起点用调用方给的「请求进网关的时刻」，没有才退回 now。
        // 用 now 会让单请求任务的耗时恒为 0：这个函数在请求收尾时才被调用，
        // 那时起点与终点是同一个瞬间。
        const startedAt = Number.isFinite(info?.startedAt) ? info.startedAt : now;
        pending = {
          startedAt: Math.min(startedAt, now),
          lastAt: now,
          requests: 0,
          usage: undefined,
          reply: '',
          toolCallCount: 0,
          /** 本任务跨请求累计用到的工具名（含重复，渲染时再汇总）。 */
          toolNames: [],
          skillNames: [],
          reasonKind: 'completed',
          /**
           * 最后一个步骤是不是工具调用步。
           *
           * 这个标记决定「窗口到期时这个任务到底结束了没有」。工具的下一步
           * 必然还有请求，所以窗口到期时若最后一步是 tool-calls，说明任务
           * 还在跑——此时不能发通知，只能等下一个请求继续推窗口。
           *
           * 没有这个判断就会出现：任务还在读文件，通知已经发了一条
           * 「✅ 已完成」，然后又发一条、再一条。
           */
          awaitingNextStep: false,
          modelLabel: info?.modelLabel ?? '',
          clientLabel: info?.clientLabel ?? '',
          protocol: info?.protocol ?? '',
          failureMessage: '',
        };
      }
      pending.requests += 1;
      pending.lastAt = now;
      // 模型/客户端取最新一条：中途换模型是罕见但合法的事，报最新的更准。
      if (typeof info?.modelLabel === 'string' && info.modelLabel !== '') pending.modelLabel = info.modelLabel;
      if (typeof info?.clientLabel === 'string' && info.clientLabel !== '') pending.clientLabel = info.clientLabel;
      if (typeof info?.protocol === 'string' && info.protocol !== '') pending.protocol = info.protocol;

      const usage = info?.usage;
      if (usage !== undefined && usage !== null) {
        pending.usage = pending.usage === undefined
          ? { ...usage, missing: [...(usage.missing ?? [])] }
          : {
            inputTokens: pending.usage.inputTokens + (usage.inputTokens ?? 0),
            outputTokens: pending.usage.outputTokens + (usage.outputTokens ?? 0),
            totalTokens: pending.usage.totalTokens + (usage.totalTokens ?? 0),
            cachedReadTokens: pending.usage.cachedReadTokens + (usage.cachedReadTokens ?? 0),
            available: true,
            missing: [...new Set([...(pending.usage.missing ?? []), ...(usage.missing ?? [])])],
          };
      }
      if (typeof info?.reply === 'string' && info.reply.trim() !== '') pending.reply = info.reply;
      if (Number.isFinite(info?.toolCallCount)) pending.toolCallCount += info.toolCallCount;
      if (Array.isArray(info?.toolNames) && info.toolNames.length > 0) {
        pending.toolNames.push(...info.toolNames.filter(n => typeof n === 'string' && n !== ''));
      }
      if (Array.isArray(info?.skillNames) && info.skillNames.length > 0) {
        for (const name of info.skillNames) {
          if (typeof name === 'string' && name !== '' && !pending.skillNames.includes(name)) {
            pending.skillNames.push(name);
          }
        }
      }

      // 结局以最后一步为准；但一个中间步成功不该把前面看到的失败抹掉。
      const kind = typeof info?.reasonKind === 'string' && info.reasonKind !== ''
        ? info.reasonKind
        : 'completed';
      pending.awaitingNextStep = kind === 'tool-calls';
      if (kind !== 'tool-calls') {
        pending.reasonKind = kind;
        pending.failureMessage = typeof info?.failureMessage === 'string' ? info.failureMessage : '';
      }

      const settle = config.gateway.settleSeconds;
      if (settle > 0) {
        // 每个请求都把窗口往后推：窗口表示「安静了这么久就算任务结束」。
        if (settleTimer !== undefined) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          /**
           * 窗口到期时先问一句：任务真的结束了吗？
           *
           * 最后一步是工具调用（`tool-calls`）时，agent 还没把结果交给
           * 模型，下一步请求一定会来——只是可能比窗口长（读大文件、跑
           * 测试、等构建）。这时发通知就会「任务还在跑，消息已经发出去」，
           * 而且每过一个窗口再发一条。
           *
           * 所以这里不发、也不清 pending：保留已累积的 token 与耗时，
           * 等下一个请求来把窗口往后推。如果任务真的死在那里（客户端
           * 崩了），这条通知就不发——宁可少一条「完成」，也不发一条假的。
           */
          if (pending?.awaitingNextStep === true) {
            log('网关静默窗口到期，但最后一步是工具调用，任务未结束，继续等待');
            return;
          }
          void flushGateway().catch((error) => log(`网关通知发送失败：${error?.message ?? error}`));
        }, settle * 1000);
        // 通知不该把进程钉住：宿主退出时它不能成为最后一个活句柄。
        settleTimer.unref?.();
      } else {
        // 窗口关掉就是「每个请求都发」，此时不聚合。
        void flushGateway().catch((error) => log(`网关通知发送失败：${error?.message ?? error}`));
      }
    } catch (error) {
      log(`记录网关请求失败：${error?.message ?? error}`);
    }
  }

  /**
   * 发一条 DSH 会话回合的通知。
   *
   * 数据全部来自已提交的会话事件，不做任何推测。
   */
  async function notifySession({ session, events, reasonKind, durationMs, turn, modelLabel }) {
    const config = currentConfig();
    if (!config.enabled || config.sources.session !== true) return;
    if (!shouldNotify(config, reasonKind)) return;

    const rendered = renderSessionNotification({
      reasonKind,
      durationMs,
      events,
      turn,
      maxExcerptChars: config.maxExcerptChars,
      modelLabel: modelLabel ?? '',
      // 技能/插件由渲染层从事件里取；这里只传「要不要显示」，
      // 保持配置判断集中在调度器一处。
      showSkills: config.showSkills,
      showPlugins: config.showPlugins,
      lang: config.lang,
    });
    await dispatch(rendered, reasonKind);
    void session;
  }

  /** 设置页「发送测试」：发一条内容固定的样例，验证 webhook 通不通。 */
  async function sendTest() {
    const results = await deliver({
      title: 'LLM 网关 · 任务通知测试',
      body: [
        '**✅ 这是一条测试通知**',
        '',
        '**📋 任务概要**',
        '> 收到这条消息，说明渠道配置正确。',
        '',
        '**⏱️ 耗时**',
        '> 3分12秒',
        '',
        '**🔢 token 消耗**',
        '> 输入 12,340　输出 2,891',
        '> 合计 **15,231**',
      ].join('\n'),
    });
    return results;
  }

  return {
    currentConfig,
    readyChannels: () => readyChannels(currentConfig()),
    deliver,
    emitFlash,
    emitSound,
    recordGatewayRequest,
    notifySession,
    sendTest,
    /** 主动闪一下（宿主侧），返回送达页面数。 */
    flash() {
      return emitFlash({});
    },
    /**
     * 只读快照：当前聚合槽的状态。
     *
     * 给测试用，也让这里的状态在排查时不必靠猜。返回的是浅拷贝，外部改它
     * 不会影响调度器。
     */
    pendingSnapshotForTest() {
      return pending === null ? null : { ...pending };
    },
    /** 冲刷未到期的聚合槽。插件卸载、进程收尾时调。 */
    async flush() {
      await flushGateway();
    },
    /** 卸掉定时器。不调的话窗口定时器会拖住下一次 reconcile 的判断。 */
    dispose() {
      clearPending();
    },
    /** 当前有几个页面连着事件流。 */
    get viewers() {
      return hub.size;
    },
  };
}
