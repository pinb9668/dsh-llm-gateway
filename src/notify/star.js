/**
 * 「点个 star」：用本机已有的 GitHub 凭据给本插件的仓库点星。
 *
 * ## 为什么需要一层凭据解析
 *
 * 点 star 只能走 REST API（`PUT /user/starred/{owner}/{repo}`），而 REST
 * 只认 token。SSH 密钥做不到——它只能做 git 传输，不能代表用户在网页上
 * 做任何操作。用户说「用 ssh 授权或系统密钥管理的 token」，前半句在技术上
 * 不成立，所以这里用的是后半句：从系统凭据管理器取 token。
 *
 * ## 跨平台
 *
 * 两个系统都由 Git 自己提供统一的读取入口：`git credential fill`。
 *   · macOS —— git 的 `osxkeychain` helper，读的是「钥匙串访问」里的
 *     Internet password（github.com）。
 *   · Windows —— Git Credential Manager（GCM），读的是「Windows 凭据管理器」
 *     里的 `git:https://github.com`。
 *
 * 所以「兼容 macOS 和 Windows」不需要各写一套钥匙串调用，只要走
 * `git credential fill` 这一条路径，让 Git 去对接各系统自己的存储。
 *
 * 在此之外还按顺序尝试 `gh` CLI 与两个惯例环境变量——它们在没有配置
 * Git 凭据助手的机器上更常见。
 *
 * ## 边界
 *
 * 拿不到 token 就如实说「需要先登录 GitHub」，不做任何降级伪装。凭据只在
 * 这一次调用里用，不落盘、不返回给浏览器、不写进日志。
 */

import { execFile } from 'node:child_process';

/** 一次凭据查询的超时。钥匙串在用户锁屏时可能弹窗，不能无限等。 */
const PROBE_TIMEOUT_MS = 6000;

/** 跑一个命令，失败就返回空串（凭据解析失败是常态，不该抛）。 */
function run(file, args, input) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, stdout) => {
        // 非零退出或超时都当作「这个来源没有凭据」。
        resolve(error ? '' : String(stdout ?? ''));
      },
    );
    if (input !== undefined && child.stdin !== null) {
      child.stdin.end(input);
    }
  });
}

/**
 * 依次尝试本机可能存在的 GitHub token 来源。
 *
 * 顺序按「越靠前越可能是用户主动配置的」排列：
 *   1. `gh auth token` —— 用户显式登录过 gh CLI，最明确的意图；
 *   2. `GITHUB_TOKEN` / `GH_TOKEN` —— CI 与脚本的惯例；
 *   3. `git credential fill` —— 系统凭据管理器（macOS 钥匙串 / Windows GCM）。
 *
 * 每个来源都单独 try：一个失败不影响下一个。
 *
 * @returns {Promise<{token: string, source: string}|undefined>} token 与它的来源名。
 */
export async function resolveGitHubToken() {
  // 1. gh CLI
  const ghToken = (await run('gh', ['auth', 'token'])).trim();
  if (ghToken !== '') return { token: ghToken, source: 'gh CLI' };

  // 2. 环境变量
  for (const name of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const value = (process.env[name] ?? '').trim();
    if (value !== '') return { token: value, source: `环境变量 ${name}` };
  }

  // 3. 系统凭据管理器（Git 帮我们对接 mac 钥匙串 / Windows GCM）
  const filled = await run(
    'git',
    ['credential', 'fill'],
    'protocol=https\nhost=github.com\n\n',
  );
  const match = filled.match(/^password=(.+)$/m);
  if (match !== null) {
    const token = match[1].trim();
    if (token !== '') {
      // 用 platform 说清到底读的是哪个系统的东西，便于用户核对。
      const source = process.platform === 'darwin'
        ? 'macOS 钥匙串（git credential）'
        : process.platform === 'win32'
          ? 'Windows 凭据管理器（git credential）'
          : '系统凭据管理器（git credential）';
      return { token, source };
    }
  }

  return undefined;
}

/**
 * 查这个仓库是否已经被当前用户 star 过。
 *
 * 返回 true / false，查不到（网络、权限）返回 undefined——调用方据此决定
 * 是「已经点过了」还是「不知道，直接试一次」。
 */
async function isStarred(token, ownerRepo) {
  try {
    const response = await fetch(`https://api.github.com/user/starred/${ownerRepo}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'dsh-llm-gateway',
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // 204 = 已 star，404 = 未 star，其它状态码算「不知道」。
    if (response.status === 204) return true;
    if (response.status === 404) return false;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 给仓库点 star。
 *
 * 调 `PUT /user/starred/{owner}/{repo}`。这个端点是幂等的：已经 star 过
 * 也会返回 204，所以不需要先查再写。但仍然先查一次，是为了能把
 * 「本来就已经点过」和「刚刚点上」区分开，如实告诉用户。
 *
 * @param {{ownerRepo: string, fetchImpl?: Function, log?: Function}} options
 * @returns {Promise<{ok: boolean, already?: boolean, source?: string, detail?: string}>}
 */
export async function starRepository({ ownerRepo, fetchImpl = globalThis.fetch, log = () => {} }) {
  const resolved = await resolveGitHubToken();
  if (resolved === undefined) {
    return {
      ok: false,
      detail: '没能在本机找到 GitHub 凭据。用 gh 登录一次、或在 Git 里配置凭据助手'
        + '（macOS 钥匙串 / Windows 凭据管理器）后即可自动点星。',
    };
  }

  const before = await isStarred(resolved.token, ownerRepo);
  if (before === true) {
    return { ok: true, already: true, source: resolved.source };
  }

  try {
    const response = await fetchImpl(`https://api.github.com/user/starred/${ownerRepo}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${resolved.token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        // GitHub 要求带 User-Agent，否则直接 403。
        'user-agent': 'dsh-llm-gateway',
        'content-length': '0',
      },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    if (response.status === 204) {
      return { ok: true, already: false, source: resolved.source };
    }
    if (response.status === 401) {
      return { ok: false, detail: '本机的 GitHub token 已失效，需要重新登录一次。' };
    }
    if (response.status === 403) {
      return {
        ok: false,
        detail: 'GitHub 拒绝了这次请求：token 缺少 public_repo 之外的权限，或触发了限流。',
      };
    }
    return { ok: false, detail: `GitHub 返回 HTTP ${response.status}` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    log(`点星失败：${detail}`);
    return { ok: false, detail };
  }
}
