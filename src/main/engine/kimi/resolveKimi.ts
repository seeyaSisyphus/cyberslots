/**
 * Locates the kimi CLI and produces a spawn spec that works on Windows
 * without shell shims (PowerShell execution policy blocks .ps1; .cmd
 * needs shell=true since Node 20.12).
 *
 * Resolution order: explicit settings path → npm global install → PATH shim.
 *
 * Node runtime strategy:
 * 优先采用系统安装的独立 Node（resolveSystemNode('KIMI_NODE')）。
 * 原因：kimi-code 0.40+ 在顶层强制使用 Node 21.7+/22+ 新特性（如 node:zlib
 * createZstdDecompress）；若直接用 Electron 内置 Node（如 Electron 33 的
 * Node 20.18.1）以 ELECTRON_RUN_AS_NODE 跑，会报 SyntaxError 瞬间崩溃并关闭
 * ACP 连接。若系统未安装独立 Node，才回退 Electron 自身。
 */

import { join } from 'node:path';

import {
  isRegularFile,
  isShimScript,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { classifyEntry } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';
import { newestNpmPackage } from '../npmGlobal';
import { resolveSystemNode } from '../systemNode';

export type { SpawnSpec };

function resolveKimiEntry(
  entry: string,
  extraArgs: string[],
  nodeRuntime: string,
  opts: CliResolveOptions,
  version?: string,
): SpawnSpec {
  const suffix = version ? ` (${version})` : '';
  const resolved = resolveCliEntry(entry, extraArgs, {
    ...opts,
    buildJsSpec: (realPath, args) => ({
      command: nodeRuntime,
      args: [realPath, ...args],
      label: `node ${realPath}${suffix}`,
      shell: false,
    }),
  });
  if (!resolved) throw new Error(`Cannot resolve Kimi CLI entry: ${entry}`);
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    shell: resolved.shell,
    installType:
      isShimScript(resolved.realPath) && !resolved.unwrapped
        ? 'path'
        : classifyEntry(resolved.realPath),
  };
}

export function resolveKimiCli(
  extraArgs: string[],
  explicitEntry?: string,
  opts: CliResolveOptions = {},
): SpawnSpec {
  const nodeRuntime = resolveSystemNode('KIMI_NODE') ?? process.execPath;
  const explicitTarget = resolveExplicitCliTarget(explicitEntry, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return resolveKimiEntry(explicitTarget.path, extraArgs, nodeRuntime, opts);
    return {
      command: explicitTarget.path,
      args: extraArgs,
      label: `${explicitTarget.path} (custom)`,
      shell: explicitTarget.bare,
      installType: 'path',
    };
  }

  // Pick the highest-version global npm install across every known npm root
  // (%APPDATA%\npm, %LOCALAPPDATA%\nodejs, %ProgramFiles%\nodejs, PATH…).
  const managed = newestNpmPackage('@moonshot-ai/kimi-code');
  const entry = managed ? join(managed.packageRoot, 'dist', 'main.mjs') : undefined;
  if (entry && isRegularFile(entry, opts.fileSystem)) {
    return resolveKimiEntry(entry, extraArgs, nodeRuntime, opts, managed!.version);
  }
  const pathHit = resolveCommandOnPath('kimi', opts);
  if (pathHit) return resolveKimiEntry(pathHit, extraArgs, nodeRuntime, opts);
  return { command: 'kimi', args: extraArgs, label: 'kimi (PATH)', shell: true, installType: 'path' };
}

/** Env for spawned kimi processes:
 *  用自带 Electron 跑 JS 脚本时需 ELECTRON_RUN_AS_NODE=1；
 *  若跑系统 Node 或 PATH shim，则清除此变量保持纯净环境。
 *  kimiHome 仅在内嵌宿主显式指定 home 时传入；不传则不设
 *  KIMI_CODE_HOME → kimi 用自己的 ~/.kimi-code（用户配置直连）。 */
import { harnessEnabled, harnessEngineEnv } from '../../devHarness';

export function kimiSpawnEnv(kimiHome?: string, command?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = harnessEngineEnv('kimi', process.env);
  const isElectron = Boolean(process.versions.electron);
  if (isElectron && (!command || command === process.execPath)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  if (kimiHome) env.KIMI_CODE_HOME = kimiHome;
  else if (!harnessEnabled()) delete env.KIMI_CODE_HOME;
  return env;
}
