/**
 * pathIdentity — 物理路径身份（realpath）的窄层。
 *
 * 与 `pathFlavor` 的分工：
 *  - `pathFlavor` 做词法键（分隔符 / `.`/`..` / 大小写规则）与 extended-length
 *    前缀处理，**不碰磁盘**；
 *  - 本模块在词法键之上补「符号链接 / junction / 真实大小写」，供需要物理身份
 *    的比较（投影自证、引擎上报 cwd 对账等）使用。
 *
 * 本模块**不定义第二套词法键**：所有键一律委托 `pathKeyOf`；extended-length
 * 前缀实现只在 `pathFlavor`，这里只 re-export / 调用。
 *
 * 失败策略：realpath 失败（路径不存在 / 权限 / 跨平台路径）时回落到词法
 * `resolve`，与既有调用点一致 —— 身份比较不能在悬空路径上抛错。
 */
import { realpathSync } from 'node:fs';

import {
  isPathWithin,
  pathKeyOf,
  pathOps,
  stripExtendedPathPrefix,
} from './pathFlavor';

export { stripExtendedPathPrefix };

/** 词法身份键（extended-length 前缀由 `pathKeyOf` 统一处理，不做 realpath）。
 *  已由调用方 realpath 过的路径用它，避免二次 realpath 的 I/O。 */
export function pathIdentityKey(p: string): string {
  return pathKeyOf(p);
}

/** 规范化到物理路径：优先 realpath（解符号链接 / junction / 真实大小写），
 *  失败回落按路径形态选择的词法 `resolve`；输出统一剥掉 safe extended-length
 *  前缀（设备命名空间保持原样）。 */
export function canonicalPathOf(p: string): string {
  const stripped = stripExtendedPathPrefix(p);
  try {
    return stripExtendedPathPrefix(realpathSync.native(stripped));
  } catch {
    return pathOps(stripped).resolve(stripped);
  }
}

/** 物理路径身份键（realpath + 词法键）。 */
export function canonicalPathKey(p: string): string {
  return pathIdentityKey(canonicalPathOf(p));
}

/** child 是否等于 root 或位于 root 之下（物理身份口径；realpath 由调用方按需
 *  先做）。extended-length / flavor 判定统一由 `pathFlavor.isPathWithin` 处理。 */
export function isPathWithinIdentity(child: string, root: string): boolean {
  return isPathWithin(child, root);
}
