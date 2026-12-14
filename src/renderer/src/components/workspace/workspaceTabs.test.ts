import { describe, expect, it } from 'vitest';

import type { FilePreviewViewState, WorkspacePanelView } from '../../store/chatStoreTypes';
import {
  activateFileTab,
  closeFileTabs,
  collectDirtyPaths,
  computeDisambiguatedDirs,
  findFilePreviewSnap,
  getActiveFile,
  getOpenFiles,
  isFilePreviewSnapDirty,
  normalizeWorkspaceView,
  openFileTab,
} from './workspaceTabs';

describe('workspaceTabs —— 多开文件标签台账纯逻辑', () => {
  it('openFileTab：首次打开追加常驻标签，再次打开同路径复用槽位并更新行号（不重复）', () => {
    let view: WorkspacePanelView | undefined;
    view = openFileTab(view, { path: '/repo/a.ts' });
    view = openFileTab(view, { path: '/repo/b.ts' });
    expect(getOpenFiles(view).map((f) => f.path)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(getActiveFile(view)?.path).toBe('/repo/b.ts');
    expect(view.file?.path).toBe('/repo/b.ts');

    // 重新打开 a.ts 带行号：不新增重复标签，激活并更新 line/lineNonce
    view = openFileTab(view, { path: '/repo/a.ts', line: 42, lineNonce: 7 });
    expect(getOpenFiles(view).map((f) => f.path)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(getActiveFile(view)).toEqual({ path: '/repo/a.ts', line: 42, lineNonce: 7 });
  });

  it('openFileTab：Windows 盘符大小写/分隔符差异复用同一标签不重复', () => {
    let view = openFileTab(undefined, { path: 'C:\\Work\\src\\App.tsx' });
    view = openFileTab(view, { path: 'c:/work/src/app.tsx', line: 10 });
    expect(getOpenFiles(view)).toHaveLength(1);
    expect(getActiveFile(view)?.line).toBe(10);
  });

  it('activateFileTab：切换激活态同步更新 activeFilePath 与兼容字段 file', () => {
    let view = openFileTab(undefined, { path: '/repo/a.ts' });
    view = openFileTab(view, { path: '/repo/b.ts' });
    view = activateFileTab(view, '/repo/a.ts');
    expect(view.activeFilePath).toBe('/repo/a.ts');
    expect(view.file?.path).toBe('/repo/a.ts');
  });

  it('closeFileTabs：关闭激活项回退至相邻标签；关闭非激活项保持原激活态；全关自动展开文件树', () => {
    let view = openFileTab(undefined, { path: '/repo/a.ts' });
    view = openFileTab(view, { path: '/repo/b.ts' });
    view = openFileTab(view, { path: '/repo/c.ts' });
    view = { ...view, fileTreeCollapsed: true };

    // 激活为 c.ts 时关闭非激活的 a.ts → 保持 c.ts 激活，fileTreeCollapsed 不变
    view = closeFileTabs(view, ['/repo/a.ts']);
    expect(getOpenFiles(view).map((f) => f.path)).toEqual(['/repo/b.ts', '/repo/c.ts']);
    expect(getActiveFile(view)?.path).toBe('/repo/c.ts');
    expect(view.fileTreeCollapsed).toBe(true);

    // 关闭激活的 c.ts → 回落到相邻的 b.ts
    view = closeFileTabs(view, ['/repo/c.ts']);
    expect(getOpenFiles(view).map((f) => f.path)).toEqual(['/repo/b.ts']);
    expect(getActiveFile(view)?.path).toBe('/repo/b.ts');

    // 关闭最后一个标签 → openFiles 清空，file/activeFilePath 归 null，fileTreeCollapsed 自动复位 false
    view = closeFileTabs(view, ['/repo/b.ts']);
    expect(getOpenFiles(view)).toEqual([]);
    expect(getActiveFile(view)).toBeNull();
    expect(view.file).toBeNull();
    expect(view.activeFilePath).toBeNull();
    expect(view.fileTreeCollapsed).toBe(false);
  });

  it('normalizeWorkspaceView：兼容仅传旧字段 file 的调用方并保持多标签同步', () => {
    const legacy: WorkspacePanelView = { file: { path: '/repo/a.ts' }, diff: null };
    expect(getOpenFiles(legacy).map((f) => f.path)).toEqual(['/repo/a.ts']);
    expect(getActiveFile(legacy)?.path).toBe('/repo/a.ts');

    const added = normalizeWorkspaceView(legacy, { file: { path: '/repo/b.ts' } });
    expect(added.openFiles?.map((f) => f.path)).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(added.activeFilePath).toBe('/repo/b.ts');

    const clearedDiff = normalizeWorkspaceView({ ...added, changesListCollapsed: true, diff: { path: '/repo/a.ts', external: false } }, { diff: null });
    expect(clearedDiff.changesListCollapsed).toBe(false);
  });

  it('computeDisambiguatedDirs：唯一文件名不附提示；同名文件逐层扩展至最小可区分父目录', () => {
    const map = computeDisambiguatedDirs([
      '/repo/src/main/index.ts',
      '/repo/src/renderer/index.ts',
      '/repo/src/unique.ts',
    ]);
    expect(map['/repo/src/unique.ts']).toBeUndefined();
    expect(map['/repo/src/main/index.ts']).toBe('main');
    expect(map['/repo/src/renderer/index.ts']).toBe('renderer');

    // 末尾一级父目录仍冲突时自动扩展两级
    const deeper = computeDisambiguatedDirs([
      '/repo/apps/desktop/ui/index.ts',
      '/repo/apps/mobile/ui/index.ts',
    ]);
    expect(deeper['/repo/apps/desktop/ui/index.ts']).toBe('desktop/ui');
    expect(deeper['/repo/apps/mobile/ui/index.ts']).toBe('mobile/ui');
  });

  it('collectDirtyPaths & findFilePreviewSnap：正确识别脏草稿（含 Windows 大小写路径匹配）', () => {
    const byPath: Record<string, FilePreviewViewState | undefined> = {
      'C:\\Work\\a.ts': { mode: 'edit', draft: 'edited', baseline: 'orig' },
      'C:\\Work\\b.ts': { mode: 'edit', draft: 'same', baseline: 'same' },
      'C:\\Work\\c.ts': { mode: 'preview' },
    };
    expect(isFilePreviewSnapDirty(byPath['C:\\Work\\a.ts'])).toBe(true);
    expect(isFilePreviewSnapDirty(byPath['C:\\Work\\b.ts'])).toBe(false);
    expect(findFilePreviewSnap(byPath, 'c:/work/a.ts')?.key).toBe('C:\\Work\\a.ts');
    expect(collectDirtyPaths(['c:/work/a.ts', 'c:/work/b.ts', 'c:/work/c.ts'], byPath)).toEqual(['c:/work/a.ts']);
  });
});
