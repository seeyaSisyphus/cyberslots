/**
 * extensionRegistry — 统一扩展管理（skill / MCP）注册表的运行时校验 +
 * 内置条目合成。settings.json 可被手编，TS 类型不够：migrate()/set()
 * 逐条校验，非法条目丢弃（调用侧 log.warn + UI 计数提示），不阻塞启动。
 *
 * 本文件保持 dependency-free（纯函数，无 node 依赖），main / renderer 共用。
 */

import type {
  AppSettings,
  ManagedSkillEntry,
  McpEngineFlags,
  McpEngineId,
  McpServerEntry,
  McpTestResult,
  McpToolInfo,
  McpTransport,
  SkillEngineFlags,
  SkillProjectionRecord,
  SkillTargetId,
  VisionSettings,
} from './types';
import { LEGACY_ENGINE_ID_OMP_RPC } from './types';

/** MCP 可投影引擎（opencode/antigravity 无注入面，不入集；kimi 仅 ACP 通道）。
 *  omp 经 **host tools 桥**（`set_host_tools`）注入，注入面成立故入集。 */
// pi 的注入面 = 官方扩展 API `pi.registerMcpServer`（per-session、不落盘），
// 与 codex/claude/kimi/omp 同属「本程序可投影 MCP 注册表条目」的引擎。
export const MCP_ENGINE_IDS: McpEngineId[] = ['codex', 'kimi', 'omp', 'claude', 'pi'];

/** skill 投影目标（omp 暂不开放 —— 聚合引擎无本引擎目录，generic 通道待实测）。 */
export const SKILL_TARGET_IDS: SkillTargetId[] = ['codex', 'kimi', 'claude', 'opencode', 'generic'];

/** 内置 MCP server 名 —— src/main/infra/mcpServerScript.ts 的三域配置（server 名 /
 *  状态资源 / 文案）与预生成脚本都从这里取（单一真源，勿再各自硬编码）。 */
export const BUILTIN_MCP_SERVER_NAMES = {
  browser: 'cyberslots-browser',
  computer: 'cyberslots-computer',
  vision: 'cyberslots-vision',
} as const;

/** MCP server 名字符集：TOML bare key 子集（codex `-c mcp_servers.<name>.*` 直接拼键）。 */
const MCP_NAME_RE = /^[A-Za-z0-9][\w-]{0,63}$/;
/** skill 名 = 目录名：禁路径分隔符 / 上级穿越 / 点前缀。 */
const SKILL_NAME_RE = /^[A-Za-z0-9_-][\w.-]{0,63}$/;
/** SHA-256 hex（contentHash / 投影记录 hash）。 */
const HASH_RE = /^[0-9a-f]{64}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** string→string 字典校验（env/headers）：非字符串值或含换行的键即整条非法。 */
function strDict(v: unknown): Record<string, string> | undefined {
  if (!isRecord(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (!k || typeof val !== 'string' || /[\r\n]/.test(k)) return undefined;
    out[k] = val;
  }
  return out;
}

function transport(raw: unknown): McpTransport | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string') return undefined;
  if (raw.type === 'stdio') {
    if (typeof raw.command !== 'string' || !raw.command.trim()) return undefined;
    const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === 'string') : [];
    const env = raw.env === undefined ? {} : strDict(raw.env);
    if (!env) return undefined;
    return { type: 'stdio', command: raw.command, args, env };
  }
  if (raw.type === 'sse' || raw.type === 'streamableHttp') {
    if (typeof raw.url !== 'string' || !/^https?:\/\//i.test(raw.url)) return undefined;
    const headers = raw.headers === undefined ? {} : strDict(raw.headers);
    if (!headers) return undefined;
    return { type: raw.type, url: raw.url, headers };
  }
  return undefined;
}

function mcpEngines(raw: unknown): McpEngineFlags {
  if (!isRecord(raw)) return {};
  const out: McpEngineFlags = {};
  for (const id of MCP_ENGINE_IDS) if (typeof raw[id] === 'boolean') out[id] = raw[id] as boolean;
  // 退役引擎 id `omp-rpc` → `omp`（2026-10-21 正名）：存量条目/旧版移动端回传的
  // engines['omp-rpc'] 必须映射到 omp，否则「只给 oh-my-pi 勾选过」的 server 会被
  // 静默停用。当前键显式值优先（与 settings.migrate 的合并口径一致）；该映射同时
  // 覆盖 set() 通道（set 不跑 migrate）。
  if (raw[LEGACY_ENGINE_ID_OMP_RPC] === true && typeof raw.omp !== 'boolean') out.omp = true;
  return out;
}

function skillEngines(raw: unknown): SkillEngineFlags {
  if (!isRecord(raw)) return {};
  const out: SkillEngineFlags = {};
  for (const id of SKILL_TARGET_IDS) if (typeof raw[id] === 'boolean') out[id] = raw[id] as boolean;
  return out;
}

function projection(raw: unknown): SkillProjectionRecord | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.target !== 'string' || !SKILL_TARGET_IDS.includes(raw.target as SkillTargetId)) return null;
  if (typeof raw.path !== 'string' || !raw.path) return null;
  if (raw.method !== 'symlink' && raw.method !== 'copy') return null;
  if (typeof raw.hash !== 'string' || !HASH_RE.test(raw.hash)) return null;
  return { target: raw.target as SkillTargetId, path: raw.path, method: raw.method, hash: raw.hash };
}

/** MCP 名公共校验（CRUD 表单 / 导入共用）。 */
export function isValidMcpName(name: string): boolean {
  return MCP_NAME_RE.test(name);
}

/** skill 名公共校验（安装 / 重命名共用）：字符集合法且不含「..」穿越。 */
export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name) && !name.includes('..');
}

/** 单条 MCP 注册表条目校验；非法返回 null（调用侧丢弃 + warn，不阻塞启动）。 */
export function validateMcpEntry(raw: unknown): McpServerEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.name !== 'string' || !MCP_NAME_RE.test(raw.name)) return null;
  const t = transport(raw.transport);
  if (!t) return null;
  let disabledTools: string[] | undefined;
  if (raw.disabledTools !== undefined) {
    if (!Array.isArray(raw.disabledTools)) return null;
    disabledTools = raw.disabledTools.filter((x): x is string => typeof x === 'string' && !!x);
  }
  const lastTestStatus =
    raw.lastTestStatus === 'connected' ||
    raw.lastTestStatus === 'error' ||
    raw.lastTestStatus === 'disconnected' ||
    raw.lastTestStatus === 'timeout' ||
    raw.lastTestStatus === 'testing'
      ? (raw.lastTestStatus as McpTestResult['status'] | 'testing')
      : undefined;
  const lastTestError =
    typeof raw.lastTestError === 'string' && raw.lastTestError.trim()
      ? raw.lastTestError.slice(0, 500)
      : undefined;
  const lastTestAt =
    typeof raw.lastTestAt === 'number' && Number.isFinite(raw.lastTestAt) ? raw.lastTestAt : undefined;
  const tools = Array.isArray(raw.tools)
    ? (raw.tools as unknown[])
        .filter(
          (x): x is McpToolInfo =>
            !!x &&
            typeof x === 'object' &&
            typeof (x as McpToolInfo).name === 'string' &&
            !!((x as McpToolInfo).name as string).trim(),
        )
        .slice(0, 200)
        .map((x) => {
          const tool = x as McpToolInfo;
          return {
            name: tool.name.trim(),
            ...(typeof tool.description === 'string' && tool.description.trim()
              ? { description: tool.description.slice(0, 1000) }
              : {}),
            ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
          };
        })
    : undefined;
  return {
    id: raw.id,
    name: raw.name,
    transport: t,
    engines: mcpEngines(raw.engines),
    ...(disabledTools?.length ? { disabledTools } : {}),
    ...(lastTestStatus ? { lastTestStatus } : {}),
    ...(lastTestError ? { lastTestError } : {}),
    ...(lastTestAt !== undefined ? { lastTestAt } : {}),
    ...(tools && tools.length ? { tools } : {}),
  };
}

/** 单条托管 skill 注册表条目校验；非法返回 null。 */
export function validateSkillEntry(raw: unknown): ManagedSkillEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.name !== 'string' || !isValidSkillName(raw.name)) return null;
  if (typeof raw.description !== 'string') return null;
  if (typeof raw.contentHash !== 'string' || !HASH_RE.test(raw.contentHash)) return null;
  if (typeof raw.installedAt !== 'number' || !Number.isFinite(raw.installedAt)) return null;
  if (raw.projections !== undefined && !Array.isArray(raw.projections)) return null;
  const projections = (raw.projections ?? []).map(projection);
  if (projections.some((p) => p === null)) return null;
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    engines: skillEngines(raw.engines),
    contentHash: raw.contentHash,
    installedAt: raw.installedAt,
    projections: projections as SkillProjectionRecord[],
  };
}

export interface SanitizeResult<T> {
  entries: T[];
  /** 被丢弃的非法条数（含手编的 builtin 伪条目 —— 内置条目只按 flag 现合成）。 */
  dropped: number;
}

export function sanitizeMcpServerEntries(raw: unknown): SanitizeResult<McpServerEntry> {
  if (!Array.isArray(raw)) return { entries: [], dropped: 0 };
  const entries: McpServerEntry[] = [];
  let dropped = 0;
  for (const item of raw) {
    // builtin 伪条目不信任：内置条目由 builtinMcpEntries 按 flag 现合成，永不落盘。
    if (isRecord(item) && (item.builtin === 'browser' || item.builtin === 'computer')) {
      dropped++;
      continue;
    }
    const e = validateMcpEntry(item);
    if (e) entries.push(e);
    else dropped++;
  }
  return { entries, dropped };
}

export function sanitizeManagedSkillEntries(raw: unknown): SanitizeResult<ManagedSkillEntry> {
  if (!Array.isArray(raw)) return { entries: [], dropped: 0 };
  const entries: ManagedSkillEntry[] = [];
  let dropped = 0;
  for (const item of raw) {
    const e = validateSkillEntry(item);
    if (e) entries.push(e);
    else dropped++;
  }
  return { entries, dropped };
}

/** 内置 server 收编为注册表条目（仅数据与 UI 层）：只读展示、不参与投影计算
 *  （投影仍由 BrowserService/ComputerService/VisionService 原链路产生），
 *  browserUse/computerUse/vision.enabled flag 是启停的唯一事实源。现合成、
 *  永不落盘。engines 全量四引擎徽标（codex/kimi/omp/claude）仅作展示
 *  （实际注入面与 MCP_TOOL_SUPPORT 一致；kimi 仅 ACP 通道，omp 走 host
 *  tools 桥）。 */
export function builtinMcpEntries(
  settings: { browserUse?: unknown; computerUse: boolean; vision: VisionSettings },
): McpServerEntry[] {
  const engines: McpEngineFlags = { codex: true, kimi: true, 'omp': true, claude: true };
  const mk = (kind: 'browser' | 'computer' | 'vision', name: string): McpServerEntry => ({
    id: `builtin-${kind}`,
    name,
    transport: { type: 'stdio', command: '', args: [], env: {} },
    engines,
    builtin: kind,
  });
  return [
    mk('browser', BUILTIN_MCP_SERVER_NAMES.browser),
    mk('computer', BUILTIN_MCP_SERVER_NAMES.computer),
    ...(settings.vision.enabled ? [mk('vision', BUILTIN_MCP_SERVER_NAMES.vision)] : []),
  ];
}
