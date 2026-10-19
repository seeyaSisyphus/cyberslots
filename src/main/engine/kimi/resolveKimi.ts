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

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { classifyEntry, type CliInstallType } from '../cliInstallType';
import { newestNpmPackage } from '../npmGlobal';
import { resolveSystemNode } from '../systemNode';

export interface SpawnSpec {
  command: string;
  args: string[];
  /** Human-readable description for logs/diagnostics. */
  label: string;
  shell?: boolean;
  /** 安装形态（升级定位用，不参与 spawn）；各 resolver 统一产出。 */
  installType?: CliInstallType;
}

export function resolveKimiCli(extraArgs: string[], explicitEntry?: string): SpawnSpec {
  const explicit = explicitEntry?.trim();
  const systemNode = resolveSystemNode('KIMI_NODE');
  const nodeRuntime = systemNode ?? process.execPath;

  if (explicit && existsSync(explicit)) {
    return {
      command: nodeRuntime,
      args: [explicit, ...extraArgs],
      label: `node ${explicit}`,
      installType: classifyEntry(explicit),
    };
  }

  // Pick the highest-version global npm install across every known npm root
  // (%APPDATA%\npm, %LOCALAPPDATA%\nodejs, %ProgramFiles%\nodejs, PATH…).
  const managed = newestNpmPackage('@moonshot-ai/kimi-code');
  const entry = managed ? join(managed.packageRoot, 'dist', 'main.mjs') : undefined;
  if (entry && existsSync(entry)) {
    return {
      command: nodeRuntime,
      args: [entry, ...extraArgs],
      label: `node ${entry} (${managed!.version})`,
      installType: 'npm',
    };
  }
  // Last resort — PATH shim via shell (works when npm bin dir is on PATH).
  return { command: 'kimi', args: extraArgs, label: 'kimi (PATH)', shell: true, installType: 'path' };
}

/** Env for spawned kimi processes:
 *  用自带 Electron 跑 JS 脚本时需 ELECTRON_RUN_AS_NODE=1；
 *  若跑系统 Node 或 PATH shim，则清除此变量保持纯净环境。
 *  kimiHome 仅在内嵌宿主显式指定 home 时传入；不传则不设
 *  KIMI_CODE_HOME → kimi 用自己的 ~/.kimi-code（用户配置直连）。 */
export function kimiSpawnEnv(kimiHome?: string, command?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const isElectron = Boolean(process.versions.electron);
  if (isElectron && (!command || command === process.execPath)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  if (kimiHome) env.KIMI_CODE_HOME = kimiHome;
  else delete env.KIMI_CODE_HOME;
  return env;
}
