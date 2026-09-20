/**
 * virtualPath — 引擎**虚拟命名空间**路径的唯一真源（纯函数，双端可用）。
 *
 * 为什么下沉到 shared：这条判据原本有 4 份内联拷贝（适配器一份 + 主进程
 * `SessionManager.noteEdit` + `changeTracker` + 渲染层 `canOpenPanel`），而
 * 渲染层**不能** import 主进程的 `toolCard.ts` —— 只有 shared 能被四者共用。
 *
 * 引擎的内部 scheme（`agent://` `pr://` `local://` `xd://` `conflict://` …）会自然
 * 出现在工具 locations 与编辑路径里，一旦落进变更台账就变成「改了 0 个文件却多了
 * 一条变更」的假台账。
 */

/** 形如 `scheme://` 的虚拟路径（大小写不敏感）。 */
export const VIRTUAL_URI_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** 是否为引擎虚拟路径（非磁盘路径）。 */
export function isVirtualPath(path: string): boolean {
  return VIRTUAL_URI_RE.test(path);
}

/** 过滤虚拟路径与空串。无可保留项时返回 undefined（便于条件建键）。 */
export function filterLocations(locations?: readonly string[]): string[] | undefined {
  if (!locations?.length) return undefined;
  const kept = locations.filter((p) => typeof p === 'string' && p.length > 0 && !isVirtualPath(p));
  return kept.length > 0 ? kept : undefined;
}
