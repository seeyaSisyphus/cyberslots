/**
 * pathFlavor — 按**路径字符串形态**（而不是宿主平台）选路径语义的纯函数。
 *
 * 为什么需要：本仓有一批处理「引擎协议产物 / 工作区身份」的代码，输入可能是另一
 * 平台的路径 —— 单测里的 `D:\ai-agent\cyberslots` 是真实 Windows 会话的样本，
 * 而 CI 与开发机跨平台。Linux 上 `path.isAbsolute('D:\\x')` 为 false、
 * `path.relative` 按 POSIX 语义算，于是「同一个目录」被判成「不相干」：codec 抛
 * 「cwd must be absolute」、slug 算出 `--C--Users-me-.claude--`、工作区身份键把
 * 大小写不同的同一路径当成两个目录。这些都不是被测行为，是宿主平台差异。
 *
 * 判据只看字符串：盘符（`X:\` / `X:/`）或 UNC（`\\server\share`）。
 *  - 宿主是 Windows 时一律 win32（保持既有行为逐字节不变）；
 *  - 宿主不是 Windows 时，Windows 形态的路径按 win32 语义、其余按 POSIX。
 * 因此同一串路径在 Windows / Linux 上得到同一个答案 —— 这是断言能跨平台的前提，
 * 也让「Linux 上读 Windows 会话库」这类场景不再算出错的 slug / 错的身份键。
 *
 * 显式盲区：不处理 `C:foo`（盘符相对，Windows 上本身就不是绝对路径）、
 * 不做大小写折叠以外的 Unicode 归一；`resolve` 对相对路径仍按宿主 cwd 展开。
 */
import { posix, win32, type PlatformPath } from 'node:path';

const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const WIN_UNC_RE = /^\\\\/;

/** 该路径是否是 Windows 形态（盘符或 UNC）。 */
export function isWindowsPath(p: string): boolean {
  return WIN_DRIVE_RE.test(p) || WIN_UNC_RE.test(p);
}

/** 该路径应使用的 path 实现（宿主 Windows 一律 win32；否则按形态）。 */
export function pathOps(p: string): PlatformPath {
  if (process.platform === 'win32') return win32;
  return isWindowsPath(p) ? win32 : posix;
}

/** 绝对路径判据（POSIX / Windows 语义任一成立即为绝对）。 */
export function isAbsolutePath(p: string): boolean {
  return pathOps(p).isAbsolute(p);
}

/**
 * 跨形态 `relative`：不可比（不同盘符等）时返回 undefined 而**不抛**。
 * Windows 上跨盘符会让 `path.relative` 抛错 —— 那种情况本就该落到「绝对路径」分支，
 * 绝不能把异常冒到调用方。
 */
export function relativePath(root: string, target: string): string | undefined {
  try {
    return pathOps(target).relative(root, target);
  } catch {
    return undefined;
  }
}

/**
 * 路径身份键：`resolve` → 统一正斜杠 → 去尾斜杠 → Windows 形态转小写。
 * 用于「同一目录的两种写法是否等价」的精确比较（不做 realpath）。
 */
export function pathKeyOf(p: string): string {
  const ops = pathOps(p);
  let s = ops.resolve(p).split(/[\\/]/).join('/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return ops === win32 ? s.toLowerCase() : s;
}

/** 两个路径是否指向同一位置（按 `pathKeyOf` 口径，不含 realpath）。 */
export function isSamePath(a: string, b: string): boolean {
  return pathKeyOf(a) === pathKeyOf(b);
}
