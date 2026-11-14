/**
 * workspaceTrust（cyberslots 侧统一信任门）——「打开项目/工作区即确认」。
 *
 * 各引擎信任模型参差，本服务统一收口：
 *   kimi        引擎原生：home 持久化 workspace-trust 文档，KAP REST
 *               GET/POST /v1/workspaces/{id}/trust；ACP 每次新进程启动读同一
 *               记录，故经 KAP 写入即两通道覆盖。桥由 SessionManager 注册
 *               （它持有 kapHost ，负责 KAP REST 调用）。
 *   codex       ~/.codex/config.toml [projects."<path>"] trust_level="trusted"；
 *               未决定 → 默认只读沙盒 + 项目本地配置/hooks 禁用。本服务直接
 *               读写该文件（官方 set_project_trust_level 同款格式，键优先 git
 *               仓库根，查找时 codex 按 cwd → project root → git root 命中）。
 *   claude      ~/.claude.json projects["<正斜杠路径>"].hasTrustDialogAccepted；
 *               headless（-p/管道，本程序的用法）完全不拦截，这里为行为一致
 *               与交互模式补写；检查按 claude 语义向祖先目录逐级命中。
 *   omp/opencode 引擎无信任概念（项目配置/扩展/MCP 无条件加载执行）——只有
 *               本程序的存储 + SessionManager.create 卡口在挡。
 *
 * 卡口在 SessionManager.create（引擎进程/会话创建前）；渲染层经
 * trust.check / trust.confirm IPC 走「先查 → 弹窗 → 确认写入 → 重试」。
 * 本程序存储（userData/trusted-dirs.json）为精确目录匹配（不做祖先继承，
 * 各引擎原生语义由各自检查提供）。
 */

import { app } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

import { parse as tomlParse } from 'smol-toml';

import type { EngineId } from '@shared/types';

import { codexHomeDir } from '../config/engineConfigs';
import { log } from '../log/logger';
import { reportPersistError, writeFileAtomicSync, writeJsonAtomicSync } from '../util/atomicFile';
import { pathKeyOf } from '../util/pathFlavor';

const execFileAsync = promisify(execFile);

/** create 卡口抛出的类型化错误 — IPC 序列化只留 message，渲染层靠前缀识别。 */
export class UntrustedWorkspaceError extends Error {
  static readonly PREFIX = 'UNTRUSTED_WORKSPACE';
  constructor(
    readonly engine: EngineId,
    readonly cwd: string,
  ) {
    super(`${UntrustedWorkspaceError.PREFIX}: ${engine}: ${cwd}`);
    this.name = 'UntrustedWorkspaceError';
  }
}

export interface TrustCheckResult {
  trusted: boolean;
  /** store = 本程序信任记录；engine = 引擎原生状态（含"引擎无概念"）；exempt = 免信任。 */
  source: 'store' | 'engine' | 'exempt';
}

export interface TrustConfirmResult {
  /** 引擎原生状态是否也写入成功（store-only 引擎恒 false）。 */
  propagated: boolean;
  /** 传播失败的可读原因（本程序记录已写，引擎侧未同步）。 */
  warning?: string;
}

/** kimi 引擎原生信任桥 — SessionManager 在构造时注册。check 返回 undefined = 未知。 */
export interface KimiTrustBridge {
  check(cwd: string): Promise<boolean | undefined>;
  confirm(cwd: string): Promise<void>;
}

/** 目录比较键（兼容导出）：唯一实现见 `util/pathFlavor.pathKeyOf`。 */
export { pathKeyOf as dirKey };

/** claude 的配置 key 风格（Node normalize + 正斜杠，保留大小写）。 */
function claudeKey(p: string): string {
  let s = resolve(p).split(sep).join('/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

async function gitRoot(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 5000 });
    const root = stdout.trim();
    return root || undefined;
  } catch {
    return undefined;
  }
}

interface TrustStoreShape {
  dirs: string[];
}

/** 解析 codex config.toml 里已存在的 [projects."..."] / [projects.'...'] 表头，返回原始路径。 */
function parseCodexProjectHeader(line: string): string | undefined {
  const m = line.match(/^\s*\[projects\.("(?:[^"\\]|\\.)*"|'[^']*')\]\s*$/);
  if (!m) return undefined;
  const raw = m[1];
  if (raw === undefined) return undefined;
  if (raw.startsWith("'")) return raw.slice(1, -1);
  // basic string：只解码 \" 与 \\（路径场景其余转义不会出现）。
  return raw.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

function claudeConfigFile(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  const legacy = join(dir, '.config.json');
  if (existsSync(legacy)) return legacy;
  return process.env.CLAUDE_CONFIG_DIR ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

export class TrustService {
  private dirs = new Set<string>(); // dirKey 集合（精确匹配）
  private loaded = false;
  private kimiBridge: KimiTrustBridge | undefined;

  setKimiTrustBridge(bridge: KimiTrustBridge): void {
    this.kimiBridge = bridge;
  }

  private file(): string {
    return join(app.getPath('userData'), 'trusted-dirs.json');
  }

  /** 懒加载：模块 import 可能早于 resolveUserDataDir()，首次用时才读盘。 */
  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(readFileSync(this.file(), 'utf8')) as TrustStoreShape;
      for (const d of parsed.dirs ?? []) this.dirs.add(pathKeyOf(d));
    } catch {
      /* 首跑无文件 / 损坏即从空集开始 */
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file()), { recursive: true });
      writeJsonAtomicSync(this.file(), { dirs: [...this.dirs] } satisfies TrustStoreShape);
    } catch (err) {
      reportPersistError('trust', this.file(), err);
    }
  }

  listTrusted(): string[] {
    this.ensureLoaded();
    return [...this.dirs];
  }

  async isTrusted(engine: EngineId, cwd: string): Promise<TrustCheckResult> {
    this.ensureLoaded();
    if (!cwd) return { trusted: true, source: 'exempt' };
    if (this.dirs.has(pathKeyOf(cwd))) return { trusted: true, source: 'store' };
    const native = await this.engineTrusted(engine, cwd).catch((err) => {
      log.warn('trust', 'engine trust check failed', { engine, cwd }, err instanceof Error ? err : undefined);
      return undefined;
    });
    if (native) {
      // 引擎侧已信任（如 TUI 里信任过）→ 收录进本程序存储，两边对齐免重复弹窗。
      this.dirs.add(pathKeyOf(cwd));
      this.save();
      return { trusted: true, source: 'engine' };
    }
    return { trusted: false, source: 'engine' };
  }

  async confirm(engine: EngineId, cwd: string): Promise<TrustConfirmResult> {
    this.ensureLoaded();
    this.dirs.add(pathKeyOf(cwd));
    this.save();
    try {
      const propagated = await this.propagate(engine, cwd);
      log.info('trust', 'workspace trusted', { engine, cwd, propagated });
      return { propagated };
    } catch (err) {
      log.warn('trust', 'engine trust propagation failed', { engine, cwd }, err instanceof Error ? err : undefined);
      return { propagated: false, warning: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * worktree 隔离创建的信任继承（G1）：调用方保证源目录已过 trust 门，
   * 这里把本程序自建的隔离检出路径静默落信任（含引擎原生传播）——
   * 否则 codex 对陌生路径默认只读沙盒，隔离会话里的 AI 无法写盘。
   * 逐目标尽力而为，单点失败不阻断其余（confirm 内部已不抛传播错）。
   */
  async inheritTrusted(engine: EngineId, targets: string[]): Promise<void> {
    for (const t of targets) {
      if (!t) continue;
      try {
        await this.confirm(engine, t);
      } catch (err) {
        log.warn('trust', 'worktree trust inherit failed', { engine, target: t }, err instanceof Error ? err : undefined);
      }
    }
  }

  /** 引擎原生信任状态：undefined = 无面/未知。 */
  private async engineTrusted(engine: EngineId, cwd: string): Promise<boolean | undefined> {
    return ENGINE_TRUST_DRIVERS[engine]?.read({ kimiBridge: this.kimiBridge }, cwd);
  }

  /** 把信任写入引擎原生状态；返回是否真正落到了引擎侧。 */
  private async propagate(engine: EngineId, cwd: string): Promise<boolean> {
    return (await ENGINE_TRUST_DRIVERS[engine]?.write({ kimiBridge: this.kimiBridge }, cwd)) ?? false;
  }
}

export const trustService = new TrustService();

interface TrustDriverDeps {
  kimiBridge?: KimiTrustBridge;
}

type EngineTrustDriver = {
  read: (deps: TrustDriverDeps, cwd: string) => Promise<boolean | undefined>;
  write: (deps: TrustDriverDeps, cwd: string) => Promise<boolean>;
};

const ENGINE_TRUST_DRIVERS: Record<EngineId, EngineTrustDriver | undefined> = {
  kimi: {
    read: (d, cwd) => d.kimiBridge?.check(cwd) ?? Promise.resolve(undefined),
    write: async (d, cwd) => {
      if (!d.kimiBridge) return false;
      await d.kimiBridge.confirm(cwd);
      return true;
    },
  },
  codex: {
    read: (_d, cwd) => codexTrusted(cwd),
    write: async (_d, cwd) => {
      await codexTrustWrite(cwd);
      return true;
    },
  },
  claude: {
    read: (_d, cwd) => claudeTrusted(cwd),
    write: async (_d, cwd) => {
      await claudeTrustWrite(cwd);
      return true;
    },
  },
  omp: undefined,
  opencode: undefined,
  dsh: undefined,
  pi: undefined,
  antigravity: undefined,
  qoder: undefined,
};

// ------------------------------------------------------------------ codex

async function codexTrusted(cwd: string): Promise<boolean | undefined> {
  const file = join(codexHomeDir(), 'config.toml');
  if (!existsSync(file)) return false;
  let projects: Record<string, { trust_level?: string }> | undefined;
  try {
    const parsed = tomlParse(readFileSync(file, 'utf8')) as { projects?: Record<string, { trust_level?: string }> };
    projects = parsed.projects;
  } catch {
    return undefined;
  }
  if (!projects) return false;
  // codex 查找语义：cwd → project root → git repo root；Windows 键小写化。
  const keys = new Set([pathKeyOf(cwd)]);
  const root = await gitRoot(cwd);
  if (root) keys.add(pathKeyOf(root));
  for (const [k, v] of Object.entries(projects)) {
    if (keys.has(pathKeyOf(k)) && v?.trust_level === 'trusted') return true;
  }
  return false;
}

async function codexTrustWrite(cwd: string): Promise<void> {
  const root = (await gitRoot(cwd)) ?? cwd;
  const keyPath = resolve(root);
  const file = join(codexHomeDir(), 'config.toml');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const lines = text.split('\n');

  // 已有该项目的表 → 表内替换/插入 trust_level；否则文件末尾追加新表。
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    const parsed = parseCodexProjectHeader(line);
    if (parsed === undefined || pathKeyOf(parsed) !== pathKeyOf(keyPath)) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l !== undefined && /^\s*\[/.test(l)) {
        end = j;
        break;
      }
    }
    const trustIdx = lines.findIndex((l, idx) => idx > i && idx < end && /^\s*trust_level\s*=/.test(l));
    if (trustIdx !== -1) lines[trustIdx] = 'trust_level = "trusted"';
    else lines.splice(i + 1, 0, 'trust_level = "trusted"');
    writeFileAtomicSync(file, lines.join('\n'));
    return;
  }

  const tomlKey = keyPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const block = `[projects."${tomlKey}"]\ntrust_level = "trusted"\n`;
  const next = text && !text.endsWith('\n') ? `${text}\n\n${block}` : `${text}${text ? '\n' : ''}${block}`;
  mkdirSync(codexHomeDir(), { recursive: true });
  writeFileAtomicSync(file, next);
}

// ------------------------------------------------------------------ claude

function readClaudeJson(): Record<string, unknown> | undefined {
  const file = claudeConfigFile();
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function claudeTrusted(cwd: string): Promise<boolean> {
  const obj = readClaudeJson();
  const projects = (obj?.projects ?? {}) as Record<string, { hasTrustDialogAccepted?: boolean }>;
  // claude 语义：从 cwd 向祖先逐级命中任一 hasTrustDialogAccepted: true。
  let key = pathKeyOf(cwd);
  for (;;) {
    for (const [k, v] of Object.entries(projects)) {
      if (pathKeyOf(k) === key && v?.hasTrustDialogAccepted === true) return true;
    }
    const parent = dirname(key);
    if (parent === key || parent === '.' || parent === '/') return false;
    key = parent;
  }
}

async function claudeTrustWrite(cwd: string): Promise<void> {
  const root = (await gitRoot(cwd)) ?? cwd;
  const key = claudeKey(root); // claude 自己以 git 根为 key
  const file = claudeConfigFile();
  const obj = readClaudeJson() ?? {};
  const projects = ((obj.projects ?? {}) ?? {}) as Record<string, Record<string, unknown>>;
  projects[key] = { ...(projects[key] ?? {}), hasTrustDialogAccepted: true };
  obj.projects = projects;
  writeJsonAtomicSync(file, obj);
}
