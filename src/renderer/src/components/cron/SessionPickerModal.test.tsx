// @vitest-environment jsdom

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import React from 'react';

import { arrangeSessionTree } from '@shared/sessionTree';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { SessionPickerModal } from './SessionPickerModal';
import LayerRoot from '../../layers/LayerRoot';
import { reset } from '../../layers/layerStore';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useXAgentStore } from '../../store/xagentStore';
import { activityRace } from '../../../../../test/sessionActivityHookFixture';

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

/** 引擎后台任务快照（活跃计数 1）——后台活跃位走 ui.bgPending，与生产同口径。 */
function uiWithBackground(ids: readonly string[]): Record<string, SessionUiState> {
  const ui: Record<string, SessionUiState> = {};
  for (const id of ids) {
    ui[id] = {
      messages: [],
      models: { current: '', available: [] },
      modes: { current: 'default', available: ['default'], planMode: false },
      commands: [],
      bgPending: { alive: 1, pending: 0 },
    };
  }
  return ui;
}

/** 生产路径：App 先挂 window root，选择器打开后才挂 surface。 */
function PickerWithRoot(props: React.ComponentProps<typeof SessionPickerModal>): JSX.Element {
  return (
    <>
      <LayerRoot scope="window" />
      <SessionPickerModal {...props} />
    </>
  );
}

describe('SessionPickerModal · @shared/sessionTree 树形编排契约', () => {
  const A = meta('A', { engine: 'codex' });
  const B = meta('B', { parentId: 'A', engine: 'kimi' });
  const C = meta('C', { parentId: 'B', engine: 'kimi' });
  const D = meta('D', { parentId: 'C', engine: 'omp' });
  const E = meta('E', { parentId: 'D', engine: 'claude' });

  it('正确编排层级深度与切引擎标记，且深度硬封顶为 3', () => {
    const arranged = arrangeSessionTree([A, B, C, D, E], [A, B, C, D, E], { maxDepth: 3 });
    expect(arranged.map((r) => [r.item.id, r.depth])).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
      ['E', 3],
    ]);

    const rowB = arranged.find((r) => r.item.id === 'B')!;
    expect(rowB.isBranch).toBe(true);
    expect(rowB.parentEngine).toBe('codex');

    const rowC = arranged.find((r) => r.item.id === 'C')!;
    expect(rowC.isBranch).toBe(true);
    expect(rowC.parentEngine).toBe('kimi');
  });

  it('正确计算 hasChildren、isLastChild 与递归 childrenIds', () => {
    const A2 = meta('A');
    const B1 = meta('B1', { parentId: 'A' });
    const B2 = meta('B2', { parentId: 'A' });
    const C1 = meta('C1', { parentId: 'B1' });

    const arranged = arrangeSessionTree([A2, B1, C1, B2], [A2, B1, C1, B2], { maxDepth: 3 });
    const rowA = arranged.find((r) => r.item.id === 'A')!;
    const rowB1 = arranged.find((r) => r.item.id === 'B1')!;
    const rowB2 = arranged.find((r) => r.item.id === 'B2')!;
    const rowC1 = arranged.find((r) => r.item.id === 'C1')!;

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
    const Root = meta('Root');
    const HiddenA = meta('HiddenA', { parentId: 'Root' });
    const ChildB = meta('ChildB', { parentId: 'HiddenA' });

    const arranged = arrangeSessionTree([Root, ChildB], [Root, HiddenA, ChildB], { maxDepth: 3 });
    expect(arranged.map((r) => [r.item.id, r.depth])).toEqual([
      ['Root', 0],
      ['ChildB', 1],
    ]);

    const Orphan = meta('Orphan', { parentId: 'NonExistent' });
    const arrangedOrphan = arrangeSessionTree([Orphan], [Orphan], { maxDepth: 3 });
    expect(arrangedOrphan[0]!.depth).toBe(0);
    expect(arrangedOrphan[0]!.isBranch).toBe(false);
  });

  it('存在循环依赖时防御性阻断环并降级为 root', () => {
    const X1 = meta('X1', { parentId: 'X2' });
    const X2 = meta('X2', { parentId: 'X1' });

    const arranged = arrangeSessionTree([X1, X2], [X1, X2], { maxDepth: 3 });
    expect(arranged.length).toBe(2);
    expect(arranged.every((r) => r.depth === 0)).toBe(true);
  });
});

describe('SessionPickerModal · 组件交互与渲染（同构 Sidebar 树形导轨与位置分组）', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    reset();
    useChatStore.setState({
      sessions: [],
      dispatching: {},
      sending: {},
      ui: {},
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [],
      },
    });
    useRaceStore.setState({ races: {} });
    useXAgentStore.setState({ parentSignals: {} });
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

  it('展示树形缩进（24px 步进）、外置导轨贯穿线与切引擎 ⇄ 徽标，彻底根除 ↳ 并支持折叠', async () => {
    const sParent = meta('p1', { title: '主干任务', engine: 'codex', updatedAt: 4000 });
    const sFork = meta('f1', { parentId: 'p1', title: '派生分支', engine: 'codex', updatedAt: 3000 });
    const sGrand = meta('g1', { parentId: 'f1', title: '切换引擎分支', engine: 'kimi', updatedAt: 2000 });
    const sSibling = meta('f2', { parentId: 'p1', title: '二号一级分支', engine: 'codex', updatedAt: 1000 });

    useChatStore.setState({ sessions: [sParent, sFork, sGrand, sSibling] });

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
    expect(document.body.textContent).toContain('二号一级分支');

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

    // 契约 149：同引擎分支由树形导轨表达，绝不再渲染 ↳；跨引擎接续保留 ⇄
    expect(document.body.textContent).not.toContain('↳');
    expect(document.body.textContent).toContain('⇄');

    // 契约 157 / 291：缩进由内层卡片 marginLeft = depth * 24 承担，导轨容器与卡片平级外置；
    // 父卡自带 data-rail-connector；二级分支在有后续一级兄弟 f2 时包含 level=1 穿透纵线（left: 15px, inset-y-0）
    const p1Outer = document.body.querySelector('[data-session-id="p1"]') as HTMLElement;
    const f1Outer = document.body.querySelector('[data-session-id="f1"]') as HTMLElement;
    const g1Outer = document.body.querySelector('[data-session-id="g1"]') as HTMLElement;
    expect(p1Outer.querySelector('[data-rail-connector]')).toBeTruthy();
    expect((p1Outer.lastElementChild as HTMLElement).style.marginLeft).toBe('');
    expect((f1Outer.lastElementChild as HTMLElement).style.marginLeft).toBe('24px');
    expect((g1Outer.lastElementChild as HTMLElement).style.marginLeft).toBe('48px');
    const g1Rail = g1Outer.querySelector('div[aria-hidden="true"]')!;
    const g1Spans = [...g1Rail.querySelectorAll('span')] as HTMLElement[];
    expect(g1Spans.some((s) => s.className.includes('inset-y-0') && s.style.left === '15px')).toBe(true);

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

  it('按命名工作区 / 项目目录（正反斜杠归一）/ 聊天同构分组，工作区显示 Layers 图标与名称', async () => {
    const workspaces: WorkspaceInfo[] = [
      { id: 'ws-multi', name: '联合工作区', folders: ['D:\\repo\\a', 'D:\\repo\\b'], createdAt: 100 },
    ];
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces,
      },
      sessions: [
        meta('w1', { title: '工作区甲', workspaceId: 'ws-multi', cwd: 'D:\\repo\\a', updatedAt: 4000 }),
        meta('w2', { title: '工作区乙', workspaceId: 'ws-multi', cwd: 'D:/repo/b/', updatedAt: 3500 }),
        meta('p1', { title: '单目录1', cwd: 'D:/solo-proj', updatedAt: 3000 }),
        meta('p2', { title: '单目录2', cwd: 'D:\\solo-proj\\', updatedAt: 2500 }),
        meta('c1', { title: '纯聊对话', chatMode: 'chat', cwd: '', updatedAt: 1000 }),
      ],
    });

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

    expect(document.body.textContent).toContain('联合工作区');
    expect(document.body.textContent).toContain('solo-proj');
    expect(document.body.textContent).toContain('聊天');
    // 联合工作区下两名不同 cwd 成员合并为同一个组：计分 0/2
    const groupButtons = [...document.body.querySelectorAll('button[aria-label]')].filter(
      (b) => b.textContent?.includes('联合工作区'),
    );
    expect(groupButtons).toHaveLength(1);
    expect(groupButtons[0]!.textContent).toContain('0/2');
    expect(groupButtons[0]!.querySelector('svg.lucide-layers')).toBeTruthy();

    // solo-proj 正反斜杠归一合并为 1 个组：计分 0/2
    const projButtons = [...document.body.querySelectorAll('button[aria-label]')].filter(
      (b) => b.textContent?.includes('solo-proj'),
    );
    expect(projButtons).toHaveLength(1);
    expect(projButtons[0]!.textContent).toContain('0/2');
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

    const branchBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('0/3'));
    expect(branchBtn).toBeTruthy();

    await act(async () => {
      branchBtn!.click();
    });

    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('添加 3 个对话'));
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(confirmedIds.sort()).toEqual(['p2', 'c1', 'c2'].sort());
  });

  it('运行、投递在途、后台运行、本地 sending 与宿主赛马活跃态显示星芒；等待人工/被打断不显示', async () => {
    useChatStore.setState({
      sessions: [
        meta('running', { status: 'running', updatedAt: 9000 }),
        meta('dispatching', { updatedAt: 8000 }),
        meta('background', { updatedAt: 7000 }),
        meta('sending', { updatedAt: 6000 }),
        meta('race-planning', { updatedAt: 5000 }),
        meta('race-building', { updatedAt: 4000 }),
        meta('race-judging-preview', { updatedAt: 3000 }),
        meta('race-awaiting', { updatedAt: 2000 }),
        meta('race-interrupted', { updatedAt: 1500 }),
        meta('race-mixed', { updatedAt: 1000 }),
        meta('idle', { updatedAt: 0 }),
      ],
      dispatching: { dispatching: true },
      sending: { sending: true },
      ui: uiWithBackground(['background']),
    });
    // 赛马在挂载前就已存在：首帧即按宿主活跃态点亮，不依赖挂载后的 store 跳变。
    useRaceStore.setState({
      races: {
        rp: activityRace({ id: 'rp', host: 'race-planning', stage: 'planning', updatedAt: 100 }),
        rb: activityRace({ id: 'rb', host: 'race-building', stage: 'building', updatedAt: 200 }),
        rj: activityRace({
          id: 'rj',
          host: 'race-judging-preview',
          stage: 'judging',
          preJudgeMode: 'auto',
          updatedAt: 300,
        }),
        ra: activityRace({
          id: 'ra',
          host: 'race-awaiting',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 400,
        }),
        ri: activityRace({
          id: 'ri',
          host: 'race-interrupted',
          stage: 'building',
          interrupted: true,
          updatedAt: 500,
        }),
        rm1: activityRace({
          id: 'rm1',
          host: 'race-mixed',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 600,
        }),
        rm2: activityRace({ id: 'rm2', host: 'race-mixed', stage: 'building', updatedAt: 700 }),
      },
    });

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

    for (const id of [
      'running',
      'dispatching',
      'background',
      'sending',
      'race-planning',
      'race-building',
      'race-judging-preview',
      'race-mixed',
    ]) {
      const orbit = document.body.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`);
      expect(orbit, `${id} 必须显示星轨`).not.toBeNull();
      expect(orbit?.querySelectorAll('.brand-sparkle')).toHaveLength(3);
    }
    for (const id of ['race-awaiting', 'race-interrupted', 'idle']) {
      expect(document.body.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`), `${id} 不得显示星轨`).toBeNull();
    }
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

    const confirmBtn = (): HTMLButtonElement | undefined =>
      [...document.body.querySelectorAll('button')].find((b) => b.className.includes('bg-accent'));
    expect(confirmBtn()!.textContent).toBe('确定');
    expect(confirmBtn()!.disabled).toBe(true);

    const boundCard = document.body.querySelector('[data-session-id="b1"] > div.group') as HTMLElement;
    expect(boundCard).toBeTruthy();
    await act(async () => {
      boundCard.click();
    });
    expect(confirmBtn()!.textContent).toBe('移除 1 个对话');
    expect(confirmBtn()!.disabled).toBe(false);

    await act(async () => {
      confirmBtn()!.click();
    });
    expect(confirmedIds).toEqual([]);
  });
});
