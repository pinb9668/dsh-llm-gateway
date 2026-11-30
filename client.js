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

    /**
     * 设置侧栏的插件图标（128×128 PNG，内联成 data URL）。
     *
     * DSH 的图标元数据（`meta.icon`）只由**插件管理器**读取并渲染；设置页
     * 侧栏走的是另一个 slot —— `settings.section.icon`，它不读 Host 的
     * meta，需要插件自己注册一个组件。
     *
     * 所以这里把图标内联进 client.js：客户端拿不到 Host 侧的 `meta.icon`
     * （那是另一个进程算出来的 base64），要在这里自己带一份。
     * 3.6 KB 的 base64 换来侧栏里能被一眼认出来，值得。
     */
    const NAV_ICON = 'data:image/png;base64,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'


    const DICT = {
      // 导航名必须同时覆盖「网关」和「通知」：侧栏里紧挨着还有
      // dsh-task-notify 的「任务完成通知」，只写「DSH 大模型网关」的话，
      // 用户想「不再收到通知」时只会点那一页，在这里永远找不到开关。
      zh: {
        nav: '网关通知',
        title: '网关与通知',
        loading: '读取配置中…',
        retry: '重试',
        loadFailed: '读取配置失败：{message}',

        // 网关状态条
        statusUnknown: '网关状态未知',
        listening: '监听中',
        notListening: '未监听',
        needsAuth: '需 Bearer 认证',
        noAuth: '免认证（仅回环）',
        modelsCount: '{count} 个模型',

        // 副标题
        subtitleGateway: '把 DSH 里已注册的模型用本机 OpenAI 兼容端点暴露给 Codex 等客户端。',
        subtitleNotify: '下面配置任务结束后的通知：外部客户端通过网关跑完任务，以及本机 DSH 会话回合结束。',
        globalOffHint: ' 总开关已关：以下设置暂不生效。',
        noChannelHint: ' 当前没有可用渠道。',
        readyCountHint: ' 当前 {count} 个渠道就绪。',

        // 顶栏
        enableNotify: '启用通知',
        enableSound: '开启声音通知',
        enableSoundTip: '任务结束时响一声提示音。默认关——声音比视觉打扰强得多，需要时再开',
        showSkills: '显示技能',
        showSkillsTip: '取自 skill 工具自己声明的名称，准确；没用技能时不显示',
        showPlugins: '显示插件',
        showPluginsTip: '默认关。DSH 的工具注册不记录归属插件，这里按工具名约定反推，插件改版换了工具名可能漏报或报错',
        sending: '发送中…',
        sendTest: '测试通知',

        // Star 按钮
        star: '★ 点个 star 吧',
        starring: '★ 处理中…',
        starTip: '用本机 GitHub 凭据给这个仓库点星，然后打开仓库页',
        starAlready: '这个仓库你之前已经点过了，谢谢！',
        starDone: '已用「{source}」点星，谢谢！',
        starSourceLocal: '本机凭据',
        starFailed: '点星失败',

        // 触发源
        sources: '触发源',
        sourcesHint: '两条链路互相独立，共用下面的渠道配置。',
        sourcesAllOn: '2 / 2 已开',
        sourcesOff: '总开关已关',
        dupWarning: '如果还安装了 task-notify 插件，通知会发两次，推荐关闭 task-notify 插件中的通知',
        gatewayRequest: '网关请求结束',
        gatewayRequestHint: '外部客户端（Codex / SDK / 脚本）打完任务时触发。',
        sessionTurn: 'DSH 会话回合结束',
        sessionTurnHint: '本机 agent 的回合结束时触发（含界面闪动）。',
        reasons: '通知这些结局',
        reasonsBadge: '{selected} / {total} 已选',
        reasonsHint: '默认只报完成、失败、被阻塞。至少保留一项，否则永远不会通知。',
        reasonsKeepOne: '至少要保留一个结局，否则永远不会通知。',
        settleLabel: '网关静默窗口',
        settleEvery: '每个请求都通知',
        settleHint: '安静 {seconds} 秒算任务结束，整段压成一条（不影响会话通知）',

        // 结局名
        reasonCompleted: '完成',
        reasonError: '失败',
        reasonBlocked: '被阻塞',
        reasonMaxTokens: '超长截断',
        reasonAborted: '被中止',
        unitSeconds: '秒',
        unitTimes: '次',

        // 内部通知
        inAppName: 'DSH 内部通知',
        inAppOn: '已开启',
        inAppOff: '未开启',
        inAppConfiguredOff: '已配置，但总开关关闭',
        inAppHint: '网关请求或回合结束时整个程序背景闪动，与群机器人独立、无需 Webhook。',
        inAppEnable: '启用 DSH 内部通知',
        flashing: '闪动中…',
        tryFlash: '闪一下试试',
        playing: '播放中…',
        trySound: '试听声音',
        flashesLabel: '次数',
        secondsLabel: '时长',
        colorLabel: '颜色',
        colorPicker: '点开取色器',
        colorAria: '闪动颜色',
        colorCodeAria: '闪动颜色色值',
        flashSummary: '{seconds} 秒内 {flashes} 次，每次约 {period} 毫秒',
        flashSent: '已发送，看屏幕',
        soundTestFailed: '试听失败：{message}',
        unknownReason: '未知原因',
        soundSent: '已发送提示音；没听到的话先点一下页面（浏览器要一次交互才能出声）',
        noViewer: '没有页面连着通知流（刷新页面后再试）',

        // 通道卡片
        ready: '已就绪',
        missingWebhook: '缺少 Webhook',
        notEnabled: '未启用',
        enableChannel: '启用{name}',
        needWechatCred: '还差凭据：Server酱 SendKey 或 WxPusher appToken 填一个才会发送。',
        needWebhook: '还差 Webhook 地址：填好后才会发送。',
        testing: '发送中…',
        noChannelToSend: '没有可发送的渠道：上面至少勾选一个渠道并填好 Webhook / SendKey。',
        testAllOk: '{count} 个渠道均发送成功',
        testFailedItem: '{channel}：{detail}',
        testFailed: '测试失败：{message}',

        saving: '保存中…',
        saveOk: '已保存，立即生效（网关不重启）',
        savePartial: '已生效，但写入文件失败：{error}（重开 DSH 后会丢失）',
        saveFailed: '保存失败：{message}',

        // 实验标签
        expSuffix: '（实验功能）',

        // 渠道名
        chFeishu: '飞书',
        chDingtalk: '钉钉',
        chWecom: '企业微信',
        chWechat: '微信',
        chTelegram: 'Telegram',
        chSlack: 'Slack',
        chDiscord: 'Discord',
        chQq: 'QQ 机器人',
        chEmail: '邮件（SMTP）',

        // 渠道说明
        hintFeishu: '群 → 设置 → 群机器人 → 添加 → 自定义机器人 → 复制 Webhook；开了签名校验就把密钥填上。',
        hintDingtalk: '群 → 智能群助手 → 添加机器人 → 自定义 → 复制 Webhook。若安全设置选了「加签」，把密钥一并填上；选了「自定义关键词」则不用。',
        hintWecom: '群 → 群机器人 → 添加机器人 → 创建 → 复制 Webhook 地址。',
        hintWechat: '微信不开放第三方直接推送到个人号，需经服务号中转。个人主体无法自建服务号，所以用服务商通道：Server酱或 WxPusher。',
        hintTelegram: '找 @BotFather 建机器人拿 token；chatId 可以是你的用户 id 或群 id（负数）。',
        hintSlack: '两种方式二选一：Incoming Webhook 最简单；或填 Bot Token + Channel（如 C0123456789）。',
        hintDiscord: '频道设置 → 整合 → Webhook → 新建 → 复制 URL。通知不会触发 @ 提醒。',
        hintQq: '需在 QQ 开放平台注册机器人。目标二选一：单聊填 openid，群聊填 groupOpenid。',
        hintEmail: '发件服务器 + 应用专用密码（多数邮箱需先在设置里开「SMTP 服务」并生成授权码，不要用登录密码）。',

        // 字段标签
        fWebhook: 'Webhook 地址',
        fSecret: '签名密钥（可选）',
        fSecretEmpty: '未开启签名校验则留空',
        fSignSecret: '加签密钥（选了加签才填）',
        fServerchan: 'Server酱 SendKey',
        fWxpusher: '或 WxPusher appToken',
        fBotToken: 'Bot Token',
        fChatId: 'Chat ID',
        fSlackWebhook: 'Incoming Webhook（方式一）',
        fSlackToken: 'Bot Token（方式二）',
        fChannelId: 'Channel id（配方式二）',
        fAppId: 'AppID',
        fAppSecret: 'AppSecret',
        fOpenid: 'openid（单聊）',
        fGroupOpenid: 'groupOpenid（群聊）',
        fSmtpHost: 'SMTP 服务器',
        fSmtpUser: '发件账号',
        fSmtpPass: '授权码 / 密码',
        fSmtpTo: '收件地址',

        // 占位符
        phWebhookFeishu: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
        phWebhookDingtalk: 'https://oapi.dingtalk.com/robot/send?access_token=...',
        phWebhookWecom: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
        phServerchan: 'SCT... 或 sctp...',
        phWxpusher: 'AT_...',
        phBotToken: '123456:ABC-DEF...',
        phChatId: '你的用户 id 或 -1001234567890',
        phSlackWebhook: 'https://hooks.slack.com/services/...',
        phSlackToken: 'xoxb-...',
        phChannelId: 'C0123456789',
        phAppId: '102xxxxxx',
        phAppSecret: '机器人密钥',
        phOpenid: '留空则用群聊',
        phGroupOpenid: '群会话 id',
        phSmtpHost: 'smtp.qq.com',
        phEmail: 'you@example.com',
        phSmtpPass: '应用专用密码',
      },
      en: {
        nav: 'GatewayNotify',
        title: 'Gateway & notifications',
        loading: 'Loading configuration…',
        retry: 'Retry',
        loadFailed: 'Could not read configuration: {message}',

        statusUnknown: 'Gateway status unknown',
        listening: 'Listening',
        notListening: 'Not listening',
        needsAuth: 'Bearer auth required',
        noAuth: 'no auth (loopback only)',
        modelsCount: '{count} models',

        subtitleGateway: 'Exposes every model registered in DSH through a local OpenAI-compatible endpoint for Codex and other clients.',
        subtitleNotify: 'The notifications below fire when a task ends: an external client finishing through the gateway, or a local DSH session turn ending.',
        globalOffHint: ' Master switch is off: the settings below are inactive.',
        noChannelHint: ' No channel is ready.',
        readyCountHint: ' {count} channels ready.',

        enableNotify: 'Enable notifications',
        enableSound: 'Play a sound',
        enableSoundTip: 'Plays a chime when a task ends. Off by default — sound is far more intrusive than a visual cue.',
        showSkills: 'Show skills',
        showSkillsTip: 'Taken from the name each skill call declares, so it is accurate; hidden when no skill was used',
        showPlugins: 'Show plugins',
        showPluginsTip: 'Off by default. DSH does not record which plugin registered a tool, so this is inferred from tool names; a plugin rename can miss or misreport',
        sending: 'Sending…',
        sendTest: 'Test notification',

        star: '★ Star this repo',
        starring: '★ Working…',
        starTip: 'Star this repository using this machine’s GitHub credentials, then open the repo page',
        starAlready: 'You already starred this repository — thank you!',
        starDone: 'Starred using “{source}” — thank you!',
        starSourceLocal: 'local credentials',
        starFailed: 'Could not star',

        sources: 'Trigger sources',
        sourcesHint: 'The two paths are independent and share the channels below.',
        sourcesAllOn: '2 / 2 on',
        sourcesOff: 'Master switch off',
        dupWarning: 'If the task-notify plugin is also installed, every notification is sent twice; turning off notifications in task-notify is recommended',
        gatewayRequest: 'Gateway request ended',
        gatewayRequestHint: 'Fires when an external client (Codex / SDK / script) finishes a task.',
        sessionTurn: 'DSH session turn ended',
        sessionTurnHint: 'Fires when a local agent turn ends (including the on-screen flash).',
        reasons: 'Notify for these outcomes',
        reasonsBadge: '{selected} / {total} selected',
        reasonsHint: 'Completed, failed and blocked are on by default. Keep at least one, or nothing is ever sent.',
        reasonsKeepOne: 'Keep at least one outcome, or nothing will ever be sent.',
        settleLabel: 'Gateway settle window',
        settleEvery: 'Notify on every request',
        settleHint: 'Quiet for {seconds}s counts as the task ending; the whole run becomes one message (does not affect session notifications)',

        reasonCompleted: 'Completed',
        reasonError: 'Failed',
        reasonBlocked: 'Blocked',
        reasonMaxTokens: 'Truncated',
        reasonAborted: 'Aborted',
        unitSeconds: 's',
        unitTimes: '×',

        inAppName: 'DSH in-app notification',
        inAppOn: 'On',
        inAppOff: 'Off',
        inAppConfiguredOff: 'Configured, master switch off',
        inAppHint: 'Flashes the whole window when a gateway request or turn ends; independent of group bots and needs no webhook.',
        inAppEnable: 'Enable in-app notification',
        flashing: 'Flashing…',
        tryFlash: 'Preview flash',
        playing: 'Playing…',
        trySound: 'Preview sound',
        flashesLabel: 'Flashes',
        secondsLabel: 'Duration',
        colorLabel: 'Colour',
        colorPicker: 'Open the colour picker',
        colorAria: 'Flash colour',
        colorCodeAria: 'Flash colour value',
        flashSummary: '{flashes} flashes in {seconds}s, about {period} ms each',
        flashSent: 'Sent — watch the screen',
        soundTestFailed: 'Preview failed: {message}',
        unknownReason: 'unknown reason',
        soundSent: 'Chime sent. If you did not hear it, click the page once — browsers need one interaction before audio plays.',
        noViewer: 'No page is connected to the notification stream (refresh and retry)',

        ready: 'Ready',
        missingWebhook: 'Webhook missing',
        notEnabled: 'Not enabled',
        enableChannel: 'Enable {name}',
        needWechatCred: 'Missing credentials: fill in either the ServerChan SendKey or the WxPusher appToken.',
        needWebhook: 'Missing webhook URL: fill it in to start sending.',
        testing: 'Sending…',
        noChannelToSend: 'No channel to send to: enable at least one above and fill in its webhook / SendKey.',
        testAllOk: 'All {count} channels sent successfully',
        testFailedItem: '{channel}: {detail}',
        testFailed: 'Test failed: {message}',

        saving: 'Saving…',
        saveOk: 'Saved and applied immediately (the gateway does not restart)',
        savePartial: 'Applied, but writing the file failed: {error} (it will be lost after restarting DSH)',
        saveFailed: 'Save failed: {message}',

        expSuffix: ' (experimental)',

        chFeishu: 'Feishu',
        chDingtalk: 'DingTalk',
        chWecom: 'WeCom',
        chWechat: 'WeChat',
        chTelegram: 'Telegram',
        chSlack: 'Slack',
        chDiscord: 'Discord',
        chQq: 'QQ bot',
        chEmail: 'Email (SMTP)',

        hintFeishu: 'Group → Settings → Group bots → Add → Custom bot → copy the webhook. Fill in the secret if signature verification is on.',
        hintDingtalk: 'Group assistant → Add bot → Custom → copy the webhook. Add the secret if signing is enabled; not needed for keyword security.',
        hintWecom: 'Group settings → Group bots → Add bot → Create → copy the webhook URL.',
        hintWechat: 'WeChat does not allow third parties to push to personal accounts; a service account relay is required. Individuals cannot register one, so this uses a provider: ServerChan or WxPusher.',
        hintTelegram: 'Create a bot with @BotFather to get a token; chatId is your user id or a group id (negative).',
        hintSlack: 'Pick one: an Incoming Webhook is simplest, or fill in a Bot Token plus Channel (e.g. C0123456789).',
        hintDiscord: 'Channel settings → Integrations → Webhooks → New → copy the URL. Notifications never trigger @ mentions.',
        hintQq: 'Register a bot on the QQ open platform. Pick one target: openid for direct messages, groupOpenid for groups.',
        hintEmail: 'Sender server plus an app-specific password (most providers require enabling SMTP and generating an auth code; do not use your login password).',

        fWebhook: 'Webhook URL',
        fSecret: 'Signing secret (optional)',
        fSecretEmpty: 'Leave empty if signature verification is off',
        fSignSecret: 'Signing secret (only with signing enabled)',
        fServerchan: 'ServerChan SendKey',
        fWxpusher: 'or WxPusher appToken',
        fBotToken: 'Bot Token',
        fChatId: 'Chat ID',
        fSlackWebhook: 'Incoming Webhook (option 1)',
        fSlackToken: 'Bot Token (option 2)',
        fChannelId: 'Channel id (with option 2)',
        fAppId: 'AppID',
        fAppSecret: 'AppSecret',
        fOpenid: 'openid (direct message)',
        fGroupOpenid: 'groupOpenid (group)',
        fSmtpHost: 'SMTP server',
        fSmtpUser: 'Sender account',
        fSmtpPass: 'Auth code / password',
        fSmtpTo: 'Recipient',

        phWebhookFeishu: 'https://open.feishu.cn/open-apis/bot/v2/hook/...',
        phWebhookDingtalk: 'https://oapi.dingtalk.com/robot/send?access_token=...',
        phWebhookWecom: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
        phServerchan: 'SCT... or sctp...',
        phWxpusher: 'AT_...',
        phBotToken: '123456:ABC-DEF...',
        phChatId: 'your user id or -1001234567890',
        phSlackWebhook: 'https://hooks.slack.com/services/...',
        phSlackToken: 'xoxb-...',
        phChannelId: 'C0123456789',
        phAppId: '102xxxxxx',
        phAppSecret: 'bot secret',
        phOpenid: 'leave empty to use the group',
        phGroupOpenid: 'group session id',
        phSmtpHost: 'smtp.qq.com',
        phEmail: 'you@example.com',
        phSmtpPass: 'app-specific password',
      },
    }

    /**
     * 当前的翻译函数。
     *
     * 挂成模块级变量、由 `apply()` 在语言变化时重新绑定，而不是每个组件
     * 各拿一份：`Toggle`/`Field`/`NumberField`/`ColorField` 都是从
     * SettingsPage 里调用的纯展示组件，一层层传 `t` 只会让签名噪声变大，
     * 而且漏传一处就是一处硬编码。
     *
     * 初始值给个直通实现，保证在 apply 之前渲染也不会炸（比如测试）。
     */
    let t = (key, vars) => {
      const dict = DICT.zh
      const template = dict[key] ?? key
      return String(template).replace(/\{(\w+)\}/g, (whole, name) =>
        vars?.[name] === undefined ? whole : String(vars[name]))
    }

    /**
     * 从当前语言快照里挑一份词表，并重绑 `t`。
     *
     * DSH 的 locale id 可能是 `zh-CN` / `en-US`，也可能不是我们翻译过的，
     * 所以统一过一遍 normalizeLang。
     */
    function bindTranslator(active) {
      const lang = normalizeLang(active)
      const dict = DICT[lang] ?? DICT.en
      t = (key, vars) => {
        const template = dict[key] ?? key
        return String(template).replace(/\{(\w+)\}/g, (whole, name) =>
          vars?.[name] === undefined ? whole : String(vars[name]))
      }
    }
    /** 同源 API 前缀，必须与 index.js 的路由一致。 */
    const API = '/api/llm-gateway'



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
    /**
     * 结局列表：key 固定，**文案在渲染时才算**。
     *
     * 之前写成一个模块级常量数组，元素里直接调 `t(...)`——那是在插件加载时
     * 求值一次，而那时翻译函数还没绑定语言（`apply` 之后才绑）。结果切到
     * 英文时这几个勾选框仍是中文，而其它文案都变了，看起来像「漏翻了」。
     *
     * 改成函数：每次渲染现算，语言一变就跟着变。
     */
    const reasonLabels = () => [
      ['completed', t('reasonCompleted')],
      ['error', t('reasonError')],
      ['blocked', t('reasonBlocked')],
      ['max-tokens', t('reasonMaxTokens')],
      ['aborted', t('reasonAborted')],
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
        h('span', { className: 'lg-label' }, t('colorLabel')),
        h(
          'label',
          { className: 'lg-swatch', title: t('colorPicker') },
          h('input', {
            type: 'color',
            value: toHexForPicker(shown),
            disabled,
            'aria-label': t('colorAria'),
            onChange: event => commit(event.target.value),
          }),
        ),
        h('input', {
          className: 'lg-input lg-color-code',
          value: draft,
          disabled,
          spellCheck: false,
          placeholder: '#22c55e',
          'aria-label': t('colorCodeAria'),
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
      /**
       * 测试结果用 {kind, text} 而不是纯字符串。
       *
       * 旧写法靠 `testMsg.includes('成功')` 判颜色——本地化之后英文回执里
       * 不含「成功」两个字，成功也会被染成红色。颜色必须由状态决定，
       * 不能由文案内容决定。
       */
      const [testMsg, setTestMsg] = useState({ kind: '', text: '' })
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
          setError(t('loadFailed', { message: e.message }))
        }
      }, [])

      useEffect(() => {
        void load()
      }, [load])

      /** 按 path 写一个字段，服务端返回新配置与网关状态。 */
      const setPath = useCallback(async (path, value) => {
        setSaving(true)
        setSaveMsg({ kind: 'warn', text: t('saving') })
        try {
          const data = await callApi('/settings', {
            method: 'POST',
            body: JSON.stringify({ path, value }),
          })
          if (data.settings !== undefined) setSettings(data.settings)
          if (data.status !== undefined) setStatus(data.status)
          setSaveMsg(data.saved === false
            ? { kind: 'warn', text: t('savePartial', { error: data.error ?? t('unknownReason') }) }
            : { kind: 'ok', text: t('saveOk') })
        } catch (e) {
          setSaveMsg({ kind: 'bad', text: t('saveFailed', { message: e.message }) })
        } finally {
          setSaving(false)
        }
      }, [])

      const runTest = useCallback(async () => {
        setTesting(true)
        setTestMsg({ kind: '', text: '' })
        try {
          const data = await callApi('/test', { method: 'POST' })
          const list = Array.isArray(data.results) ? data.results : []
          if (list.length === 0) {
            // 用户刚「启用」了一个渠道却没填地址时最容易撞到这里，
            // 所以要告诉他下一步做什么，而不是只说「没有」。
            setTestMsg(t('noChannelToSend'))
          } else {
            const failed = list.filter(entry => !entry.ok)
            setTestMsg(failed.length === 0
              ? `${list.length} 个渠道均发送成功`
              : failed.map(entry => `${entry.channel}：${entry.detail ?? t('reasonError')}`).join('；'))
          }
        } catch (e) {
          setTestMsg({ kind: 'bad', text: t('testFailed', { message: e.message }) })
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
          setPreviewMsg(data?.viewers > 0 ? t('flashSent') : t('noViewer'))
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
          if (data?.already) setStarMsg(t('starAlready'))
          else if (data?.ok) setStarMsg(t('starDone', { source: data.source ?? t('starSourceLocal') }))
          else setStarMsg(data?.detail ?? t('starFailed'))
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
            setSoundMsg(t('noViewer'))
          } else {
            // 真正是否出声由页面决定：这里如实说「已发送」，并提示解锁条件。
            setSoundMsg(t('soundSent'))
          }
        } catch (e) {
          setSoundMsg(t('soundTestFailed', { message: e.message }))
        } finally {
          setSoundTesting(false)
        }
      }, [settings])

      if (error !== '') {
        // 只给一行红字等于死局：用户唯一能做的是关掉面板再打开。
        return h(
          'div',
          { className: 'lg-card' },
          h('p', { className: 'lg-title' }, t('title')),
          h('p', { className: 'lg-status lg-bad', role: 'alert' }, error),
          h(
            'button',
            { className: 'lg-btn-ghost', onClick: () => { setError(''); void load() } },
            t('retry'),
          ),
        )
      }

      if (settings === null) {
        return h(
          'div',
          { className: 'lg-card' },
          h('p', { className: 'lg-title' }, t('title')),
          h('p', { className: 'lg-sub' }, t('loading')),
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
            ? t('statusUnknown')
            : `${listening ? t('listening') : t('notListening')} ${status.host}:${status.port}`
              + ` · ${t('modelsCount', { count: status.models ?? 0 })}`
              + ` · ${status.auth ? t('needsAuth') : t('noAuth')}`,
        ),
      )

      /**
       * 「通知会发两次」的警示条。
       *
       * 一句话说清三件事：还有谁在发、后果、推荐怎么办。这件事实质上只是
       * 一个建议，所以压成一行黄字，靠左侧竖条保住视觉重量。
       *
       * **两个条件同时成立才显示**：
       *   1. DSH 会话那条触发源开着（关掉它，这条建议就不再适用）；
       *   2. Host 真的检测到同 profile 里装了 task-notify。
       *
       * 第 2 条是关键：没装却警告一个不存在的冲突，用户会去找一个根本不在
       * 插件列表里的名字。Host 读 profile 的依赖声明得出这个事实，
       * 客户端不自己猜。
       */
      const hasConflict = Array.isArray(status?.conflicts) && status.conflicts.length > 0
      const duplicateWarning = sources.session !== false && hasConflict
        ? h(
            'div',
            { className: 'lg-warnbar' },
            t('dupWarning'),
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
          h('span', { className: 'lg-name' }, t('sources')),
          // 说明并进标题行：它解释的是「这两个勾选彼此独立」，属于标题的
          // 一部分；单独占一行会把卡片撑高，还让下面的警示条看起来像
          // 这句话的补充。窄侧栏放不下时整行折行，交给 flex-wrap。
          h('span', { className: 'lg-head-hint' }, t('sourcesHint')),
          h(
            'span',
            { className: `lg-badge${globalOff ? '' : ' on'}` },
            globalOff
              ? t('sourcesOff')
              : t('sourcesAllOn'),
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
              label: t('gatewayRequest'),
              checked: sources.gateway !== false,
              disabled: saving,
              onChange: value => setPath(['sources', 'gateway'], value),
            }),
            h(
              'p',
              { className: 'lg-hint', style: { margin: '2px 0 0 22px' } },
              t('gatewayRequestHint'),
            ),
          ),
          h(
            'div',
            { className: 'lg-source' },
            h(Toggle, {
              label: t('sessionTurn'),
              checked: sources.session !== false,
              disabled: saving,
              onChange: value => setPath(['sources', 'session'], value),
            }),
            h(
              'p',
              { className: 'lg-hint', style: { margin: '2px 0 0 22px' } },
              t('sessionTurnHint'),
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
          h('span', { className: 'lg-label', style: { display: 'block', marginBottom: 4, fontSize: 12, opacity: 0.72 } }, t('reasons')),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: '4px 18px' } },
            ...reasonLabels().map(([key, label]) =>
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
                    setSaveMsg({ kind: 'bad', text: t('reasonsKeepOne') })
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
            label: t('settleLabel'),
            value: settleSeconds,
            min: LIMITS.settle.min,
            max: LIMITS.settle.max,
            unitText: t('unitSeconds'),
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
              ? t('settleEvery')
              : t('settleHint', { seconds: settleSeconds }),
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
          h('span', { className: 'lg-name' }, t('inAppName')),
          h(
            'span',
            { className: `lg-badge${inAppEnabled && !globalOff ? ' on' : ''}` },
            inAppEnabled
              ? (globalOff ? t('inAppConfiguredOff') : t('inAppOn'))
              : t('inAppOff'),
          ),
        ),
        h(
          'p',
          { className: 'lg-hint', style: { margin: '2px 0 8px' } },
          // 「两个触发源都开着会各闪一次」不再写在这里：那句话已经由上面的
          // 黄色警示条统一承担，重复解释只会让用户以为有两件不同的事。
          t('inAppHint'),
        ),
        h(
          'div',
          { className: 'lg-row-split', style: { marginBottom: 10 } },
          h(Toggle, {
            label: t('inAppEnable'),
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
              previewing ? t('flashing') : t('tryFlash'),
            ),
            h(
              'button',
              { className: 'lg-btn-ghost', onClick: runSoundTest, disabled: soundTesting },
              soundTesting ? t('playing') : t('trySound'),
            ),
          ),
        ),
        soundMsg !== '' && h('p', { className: 'lg-hint', style: { margin: '0 0 8px' } }, soundMsg),
        h(
          'div',
          { className: 'lg-controls' },
          h(NumberField, {
            label: t('flashesLabel'),
            value: inAppFlashes,
            min: LIMITS.flashes.min,
            max: LIMITS.flashes.max,
            unitText: t('unitTimes'),
            disabled: saving,
            onDraft: text => setInAppDraft(d => ({ ...d, flashes: Number(text) })),
            onCommit: value => {
              setInAppDraft(d => ({ ...d, flashes: value }))
              setPath(['inApp', 'flashes'], value)
            },
          }),
          h(NumberField, {
            label: t('secondsLabel'),
            value: inAppSeconds,
            min: LIMITS.seconds.min,
            max: LIMITS.seconds.max,
            unitText: t('unitSeconds'),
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
            : t('flashSummary', { seconds: inAppSeconds, flashes: inAppFlashes, period: inAppPeriod }),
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
          ? { text: t('ready'), cls: ' on' }
          : on
            ? { text: t('missingWebhook'), cls: '' }
            : { text: t('notEnabled'), cls: '' }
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
            label: t('enableChannel', { name }),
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
              ? t('needWechatCred')
              : t('needWebhook'),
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
            h('p', { className: 'lg-title', style: { flex: '1 1 auto', minWidth: 0, margin: 0 } }, t('title')),
            h(
              'button',
              {
                className: 'lg-btn-star',
                onClick: runStar,
                disabled: starring,
                title: t('starTip'),
              },
              starring ? t('starring') : t('star'),
            ),
          ),
          h(
            'p',
            { className: 'lg-sub' },
            t('subtitleGateway') + ' ' + t('subtitleNotify'),
            globalOff
              ? t('globalOffHint')
              : (readyCount > 0 ? t('readyCountHint', { count: readyCount }) : t('noChannelHint')),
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
            label: t('enableNotify'),
            checked: settings.enabled !== false,
            disabled: saving,
            onChange: value => setPath(['enabled'], value),
          }),
          // 「子代理会话也通知」换成「开启声音通知」：前者默认关、几乎没人会开，
          // 而「任务结束了给我响一声」是更常见的诉求。
          h(Toggle, {
            label: t('enableSound'),
            title: t('enableSoundTip'),
            checked: settings.sound?.enabled === true,
            disabled: saving,
            onChange: value => setPath(['sound', 'enabled'], value),
          }),
          h(Toggle, {
            label: t('showSkills'),
            title: t('showSkillsTip'),
            checked: settings.showSkills !== false,
            disabled: saving,
            onChange: value => setPath(['showSkills'], value),
          }),
          h(Toggle, {
            label: t('showPlugins'),
            // 这是全插件唯一靠推断的字段，必须在这里讲清楚，不能让人以为
            // 它是 DSH 报出来的事实。
            title: t('showPluginsTip'),
            checked: settings.showPlugins === true,
            disabled: saving,
            onChange: value => setPath(['showPlugins'], value),
          }),
          h(
            'button',
            { className: 'lg-btn', onClick: runTest, disabled: testing },
            testing ? t('sending') : t('sendTest'),
          ),
        ),

        sourcesBlock,
        inAppBlock,

        // 顺序按实际使用频率排：飞书、钉钉在前，企业微信与微信在后。
        channelBlock(
          t('chFeishu'),
          'feishu',
          feishu,
          Boolean(feishu.enabled && feishu.webhook),
          t('hintFeishu'),
          [
            ['webhook', t('fWebhook'), t('phWebhookFeishu')],
            ['secret', t('fSecret'), t('fSecretEmpty')],
          ],
        ),
        channelBlock(
          t('chDingtalk'),
          'dingtalk',
          dingtalk,
          Boolean(dingtalk.enabled && dingtalk.webhook),
          t('hintDingtalk'),
          [
            ['webhook', t('fWebhook'), t('phWebhookDingtalk')],
            ['secret', t('fSignSecret'), 'SEC...'],
          ],
        ),
        channelBlock(
          t('chWecom') + t('expSuffix'),
          'wecom',
          wecom,
          Boolean(wecom.enabled && wecom.webhook),
          t('hintWecom'),
          [['webhook', t('fWebhook'), t('phWebhookWecom')]],
        ),
        channelBlock(
          t('chWechat') + t('expSuffix'),
          'wechat',
          wechat,
          Boolean(wechat.enabled && (wechat.serverchanSendKey || wechat.wxpusherAppToken)),
          t('hintWechat'),
          [
            ['serverchanSendKey', t('fServerchan'), t('phServerchan')],
            ['wxpusherAppToken', t('fWxpusher'), t('phWxpusher')],
          ],
        ),

        channelBlock(
          t('chTelegram') + t('expSuffix'),
          'telegram',
          telegram,
          Boolean(telegram.enabled && telegram.botToken && telegram.chatId),
          t('hintTelegram'),
          [
            ['botToken', t('fBotToken'), t('phBotToken')],
            ['chatId', t('fChatId'), t('phChatId')],
          ],
        ),
        channelBlock(
          t('chSlack') + t('expSuffix'),
          'slack',
          slack,
          Boolean(slack.enabled && (slack.webhook || (slack.botToken && slack.channel))),
          t('hintSlack'),
          [
            ['webhook', t('fSlackWebhook'), t('phSlackWebhook')],
            ['botToken', t('fSlackToken'), t('phSlackToken')],
            ['channel', t('fChannelId'), t('phChannelId')],
          ],
        ),
        channelBlock(
          t('chDiscord') + t('expSuffix'),
          'discord',
          discord,
          Boolean(discord.enabled && discord.webhook),
          t('hintDiscord'),
          [['webhook', t('fWebhook'), 'https://discord.com/api/webhooks/...']],
        ),
        channelBlock(
          t('chQq') + t('expSuffix'),
          'qq',
          qq,
          Boolean(qq.enabled && qq.appId && qq.appSecret && (qq.openid || qq.groupOpenid)),
          t('hintQq'),
          [
            ['appId', t('fAppId'), t('phAppId')],
            ['appSecret', t('fAppSecret'), t('phAppSecret')],
            ['openid', t('fOpenid'), t('phOpenid')],
            ['groupOpenid', t('fGroupOpenid'), t('phGroupOpenid')],
          ],
        ),
        channelBlock(
          t('chEmail') + t('expSuffix'),
          'email',
          email,
          Boolean(email.enabled && email.host && email.user && email.pass && email.to),
          t('hintEmail'),
          [
            ['host', t('fSmtpHost'), t('phSmtpHost')],
            ['user', t('fSmtpUser'), t('phEmail')],
            ['pass', t('fSmtpPass'), t('phSmtpPass')],
            ['to', t('fSmtpTo'), t('phEmail')],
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
        testMsg.text !== '' && h(
          'div',
          {
            className: `lg-status lg-${testMsg.kind}`,
            role: 'status',
            'aria-live': 'polite',
          },
          testMsg.text,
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
      /**
       * 词表注册 + 翻译绑定。
       *
       * 注意这里**不能**再用 `const t = ctx.locale.bind(NS)`：那会遮蔽上面
       * 那个模块级的 `t`，而设置页正是在模块级作用域里调用它的。之前正是
       * 这个遮蔽让「界面文案跟随语言」这件事静默失效——`t` 只在 apply 内
       * 可见，设置页用的仍是硬编码中文。
       *
       * 现在改为：注册词表 → 读当前语言 → 绑定模块级 `t`，并在语言变化时
       * 重绑。设置页注册里带 `label: () => t('nav')`，语言一变就取到新值。
       */
      ctx.effect(() => {
        const dispose = ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en })
        const refresh = () => {
          try {
            bindTranslator(ctx.locale.getLocale()?.active)
          } catch {
            /* 拿不到就保持当前绑定 */
          }
        }
        refresh()
        const unsubscribe = ctx.locale.subscribe?.(refresh)
        return () => {
          try { unsubscribe?.() } catch { /* 已注销 */ }
          try { dispose?.() } catch { /* 已注销 */ }
        }
      }, 'llm-gateway: dictionaries')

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

      /**
       * 侧栏图标：`settings.section.icon` 用 `{ only: row.id }` 定位，
       * 所以 id 必须与上面那个 section **完全一致**。两者用同一个常量，
       * 让配对是结构性的而不是靠约定。
       */
      ctx.slots.inject('settings.section.icon', () =>
        ctx.slots.register(
          { name: 'settings.section.icon', id: 'llm-gateway', locale: NS },
          props => h('img', {
            src: NAV_ICON,
            width: typeof props?.size === 'number' ? props.size : 16,
            height: typeof props?.size === 'number' ? props.size : 16,
            alt: '',
            style: { display: 'block', borderRadius: 4 },
          }),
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
