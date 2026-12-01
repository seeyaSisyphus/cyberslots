/**
 * MCP 注册表投影层（统一扩展管理 Phase 1 核心，纯函数：无 Electron/node 依赖、不打日志）。
 *
 * 把 settings.mcpServers 注册表投影成各引擎的每会话 MCP 注入规格：
 *  - kimi（ACP）→ McpServer[]（session/new 注入）
 *  - codex → `-c mcp_servers.*` 配置覆盖参数（TOML 值，长度硬预算防爆命令行）
 *  - claude → `--mcp-config` JSON 的 mcpServers map
 * 覆盖值序列化优先 TOML literal string、回落 smol-toml basic string（见 tomlScalar），
 * 取代 BrowserService 手写 tomlBasic；禁止手写转义拼接。
 */

import { stringify } from 'smol-toml';

import type { McpServer } from '@agentclientprotocol/sdk';
import type { McpEngineId, McpServerEntry } from '@shared/types';
import { L } from '../i18n';

/** codex `-c` 覆盖参数总字符数硬上限：给 spawn 覆盖参数与基础命令行留余量后的
 *  保守预算（Windows 命令行上限 32767）。超出即抛 McpProjectionError，绝不静默截断。 */
export const CODEX_ARGS_BUDGET = 8000;

/** 投影显式失败（长度超限等）。message 含条目数/长度摘要，由调用侧记录降级。 */
export class McpProjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpProjectionError';
  }
}

/** 序列化单个字符串为 TOML 标量。优先 literal string（单引号，反斜杠不转义）：
 *  codex 0.146.0 对 `-c` 覆盖值里「数组/内联表内 basic string 的反斜杠转义」
 *  有解析回归（`\\` 被误读 → 整段退化为裸字符串 → serde `expected a sequence`），
 *  literal string 天然规避 —— Windows 路径 / JSON 清单等含反斜杠的值都受益。
 *  仅当值不含单引号、换行与控制字符（TOML literal string 硬约束）时可用，否则
 *  回落 basic string（smol-toml 序列化）。保证往返：
 *  parse('v = ' + tomlScalar(x)).v === x。 */
export function tomlScalar(value: string): string {
  // 单引号 / 换行 / 控制字符（tab 除外）/ DEL 均不可进入 literal string。
  let literalSafe = true;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c === 0x27 || c === 0x7f || (c < 0x20 && c !== 0x09)) {
      literalSafe = false;
      break;
    }
  }
  if (literalSafe) return `'${value}'`;
  // 回落：smol-toml 产出形如 'v = "..."'（单行 basic string，\n/\t 等内联
  //  转义；1.3.x 起无尾换行，旧版有）。剥 'v = ' 前缀，再剥可能的尾换行 ——
  //  不能用 slice(..., -1) 假设恒有尾换行，否则新版会切掉闭合引号。
  const out = stringify({ v: value });
  return out.slice('v = '.length).replace(/\r?\n$/, '');
}

/** 字符串字典 → TOML 内联表 `{K=V,...}`（空字典 → `{}`）。键需要引号时
 *  smol-toml 自动加（含空格/点/中文的键），值同样走 smol-toml 序列化。 */
export function tomlInlineTable(dict: Record<string, string>): string {
  const pairs = Object.entries(dict).map(([k, v]) => {
    const scalar = tomlScalar(v);
    // 单行输出形如 'K = "V"'（或 '"K Q" = "V"'，可能带尾换行）：键 = 首个
    //  ' = ' 分隔符之前的部分。不依赖尾换行/值长度（否则新版 smol-toml 会切错键）。
    const line = stringify({ [k]: v });
    const key = line.slice(0, line.indexOf(' = '));
    return `${key}=${scalar}`;
  });
  return `{${pairs.join(',')}}`;
}

/** Record<string, string> → ACP HttpHeader/Env 数组形态 [{name, value}...]。 */
function toNameValuePairs(dict: Record<string, string>): Array<{ name: string; value: string }> {
  return Object.entries(dict).map(([name, value]) => ({ name, value }));
}

/** 注册表 → 引擎的每会话 McpServer 注入规格。
 *  仅投影 engines[engine] === true 且非 builtin 的条目。
 *
 *  消费面两处（形状同源，直接复用同一投影，禁各写一份）：
 *   · ACP 引擎（kimi）：`newSession.mcpServers` 字段；
 *   · omp：**host tools 桥**（`set_host_tools`）—— RPC 面没有 mcpServers 字段，
 *     但 server 规格形状逐字相同（stdio: name/command/args/env[{name,value}]，
 *     http/sse: name/url/headers[{name,value}]），故同一函数投影后交给桥。 */
export function registryAcpServers(entries: McpServerEntry[], engine: McpEngineId): McpServer[] {
  const out: McpServer[] = [];
  for (const entry of entries) {
    if (entry.builtin || entry.engines[engine] !== true) continue;
    const t = entry.transport;
    switch (t.type) {
      case 'stdio':
        out.push({ name: entry.name, command: t.command, args: t.args, env: toNameValuePairs(t.env) });
        break;
      case 'sse':
        out.push({ type: 'sse', name: entry.name, url: t.url, headers: toNameValuePairs(t.headers) });
        break;
      case 'streamableHttp':
        out.push({ type: 'http', name: entry.name, url: t.url, headers: toNameValuePairs(t.headers) });
        break;
    }
  }
  return out;
}

/** 单个 stdio server 的 codex `-c` 覆盖参数（六参形态）。供注册表投影与
 *  BrowserService/ComputerService 内置链路共用，序列化走 tomlScalar/tomlInlineTable。 */
export function codexMcpOverrideArgs(
  serverName: string,
  spec: { command: string; args: string[]; env: Record<string, string> },
): string[] {
  // 连字符是 TOML bare key 合法字符（codex 0.146 `mcp list` 实测解析通过）。键名保留
  // server 原名：codex 工具命名是 `mcp__<key>__<tool>`（binary 内 `mcp__server__tool`
  // 格式串），原名对齐后 codex 与 claude 的工具名一致（`mcp__cyberslots-computer__*`），
  // 模型按 hint 里的连字符名查找才能命中（历史上转下划线曾致模型误判工具缺失）。
  const key = serverName;
  return [
    '-c',
    `mcp_servers.${key}.command=${tomlScalar(spec.command)}`,
    '-c',
    `mcp_servers.${key}.args=[${spec.args.map(tomlScalar).join(',')}]`,
    '-c',
    `mcp_servers.${key}.env=${tomlInlineTable(spec.env)}`,
  ];
}

/** 注册表 → codex `-c mcp_servers.*` 覆盖参数。仅投影 engines.codex === true 且非
 *  builtin 的条目；sse 无 codex transport，跳过并记入 skipped；总字符数超
 *  CODEX_ARGS_BUDGET 即抛 McpProjectionError（显式报错降级，绝不静默截断）。 */
export function registryCodexArgs(entries: McpServerEntry[]): {
  args: string[];
  skipped: Array<{ name: string; reason: string }>;
} {
  const args: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  let projected = 0;
  for (const entry of entries) {
    if (entry.builtin || entry.engines.codex !== true) continue;
    const t = entry.transport;
    if (t.type === 'sse') {
      skipped.push({
        name: entry.name,
        reason: L(
          'codex config.toml 的 mcp_servers 无 sse transport，该条目跳过（其余 transport 照常投影）',
          'codex config.toml mcp_servers does not support sse transport; entry skipped (other transports are still projected)',
        ),
      });
      continue;
    }
    projected += 1;
    if (t.type === 'stdio') {
      args.push(...codexMcpOverrideArgs(entry.name, t));
    } else {
      // http 系同 stdio：key 保留原名（连字符合法），与 codexMcpOverrideArgs 对齐。
      const key = entry.name;
      args.push('-c', `mcp_servers.${key}.url=${tomlScalar(t.url)}`);
      if (Object.keys(t.headers).length > 0) {
        args.push('-c', `mcp_servers.${key}.http_headers=${tomlInlineTable(t.headers)}`);
      }
    }
  }
  const total = args.reduce((sum, a) => sum + a.length, 0);
  if (total > CODEX_ARGS_BUDGET) {
    throw new McpProjectionError(
      L(
        `codex MCP 覆盖参数超长：${projected} 个条目投影后共 ${total} 字符，超过预算 ${CODEX_ARGS_BUDGET}`,
        `codex MCP override args too long: ${projected} entries projected to ${total} chars, exceeding budget ${CODEX_ARGS_BUDGET}`,
      ),
    );
  }
  return { args, skipped };
}

/** 注册表 → claude `--mcp-config` JSON 的 mcpServers map。仅投影
 *  engines.claude === true 且非 builtin 的条目；空 env/headers 字段省略。 */
export function registryClaudeServers(entries: McpServerEntry[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    if (entry.builtin || entry.engines.claude !== true) continue;
    const t = entry.transport;
    switch (t.type) {
      case 'stdio':
        out[entry.name] = {
          command: t.command,
          args: t.args,
          ...(Object.keys(t.env).length > 0 ? { env: t.env } : {}),
        };
        break;
      case 'sse':
        out[entry.name] = {
          type: 'sse',
          url: t.url,
          ...(Object.keys(t.headers).length > 0 ? { headers: t.headers } : {}),
        };
        break;
      case 'streamableHttp':
        out[entry.name] = {
          type: 'http',
          url: t.url,
          ...(Object.keys(t.headers).length > 0 ? { headers: t.headers } : {}),
        };
        break;
    }
  }
  return out;
}

/** 稳定序列化（对象键排序）：mergeMcpServerMaps 深比较同名 server 用。 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const body = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
      .join(',');
    return `{${body}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** N 源 mcpServers map 的 key 级合并：按 sources 顺序先源优先；同名同内容
 *  （稳定序列化深比较相等）静默去重；同名不同内容后者改名 `${origin}__${name}`
 *  （仍撞再追加 `__2`/`__3`…）并记入 renames。 */
export function mergeMcpServerMaps(sources: Array<{ origin: string; servers: Record<string, unknown> }>): {
  merged: Record<string, unknown>;
  renames: Array<{ from: string; to: string; origin: string }>;
} {
  const merged: Record<string, unknown> = {};
  const renames: Array<{ from: string; to: string; origin: string }> = [];
  for (const { origin, servers } of sources) {
    for (const [name, spec] of Object.entries(servers)) {
      if (!(name in merged)) {
        merged[name] = spec;
        continue;
      }
      if (stableStringify(merged[name]) === stableStringify(spec)) continue;
      let to = `${origin}__${name}`;
      for (let n = 2; to in merged; n += 1) to = `${origin}__${name}__${n}`;
      merged[to] = spec;
      renames.push({ from: name, to, origin });
    }
  }
  return { merged, renames };
}
