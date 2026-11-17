import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { L } from '../../i18n';
import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';
import { resolveSystemNode } from '../systemNode';

export const ANTIGRAVITY_ACP_VERIFIED_VERSION = '1.5.3';

export interface AntigravitySpawnSpec extends SpawnSpec {
  entry?: string;
  installType: CliInstallType;
  /** 定位不到 agy（PATH/托管目录/显式路径全落空）：`command` 只是占位，**调用方不得 spawn**，
   *  必须改用 {@link antigravityCliMissingMessage} 给可读的「未安装」文案。 */
  missing?: boolean;
}

export interface AntigravityCliSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
}

function isExecutableFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function binaryNames(): string[] {
  return process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
}

function homeCandidates(): string[] {
  const home = homedir();
  const out = binaryNames().map((name) => join(home, '.local', 'bin', name));
  if (process.platform === 'win32') {
    out.push(join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm', 'agy.cmd'));
  }
  return out;
}

function pathCandidates(): string[] {
  const roots = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const out: string[] = [];
  for (const root of roots) for (const name of binaryNames()) out.push(join(root, name));
  return out;
}

/**
 * 「agy 未安装」的可读文案。显式配置了路径时的说法不同：那时用户在找一个自己填的
 * 文件，指路到 `antigravityCliPath` 比让他去装 CLI 更准。
 */
export function antigravityCliMissingMessage(explicitPath?: string): string {
  const explicit = explicitPath?.trim();
  if (explicit) {
    return L(
      `未找到 agy 可执行文件：请确认设置中的路径「${explicit}」有效，或清空该设置改用 PATH`,
      `agy executable not found: check the path "${explicit}" in Settings, or clear it to use PATH`,
    );
  }
  // 措辞留余地：判定来自 PATH / 托管目录的有限扫描（GUI 进程可能没继承用户 shell 的 PATH），
  // 所以是「未找到」而不是断言「未安装」（契约 336：探测失败不得伪装成确定结论）。
  return L(
    '未找到 agy（可能未安装或不在 PATH）：请安装 Antigravity CLI，或在设置中填写 agy 可执行文件路径',
    'agy not found (not installed, or not on PATH): install the Antigravity CLI, or set the agy executable path in Settings',
  );
}

/** 定位结果的短 TTL 缓存：`hasStoredCredentials` / `snapshot()` 每帧都会问「本机有没有 agy」，
 *  而一次定位要扫 PATH × 候选名（Windows 上可达上百次 stat）。15s 足以让刚装好的 CLI 生效。 */
const CLI_PRESENCE_TTL_MS = 15_000;
let presenceCache: { at: number; missing: boolean } | undefined;

/** 本机是否**确定**找不到 agy（纯文件定位，不 spawn）。
 *  显式配置了路径/命令名时一律返回 false —— 那是用户的意思，能不能跑交给 spawn 报真因。 */
export function antigravityCliMissing(explicitPath?: string): boolean {
  if (explicitPath?.trim()) return false;
  const now = Date.now();
  if (presenceCache && now - presenceCache.at < CLI_PRESENCE_TTL_MS) return presenceCache.missing;
  const missing = findAntigravityBinary() === undefined;
  presenceCache = { at: now, missing };
  return missing;
}

/** 作废定位缓存（设置/路径变更、诊断与单测用）。 */
export function invalidateAntigravityCliPresence(): void {
  presenceCache = undefined;
}

export function findAntigravityBinary(explicitPath?: string): string | undefined {
  const explicit = explicitPath?.trim();
  if (explicit) {
    if (isExecutableFile(explicit)) return explicit;
    if (!/[\\/]/.test(explicit)) return explicit;
  }
  for (const path of [...homeCandidates(), ...pathCandidates()]) {
    if (isExecutableFile(path)) return path;
  }
  return undefined;
}

function windowsNodeScript(entry: string): string {
  const shim = readFileSync(entry, 'utf8');
  const relative = shim.match(/node_modules[/\\][^\r\n"']+?\.(?:c|m)?js/i)?.[0];
  const script = relative ? join(dirname(entry), ...relative.split(/[\\/]/)) : undefined;
  if (!script || !isExecutableFile(script)) {
    throw new Error(`Cannot resolve the JavaScript entry from ${entry}; configure agy.exe or the CLI JavaScript entry instead`);
  }
  return script;
}

export function resolveAntigravityCli(extraArgs: string[], explicitPath?: string): AntigravitySpawnSpec {
  const entry = findAntigravityBinary(explicitPath);
  if (!entry) {
    // 定位不到 agy：**绝不**回落成 `agy.cmd` 直接 spawn —— Node ≥20 在 Windows 上
    // 拒绝直接起 `.cmd`/`.bat`（同步抛 `spawn EINVAL`），会把「未安装」伪装成
    // 「非法参数」（契约 408：脚本形态必须走 `node <脚本>`，不得退回 shell 拼接）。
    // 这里只标记 `missing`：调用方据此给「未安装」文案且不 spawn。
    return {
      command: 'agy',
      args: extraArgs,
      label: explicitPath?.trim() || 'agy',
      installType: 'path',
      missing: true,
    };
  }
  const script = /\.(?:c|m)?js$/i.test(entry)
    ? entry
    : process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(entry) ? windowsNodeScript(entry) : undefined;
  if (script) {
    const node = resolveSystemNode('AGY_NODE') ?? process.execPath;
    return {
      command: node,
      args: [script, ...extraArgs],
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
  };
}

const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => resolveAntigravityCli(['--version'], explicitPath),
  timeoutMs: 10_000,
  parse: (stdout) => parseCliSemverToken(stdout, { anchorStart: true, anchorEnd: true }),
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
});

export function probeAntigravityVersion(explicitPath?: string): string | undefined {
  return cliProbe.version(explicitPath);
}

export function probeAntigravityVersionAsync(explicitPath?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitPath);
}

export function antigravityVersionAtLeast(version: string | undefined, minimum: string): boolean {
  if (!version) return true;
  const left = version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const right = minimum.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export function antigravityCliIdentity(explicitPath?: string): string {
  return findAntigravityBinary(explicitPath) ?? explicitPath?.trim() ?? '';
}

export function readAntigravityCliSnapshot(explicitPath?: string): AntigravityCliSnapshot {
  const cliPath = findAntigravityBinary(explicitPath);
  const version = probeAntigravityVersion(explicitPath);
  return {
    installed: Boolean(cliPath || version),
    ...(version ? { version } : {}),
    ...((cliPath ?? explicitPath?.trim()) ? { cliPath: cliPath ?? explicitPath?.trim() } : {}),
  };
}

export async function readAntigravityCliSnapshotAsync(explicitPath?: string): Promise<AntigravityCliSnapshot> {
  const cliPath = findAntigravityBinary(explicitPath);
  const version = await probeAntigravityVersionAsync(explicitPath);
  return {
    installed: Boolean(cliPath || version),
    ...(version ? { version } : {}),
    ...((cliPath ?? explicitPath?.trim()) ? { cliPath: cliPath ?? explicitPath?.trim() } : {}),
  };
}
