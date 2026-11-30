/**
 * 检测同一个 profile 里还装了哪些「会重复通知」的插件。
 *
 * ## 为什么需要这个
 *
 * `@morgan9668/dsh-task-notify` 也在听 `turn/end`。两个插件同时启用时，
 * DSH 的每个回合会各发一条群消息、各闪一次屏。
 *
 * 设置页上那条「通知会发两次」的提醒必须**只在真的装了它时**出现：
 * 没装却警告一个不存在的冲突，比不警告更糟——用户会去找一个根本不在
 * 列表里的插件。而且那条黄色警示条在视觉上很重，误报会持续占据注意力。
 *
 * ## 怎么判断「装了」
 *
 * 读 profile 的 `package.json` 依赖声明，而不是「试着 import 一下」：
 *   · import 会执行对方的模块顶层代码，那是别人的副作用；
 *   · 依赖声明是安装事实的直接记录，也不会因为对方加载失败而误判。
 *
 * 三种声明形态都要认：`1.2.3`、`file:...tgz`、`link:...`。
 * 只要出现在 dependencies 里就算装着（是否启用是另一回事，这里不判断）。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** 会与自身重复通知的插件。 */
const CONFLICTING_PLUGINS = ['@morgan9668/dsh-task-notify'];

/**
 * 读 profile 的依赖声明。
 *
 * @param {string|undefined} profileDir profile 根目录；未提供时返回 undefined
 * @returns {Set<string>} 已声明的包名
 */
function declaredPackages(profileDir) {
  if (typeof profileDir !== 'string' || profileDir === '') return new Set();
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    const deps = manifest?.dependencies;
    if (deps === null || typeof deps !== 'object') return new Set();
    return new Set(Object.keys(deps));
  } catch {
    // 读不到就当「不知道」——调用方会因此不显示警告，这是更安全的方向。
    return new Set();
  }
}

/**
 * 列出与本插件冲突、且确实装在同一 profile 里的插件。
 *
 * @param {string|undefined} profileDir
 * @returns {string[]}
 */
export function installedConflicts(profileDir) {
  const declared = declaredPackages(profileDir);
  return CONFLICTING_PLUGINS.filter((name) => declared.has(name));
}
