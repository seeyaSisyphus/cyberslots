/**
 * fsEventPlan — 「工作区文件被删/改名」事件 → 视图层动作的**纯函数**判定。
 *
 * 为什么单独成文件：这段判据曾直接写在 WorkspacePanel 的消费 effect 里，而该
 * effect 零测试 —— 一个真实缺陷（目录改名时只迁移了「当前打开文件」的快照键，
 * 同目录下其它未打开文件的脏草稿全部搁浅在旧路径）因此在实现期与单测期都未被
 * 发现。抽成纯函数后可用 vitest 直接钉住，不再依赖挂载整个面板。
 *
 * 语义（对齐 VS Code 的 orphan 处理）：
 *  - 改名/移动 → 快照键按**事件自身的 old→new** 整棵子树迁移（不是「按当前打开
 *    文件的路径」迁移：那样只能迁到打开的那一个），且打开中的文件/diff 路径重关联；
 *  - 删除 → 干净预览直接关闭（应用内删除即关闭）；有未保存改动只触发探针，
 *    由 FilePreview 确认后进 orphan 态保留内容（脏编辑器永不自动关闭）。
 */

import type { FilePreviewViewState, FsPathEvent, WorkspacePanelView } from '../../store/chatStore';
import {
  isPathSameOrUnder,
  panelPathEq,
  rebaseCanonicalPath,
  type CanonicalPathOptions,
} from '../../store/rightPanelMemoryStore';
import { findFilePreviewSnap, getActiveFile, getOpenFiles, isFilePreviewSnapDirty } from './workspaceTabs';

export interface FsEventPlan {
  /** 快照键迁移范围（按事件自身 old→new；dir=true 覆盖整棵子树）。无命中时也传，
   *  由 store 侧自行判空（无命中不写入，零副作用）。 */
  moveSnapshots: { oldPath: string; newPath: string; dir: boolean } | null;
  /** 当前激活文件应重关联到的新路径（null = 不涉及；保留兼容旧调用方/单测）。 */
  filePath: string | null;
  /** 所有命中改名/移动的已打开标签路径映射（空数组 = 不涉及）。 */
  movedFiles: Array<{ oldPath: string; newPath: string }>;
  /** 打开中的 diff 应重关联到的新路径（null = 不涉及）。 */
  diffPath: string | null;
  /** 当前激活文件命中删除且干净（保留兼容旧调用方/单测）。 */
  closeCleanFile: string | null;
  /** 所有命中删除且**无**未保存改动的已打开文件标签（关闭并清快照）。 */
  closeCleanFiles: string[];
  /** 命中删除且**有**未保存改动 → 触发探针（不关闭）。 */
  probeFile: boolean;
  /** 所有命中删除且有未保存改动的已打开文件路径。 */
  probeFiles: string[];
  /** 命中删除 → 关闭该 diff 视图。 */
  closeDiff: boolean;
}

const IDLE: FsEventPlan = {
  moveSnapshots: null,
  filePath: null,
  movedFiles: [],
  diffPath: null,
  closeCleanFile: null,
  closeCleanFiles: [],
  probeFile: false,
  probeFiles: [],
  closeDiff: false,
};

/** 路径是否命中「被删对象」（目录删除命中其整棵子树）。 */
function hitByDelete(p: string, ev: FsPathEvent, pathOpts?: CanonicalPathOptions): boolean {
  return ev.dir ? isPathSameOrUnder(p, ev.path, pathOpts) : panelPathEq(p, ev.path, pathOpts);
}

export function planFsEvent(
  ev: FsPathEvent,
  view: WorkspacePanelView | undefined,
  snapshots: Record<string, FilePreviewViewState | undefined> | undefined,
  pathOpts?: CanonicalPathOptions,
): FsEventPlan {
  const openFiles = getOpenFiles(view);
  const activeFile = getActiveFile(view, pathOpts);

  if (ev.kind === 'moved' && ev.newPath) {
    const newPath = ev.newPath;
    const movedFiles: Array<{ oldPath: string; newPath: string }> = [];
    for (const f of openFiles) {
      const next = rebaseCanonicalPath(f.path, ev.path, newPath, ev.dir, pathOpts);
      if (next) movedFiles.push({ oldPath: f.path, newPath: next });
    }
    return {
      ...IDLE,
      moveSnapshots: { oldPath: ev.path, newPath, dir: ev.dir },
      filePath: activeFile ? rebaseCanonicalPath(activeFile.path, ev.path, newPath, ev.dir, pathOpts) : null,
      movedFiles,
      diffPath: view?.diff ? rebaseCanonicalPath(view.diff.path, ev.path, newPath, ev.dir, pathOpts) : null,
    };
  }
  if (ev.kind !== 'deleted') return IDLE;

  const closeCleanFiles: string[] = [];
  const probeFiles: string[] = [];
  for (const f of openFiles) {
    if (!hitByDelete(f.path, ev, pathOpts)) continue;
    const snap = findFilePreviewSnap(snapshots, f.path, pathOpts)?.snap;
    if (isFilePreviewSnapDirty(snap)) probeFiles.push(f.path);
    else closeCleanFiles.push(f.path);
  }
  const activeClean = activeFile && closeCleanFiles.some((p) => panelPathEq(p, activeFile.path, pathOpts)) ? activeFile.path : null;
  return {
    ...IDLE,
    closeCleanFile: activeClean,
    closeCleanFiles,
    probeFile: probeFiles.length > 0,
    probeFiles,
    closeDiff: !!view?.diff && hitByDelete(view.diff.path, ev, pathOpts),
  };
}
