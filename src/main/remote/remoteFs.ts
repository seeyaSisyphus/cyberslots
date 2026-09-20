/**
 * remoteFs  手机端只读工作区文件访问的会话边界与限额（RpcHandler fs.* 共用）。
 * 纯函数/常量，不 import electron，可直接 vitest。
 */

import { isAbsolute, resolve } from 'node:path';

import type { SessionMeta } from '@shared/types';
import { RemoteError } from './deviceRegistry';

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

/** 会话生效的 workspace 根目录（旧数据/普通项目回退 cwd）。 */
export function sessionRootsOf(meta: SessionMeta): string[] {
  if (meta.workspaceRoots?.length) return [...meta.workspaceRoots];
  if (meta.cwd) return [meta.cwd];
  return [];
}

/** 路径比较键：分隔符统一、Windows 大小写不敏感（与桌面 ownerRoot 同口径）。 */
export function remoteFsKey(p: string): string {
  const r = resolve(p);
  const sep = process.platform === 'win32' ? '\\' : '/';
  const norm = process.platform === 'win32' ? r.replace(/\//g, '\\').toLowerCase() : r;
  const re = sep === '\\' ? /\\+$/ : /\/+$/;
  return norm === sep ? norm : norm.replace(re, '');
}

/**
 * 手机端 fs.* 的会话边界：path 必须为绝对路径且落在会话 workspace 根之一。
 * 返回归属根 + resolve 后的目标路径。纯词法前缀判定；真实读写路径还会由
 * fsService.assertInside 再做 realpath 校验（symlink 逃逸兜底）。
 */
export function resolveSessionFs(meta: SessionMeta, raw: string): { root: string; target: string } {
  if (raw.includes('\0')) throw new RemoteError(-32602, 'invalid_params: path');
  if (!isAbsolute(raw)) throw new RemoteError(-32602, 'path_not_absolute');
  const roots = sessionRootsOf(meta);
  if (roots.length === 0) throw new RemoteError(-32602, 'no_workspace');
  const target = resolve(raw);
  const key = remoteFsKey(target);
  let bestRoot = roots[0]!;
  let bestLen = -1;
  for (const root of roots) {
    const rk = remoteFsKey(root);
    const prefix = rk === '/' ? '/' : rk + (process.platform === 'win32' ? '\\' : '/');
    if (key === rk || key.startsWith(prefix)) {
      if (rk.length > bestLen) {
        bestLen = rk.length;
        bestRoot = root;
      }
    }
  }
  if (bestLen < 0) throw new RemoteError(-32602, 'path_outside_workspace');
  return { root: bestRoot, target };
}

export function remoteFsError(err: unknown, fallback: string): RemoteError {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('Path escapes')) return new RemoteError(-32602, 'path_outside_workspace');
  if (msg.includes('ENOENT') || msg.includes('no such file') || msg.includes('not a directory')) return new RemoteError(-32602, 'file_not_found');
  if (msg.includes('EACCES') || msg.includes('EPERM') || msg.includes('permission')) return new RemoteError(-32602, 'file_unavailable');
  return new RemoteError(-32602, fallback);
}
