/**
 * piCatalogRevision — Pi 目录 revision 的**渲染层对账令牌**（契约 448 叶子模块）。
 *
 * 为什么不做成 store 字段：revision 只用于「配置快照 vs 独立目录请求」的新旧对账，
 * 不参与渲染；放 store 会让每次目录更新多一次无意义的重渲染，也会让 chatStore
 * 体量棘轮为一行元数据买单。生命周期与 `piModels` 同步：路径变更/测试重置时清零。
 */

let revision = 0;

export function getPiCatalogRevision(): number {
  return revision;
}

/** 单调推进（迟到的低 revision 不得把对账水位拉回）。 */
export function setPiCatalogRevision(next: number): void {
  if (Number.isFinite(next) && next > revision) revision = next;
}

/** CLI 路径变更 / 测试：目录展示态被清空，对账水位同步清零。 */
export function resetPiCatalogRevision(): void {
  revision = 0;
}
