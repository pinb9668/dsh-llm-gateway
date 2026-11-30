/**
 * @morgan9668/dsh-llm-gateway — 浏览器半身（设置页 + 闪动覆层）。
 *
 * 三件事必须完全对齐（照 dsh-our-free-model / dsh-task-notify 的可用实现）：
 *   1. slot 名是 `settings.section`，用 `id`（不是 key），配 `order` 与 `label`；
 *   2. `inject = ['slots', 'locale']`，数组形式；
 *   3. 模块导出走 `module.exports`，文件末尾 `return module.exports`。
 *
 * 数据读写走插件自己的同源路由 `/api/llm-gateway/*`：这些路由由宿主进程的
 * webServer 提供，和页面同源，不依赖 configForms 那套 scope 绑定。
 *
 * 为什么设置存的是插件自己的文件而不是它的 config：改 config 会让插件
 * reconcile（server.close() 重启），跑到一半的外部客户端请求会被掐断。
 * 见 Host 侧 src/notify/store.js 的说明。
 */

window.__ModuleLoader__.load({
  id: '@morgan9668/dsh-llm-gateway',
  factory: require => {
    const module = { exports: {} }
    const exports = module.exports

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    /** 与 Host 的 patch row id 一致。 */
    const NS = 'llm-gateway'
    /** 同源 API 前缀，必须与 index.js 的路由一致。 */
    const API = '/api/llm-gateway'

    const DICT = {
      // 导航名必须同时覆盖「网关」和「通知」：侧栏里紧挨着还有
      // dsh-task-notify 的「任务完成通知」，只写「DSH 大模型网关」的话，
      // 用户想「不再收到通知」时只会点那一页，在这里永远找不到开关。
      zh: { nav: '网关与通知' },
      en: { nav: 'Gateway & notifications' },
    }

    /**
     * 闪动的透明度峰值。
     *
     * 不做到 1：整块盖死会让通知期间完全读不了字，用户点开设置页时反而
     * 不知道刚发生了什么。这个值足够一眼看见，又不至于把正文吃掉。
     * 它同时被 keyframes 与「减少动态效果」的静态罩子使用，改这里就够。
     */
    const FLASH_PEAK = 0.72

    /** 闪动事件里允许的取值边界，与 Host 的 config.js 保持一致。 */
    const LIMITS = {
      flashes: { min: 1, max: 60, fallback: 18 },
      seconds: { min: 1, max: 80, fallback: 6 },
      settle: { min: 0, max: 300, fallback: 12 },
    }
    const DEFAULT_COLOR = '#22c55e'

    /**
     * 与 Host 侧 src/notify/i18n.js 的 normalizeLang 同构。
     *
     * 客户端与 Host 是两个隔离的模块环境，client.js 不能 import Host 的
     * 文件（它走的是浏览器模块表）。这两份实现必须保持一致，否则会出现
     * 「界面是中文、通知是英文」这种对不上的情况。
     *
     * 规则：认语言主标签；不是 zh/en 就回落 en（与 DSH 的 fallback 一致）。
     */
    const SUPPORTED_LANGS = ['zh', 'en']
    function normalizeLang(raw) {
      const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
      if (value === '') return 'zh'
      const primary = value.split(/[-_]/)[0]
      return SUPPORTED_LANGS.includes(primary) ? primary : 'en'
    }

    /**
     * 结局的取值与中文名。
     *
     * key 必须与 Host 侧 `src/notify/config.js` 的 REASON_CHOICES 一致——
     * 那边的 REASON_CHOICES 只有 key，这里补上给人看的字。
     */
    const REASON_LABELS = [
      ['completed', '完成'],
      ['error', '失败'],
      ['blocked', '被阻塞'],
      ['max-tokens', '超长截断'],
      ['aborted', '被中止'],
    ]

    /**
     * 与 Host 侧 normalizeColor 同构的颜色收敛。
     *
     * 客户端也要有一份，因为「输入框里正在打的值」还没经过服务端，而色块
     * 得立刻跟着变。两份规则不一致时表现是：色块亮着、保存后却不生效。
     */
    const COLOR_SHAPES = [
      /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i,
      /^(?:rgb|rgba|hsl|hsla)\(\s*[0-9.,%\s/+-]+\)$/i,
    ]

    function normalizeColor(raw, fallback = DEFAULT_COLOR) {
      const value = typeof raw === 'string' ? raw.trim() : ''
      if (value === '') return fallback
      return COLOR_SHAPES.some(shape => shape.test(value)) ? value.toLowerCase() : fallback
    }

    /** 把 rgb()/hsl() 折算成六位十六进制，仅用于给 <input type="color"> 定位。 */
    function toHexForPicker(value, fallback = DEFAULT_COLOR) {
      const text = normalizeColor(value, fallback)
      if (/^#[0-9a-f]{3}$/i.test(text)) {
        return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`.toLowerCase()
      }
      if (/^#[0-9a-f]{6}$/i.test(text)) return text.toLowerCase()
      if (/^#[0-9a-f]{4}$/i.test(text)) {
        return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`.toLowerCase()
      }
      if (/^#[0-9a-f]{8}$/i.test(text)) return `#${text.slice(1, 7)}`.toLowerCase()
      return fallback
    }

    const clampInt = (value, min, max, fallback) => {
      const numeric = Number(value)
      if (!Number.isFinite(numeric)) return fallback
      return Math.min(max, Math.max(min, Math.round(numeric)))
    }

    /* --------------------------- 闪动控制器 --------------------------- */

    /**
     * 一条闪动事件 → 主线程上一段动画。
     *
     * 单独抽出来是为了让「自动闪动」和设置页的「预览」走完全相同的代码，
     * 免得预览好看、真到回合结束却是另一回事。
     */
    function flashSpec(payload) {
      const flashes = clampInt(payload?.flashes, LIMITS.flashes.min, LIMITS.flashes.max, LIMITS.flashes.fallback)
      const seconds = clampInt(payload?.durationSeconds, LIMITS.seconds.min, LIMITS.seconds.max, LIMITS.seconds.fallback)
      return {
        key: String(payload?.id ?? `${Date.now()}`),
        flashes,
        seconds,
        color: normalizeColor(payload?.color),
        // 总时长均分给每一次：6 秒 18 次 = 每 333ms 一个完整明暗周期。
        periodMs: Math.max(16, Math.round((seconds * 1000) / flashes)),
      }
    }

    /**
     * 订阅 Host 的闪动事件流，把事件交给当前挂着的 overlay。
     *
     * 这里刻意什么都不渲染：控制器只持有「最近一次闪动」，渲染由 overlay
     * 负责。控制器活得比任何一次设置页开关都久，所以即使用户没打开设置页，
     * 网关请求结束或会话回合结束时也照样会闪。
     */
    function createFlashStore() {
      let current = null
      const listeners = new Set()

      const publish = () => {
        for (const listener of [...listeners]) {
          try {
            listener(current)
          } catch {
            /* 一个订阅者坏了不该拖垮其它订阅者 */
          }
        }
      }

      return {
        get() {
          return current
        },
        fire(payload) {
          const next = flashSpec(payload)
          // 同一个 id 只闪一次：EventSource 断线重连会重发最后一段帧。
          if (current !== null && current.key === next.key) return
          current = next
          publish()
        },
        clear() {
          current = null
          publish()
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    }

    /* ---------------------------- 声音 ---------------------------- */

    /**
     * 用 Web Audio 合成一声提示音，而不是内置一个 mp3。
     *
     * 三个理由：
     *   · 插件包里多一个音频文件，就得考虑许可、体积、以及它能不能被
     *     `dsh.client` 的模块加载器取到——三条都是额外故障面；
     *   · 合成音不需要网络请求，不会因为资源没加载到而静默失败；
     *   · 音色、时长、包络都写在代码里，改起来就是改数字，不用重编码文件。
     *
     * 音色走短促的双音（提示而非警报）：先高后低、快速衰减，接近「叮咚」。
     *
     * 浏览器要求音频必须由用户手势解锁。首次交互时创建 AudioContext 并
     * resume；没解锁之前 play() 返回 false，由调用方如实提示，不假装响了。
     */
    const AUDIO = { context: null }

    function ensureAudioContext() {
      if (AUDIO.context !== null) return AUDIO.context
      const Ctor = globalThis.AudioContext ?? globalThis.webkitAudioContext
      if (typeof Ctor !== 'function') return null
      try {
        AUDIO.context = new Ctor()
      } catch {
        return null
      }
      return AUDIO.context
    }

    /** 在用户第一次交互时解锁音频。返回清理函数。 */
    function unlockAudioOnGesture() {
      const types = ['pointerdown', 'keydown']
      const unlock = () => {
        const ctx = ensureAudioContext()
        if (ctx !== null) void ctx.resume?.().catch(() => {})
        for (const type of types) document.removeEventListener(type, unlock, true)
      }
      for (const type of types) document.addEventListener(type, unlock, true)
      return () => {
        for (const type of types) document.removeEventListener(type, unlock, true)
      }
    }

    /**
     * 播一声提示音。
     *
     * @returns {boolean} 真的响了吗。没解锁或没有 Web Audio 时返回 false，
     *   调用方据此提示「点一下页面才能出声」，而不是假装成功。
     */
    function playChime(volume) {
      const ctx = ensureAudioContext()
      if (ctx === null) return false
      if (ctx.state !== 'running') {
        void ctx.resume?.().catch(() => {})
        return false
      }
      const gainValue = Math.min(1, Math.max(0.05, Number(volume) || 0.5))
      const now = ctx.currentTime
      // 两个音：先高后低，短暂重叠出「叮咚」的感觉。
      const notes = [
        { freq: 880, start: 0, duration: 0.16 },
        { freq: 660, start: 0.14, duration: 0.22 },
      ]
      try {
        for (const note of notes) {
          const osc = ctx.createOscillator()
          const gain = ctx.createGain()
          osc.type = 'sine'
          osc.frequency.value = note.freq
          // 指数衰减到接近 0：线性衰减会留下一个突然截断的尾巴。
          gain.gain.setValueAtTime(0.0001, now + note.start)
          gain.gain.exponentialRampToValueAtTime(gainValue, now + note.start + 0.02)
          gain.gain.exponentialRampToValueAtTime(0.0001, now + note.start + note.duration)
          osc.connect(gain).connect(ctx.destination)
          osc.start(now + note.start)
          osc.stop(now + note.start + note.duration + 0.02)
        }
        return true
      } catch {
        return false
      }
    }

    /**
     * 把提示事件流接上：闪动与声音共用一条 SSE，但走不同的事件名。
     *
     * EventSource 默认无限重连会一直占着连接池，所以连续失败到上限先关掉，
     * 再按退避（30s 起、翻倍、封顶 5 分钟）重开——永久关闭会让闪屏在宿主
     * 重启或休眠之后整体静默失效，而只有刷新页面才能救回来。
     */
    function subscribeFlashStream(store, onSound) {
      if (typeof EventSource !== 'function') return () => {}
      let disposed = false
      let source
      let retryTimer
      let retries = 0

      const open = () => {
        if (disposed) return
        source = new EventSource(`${API}/events`)
        let errors = 0
        source.onopen = () => {
          errors = 0
          retries = 0
        }
        source.onerror = () => {
          errors += 1
          if (errors < 5) return
          try {
            source.close()
          } catch {
            /* 已关闭 */
          }
          if (disposed || retryTimer !== undefined) return
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            open()
          }, Math.min(30_000 * 2 ** retries, 300_000))
          retries += 1
        }
        source.addEventListener('flash', event => {
          errors = 0
          try {
            store.fire(JSON.parse(event.data))
          } catch {
            /* 坏帧丢掉即可，闪屏不是关键路径 */
          }
        })
        // 声音与闪动是两个独立开关，因此走两条独立的事件。
        source.addEventListener('sound', event => {
          errors = 0
          try {
            onSound?.(JSON.parse(event.data))
          } catch {
            /* 坏帧丢掉，不出声不影响主流程 */
          }
        })
      }

      open()
      return () => {
        disposed = true
        if (retryTimer !== undefined) {
          clearTimeout(retryTimer)
          retryTimer = undefined
        }
        try {
          source?.close()
        } catch {
          /* 已关闭 */
        }
      }
    }

    /* ----------------------------- 样式 ----------------------------- */

    /* 全部走宿主主题变量，字面颜色只出现在「就绪/已开启」这种状态色上。 */
    const CSS = `
.lg-card { font-family: inherit; color: var(--dsw-alias-label-primary, inherit); }
.lg-row { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; }
.lg-label { font-size: 13px; opacity: .8; }
.lg-input { width: 100%; box-sizing: border-box; padding: 8px 10px; font-size: 13px;
  font-family: inherit; color: inherit; border-radius: 6px; outline: none;
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.1));
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3)); }
.lg-input:disabled { opacity: .5; }
.lg-block { border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.22));
  border-radius: 8px; padding: 14px 16px; margin: 12px 0; }
.lg-head { display: flex; align-items: baseline; justify-content: space-between;
  gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
/* 标题行里的行内说明：吃掉中间的余量，徽标被推到最右。 */
.lg-head-hint { font-size: 12px; opacity: .62; line-height: 1.6;
  flex: 1 1 auto; min-width: 0; }
.lg-name { font-size: 14px; font-weight: 600; }
.lg-badge { font-size: 11px; padding: 2px 8px; border-radius: 999px;
  border: 1px solid currentColor; opacity: .8; }
.lg-badge.on { color: var(--dsw-alias-state-success-primary, #1a9d55); }
.lg-hint { font-size: 12px; opacity: .62; line-height: 1.65; margin: 4px 0 10px; }
.lg-field { margin-bottom: 10px; }
.lg-field > .lg-label { display: block; margin-bottom: 4px; font-size: 12px; opacity: .72; }
.lg-btn { padding: 8px 16px; font-size: 13px; font-family: inherit; color: #fff;
  background: var(--dsw-alias-brand-primary, #2b7fff); border: none; border-radius: 6px;
  cursor: pointer; white-space: nowrap; flex: none; }
/* 原生 checkbox 在深色主题下偏亮，一行 accent-color 就够。 */
.lg-row input[type="checkbox"] { accent-color: var(--dsw-alias-brand-primary, #2b7fff); }
.lg-btn:disabled { opacity: .6; cursor: default; }
.lg-status { font-size: 12.5px; margin-top: 10px; line-height: 1.6; }
.lg-ok { color: var(--dsw-alias-state-success-primary, #1a9d55); }
.lg-bad { color: var(--dsw-alias-state-error-primary, #d64545); }
.lg-warn { color: var(--dsw-alias-state-warn-primary, #c9821a); }
.lg-title { font-size: 16px; font-weight: 600; margin: 0 0 4px; }
.lg-sub { font-size: 12.5px; opacity: .65; margin: 0; line-height: 1.6; }
.lg-header { display: block; margin-bottom: 14px; }

/* 网关状态条：一行只读事实，不参与任何编辑。 */
/* 双通知警示条：左边框用警告色，一眼能看出这不是普通说明文字。 */
.lg-warnbar { display: block; font-size: 12.5px; line-height: 1.65;
  margin: 2px 0 10px; padding: 8px 10px; border-radius: 6px;
  /* 整句走警告色：这条提示现在只有一句话，靠颜色而不是靠加粗来区分于
     下面的普通说明文字。左侧竖条保留，避免和渠道卡片里的黄字说明混淆。 */
  color: var(--dsw-alias-state-warn-primary, #c9821a);
  border-left: 3px solid var(--dsw-alias-state-warn-primary, #c9821a);
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08)); }

/* 总开关关掉时，底下的设置全部暂时无意义：整体压暗，让用户一眼看出
   「不是这些开关坏了，是它们现在不算数」。 */
.lg-card.off .lg-block { opacity: .55; }

.lg-statusbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  font-size: 12.5px; padding: 8px 12px; border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.08));
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18)); }
.lg-dot { width: 7px; height: 7px; border-radius: 999px; flex: none; }
.lg-dot.on { background: var(--dsw-alias-state-success-primary, #1a9d55); }
.lg-dot.off { background: var(--dsw-alias-state-error-primary, #d64545); }
.lg-dot.idle { background: var(--dsw-alias-state-idle-primary, #8a8a8a); }

/* 顶栏：总开关 + 子代理 + 发送测试 同一行；按钮 auto 外边距推到最右，
   折行后仍是右对齐，不会忽然跑到中间去。 */
.lg-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 10px 22px; margin: 0 0 10px; }
.lg-toolbar > .lg-row { margin-bottom: 0; flex: none; }
.lg-toolbar > .lg-btn { margin-left: auto; }

/* 触发源：两个勾选并排，各自一行说明。 */
.lg-sources { display: flex; flex-wrap: wrap; gap: 4px 26px; }
.lg-source { flex: 1 1 220px; min-width: 0; }
.lg-source > .lg-row { margin-bottom: 0; }

/* 三项配置并排一行：次数 / 时长 / 颜色。 */
.lg-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 18px; margin: 0 0 2px; }
.lg-seg { display: flex; align-items: center; gap: 6px; flex: none; }
.lg-seg > .lg-label { display: inline-block; margin: 0; font-size: 12px; opacity: .72; white-space: nowrap; flex: none; }
.lg-num { width: 56px; flex: none; text-align: center; padding: 6px 8px; }
.lg-seg-text { font-size: 12px; opacity: .6; flex: none; }
/* 行内说明：贴在「秒」右边，而不是被挤到下一行从左边重来。
   .lg-seg-text 是 flex:none（"次"/"秒"这类单位必须如此），但一段中文句子
   用它就会在窄侧栏里整块换行。这里允许收缩并按需折行，句子跟着单位走。 */
.lg-inline-hint { font-size: 12px; opacity: .6; line-height: 1.6;
  flex: 1 1 auto; min-width: 0; }
.lg-swatch { width: 26px; height: 26px; flex: none; padding: 0; cursor: pointer;
  border-radius: 5px; overflow: hidden; background: none;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3)); }
.lg-swatch input { width: 150%; height: 150%; margin: -25%; padding: 0; border: none;
  cursor: pointer; background: none; }
.lg-color-code { width: 104px; flex: none; padding: 6px 8px; }

/* 预览按钮用次级样式，避免和「发送测试」抢注意力。 */
.lg-btn-ghost { padding: 5px 12px; font-size: 12.5px; font-family: inherit; color: inherit;
  background: transparent; border-radius: 6px; cursor: pointer; flex: none; white-space: nowrap;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35)); }
.lg-btn-ghost:hover { background: rgba(128, 128, 128, .1); }
.lg-btn-ghost:disabled { opacity: .55; cursor: default; }

/* 「点个 star 吧」：唯一需要主动吸引注意的按钮，所以用渐变而不是幽灵样式。
   渐变的选色有两条约束：
     · 浅色与深色主题下都要成立——纯蓝白在浅色背景上会糊掉，所以从偏亮的
       蓝过渡到偏深的紫，两端都有足够对比，白字始终读得清；
     · 不能和「发送测试」的品牌蓝撞色，所以避开单一品牌色，用双色渐变。
   悬停时把渐变位置推一下（background-position），比换颜色更省事，
   也不会在深色主题下突然变亮。 */
.lg-btn-star {
  padding: 6px 14px; font-size: 12.5px; font-family: inherit; font-weight: 600;
  color: #fff; cursor: pointer; flex: none; white-space: nowrap;
  border: none; border-radius: 8px;
  /* 三个停靠点都实测过：白字对比度 5.17 / 6.29 / 5.70，全部达 WCAG AA(4.5)。
     更浅的蓝紫（#4f8cff → #a855f7）只有 3.2–4.4，白字会读不清——所以按钮
     整体压深，而不是只在深色主题下换一套。 */
  background-image: linear-gradient(135deg, #2563eb 0%, #4f46e5 55%, #7c3aed 100%);
  background-size: 160% 160%;
  background-position: 0% 50%;
  box-shadow: 0 1px 6px rgba(37, 99, 235, .35);
  transition: background-position .25s ease, box-shadow .25s ease, transform .12s ease;
}
.lg-btn-star:hover {
  background-position: 100% 50%;
  box-shadow: 0 2px 10px rgba(79, 70, 229, .45);
}
.lg-btn-star:active { transform: translateY(1px); }
.lg-btn-star:disabled { opacity: .6; cursor: default; transform: none; }
/* 系统开了「减少动态效果」就不做位移动画。 */
@media (prefers-reduced-motion: reduce) {
  .lg-btn-star { transition: box-shadow .2s ease; }
  .lg-btn-star:active { transform: none; }
}

.lg-row-split { display: flex; align-items: center; justify-content: space-between;
  gap: 16px; margin-bottom: 10px; }
.lg-row-split > .lg-row { margin-bottom: 0; flex: 1 1 auto; min-width: 0; }

/* ── 闪动覆层 ──────────────────────────────────────────────────── */

/* 铺满整个框架、盖在所有面板之上，但不吃任何鼠标事件：
   闪 18 次的过程中用户照样能点按钮、能打字。 */
.lg-flash-veil { position: absolute; inset: 0; z-index: 60; pointer-events: none;
  display: none; background-color: #22c55e; }

/* 一次「闪动」= 白 → 指定色 → 淡出 的一个完整周期。
   次数 × 周期时长 = 总时长，两个数字都由 Host 算好后内联下发。 */
@keyframes lg-flash-cycle {
  0%   { opacity: 0; }
  22%  { opacity: ${FLASH_PEAK}; }
  50%  { opacity: ${FLASH_PEAK}; }
  88%  { opacity: ${FLASH_PEAK}; }
  100% { opacity: 0; }
}
.lg-flash-veil.on { display: block; animation-name: lg-flash-cycle;
  animation-timing-function: ease-in-out; animation-fill-mode: both; }

/* 系统开了「减少动态效果」就不闪，只留一层短暂的静态罩子。
   硬闪对前庭敏感人群不友好，这个让步比「照配置闪」更重要。 */
@media (prefers-reduced-motion: reduce) {
  .lg-flash-veil.on { animation: none; opacity: ${FLASH_PEAK * 0.49}; }
}
`

    /* ---------------------------- 小工具 ---------------------------- */

    function useStyles() {
      useEffect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-llm-gateway')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, [])
    }

    async function callApi(path, init) {
      const response = await fetch(API + path, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        ...init,
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok && data?.error === undefined) {
        throw new Error(`HTTP ${response.status}`)
      }
      return data
    }

    /* ---------------------------- 控件 ---------------------------- */

    /**
     * 闪动覆层。
     *
     * 只渲染一层 absolute + inset:0 的罩子，不碰 document.body、不改主题变量、
     * 不替换任何宿主节点——这是 UI 插件里唯一安全的全屏画法。播放结束后把
     * 状态清掉，罩子回到 display:none，而不是留一个透明的全屏节点在页面上。
     */
    function FlashVeil({ store }) {
      const [spec, setSpec] = useState(null)

      useEffect(() => {
        let timer
        const unsubscribe = store.subscribe(next => {
          if (next === null) {
            setSpec(null)
            return
          }
          if (timer !== undefined) clearTimeout(timer)
          setSpec(next)
          timer = setTimeout(() => setSpec(null), next.periodMs * next.flashes + 120)
        })
        return () => {
          unsubscribe()
          if (timer !== undefined) clearTimeout(timer)
        }
      }, [store])

      return h('div', {
        // key 里带上每次都不同的标记：同一次闪动不重挂，新的闪动强制重挂，
        // 否则正在播放的动画不会重启，第二次闪动会被静默吞掉。
        key: spec === null ? 'idle' : spec.key,
        className: spec === null ? 'lg-flash-veil' : 'lg-flash-veil on',
        'aria-hidden': 'true',
        style: spec === null
          ? undefined
          : {
              backgroundColor: spec.color,
              animationDuration: `${spec.periodMs}ms`,
              animationIterationCount: String(spec.flashes),
            },
      })
    }

    /** 勾选行。`title` 给「说明太长、一行放不下」的场合用。 */
    function Toggle({ label, checked, onChange, disabled, title }) {
      return h(
        'label',
        { className: 'lg-row', title: title ?? undefined, style: { cursor: disabled ? 'default' : 'pointer' } },
        h('input', {
          type: 'checkbox',
          checked: checked === true,
          disabled,
          onChange: event => onChange(event.target.checked),
        }),
        h('span', { className: 'lg-label' }, label),
      )
    }

    /** 文本框：失焦或回车才提交。 */
    function Field({ label, value, placeholder, onCommit, disabled }) {
      const [draft, setDraft] = useState(value ?? '')
      useEffect(() => {
        setDraft(value ?? '')
      }, [value])
      return h(
        'div',
        { className: 'lg-field' },
        h('span', { className: 'lg-label' }, label),
        h('input', {
          className: 'lg-input',
          value: draft,
          placeholder: placeholder ?? '',
          disabled,
          spellCheck: false,
          onChange: event => setDraft(event.target.value),
          onBlur: () => {
            if (draft !== (value ?? '')) onCommit(draft.trim())
          },
          onKeyDown: event => {
            if (event.key === 'Enter') event.currentTarget.blur()
          },
        }),
      )
    }

    /**
     * 数字输入：标签在左、框在右，整段并排塞进一行。
     *
     * 不在每个按键上提交——用户从 18 改到 40 会路过 1、4，中间每个值都触发
     * 一次写盘 + 一次「保存中」，等于让界面跟着手抖。
     */
    function NumberField({ label, value, min, max, unitText, onCommit, onDraft, disabled, width }) {
      const [draft, setDraft] = useState(String(value ?? ''))
      useEffect(() => {
        setDraft(String(value ?? ''))
      }, [value])

      const commit = () => {
        const parsed = Number(draft)
        if (!Number.isFinite(parsed)) {
          setDraft(String(value ?? ''))
          return
        }
        const next = Math.min(max, Math.max(min, Math.round(parsed)))
        setDraft(String(next))
        if (next !== value) onCommit(next)
      }

      return h(
        'div',
        { className: 'lg-seg' },
        h('span', { className: 'lg-label' }, label),
        h('input', {
          // 默认 56px（放得下两位数）；窄行里传 width 收窄，把空间让给说明。
          className: 'lg-input lg-num',
          style: width === undefined ? undefined : { width },
          type: 'number',
          inputMode: 'numeric',
          min,
          max,
          value: draft,
          disabled,
          'aria-label': label,
          onChange: event => {
            setDraft(event.target.value)
            // 草稿也上报一份：设置页的「闪一下试试」要的是输入框里的值，
            // 不是上次保存的值。没有这条，用户把 18 改成 30 再点预览，
            // 看到的是 18 次的效果，会以为「改了没用」。
            onDraft?.(event.target.value)
          },
          onBlur: commit,
          onKeyDown: event => {
            if (event.key === 'Enter') event.currentTarget.blur()
          },
        }),
        h('span', { className: 'lg-seg-text', title: `${min}–${max}` }, unitText),
      )
    }

    /**
     * 颜色：原生色板 + 手填色值，并排一行。
     *
     * 色板只认自己的格式，所以 rgb()/hsl() 会先折算成十六进制再喂给它；
     * 文本框保留用户原样输入，存下去的是校验过的原文。
     */
    function ColorField({ value, onCommit, onDraft, disabled }) {
      const [draft, setDraft] = useState(value ?? DEFAULT_COLOR)
      useEffect(() => {
        setDraft(value ?? DEFAULT_COLOR)
      }, [value])

      const valid = COLOR_SHAPES.some(shape => shape.test(draft.trim()))
      const shown = valid ? draft.trim() : DEFAULT_COLOR

      const commit = text => {
        const next = normalizeColor(text)
        setDraft(next)
        if (next !== value) onCommit(next)
      }

      return h(
        'div',
        { className: 'lg-seg' },
        h('span', { className: 'lg-label' }, '颜色'),
        h(
          'label',
          { className: 'lg-swatch', title: '点开取色器' },
          h('input', {
            type: 'color',
            value: toHexForPicker(shown),
            disabled,
            'aria-label': '闪动颜色',
            onChange: event => commit(event.target.value),
          }),
        ),
        h('input', {
          className: 'lg-input lg-color-code',
          value: draft,
          disabled,
          spellCheck: false,
          placeholder: '#22c55e',
          'aria-label': '闪动颜色色值',
          'aria-invalid': valid ? undefined : 'true',
          // 认不出时描红边框：一行里没地方放错误文案，边框是最省的提示。
          style: valid ? undefined : { borderColor: 'var(--dsw-alias-state-error-primary, #d64545)' },
          onChange: event => {
            setDraft(event.target.value)
            onDraft?.(event.target.value)
          },
          onBlur: () => commit(draft),
          onKeyDown: event => {
            if (event.key === 'Enter') event.currentTarget.blur()
          },
        }),
      )
    }

    /* -------------------------- 设置页面 -------------------------- */

    function SettingsPage() {
      useStyles()
      const [settings, setSettings] = useState(null)
      const [status, setStatus] = useState(null)
      const [error, setError] = useState('')
      const [saving, setSaving] = useState(false)
      /**
       * 保存结果用显式状态描颜色，不用字符串前缀猜。
       *
       * 之前的写法是 `saveMsg.startsWith('已生效') ? 'ok' : 'bad'`，而「写盘
       * 失败」的文案正好以「已生效」开头，于是磁盘写失败被染成成功绿——
       * 下次启动配置丢失时用户会坚定地认为「保存明明成功了」。
       */
      const [saveMsg, setSaveMsg] = useState({ kind: '', text: '' })
      const [testing, setTesting] = useState(false)
      const [testMsg, setTestMsg] = useState('')
      const [previewing, setPreviewing] = useState(false)
      const [previewMsg, setPreviewMsg] = useState('')
      const [soundTesting, setSoundTesting] = useState(false)
      const [soundMsg, setSoundMsg] = useState('')
      const [starring, setStarring] = useState(false)
      const [starMsg, setStarMsg] = useState('')
      /**
       * 内部通知三项的「正在编辑」草稿。
       *
       * 必须是页面级的：这三个值原本各自活在 NumberField / ColorField 的
       * 局部 state 里，「闪一下试试」读不到它们，只能读到上次保存的配置。
       * 结果就是预览看到的永远是旧参数——而预览的全部意义就是「先看再决定
       * 要不要保存」。
       */
      const [inAppDraft, setInAppDraft] = useState({})

      const load = useCallback(async () => {
        try {
          const data = await callApi('/settings')
          setSettings(data.settings ?? {})
          setStatus(data.status ?? null)
          setError('')
        } catch (e) {
          setError(`读取配置失败：${e.message}`)
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      /** 按 path 写一个字段，服务端返回新配置与网关状态。 */
      const setPath = useCallback(async (path, value) => {
        setSaving(true)
        setSaveMsg({ kind: 'warn', text: '保存中…' })
        try {
          const data = await callApi('/settings', {
            method: 'POST',
            body: JSON.stringify({ path, value }),
          })
          if (data.settings !== undefined) setSettings(data.settings)
          if (data.status !== undefined) setStatus(data.status)
          setSaveMsg(data.saved === false
            ? { kind: 'warn', text: `已生效，但写入文件失败：${data.error ?? '未知原因'}（重开 DSH 后会丢失）` }
            : { kind: 'ok', text: '已保存，立即生效（网关不重启）' })
        } catch (e) {
          setSaveMsg({ kind: 'bad', text: `保存失败：${e.message}` })
        } finally {
          setSaving(false)
        }
      }, [])

      const runTest = useCallback(async () => {
        setTesting(true)
        setTestMsg('')
        try {
          const data = await callApi('/test', { method: 'POST' })
          const list = Array.isArray(data.results) ? data.results : []
          if (list.length === 0) {
            // 用户刚「启用」了一个渠道却没填地址时最容易撞到这里，
            // 所以要告诉他下一步做什么，而不是只说「没有」。
            setTestMsg('没有可发送的渠道：上面至少勾选一个渠道并填好 Webhook / SendKey。')
          } else {
            const failed = list.filter(entry => !entry.ok)
            setTestMsg(failed.length === 0
              ? `${list.length} 个渠道均发送成功`
              : failed.map(entry => `${entry.channel}：${entry.detail ?? '失败'}`).join('；'))
          }
        } catch (e) {
          setTestMsg(`测试失败：${e.message}`)
        } finally {
          setTesting(false)
        }
      }, [])

      /**
       * 「闪一下试试」：把当前编辑中的次数 / 时长 / 颜色交给 Host 广播。
       *
       * 带上未保存的值是有意的——用户调完想先看一眼效果再决定要不要留，
       * 逼他先保存会让这个按钮只对已经点过保存的人有用。
       */
      const runPreview = useCallback(async () => {
        setPreviewing(true)
        setPreviewMsg('')
        try {
          // 合并顺序：已保存的 → 正在编辑的草稿。预览必须反映输入框里现在
          // 的值，否则「先调再预览」这件事根本不成立。
          const data = await callApi('/flash', {
            method: 'POST',
            body: JSON.stringify({ inApp: { ...(settings?.inApp ?? {}), ...inAppDraft } }),
          })
          setPreviewMsg(data?.viewers > 0 ? '已发送，看屏幕' : '没有页面连着通知流（刷新页面后再试）')
        } catch (e) {
          setPreviewMsg(`预览失败：${e.message}`)
        } finally {
          setPreviewing(false)
        }
      }, [settings, inAppDraft])

      /**
       * 「试听」：让页面响一声。
       *
       * 和闪动预览同一个道理——用户站在设置页上，需要先听到才知道
       * 该不该开。它不看开关状态，也不落盘。
       *
       * 回复里区分「发了但没响」：浏览器没解锁音频时 viewers > 0 但页面
       * 不会出声，那种情况必须告诉用户点一下页面，而不是说「已播放」。
       */
      /**
       * 「点个 star」：让 Host 用本机 GitHub 凭据点星，然后打开仓库页。
       *
       * 顺序是有意的：先点星、再开页面。反过来的话新标签页会抢走焦点，
       * 用户看不到「已点过 / 已点上 / 失败」这些回执。
       *
       * 无论点星成功与否都打开页面——用户至少还能自己点那个 Star 按钮，
       * 所以这一步不该被前面的失败拦住。
       */
      const runStar = useCallback(async () => {
        setStarring(true)
        setStarMsg('')
        try {
          const data = await callApi('/star', { method: 'POST' })
          if (data?.already) setStarMsg('这个仓库你之前已经点过了，谢谢！')
          else if (data?.ok) setStarMsg(`已用「${data.source ?? '本机凭据'}」点星，谢谢！`)
          else setStarMsg(data?.detail ?? '点星失败')
        } catch (e) {
          setStarMsg(`点星失败：${e.message}`)
        } finally {
          setStarring(false)
          // 打开仓库页：即使点星失败，用户也能自己点。
          try {
            window.open('https://github.com/pinb9668/dsh-llm-gateway', '_blank', 'noopener')
          } catch {
            /* 弹窗被拦截就算了，回执里已经有结论 */
          }
        }
      }, [])

      const runSoundTest = useCallback(async () => {
        setSoundTesting(true)
        setSoundMsg('')
        try {
          const data = await callApi('/sound', {
            method: 'POST',
            body: JSON.stringify({ sound: { volume: settings?.sound?.volume ?? 0.5 } }),
          })
          if (!data?.viewers) {
            setSoundMsg('没有页面连着提示流（刷新页面后再试）')
          } else {
            // 真正是否出声由页面决定：这里如实说「已发送」，并提示解锁条件。
            setSoundMsg('已发送提示音；没听到的话先点一下页面（浏览器要一次交互才能出声）')
          }
        } catch (e) {
          setSoundMsg(`试听失败：${e.message}`)
        } finally {
          setSoundTesting(false)
        }
      }, [settings])

      if (error !== '') {
        // 只给一行红字等于死局：用户唯一能做的是关掉面板再打开。
        return h(
          'div',
          { className: 'lg-card' },
          h('p', { className: 'lg-title' }, '网关与通知'),
          h('p', { className: 'lg-status lg-bad', role: 'alert' }, error),
          h(
            'button',
            { className: 'lg-btn-ghost', onClick: () => { setError(''); void load() } },
            '重试',
          ),
        )
      }

      if (settings === null) {
        return h(
          'div',
          { className: 'lg-card' },
          h('p', { className: 'lg-title' }, '网关与通知'),
          h('p', { className: 'lg-sub' }, '读取配置中…'),
        )
      }

      const channels = settings.channels ?? {}
      const wecom = channels.wecom ?? {}
      const feishu = channels.feishu ?? {}
      const dingtalk = channels.dingtalk ?? {}
      const wechat = channels.wechat ?? {}
      const telegram = channels.telegram ?? {}
      const slack = channels.slack ?? {}
      const discord = channels.discord ?? {}
      const qq = channels.qq ?? {}
      const email = channels.email ?? {}

      const readyCount = [
        wecom.enabled && wecom.webhook,
        feishu.enabled && feishu.webhook,
        dingtalk.enabled && dingtalk.webhook,
        wechat.enabled && (wechat.serverchanSendKey || wechat.wxpusherAppToken),
        telegram.enabled && telegram.botToken && telegram.chatId,
        slack.enabled && (slack.webhook || (slack.botToken && slack.channel)),
        discord.enabled && discord.webhook,
        qq.enabled && qq.appId && qq.appSecret && (qq.openid || qq.groupOpenid),
        email.enabled && email.host && email.user && email.pass && email.to,
      ].filter(Boolean).length

      const inApp = settings.inApp ?? {}
      const inAppEnabled = inApp.enabled === true
      const inAppFlashes = inApp.flashes ?? LIMITS.flashes.fallback
      const inAppSeconds = inApp.durationSeconds ?? LIMITS.seconds.fallback
      const inAppPeriod = Math.max(16, Math.round((inAppSeconds * 1000) / inAppFlashes))
      const sources = settings.sources ?? {}
      const settleSeconds = settings.gateway?.settleSeconds ?? LIMITS.settle.fallback
      /**
       * 总开关的状态必须贯穿整页。
       *
       * Host 侧在 `enabled === false` 时什么都不发（闪动也不闪），但页面
       * 上仍会写着「2 / 2 已开」「已开启」——那是反方向的「开了却不响」，
       * 比「关了还在响」更难查，因为所有开关看起来都对。
       */
      const globalOff = settings.enabled === false

      /* 网关状态条：一行只读事实。绿=监听中，红=真的失败，灰=还没读到。 */
      const listening = status !== null && status.listening !== false
      const dotClass = status === null ? 'idle' : (listening ? 'on' : 'off')
      const statusBar = h(
        'div',
        { className: 'lg-statusbar', style: { marginBottom: 12 } },
        h('span', { className: `lg-dot ${dotClass}` }),
        h(
          'span',
          null,
          status === null
            ? '网关状态未知'
            : `${listening ? '监听中' : '未监听'} ${status.host}:${status.port}`
              + ` · ${status.models ?? 0} 个模型`
              + ` · ${status.auth ? '需 Bearer 认证' : '免认证（仅回环）'}`,
        ),
      )

      /**
       * 「通知会发两次」的警示条。
       *
       * 一句话说清三件事：还有谁在发、后果、推荐怎么办。之前写成两段解释
       * （含「各闪一次」和逐项操作指引），读起来像故障说明书；这件事实质上
       * 只是一个建议，所以压成一行黄字，靠左侧竖条保住视觉重量。
       *
       * 只在 DSH 会话那条触发源开着时出现——关掉它，这条建议就不再适用，
       * 整条消失，用户能立刻确认自己解决了。
       */
      const duplicateWarning = sources.session !== false
        ? h(
            'div',
            { className: 'lg-warnbar' },
            '如果还安装了 task-notify 插件，通知会发两次，推荐关闭 task-notify 插件中的通知',
          )
        : null

      /**
       * 触发源：网关请求 + DSH 会话。
       *
       * 两个勾选框必须有各自的说明，否则「为什么我关了通知还在响」会成为
       * 最常见的问题——另一个来源还开着。
       */
      const sourcesBlock = h(
        'div',
        { className: 'lg-block' },
        h(
          'div',
          { className: 'lg-head' },
          h('span', { className: 'lg-name' }, '触发源'),
          // 说明并进标题行：它解释的是「这两个勾选彼此独立」，属于标题的
          // 一部分；单独占一行会把卡片撑高，还让下面的警示条看起来像
          // 这句话的补充。窄侧栏放不下时整行折行，交给 flex-wrap。
          h('span', { className: 'lg-head-hint' }, '两条链路互相独立，共用下面的渠道配置。'),
          h(
            'span',
            { className: `lg-badge${globalOff ? '' : ' on'}` },
            globalOff
              ? '总开关已关'
              : `${(sources.gateway !== false) + (sources.session !== false)} / 2 已开`,
          ),
        ),
        duplicateWarning,
        h(
          'div',
          { className: 'lg-sources' },
          h(
            'div',
            { className: 'lg-source' },
            h(Toggle, {
              label: '网关请求结束',
              checked: sources.gateway !== false,
              disabled: saving,
              onChange: value => setPath(['sources', 'gateway'], value),
            }),
            h(
              'p',
              { className: 'lg-hint', style: { margin: '2px 0 0 22px' } },
              '外部客户端（Codex / SDK / 脚本）打完任务时触发。',
            ),
          ),
          h(
            'div',
            { className: 'lg-source' },
            h(Toggle, {
              label: 'DSH 会话回合结束',
              checked: sources.session !== false,
              disabled: saving,
              onChange: value => setPath(['sources', 'session'], value),
            }),
            h(
              'p',
              { className: 'lg-hint', style: { margin: '2px 0 0 22px' } },
              '本机 agent 的回合结束时触发（含界面闪动）。',
            ),
          ),
        ),
        /**
         * 通知哪些结局（reasons）。
         *
         * Host 侧一直有这个字段、也一直按它过滤（默认只报 completed /
         * error / blocked），但页面里一个勾选框都没有。于是「我明明开着，
         * 被打断的那个任务却没收到通知」完全无从下手——用户不会想到去翻
         * YAML 才知道 `aborted` 默认不在名单里。
         */
        h(
          'div',
          { style: { marginTop: 12 } },
          h('span', { className: 'lg-label', style: { display: 'block', marginBottom: 4, fontSize: 12, opacity: 0.72 } }, '通知这些结局'),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 18px' } },
            ...REASON_LABELS.map(([key, label]) =>
              h(Toggle, {
                key,
                label,
                checked: Array.isArray(settings.reasons) && settings.reasons.includes(key),
                disabled: saving,
                onChange: value => {
                  const current = Array.isArray(settings.reasons) ? settings.reasons : []
                  const next = value
                    ? [...current.filter(k => k !== key), key]
                    : current.filter(k => k !== key)
                  // 一个都不留会让插件永远不通知，又不报错——比报错更难查。
                  // Host 侧空数组会回落成默认值，这里也挡住，并给出提示。
                  if (next.length === 0) {
                    setSaveMsg({ kind: 'bad', text: '至少要保留一个结局，否则永远不会通知。' })
                    return
                  }
                  setPath(['reasons'], next)
                },
              }),
            ),
          ),
        ),
        // 静默窗口：只影响网关那条链路。
        // 这行只有一个数字框加一句说明，用 6px 的小间距；18px 是给
        // 「次数 / 时长 / 颜色」三列并排准备的，用在这里会把说明推远。
        h(
          'div',
          { className: 'lg-controls', style: { marginTop: 12, gap: '8px 6px' } },
          h(NumberField, {
            label: '网关静默窗口',
            value: settleSeconds,
            min: LIMITS.settle.min,
            max: LIMITS.settle.max,
            unitText: '秒',
            // 这一格最长的值是三位数（300），44px 足够；收窄是为了把
            // 右边那句说明留在同一行。默认 56px 是给「次数 / 时长」那种
            // 三列并排留的余量，用在这里只会把说明挤下去。
            width: '44px',
            disabled: saving || sources.gateway === false,
            onCommit: value => setPath(['gateway', 'settleSeconds'], value),
          }),
          h(
            'span',
            { className: 'lg-inline-hint' },
            settleSeconds === 0
              ? '每个请求都通知'
              : `安静 ${settleSeconds} 秒算任务结束，整段压成一条（不影响会话通知）`,
          ),
        ),
      )

      /**
       * DSH 内部通知那块卡片，压到最小高度：标题 + 一句说明 + 勾选/预览 +
       * 三项并排 + 一行换算说明。换算说明只留最短的一句，不占额外段落。
       */
      const inAppBlock = h(
        'div',
        { className: 'lg-block' },
        h(
          'div',
          { className: 'lg-head', style: { marginBottom: 0 } },
          h('span', { className: 'lg-name' }, 'DSH 内部通知'),
          h(
            'span',
            { className: `lg-badge${inAppEnabled && !globalOff ? ' on' : ''}` },
            inAppEnabled
              ? (globalOff ? '已配置，但总开关关闭' : '已开启')
              : '未开启',
          ),
        ),
        h(
          'p',
          { className: 'lg-hint', style: { margin: '2px 0 8px' } },
          // 「两个触发源都开着会各闪一次」不再写在这里：那句话已经由上面的
          // 黄色警示条统一承担，重复解释只会让用户以为有两件不同的事。
          '网关请求或回合结束时整个程序背景闪动，与群机器人独立、无需 Webhook。',
        ),
        h(
          'div',
          { className: 'lg-row-split', style: { marginBottom: 10 } },
          h(Toggle, {
            label: '启用 DSH 内部通知',
            checked: inAppEnabled,
            disabled: saving,
            onChange: value => setPath(['inApp', 'enabled'], value),
          }),
          h(
            'div',
            { style: { display: 'flex', gap: 8, flex: 'none' } },
            h(
              'button',
              { className: 'lg-btn-ghost', onClick: runPreview, disabled: previewing },
              previewing ? '闪动中…' : '闪一下试试',
            ),
            h(
              'button',
              { className: 'lg-btn-ghost', onClick: runSoundTest, disabled: soundTesting },
              soundTesting ? '播放中…' : '试听声音',
            ),
          ),
        ),
        soundMsg !== '' && h('p', { className: 'lg-hint', style: { margin: '0 0 8px' } }, soundMsg),
        h(
          'div',
          { className: 'lg-controls' },
          h(NumberField, {
            label: '次数',
            value: inAppFlashes,
            min: LIMITS.flashes.min,
            max: LIMITS.flashes.max,
            unitText: '次',
            disabled: saving,
            onDraft: text => setInAppDraft(d => ({ ...d, flashes: Number(text) })),
            onCommit: value => {
              setInAppDraft(d => ({ ...d, flashes: value }))
              setPath(['inApp', 'flashes'], value)
            },
          }),
          h(NumberField, {
            label: '时长',
            value: inAppSeconds,
            min: LIMITS.seconds.min,
            max: LIMITS.seconds.max,
            unitText: '秒',
            disabled: saving,
            onDraft: text => setInAppDraft(d => ({ ...d, durationSeconds: Number(text) })),
            onCommit: value => {
              setInAppDraft(d => ({ ...d, durationSeconds: value }))
              setPath(['inApp', 'durationSeconds'], value)
            },
          }),
          h(ColorField, {
            value: normalizeColor(inApp.color),
            disabled: saving,
            onDraft: text => setInAppDraft(d => ({ ...d, color: normalizeColor(text) })),
            onCommit: value => {
              setInAppDraft(d => ({ ...d, color: value }))
              setPath(['inApp', 'color'], value)
            },
          }),
        ),
        h(
          'p',
          { className: 'lg-hint', style: { margin: '6px 0 0' } },
          previewMsg !== ''
            ? previewMsg
            : `${inAppSeconds} 秒内 ${inAppFlashes} 次，每次约 ${inAppPeriod} 毫秒`,
        ),
      )

      /**
       * 渠道卡片。
       *
       * 徽标是三态而不是两态：`已勾选启用但没填 Webhook` 曾经显示成
       * 「未启用」，而紧下方同一个勾选框明明是勾上的——自相矛盾。随后点
       * 「发送测试」拿回空列表（Host 的 readyChannels 会过滤掉它），界面
       * 说「没有已启用的渠道」，用户刚启用的东西凭空消失，这是首跑流程里
       * 真正会让人放弃的地方。
       */
      const channelBlock = (name, kind, cfg, ready, hint, fields) => {
        const on = cfg.enabled === true
        const badge = ready
          ? { text: '已就绪', cls: ' on' }
          : on
            ? { text: '缺少 Webhook', cls: '' }
            : { text: '未启用', cls: '' }
        return h(
          'div',
          { className: 'lg-block' },
          h(
            'div',
            { className: 'lg-head' },
            h('span', { className: 'lg-name' }, name),
            h('span', { className: `lg-badge${badge.cls}` }, badge.text),
          ),
          h('p', { className: 'lg-hint' }, hint),
          h(Toggle, {
            label: `启用${name}`,
            checked: on,
            disabled: saving,
            onChange: value => setPath(['channels', kind, 'enabled'], value),
          }),
          // 勾了却没填地址：说清楚「勾选已生效，只差这一步」，
          // 而不是让用户对着一个矛盾的徽标猜。
          on && !ready && h(
            'p',
            { className: 'lg-hint', style: { color: 'var(--dsw-alias-state-warn-primary, #c9821a)' } },
            kind === 'wechat'
              ? '还差凭据：Server酱 SendKey 或 WxPusher appToken 填一个才会发送。'
              : '还差 Webhook 地址：填好后才会发送。',
          ),
          ...fields.map(([key, label, placeholder]) =>
            h(Field, {
              key,
              label,
              value: cfg[key] ?? '',
              placeholder,
              disabled: saving,
              onCommit: value => setPath(['channels', kind, key], value),
            }),
          ),
        )
      }

      return h(
        'div',
        { className: globalOff ? 'lg-card off' : 'lg-card' },
        h(
          'div',
          { className: 'lg-header' },
          // 标题行：左边标题，右边「点个 star吧」。
          h(
            'div',
            { style: { display: 'flex', alignItems: 'flex-start', gap: 12 } },
            h('p', { className: 'lg-title', style: { flex: '1 1 auto', minWidth: 0, margin: 0 } }, '网关与通知'),
            h(
              'button',
              {
                className: 'lg-btn-star',
                onClick: runStar,
                disabled: starring,
                title: '用本机 GitHub 凭据给这个仓库点星，然后打开仓库页',
              },
              starring ? '★ 处理中…' : '★ 点个 star 吧',
            ),
          ),
          h(
            'p',
            { className: 'lg-sub' },
            '把 DSH 里已注册的模型用本机 OpenAI 兼容端点暴露给 Codex 等客户端。'
              + '下面配置任务结束后的通知：外部客户端通过网关跑完任务，以及本机 DSH 会话回合结束。',
            globalOff
              ? ' 总开关已关：以下设置暂不生效。'
              : (readyCount > 0 ? ` 当前 ${readyCount} 个渠道就绪。` : ' 当前没有可用渠道。'),
          ),
        ),

        starMsg !== '' && h(
          'p',
          { className: 'lg-hint', style: { margin: '0 0 8px' }, role: 'status' },
          starMsg,
        ),

        statusBar,

        // ── 顶栏：总开关 + 子代理 + 发送测试 ──────────────────────
        h(
          'div',
          { className: 'lg-toolbar' },
          h(Toggle, {
            label: '启用通知',
            checked: settings.enabled !== false,
            disabled: saving,
            onChange: value => setPath(['enabled'], value),
          }),
          // 「子代理会话也通知」换成「开启声音通知」：前者默认关、几乎没人会开，
          // 而「任务结束了给我响一声」是更常见的诉求。
          h(Toggle, {
            label: '开启声音通知',
            title: '任务结束时响一声提示音。默认关——声音比视觉打扰强得多，需要时再开',
            checked: settings.sound?.enabled === true,
            disabled: saving,
            onChange: value => setPath(['sound', 'enabled'], value),
          }),
          h(Toggle, {
            label: '显示技能',
            title: '取自 skill 工具自己声明的名称，准确；没用技能时不显示',
            checked: settings.showSkills !== false,
            disabled: saving,
            onChange: value => setPath(['showSkills'], value),
          }),
          h(Toggle, {
            label: '显示插件',
            // 这是全插件唯一靠推断的字段，必须在这里讲清楚，不能让人以为
            // 它是 DSH 报出来的事实。
            title: '默认关。DSH 的工具注册不记录归属插件，这里按工具名约定反推，插件改版换了工具名可能漏报或报错',
            checked: settings.showPlugins === true,
            disabled: saving,
            onChange: value => setPath(['showPlugins'], value),
          }),
          h(
            'button',
            { className: 'lg-btn', onClick: runTest, disabled: testing },
            testing ? '发送中…' : '测试通知',
          ),
        ),

        sourcesBlock,
        inAppBlock,

        // 顺序按实际使用频率排：飞书、钉钉在前，企业微信与微信在后。
        channelBlock(
          '飞书',
          'feishu',
          feishu,
          Boolean(feishu.enabled && feishu.webhook),
          '群 → 设置 → 群机器人 → 添加 → 自定义机器人 → 复制 Webhook；开了签名校验就把密钥填上。',
          [
            ['webhook', 'Webhook 地址', 'https://open.feishu.cn/open-apis/bot/v2/hook/...'],
            ['secret', '签名密钥（可选）', '未开启签名校验则留空'],
          ],
        ),
        channelBlock(
          '钉钉',
          'dingtalk',
          dingtalk,
          Boolean(dingtalk.enabled && dingtalk.webhook),
          '群 → 智能群助手 → 添加机器人 → 自定义 → 复制 Webhook。'
            + '若安全设置选了「加签」，把密钥一并填上；选了「自定义关键词」则不用。',
          [
            ['webhook', 'Webhook 地址', 'https://oapi.dingtalk.com/robot/send?access_token=...'],
            ['secret', '加签密钥（选了加签才填）', 'SEC...'],
          ],
        ),
        channelBlock(
          '企业微信（实验功能）',
          'wecom',
          wecom,
          Boolean(wecom.enabled && wecom.webhook),
          '群 → 群机器人 → 添加机器人 → 创建 → 复制 Webhook 地址。',
          [['webhook', 'Webhook 地址', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...']],
        ),
        channelBlock(
          '微信（实验功能）',
          'wechat',
          wechat,
          Boolean(wechat.enabled && (wechat.serverchanSendKey || wechat.wxpusherAppToken)),
          '微信不开放第三方直接推送到个人号，需经服务号中转。个人主体无法自建服务号，所以用服务商通道：Server酱或 WxPusher。',
          [
            ['serverchanSendKey', 'Server酱 SendKey', 'SCT... 或 sctp...'],
            ['wxpusherAppToken', '或 WxPusher appToken', 'AT_...'],
          ],
        ),

        channelBlock(
          'Telegram（实验功能）',
          'telegram',
          telegram,
          Boolean(telegram.enabled && telegram.botToken && telegram.chatId),
          '找 @BotFather 建机器人拿 token；chatId 可以是你的用户 id 或群 id（负数）。',
          [
            ['botToken', 'Bot Token', '123456:ABC-DEF...'],
            ['chatId', 'Chat ID', '你的用户 id 或 -1001234567890'],
          ],
        ),
        channelBlock(
          'Slack（实验功能）',
          'slack',
          slack,
          Boolean(slack.enabled && (slack.webhook || (slack.botToken && slack.channel))),
          '两种方式二选一：Incoming Webhook 最简单；或填 Bot Token + Channel（如 C0123456789）。',
          [
            ['webhook', 'Incoming Webhook（方式一）', 'https://hooks.slack.com/services/...'],
            ['botToken', 'Bot Token（方式二）', 'xoxb-...'],
            ['channel', 'Channel id（配方式二）', 'C0123456789'],
          ],
        ),
        channelBlock(
          'Discord（实验功能）',
          'discord',
          discord,
          Boolean(discord.enabled && discord.webhook),
          '频道设置 → 整合 → Webhook → 新建 → 复制 URL。通知不会触发 @ 提醒。',
          [['webhook', 'Webhook 地址', 'https://discord.com/api/webhooks/...']],
        ),
        channelBlock(
          'QQ 机器人（实验功能）',
          'qq',
          qq,
          Boolean(qq.enabled && qq.appId && qq.appSecret && (qq.openid || qq.groupOpenid)),
          '需在 QQ 开放平台注册机器人。目标二选一：单聊填 openid，群聊填 groupOpenid。',
          [
            ['appId', 'AppID', '102xxxxxx'],
            ['appSecret', 'AppSecret', '机器人密钥'],
            ['openid', 'openid（单聊）', '留空则用群聊'],
            ['groupOpenid', 'groupOpenid（群聊）', '群会话 id'],
          ],
        ),
        channelBlock(
          '邮件（SMTP）（实验功能）',
          'email',
          email,
          Boolean(email.enabled && email.host && email.user && email.pass && email.to),
          '发件服务器 + 应用专用密码（多数邮箱需先在设置里开「SMTP 服务」并生成授权码，不要用登录密码）。',
          [
            ['host', 'SMTP 服务器', 'smtp.qq.com'],
            ['user', '发件账号', 'you@example.com'],
            ['pass', '授权码 / 密码', '应用专用密码'],
            ['to', '收件地址', 'you@example.com'],
          ],
        ),

        saveMsg.text !== '' && h(
          'div',
          {
            className: `lg-status lg-${saveMsg.kind}`,
            role: 'status',
            'aria-live': saveMsg.kind === 'bad' ? 'assertive' : 'polite',
          },
          saveMsg.text,
        ),
        testMsg !== '' && h(
          'div',
          {
            className: `lg-status ${testMsg.includes('成功') ? 'lg-ok' : 'lg-bad'}`,
            role: 'status',
            'aria-live': 'polite',
          },
          testMsg,
        ),
      )
    }

    /* ---------------------------- 插件体 ---------------------------- */

    const inject = ['slots', 'locale']

    /**
     * 闪动状态存在工厂作用域里，而不是某个组件的 state。
     *
     * 原因很直接：闪动必须能在用户**没打开设置页**的时候发生。订阅一旦绑在
     * 设置页组件上，关掉设置面板就等于关掉了通知——而「人不在看设置页」
     * 恰恰是这个功能最常见的使用场景。
     */
    const flashStore = createFlashStore()

    /** 上一次同步给 Host 的语言，避免重复写盘。 */
    let lastSyncedLang = null

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'llm-gateway: dictionaries')

      /**
       * 把当前界面语言同步给 Host。
       *
       * 通知正文由 Host 侧渲染，而语言偏好只存在浏览器侧——Host 的
       * `settings` 服务里没有这一项。所以只能由这里把语言写进配置。
       *
       * 两个细节：
       *   · 只写 `zh` / `en` 这两种我们真正翻译过的语言，其它一律写 `en`
       *     （与 DSH 自己的 fallback 链一致），不让配置文件里出现我们
       *     无法渲染的语言值；
       *   · 只在**值真的变了**时才写。语言切换是低频事件，但订阅会在每次
       *     dictionary 注册时也触发，不加这层判断就会反复写盘。
       */
      ctx.effect(() => {
        const sync = (locale) => {
          const active = typeof locale === 'string' ? locale : locale?.active
          const lang = normalizeLang(active)
          if (lastSyncedLang === lang) return
          lastSyncedLang = lang
          // fire-and-forget：语言同步失败不该影响任何界面功能。
          void callApi('/settings', {
            method: 'POST',
            body: JSON.stringify({ path: ['lang'], value: lang }),
          }).catch(() => {})
        }
        try {
          sync(ctx.locale.getLocale())
        } catch {
          /* 拿不到就等下一次变化 */
        }
        const unsubscribe = ctx.locale.subscribe?.(() => {
          try {
            sync(ctx.locale.getLocale())
          } catch {
            /* 忽略 */
          }
        })
        return () => {
          try { unsubscribe?.() } catch { /* 已注销 */ }
        }
      }, 'llm-gateway: locale sync')

      // 事件流只开一条，跟着插件的生命周期开合。声音与闪动共用它，
      // 但各自处理自己的事件名。
      ctx.effect(
        () => subscribeFlashStream(flashStore, payload => {
          // 音量随事件下发：设置页一关，服务端就不再发这个事件，
          // 已打开的页面自然安静，不用等刷新。
          playChime(payload?.volume)
        }),
        'llm-gateway: flash stream',
      )

      // 浏览器要求音频由用户手势解锁：挂在第一次点击或按键上。
      ctx.effect(() => unlockAudioOnGesture(), 'llm-gateway: audio unlock')

      // settings.section 是设置页里的一个分区；id 决定它的命名空间。
      // order 37 紧跟在 task-notify(36) 之后：两者都是「通知」类设置，
      // 排在一起用户不用来回翻。
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          { name: 'settings.section', id: 'llm-gateway', order: 37, label: () => t('nav'), locale: NS },
          () => h(SettingsPage),
        ),
      )

      // shell.overlay 是框架级浮层：盖在所有列之上、在滚动容器之外，
      // 默认不吃鼠标事件。这正是「全屏闪一下但不挡操作」需要的座位。
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: 'llm-gateway.flash', order: 91 },
          () => h(FlashVeil, { store: flashStore }),
        ),
      )
    }

    exports.inject = inject
    exports.apply = apply
    exports.name = 'llm-gateway'
    return module.exports
  },
})
