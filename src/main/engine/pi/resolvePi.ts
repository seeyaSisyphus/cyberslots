/**
 * resolvePi — Pi CLI（`@earendil-works/pi-coding-agent`）的定位、版本门与 spawn 环境。
 *
 * 协议知识留在这里（红线 11「差异三分类」的**参数化注入**）：
 *   · 跑哪条版本命令（`pi --version` → 裸版本号一行）；
 *   · 最低支持版本（1.4.0：`agent_settled` / `prompt.disposition` /
 *     `get_available_thinking_levels` / delta-only `message_update` 等本适配器依赖的
 *     协议面都在这一版定型）；
 *   · 安装形态与升级目标（npm 全局包 / PATH 裸命令）。
 * 状态机（成功缓存 / 失败 TTL / 入参变化作废 / 同键 in-flight 去重）一律走共享件
 * `../cliVersionProbe`，本文件不写第二份。
 *
 * 运行环境：Pi 1.4.0 要求 Node ≥ 22.19.0，Electron 内置 Node 版本不足 —— 与 kimi
 * 同款，npm 形态必须用**系统 Node**（`resolveSystemNode('PI_NODE')`）启动其 cli.js；
 * 找不到系统 Node 时给出可行动错误，不静默降级到内置 Node（那会在引擎里炸出
 * 语法/API 不支持，且错误看起来像「Pi 坏了」）。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { PiConfigModelView, PiConfigSnapshot } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compareVersions, newestNpmPackage } from '../npmGlobal';
import { createCliVersionProbe } from '../cliVersionProbe';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import { resolveSystemNode } from '../systemNode';
import { getPiCatalog } from './piCatalog';
import type { SpawnSpec } from '../kimi/resolveKimi';

/** 官方包名（1.x 起由 `@mariozechner/*` 迁到 `@earendil-works/*`；旧包已 deprecated）。 */
export const PI_NPM_PACKAGE = '@earendil-works/pi-coding-agent';

/** 最低支持版本：本适配器依赖的协议面（`agent_settled` / disposition /
 *  `get_available_thinking_levels` / delta-only `message_update`）自 1.4.0 起齐全。
 *  更旧的版本**显式拒绝并给可行动升级提示**（不是「静默降级成少事件」）。 */
export const PI_MIN_VERSION = '1.4.0';

export interface PiSpawnSpec extends SpawnSpec {
  /** 安装形态（升级定位用；与 spawn 路径同一份解析结果）。 */
  installType: CliInstallType;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

/** 定位 Pi CLI 并产出 spawn spec（不 spawn）。
 *
 *  顺序：显式设置路径 → npm 全局包（**取最高版本**，跨多根）→ PATH 裸命令。
 *  刻意**不**读 `~/.pi` 的任何文件：本程序只经官方 CLI 面与 Pi 交互。 */
export function resolvePiCli(extraArgs: string[], explicitPath?: string): PiSpawnSpec {
  const explicit = explicitPath?.trim();
  if (explicit && isFile(explicit)) {
    return { command: explicit, args: extraArgs, label: explicit, installType: classifyEntry(explicit) };
  }
  const hit = newestNpmPackage(PI_NPM_PACKAGE);
  if (hit) {
    const cliJs = join(hit.packageRoot, 'dist', 'bundle', 'cli.js');
    if (isFile(cliJs)) {
      const node = resolveSystemNode('PI_NODE');
      if (!node) {
        throw new Error(
          L(
            `Pi 需要 Node.js ≥ 22.19.0，但本机未找到系统 Node（可用环境变量 PI_NODE 指定）。请安装 Node 22+ 后重试。`,
            `Pi requires Node.js ≥ 22.19.0, but no system Node was found (set PI_NODE to override). Install Node 22+ and retry.`,
          ),
        );
      }
      return {
        command: node,
        args: [cliJs, ...extraArgs],
        label: `node ${cliJs}`,
        installType: 'npm',
      };
    }
  }
  // PATH 形态：裸命令名交给 shell（Windows 上是 pi.cmd；POSIX 上是 shebang 脚本）。
  return { command: 'pi', args: extraArgs, label: 'pi (PATH)', shell: true, installType: 'path' };
}

/** 设置页快照用的可执行路径（找不到返回 undefined；不 spawn）。 */
export function findPiBinary(explicitPath?: string): string | undefined {
  try {
    const spec = resolvePiCli([], explicitPath);
    if (spec.installType === 'path') return undefined;
    return spec.command === 'pi' ? undefined : spec.command;
  } catch {
    return undefined;
  }
}

/** spawn 环境：透传用户环境（含其 Pi 凭据/配置路径）。
 *
 *  **不写、不改** `PI_CODING_AGENT_DIR`：用户自己的 `~/.pi/agent`（凭据、models.json、
 *  settings.json）由 Pi 自己读写；本程序只经 RPC 的**会话级**通道改模型/档位
 *  （1.4.0 的 `set_model` / `set_thinking_level` 默认 `persist:false`，不落全局）。 */
export function piSpawnEnv(): NodeJS.ProcessEnv {
  return { ...process.env };
}

/** 版本探测（共享状态机；缓存键 = 显式 CLI 路径）。 */
const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => resolvePiCli(['--version'], explicitPath),
  timeoutMs: 10_000,
  // `pi --version` 输出裸版本号（`1.4.0`）；容忍前后空白与 `v` 前缀。
  parse: (out) => out.trim().match(/^v?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)/)?.[1],
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
});

/** 同步探测（会话启动路径）。 */
export function probePiVersion(explicitPath?: string): string | undefined {
  return cliProbe.version(explicitPath);
}

/** 异步探测（设置页快照；不阻塞主进程事件循环）。 */
export function probePiVersionAsync(explicitPath?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitPath);
}

/** 进程级目录缓存 → 快照投影（无活会话拉过目录时为空数组 —— 不编造）。 */
function piModelViews(): PiConfigModelView[] {
  return (getPiCatalog()?.models ?? []).map((m) => ({
    slug: m.slug,
    provider: m.provider,
    modelID: m.modelID,
    displayName: m.displayName,
    contextWindow: m.contextWindow,
    reasoning: m.reasoning,
    efforts: m.thinkingLevels,
    defaultEffort: m.defaultEffort,
  }));
}

/** 只读快照（设置页「引擎版本」行 / 可用性判定 / 渲染层窗口与档位投影）。 */
export function readPiSnapshot(explicitPath?: string): PiConfigSnapshot {
  const cliPath = findPiBinary(explicitPath);
  const version = probePiVersion(explicitPath);
  const models = piModelViews();
  return {
    installed: !!(cliPath || version),
    version,
    cliPath: cliPath ?? explicitPath?.trim() ?? undefined,
    ...(models.length ? { models } : {}),
  };
}

export async function readPiSnapshotAsync(explicitPath?: string): Promise<PiConfigSnapshot> {
  const cliPath = findPiBinary(explicitPath);
  const version = await probePiVersionAsync(explicitPath);
  const models = piModelViews();
  return {
    installed: !!(cliPath || version),
    version,
    cliPath: cliPath ?? explicitPath?.trim() ?? undefined,
    ...(models.length ? { models } : {}),
  };
}

/** 版本门：低于 1.4.0 给**可行动**错误（而不是让适配器在缺事件的状态下静默跑）。
 *
 *  未知版本（探测失败但 CLI 能起）**放行**：探针失败不等于版本旧，硬拒会把
 *  「PATH 里有 pi 但 `--version` 输出格式变了」误判成不可用。 */
export function assertPiProtocolVersion(version: string | undefined): void {
  if (!version) return;
  if (compareVersions(version, PI_MIN_VERSION) >= 0) return;
  log.warn('engine.pi', 'unsupported pi CLI version', { version, min: PI_MIN_VERSION });
  throw new Error(
    L(
      `Pi CLI 版本过旧（${version}，最低 ${PI_MIN_VERSION}）。请升级：npm i -g ${PI_NPM_PACKAGE}（或运行 pi update self）`,
      `Pi CLI is too old (${version}, minimum ${PI_MIN_VERSION}). Upgrade with: npm i -g ${PI_NPM_PACKAGE} (or run pi update self)`,
    ),
  );
}

/** 会话文件根目录（本程序自持；**不落**用户的 `~/.pi/agent/sessions`）。
 *
 *  理由：会话文件含完整对话与工具输出，属于本应用数据；放 userData 既符合
 *  「程序数据归程序」，也避免与用户在终端里跑的 pi 会话互相污染（同名 id/清理策略）。
 *  Pi 的 `--session-dir` 优先级最高（高于 `PI_CODING_AGENT_SESSION_DIR` 与 settings）。 */
export function piSessionsDir(userDataDir: string): string {
  return join(userDataDir, 'pi-sessions');
}

/** Pi 的全局 agent 目录（只用于**展示/诊断**，本程序不读写其中文件）。 */
export function piAgentDir(): string {
  return join(homedir(), '.pi', 'agent');
}

// ------------------------------------------------------------- MCP 注入扩展

/** 逐会话 MCP 服务器注册（官方扩展 API `pi.registerMcpServer`）。
 *
 *  为什么走扩展而不是写配置文件：1.4.0 的 MCP 配置面只有 `~/.pi/agent/mcp.json`
 *  （**用户全局**，本程序不写）与 `.pi/mcp.json`（项目级，需 project trust，且会在
 *  用户仓库里落文件）。官方文档明示扩展可在**当前会话**注册服务器且「不保存」
 *  （`docs/extensions.md#mcp-servers`）——这正是本程序需要的 per-session 注入面。
 *
 *  ⚠ 只注册 CyberSlots 自己的 browser/computer/vision 工具服务；**不注入任何审批/
 *  权限扩展**（Pi 核心没有权限面，用扩展假装有会改变用户项目里 pi 的安全语义）。 */
const MCP_EXTENSION_FILE = 'cyberslots-mcp.mjs';
/** 服务器配置经环境变量传入（扩展与宿主同一进程，env 是最小通道）。 */
export const PI_MCP_ENV = 'CYBERSLOTS_PI_MCP_SERVERS';

export interface PiMcpServerSpec {
  name: string;
  config: Record<string, unknown>;
}

/** 生成（覆盖写）MCP 注册扩展，返回其绝对路径。 */
export function writePiMcpExtension(dir: string): string {
  const path = join(dir, MCP_EXTENSION_FILE);
  const body = `// Generated by CyberSlots. Registers per-session MCP servers through the
// official extension API (pi.registerMcpServer). Regenerating this file is safe.
export default function cyberslotsMcp(pi) {
  // 聚合载荷含**所有**服务的凭据/请求头；官方 MCP stdio 传输默认继承宿主
  // process.env（packages/mcp/src/transports/stdio.ts 的 {...process.env, ...env}），
  // 故必须在任何 MCP 子进程创建前把它从环境里删除，否则任一 server 都能读到
  // 其它服务的 token。扩展工厂在 session_start（MCP 连接时机）之前执行。
  const raw = process.env.${PI_MCP_ENV};
  delete process.env.${PI_MCP_ENV};
  if (!raw) return;
  // 载荷由本程序生成；解析失败即本程序的 bug —— 让它抛出（Pi 会报 extension_error，
  // 本端映射为系统公告 + compatAudit），不静默退化成「没有工具」。
  const servers = JSON.parse(raw);
  if (!servers || typeof servers !== 'object') return;
  for (const [name, config] of Object.entries(servers)) {
    pi.registerMcpServer(name, config);
  }
}
`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, body, 'utf8');
  return path;
}
