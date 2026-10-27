// @vitest-environment jsdom

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import React from 'react';

import type { SessionMeta } from '@shared/types';
import { arrangeModalSessions, SessionPickerModal, type ArrangedModalRow } from './SessionPickerModal';
import LayerRoot from '../../layers/LayerRoot';
import { reset } from '../../layers/layerStore';
import { useChatStore } from '../../store/chatStore';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'codex',
  title: `title-${id}`,
  cwd: 'C:\\work\\proj',
  chatMode: 'work',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 1000,
  updatedAt: 1000,
  pinned: false,
  ...patch,
});

/** 生产路径：App 先挂 window root，选择器打开后才挂 surface。 */
function PickerWithRoot(props: React.ComponentProps<typeof SessionPickerModal>): JSX.Element {
  return (
    <>
      <LayerRoot scope="window" />
      <SessionPickerModal {...props} />
    </>
  );
}

describe('SessionPickerModal · arrangeModalSessions 树形编排算法', () => {
  const A = meta('A', { engine: 'codex' });
  const B = meta('B', { parentId: 'A', engine: 'kimi' }); // 切引擎分支
  const C = meta('C', { parentId: 'B', engine: 'kimi' }); // 同引擎分支
  const D = meta('D', { parentId: 'C', engine: 'omp' });
  const E = meta('E', { parentId: 'D', engine: 'claude' }); // 超过 3 层

  it('正确编排层级深度与切引擎标记，且深度硬封顶为 3', () => {
    const arranged = arrangeModalSessions([A, B, C, D, E], [A, B, C, D, E]);
    expect(arranged.map((r) => [r.meta.id, r.depth])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
      ['E', 3],
    ]);

    // 切引擎识别：B 接续自 A (codex -> kimi)
    const rowB = arranged.find((r) => r.meta.id === 'B')!;
    expect(rowB.isBranch).toBe(true);
    expect(rowB.parentEngine).toBe('codex');

    // 同引擎识别：C 接续自 B (kimi -> kimi)
    const rowC = arranged.find((r) => r.meta.id === 'C')!;
    expect(rowC.isBranch).toBe(true);
    expect(rowC.parentEngine).toBe('kimi');
  });

  it('正确计算 hasChildren、isLastChild 与递归 childrenIds', () => {
    const A2 = meta('A');
    const B1 = meta('B1', { parentId: 'A' });
    const B2 = meta('B2', { parentId: 'A' });
    const C1 = meta('C1', { parentId: 'B1' });

    const arranged = arrangeModalSessions([A2, B1, C1, B2], [A2, B1, C1, B2]);
    const rowA = arranged.find((r) => r.meta.id === 'A')!;
    const rowB1 = arranged.find((r) => r.meta.id === 'B1')!;
    const rowB2 = arranged.find((r) => r.meta.id === 'B2')!;
    const rowC1 = arranged.find((r) => r.meta.id === 'C1')!;

    expect(rowA.hasChildren).toBe(true);
    expect(rowA.childrenIds.sort()).toEqual(['B1', 'B2', 'C1'].sort());

    expect(rowB1.hasChildren).toBe(true);
    expect(rowB1.isLastChild).toBe(false);

    expect(rowB2.hasChildren).toBe(false);
    expect(rowB2.isLastChild).toBe(true);

    expect(rowC1.hasChildren).toBe(false);
    expect(rowC1.isLastChild).toBe(true);
  });

  it('祖先因筛选隐藏时，自动向上挂靠最近可见祖先，整链不可见时兜底 root (depth 0)', () => {
    // 假设 B 的直接父节点 A 被筛选隐藏，但 A 的父节点 Root 可见
    const Root = meta('Root');
    const HiddenA = meta('HiddenA', { parentId: 'Root' });
    const ChildB = meta('ChildB', { parentId: 'HiddenA' });

    const arranged = arrangeModalSessions([Root, ChildB], [Root, HiddenA, ChildB]);
    expect(arranged.map((r) => [r.meta.id, r.depth])).toEqual([
      ['Root', 0],
      ['ChildB', 1],
    ]);

    // 整链不可见时兜底 root
    const Orphan = meta('Orphan', { parentId: 'NonExistent' });
    const arrangedOrphan = arrangeModalSessions([Orphan], [Orphan]);
    expect(arrangedOrphan[0]!.depth).toBe(0);
    expect(arrangedOrphan[0]!.isBranch).toBe(false);
  });

  it('存在循环依赖时防御性阻断环并降级为 root', () => {
    const X1 = meta('X1', { parentId: 'X2' });
    const X2 = meta('X2', { parentId: 'X1' });

    const arranged = arrangeModalSessions([X1, X2], [X1, X2]);
    expect(arranged.length).toBe(2);
    expect(arranged.every((r) => r.depth === 0)).toBe(true);
  });
});

describe('SessionPickerModal · 组件交互与渲染', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    reset();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    host.remove();
  });

  it('展示树形缩进、分支符号与切引擎符号，并支持折叠子分支', async () => {
    const sParent = meta('p1', { title: '主干任务', engine: 'codex', updatedAt: 3000 });
    const sFork = meta('f1', { parentId: 'p1', title: '派生分支', engine: 'codex', updatedAt: 2000 });
    const sSwitch = meta('sw1', { parentId: 'f1', title: '切换引擎分支', engine: 'kimi', updatedAt: 1000 });

    useChatStore.setState({ sessions: [sParent, sFork, sSwitch] });

    await act(async () => {
      root = createRoot(host);
      root.render(
        <PickerWithRoot
          open={true}
          selectedIds={[]}
          onConfirm={() => undefined}
          onClose={() => undefined}
        />,
      );
    });

    expect(document.body.textContent).toContain('主干任务');
    expect(document.body.textContent).toContain('派生分支');
    expect(document.body.textContent).toContain('切换引擎分支');

    // root 路径：选择器落在 window root，z-50 面内联 zIndex 生效。
    const surface = document.body.querySelector('[data-layer-source="cron.sessionPicker"]') as HTMLElement;
    const rootEl = document.body.querySelector('[data-layer-root="window"]') as HTMLElement;
    expect(surface).toBeTruthy();
    expect(surface.parentElement).toBe(rootEl);
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.dataset.layerLegacy).toBeUndefined();
    expect(surface.style.zIndex).toBe(
      String(50 * 100000 + Number(surface.dataset.layerSeq)),
    );

    // 检查符号：同引擎分支包含 ↳，切引擎分支包含 ⇄
    expect(document.body.textContent).toContain('↳');
    expect(document.body.textContent).toContain('⇄');

    // 查找父节点的折叠按钮
    const collapseBtns = document.body.querySelectorAll('button[aria-label="折叠分支"]');
    expect(collapseBtns.length).toBeGreaterThan(0);

    // 点击折叠父节点
    await act(async () => {
      (collapseBtns[0] as HTMLButtonElement).click();
    });

    // 折叠后子会话被隐藏
    expect(document.body.textContent).toContain('主干任务');
    expect(document.body.textContent).not.toContain('派生分支');
    expect(document.body.textContent).not.toContain('切换引擎分支');

    // 再次点击展开分支
    const expandBtn = document.body.querySelector('button[aria-label="展开分支"]');
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      (expandBtn as HTMLButtonElement).click();
    });

    // 展开后恢复显示
    expect(document.body.textContent).toContain('派生分支');
  });

  it('全选本分支快捷按钮可一键勾选父节点及其全部子分支', async () => {
    const sParent = meta('p2', { title: '项目骨架', engine: 'codex', updatedAt: 3000 });
    const sChild1 = meta('c1', { parentId: 'p2', title: '子模块1', engine: 'codex', updatedAt: 2000 });
    const sChild2 = meta('c2', { parentId: 'p2', title: '子模块2', engine: 'codex', updatedAt: 1000 });

    useChatStore.setState({ sessions: [sParent, sChild1, sChild2] });

    let confirmedIds: string[] = [];
    await act(async () => {
      root = createRoot(host);
      root.render(
        <PickerWithRoot
          open={true}
          selectedIds={[]}
          onConfirm={(ids) => {
            confirmedIds = ids;
          }}
          onClose={() => undefined}
        />,
      );
    });

    // 找到包含子分支的快捷操作按钮
    const branchBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('0/3'));
    expect(branchBtn).toBeTruthy();

    // 点击一键全选本分支
    await act(async () => {
      branchBtn!.click();
    });

    // 确认按钮上应该显示添加 3 个对话
    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('添加 3 个对话'));
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(confirmedIds.sort()).toEqual(['p2', 'c1', 'c2'].sort());
  });

  it('双向管理：已绑定行可取消勾选，确认回调返回勾选全集（整体替换语义）', async () => {
    const sBound = meta('b1', { title: '已绑定会话', engine: 'codex', updatedAt: 2000 });
    const sFree = meta('f1', { title: '未绑定会话', engine: 'kimi', updatedAt: 1000 });

    useChatStore.setState({ sessions: [sBound, sFree] });

    let confirmedIds: string[] | null = null;
    await act(async () => {
      root = createRoot(host);
      root.render(
        <PickerWithRoot
          open={true}
          selectedIds={['b1']}
          onConfirm={(ids) => {
            confirmedIds = ids;
          }}
          onClose={() => undefined}
        />,
      );
    });

    // 初始无 diff：确认按钮禁用且显示「确定」
    const confirmBtn = (): HTMLButtonElement | undefined =>
      [...document.body.querySelectorAll('button')].find((b) => b.className.includes('bg-accent'));
    expect(confirmBtn()!.textContent).toBe('确定');
    expect(confirmBtn()!.disabled).toBe(true);

    // 取消勾选已绑定行 → 纯移除 diff，按钮变为「移除 1 个对话」可用
    const boundRow = [...document.body.querySelectorAll('div')].find(
      (d) => d.className.includes('group relative flex w-full') && d.textContent?.includes('已绑定会话'),
    );
    expect(boundRow).toBeTruthy();
    await act(async () => {
      (boundRow as HTMLElement).click();
    });
    expect(confirmBtn()!.textContent).toBe('移除 1 个对话');
    expect(confirmBtn()!.disabled).toBe(false);

    // 确认 → 回调勾选全集不再含已取消的 b1
    await act(async () => {
      confirmBtn()!.click();
    });
    expect(confirmedIds).toEqual([]);
  });
});
