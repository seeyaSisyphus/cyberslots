// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 「已打开文件在磁盘上被删/被改名」的**视图层收敛**契约。
//
// 事故背景：FileTree 右键删除只刷新自己的树（不触碰 workspaceViews /
// filePreviewViews），而 FilePreview 唯一的刷新驱动 reloadKey 只由「工具调用数 |
// 会话状态 | 变更 nonce」拼成 —— 右键删除不改变任何一项，预览于是长期显示
// 已消失文件的幽灵内容。本文件钉死三条收敛路径：
//
//  1. 删除信号入队/消费即清（消费方 WorkspacePanel 拿不到第二次）；
//  2. 改名/移动时预览快照键随路径迁移（不迁移 = 未保存草稿被静默丢弃，
//     用户下次打开同一文件是旧内容）；
//  3. 目录改名/移动时整棵子树的快照键一起 rebase。

import { beforeEach, describe, expect, it } from 'vitest';

import { isSameOrUnder, normPath, pathKeyEq, useChatStore } from './chatStore';

const SID = 's-fs-events';

beforeEach(() => {
  useChatStore.setState({ fsEvents: {}, filePreviewViews: {}, workspaceViews: {} });
});

describe('pushFsEvent / consumeFsEvents —— 删除与改名信号', () => {
  it('入队后 nonce 单调递增，消费拿到全部事件且消费即清', () => {
    const { pushFsEvent, consumeFsEvents } = useChatStore.getState();
    pushFsEvent(SID, { kind: 'deleted', path: '/w/a.ts', dir: false });
    pushFsEvent(SID, { kind: 'deleted', path: '/w/b.ts', dir: false });

    const first = consumeFsEvents(SID);
    expect(first.map((e) => e.path)).toEqual(['/w/a.ts', '/w/b.ts']);
    expect(first[0]!.nonce).toBeLessThan(first[1]!.nonce);

    // 消费即清：第二次为空（否则同一事件会被重复处理，脏文件被反复置 orphan）。
    expect(useChatStore.getState().consumeFsEvents(SID)).toEqual([]);
  });

  it('无事件时返回空数组且不动 store（不触发无谓的重渲染）', () => {
    expect(useChatStore.getState().consumeFsEvents(SID)).toEqual([]);
    expect(useChatStore.getState().fsEvents[SID]).toBeUndefined();
  });

  it('会话之间互不串扰', () => {
    const { pushFsEvent, consumeFsEvents } = useChatStore.getState();
    pushFsEvent('s-1', { kind: 'deleted', path: '/w/a.ts', dir: false });
    expect(consumeFsEvents('s-2')).toEqual([]);
    expect(consumeFsEvents('s-1')).toHaveLength(1);
  });
});

describe('moveFilePreviewView —— 改名/移动时迁移预览快照', () => {
  const seed = (path: string, draft: string, baseline: string): void => {
    useChatStore.getState().setFilePreviewView(SID, path, { mode: 'edit', draft, baseline });
  };

  it('单文件改名：键随之迁移，草稿内容原样保留', () => {
    seed('/w/old.ts', 'dirty-content', 'disk-content');
    useChatStore.getState().moveFilePreviewView(SID, '/w/old.ts', '/w/new.ts', false);

    const byPath = useChatStore.getState().filePreviewViews[SID]!;
    expect(byPath['/w/new.ts']?.draft).toBe('dirty-content');
    expect(byPath['/w/old.ts']).toBeUndefined();
  });

  it('目录改名：整棵子树的键一起 rebase，新旧大小写按原样保留', () => {
    seed('/w/src/a.ts', 'a', 'A');
    seed('/w/src/deep/b.ts', 'b', 'B');
    seed('/w/other.ts', 'o', 'O');
    useChatStore.getState().moveFilePreviewView(SID, '/w/src', '/w/lib', true);

    const byPath = useChatStore.getState().filePreviewViews[SID]!;
    expect(byPath['/w/lib/a.ts']?.draft).toBe('a');
    expect(byPath['/w/lib/deep/b.ts']?.draft).toBe('b');   // 嵌套子树
    expect(byPath['/w/src/a.ts']).toBeUndefined();
    expect(byPath['/w/other.ts']?.draft).toBe('o');        // 目录外不受影响
  });

  it('Windows 反斜杠路径与大小写不同的同目录也能正确 rebase', () => {
    seed('C:\\Work\\Src\\a.ts', 'x', 'X');
    useChatStore.getState().moveFilePreviewView(SID, 'c:/work/src', 'C:\\Work\\Lib', true);
    const byPath = useChatStore.getState().filePreviewViews[SID]!;
    expect(byPath['C:\\Work\\Lib\\a.ts']?.draft).toBe('x');
  });

  it('同名前缀目录不算子树（/w/src 与 /w/src2 不得互相迁移）', () => {
    seed('/w/src2/a.ts', 'z', 'Z');
    useChatStore.getState().moveFilePreviewView(SID, '/w/src', '/w/lib', true);
    const byPath = useChatStore.getState().filePreviewViews[SID]!;
    expect(byPath['/w/src2/a.ts']?.draft).toBe('z');
    expect(byPath['/w/lib2/a.ts']).toBeUndefined();
  });

  it('无命中时不写 store（返回同一份状态，避免空迁移触发重渲染）', () => {
    seed('/w/keep.ts', 'k', 'K');
    const before = useChatStore.getState().filePreviewViews;
    useChatStore.getState().moveFilePreviewView(SID, '/w/gone.ts', '/w/x.ts', false);
    expect(useChatStore.getState().filePreviewViews).toBe(before);
  });

  it('目录本身作为键（预览的是目录清单）也一并迁移', () => {
    seed('/w/src', 'dir-draft', 'dir-base');
    useChatStore.getState().moveFilePreviewView(SID, '/w/src', '/w/lib', true);
    const byPath = useChatStore.getState().filePreviewViews[SID]!;
    expect(byPath['/w/lib']?.draft).toBe('dir-draft');
  });
});

describe('路径判据（store 与 WorkspacePanel 共用，防两处判据分叉）', () => {
  it('normPath：去尾斜杠 + 反斜杠折正斜杠（大小写不动）', () => {
    expect(normPath('C:\\Work\\Src\\')).toBe('C:/Work/Src');
    expect(normPath('/w/a/')).toBe('/w/a');
  });

  it('pathKeyEq：忽略大小写与分隔符', () => {
    expect(pathKeyEq('C:\\Work\\A.ts', 'c:/work/a.ts')).toBe(true);
    expect(pathKeyEq('/w/a.ts', '/w/b.ts')).toBe(false);
  });

  it('isSameOrUnder：自身与真子树命中，同名前缀不命中', () => {
    expect(isSameOrUnder('/w/src/a.ts', '/w/src')).toBe(true);
    expect(isSameOrUnder('/w/src', '/w/src')).toBe(true);
    expect(isSameOrUnder('C:\\W\\Src\\A.ts', 'c:/w/src')).toBe(true);
    expect(isSameOrUnder('/w/src2/a.ts', '/w/src')).toBe(false);
    expect(isSameOrUnder('/w/other.ts', '/w/src')).toBe(false);
  });
});
