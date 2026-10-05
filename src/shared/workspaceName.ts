/**
 * workspaceName — 命名工作区「显示名 / 空名兜底」的唯一真源（纯函数，零平台依赖）。
 *
 * 为什么下沉到 shared：这条规则历史上在**三处**各写了一遍 ——
 *   ① 主进程 `workspace.paths.workspaceDisplayName`（node basename 版）；
 *   ② 主进程 `SessionManager.sessionWorkspaceUpdate` 的目录公告 label（内联再抄一遍）；
 *   ③ 手机端 `WorkspaceCreateSheet` 的 autoName 预览（`baseName` 版）；
 * 而两端弹窗还各自决定「要不要把首个目录名预填进名称框」，结果同一操作在手机端落
 * 单目录名、桌面端落目录集合名，UI 承诺（`留空将自动命名为 alpha + beta`）与实现不一致。
 * 收敛后：**空名 = 自动按目录名**（`alpha + beta`），两端与主进程同一实现、同一答案。
 *
 * 基名取 `@shared/format.baseName`（剥离尾分隔符后取末段）：磁盘根 `C:\` 归一为 `C:`，
 * 与全应用其他「路径显示基名」展示位同口径。
 */

import { baseName } from './format';

/** 自动显示名：各目录基名以 ` + ` 连接（顺序保留，重名时由 UI 悬浮展示完整路径区分）。 */
export function workspaceDisplayName(roots: string[]): string {
  return roots.map((r) => baseName(r) || r).join(' + ');
}

/** 空名兜底唯一入口：显式名（去空白）优先，留空则回落目录集合自动名。
 *  主进程与两端弹窗必须都走这里 —— 各处自行 `name || xxx` 会让「留空」语义再次分叉。 */
export function resolveWorkspaceName(name: string | undefined, roots: string[]): string {
  return name?.trim() || workspaceDisplayName(roots);
}
