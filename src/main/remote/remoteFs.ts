/**
 * remoteFs  手机端只读工作区文件访问的会话边界与限额（RpcHandler fs.* 共用）。
 * 纯函数/常量，不 import electron，可直接 vitest。
 */

import { extractEngineArtifactRoot } from '@shared/localLinks';
import { sessionRootsOf } from '@shared/sessionRoots';
import type { SessionMeta } from '@shared/types';

import { isAbsolutePath, isPathWithin, pathKeyOf, pathOps } from '../util/pathFlavor';
import { RemoteError } from './deviceRegistry';

export { sessionRootsOf };

/** 图片内联上限：2MB。再大的图不把 base64 塞进 WebSocket，手机端退化为二进制占位。 */
export const IMAGE_INLINE_MAX_BYTES = 2 * 1024 * 1024;
/** 单次 fs.gitStatus 最多回传条目数，防巨型仓库把 RPC 响应撑破。 */
export const GIT_STATUS_MAX_ENTRIES = 50_000;
/** 单层目录条目上限：与 fs.browse 的 1000 不同，文件树需要文件；5000 足以覆盖常规目录且 RPC 可承受。 */
export const FS_TREE_MAX_ENTRIES = 5000;
/** 单文件 diff 单侧内容上限：独立于预览读上限（2MB）的 RPC 载荷闸门，防大文件 diff 撑爆。 */
export const DIFF_REMOTE_MAX_CHARS = 512 * 1024;
/** 手机端文件编辑的全量读/写上限：2MB。超限拒绝进入编辑——绝不拿截断文本
 *  当草稿（保存会把文件后半段静默删掉），由手机端提示回电脑端编辑。 */
export const FS_EDIT_MAX_BYTES = 2 * 1024 * 1024;

/** 路径比较键（兼容导出）：唯一实现见 `util/pathFlavor.pathKeyOf`。 */
export { pathKeyOf as remoteFsKey };

/**
 * 手机端 fs.* 的会话边界：path 必须为绝对路径且落在会话 workspace 根之一。
 * 返回归属根 + resolve 后的目标路径。纯词法前缀判定；真实读写路径还会由
 * fsService.assertInside 再做 realpath 校验（symlink 逃逸兜底）。
 * 路径语义按**字符串形态**选（C:\ / C:/ 在 Linux 宿主也走 win32），
 * 绝对性、resolve 与包含关系共用同一 flavor（见 util/pathFlavor）。
 */
export function resolveSessionFs(meta: SessionMeta, raw: string): { root: string; target: string } {
  if (raw.includes('\0')) throw new RemoteError(-32602, 'invalid_params: path');
  if (!isAbsolutePath(raw)) throw new RemoteError(-32602, 'path_not_absolute');
  const roots = sessionRootsOf(meta);
  if (roots.length === 0) throw new RemoteError(-32602, 'no_workspace');
  const target = pathOps(raw).resolve(raw);
  let bestRoot = roots[0]!;
  let bestLen = -1;
  for (const root of roots) {
    if (!isPathWithin(target, root)) continue;
    const rk = pathKeyOf(root);
    if (rk.length > bestLen) {
      bestLen = rk.length;
      bestRoot = root;
    }
  }
  if (bestLen < 0) throw new RemoteError(-32602, 'path_outside_workspace');
  return { root: bestRoot, target };
}

/**
 * 手机端只读预览入口（fs.resolve / fs.read / fs.exists / fs.gitBase / 附件引用）的边界解析：
 *  1. 优先匹配会话工作区根（`inWorkspace: true`）；
 *  2. 工作区外路径若属于受信任的引擎/系统受管产物目录且通过凭据黑名单校验，放行只读预览（`inWorkspace: false`）；
 *  3. 写入口（`fs.write`）与目录树枚举（`fs.tree`）严禁调用本函数，必须继续走 `resolveSessionFs` 锁死工作区根。
 */
export function resolveSessionReadFs(
  meta: SessionMeta,
  raw: string,
): { root: string; target: string; inWorkspace: boolean } {
  if (raw.includes('\0')) throw new RemoteError(-32602, 'invalid_params: path');
  if (!isAbsolutePath(raw)) throw new RemoteError(-32602, 'path_not_absolute');
  const roots = sessionRootsOf(meta);
  const target = pathOps(raw).resolve(raw);
  let bestRoot = roots[0] ?? '';
  let bestLen = -1;
  for (const root of roots) {
    if (!isPathWithin(target, root)) continue;
    const rk = pathKeyOf(root);
    if (rk.length > bestLen) {
      bestLen = rk.length;
      bestRoot = root;
    }
  }
  if (bestLen >= 0) return { root: bestRoot, target, inWorkspace: true };

  const artifactRoot = extractEngineArtifactRoot(raw);
  if (artifactRoot) {
    const resolvedRoot = pathOps(artifactRoot).resolve(artifactRoot);
    if (isPathWithin(target, resolvedRoot)) {
      return { root: resolvedRoot, target, inWorkspace: false };
    }
  }

  if (roots.length === 0) throw new RemoteError(-32602, 'no_workspace');
  throw new RemoteError(-32602, 'path_outside_workspace');
}

/**
 * 会话作用域的相对/绝对路径解析（只读入口专用）：
 *  - 绝对路径走 `resolveSessionReadFs`（优先工作区根；`requireWorkspace !== true` 时放行引擎受管产物只读预览），
 *    并保留 CommonMark 吞掉工作区根点文件反斜杠分隔符（`\.report.md`）的精确恢复；
 *  - 相对路径复用主进程唯一真源 `resolveWorkspaceFileInRoots`，命中后再经 `resolveSessionFs` 做词法边界判定。
 */
export async function resolveRemoteSessionPath(
  meta: SessionMeta,
  raw: string,
  deps: {
    resolveWorkspaceFile: (root: string, rawPath: string) => Promise<string | null>;
    resolveWorkspaceFileInRoots: (roots: readonly string[], rawPath: string) => Promise<{ path: string } | null>;
  },
  opts?: { requireWorkspace?: boolean },
): Promise<{ root: string; target: string; inWorkspace: boolean }> {
  if (isAbsolutePath(raw)) {
    try {
      return opts?.requireWorkspace ? { ...resolveSessionFs(meta, raw), inWorkspace: true } : resolveSessionReadFs(meta, raw);
    } catch (err) {
      if (!(err instanceof RemoteError) || err.message !== 'path_outside_workspace') throw err;

      // CommonMark consumes a backslash before punctuation in a link destination. For a
      // workspace-root dotfile such as `\.report.md`, that can join the filename to the
      // absolute workspace path (`workspace.report.md`). Recover only an existing exact
      // root child, then run it through the same session boundary gate again.
      const ops = pathOps(raw);
      const target = ops.resolve(raw);
      const targetKey = pathKeyOf(target);
      for (const root of sessionRootsOf(meta)) {
        const rootPath = ops.resolve(root);
        const rootKey = pathKeyOf(rootPath);
        if (!targetKey.startsWith(`${rootKey}.`)) continue;

        const relativePath = target.slice(rootPath.length);
        const expected = ops.resolve(rootPath, relativePath);
        const found = await deps.resolveWorkspaceFile(root, relativePath);
        if (!found || pathKeyOf(found) !== pathKeyOf(expected)) continue;
        return { ...resolveSessionFs(meta, found), inWorkspace: true };
      }
      throw err;
    }
  }
  if (raw.includes('\0')) throw new RemoteError(-32602, 'invalid_params: path');
  const roots = sessionRootsOf(meta);
  if (roots.length === 0) throw new RemoteError(-32602, 'no_workspace');
  const hit = await deps.resolveWorkspaceFileInRoots(roots, raw);
  if (hit) return { ...resolveSessionFs(meta, hit.path), inWorkspace: true };
  throw new RemoteError(-32602, 'file_not_found', { path: raw });
}

export function remoteFsError(err: unknown, fallback: string): RemoteError {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('Path escapes')) return new RemoteError(-32602, 'path_outside_workspace');
  if (msg.includes('ENOENT') || msg.includes('no such file') || msg.includes('not a directory')) return new RemoteError(-32602, 'file_not_found');
  if (msg.includes('EACCES') || msg.includes('EPERM') || msg.includes('permission')) return new RemoteError(-32602, 'file_unavailable');
  return new RemoteError(-32602, fallback);
}
