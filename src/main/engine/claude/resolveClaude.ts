/**
 * Locates the Claude Code CLI (`claude`) and produces a spawn spec.
 *
 * Claude Code 在 Windows 上多为 npm 全局安装（2.x 起为 native 包：
 * node_modules\@anthropic-ai\claude-code\bin\claude.exe；1.x 旧装是
 * cli.js + claude.cmd shim）或 native 安装（`claude install`）落
 * %LOCALAPPDATA%\Programs 或用户自定义目录并入 PATH。
 * 解析优先：显式路径 → npm 全局 cli.js（用自带 Node 直跑，绕开 .cmd shim）
 * → native 安装 → PATH 真实文件。PATH 上的标准包管理器 shim 仅在不覆盖
 * 用户环境设置时解包，使命令行参数始终可按数组直传。
 *
 * 认证真源是 CLI 自身（`claude login` 的 OAuth token 存 keychain，或
 * ANTHROPIC_API_KEY 环境变量）；本程序永不读写凭据，只静态探测布尔态。
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

import { BoundedLruCache } from '@shared/boundedCache';
import { errorActualTypeOf } from '@shared/errorDetail';
import { CLAUDE_OFFICIAL_HOSTS, extractEndpointHost, sanitizePublicEndpointUrl } from '@shared/modelCatalog';
import type { ClaudeConfigSnapshot } from '@shared/types';
import { stripModelVariantSuffix } from '@shared/modelName';
import { builtinAgentEnvOverrides } from '@shared/subagentPresets';
import { L } from '../../i18n';
import {
  isRegularFile,
  isShimScript,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  stripSurroundingQuotes,
  unwrapPackageShim,
  type CliResolveFileSystem,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { classifyEntry } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';
import { EngineStartError } from '../engineError';
import { newestNpmPackage } from '../npmGlobal';
import { compareSemverTriplet, parseSemverTriplet } from '../semver';
import { spawnProbe } from '../spawnProbe';
import { parseClaudeAuthJsonTail, parseClaudeBomJson } from './dialect/wireParse';
import { claudeConfigDir } from './claudeHome';

export { resolveCommandOnPath } from '../../platform/cliExecutable';
export type { CliResolveFileSystem as ClaudeResolveFileSystem };
type ResolveClaudeOptions = CliResolveOptions;
export type { ResolveClaudeOptions };

export function unwrapClaudePackageShim(shimPath: string, opts: ResolveClaudeOptions = {}): string | undefined {
  return unwrapPackageShim(shimPath, opts);
}

export function resolveClaudeEntryFile(
  filePath: string,
  extraArgs: string[],
  opts: ResolveClaudeOptions = {},
): SpawnSpec {
  const resolved = resolveCliEntry(filePath, extraArgs, {
    ...opts,
    buildJsSpec: (realPath, args) => ({
      command: process.execPath,
      args: [realPath, ...args],
      label: `node ${realPath}`,
      shell: false,
    }),
  });
  if (!resolved) throw new Error(`Cannot resolve Claude CLI entry: ${filePath}`);
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    shell: resolved.shell,
    installType:
      isShimScript(resolved.realPath) && !resolved.unwrapped ? 'path' : classifyEntry(resolved.realPath),
  };
}

export function resolveClaudeCli(extraArgs: string[], explicitEntry?: string): SpawnSpec {
  return resolveClaudeCliWithOptions(extraArgs, explicitEntry);
}

export function resolveClaudeCliWithOptions(
  extraArgs: string[],
  explicitEntry?: string,
  opts: ResolveClaudeOptions = {},
): SpawnSpec {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  // 用户自定义启动命令/路径（设置页）— 一旦非空就优先且始终采纳，
  // 不再回落自动探测（否则用户会困惑为何设了却没生效）。
  const explicitTarget = resolveExplicitCliTarget(explicitEntry, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return resolveClaudeEntryFile(explicitTarget.path, extraArgs, opts);
    return {
      command: explicitTarget.path,
      args: extraArgs,
      label: `${explicitTarget.path} (custom)`,
      shell: explicitTarget.bare,
      installType: 'path',
    };
  }

  // 在所有 npm 全局根中挑最高版本的 @anthropic-ai/claude-code。
  // 1.x 是 cli.js；2.x 起原生包真身是 bin/claude.exe。
  const managed = newestNpmPackage('@anthropic-ai/claude-code');
  if (managed) {
    const cliJs = join(managed.packageRoot, 'cli.js');
    if (isRegularFile(cliJs, opts.fileSystem)) {
      return {
        command: process.execPath,
        args: [cliJs, ...extraArgs],
        label: `node ${cliJs} (${managed.version})`,
        installType: 'npm',
      };
    }
    // v2 包在**所有平台**的 bin 都是 `bin/claude.exe`（Linux/macOS 下是 ELF/Mach-O）。
    // 旧实现只在 win32 探测，POSIX 上会把 npm 安装误判成 PATH/原生。
    const nativeExe = join(managed.packageRoot, 'bin', 'claude.exe');
    if (isRegularFile(nativeExe, opts.fileSystem)) {
      return {
        command: nativeExe,
        args: extraArgs,
        label: `${nativeExe} (${managed.version})`,
        installType: 'npm',
      };
    }
  }

  // native 安装的常见落点（用户级）。Windows 新版 `claude install` 落在
  // `%USERPROFILE%\.local\bin\claude.exe`（旧候选只写了无扩展名的 `claude`，
  // 直接探测会漏，只能靠 PATH 兜底 → 被误报成「经 PATH 解析」）。
  const pathOps = platform === 'win32' ? win32 : posix;
  const homeDir = (platform === 'win32' ? pickEnv(env, 'USERPROFILE') || pickEnv(env, 'HOME') : env.HOME) || homedir();
  const localAppData = platform === 'win32' ? pickEnv(env, 'LOCALAPPDATA') : undefined;
  const nativeNames = platform === 'win32' ? ['claude.exe', 'claude'] : ['claude'];
  const nativeCandidates = [
    // 新版 `claude install` 的官方落点优先（旧安装器才会落在 Programs\claude）。
    ...nativeNames.map((name) => pathOps.join(homeDir, '.local', 'bin', name)),
    localAppData ? pathOps.join(localAppData, 'Programs', 'claude', 'claude.exe') : undefined,
  ].filter((p): p is string => !!p);
  for (const bin of nativeCandidates) {
    if (isRegularFile(bin, opts.fileSystem)) return { command: bin, args: extraArgs, label: bin, installType: 'native' };
  }

  const pathHit = resolveCommandOnPath('claude', opts);
  if (pathHit) return resolveClaudeEntryFile(pathHit, extraArgs, opts);

  return { command: 'claude', args: extraArgs, label: 'claude (PATH)', shell: true, installType: 'path' };
}

/** ProposeSkills（技能提案）的受控环境开关。
 *
 *  Claude Code 2.1.296 的 `ProposeSkillsTool.isEnabled()` 要求：
 *   ① `CLAUDE_CODE_SKILL_PROPOSALS` 显式开启；
 *   ② `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE` 非空；
 *   ③ **不继承** `CLAUDECODE` / `CLAUDE_CODE_CHILD_SESSION`（检测到这两个继承标记
 *      就视为「本进程是别人的子会话」，工具关闭）。
 *
 *  默认关闭。两个显式入口：
 *   - 用户自己设置 ①（进程 env 或 ~/.claude/settings.json 的 env 段）：保持旧透传语义，
 *     ② 仍须用户自行配置；
 *   - 应用设置 `claudeSkillProposals=true`：应用替用户注入 ①=1 与 ②=local（用户已显式
 *     设置则尊重用户值），并剥掉 ③ 的继承标记。
 *  用户显式 ①=0/false/off 永远优先于应用设置，应用不覆盖。CLI 构建工具注册表时读的是
 *  进程 env，settings.json 的 env 段此时尚未生效（2.1.296 探针实测），所以必须复制进
 *  spawn env。能力是否真的出现，仍须经受控探针确认（`system/init.tools` 是否含
 *  `propose_skills`），不得默认外推。 */
export const SKILL_PROPOSALS_ENV = 'CLAUDE_CODE_SKILL_PROPOSALS';
export const REMOTE_ENV_TYPE_ENV = 'CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE';
const INHERITED_CLAUDE_MARKERS = ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION'] as const;

/** 环境开关的真值判定（空串 / 0 / false / off / no = 关闭；其余非空 = 开启）。
 *  非字符串（用户把 "1" 写成数字 1 / 布尔 / null）一律按「未开启」防御，
 *  绝不让 `.trim()` 把会话启动炸成 TypeError。 */
function envSwitchOn(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'off' && v !== 'no';
}

/** 大小写不敏感删除 env 键（spawnEnv 继承自 process.env，可能是小写键）。 */
function deleteEnvKey(env: NodeJS.ProcessEnv, key: string): void {
  const lower = key.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) delete env[k];
  }
}

/**
 * Claude Code 本身对 settings.json 的 env 值比较宽容（数字会被字符串化），
 * 但本程序当前按字符串消费；遇到非字符串时抛类型化错误，让统一处理器出一张
 * 「本程序读取 Claude Code 配置失败」的卡，而不是裸 TypeError。
 */
function throwClaudeEnvType(key: string, value: unknown): never {
  const type = errorActualTypeOf(value);
  const customConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  const displayPath = customConfigDir ? join(customConfigDir, 'settings.json') : '~/.claude/settings.json';
  throw new EngineStartError(
    {
      source: 'client',
      cause: 'app',
      impact: 'blocking',
      phase: 'config',
      configStage: 'shape',
      code: 'claude.config.type',
      evidence: {
        sourceId: 'claude.settings',
        locator: 'file',
        displayPath,
        keyPath: `env.${key}`,
        actualType: type,
      },
    },
    L(`本程序读取 Claude Code 配置失败：env.${key} 的值类型是 ${type}`, `CyberSlots failed to read Claude Code config: env.${key} has type ${type}`),
  );
}

/** 供探针/状态 UI 复用的同一套读取与真值谓词（契约 450：单一真源）。 */
export function pickSkillProposalEnv(env: Record<string, string | undefined>): string | undefined {
  return pickEnv(env, SKILL_PROPOSALS_ENV);
}

export function isSkillProposalEnvOn(value: unknown): boolean {
  return envSwitchOn(value);
}

export function pickRemoteEnvironmentType(env: Record<string, string | undefined>): string | undefined {
  return pickEnv(env, REMOTE_ENV_TYPE_ENV);
}

/** 受控透传（纯函数，便于单测）：`effectiveEnv` 是「进程 env ∪ ~/.claude/settings.json
 *  的 env 段」（与 CLI 的生效顺序同源）。
 *
 *  优先级：用户显式关闭 > 用户显式开启 > 应用设置开启 > 默认关闭。
 *  - 用户显式 ①=0/false/off：原样返回，应用开关不覆盖；
 *  - 用户显式 ① 开启：复制用户值；`settingEnabled` 时缺 ② 补 `local`，否则保持旧语义；
 *  - 用户未设 ① 且 `settingEnabled`：注入 ①=1 + ②=local（用户已设 ② 则尊重用户值）；
 *  - 其余：一个变量都不碰。
 *
 *  返回同一个对象（就地修改）——调用方只在 spawn env 副本上操作。 */
export function applyClaudeSkillProposalPassthrough(
  spawnEnv: NodeJS.ProcessEnv,
  effectiveEnv: Record<string, string | undefined>,
  settingEnabled = false,
): NodeJS.ProcessEnv {
  const proposalSwitch: unknown = pickEnv(effectiveEnv, SKILL_PROPOSALS_ENV);
  if (proposalSwitch !== undefined && typeof proposalSwitch !== 'string') {
    throwClaudeEnvType(SKILL_PROPOSALS_ENV, proposalSwitch);
  }
  const userExplicit = proposalSwitch !== undefined;
  // 用户显式关闭优先于应用设置：必须把 spawnEnv 里继承的同名键也删掉，
  // 否则 process.env 的 1 会继续被 CLI 看到（settings env 对该变量不生效）。
  if (userExplicit && !envSwitchOn(proposalSwitch)) {
    deleteEnvKey(spawnEnv, SKILL_PROPOSALS_ENV);
    return spawnEnv;
  }
  const enabled = (userExplicit && envSwitchOn(proposalSwitch)) || (!userExplicit && settingEnabled);
  if (!enabled) return spawnEnv;
  spawnEnv[SKILL_PROPOSALS_ENV] = userExplicit ? (proposalSwitch as string) : '1';
  const remoteType: unknown = pickEnv(effectiveEnv, REMOTE_ENV_TYPE_ENV);
  if (remoteType !== undefined && typeof remoteType !== 'string') {
    throwClaudeEnvType(REMOTE_ENV_TYPE_ENV, remoteType);
  }
  if (typeof remoteType === 'string' && remoteType.trim()) spawnEnv[REMOTE_ENV_TYPE_ENV] = remoteType;
  else if (settingEnabled) spawnEnv[REMOTE_ENV_TYPE_ENV] = 'local';
  for (const key of INHERITED_CLAUDE_MARKERS) delete spawnEnv[key];
  return spawnEnv;
}

/** Env for spawned claude processes.
 *  用自带 Node 跑 cli.js 时需 ELECTRON_RUN_AS_NODE=1；PATH shim/native 模式
 *  跑的是独立进程（系统 Node / 原生二进制），不设该变量以免污染其子进程环境。 */
import { harnessEngineEnv } from '../../devHarness';

export function claudeSpawnEnv(spec: SpawnSpec, skillProposalsEnabled = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = harnessEngineEnv('claude', process.env);
  if (spec.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  // ProposeSkills 受控透传（见上方常量注释）：用户显式 env 优先，应用设置兜底。
  // readClaudeEnv() 合并 settings.json 的 env 段 —— 用户把开关写在那里也算显式设置。
  applyClaudeSkillProposalPassthrough(env, readClaudeEnv(), skillProposalsEnabled);
  // 2.1.233 起 TaskCreate/Update/Get/List（+TodoWrite）在 Opus 4.8 / Sonnet 5 /
  // Fable 5 及更新模型上被官方移除（2.1.251 本机实测 init.tools 已无此族）——
  // 移除后 ClaudeAdapter 的 Task* → 计划面板投射在这些模型上静默失效。
  // 官方恢复开关 = CLAUDE_CODE_ENABLE_TODO_TOOLS=1（2.1.251 实测恢复有效）。
  // 用户显式配置优先：进程 env 已设则不覆盖；~/.claude/settings.json 的 env 段
  // 由 CLI 自身后读、天然压过进程 env，用户仍可在那里关掉。
  env.CLAUDE_CODE_ENABLE_TODO_TOOLS ??= '1';
  return env;
}

/** spawn env = CLI 基础 env ⊕ 引擎内置代理开关（受控变量，见 ENGINE_BUILTIN_AGENTS.escapeEnv）。
 *  单独导出理由：合并语义是必须钉死的契约 —— **开关关闭 = 一个变量都不碰**（用户自己
 *  在进程 env / ~/.claude/settings.json 里配的同名变量保持原样），开启才写入受控变量；
 *  spawnProcess 只是调用它。 */
export function claudeSpawnEnvWithBuiltinSwitches(
  spec: SpawnSpec,
  switches: readonly string[] | undefined,
  skillProposalsEnabled = false,
): NodeJS.ProcessEnv {
  return { ...claudeSpawnEnv(spec, skillProposalsEnabled), ...builtinAgentEnvOverrides('claude', switches) };
}

/** 版本探测（缓存 / 失败 TTL / 入口变化作废 / 同步异步同源）收在共享件
 *  `../cliVersionProbe`；这里只留 claude 的协议知识：跑哪条命令、超时、env 表、
 *  版本串解析。 */
const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitEntry) => {
    const spec = resolveClaudeCli(['--version'], explicitEntry);
    return {
      command: spec.command,
      args: spec.args,
      shell: spec.shell ?? false,
      // claude 自己的 env 表（CLI 靠它决定可执行名与 1M 等开关）——须在 spawn 前求值。
      env: claudeSpawnEnv(spec),
    };
  },
  timeoutMs: 10_000,
  // 输出形如 `2.1.220 (Claude Code)` 或 `2.1.220-rc.1 (Claude Code)`（强制首尾边界与四段保留）。
  parse: (out) => parseCliSemverToken(out),
  // 自定义启动命令改变 → 旧缓存作废（否则设置改了也不生效）。
  cacheKey: (explicitEntry) => (explicitEntry ? stripSurroundingQuotes(explicitEntry.trim()).trim() : ''),
});

function probeVersion(explicitEntry?: string): string | undefined {
  return cliProbe.version(explicitEntry);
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
  const [maj, min] = parseSemverTriplet(v);
  return maj > 2 || (maj === 2 && min >= 1);
}

/** --forward-subagent-text 版本门：项目以 2.1.220 校对，2.1.197 实测报
 *  unknown option。未知版本保守放行（保持既有行为），已知旧版本剥掉 flag
 *  让老 CLI 仍可正常对话（子代理过程流退化为仅 tool_result/终态）。 */
export function claudeSupportsForwardSubagentText(explicitEntry?: string): boolean {
  const v = probeVersion(explicitEntry);
  if (!v) return true;
  return compareSemverTriplet(v, '2.1.220') >= 0;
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
  return compareSemverTriplet(v, '2.1.251') < 0;
}

function probeVersionAsync(explicitEntry?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitEntry);
}

type ClaudeAuthStatus = {
  loggedIn: boolean | undefined;
  authMethod: 'oauth' | 'apikey' | 'none' | 'unknown';
  probeState: 'fresh' | 'unknown';
};

const CLAUDE_AUTH_CACHE_SUCCESS_TTL_MS = 60_000;
const CLAUDE_AUTH_CACHE_NEGATIVE_TTL_MS = 15_000;
const claudeAuthCache = new BoundedLruCache<
  string,
  { at: number; status: ClaudeAuthStatus }
>({
  maxEntries: 32,
  maxBytes: 32 * 1024,
  sizeOf: () => 256,
});

async function statFpAsync(file: string): Promise<string> {
  try {
    const s = await statAsync(file);
    return `${Math.floor(s.mtimeMs)}:${s.size}`;
  } catch {
    return '0';
  }
}

function parseAuthStatus(out: string, status: number | null): ClaudeAuthStatus {
  const text = out.trim();
  // 尽力从输出里抠出 JSON 段（老版本可能夹带其它行）。
  const parsed = parseClaudeAuthJsonTail(text);
  if (parsed && typeof parsed.loggedIn === 'boolean') {
    if (!parsed.loggedIn) return { loggedIn: false, authMethod: 'none', probeState: 'fresh' };
    const method = String(parsed.authMethod ?? '').trim().toLowerCase();
    const oauth = method.includes('oauth') || method === 'claude.ai' || method === 'claudeai';
    return { loggedIn: true, authMethod: oauth ? 'oauth' : 'apikey', probeState: 'fresh' };
  }
  if (
    status === 0 &&
    !/\bnot\s+(?:logged\s+in|authenticated)\b/i.test(text) &&
    !/\b(?:logged\s+in|authenticated)\s*[:=]\s*(?:false|no|0)\b/i.test(text) &&
    /\b(?:logged\s+in|authenticated)\b/i.test(text)
  ) {
    return { loggedIn: true, authMethod: 'oauth', probeState: 'fresh' };
  }
  if (status !== 0 && !text) {
    return { loggedIn: undefined, authMethod: 'unknown', probeState: 'unknown' };
  }
  return { loggedIn: false, authMethod: 'none', probeState: 'fresh' };
}

/** 探测登录/认证方式：优先看 ANTHROPIC_API_KEY 环境变量（apikey），
 *  否则调 `claude auth status`（返回 JSON {loggedIn, authMethod}）。 */
function probeAuth(explicitEntry?: string): ClaudeAuthStatus {
  if (process.env.ANTHROPIC_API_KEY) return { loggedIn: true, authMethod: 'apikey', probeState: 'fresh' };
  try {
    const spec = resolveClaudeCli(['auth', 'status'], explicitEntry);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10_000,
      env: claudeSpawnEnv(spec),
    });
    if (res.error) return { loggedIn: undefined, authMethod: 'unknown', probeState: 'unknown' };
    return parseAuthStatus(res.stdout ?? '', res.status);
  } catch {
    /* auth 探测失败 — 返回 unknown（绝不负缓存为未登录） */
  }
  return { loggedIn: undefined, authMethod: 'unknown', probeState: 'unknown' };
}

async function probeAuthAsync(explicitEntry?: string, force = false): Promise<ClaudeAuthStatus> {
  if (process.env.ANTHROPIC_API_KEY) return { loggedIn: true, authMethod: 'apikey', probeState: 'fresh' };
  try {
    const spec = resolveClaudeCli(['auth', 'status'], explicitEntry);
    const env = claudeSpawnEnv(spec);
    const claudeDir = claudeConfigDir();
    const [settingsFp, credsFp] = await Promise.all([
      statFpAsync(join(claudeDir, 'settings.json')),
      statFpAsync(join(claudeDir, '.credentials.json')),
    ]);
    const cacheKey = [
      explicitEntry?.trim() ?? '',
      spec.command,
      spec.args.join('\u0001'),
      claudeDir,
      env.ANTHROPIC_API_KEY ? '1' : '0',
      env.ANTHROPIC_BASE_URL ?? '',
      env.ANTHROPIC_AUTH_TOKEN ? '1' : '0',
      env.CLAUDE_CODE_OAUTH_TOKEN ? '1' : '0',
      env.CLAUDE_CODE_USE_BEDROCK ?? '',
      env.CLAUDE_CODE_USE_VERTEX ?? '',
      env.AWS_PROFILE ?? '',
      env.ANTHROPIC_VERTEX_PROJECT_ID ?? '',
      settingsFp,
      credsFp,
    ].join('\0');
    if (!force) {
      const hit = claudeAuthCache.get(cacheKey);
      if (hit) {
        const ttl = hit.status.loggedIn === true ? CLAUDE_AUTH_CACHE_SUCCESS_TTL_MS : CLAUDE_AUTH_CACHE_NEGATIVE_TTL_MS;
        if (Date.now() - hit.at < ttl) return hit.status;
      }
    }
    const res = await spawnProbe({ ...spec, env }, 10_000);
    if (res.timedOut || res.aborted) {
      return { loggedIn: undefined, authMethod: 'unknown', probeState: 'unknown' };
    }
    const status = parseAuthStatus(res.stdout, res.status);
    // 仅缓存确定的 fresh 结论；unknown 绝不负缓存。
    if (status.probeState === 'fresh') {
      claudeAuthCache.set(cacheKey, { at: Date.now(), status });
    }
    return status;
  } catch {
    /* auth 探测失败 — 返回 unknown */
  }
  return { loggedIn: undefined, authMethod: 'unknown', probeState: 'unknown' };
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

/** 读取侧安全字符串化：数字/布尔按 CLI 语义转字符串；null/object 视为未配置。
 *  这样 `ANTHROPIC_MODEL: 123` 不会在 `.trim()` 处炸掉会话。 */
function asString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** readClaudeEnv 的 settings.env mtime 缓存：settings.json 未变时复用上次解析，
 *  避免用量聚合/视觉匹配等路径逐行重复读盘（resolveClaudeActualModelId 在
 *  usageRows 里按行调用）。进程环境每次现读，保证运行期 env 变化即时生效。 */
let claudeEnvCache: { file: string; mtimeMs: number; size: number; env: Record<string, string | undefined> } | undefined;

/** 只读 `$CLAUDE_CONFIG_DIR/settings.json`（缺省 `~/.claude/settings.json`）的 env 段（不合并进程 env；探针按来源分流用）。 */
export function readClaudeSettingsEnv(): Record<string, string | undefined> {
  try {
    const file = join(claudeConfigDir(), 'settings.json');
    const stat = statSync(file);
    if (
      claudeEnvCache &&
      claudeEnvCache.file === file &&
      claudeEnvCache.mtimeMs === stat.mtimeMs &&
      claudeEnvCache.size === stat.size
    ) {
      return claudeEnvCache.env;
    }
    const raw = readFileSync(file, 'utf8');
    // PowerShell 写的 settings.json 常带 UTF-8 BOM — JSON.parse 会直接报错，先剥掉。
    const parsed = parseClaudeBomJson<{ env?: Record<string, string | undefined> }>(raw);
    const env = parsed.env ?? {};
    claudeEnvCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, env };
    return env;
  } catch {
    /* 无 settings.json / 解析失败 → 清空陈旧缓存并回落空 settings env */
    claudeEnvCache = undefined;
    return {};
  }
}

/** 合并进程 env 与 settings env：settings 优先，且大小写不敏感地压掉进程同名键。
 *  否则 settings 写小写 `claude_code_skill_proposals: "0"`、进程有 uppercase 1 时，
 *  `pickEnv` 的精确键会先命中进程 1，用户的显式关闭被吞掉。 */
export function mergeClaudeEnv(
  processEnv: Record<string, string | undefined>,
  settingsEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...processEnv };
  for (const [key, value] of Object.entries(settingsEnv)) {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing !== key && existing.toLowerCase() === lower) delete merged[existing];
    }
    merged[key] = value;
  }
  return merged;
}

/** 读 settings env 并合并进程 env（settings 优先，与 CLI 自身生效顺序一致）。 */
export function readClaudeEnv(): Record<string, string | undefined> {
  return mergeClaudeEnv(process.env, readClaudeSettingsEnv());
}

/** 自定义模型槽位实际模型 id：只取 ANTHROPIC_CUSTOM_MODEL_OPTION（NAME 仅用于展示，
 *  不下发）；未配置则无 custom 槽位。 */
export function resolveClaudeCustomModelId(): string | undefined {
  const id = asString(pickEnv(readClaudeEnv(), 'ANTHROPIC_CUSTOM_MODEL_OPTION'))?.trim();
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
 *  需要整表的场景（引擎快照 modelLabels、运行时别名解析）统一用它；
 *  单别名访问走 resolveClaudeActualModelId（本表的薄封装）。
 *  读 ~/.claude/settings.json 的 env 段，与 CLI 自身生效顺序一致；
 *  展示名不参与 spawn — 模型路由仍由 CLI 自身按 env 生效。 */
function readClaudeAliasModelMapFromEnv(env: Record<string, string | undefined>): Record<string, ClaudeAliasModelMapping> {
  const out: Record<string, ClaudeAliasModelMapping> = {};
  for (const [alias, key] of CLAUDE_ALIAS_KEYS) {
    const model = asString(pickEnv(env, `ANTHROPIC_DEFAULT_${key}_MODEL`))?.trim();
    // 映射回别名自身（如 haiku→haiku）= 未自定义，不出展示名。
    out[alias] =
      model && model !== alias
        ? { actualId: model, label: asString(pickEnv(env, `ANTHROPIC_DEFAULT_${key}_MODEL_NAME`)) || model }
        : { actualId: alias };
  }
  // custom 槽位：存在性/下发值只看 OPTION；展示名 NAME 优先，回退 OPTION。
  const custom = asString(pickEnv(env, 'ANTHROPIC_CUSTOM_MODEL_OPTION'))?.trim();
  if (custom) out.custom = { actualId: custom, label: asString(pickEnv(env, 'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME'))?.trim() || custom };
  const def = asString(pickEnv(env, 'ANTHROPIC_MODEL'))?.trim() || asString(pickEnv(env, 'ANTHROPIC_DEFAULT_MODEL'))?.trim();
  if (def) {
    // default 档若与某别名/custom 指向同一模型（或直接写着别名名 = 跟随该档），复用其展示名。
    const hit = Object.entries(out).find(([a, m]) => m.actualId === def || a === def);
    out.default = { actualId: def, label: hit?.[1].label ?? def };
  } else {
    out.default = { actualId: 'default' };
  }
  return out;
}

export function readClaudeAliasModelMap(): Record<string, ClaudeAliasModelMapping> {
  return readClaudeAliasModelMapFromEnv(readClaudeEnv());
}

/** 把 claude 别名槽位解析为实际下发的模型 ID（readClaudeAliasModelMap 的单别名
 *  薄封装，供视觉 MCP 匹配等热路径；非别名/未配置原样返回）。
 *  claude 会话的 modelId 存的是别名（sonnet/opus/haiku/fable/default/custom），
 *  而非实际模型名 —— 名单按实际模型名精确匹配时需先解析。 */
export function resolveClaudeActualModelId(alias: string): string {
  if (alias !== 'default' && alias !== 'custom' && !CLAUDE_ALIAS_KEYS.some(([name]) => name === alias)) return alias;
  return readClaudeAliasModelMap()[alias]?.actualId ?? alias;
}

/** Claude 模型 id 的窗口变体后缀剥离：CLI 对 1M beta 等变体会在 id 尾部带
 *  `[1M]` 类标记（result.modelUsage 的键实测为 `deepseek-flash[1M]` 形态）；
 *  比对模型身份（主模型窗口选取 / 习得窗口表查询）一律按基础 id。
 *  **委托共享真源**（`@shared/modelName`）——展示侧（用量明细）剥的是同一个标记，
 *  两处各写一份必然漂移；本函数只是 claude 侧的语义化别名。 */
export function claudeModelBaseId(id: string): string {
  return stripModelVariantSuffix(id);
}

export type ClaudeOfficialModelFamily = 'sonnet' | 'opus' | 'haiku' | 'fable';

const OFFICIAL_CLAUDE_MODEL_RE = /(?:^|[.:/])claude-(?:[\d.-]+-)?(sonnet|opus|haiku|fable)(?:[-@.\d]|$)/i;

/** 从官方 Claude 完整模型 ID（含直连 / Bedrock `anthropic.claude-*` / Vertex `claude-*@...` 与 3.x/4.x 命名）
 *  提取家族别名；非官方模型或裸别名返回 undefined。 */
export function claudeOfficialModelFamily(modelId: string): ClaudeOfficialModelFamily | undefined {
  const base = claudeModelBaseId(modelId).trim();
  if (!base) return undefined;
  const m = OFFICIAL_CLAUDE_MODEL_RE.exec(base);
  return m?.[1]?.toLowerCase() as ClaudeOfficialModelFamily | undefined;
}

/** 是否为官方 Claude 模型 ID（用于 `default` 槽位在无网关重定向时的真/假漂移区分）。 */
export function isOfficialClaudeModelId(modelId: string): boolean {
  const base = claudeModelBaseId(modelId).trim();
  return /(?:^|[.:/])claude-/i.test(base);
}

/** Claude 模型下拉可用槽位：内置别名（含 fable）+ 配置了自定义模型时追加 custom。 */
export function readClaudeModelSlugs(): string[] {
  return resolveClaudeCustomModelId()
    ? ['default', ...CLAUDE_ALIAS_KEYS.map(([alias]) => alias), 'custom']
    : ['default', ...CLAUDE_ALIAS_KEYS.map(([alias]) => alias)];
}

function readClaudeCustomBaseUrlFromEnv(env: Record<string, string | undefined>): string | undefined {
  const raw = asString(pickEnv(env, 'ANTHROPIC_BASE_URL'));
  const host = extractEndpointHost(raw, { excludeOfficialHosts: CLAUDE_OFFICIAL_HOSTS });
  if (!host) return undefined;
  return sanitizePublicEndpointUrl(raw) || undefined;
}

/** Claude 非官方 `ANTHROPIC_BASE_URL` 脱敏 origin（官方 `api.anthropic.com` 或未配返回 undefined，绝不含凭据/路径/查询串）。 */
export function readClaudeCustomBaseUrl(): string | undefined {
  return readClaudeCustomBaseUrlFromEnv(readClaudeEnv());
}

/** 单次 env 读取同时解析 Claude 别名映射表与非官方自定义端点 origin（避免热路径两次 statSync + mergeClaudeEnv）。 */
export function readClaudeRuntimeDisplay(): {
  aliasMap: Record<string, ClaudeAliasModelMapping>;
  customBaseUrl?: string;
} {
  const env = readClaudeEnv();
  return {
    aliasMap: readClaudeAliasModelMapFromEnv(env),
    customBaseUrl: readClaudeCustomBaseUrlFromEnv(env),
  };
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
    const psFileIdx = /^powershell(?:\.exe)?$/i.test(spec.command) ? spec.args.indexOf('-File') : -1;
    const psFileArg = psFileIdx >= 0 ? spec.args[psFileIdx + 1] : undefined;
    const cleanExplicit = explicitEntry ? stripSurroundingQuotes(explicitEntry.trim()).trim() : '';
    // cliPath 展示：Node 跑 cli.js → 脚本路径；PowerShell 包装 .ps1 → 脚本路径；非 shell 直跑 → 命令；
    // shell 模式（.cmd/自定义命令名）→ 显示原始命令供诊断。
    snap.cliPath =
      spec.command === process.execPath
        ? spec.args[0]
        : psFileArg
          ? psFileArg
          : spec.shell
            ? cleanExplicit || spec.command
            : spec.command;
    // 别名映射整表与自定义端点单次 env 读取（SSOT）：
    // 只含被网关重定向的槽位（全空 = undefined 回落内置别名展示）。
    const { aliasMap, customBaseUrl } = readClaudeRuntimeDisplay();
    const labels: Record<string, string> = {};
    for (const [alias, m] of Object.entries(aliasMap)) {
      if (m.label) labels[alias] = m.label;
    }
    snap.modelLabels = Object.keys(labels).length ? labels : undefined;
    snap.customBaseUrl = customBaseUrl;
    if (snap.installed && auth) {
      snap.loggedIn = auth.loggedIn;
      snap.authMethod = auth.authMethod;
      snap.authProbeState = auth.probeState;
    } else if (!snap.installed && cliProbe.wasInconclusive(explicitEntry)) {
      snap.probeState = 'unknown';
      snap.authMethod = 'unknown';
      snap.authProbeState = 'unknown';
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
export async function readClaudeSnapshotAsync(
  explicitEntry?: string,
  opts?: { skipAuthProbe?: boolean; force?: boolean },
): Promise<ClaudeConfigSnapshot> {
  const version = await probeVersionAsync(explicitEntry);
  const auth: ClaudeAuthStatus | undefined =
    version === undefined
      ? undefined
      : opts?.skipAuthProbe
        ? process.env.ANTHROPIC_API_KEY
          ? { loggedIn: true, authMethod: 'apikey', probeState: 'fresh' }
          : { loggedIn: undefined, authMethod: 'unknown', probeState: 'unknown' }
        : await probeAuthAsync(explicitEntry, opts?.force);
  return buildClaudeSnapshot(explicitEntry, version, auth);
}

/** 测试/重探用：清版本缓存、auth 缓存与 settings env 缓存。 */
export function resetClaudeProbeCache(): void {
  claudeEnvCache = undefined;
  claudeAuthCache.clear();
  cliProbe.reset();
}
