/**
 * mcpImport — 从引擎配置文件只读导入 MCP server（设置页「从引擎配置导入」）。
 * 只读解析：解析失败的条目跳过计数、源文件永不写回（引擎 live 配置只读政策）。
 * - codex：~/.codex/config.toml 的 [mcp_servers.*] 表（smol-toml 解析）；
 * - claude：~/.claude.json 顶层 mcpServers。
 * 导入条目默认仅勾选来源引擎（per-engine 显式布尔集，不静默扩权）。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as tomlParse } from 'smol-toml';

import type { McpImportResult } from '@shared/ipc';
import type { McpServerEntry, McpTransport } from '@shared/types';
import { validateMcpEntry } from '@shared/extensionRegistry';
import { codexHomeDir } from '../config/engineConfigs';
import { L } from '../i18n';
import { log } from '../log/logger';

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** string→string 字典提取（非字符串值静默跳过 —— 导入是尽力而为，源文件不动）。 */
function strDict(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** stdio 规格 → transport（command 必填；args/env 缺省补空）。 */
function stdioTransport(spec: Record<string, unknown>): McpTransport | undefined {
  if (typeof spec.command !== 'string' || !spec.command.trim()) return undefined;
  const args = Array.isArray(spec.args) ? spec.args.filter((a): a is string => typeof a === 'string') : [];
  return { type: 'stdio', command: spec.command, args, env: strDict(spec.env) };
}

/** 远程规格 → transport：claude 的 type:sse/http 与 codex 的 url（streamable http）。 */
function remoteTransport(spec: Record<string, unknown>): McpTransport | undefined {
  if (typeof spec.url !== 'string' || !/^https?:\/\//i.test(spec.url)) return undefined;
  const headers = strDict(spec.headers ?? spec.http_headers);
  return spec.type === 'sse'
    ? { type: 'sse', url: spec.url, headers }
    : { type: 'streamableHttp', url: spec.url, headers };
}

type ImportSourceEngine = 'codex' | 'claude';

const MCP_IMPORT_SPECS: Record<ImportSourceEngine, { file: () => string; extractTable: (raw: string) => unknown }> = {
  codex: {
    file: () => join(codexHomeDir(), 'config.toml'),
    extractTable: (raw) => (tomlParse(raw) as Record<string, unknown>).mcp_servers,
  },
  claude: {
    file: () => join(homedir(), '.claude.json'),
    extractTable: (raw) => (JSON.parse(raw) as Record<string, unknown>).mcpServers,
  },
};

function toEntry(name: string, spec: unknown, engine: ImportSourceEngine): McpServerEntry | null {
  if (!isRecord(spec)) return null;
  const transport = stdioTransport(spec) ?? remoteTransport(spec);
  if (!transport) return null;
  // 经统一校验函数过一遍（名字符集/url 形态），非法即丢弃计数。
  return validateMcpEntry({ id: randomUUID(), name, transport, engines: { [engine]: true } });
}

/** 只读导入入口：文件级错误返回 error；条目级失败计入 skipped。 */
export function importEngineMcpConfig(engine: ImportSourceEngine): McpImportResult {
  const spec = MCP_IMPORT_SPECS[engine];
  const file = spec.file();
  if (!existsSync(file)) return { entries: [], skipped: 0, error: L(`未找到配置文件：${file}`, `Config file not found: ${file}`) };
  try {
    const raw = readFileSync(file, 'utf8');
    const table: unknown = spec.extractTable(raw);
    if (!isRecord(table)) return { entries: [], skipped: 0 };
    const entries: McpServerEntry[] = [];
    let skipped = 0;
    for (const [name, spec] of Object.entries(table)) {
      const entry = toEntry(name, spec, engine);
      if (entry) entries.push(entry);
      else skipped++;
    }
    log.info('extension.mcp', 'engine config mcp imported (read-only)', { engine, imported: entries.length, skipped });
    return { entries, skipped };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn('extension.mcp', 'engine config mcp import parse failed', { engine, detail: msg });
    return { entries: [], skipped: 0, error: L(`配置解析失败：${msg}`, `Failed to parse config: ${msg}`) };
  }
}
