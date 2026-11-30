/**
 * 通知配置的持久化：一个本机 JSON 文件，与 profile 的 `cordis.patch.yml` 分开。
 *
 * **为什么不直接写回插件 config。**
 *
 * DSH 里普通（非 volatile）config 字段一改就会让插件 reconcile —— 对这个插件
 * 来说，reconcile 意味着 `server.close()` 再重新 listen，正在进行的外部客户端
 * 请求会被掐断。用户在设置页里勾一个「启用通知」就把 Codex 跑到一半的任务打掉，
 * 这是不能接受的。所以设置页的写入落在自己的文件里：
 * apply 时读一次，之后每次发通知都重读，改完立刻生效、网关不断线。
 *
 * `.volatile()` 也解决不了这个问题：它产出带 `get()` 的活引用对象，而
 * `configEditor.edit()` 第一步就是 `structuredClone(entry.options.config)`，
 * 函数不可克隆——配置里只要有一个 volatile 字段，设置页的每次写入都会抛
 * `DataCloneError`，表现就是「保存没反应」。
 *
 * **优先级**：文件存在且能解析 → 用文件；否则用 patch 里的 config。
 * 想用 YAML 管理的用户直接不生成这个文件即可。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { normalizeNotify } from './config.js';

/**
 * 建一个配置存储。
 *
 * @param {object} options
 * @param {string} options.filePath 落盘路径；空串表示「只用 patch 里的 config」
 * @param {() => object} options.readPatchConfig 读 patch 层配置（兜底）
 * @param {(message: string) => void} options.log
 */
export function createConfigStore({ filePath, readPatchConfig, log = () => {} }) {
  /** 内存里的当前值。文件读写失败时它就是唯一真相。 */
  let memory;

  const parse = (text) => {
    const value = JSON.parse(text);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('通知配置文件不是一个对象');
    }
    return value;
  };

  /** 读盘上的覆盖层；不存在或读不懂就返回 undefined（回落到 patch）。 */
  function readOverride() {
    if (typeof filePath !== 'string' || filePath === '') return undefined;
    try {
      return parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
      // ENOENT 是正常状态：从没在设置页里保存过。
      if (error?.code !== 'ENOENT') {
        log(`通知配置读取失败，回落到 profile 配置：${error?.message ?? error}`);
      }
      return undefined;
    }
  }

  /** 当前生效的原始配置（还没收敛）。 */
  function read() {
    const override = readOverride();
    if (override !== undefined) return override;
    if (memory !== undefined) return memory;
    return readPatchConfig();
  }

  /**
   * 写入一份完整的新配置。
   *
   * 先写临时文件再 rename：进程在写一半时被杀掉，磁盘上要么是旧内容、要么是
   * 新内容，不会出现半截 JSON —— 那会让下一次启动读不到通知配置。
   */
  function write(next) {
    memory = next;
    if (typeof filePath !== 'string' || filePath === '') return { ok: false, detail: '未配置保存路径' };
    const temp = `${filePath}.tmp-${process.pid}`;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, filePath);
      return { ok: true };
    } catch (error) {
      log(`通知配置写入失败：${error?.message ?? error}`);
      return { ok: false, detail: error?.message ?? String(error) };
    }
  }

  /**
   * 按 path 写一个字段，返回写后的完整配置。
   *
   * `path` 形如 `['channels','wecom','webhook']`。逐层建对象，最后落值；
   * 中间层是数组或标量时直接换成对象（配置的形状由我们定义，不该继承脏数据）。
   *
   * 基线取**归一化后**的当前配置，而不是原始对象：这样写出去的文件永远是
   * 一份完整、合法的配置，下次读它不需要再猜「这个字段是缺失还是写错了」。
   *
   * 代价要说清楚：文件一旦存在，它整份优先于 patch 里的 `notify:`。
   * 想用 YAML 管理就删掉这个文件——设置页底部也写了这句话。
   */
  function setPath(path, value) {
    if (!Array.isArray(path) || path.length === 0) throw new Error('path 必须是非空数组');
    const next = structuredClone(normalizeNotify(read()));
    let cursor = next;
    for (let index = 0; index < path.length - 1; index += 1) {
      const key = path[index];
      if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) {
        cursor[key] = {};
      }
      cursor = cursor[key];
    }
    // 空数组一律拒绝：Host 侧 normalizeNotify 会把它回落成默认值，
    // 用户界面上看到「三个都没勾」而实际仍在通知，比报错更难查。
    if (Array.isArray(value) && value.length === 0) {
      throw new Error('不能把列表清空（会回落成默认值，看起来像没保存）');
    }
    cursor[path[path.length - 1]] = value;
    const result = write(next);
    // 写盘失败也保留内存里的值：用户至少能在本次运行里看到自己刚改的东西，
    // 同时由调用方把 detail 报给界面，而不是假装保存成功。
    return { config: next, saved: result.ok, detail: result.detail };
  }

  return { read, write, setPath, get filePath() { return filePath; } };
}
