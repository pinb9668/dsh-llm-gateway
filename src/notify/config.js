/**
 * 任务完成通知的配置形状、取值边界与收敛。
 *
 * 这一层是**纯函数**：没有 IO、没有 ctx，所以测试可以只喂对象。
 * 三个使用方共用同一份定义：
 *   · Host 侧 apply() 读配置；
 *   · 设置页的读写路由；
 *   · 单元测试。
 *
 * 边界数字只在这里写一次。上一版把它们散在 Config 校验、normalizeConfig
 * 和设置页的 min/max 三处，改了一处忘了另一处就会出现「输入 61 被拒绝，
 * 但界面写着 60」这种事。
 */

import { normalizeLang } from './i18n.js';

/** DSH 内部通知（界面闪动）的边界。 */
export const IN_APP_MIN_FLASHES = 1;
export const IN_APP_MAX_FLASHES = 60;
export const IN_APP_MIN_SECONDS = 1;
export const IN_APP_MAX_SECONDS = 80;
export const DEFAULT_FLASH_FLASHES = 18;
export const DEFAULT_FLASH_SECONDS = 6;
export const DEFAULT_FLASH_COLOR = '#22c55e';

/**
 * 默认在这些结局下通知。
 *
 * `max-tokens`（输出被截断）默认开启：被截断的任务「看起来完成了」，但答案
 * 是半截的——这正是最需要有人看一眼的情况。用户看到通知才知道该接着让它
 * 说完，而不是以为任务已经结束。
 */
export const DEFAULT_REASONS = ['completed', 'error', 'blocked', 'max-tokens'];

/** 允许出现在 reasons 里的结局。设置页按这个列表画勾选框。 */
export const REASON_CHOICES = [
  'completed',
  'error',
  'blocked',
  'max-tokens',
  'aborted',
];

/**
 * 网关请求的「静默窗口」默认值（秒）。
 *
 * Codex 这类客户端跑一个任务会连发几十个请求（每个工具调用一轮），
 * 逐个请求通知等于刷屏。所以默认等这麼久没有新请求才发一条，
 * 把整个任务压成一条通知。设成 0 就是每个请求都发。
 */
export const DEFAULT_SETTLE_SECONDS = 12;
export const MAX_SETTLE_SECONDS = 300;

/**
 * 允许写进 CSS 的颜色形状。
 *
 * 这个值最终作为 `background-color` 落进浏览器，正则在字符集上刻意排除了
 * `;`、`{`、`}`、`url(`，所以拼不出第二段声明。不认裸单词（`green`）是
 * 有意的：写错了不会报错，只会静默不着色，比回落到默认绿更难懂。
 */
const COLOR_SHAPES = [
  /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i,
  /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/+-]+\)$/i,
];

/** 把用户填的颜色收敛成可以安全交给 CSS 的字符串。 */
export function normalizeColor(raw, fallback = DEFAULT_FLASH_COLOR) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') return fallback;
  return COLOR_SHAPES.some((shape) => shape.test(value)) ? value.toLowerCase() : fallback;
}

/** 数值收敛：非数字用默认值，越界夹到边界，而不是整块退回默认。 */
export function clampNumber(value, min, max, fallback) {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

/**
 * 一次闪动（彩色相位 + 白色相位）占多少毫秒。
 *
 * 语义写死在这里：**闪动次数 = 明暗切换的完整周期数**，总时长按次数均分，
 * 所以 6 秒 18 次 ≈ 每 333 毫秒一次。设置页把这句话原样显示出来，用户不必猜。
 */
export function flashPeriodMs(durationSeconds, flashes) {
  const seconds = clampNumber(durationSeconds, IN_APP_MIN_SECONDS, IN_APP_MAX_SECONDS, DEFAULT_FLASH_SECONDS);
  const count = Math.round(clampNumber(flashes, IN_APP_MIN_FLASHES, IN_APP_MAX_FLASHES, DEFAULT_FLASH_FLASHES));
  return Math.round((seconds * 1000) / count);
}

/** DSH 内部通知的配置收敛。 */
export function normalizeInApp(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled === true,
    flashes: Math.round(
      clampNumber(source.flashes, IN_APP_MIN_FLASHES, IN_APP_MAX_FLASHES, DEFAULT_FLASH_FLASHES),
    ),
    durationSeconds: Math.round(
      clampNumber(source.durationSeconds, IN_APP_MIN_SECONDS, IN_APP_MAX_SECONDS, DEFAULT_FLASH_SECONDS),
    ),
    color: normalizeColor(source.color),
  };
}

const pickString = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * 通知配置的整体收敛。
 *
 * 缺字段 = 取默认值；写错的字段 = 收敛到最近的合法值，而不是抛错。
 * 通知是「锦上添花」的旁路，它没有资格因为一个拼错的字段让网关起不来。
 */
export function normalizeNotify(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const sources = config.sources && typeof config.sources === 'object' ? config.sources : {};
  const gateway = config.gateway && typeof config.gateway === 'object' ? config.gateway : {};
  const channels = config.channels && typeof config.channels === 'object' ? config.channels : {};

  return {
    enabled: config.enabled !== false,
    reasons: Array.isArray(config.reasons) && config.reasons.length > 0
      ? config.reasons.filter((entry) => typeof entry === 'string')
      : [...DEFAULT_REASONS],
    notifySubagents: config.notifySubagents === true,
    maxExcerptChars: Number.isSafeInteger(config.maxExcerptChars) && config.maxExcerptChars > 0
      ? Math.min(2000, Math.max(50, config.maxExcerptChars))
      : 400,
    timeoutMs: Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0
      ? Math.min(30000, Math.max(1000, config.timeoutMs))
      : 8000,
    /**
     * 两个触发源互相独立：
     *   gateway —— 外部客户端（Codex / SDK / 脚本）打完一个请求；
     *   session —— DSH 自己的会话回合结束。
     * 后者与 @morgan9668/dsh-task-notify 重叠，两个插件同时开就会各发一条。
     */
    sources: {
      gateway: sources.gateway !== false,
      session: sources.session !== false,
    },
    gateway: {
      settleSeconds: Math.round(
        clampNumber(gateway.settleSeconds, 0, MAX_SETTLE_SECONDS, DEFAULT_SETTLE_SECONDS),
      ),
      // 通知里是否带上客户端标识（User-Agent 的第一段）。默认带，便于区分
      // Codex / SDK / 脚本各自的调用。
      showClient: gateway.showClient !== false,
    },
    /**
     * 是否在通知里显示「技能 / 插件」。
     *
     * 技能默认开：名字来自 `skill` 工具自己的参数，准确。
     * 插件默认**关**：DSH 的工具注册不记录归属插件，只能靠工具名约定反推，
     * 猜错会被当成事实。想看的用户自己打开，并知道这个前提。
     */
    showSkills: config.showSkills !== false,
    showPlugins: config.showPlugins === true,
    /**
     * 通知正文的语言。
     *
     * Host 侧拿不到浏览器的语言偏好（它存在客户端），所以由设置页在语言
     * 变化时把这个值写进配置。缺省 `zh`——看不出语言时给一个确定的值，
     * 比留空让下游猜要好。
     */
    lang: normalizeLang(config.lang),
    /**
     * 声音通知：任务结束时有声提示，与界面闪动、群机器人都独立。
     *
     * 默认**关**。声音比视觉打扰性强得多——用户戴着耳机开会时突然响一声
     * 是很糟的体验，所以这个能力必须由用户主动打开。
     */
    sound: {
      enabled: config.sound?.enabled === true,
      // 音量 0–1，留两位小数就够。钳在 0.05 以上：调到 0 却显示「已开启」
      // 会让人以为坏了，静音应该用开关而不是音量。
      volume: clampNumber(config.sound?.volume, 0.05, 1, 0.5),
    },
    inApp: normalizeInApp(config.inApp),
    channels: {
      wechat: {
        enabled: channels.wechat?.enabled === true,
        serverchanSendKey: pickString(channels.wechat?.serverchanSendKey),
        wxpusherAppToken: pickString(channels.wechat?.wxpusherAppToken),
      },
      wecom: {
        enabled: channels.wecom?.enabled === true,
        webhook: pickString(channels.wecom?.webhook),
      },
      feishu: {
        enabled: channels.feishu?.enabled === true,
        webhook: pickString(channels.feishu?.webhook),
        secret: pickString(channels.feishu?.secret),
      },
      dingtalk: {
        enabled: channels.dingtalk?.enabled === true,
        webhook: pickString(channels.dingtalk?.webhook),
        secret: pickString(channels.dingtalk?.secret),
      },
      telegram: {
        enabled: channels.telegram?.enabled === true,
        botToken: pickString(channels.telegram?.botToken),
        chatId: pickString(channels.telegram?.chatId),
      },
      slack: {
        enabled: channels.slack?.enabled === true,
        // 两种接入方式二选一：webhook 最简单；botToken + channel 更灵活。
        webhook: pickString(channels.slack?.webhook),
        botToken: pickString(channels.slack?.botToken),
        channel: pickString(channels.slack?.channel),
      },
      discord: {
        enabled: channels.discord?.enabled === true,
        webhook: pickString(channels.discord?.webhook),
      },
      qq: {
        enabled: channels.qq?.enabled === true,
        appId: pickString(channels.qq?.appId),
        appSecret: pickString(channels.qq?.appSecret),
        // 目标二选一：单聊 openid 或群 groupOpenid。
        openid: pickString(channels.qq?.openid),
        groupOpenid: pickString(channels.qq?.groupOpenid),
      },
      email: {
        enabled: channels.email?.enabled === true,
        host: pickString(channels.email?.host),
        port: Number.isInteger(channels.email?.port) ? channels.email.port : 465,
        secure: typeof channels.email?.secure === 'boolean' ? channels.email.secure : undefined,
        user: pickString(channels.email?.user),
        pass: pickString(channels.email?.pass),
        from: pickString(channels.email?.from),
        to: pickString(channels.email?.to),
      },
    },
  };
}

/** 一条通知是否值得发：总开关开着，且这个结局在列表里。 */
export function shouldNotify(config, reasonKind) {
  return config.enabled === true && config.reasons.includes(reasonKind);
}
