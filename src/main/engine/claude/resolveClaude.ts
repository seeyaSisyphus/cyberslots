/**
 * Locates the Claude Code CLI (`claude`) and produces a spawn spec.
 *
 * Claude Code 在 Windows 上多为 npm 全局安装（2.x 起为 native 包：
 * node_modules\@anthropic-ai\claude-code\bin\claude.exe；1.x 旧装是
 * cli.js + claude.cmd shim）或 native 安装（`claude install`）落
 * %LOCALAPPDATA%\Programs 或用户自定义目录并入 PATH。
 * 解析优先：显式路径 → npm 全局 cli.js（用自带 Node 直跑，绕开 .cmd shim）
 * → PATH shim（claude，shell=true — .cmd 在 Node 20.12+ 需 shell）。
 *
 * 认证真源是 CLI 自身（`claude login` 的 OAuth token 存 keychain，或
 * ANTHROPIC_API_KEY 环境变量）；本程序永不读写凭据，只静态探测布尔态。
 */

import { spawnSync } from 'node:child_process';

import { spawnProbe } from '../spawnProbe';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ClaudeConfigSnapshot } from '@shared/types';
import type { SpawnSpec } from '../kimi/resolveKimi';
import { newestNpmPackage } from '../npmGlobal';

/** 判定入口是否为 JS 脚本（需用 Node 直跑）。 */
function isJsEntry(p: string): boolean {
  return /\.(mjs|cjs|js)$/i.test(p);
}

export function resolveClaudeCli(extraArgs: string[], explicitEntry?: string): SpawnSpec {
  // 用户自定义启动命令/路径（设置页）— 一旦非空就优先且始终采纳，
  // 不再回落自动探测（否则用户会困惑为何设了却没生效）。
  const custom = explicitEntry?.trim();
  if (custom) {
    // 1) 已存在的文件路径：JS 脚本走 Node，.cmd/.bat 走 shell，其余（.exe/native）直跑。
    if (existsSync(custom)) {
      if (isJsEntry(custom)) {
        return { command: process.execPath, args: [custom, ...extraArgs], label: `node ${custom}` };
      }
      const needsShell = /\.(cmd|bat)$/i.test(custom);
      return { command: custom, args: extraArgs, label: custom, shell: needsShell };
    }
    // 2) 非现有文件：当作 PATH 上的命令名（如 `cc`、`cc.cmd`），经 shell 解析。
    //    注：shell 别名（PowerShell Set-Alias / bash alias）不是可执行文件，
    //    spawn/cmd.exe 无法解析 — 需用真实可执行文件/shim 或完整路径。
    return { command: custom, args: extraArgs, label: `${custom} (custom)`, shell: true };
  }

  // 在所有 npm 全局根中挑最高版本的 @anthropic-ai/claude-code。
  // 1.x 是 cli.js；2.x 起原生包真身是 bin/claude.exe。
  const managed = newestNpmPackage('@anthropic-ai/claude-code');
  if (managed) {
    const cliJs = join(managed.packageRoot, 'cli.js');
    if (existsSync(cliJs)) {
      return { command: process.execPath, args: [cliJs, ...extraArgs], label: `node ${cliJs} (${managed.version})` };
    }
    const nativeExe =
      process.platform === 'win32' ? join(managed.packageRoot, 'bin', 'claude.exe') : undefined;
    if (nativeExe && existsSync(nativeExe)) {
      return { command: nativeExe, args: extraArgs, label: `${nativeExe} (${managed.version})` };
    }
  }

  // native 安装的常见落点（用户级）。
  const nativeCandidates = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'claude', 'claude.exe') : undefined,
    process.env.HOME ? join(process.env.HOME, '.local', 'bin', 'claude') : undefined,
    join(homedir(), '.local', 'bin', 'claude'),
  ].filter((p): p is string => !!p);
  for (const bin of nativeCandidates) {
    if (existsSync(bin)) return { command: bin, args: extraArgs, label: bin };
  }

  // 兑底：PATH shim（claude / claude.cmd）。shell=true 让 Windows 正确解析 .cmd。
  return { command: 'claude', args: extraArgs, label: 'claude (PATH)', shell: true };
}

/** Env for spawned claude processes.
 *  用自带 Node 跑 cli.js 时需 ELECTRON_RUN_AS_NODE=1；PATH shim/native 模式
 *  跑的是独立进程（系统 Node / 原生二进制），不设该变量以免污染其子进程环境。 */
export function claudeSpawnEnv(spec: SpawnSpec): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (spec.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  // 2.1.233 起 TaskCreate/Update/Get/List（+TodoWrite）在 Opus 4.8 / Sonnet 5 /
  // Fable 5 及更新模型上被官方移除（2.1.251 本机实测 init.tools 已无此族）——
  // 移除后 ClaudeAdapter 的 Task* → 计划面板投射在这些模型上静默失效。
  // 官方恢复开关 = CLAUDE_CODE_ENABLE_TODO_TOOLS=1（2.1.251 实测恢复有效）。
  // 用户显式配置优先：进程 env 已设则不覆盖；~/.claude/settings.json 的 env 段
  // 由 CLI 自身后读、天然压过进程 env，用户仍可在那里关掉。
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS ??= '1';
  return env;
}

let cachedVersion: string | null | undefined; // undefined=未探测 null=失败
let failedAt = 0; // 失败缓存 5 分钟（应用先启动、CLI 后安装，5 分钟内重新探测）
let probedEntry: string | undefined; // 上次探测的入口 — 自定义命令变化时自动重探
const PROBE_FAIL_TTL = 300_000;

function probeVersion(explicitEntry?: string): string | undefined {
  const entryKey = explicitEntry?.trim() || '';
  // 自定义启动命令改变 → 旧缓存作废，重新探测（否则设置改了也不生效）。
  if (entryKey !== probedEntry) {
    cachedVersion = undefined;
    failedAt = 0;
    probedEntry = entryKey;
  }
  if (typeof cachedVersion === 'string') return cachedVersion;
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return undefined;
  try {
    const spec = resolveClaudeCli(['--version'], explicitEntry);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10_000,
      env: claudeSpawnEnv(spec),
    });
    // 输出形如 `2.1.220 (Claude Code)`。
    const m = (res.stdout ?? '').trim().match(/(\d+\.\d+\.\d+)/);
    cachedVersion = m ? m[1] : null;
  } catch {
    cachedVersion = null;
  }
  if (cachedVersion === null) failedAt = Date.now();
  return cachedVersion ?? undefined;
}

/** /goal 斜杠命令可用性的版本门（goal 对接见 ClaudeAdapter 的 setGoal）。
 *  2.1.220（项目校对版本）的 init.slash_commands 已携带 goal 条目（
 *  scripts/probe-claude-goal.mjs 观察面），取 2.1.0 作保守门槛；确切最低
 *  版本以探针实测为准后再收紧。探测失败返回 true（不剥夺能力）——旧版
 *  最坏只是 /goal 当文本发送、无 Stop hook 续跑，无害降级；probe 有 10s
 *  超时与 5min 失败 TTL，不会反复阻塞。 */
export function claudeSupportsGoalCommand(explicitEntry?: string): boolean {
  const v = probeVersion(explicitEntry);
  if (!v) return true;
  const [maj = 0, min = 0] = v.split('.').map((p) => Number(p) || 0);
  return maj > 2 || (maj === 2 && min >= 1);
}

/** --forward-subagent-text 版本门：项目以 2.1.220 校对，2.1.197 实测报
 *  unknown option。未知版本保守放行（保持既有行为），已知旧版本剥掉 flag
 *  让老 CLI 仍可正常对话（子代理过程流退化为仅 tool_result/终态）。 */
export function claudeSupportsForwardSubagentText(explicitEntry?: string): boolean {
  const v = probeVersion(explicitEntry);
  if (!v) return true;
  const [maj = 0, min = 0, patch = 0] = v.split('.').map((p) => Number(p) || 0);
  return maj > 2 || (maj === 2 && (min > 1 || (min === 1 && patch >= 220)));
}

/** CLAUDE_CODE_SUBAGENT_MODEL 语义版本门：2.1.251 起从「覆盖一切子代理模型」
 *  改为「仅作默认」（角色定义的 model: 与显式 per-spawn model 优先于它 ——
 *  官方 changelog 实锤）。返回 true = 旧语义（覆盖一切，此时逐角色模型配置
 *  被压过、确有冲突值得警告）；false = 新语义（仅兜底默认，无冲突可报）。
 *  探测失败返回 true（保守保留旧警告：误报一条提示无害，漏报会让旧版用户的
 *  角色配置看似生效实则被覆盖）。 */
export function claudeSubagentModelOverridesAll(explicitEntry?: string): boolean {
  const v = probeVersion(explicitEntry);
  if (!v) return true;
  const [maj = 0, min = 0, patch = 0] = v.split('.').map((p) => Number(p) || 0);
  return maj < 2 || (maj === 2 && (min < 1 || (min === 1 && patch < 251)));
}


let versionProbe: Promise<string | undefined> | undefined;
function probeVersionAsync(explicitEntry?: string): Promise<string | undefined> {
  const entryKey = explicitEntry?.trim() || '';
  if (entryKey !== probedEntry) {
    cachedVersion = undefined;
    failedAt = 0;
    probedEntry = entryKey;
  }
  if (typeof cachedVersion === 'string') return Promise.resolve(cachedVersion);
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return Promise.resolve(undefined);
  versionProbe ??= (async () => {
    try {
      const spec = resolveClaudeCli(['--version'], explicitEntry);
      const res = await spawnProbe(spec, 10_000);
      // 输出形如 `2.1.220 (Claude Code)`。
      const m = res.stdout.trim().match(/(\d+\.\d+\.\d+)/);
      cachedVersion = m ? m[1] : null;
    } catch {
      cachedVersion = null;
    }
    if (cachedVersion === null) failedAt = Date.now();
    return cachedVersion ?? undefined;
  })().finally(() => {
    versionProbe = undefined;
  });
  return versionProbe;
}

type ClaudeAuthStatus = { loggedIn: boolean; authMethod: 'oauth' | 'apikey' | 'none' };

function parseAuthStatus(out: string, status: number | null): ClaudeAuthStatus {
  const text = out.trim();
  // 尽力从输出里抠出 JSON 段（老版本可能夹带其它行）。
  const jsonStart = text.indexOf('{');
  if (jsonStart >= 0) {
    const parsed = JSON.parse(text.slice(jsonStart)) as { loggedIn?: boolean; authMethod?: string };
    if (parsed.loggedIn) {
      const oauth = String(parsed.authMethod ?? '').toLowerCase().includes('oauth');
      return { loggedIn: true, authMethod: oauth ? 'oauth' : 'apikey' };
    }
  }
  // 无 JSON 但退出码 0 且输出含 logged in 字样 → 视为已登录（oauth）。
  if (status === 0 && /logged\s*in|authenticated/i.test(text)) return { loggedIn: true, authMethod: 'oauth' };
  return { loggedIn: false, authMethod: 'none' };
}

/** 探测登录/认证方式：优先看 ANTHROPIC_API_KEY 环境变量（apikey），
 *  否则调 `claude auth status`（返回 JSON {loggedIn, authMethod}）。
 *  auth 子命令是较新版本才有，解析失败一律回落 none（不阻塞）。 */
function probeAuth(explicitEntry?: string): ClaudeAuthStatus {
  if (process.env.ANTHROPIC_API_KEY) return { loggedIn: true, authMethod: 'apikey' };
  try {
    const spec = resolveClaudeCli(['auth', 'status'], explicitEntry);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10_000,
      env: claudeSpawnEnv(spec),
    });
    return parseAuthStatus(res.stdout ?? '', res.status);
  } catch {
    /* auth 探测失败 — 回落 none */
  }
  return { loggedIn: false, authMethod: 'none' };
}

async function probeAuthAsync(explicitEntry?: string): Promise<ClaudeAuthStatus> {
  if (process.env.ANTHROPIC_API_KEY) return { loggedIn: true, authMethod: 'apikey' };
  try {
    const spec = resolveClaudeCli(['auth', 'status'], explicitEntry);
    const res = await spawnProbe(spec, 10_000);
    return parseAuthStatus(res.stdout, res.status);
  } catch {
    /* auth 探测失败 — 回落 none */
  }
  return { loggedIn: false, authMethod: 'none' };
}

/** Claude 别名槽位（alias → env 键后缀），Fable 与 sonnet/opus/haiku 同构。 */
const CLAUDE_ALIAS_KEYS: Array<[string, string]> = [
  ['sonnet', 'SONNET'],
  ['opus', 'OPUS'],
  ['haiku', 'HAIKU'],
  ['fable', 'FABLE'],
];

/** 环境键读取：settings.json 里可能写成小写（Windows 下进程环境不敏感），补一次不敏感回退。 */
function pickEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) return exact;
  const lower = key.toLowerCase();
  const hit = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return hit ? env[hit] : undefined;
}

/** readClaudeEnv 的 settings.env mtime 缓存：settings.json 未变时复用上次解析，
 *  避免用量聚合/视觉匹配等路径逐行重复读盘（resolveClaudeActualModelId 在
 *  usageRows 里按行调用）。进程环境每次现读，保证运行期 env 变化即时生效。 */
let claudeEnvCache: { mtimeMs: number; env: Record<string, string | undefined> } | undefined;

/** 读 ~/.claude/settings.json 的 env 段（settings env 覆盖进程环境变量，与 CLI 自身生效顺序一致）。 */
export function readClaudeEnv(): Record<string, string | undefined> {
  let settingsEnv: Record<string, string | undefined> = {};
  try {
    const file = join(homedir(), '.claude', 'settings.json');
    const stat = statSync(file);
    if (claudeEnvCache && claudeEnvCache.mtimeMs === stat.mtimeMs) {
      settingsEnv = claudeEnvCache.env;
    } else {
      const raw = readFileSync(file, 'utf8');
      // PowerShell 写的 settings.json 常带 UTF-8 BOM — JSON.parse 会直接报错，先剥掉。
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as { env?: Record<string, string | undefined> };
      settingsEnv = parsed.env ?? {};
      claudeEnvCache = { mtimeMs: stat.mtimeMs, env: settingsEnv };
    }
  } catch {
    /* 无 settings.json / 解析失败 → 仅进程环境 */
  }
  return { ...process.env, ...settingsEnv };
}

/** 自定义模型槽位实际模型 id：只取 ANTHROPIC_CUSTOM_MODEL_OPTION（NAME 仅用于展示，
 *  不下发）；未配置则无 custom 槽位。 */
export function resolveClaudeCustomModelId(): string | undefined {
  const id = pickEnv(readClaudeEnv(), 'ANTHROPIC_CUSTOM_MODEL_OPTION')?.trim();
  return id || undefined;
}

/** 单个别名槽位的映射：实际下发模型 id + 可选展示名。 */
export interface ClaudeAliasModelMapping {
  /** 实际下发模型 id（env MODEL/OPTION 原值；未映射 = 别名自身）。 */
  actualId: string;
  /** 自定义展示名（…_NAME 优先，回退实际 id）；未映射时为 undefined。 */
  label?: string;
}

/** 全部别名槽位 → {实际模型 id, 展示名} 的完整映射表（单次 env 读取，SSOT）。
 *  第三方网关用户常用 ANTHROPIC_DEFAULT_SONNET/OPUS/HAIKU/FABLE_MODEL 把别名
 *  重定向到自定义模型（可配套 …_MODEL_NAME 友好名），ANTHROPIC_MODEL（其次
 *  ANTHROPIC_DEFAULT_MODEL，2.1.236+）决定 default 档，
 *  ANTHROPIC_CUSTOM_MODEL_OPTION(_NAME) 决定 custom 档（未配置则无 custom 条目）。
 *  需要整表的场景（引擎快照 modelLabels/actualModels、视觉白名单按实际模型名
 *  识别）统一用它；单别名访问走 resolveClaudeActualModelId（本表的薄封装）。
 *  读 ~/.claude/settings.json 的 env 段，与 CLI 自身生效顺序一致；
 *  展示名不参与 spawn — 模型路由仍由 CLI 自身按 env 生效。 */
export function readClaudeAliasModelMap(): Record<string, ClaudeAliasModelMapping> {
  const env = readClaudeEnv();
  const out: Record<string, ClaudeAliasModelMapping> = {};
  for (const [alias, key] of CLAUDE_ALIAS_KEYS) {
    const model = pickEnv(env, `ANTHROPIC_DEFAULT_${key}_MODEL`)?.trim();
    // 映射回别名自身（如 haiku→haiku）= 未自定义，不出展示名。
    out[alias] =
      model && model !== alias
        ? { actualId: model, label: pickEnv(env, `ANTHROPIC_DEFAULT_${key}_MODEL_NAME`) || model }
        : { actualId: alias };
  }
  // custom 槽位：存在性/下发值只看 OPTION；展示名 NAME 优先，回退 OPTION。
  const custom = pickEnv(env, 'ANTHROPIC_CUSTOM_MODEL_OPTION')?.trim();
  if (custom) out.custom = { actualId: custom, label: pickEnv(env, 'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME')?.trim() || custom };
  const def = pickEnv(env, 'ANTHROPIC_MODEL')?.trim() || pickEnv(env, 'ANTHROPIC_DEFAULT_MODEL')?.trim();
  if (def) {
    // default 档若与某别名/custom 指向同一模型（或直接写着别名名 = 跟随该档），复用其展示名。
    const hit = Object.entries(out).find(([a, m]) => m.actualId === def || a === def);
    out.default = { actualId: def, label: hit?.[1].label ?? def };
  } else {
    out.default = { actualId: 'default' };
  }
  return out;
}

/** 把 claude 别名槽位解析为实际下发的模型 ID（readClaudeAliasModelMap 的单别名
 *  薄封装，供视觉 MCP 匹配等热路径；非别名/未配置原样返回）。
 *  claude 会话的 modelId 存的是别名（sonnet/opus/haiku/fable/default/custom），
 *  而非实际模型名 —— 名单按实际模型名精确匹配时需先解析。 */
export function resolveClaudeActualModelId(alias: string): string {
  return readClaudeAliasModelMap()[alias]?.actualId ?? alias;
}

/** Claude 模型 id 的窗口变体后缀剥离：CLI 对 1M beta 等变体会在 id 尾部带
 *  `[1M]` 类标记（result.modelUsage 的键实测为 `deepseek-flash[1M]` 形态）；
 *  比对模型身份（主模型窗口选取 / 习得窗口表查询）一律按基础 id。 */
export function claudeModelBaseId(id: string): string {
  const i = id.indexOf('[');
  return i > 0 ? id.slice(0, i) : id;
}

/** Claude 模型下拉可用槽位：内置别名（含 fable）+ 配置了自定义模型时追加 custom。 */
export function readClaudeModelSlugs(): string[] {
  return resolveClaudeCustomModelId()
    ? ['default', ...CLAUDE_ALIAS_KEYS.map(([alias]) => alias), 'custom']
    : ['default', ...CLAUDE_ALIAS_KEYS.map(([alias]) => alias)];
}

/** 静态只读快照（设置页展示用）：CLI 安装状态/版本 + 登录布尔态。永不写入。 */
function buildClaudeSnapshot(
  explicitEntry: string | undefined,
  version: string | undefined,
  auth?: ClaudeAuthStatus,
): ClaudeConfigSnapshot {
  const snap: ClaudeConfigSnapshot = { installed: false };
  try {
    const spec = resolveClaudeCli([], explicitEntry);
    snap.installed = version !== undefined;
    snap.version = version;
    // cliPath 展示：Node 跑 cli.js → 脚本路径；非 shell 直跑 → 命令；
    // shell 模式（.cmd/自定义命令名）→ 显示原始命令供诊断。
    snap.cliPath =
      spec.command === process.execPath ? spec.args[0] : spec.shell ? explicitEntry?.trim() || spec.command : spec.command;
    // 别名映射整表（SSOT：readClaudeAliasModelMap）→ 派生两个快照字段：
    // modelLabels 只含被网关重定向的槽位（全空 = undefined 回落内置别名展示）；
    // actualModels 是别名 → 实际下发模型 id（视觉白名单按实际模型名识别用，
    // 与运行时 resolveClaudeActualModelId 同源同值）。
    const map = readClaudeAliasModelMap();
    const labels: Record<string, string> = {};
    const actuals: Record<string, string> = {};
    for (const [alias, m] of Object.entries(map)) {
      if (m.label) labels[alias] = m.label;
      actuals[alias] = m.actualId;
    }
    snap.modelLabels = Object.keys(labels).length ? labels : undefined;
    snap.actualModels = actuals;
    if (snap.installed && auth) {
      snap.loggedIn = auth.loggedIn;
      snap.authMethod = auth.authMethod;
    }
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}

export function readClaudeSnapshot(explicitEntry?: string): ClaudeConfigSnapshot {
  const version = probeVersion(explicitEntry);
  const auth = version !== undefined ? probeAuth(explicitEntry) : undefined;
  return buildClaudeSnapshot(explicitEntry, version, auth);
}

/** UI 快照版：版本 + auth 探测均走异步 spawn，不阻塞 Electron 主进程。 */
export async function readClaudeSnapshotAsync(explicitEntry?: string): Promise<ClaudeConfigSnapshot> {
  const version = await probeVersionAsync(explicitEntry);
  const auth = version !== undefined ? await probeAuthAsync(explicitEntry) : undefined;
  return buildClaudeSnapshot(explicitEntry, version, auth);
}

/** 测试/重探用：清版本缓存。 */
export function resetClaudeProbeCache(): void {
  cachedVersion = undefined;
}
