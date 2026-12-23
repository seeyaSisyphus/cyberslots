/**
 * Locates the codex CLI (npm global install) and produces a spawn spec.
 * Same strategy as resolveKimi: run the JS launcher with our own
 * Node/Electron binary to dodge Windows .ps1/.cmd shim issues.
 */

import { join, posix, win32 } from 'node:path';

import {
  isRegularFile,
  isShimScript,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import type { SpawnSpec } from '../cliSpawnSpec';
import { classifyEntry } from '../cliInstallType';
import { newestNpmPackage } from '../npmGlobal';

export interface CodexSpawnSpec extends SpawnSpec {
  /** npm 托管包根（…/@openai/codex）— 直启 vendor exe 时回写 env，与 codex.js 启动器行为对齐。 */
  managedRoot?: string;
}

/** Windows: codex.js 启动器会以 stdio:'inherit' 且不带 windowsHide 再 spawn
 *  一层 vendor/codex.exe（控制台子系统）。Electron 是 GUI 进程、没有控制台可
 *  继承，Windows 会给这个孙进程分配一个可见且常驻的黑窗口（e2e 实测）——
 *  加在 node 那层的 windowsHide 管不到孙进程。改为直接 spawn vendor exe，
 *  windowsHide 才真正生效；非 Windows 无此问题，仍走启动器。 */
function resolveVendorExe(
  entry: string,
  opts: CliResolveOptions,
): { exe: string; managedRoot: string } | undefined {
  if ((opts.platform ?? process.platform) !== 'win32') return undefined;
  const arm64 = process.arch === 'arm64';
  const target = arm64 ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const platformPkg = arm64 ? 'codex-win32-arm64' : 'codex-win32-x64';
  const ops = (opts.platform ?? process.platform) === 'win32' ? win32 : posix;
  const managedRoot = ops.dirname(ops.dirname(entry)); // bin/codex.js → 包根
  const candidates = [
    ops.join(managedRoot, 'node_modules', '@openai', platformPkg, 'vendor', target, 'bin', 'codex.exe'), // 嵌套布局（本机实测）
    ops.join(managedRoot, '..', platformPkg, 'vendor', target, 'bin', 'codex.exe'), // 被 npm 提升为同级
    ops.join(managedRoot, 'vendor', target, 'bin', 'codex.exe'), // 启动器自身的兜底路径
  ];
  const exe = candidates.find((candidate) => isRegularFile(candidate, opts.fileSystem));
  return exe ? { exe, managedRoot } : undefined;
}

function resolveCodexEntry(entry: string, extraArgs: string[], opts: CliResolveOptions, version?: string): CodexSpawnSpec {
  let managedRoot: string | undefined;
  const suffix = version ? ` (${version})` : '';
  const resolved = resolveCliEntry(entry, extraArgs, {
    ...opts,
    buildJsSpec: (realPath, args) => {
      const vendor = resolveVendorExe(realPath, opts);
      if (vendor) {
        managedRoot = vendor.managedRoot;
        return { command: vendor.exe, args, label: `${vendor.exe}${suffix}`, shell: false };
      }
      return {
        command: process.execPath,
        args: [realPath, ...args],
        label: `node ${realPath}${suffix}`,
        shell: false,
      };
    },
  });
  if (!resolved) throw new Error(`Cannot resolve Codex CLI entry: ${entry}`);
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    shell: resolved.shell,
    managedRoot,
    installType:
      isShimScript(resolved.realPath) && !resolved.unwrapped
        ? 'path'
        : classifyEntry(resolved.realPath),
  };
}

export function resolveCodexCli(
  extraArgs: string[],
  explicitEntry?: string,
  opts: CliResolveOptions = {},
): CodexSpawnSpec {
  const explicitTarget = resolveExplicitCliTarget(explicitEntry, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return resolveCodexEntry(explicitTarget.path, extraArgs, opts);
    return {
      command: explicitTarget.path,
      args: extraArgs,
      label: `${explicitTarget.path} (custom)`,
      shell: explicitTarget.bare,
      installType: 'path',
    };
  }

  // Pick the highest-version global npm install across every known npm root.
  const managed = newestNpmPackage('@openai/codex');
  const entry = managed ? join(managed.packageRoot, 'bin', 'codex.js') : undefined;
  if (entry && isRegularFile(entry, opts.fileSystem)) {
    return resolveCodexEntry(entry, extraArgs, opts, managed!.version);
  }
  const pathHit = resolveCommandOnPath('codex', opts);
  if (pathHit) return resolveCodexEntry(pathHit, extraArgs, opts);
  return { command: 'codex', args: extraArgs, label: 'codex (PATH)', shell: true, installType: 'path' };
}

/** Env for spawned codex processes: Electron-as-Node（仅在非 vendor managedRoot 且
 *  未传 command 或以 Electron 主进程二进制直跑 JS 脚本时启用；原生 exe / PATH shim 清除该变量）。
 *  不再覆盖 CODEX_HOME — codex 始终用用户自己的 ~/.codex（登录/会话/配置），
 *  本程序只做进程级环境准备，不写任何配置文件。
 *  直启 vendor exe（managedRoot 存在）时补回 codex.js 启动器原本会设的
 *  CODEX_MANAGED_* 变量，保持行为一致。 */
import { harnessEngineEnv } from '../../devHarness';

export function codexSpawnEnv(managedRoot?: string, command?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = harnessEngineEnv('codex', process.env);
  if (!managedRoot && (!command || command === process.execPath)) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  if (managedRoot) {
    delete env.CODEX_MANAGED_BY_NPM;
    delete env.CODEX_MANAGED_BY_BUN;
    delete env.CODEX_MANAGED_BY_PNPM;
    env.CODEX_MANAGED_PACKAGE_ROOT = managedRoot;
    env.CODEX_MANAGED_BY_NPM = '1';
  }
  return env;
}
