import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

let cachedNode: string | null | undefined;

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
 * 或 dsh 源码树模式要求 Node ≥24.9，0.2.1-rc.2 起根 engines 收窄）在 Electron 内置的老版本 Node（如 Electron 33 的 Node 20.18）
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

function findSystemNode(): string | null {
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const selfPath = process.execPath.toLowerCase();

  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, exe);
    // 排除指向 Electron 自身（例如如果在某些特殊环境下 Electron.exe 伪装或链接为 node）
    if (existsSync(p) && p.toLowerCase() !== selfPath) {
      return p;
    }
  }

  if (process.platform === 'win32') {
    const pf = join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe');
    if (existsSync(pf) && pf.toLowerCase() !== selfPath) {
      return pf;
    }
    const pfX86 = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe');
    if (existsSync(pfX86) && pfX86.toLowerCase() !== selfPath) {
      return pfX86;
    }
  }

  return null;
}
