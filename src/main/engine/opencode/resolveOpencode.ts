/**
 * Locates the opencode CLI (native bun-compiled exe, no Node wrapper
 * needed) and provides the static read-only config snapshot.
 *
 * Resolution order: explicit settings path → npm global install exe →
 * PATH shim (shell). 探针实测：npm 全局包 opencode-ai 的 bin 下是原生
 * opencode.exe，可直接 spawn，无 .cmd 包装问题。
 */

import { spawnSync } from 'node:child_process';

import { spawnProbe } from '../spawnProbe';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { OpencodeConfigSnapshot } from '@shared/types';
import { newestNpmPackage, npmNodeModulesRoots } from '../npmGlobal';

export interface OpencodeSpawnSpec {
  command: string;
  args: string[];
  label: string;
  shell?: boolean;
}

const OPENCODE_BIN = process.platform === 'win32' ? 'opencode.exe' : 'opencode';

/** 所有已知 npm 全局根里的 opencode 原生 exe 候选路径。 */
function globalExeCandidates(): string[] {
  return npmNodeModulesRoots().map((root) => join(root, 'opencode-ai', 'bin', OPENCODE_BIN));
}

export function resolveOpencodeCli(extraArgs: string[], explicitEntry?: string): OpencodeSpawnSpec {
  const explicit = explicitEntry?.trim();
  if (explicit && existsSync(explicit)) {
    return { command: explicit, args: extraArgs, label: explicit };
  }

  // Pick the highest-version global npm install across every known npm root.
  const managed = newestNpmPackage('opencode-ai');
  const exe = managed ? join(managed.packageRoot, 'bin', OPENCODE_BIN) : undefined;
  if (exe && existsSync(exe)) {
    return { command: exe, args: extraArgs, label: `${exe} (${managed!.version})` };
  }
  // PATH 兜底（shell 解析 opencode / opencode.cmd）。
  return { command: 'opencode', args: extraArgs, label: 'opencode (PATH)', shell: true };
}

/** CLI 是否可定位（不 spawn，纯文件存在性 + PATH 探测缓存）。 */
export function opencodeInstalled(): boolean {
  if (globalExeCandidates().some((p) => existsSync(p))) return true;
  return probeVersion() !== undefined;
}

// 版本探测：成功结果进程级缓存一次；失败缓存 5 分钟 — 短 TTL 会让选择器
// 展开时的配置重读反复 spawn 未安装 CLI。同步版保留给启动/会话等现有调用，
// UI 快照走 probeVersionAsync（spawn 不阻塞主进程事件循环）。
let cachedVersion: string | null | undefined; // undefined = 未探测；null = 探测失败
let failedAt = 0; // 失败缓存 5 分钟（应用先启动、CLI 后安装，5 分钟内重新探测）
const PROBE_FAIL_TTL = 300_000;
function probeVersion(): string | undefined {
  if (typeof cachedVersion === 'string') return cachedVersion;
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return undefined;
  try {
    const spec = resolveOpencodeCli(['--version']);
    const res = spawnSync(spec.command, spec.args, {
      shell: spec.shell ?? false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 5_000,
    });
    const v = (res.stdout ?? '').trim();
    cachedVersion = /^\d+\.\d+/.test(v) ? v : null;
  } catch {
    cachedVersion = null;
  }
  if (cachedVersion === null) failedAt = Date.now();
  return cachedVersion ?? undefined;
}

let versionProbe: Promise<string | undefined> | undefined;
function probeVersionAsync(): Promise<string | undefined> {
  if (typeof cachedVersion === 'string') return Promise.resolve(cachedVersion);
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return Promise.resolve(undefined);
  versionProbe ??= (async () => {
    try {
      const spec = resolveOpencodeCli(['--version']);
      const res = await spawnProbe(spec, 5_000);
      const v = res.stdout.trim();
      cachedVersion = /^\d+\.\d+/.test(v) ? v : null;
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

/** 静态只读快照（不启动 server）：CLI 安装状态/版本/全局配置文件存在性。 */
function buildOpencodeSnapshot(version: string | undefined): OpencodeConfigSnapshot {
  const snap: OpencodeConfigSnapshot = { installed: false };
  try {
    const spec = resolveOpencodeCli([]);
    snap.installed = version !== undefined;
    snap.version = version;
    snap.cliPath = spec.shell ? undefined : spec.command;
    // 全局 opencode.json（~/.config/opencode）— 仅展示，永不写入。
    const cfgDir = join(homedir(), '.config', 'opencode');
    for (const name of ['opencode.json', 'opencode.jsonc']) {
      const p = join(cfgDir, name);
      if (existsSync(p)) {
        snap.configPath = p;
        snap.configExists = true;
        break;
      }
    }
    if (!snap.configPath) {
      snap.configPath = join(cfgDir, 'opencode.json');
      snap.configExists = false;
    }
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}

export function readOpencodeSnapshot(): OpencodeConfigSnapshot {
  return buildOpencodeSnapshot(probeVersion());
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readOpencodeSnapshotAsync(): Promise<OpencodeConfigSnapshot> {
  return probeVersionAsync().then(buildOpencodeSnapshot);
}
