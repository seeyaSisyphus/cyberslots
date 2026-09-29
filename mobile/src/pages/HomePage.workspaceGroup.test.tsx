/**
 * @vitest-environment jsdom
 *
 * HomePage 工作区分组回归（命名多目录工作区作为一级「位置组」）：
 *  - 工作区会话按 workspaceId 聚组，active 目录切到第二个成员也不裂成两个项目组；
 *  - 组头显示实体名 + 「N 目录」徽标（工作区的核心语义，且不外泄路径）；
 *  - 孤儿 workspaceId（实体已删）回落 cwd 项目组，与桌面 groupSessions 判据同源；
 *  - 设置框可重命名（workspace.rename）；
 *  - **手机端不提供工作区移除入口**（用户决策：删除只在桌面侧栏做）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RpcClientModule from '../rpc/client';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage, { clearCreateCacheForTest } from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { PublicSettings, SessionSummary } from '../rpc/protocol';

const WS = { id: 'ws-agents', name: 'agents', folderCount: 2 };

function makeSettings(workspaces: PublicSettings['workspaces']): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces,
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    autoCompactRatio: 80,
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
  } as unknown as PublicSettings;
}

/** 工作区会话：cwd 是 active 目录（可随 slot 切换），workspaceId 才是身份。 */
function wsSession(id: string, title: string, cwd: string): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd,
    workspaceId: WS.id,
    workspaceRoots: ['D:\\repo\\alpha', 'D:\\repo\\beta'],
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
  } as SessionSummary;
}

describe('HomePage 工作区分组', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let calls: Array<{ method: string; params: unknown }>;

  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };
  /** 组头按钮：`title` 就是组名（组内还挂着徽标，文本精确匹配会落空）。 */
  const headerByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[title="${label}"]`);
  const buttonByText = (text: string, scope: ParentNode = host): HTMLButtonElement | undefined =>
    [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text);
  /** 组行（左滑手势载体）：`.select-none` 根节点。 */
  const headerRow = (label: string): HTMLElement | null => headerByLabel(label)?.closest('.select-none') ?? null;

  /** 模拟一次横向拖拽（touchstart → touchmove → touchend），与 SessionCard 用例同款。 */
  const swipe = async (row: HTMLElement, from: number, to: number): Promise<void> => {
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: from, clientY: 100 } as unknown as Touch] }));
      row.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: to, clientY: 100 } as unknown as Touch] }));
    });
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
  };

  beforeEach(() => {
    calls = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      settings: makeSettings([WS]),
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      calls.push({ method, params });
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [WS];
      if (method === 'worktree.pendingSummary') return {};
      return {};
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  const render = async (): Promise<void> => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('工作区会话聚成一个命名组（active 目录不同也不分裂），组头保持纯净不遮挡热区，展开后导轨条呈现目录数', async () => {
    useRemoteStore.setState({
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha'), wsSession('s2', '乙', 'D:\\repo\\beta')],
    });
    await render();
    const header = headerByLabel('agents');
    expect(header, '应渲染工作区组头').toBeTruthy();
    // 组头去冗余无异物胶囊与套娃箭头，热区 100% 留给展开/折叠
    expect(headerRow('agents')!.textContent).not.toContain('2 目录');
    // 展开态导轨条呈现包含的目录信息
    expect(host.textContent).toContain('2 目录');
    // 两个 active 目录不同但同组：不出现按 cwd 拆出的项目组头
    expect(headerByLabel('alpha')).toBeNull();
    expect(headerByLabel('beta')).toBeNull();
    expect(host.textContent).toContain('甲');
    expect(host.textContent).toContain('乙');
  });

  it('孤儿 workspaceId（实体已删）回落项目组，不渲染工作区组头', async () => {
    useRemoteStore.setState({ settings: makeSettings([]), sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    expect(headerByLabel('agents')).toBeNull();
    // 回落按 cwd 项目组：组头名取目录基名
    expect(headerByLabel('alpha')).toBeTruthy();
  });

  it('「N 目录」胶囊可点：弹出成员清单（首个标注主目录），项目组无此胶囊', async () => {
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
    });
    await render();
    const chip = buttonByText('2 目录');
    expect(chip, '目录数胶囊应是可点按钮').toBeTruthy();
    await click(chip);
    const sheetText = host.textContent ?? '';
    expect(sheetText).toContain('alpha');
    expect(sheetText).toContain('beta');
    expect(sheetText).toContain('主目录');
  });

  it('旧桌面形态（实体无 folders，只有会话 workspaceRoots）→ 目录清单仍完整', async () => {
    // 实测回归：旧桌面 PublicSettings.workspaces 只有 id/name/folderCount，实体不带
    // folders；只认 folders 会让清单整块空白（用户报障「点开没显示具体包含哪个项目」）。
    useRemoteStore.setState({
      settings: makeSettings([WS]),
      sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
    });
    await render();
    await click(buttonByText('2 目录'));
    const sheetText = host.textContent ?? '';
    expect(sheetText).toContain('alpha');
    expect(sheetText).toContain('beta');
    expect(sheetText).toContain('主目录');
    expect(sheetText).not.toContain('还没有添加目录');
  });

  it('置顶会话也计入「包含对话」（不能只数渲染出的非置顶组）', async () => {
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [
        { ...wsSession('s1', '甲', 'D:\\repo\\alpha'), pinned: true },
        wsSession('s2', '乙', 'D:\\repo\\beta'),
      ],
    });
    await render();
    // 置顶成员被抽出到置顶组，工作区组只剩 s2 —— 设置框必须仍列出全部 2 个对话。
    // 断言必须限定在「包含对话」卡片内：整页文本会带上卡片背后渲染的置顶行，
    // 那样即使只数非置顶成员也照样命中（该断言会失去判别力）。
    await click(buttonByText('2 目录'));
    // 断言必须限定在「包含对话」卡片容器内（rounded-2xl 的那层）：整页文本会带上
    // 卡片背后渲染的置顶行，那样即使只数非置顶成员也照样命中（断言会失去判别力）；
    // 取 startsWith 命中的最内层标题 div 同样不够 —— 它只有标题与计数。
    const card = [...host.querySelectorAll<HTMLElement>('div.rounded-2xl')].find((d) =>
      (d.textContent ?? '').startsWith('包含对话'),
    );
    expect(card, '应渲染「包含对话」卡片').toBeTruthy();
    const cardText = card!.textContent ?? '';
    expect(cardText).toContain('甲');
    expect(cardText).toContain('乙');
  });

  it('组行不再常驻 ⋯ 按钮（操作入口改为左滑露出）', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    expect(host.querySelector('button[aria-label="工作区操作"]')).toBeNull();
    // 露出层的设置钮常驻 DOM（保证手势期零挂载抖动），但未滑开时必须不可点
    const inertBtn = host.querySelector('button[aria-label="工作区设置"]');
    const layer = inertBtn?.parentElement;
    expect(layer?.className ?? '').toContain('pointer-events-none');
  });

  it('反向右滑被强阻尼阻断，不展开设置按钮', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    const row = headerRow('agents');
    expect(row).toBeTruthy();
    // 向右拖拽（from 100 to 180, dx = +80 > 0）
    await swipe(row!, 100, 180);
    const inertBtn = host.querySelector('button[aria-label="工作区设置"]');
    const layer = inertBtn?.parentElement;
    expect(layer?.className ?? '').toContain('pointer-events-none');
  });

  it('左滑停留态：向左短滑露出「工作区设置」圆钮，点它打开设置框', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    const row = headerRow('agents');
    expect(row, '应存在组行手势载体').toBeTruthy();
    // 向左短滑（from 200 to 130, dx = -70，未达深滑阈值 140）→ 吸附停留露出按钮
    await swipe(row!, 200, 130);
    const settingsBtn = host.querySelector('button[aria-label="工作区设置"]');
    expect(settingsBtn, '停留态应露出设置圆钮').toBeTruthy();
    await click(settingsBtn);
    expect(host.textContent).toContain('工作区设置');
    // 设置框就地展示包含目录 + 包含对话 + 两个动作
    expect(buttonByText('重命名')).toBeTruthy();
    // 移除入口已下架（手机端不做工作区删除）
    expect(buttonByText('从首页移除')).toBeUndefined();
  });

  it('左滑深滑贯穿松手：直接打开设置框，并完整说明包含哪些项（目录与对话）', async () => {
    useRemoteStore.setState({
      settings: makeSettings([{ ...WS, folders: ['alpha', 'beta'] }]),
      sessions: [wsSession('s1', '设计评审对话', 'D:\\repo\\alpha')],
    });
    await render();
    const row = headerRow('agents');
    // 向左深拉（from 300 to 120, |-dx| = 180 >= WS_COMMIT_DEEP 140）
    await swipe(row!, 300, 120);
    const text = host.textContent ?? '';
    expect(text).toContain('工作区设置');
    // 1. 说明包含的目录项
    expect(text).toContain('工作区目录');
    expect(text).toContain('alpha');
    expect(text).toContain('beta');
    expect(text).toContain('主目录');
    // 2. 说明包含的对话项
    expect(text).toContain('包含对话');
    expect(text).toContain('设计评审对话');
    expect(buttonByText('重命名')).toBeTruthy();
    // 移除入口已下架（手机端不做工作区删除）
    expect(buttonByText('从首页移除')).toBeUndefined();
  });

  it('设置框内重命名走 workspace.rename 并把新名字打进请求', async () => {
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    await swipe(headerRow('agents')!, 300, 120);
    await click(buttonByText('重命名'));
    const input = host.querySelector('input') as HTMLInputElement | null;
    expect(input, '重命名输入框应出现').toBeTruthy();
    expect(input!.value).toBe('agents');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input!, 'agents-2');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(buttonByText('确定'));
    const rename = calls.find((c) => c.method === 'workspace.rename');
    expect(rename, '应调用 workspace.rename').toBeTruthy();
    expect(rename!.params).toEqual({ id: WS.id, name: 'agents-2' });
  });

  it('设置框不提供移除入口（删除工作区只在桌面端做）', async () => {
    // 用户决策：手机端不需要删除 workspace。此前那项既容易误触、措辞也难说清
    //（实测问过「删除workspace是什么」），故整条路径下架 —— 这里钉住它不再回来。
    useRemoteStore.setState({ sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')] });
    await render();
    await swipe(headerRow('agents')!, 300, 120);
    const sheetText = host.textContent ?? '';
    expect(sheetText).toContain('重命名');
    expect(buttonByText('删除')).toBeUndefined();
    expect(buttonByText('从首页移除')).toBeUndefined();
    expect(buttonByText('移除工作区')).toBeUndefined();
    // 也不应有任何移除 RPC 发出
    expect(calls.some((c) => c.method === 'workspace.remove')).toBe(false);
  });
  it('长按组头：按住 500ms 触发轻震并呼出工作区设置框', async () => {
    vi.useFakeTimers();
    try {
      useRemoteStore.setState({
        sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
      });
      await render();
      const row = headerRow('agents');
      expect(row).toBeTruthy();

      await act(async () => {
        row!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 100, clientY: 100 } as unknown as Touch] }));
        vi.advanceTimersByTime(520);
      });

      const sheetText = host.textContent ?? '';
      expect(sheetText).toContain('工作区目录');
      expect(sheetText).toContain('重命名');
    } finally {
      vi.useRealTimers();
    }
  });

  it('手指滑动超过阈值取消长按，不误触发工作区设置框', async () => {
    vi.useFakeTimers();
    try {
      useRemoteStore.setState({
        sessions: [wsSession('s1', '甲', 'D:\\repo\\alpha')],
      });
      await render();
      const row = headerRow('agents');
      expect(row).toBeTruthy();

      await act(async () => {
        row!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 100, clientY: 100 } as unknown as Touch] }));
        row!.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 125, clientY: 100 } as unknown as Touch] }));
        vi.advanceTimersByTime(520);
      });

      const sheetText = host.textContent ?? '';
      expect(sheetText).not.toContain('工作区目录');
    } finally {
      vi.useRealTimers();
    }
  });
});
