/**
 * fsGuard 写闸口 —— fsService 写路径的敏感目录判定。
 *
 * 拆成独立模块是为可测性：匹配判定是纯函数（assertFsEditAllowed），
 * 可直接 vitest；日志由调用侧（fsService）在 catch 里统一记 warn。
 * shared/fsGuard 只做 glob/前缀匹配，realpath 解析归本模块（调用侧约定：
 * 判定时必须先过 realpathResolved，防 symlink/.. 逃逸）。
 */

import { realpath as realpathCb, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { FsGuardRule } from '@shared/types';
// 注意：这里用相对路径而非 '@shared/fsGuard' —— vitest 不读 electron-vite 的
// alias 配置，运行时 import 必须相对路径才能在单测中解析（type-only 不受影响）。
import { matchFsGuard, normalizeFsPath } from '../../shared/fsGuard';
import { L } from '../i18n';

/** realpath 兜底：目标存在直接 realpath；不存在则向上找最近已存在祖先
 *  realpath 后拼回剩余段（防「父目录是指向别处的 symlink」逃逸）。
 *  一路到根都不存在则原样返回 resolve 结果。
 *  用 `realpathSync.native`：非 native 实现不会展开 Windows 8.3 短名（RUNNER~1），
 *  与本模块之外的 `fs/promises.realpath` 口径不一致，会把同一目录判成两个路径。 */
export function realpathResolved(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return cur;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

/** `realpath` 的异步 native 口径（与 `realpathResolved` 同一实现）。
 *  非 native 的 `fs/promises.realpath` 不展开 Windows 8.3 短名（`RUNNER~1`），
 *  与 `realpathResolved` 混用时同一目录会算出两个字符串 —— 隔离根包含判定会把
 *  「自己的子目录」误判成越界。失败语义与 `fs/promises.realpath` 一致（抛原始
 *  errno），调用方仍可依赖 ENOENT 等分支。 */
const realpathNativeAsync = promisify(realpathCb.native) as (p: string) => Promise<string>;

export async function realpathResolvedAsync(p: string): Promise<string> {
  return realpathNativeAsync(p);
}

/** fsGuard 写闸口（纯函数）：targetPath 须已过 realpathResolved。
 *  deny 命中 → 拒绝；approve 命中 → 面板直编不放行（须走会话审批通道）；
 *  未命中 → 放行（返回 undefined）。命中规则的 pattern 写入错误消息。 */
export function assertFsEditAllowed(rules: FsGuardRule[], targetPath: string): void {
  const rule = matchFsGuard(rules, 'edit', targetPath);
  if (!rule) return;
  const target = normalizeFsPath(targetPath);
  if (rule.effect === 'deny') {
    throw new Error(
      L(
        `路径命中敏感目录规则，已拒绝编辑（规则：${rule.pattern}）：${target}`,
        `Edit denied by protected-directory rule (${rule.pattern}): ${target}`,
      ),
    );
  }
  throw new Error(
    L(
      `该路径命中敏感目录规则（需人工审批），面板直接编辑不被允许，请通过会话审批通道操作（规则：${rule.pattern}）：${target}`,
      `This path matches a protected-directory rule that requires manual approval; direct panel editing is not allowed. Use the session approval channel instead (rule: ${rule.pattern}): ${target}`,
    ),
  );
}
