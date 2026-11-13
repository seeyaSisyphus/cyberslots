/**
 * resolveQoder — Qoder CLI（`qodercli`）的定位、版本探测与只读快照。
 *
 * 安装形态（2026-11-04 实测，官方安装脚本）：
 *   · 原生独立可执行：`~/.qoder/bin/qodercli/qodercli-<version>`，
 *     入口符号链接 `~/.local/bin/qodercli`（`curl -fsSL https://qoder.com/install | bash`）；
 *   · 兼容 npm 包：`npm i -g @qoder-ai/qodercli`（入口是 node 脚本）。
 * 二者都支持 `qodercli --acp`；本模块只负责找到它并给出版本。
 *
 * 注意：`/usr/bin/qoder` 是 **Qoder IDE** 的分发入口（`~/.qoder/entry/qoder` 会优先
 * 转给 `qodercli`，没有 CLI 时启动 IDE）。本适配器**只认 `qodercli`**，不认 IDE
 * 启动器 —— 否则 `qoder --acp` 会落到 Electron IDE 上。
 */

import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { QoderConfigSnapshot } from '@shared/types';

import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import { resolveSystemNode } from '../systemNode';

export const QODER_NPM_PACKAGE = '@qoder-ai/qodercli';
/** 本适配器依赖的 ACP 面（initialize/session/new/session/prompt/session/update）
 *  自 1.0 起稳定；低于 1.0 显式拒绝（不静默降级成「没有事件」）。 */
export const QODER_MIN_VERSION = '1.0.0';

export interface QoderSpawnSpec {
  command: string;
  args: string[];
  /** Human-readable description for logs/diagnostics. */
  label: string;
  shell?: boolean;
  /** 实际入口（展示/诊断/版本探测共用）。 */
  entry?: string;
  installType: CliInstallType;
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

function pathCandidates(): string[] {
  const names = process.platform === 'win32' ? ['qodercli.exe', 'qodercli.cmd', 'qodercli.bat', 'qodercli'] : ['qodercli'];
  const roots = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const out: string[] = [];
  for (const root of roots) for (const name of names) out.push(join(root, name));
  return out;
}

function homeCandidates(): string[] {
  const home = homedir();
  const out = [
    join(home, '.local', 'bin', process.platform === 'win32' ? 'qodercli.cmd' : 'qodercli'),
    join(home, '.local', 'bin', 'qodercli'),
    join(home, '.qoder', 'bin', 'qodercli', 'qodercli'),
  ];
  if (process.platform === 'win32') {
    out.push(join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm', 'qodercli.cmd'));
  }
  return out;
}

/** 找到 qodercli 的实际入口（绝对路径或裸命令名）。 */
export function findQoderBinary(explicitPath?: string): string | undefined {
  const explicit = explicitPath?.trim();
  if (explicit) {
    if (isExecutableFile(explicit)) return explicit;
    // 显式给的是裸命令名（如 `qodercli`）：信任 PATH，但仍返回该名字。
    if (!/[\\/]/.test(explicit)) return explicit;
  }
  for (const p of [...homeCandidates(), ...pathCandidates()]) {
    if (isExecutableFile(p)) return p;
  }
  return undefined;
}

/** 解析启动命令。原生二进制直接 spawn；`.js/.mjs/.cjs` 入口走系统 Node
 *  （与 Pi/Kimi 同口径：不依赖 Electron 自带 Node，也不经 shell 拼接）。 */
export function resolveQoderCli(extraArgs: string[], explicitPath?: string): QoderSpawnSpec {
  const entry = findQoderBinary(explicitPath);
  if (!entry) {
    return {
      command: process.platform === 'win32' ? 'qodercli.cmd' : 'qodercli',
      args: extraArgs,
      label: 'qodercli',
      entry: undefined,
      installType: 'path',
    };
  }
  const isNodeScript = /\.(?:c|m)?js$/i.test(entry);
  if (isNodeScript) {
    const node = resolveSystemNode('QODER_NODE') ?? process.execPath;
    return {
      command: node,
      args: [entry, ...extraArgs],
      label: `node ${entry}`,
      entry,
      installType: classifyEntry(entry),
    };
  }
  return {
    command: entry,
    args: extraArgs,
    label: entry,
    entry,
    installType: classifyEntry(entry),
    // Windows 的 `.cmd`/`.bat` 必须经 cmd.exe；原生 `.exe` 不需要。
    ...(process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(entry) ? { shell: true } : {}),
  };
}

const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => resolveQoderCli(['--version'], explicitPath),
  timeoutMs: 10_000,
  // `qodercli --version` 输出裸版本号（`1.1.82`）；容忍前后空白与 `v` 前缀，强制完整段边界。
  parse: (out) => parseCliSemverToken(out, { anchorStart: true }),
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
});

/** 同步探测（会话启动路径）。 */
export function probeQoderVersion(explicitPath?: string): string | undefined {
  return cliProbe.version(explicitPath);
}

/** 异步探测（设置页快照；不阻塞主进程事件循环）。 */
export function probeQoderVersionAsync(explicitPath?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitPath);
}

/** 版本比较（仅用于最低版本门；探测失败返回 true = 保守放行）。 */
export function qoderVersionAtLeast(version: string | undefined, min: string): boolean {
  if (!version) return true;
  const a = version.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const b = min.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** CLI 身份键（目录/版本缓存按它隔离；空 = 未解析到）。 */
export function qoderCliIdentity(explicitPath?: string): string {
  return findQoderBinary(explicitPath) ?? explicitPath?.trim() ?? '';
}

/** 只读快照（设置页「引擎版本」行 / 可用性判定）。 */
export function readQoderSnapshot(explicitPath?: string): QoderConfigSnapshot {
  const cliPath = findQoderBinary(explicitPath);
  const version = probeQoderVersion(explicitPath);
  return {
    installed: !!(cliPath || version),
    version,
    cliPath: cliPath ?? explicitPath?.trim() ?? undefined,
  };
}

export async function readQoderSnapshotAsync(explicitPath?: string): Promise<QoderConfigSnapshot> {
  const cliPath = findQoderBinary(explicitPath);
  const version = await probeQoderVersionAsync(explicitPath);
  return {
    installed: !!(cliPath || version),
    version,
    cliPath: cliPath ?? explicitPath?.trim() ?? undefined,
  };
}

/** 仅测试用：确认候选路径存在性（不 spawn）。 */
export function qoderBinaryExists(explicitPath?: string): boolean {
  const p = findQoderBinary(explicitPath);
  return !!p && existsSync(p);
}
