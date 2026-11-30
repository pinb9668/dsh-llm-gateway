/**
 * 应用内通知的推送通道：一条 Server-Sent-Events 路由，所有打开的 DSH 页面都订阅它。
 *
 * 为什么需要它：群机器人的推送是「出站」的，浏览器收不到；而「DSH 内部通知」
 * 要的是本机界面上的反馈。Host 半身在回合结束时广播一条事件，每个打开的
 * 页面据此让整个程序闪动。
 *
 * 实现参考 DSH 自己的 client-HMR 与 dsh-our-free-model 的 push 通道：
 * 一条保持打开的 `text/event-stream` 响应、一个防御空闲超时的注释心跳、
 * 客户端断开时逐个摘除。`webServer` 明确允许 handler 把响应一直开着，
 * 它的 gzip 层也会跳过事件流。
 *
 * 事件是「快照」而不是队列：连上之前的广播不会补发，新连上的页面只拿到
 * 一次 `hello`，这让 hub 完全不存状态，插件热重载后也不会残留半开连接。
 */

const HEARTBEAT_MS = 25_000;

export function createNoticeHub({ log = () => {}, heartbeatMs = HEARTBEAT_MS } = {}) {
  /** @type {Set<import('node:http').ServerResponse>} */
  const clients = new Set();
  let heartbeat;

  function stopHeartbeat() {
    if (heartbeat === undefined) return;
    clearInterval(heartbeat);
    heartbeat = undefined;
  }

  function startHeartbeat() {
    if (heartbeat !== undefined || clients.size === 0) return;
    heartbeat = setInterval(() => {
      for (const res of clients) {
        if (res.writableEnded === true || res.destroyed === true) {
          clients.delete(res);
          continue;
        }
        try {
          res.write(': ping\n\n');
        } catch {
          clients.delete(res);
        }
      }
      if (clients.size === 0) stopHeartbeat();
    }, heartbeatMs);
    // 心跳不该把进程钉住：宿主退出时这里不能成为最后一个活句柄。
    heartbeat.unref?.();
  }

  const forget = (res) => {
    clients.delete(res);
    if (clients.size === 0) stopHeartbeat();
  };

  return {
    /** 当前有几个页面正连着。设置页用它告诉用户「有没有页面在听」。 */
    get size() {
      return clients.size;
    },

    /** 接管一个请求，把它变成常开的事件流。 */
    attach(req, res, hello) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      /**
       * 头写完之后，任何一次 write 都可能立刻失败（对端刚关掉、代理断开）。
       *
       * 这几次写入也在 try 里：失败就是「这个页面根本连上又走了」，
       * 直接不登记即可。不包起来的话，一个已经消失的标签页会在插件里
       * 抛一个没人接的 EPIPE——对调用方来说是回合结束的处理被炸掉了。
       */
      try {
        res.write(': connected\n\n');
        if (hello !== undefined) this.sendTo(res, 'hello', hello);
      } catch (error) {
        log(`通知流握手失败：${error instanceof Error ? error.message : String(error)}`);
        try {
          res.end();
        } catch {
          /* 已经断了 */
        }
        return;
      }
      clients.add(res);
      startHeartbeat();
      req.on?.('close', () => forget(res));
      res.on?.('close', () => forget(res));
    },

    sendTo(res, event, data) {
      if (res.writableEnded === true || res.destroyed === true) {
        clients.delete(res);
        return false;
      }
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`);
        return true;
      } catch (error) {
        forget(res);
        log(`通知流已断：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },

    /**
     * 向所有连着的页面广播一条事件。
     * @returns {number} 实际送达的页面数（设置页用它回报预览结果）。
     */
    emit(event, data) {
      let delivered = 0;
      for (const res of [...clients]) {
        if (this.sendTo(res, event, data)) delivered += 1;
      }
      return delivered;
    },

    /**
     * 关掉所有流。插件卸载、热重载、profile 重排都会走到这里；
     * 不关的话留下的是永远不再有数据的半开响应。
     */
    dispose() {
      for (const res of [...clients]) {
        try {
          res.end();
        } catch {
          /* 已经断了 */
        }
      }
      clients.clear();
      stopHeartbeat();
    },
  };
}
