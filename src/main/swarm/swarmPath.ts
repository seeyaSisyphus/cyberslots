/**
 * swarmPath — Antigravity 本地脑目录（`<appDataDir>/brain`）与原生 Swarm 目录的**只读**定位器。
 *
 * 物理布局：`<appDataDir>/brain/<engineSessionId>/.system_generated/swarm/`
 *   · 账号槽 1（默认）：`<HOME>/.gemini/antigravity-cli/brain/<id>/.system_generated/swarm`
 *   · 账号槽 N（N > 1）：`<userDataDir>/antigravity/accounts/slot-<N>/home/.gemini/antigravity-cli/brain/<id>/.system_generated/swarm`
 *   · 显式上下文（适配器运行时 / 单测）：支持直接按 `acpArgs`（`--gemini-dir` / `--app-data-dir`）与 `env` 解析。
 *
 * 安全红线：
 *   · 只 import 只读 fs API（`existsSync` / `readdirSync` / `realpathSync`），绝不建目录或写盘；
 *   · 会话与成员 id 严格匹配 `SAFE_BRAIN_SESSION_ID_RE`，禁止空字节、路径分隔符与 `..`；
 *   · 解析结果经 `realpathSync` 校验必须锚定在对应 `<appDataDir>/brain` 根下，拒绝会话目录本身或子项符号链接越界。
 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { isAntigravityAccountSlot, type AntigravityAccountSlotId } from '@shared/antigravity';
import { isPathWithinIdentity, pathIdentityKey, stripExtendedPathPrefix } from '../util/pathIdentity';

export const SAFE_BRAIN_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface SwarmResolveOptions {
  engineSessionId: string | undefined;
  accountSlot?: AntigravityAccountSlotId | number;
  userDataDir?: string;
  acpArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export function isValidSwarmSessionId(sessionId: string | undefined): sessionId is string {
  return Boolean(sessionId && SAFE_BRAIN_SESSION_ID_RE.test(sessionId) && !sessionId.includes('..'));
}

export function readCliFlagValue(args: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) continue;
    for (const name of names) {
      if (arg === name) {
        const next = args[i + 1];
        if (next && !next.startsWith('-')) return next;
      } else if (arg.startsWith(`${name}=`)) {
        const val = arg.slice(name.length + 1);
        if (val) return val;
      }
    }
  }
  return undefined;
}

export function resolveSwarmAppDataPath(
  acpArgs: readonly string[] = [],
  env?: NodeJS.ProcessEnv,
): string {
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
  const geminiDir =
    readCliFlagValue(acpArgs, ['--gemini-dir', '--gemini_dir']) ??
    (env?.GEMINI_HOME?.trim() || join(home, '.gemini'));
  const appDataDir =
    readCliFlagValue(acpArgs, ['--app-data-dir', '--app_data_dir']) ?? 'antigravity-cli';
  return isAbsolute(appDataDir) ? appDataDir : join(geminiDir, appDataDir);
}

/** 按槽位推导只读的 `acpArgs` / `env`（绝不触发 `accountPool` 建目录或改全局配置；供 Swarm 与转录读取共用）。 */
export function antigravityReadOnlySlotContext(
  slot: AntigravityAccountSlotId | number | undefined,
  userDataDir: string | undefined,
  baseEnv?: NodeJS.ProcessEnv,
): { acpArgs: string[]; env?: NodeJS.ProcessEnv } {
  if (!isAntigravityAccountSlot(slot) || slot === 1 || !userDataDir) {
    return { acpArgs: ['acp'], ...(baseEnv ? { env: baseEnv } : {}) };
  }
  const home = join(userDataDir, 'antigravity', 'accounts', `slot-${slot}`, 'home');
  const geminiDir = join(home, '.gemini');
  return {
    acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
    env: { ...(baseEnv ?? process.env), HOME: home, USERPROFILE: home, GEMINI_HOME: geminiDir },
  };
}

/** 枚举首选槽位、已落盘槽位及默认槽 1 的只读上下文（供 Swarm 与子代理转录回查共用）。 */
export function collectAntigravityReadOnlySlotContexts(
  preferredSlot: AntigravityAccountSlotId | number | undefined,
  userDataDir: string | undefined,
  baseEnv?: NodeJS.ProcessEnv,
): Array<{ acpArgs: string[]; env?: NodeJS.ProcessEnv }> {
  const orderedSlots: AntigravityAccountSlotId[] = [];
  const seenSlots = new Set<AntigravityAccountSlotId>();
  const pushSlot = (slot: AntigravityAccountSlotId | number | undefined): void => {
    const normalized: AntigravityAccountSlotId = isAntigravityAccountSlot(slot) ? slot : 1;
    if (seenSlots.has(normalized)) return;
    seenSlots.add(normalized);
    orderedSlots.push(normalized);
  };

  pushSlot(preferredSlot);
  if (userDataDir) {
    const accountsDir = join(userDataDir, 'antigravity', 'accounts');
    if (existsSync(accountsDir)) {
      try {
        const discovered: number[] = [];
        for (const entry of readdirSync(accountsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const m = /^slot-(\d+)$/.exec(entry.name);
          if (!m) continue;
          const n = Number(m[1]);
          if (isAntigravityAccountSlot(n)) discovered.push(n);
        }
        discovered.sort((a, b) => a - b);
        for (const slot of discovered) pushSlot(slot);
      } catch {
        // 只读枚举失败不阻断首选与默认槽。
      }
    }
  }
  pushSlot(1);
  return orderedSlots.map((slot) => antigravityReadOnlySlotContext(slot, userDataDir, baseEnv));
}

function collectCandidateAppDataPaths(opts: SwarmResolveOptions): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string): void => {
    const clean = stripExtendedPathPrefix(dir);
    const key = pathIdentityKey(clean);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(resolve(clean));
  };

  if ((opts.acpArgs && opts.acpArgs.length > 0) || opts.env) {
    add(resolveSwarmAppDataPath(opts.acpArgs ?? [], opts.env));
    if (opts.accountSlot === undefined) return out;
  }
  if (opts.accountSlot !== undefined && isAntigravityAccountSlot(opts.accountSlot)) {
    const ctx = antigravityReadOnlySlotContext(opts.accountSlot, opts.userDataDir, opts.env);
    add(resolveSwarmAppDataPath(ctx.acpArgs, ctx.env));
    return out;
  }
  for (const ctx of collectAntigravityReadOnlySlotContexts(opts.accountSlot, opts.userDataDir, opts.env)) {
    add(resolveSwarmAppDataPath(ctx.acpArgs, ctx.env));
  }
  return out;
}

/** 严格要求 `target` 的物理真实路径位于 `root` 真实路径之内（复用 `pathIdentity`，折叠 win32 大小写/前缀并防 `..foo` 误杀）。 */
export function realDescendantPath(root: string, target: string): string | undefined {
  if (!existsSync(root) || !existsSync(target)) return undefined;
  try {
    const realRoot = stripExtendedPathPrefix(realpathSync.native(root));
    const realTarget = stripExtendedPathPrefix(realpathSync.native(target));
    if (
      !isPathWithinIdentity(realTarget, realRoot) ||
      pathIdentityKey(realTarget) === pathIdentityKey(realRoot)
    ) {
      return undefined;
    }
    return realTarget;
  } catch {
    return undefined;
  }
}

/**
 * 解析已存在的 `.system_generated/swarm` 目录真实路径及其锚定 `brain` 根；未创建、非目录或越界返回 `undefined`。
 */
export function resolveSwarmLocation(
  opts: SwarmResolveOptions,
): { swarmDir: string; brainRoot: string } | undefined {
  if (!isValidSwarmSessionId(opts.engineSessionId)) return undefined;
  for (const appData of collectCandidateAppDataPaths(opts)) {
    const brainRoot = join(appData, 'brain');
    const sessionRoot = join(brainRoot, opts.engineSessionId);
    const swarmDir = join(sessionRoot, '.system_generated', 'swarm');
    const realSession = realDescendantPath(brainRoot, sessionRoot);
    if (!realSession) continue;
    const realSwarm = realDescendantPath(realSession, swarmDir);
    if (!realSwarm) continue;
    try {
      if (!statSync(realSwarm).isDirectory()) continue;
      return { swarmDir: realSwarm, brainRoot };
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * 解析已存在的 `.system_generated/swarm` 目录真实路径；未创建、非目录或越界返回 `undefined`。
 */
export function resolveSwarmDir(opts: SwarmResolveOptions): string | undefined {
  return resolveSwarmLocation(opts)?.swarmDir;
}

/** 校验目标文件锚定在 `swarmDir` 内、非目录且非符号链接逃逸，并返回规范文件路径。 */
export function resolveAnchoredSwarmFile(swarmDir: string, fileName: string): string | undefined {
  if (
    !fileName ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0')
  ) {
    return undefined;
  }
  const candidate = join(swarmDir, fileName);
  const realFile = realDescendantPath(swarmDir, candidate);
  if (!realFile) return undefined;
  try {
    return statSync(realFile).isFile() ? realFile : undefined;
  } catch {
    return undefined;
  }
}
