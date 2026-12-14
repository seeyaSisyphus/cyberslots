/**
 * workspaceTabs — 工作区右侧文件面板多开标签的纯逻辑真源。
 *
 * 保持零 React / DOM 依赖，供 chatStore、WorkspacePanel、EditorTabBar、
 * fsEventPlan 与单测共享，确保多开标签、激活态、同名消歧、脏草稿检测与
 * 兼容字段 `file` 始终严格一致。
 */

import { pathBaseName } from '@shared/remote';
import type { FilePreviewViewState, WorkspaceFileView, WorkspacePanelView } from '../../store/chatStoreTypes';
import { panelPathEq, type CanonicalPathOptions } from '../../store/rightPanelMemoryStore';

/** 取出当前打开的文件标签列表（兼容仅设置了旧字段 `file` 的快照/单测）。 */
export function getOpenFiles(view: WorkspacePanelView | undefined): WorkspaceFileView[] {
  if (!view) return [];
  if (Array.isArray(view.openFiles)) return view.openFiles;
  return view.file ? [view.file] : [];
}

/** 取出当前激活的文件视图（无打开文件时返回 null）。 */
export function getActiveFile(
  view: WorkspacePanelView | undefined,
  pathOpts?: CanonicalPathOptions,
): WorkspaceFileView | null {
  const files = getOpenFiles(view);
  if (files.length === 0) return null;
  if (view?.activeFilePath) {
    const byActive = files.find((f) => panelPathEq(f.path, view.activeFilePath!, pathOpts));
    if (byActive) return byActive;
  }
  if (view?.file) {
    const byFile = files.find((f) => panelPathEq(f.path, view.file!.path, pathOpts));
    if (byFile) return byFile;
  }
  return files[files.length - 1] ?? null;
}

/** 判断单条预览快照是否含有未保存草稿。 */
export function isFilePreviewSnapDirty(snap: FilePreviewViewState | undefined): boolean {
  return snap !== undefined && snap.draft !== undefined && snap.draft !== snap.baseline;
}

/** 按路径规范化口径查找文件预览快照（兼容 Windows 大小写与斜杠差异及已登记大小写不敏感根）。 */
export function findFilePreviewSnap(
  byPath: Record<string, FilePreviewViewState | undefined> | undefined,
  targetPath: string,
  pathOpts?: CanonicalPathOptions,
): { key: string; snap: FilePreviewViewState } | null {
  if (!byPath) return null;
  const direct = byPath[targetPath];
  if (direct !== undefined) return { key: targetPath, snap: direct };
  for (const [key, snap] of Object.entries(byPath)) {
    if (snap !== undefined && panelPathEq(key, targetPath, pathOpts)) {
      return { key, snap };
    }
  }
  return null;
}

/** 筛出目标路径列表中当前存在未保存草稿的路径。 */
export function collectDirtyPaths(
  paths: readonly string[],
  byPath: Record<string, FilePreviewViewState | undefined> | undefined,
  pathOpts?: CanonicalPathOptions,
): string[] {
  if (!byPath || paths.length === 0) return [];
  return paths.filter((p) => isFilePreviewSnapDirty(findFilePreviewSnap(byPath, p, pathOpts)?.snap));
}

function dedupeOpenFiles(
  files: readonly WorkspaceFileView[],
  pathOpts?: CanonicalPathOptions,
): WorkspaceFileView[] {
  const out: WorkspaceFileView[] = [];
  for (const f of files) {
    if (!f?.path) continue;
    if (out.some((x) => panelPathEq(x.path, f.path, pathOpts))) continue;
    out.push(f);
  }
  return out;
}

/** 打开或聚焦一个文件标签：已开则复用原槽位并更新行号/来源，未开则追加常驻标签。 */
export function openFileTab(
  view: WorkspacePanelView | undefined,
  item: WorkspaceFileView,
  pathOpts?: CanonicalPathOptions,
): WorkspacePanelView {
  const base: WorkspacePanelView = { file: null, diff: null, ...view };
  const files = getOpenFiles(view);
  const idx = files.findIndex((f) => panelPathEq(f.path, item.path, pathOpts));
  let nextFiles: WorkspaceFileView[];
  let active: WorkspaceFileView;
  if (idx >= 0) {
    const prev = files[idx]!;
    active = {
      ...prev,
      ...(item.line !== undefined ? { line: item.line } : {}),
      ...(item.lineNonce !== undefined ? { lineNonce: item.lineNonce } : {}),
      ...(item.sourceSessionId !== undefined ? { sourceSessionId: item.sourceSessionId } : {}),
    };
    nextFiles = files.map((f, i) => (i === idx ? active : f));
  } else {
    active = item;
    nextFiles = [...files, item];
  }
  return {
    ...base,
    openFiles: nextFiles,
    activeFilePath: active.path,
    file: active,
  };
}

/** 切换激活的文件标签（目标不存在时原样返回）。 */
export function activateFileTab(
  view: WorkspacePanelView | undefined,
  path: string,
  pathOpts?: CanonicalPathOptions,
): WorkspacePanelView {
  const base: WorkspacePanelView = { file: null, diff: null, ...view };
  const files = getOpenFiles(view);
  const hit = files.find((f) => panelPathEq(f.path, path, pathOpts));
  if (!hit) return base;
  return {
    ...base,
    openFiles: files,
    activeFilePath: hit.path,
    file: hit,
  };
}

/** 关闭指定的一组文件标签：关闭激活项时落到相邻标签；全部关闭时自动展开文件树。 */
export function closeFileTabs(
  view: WorkspacePanelView | undefined,
  paths: readonly string[],
  pathOpts?: CanonicalPathOptions,
): WorkspacePanelView {
  const base: WorkspacePanelView = { file: null, diff: null, ...view };
  const files = getOpenFiles(view);
  if (files.length === 0 || paths.length === 0) {
    return {
      ...base,
      openFiles: files,
      activeFilePath: getActiveFile(view, pathOpts)?.path ?? null,
      file: getActiveFile(view, pathOpts),
    };
  }
  const isClosing = (p: string): boolean => paths.some((target) => panelPathEq(p, target, pathOpts));
  const active = getActiveFile(view, pathOpts);
  const oldIdx = active ? files.findIndex((f) => panelPathEq(f.path, active.path, pathOpts)) : -1;
  const remaining = files.filter((f) => !isClosing(f.path));

  let nextActive: WorkspaceFileView | null = null;
  if (remaining.length > 0) {
    if (active && !isClosing(active.path)) {
      nextActive = remaining.find((f) => panelPathEq(f.path, active.path, pathOpts)) ?? remaining[0]!;
    } else {
      const nextIdx = Math.min(Math.max(oldIdx, 0), remaining.length - 1);
      nextActive = remaining[nextIdx] ?? remaining[0]!;
    }
  }

  return {
    ...base,
    openFiles: remaining,
    activeFilePath: nextActive?.path ?? null,
    file: nextActive,
    ...(remaining.length === 0 ? { fileTreeCollapsed: false } : {}),
  };
}

/** 合并并规范化 WorkspacePanelView 补丁，保证兼容旧调用方（仅传 `file`）与新多标签字段严格同步。 */
export function normalizeWorkspaceView(
  prev: WorkspacePanelView | undefined,
  patch: Partial<WorkspacePanelView>,
  pathOpts?: CanonicalPathOptions,
): WorkspacePanelView {
  const base: WorkspacePanelView = { file: null, diff: null, ...prev };
  let merged: WorkspacePanelView = { ...base, ...patch };

  if (patch.openFiles !== undefined) {
    const deduped = dedupeOpenFiles(patch.openFiles, pathOpts);
    const desiredActive =
      patch.activeFilePath !== undefined
        ? patch.activeFilePath
        : patch.file !== undefined
          ? (patch.file?.path ?? null)
          : (base.activeFilePath ?? base.file?.path ?? null);
    let activeItem = desiredActive ? (deduped.find((f) => panelPathEq(f.path, desiredActive, pathOpts)) ?? null) : null;
    if (!activeItem && deduped.length > 0 && patch.activeFilePath !== null) {
      activeItem = deduped[deduped.length - 1] ?? null;
    }
    merged = {
      ...merged,
      openFiles: deduped,
      activeFilePath: activeItem?.path ?? null,
      file: activeItem,
      ...(deduped.length === 0 ? { fileTreeCollapsed: false } : {}),
    };
  } else if (patch.file !== undefined) {
    if (patch.file) {
      const opened = openFileTab(base, patch.file, pathOpts);
      merged = { ...merged, openFiles: opened.openFiles, activeFilePath: opened.activeFilePath, file: opened.file };
    } else {
      const active = getActiveFile(base, pathOpts);
      const closed = active ? closeFileTabs(base, [active.path], pathOpts) : { ...base, openFiles: [], activeFilePath: null, file: null, fileTreeCollapsed: false };
      merged = {
        ...merged,
        openFiles: closed.openFiles,
        activeFilePath: closed.activeFilePath,
        file: closed.file,
        ...(closed.openFiles?.length === 0 ? { fileTreeCollapsed: false } : {}),
      };
    }
  } else if (patch.activeFilePath !== undefined) {
    if (patch.activeFilePath) {
      const activated = activateFileTab(base, patch.activeFilePath, pathOpts);
      merged = { ...merged, openFiles: activated.openFiles, activeFilePath: activated.activeFilePath, file: activated.file };
    } else {
      merged = { ...merged, activeFilePath: null, file: null };
    }
  }

  if (patch.diff === null) {
    merged = { ...merged, changesListCollapsed: false };
  }
  return merged;
}

function parentSegments(rawPath: string): string[] {
  const cleaned = rawPath.replace(/[\\/]+$/, '');
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'));
  if (idx <= 0) return [];
  return cleaned
    .slice(0, idx)
    .split(/[\\/]+/)
    .filter(Boolean);
}

/**
 * 为已打开标签中同名的文件计算最小可区分父目录后缀（VS Code 同款消歧语义）：
 *  - 唯一文件名不附加目录提示；
 *  - 多个同名文件（如 `src/main/index.ts` 与 `src/renderer/index.ts`）从末尾父目录向上逐层扩展，
 *    直到碰撞项彼此区分（得到 `main` / `renderer`，或更深碰撞时 `a/components` / `b/components`）。
 */
export function computeDisambiguatedDirs(paths: readonly string[]): Record<string, string> {
  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const base = pathBaseName(p).toLowerCase();
    const list = groups.get(base);
    if (list) list.push(p);
    else groups.set(base, [p]);
  }

  const out: Record<string, string> = {};
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const segsByPath = new Map<string, string[]>();
    const depthByPath = new Map<string, number>();
    for (const p of group) {
      segsByPath.set(p, parentSegments(p));
      depthByPath.set(p, 1);
    }

    const labelOf = (p: string): string => {
      const segs = segsByPath.get(p) ?? [];
      const depth = depthByPath.get(p) ?? 1;
      return segs.length === 0 ? '' : segs.slice(-depth).join('/');
    };

    // 最多沿目录层级推进至最长路径深度，收敛必终止。
    const maxDepth = Math.max(1, ...[...segsByPath.values()].map((s) => s.length));
    for (let step = 0; step < maxDepth; step++) {
      const buckets = new Map<string, string[]>();
      for (const p of group) {
        const lbl = labelOf(p).toLowerCase();
        const b = buckets.get(lbl);
        if (b) b.push(p);
        else buckets.set(lbl, [p]);
      }
      let expanded = false;
      for (const collided of buckets.values()) {
        if (collided.length < 2) continue;
        for (const p of collided) {
          const segs = segsByPath.get(p) ?? [];
          const cur = depthByPath.get(p) ?? 1;
          if (cur < segs.length) {
            depthByPath.set(p, cur + 1);
            expanded = true;
          }
        }
      }
      if (!expanded) break;
    }

    for (const p of group) {
      const lbl = labelOf(p);
      if (lbl) out[p] = lbl;
    }
  }
  return out;
}
