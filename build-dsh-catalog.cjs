#!/usr/bin/env node
/**
 * Build a Codex model_catalog_json from the DSH LLM gateway's /v1/models.
 *
 * Cross-platform (Node.js only, no shell utilities). Usage:
 *   node build-dsh-catalog.cjs [--gateway http://127.0.0.1:8392] [--out /path/to/catalog.json]
 *
 * Defaults: gateway from DSH_LLM_GATEWAY env or http://127.0.0.1:8392;
 * out path parsed from `model_catalog_json` in ~/.codex/config.toml.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// 规则本体是 ESM（`src/codex-catalog.js`），CJS 脚本只能动态 import。
// 缓存一次，cloneEntry 在 map 里被调用几十次，不该每次都 await。
let catalogEntryForPromise;
function loadCatalogRule() {
  catalogEntryForPromise ??= import('./src/codex-catalog.js');
  return catalogEntryForPromise;
}

function parseArgs(argv) {
  const args = { gateway: process.env.DSH_LLM_GATEWAY || 'http://127.0.0.1:8392', out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--gateway' && argv[i + 1]) args.gateway = argv[++i];
    if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  return args;
}

function findCodex() {
  const candidates = [];
  if (process.env.CODEX_CLI_PATH) candidates.push(process.env.CODEX_CLI_PATH);
  candidates.push('codex');
  const home = os.homedir();
  // ChatGPT.app bundles the Codex CLI on macOS.
  candidates.push(path.join(home, 'Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'));
  candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', timeout: 5000 });
      return candidate;
    } catch {
      // try next
    }
  }
  throw new Error('codex CLI not found; set CODEX_CLI_PATH or put codex on PATH');
}

/** Extract the first complete JSON value from raw text (skips log noise). */
function firstJsonValue(raw) {
  const start = raw.search(/[[{]/u);
  if (start === -1) throw new Error('no JSON value in command output');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '[' || ch === '{') depth += 1;
    if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(raw.slice(start, i + 1));
    }
  }
  throw new Error('unterminated JSON value in command output');
}

/** Parse `codex debug models --bundled` output; it may be {models:[…]} or a bare array. */
function parseBundled(raw) {
  let parsed = firstJsonValue(raw);
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray(parsed.models)) {
    parsed = parsed.models;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('bundled model catalog is empty');
  return parsed;
}

function catalogPathFromConfig() {
  const configPath = path.join(os.homedir(), '.codex', 'config.toml');
  const text = fs.readFileSync(configPath, 'utf8');
  const match = text.match(/^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m);
  if (!match) throw new Error(`model_catalog_json not found in ${configPath}`);
  return match[1];
}

async function fetchModels(gateway) {
  const url = `${gateway.replace(/\/+$/u, '')}/v1/models`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} -> HTTP ${response.status}`);
  const payload = await response.json();
  if (!payload || !Array.isArray(payload.data)) throw new Error('unexpected /v1/models response');
  return payload.data;
}

/**
 * Pick the most vanilla bundled entry as the template.
 *
 * Most shipped entries set `tool_mode: "code_mode_only"`: Codex then drives the
 * model through its code-mode protocol (`functions.*` namespaces, JS cells).
 * Third-party models do not speak that protocol, so they answer by writing the
 * call as text — which renders as `<tool_calls:…>` noise in the transcript.
 * Entries without `tool_mode` use plain function calling, which is what the
 * gateway forwards.
 */
function pickTemplate(entries) {
  const plain = entries.find(
    (entry) => entry.tool_mode === undefined || entry.tool_mode === null,
  );
  return plain ?? entries[0];
}

/**
 * Clone a bundled template entry, overriding only the fields we must control.
 *
 * 规则本体在 `src/codex-catalog.cjs` —— 网关的自动同步用同一份实现，
 * 两边产出必须逐字一致，所以这里只做转发。
 */
function cloneEntry(rule, template, model, index) {
  return rule.catalogEntryFor(template, model, index);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const codex = findCodex();
  const bundledRaw = execFileSync(codex, ['debug', 'models', '--bundled'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
  const template = pickTemplate(parseBundled(bundledRaw));
  const models = await fetchModels(args.gateway);
  const rule = await loadCatalogRule();
  const entries = models.map((model, index) => cloneEntry(rule, template, model, index));
  const catalog = { models: entries };
  const out = args.out || catalogPathFromConfig();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const temporary = `${out}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, out);
  process.stdout.write(`Wrote ${entries.length} models to ${out}\n`);
}

main().catch((error) => {
  process.stderr.write(`build-dsh-catalog: ${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
