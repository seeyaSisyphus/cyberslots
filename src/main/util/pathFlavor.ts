/**
 * pathFlavor — 按**路径字符串形态**（而不是宿主平台）选路径语义的纯词法函数。
 *
 * 为什么需要：本仓有一批处理「引擎协议产物 / 工作区身份」的代码，输入可能是另一
 * 平台的路径 —— 单测里的 `D:\ai-agent\cyberslots` 是真实 Windows 会话的样本，
 * 而 CI 与开发机跨平台。Linux 上 `path.isAbsolute('D:\\x')` 为 false、
 * `path.relative` 按 POSIX 语义算，于是「同一个目录」被判成「不相干」：codec 抛
 * 「cwd must be absolute」、slug 算出 `--C--Users-me-.claude--`、工作区身份键把
 * 大小写不同的同一路径当成两个目录。这些都不是被测行为，是宿主平台差异。
 *
 * 判据只看字符串：盘符（`X:\` / `X:/`）或 UNC（`\\server\share` / `//server/share`）。
 *  - 宿主是 Windows 时一律 win32（保持既有行为逐字节不变）；
 *  - 宿主不是 Windows 时，Windows 形态的路径按 win32 语义、其余按 POSIX。
 * 因此同一串路径在 Windows / Linux 上得到同一个答案 —— 这是断言能跨平台的前提，
 * 也让「Linux 上读 Windows 会话库」这类场景不再算出错的 slug / 错的身份键。
 *
 * 分隔符身份：**只有 win32 把 `\` 与 `/` 都当分隔符**。POSIX 下反斜杠是普通文件名
 * 字符：`/data/work\..\..\etc/passwd` 只是名字里含反斜杠的条目，不是 root 子路径里的
 * 目录层级（其中的 `..` 不构成父级跳转），不能按 Windows 折叠成逃逸。
 *
 * Windows extended-length 前缀（`\\?\C:\…`、`\\?\UNC\…`）在这里剥离；
 * `\\?\Volume{GUID}\…` / `\\?\GLOBALROOT\…` 属设备命名空间，保持绝对路径原样，
 * 绝不剥成相对路径。`pathIdentity` 只 re-export / 复用这一份实现。
 *
 * 本模块只管**词法**（分隔符、`.`/`..`、盘符、大小写折叠规则），
 * **不做 realpath**：物理身份（符号链接 / 真实大小写）在 `pathIdentity.ts`。
 *
 * 显式限制：macOS APFS 的大小写敏感度可按卷配置，纯词法无法判断；本模块
 * **不对 darwin 做无条件小写折叠**。真实大小写身份由存在路径的 realpath
 * （`pathIdentity.canonicalPathOf`）给出。
 *
 * 显式盲区：不处理 `C:foo`（盘符相对，Windows 上本身就不是绝对路径）、
 * 不做大小写折叠以外的 Unicode 归一；`resolve` 对相对路径仍按宿主 cwd 展开。
 */
import { posix, win32, type PlatformPath } from 'node:path';

const WIN_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
/** 反斜杠 UNC，或正斜杠 UNC（`//server`；Node/ls 产物里常见）。 */
const WIN_UNC_RE = /^(?:\\\\|\/\/[^/])/;
const EXTENDED_BACKSLASH = '\\\\?\\';
const EXTENDED_SLASH = '//?/';

/** 该路径是否是 Windows 形态（盘符或 UNC）。 */
export function isWindowsPath(p: string): boolean {
  assertPathString(p);
  return WIN_DRIVE_RE.test(p) || WIN_UNC_RE.test(p);
}

/** Node path API 同款入参契约：非字符串直接 TypeError（消费者依赖该出口）。 */
function assertPathString(p: unknown): asserts p is string {
  if (typeof p !== 'string') {
    throw new TypeError(`The "path" argument must be of type string. Received ${typeof p}`);
  }
}

/** 剥离 Windows extended-length 前缀：
 *  - `\\?\C:\x` / `\\?\UNC\server\share`（含对应的 `//?/` 形态）→ 普通绝对路径；
 *  - `\\?\Volume{GUID}\…` / `\\?\GLOBALROOT\…` 是设备命名空间，**原样返回**，
 *    剥前缀会把它变成相对路径（安全边界会误判）。
 */
export function stripExtendedPathPrefix(p: string): string {
  assertPathString(p);
  const prefix = p.startsWith(EXTENDED_BACKSLASH)
    ? EXTENDED_BACKSLASH
    : p.startsWith(EXTENDED_SLASH)
      ? EXTENDED_SLASH
      : undefined;
  if (!prefix) return p;
  const rest = p.slice(prefix.length);
  if (/^UNC[\\/]/i.test(rest)) return `\\\\${rest.slice(4)}`;
  if (/^[a-zA-Z]:[\\/]/.test(rest)) return rest;
  return p;
}

/** 该组路径应使用的 path 实现：宿主 Windows 一律 win32；否则任一入参是
 *  Windows 形态就用 win32，全部是 POSIX 形态才用 posix。
 *
 *  为什么需要多参版本：`relative(root, target)` / `join(root, rel)` 必须用**同一
 *  flavor**。只按 target 选 flavor 时，Linux 宿主上的相对 target 会被当成 POSIX，
 *  而 Windows 形态的 root 是 win32 —— `C:/Work` 与 `c:\work\app` 这类同一目录的
 *  两种写法就会算错。`pathOps(p)` 保持旧的单参公开面（fn.length = 1）。 */
export function pathOpsForPaths(...paths: string[]): PlatformPath {
  if (process.platform === 'win32') return win32;
  return paths.some((p) => isWindowsPath(p)) ? win32 : posix;
}

/** 单路径 flavor（保留旧公开签名；多路径共用 flavor 用 `pathOpsForPaths`）。 */
export function pathOps(p: string): PlatformPath {
  return pathOpsForPaths(p);
}

/** 路径形态（跨 flavor 比较的 fail-closed 前置判据）。 */
function pathFlavorOf(p: string): 'win32' | 'posix' {
  return pathOps(p) === win32 ? 'win32' : 'posix';
}

/** 绝对路径判据（POSIX / Windows 语义任一成立即为绝对）。 */
export function isAbsolutePath(p: string): boolean {
  const normalized = stripExtendedPathPrefix(p);
  return pathOps(normalized).isAbsolute(normalized);
}

/**
 * 跨形态 `relative`：异常 / 不可比时返回 undefined 而**不抛**。
 *  - root/target 的路径形态必须一致；跨 flavor（Windows 形态 root + POSIX target、
 *    或反之）拒绝比较，避免把 `C:/Work` 与 `/work` 当成同一命名空间；
 *  - 只接受绝对路径：Windows root + 相对 target 在 POSIX 宿主会拿宿主 cwd 展开，
 *    结果不可信，直接 fail closed；
 *  - Windows 跨盘符不会抛错，而是**原样返回绝对 target** —— 那种情况由调用方
 *    按「根外」处理（见 changeTracker.diffScopeFor），绝不能把异常冒到调用方。
 */
export function relativePath(root: string, target: string): string | undefined {
  if (pathFlavorOf(root) !== pathFlavorOf(target)) return undefined;
  if (!isAbsolutePath(root) || !isAbsolutePath(target)) return undefined;
  try {
    return pathOpsForPaths(root, target).relative(root, target);
  } catch {
    return undefined;
  }
}

export function relativePathOr(root: string, target: string): string {
  return relativePath(root, target) ?? target;
}

/**
 * 路径身份键：`resolve` → 统一正斜杠 → 去尾斜杠 → Windows 形态转小写。
 * 用于「同一目录的两种写法是否等价」的精确比较（不做 realpath）。
 *
 * **分隔符按 flavor 区分**：win32 同时折叠 `/` 与 `\`；POSIX 只认 `/`，反斜杠
 * 是普通文件名字符（否则 Linux 上 `work\..\..\etc` 会被误折叠成越界路径）。
 * extended-length 前缀在这里剥离（设备命名空间保持原样）。
 */
export function pathKeyOf(p: string): string {
  const normalized = stripExtendedPathPrefix(p);
  const ops = pathOps(normalized);
  const resolved = ops.resolve(normalized);
  let s = ops === win32 ? resolved.split(/[\\/]/).join('/') : resolved.split('/').join('/');
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return ops === win32 ? s.toLowerCase() : s;
}

/** 两个路径是否指向同一位置（按 `pathKeyOf` 口径，不含 realpath）。
 *  输入路径形态不一致（POSIX vs Windows）时 fail closed —— 两个命名空间不能
 *  因为恰好算出同一字符串就被当成同一路径。 */
export function isSamePath(a: string, b: string): boolean {
  if (pathFlavorOf(a) !== pathFlavorOf(b)) return false;
  return pathKeyOf(a) === pathKeyOf(b);
}

/** child 是否等于 root 或位于 root 之下（按 `pathKeyOf` 口径，含 `.`/`..`
 *  折叠；`/a/root2` 不会命中 `/a/root`）。跨 flavor 或任一无法解析时 false。 */
export function isPathWithin(child: string, root: string): boolean {
  if (pathFlavorOf(child) !== pathFlavorOf(root)) return false;
  const c = pathKeyOf(child);
  const r = pathKeyOf(root);
  if (c === r) return true;
  return r === '/' ? c.startsWith('/') : c.startsWith(`${r}/`);
}

/** 末段比较键：Windows 形态/宿主不分大小写，POSIX 保留大小写。
 *  用于 PATH 条目/目录名（`nodejs`、`bin`）的判等，替代宿主 `basename` +
 *  无条件 `.toLowerCase()`。 */
export function pathNameKey(p: string): string {
  const normalized = stripExtendedPathPrefix(p);
  const ops = pathOps(normalized);
  const name = ops.basename(normalized);
  return ops === win32 ? name.toLowerCase() : name;
}
