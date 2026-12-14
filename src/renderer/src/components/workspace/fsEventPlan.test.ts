// @vitest-environment jsdom
// 需要 jsdom：计划函数自 store 模块导入类型与路径判据，而 chatStore 的依赖链
// （logger.ts 等）模块级访问 window。
/**
 * fsEventPlan —— 「工作区文件被删/改名」事件到视图动作的判据契约。
 *
 * 为什么单独钉：这段判据原先内联在 WorkspacePanel 的消费 effect 里（该 effect 零
 * 测试），实现期漏掉一个真实缺陷 —— 目录改名时快照键只按**当前打开文件**的路径迁移，
 * 同目录下「曾打开过、留有脏草稿但当前未打开」的文件全部搁浅在旧路径，用户再也够不着
 * 那些未保存内容。下面的「按事件自身 old→new 迁移整棵子树」用例即该缺陷的回归锚点。
 */

import { describe, expect, it } from 'vitest';

import type { FilePreviewViewState, FsPathEvent, WorkspacePanelView } from '../../store/chatStore';
import { planFsEvent } from './fsEventPlan';

const moved = (path: string, newPath: string, dir: boolean): FsPathEvent =>
  ({ nonce: 1, kind: 'moved', path, newPath, dir });
const deleted = (path: string, dir: boolean): FsPathEvent => ({ nonce: 1, kind: 'deleted', path, dir });

const view = (file?: string, diff?: string): WorkspacePanelView => ({
  file: file ? { path: file } : null,
  diff: diff ? { path: diff, external: false } : null,
});

const dirtySnap = (): FilePreviewViewState => ({ mode: 'edit', draft: 'unsaved', baseline: 'disk' });
const cleanSnap = (): FilePreviewViewState => ({ mode: 'source' });

describe('planFsEvent —— 改名/移动', () => {
  it('迁移范围取**事件自身**的 old→new（不是当前打开文件的路径）', () => {
    const p = planFsEvent(moved('/w/src', '/w/lib', true), view('/w/src/a.ts'), {});
    expect(p.moveSnapshots).toEqual({ oldPath: '/w/src', newPath: '/w/lib', dir: true });
  });

  it('没打开任何文件时也照常给出迁移范围（否则未打开文件的脏草稿会搁浅）', () => {
    const p = planFsEvent(moved('/w/src', '/w/lib', true), view(), {});
    expect(p.moveSnapshots).toEqual({ oldPath: '/w/src', newPath: '/w/lib', dir: true });
  });

  it('打开中的文件在改名目录下 → 重关联到新路径', () => {
    const p = planFsEvent(moved('/w/src', '/w/lib', true), view('/w/src/a.ts'), {});
    expect(p.filePath).toBe('/w/lib/a.ts');
  });

  it('打开中的文件不在改名目录下 → 不重关联（null）', () => {
    const p = planFsEvent(moved('/w/src', '/w/lib', true), view('/w/other.ts'), {});
    expect(p.filePath).toBeNull();
  });

  it('不改名到同名前缀目录（/w/src vs /w/src2）', () => {
    const p = planFsEvent(moved('/w/src', '/w/lib', true), view('/w/src2/a.ts'), {});
    expect(p.filePath).toBeNull();
  });

  it('单文件改名命中打开中的同文件', () => {
    const p = planFsEvent(moved('/w/a.ts', '/w/b.ts', false), view('/w/a.ts'), {});
    expect(p.filePath).toBe('/w/b.ts');
    expect(p.probeFile).toBe(false);
  });

  it('diff 视图同样重关联', () => {
    const p = planFsEvent(moved('/w/src', '/w/lib', true), view(undefined, '/w/src/a.ts'), {});
    expect(p.diffPath).toBe('/w/lib/a.ts');
  });

  it('改名不发关闭/探针动作（重关联而非误判为删除）', () => {
    const p = planFsEvent(moved('/w/a.ts', '/w/b.ts', false), view('/w/a.ts'), { '/w/a.ts': dirtySnap() });
    expect(p.closeCleanFile).toBeNull();
    expect(p.probeFile).toBe(false);
    expect(p.closeDiff).toBe(false);
  });
});

describe('planFsEvent —— 删除', () => {
  it('干净预览命中 → 关闭并清快照', () => {
    const p = planFsEvent(deleted('/w/a.ts', false), view('/w/a.ts'), { '/w/a.ts': cleanSnap() });
    expect(p.closeCleanFile).toBe('/w/a.ts');
    expect(p.probeFile).toBe(false);
  });

  it('有未保存改动命中 → 走探针、不关闭（脏编辑器永不自动关）', () => {
    const p = planFsEvent(deleted('/w/a.ts', false), view('/w/a.ts'), { '/w/a.ts': dirtySnap() });
    expect(p.closeCleanFile).toBeNull();
    expect(p.probeFile).toBe(true);
  });

  it('无快照（如仅预览但从未落快照）→ 按干净处理', () => {
    const p = planFsEvent(deleted('/w/a.ts', false), view('/w/a.ts'), {});
    expect(p.closeCleanFile).toBe('/w/a.ts');
  });

  it('目录被删命中其子树内的打开文件', () => {
    const p = planFsEvent(deleted('/w/src', true), view('/w/src/deep/a.ts'), {});
    expect(p.closeCleanFile).toBe('/w/src/deep/a.ts');
  });

  it('目录被删不影响同名前缀目录（/w/src vs /w/src2）', () => {
    const p = planFsEvent(deleted('/w/src', true), view('/w/src2/a.ts'), {});
    expect(p.closeCleanFile).toBeNull();
    expect(p.probeFile).toBe(false);
  });

  it('删除别的文件不影响当前打开文件', () => {
    const p = planFsEvent(deleted('/w/other.ts', false), view('/w/a.ts'), {});
    expect(p.closeCleanFile).toBeNull();
    expect(p.probeFile).toBe(false);
  });

  it('dir=false 的删除不按前缀命中（改单文件不牵连同目录文件）', () => {
    const p = planFsEvent(deleted('/w/a.ts', false), view('/w/a.ts.bak'), {});
    expect(p.closeCleanFile).toBeNull();
  });

  it('命中 diff → 关闭 diff 视图', () => {
    const p = planFsEvent(deleted('/w/src', true), view(undefined, '/w/src/a.ts'), {});
    expect(p.closeDiff).toBe(true);
  });

  it('Windows 反斜杠/大小写不同的同路径也算命中', () => {
    const p = planFsEvent(deleted('C:\\W\\A.ts', false), view('c:/w/a.ts'), {});
    expect(p.closeCleanFile).toBe('c:/w/a.ts');
  });

  it('多开标签：目录改名同步重关联全部子树标签，目录删除只关干净标签并保留脏标签走探针', () => {
    const multiView: WorkspacePanelView = {
      openFiles: [{ path: '/w/src/a.ts' }, { path: '/w/src/b.ts' }, { path: '/w/other.ts' }],
      activeFilePath: '/w/src/a.ts',
      file: { path: '/w/src/a.ts' },
      diff: null,
    };
    const mv = planFsEvent(moved('/w/src', '/w/lib', true), multiView, {});
    expect(mv.movedFiles).toEqual([
      { oldPath: '/w/src/a.ts', newPath: '/w/lib/a.ts' },
      { oldPath: '/w/src/b.ts', newPath: '/w/lib/b.ts' },
    ]);

    const del = planFsEvent(deleted('/w/src', true), multiView, {
      '/w/src/a.ts': cleanSnap(),
      '/w/src/b.ts': dirtySnap(),
    });
    expect(del.closeCleanFiles).toEqual(['/w/src/a.ts']);
    expect(del.probeFiles).toEqual(['/w/src/b.ts']);
    expect(del.probeFile).toBe(true);
  });
});
