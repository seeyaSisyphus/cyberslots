import { existsSync } from 'node:fs';
import { posix, win32 } from 'node:path';

import { pathKeyOf } from '../util/pathFlavor';

let cachedNode: string | null | undefined;

/** 候选探测的可注入面：平台 / 环境 / 自身可执行文件 / 文件存在性。
 *  公开入口 `resolveSystemNode` 用宿主默认值；测试据此覆盖 Windows/POSIX 分支
 *  而不需要改 `process.platform` 或真的安装 Node。 */
export interface SystemNodeLookupOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  fileExists?: (path: string) => boolean;
}

/**
 * 寻找系统已安装的 Node.js 运行时（非 Electron 自带的 process.execPath）。
 *
 * 查找顺序：
 * 1. 显式指定的逃生门环境变量（如 KIMI_NODE / DSH_NODE / NODE_PATH）
 * 2. PATH 环境变量扫描（查找 node.exe / node，排除当前 Electron 可执行文件）
 * 3. Windows 平台常见标准安装路径（如 %ProgramFiles%\nodejs\node.exe）
 *
 * 适用场景：
 * 某些 CLI（如 kimi-code 0.40+ 顶层 import 的 node:zlib createZstdDecompress，要求 Node ≥21.7/22+；
 * 或 dsh 源码树模式要求 Node ≥22.19）在 Electron 内置的老版本 Node（如 Electron 33 的 Node 20.18）
 * 下会因缺少新原生 API 产生 SyntaxError/Crash 并瞬间断开 ACP 连接，必须由系统独立安装的现代 Node 运行。
 */
export function resolveSystemNode(customEnvVar?: string): string | undefined {
  if (customEnvVar) {
    const fromEnv = process.env[customEnvVar]?.trim();
    if (fromEnv && existsSync(fromEnv)) return fromEnv;
  }

  if (cachedNode === undefined) {
    cachedNode = findSystemNode();
  }
  return cachedNode ?? undefined;
}

/** 仅供单元测试重置缓存。 */
export function clearSystemNodeCache(): void {
  cachedNode = undefined;
}

/**
 * 按注入的平台/env 探测系统 Node 候选（纯查表，不做缓存）。
 *
 * 自身排除用 `pathKeyOf`（词法身份：Windows 形态大小写不敏感、POSIX 保留大小写），
 * 不再无条件 `.toLowerCase()` —— 后者在 POSIX 上会把 `/opt/Node` 与 `/opt/node`
 * 误判成同一个文件。这里也刻意不做 realpath：候选可能并不存在，realpath 会抛。
 */
export function findSystemNode(options: SystemNodeLookupOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const fileExists = options.fileExists ?? existsSync;

  const ops = platform === 'win32' ? win32 : posix;
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const exe = platform === 'win32' ? 'node.exe' : 'node';
  const selfKey = pathKeyOf(execPath);
  const usable = (candidate: string): boolean => fileExists(candidate) && pathKeyOf(candidate) !== selfKey;

  const pathValue = env.PATH ?? env.Path ?? '';
  for (const dir of pathValue.split(pathDelimiter)) {
    if (!dir) continue;
    const candidate = ops.join(dir, exe);
    // 排除指向 Electron 自身（例如在某些特殊环境下 Electron.exe 伪装或链接为 node）
    if (usable(candidate)) return candidate;
  }

  if (platform === 'win32') {
    const pf = ops.join(env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe');
    if (usable(pf)) return pf;
    const pfX86 = ops.join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe');
    if (usable(pfX86)) return pfX86;
  }

  return null;
}
