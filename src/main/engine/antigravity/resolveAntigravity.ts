import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import { resolveSystemNode } from '../systemNode';

export const ANTIGRAVITY_ACP_VERIFIED_VERSION = '1.5.3';

export interface AntigravitySpawnSpec {
  command: string;
  args: string[];
  label: string;
  shell?: boolean;
  entry?: string;
  installType: CliInstallType;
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
    return {
      command: process.platform === 'win32' ? 'agy.cmd' : 'agy',
      args: extraArgs,
      label: 'agy',
      installType: 'path',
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
