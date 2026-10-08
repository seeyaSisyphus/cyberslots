/**
 * @vitest-environment jsdom
 *
 * HomePage 组头「在此新建对话」左滑入口回归（项目组 / 工作区组）：
 *  - 项目组**右滑**（屏幕左侧）露出 ✦ 新建钮，点击弹出预置面板，`session.create` 收到该组**真实 cwd**
 *    （不是 pathKey 归一化 key —— 大小写与反斜杠必须保真）；
 *  - worktree 会话所在项目组下发的是**源仓库**路径（worktreeSource），不是临时检出目录；
 *  - 工作区组：右滑露出 ✦ 新建（屏幕左侧）、左滑露出 ⚙ 设置（屏幕右侧），✦ 下发 workspaceId（路径不外发）；
 *  - 纯聊天组不可滑（无 cwd，不挂手势）；
 *  - 左边缘 20px 豁免区内起手不触发横滑（让位系统返回手势）；项目组左滑不接管（无设置动作）。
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

function makeSettings(): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces: [],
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

function workSession(id: string, title: string, cwd: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd,
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
    ...overrides,
  } as SessionSummary;
}

describe('HomePage 组头左滑「在此新建对话」', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let calls: Array<{ method: string; params: Record<string, unknown> | undefined }>;

  beforeEach(() => {
    calls = [];
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
    clearCreateCacheForTest();
    try { localStorage.removeItem('cyberslots:mobile-worktree'); } catch { /* jsdom 允许无 storage */ }
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      settings: makeSettings(),
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      activeSwipeId: null,
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
      calls.push({ method, params: params as Record<string, unknown> | undefined });
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [];
      if (method === 'worktree.pendingSummary') return {};
      if (method === 'session.create') return { sessionId: 's-new', session: workSession('s-new', '新会话', 'D:\\Repo\\Alpha') };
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

  const headerByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[title="${label}"]`);
  const headerRow = (label: string): HTMLElement | null => headerByLabel(label)?.closest('.select-none') ?? null;
  const trackLayer = (label: string): HTMLElement | null => headerRow(label)?.querySelector('.swipe-track') ?? null;

  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  const swipe = async (row: HTMLElement, from: number, to: number, opts: { release?: boolean } = {}): Promise<void> => {
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: from, clientY: 100 } as unknown as Touch] }));
      row.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: to, clientY: 100 } as unknown as Touch] }));
    });
    if (opts.release === false) return;
    await act(async () => {
      row.dispatchEvent(new TouchEvent('touchend', { bubbles: true }));
    });
  };

  const buttonByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

  it('项目组左滑露出「新建对话」，点击后 session.create 收到该组真实 cwd（保留原始大小写与分隔符）', async () => {
    useRemoteStore.setState({ sessions: [workSession('p1', '甲', 'D:\\Repo\\Alpha')] });
    await render();
    const row = headerRow('Alpha');
    expect(row, '应渲染项目组头').toBeTruthy();
    // 组头无 cwd 时不可滑；有 cwd 才挂手势 —— 先确认手势载体存在
    // 右滑（屏幕左侧露出新建）
    await swipe(row!, 100, 190);
    expect(trackLayer('Alpha')!.style.transform).toContain('translateX(104');
    const newBtn = buttonByLabel('新建对话');
    expect(newBtn, '停留态应露出新建圆钮').toBeTruthy();
    await click(newBtn);
    // 预置面板：标题带目标名 + 副标题给完整 cwd
    expect(host.textContent ?? '').toContain('在「Alpha」中新建对话');
    expect(host.textContent ?? '').toContain('D:\\Repo\\Alpha');
    // 点主按钮发起创建
    const startBtn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '开始对话');
    expect(startBtn, '应有「开始对话」主按钮').toBeTruthy();
    await click(startBtn);
    const create = calls.find((c) => c.method === 'session.create');
    expect(create, '应调用 session.create').toBeTruthy();
    // 关键：下发的是原始路径而非 pathKey 归一化形态（d:/repo/alpha）
    expect(create!.params).toMatchObject({ engineId: 'kimi', cwd: 'D:\\Repo\\Alpha' });
    expect(create!.params!.cwd).not.toBe('d:/repo/alpha');
  });

  it('worktree 会话所在项目组：下发源仓库路径（worktreeSource）而非临时检出目录', async () => {
    useRemoteStore.setState({
      sessions: [workSession('p1', '甲', 'C:\\wt\\cs-0906-ab12', { worktreeSource: 'D:\\Repo\\Alpha' })],
    });
    await render();
    await swipe(headerRow('Alpha')!, 100, 190);
    await click(buttonByLabel('新建对话'));
    const startBtn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '开始对话');
    await click(startBtn);
    const create = calls.find((c) => c.method === 'session.create');
    expect(create!.params).toMatchObject({ cwd: 'D:\\Repo\\Alpha' });
    expect(create!.params!.cwd).not.toContain('cs-0906-ab12');
  });

  it('工作区组左滑露出双钮（设置 + 新建），新建下发 workspaceId 且不外泄绝对路径', async () => {
    const ws = { id: 'ws-agents', name: 'agents', folderCount: 2, folders: ['alpha', 'beta'] };
    useRemoteStore.setState({
      settings: { ...makeSettings(), workspaces: [ws] } as PublicSettings,
      sessions: [workSession('s1', '甲', 'D:\\repo\\alpha', { workspaceId: 'ws-agents', workspaceRoots: ['D:\\repo\\alpha', 'D:\\repo\\beta'] })],
    });
    await render();
    const row = headerRow('agents');
    expect(row).toBeTruthy();
    // 右滑（屏幕左侧）露出「新建」主操作
    await swipe(row!, 100, 190);
    expect(trackLayer('agents')!.style.transform).toContain('translateX(104');
    const newBtn = buttonByLabel('新建对话');
    expect(newBtn, '右滑应露出新建').toBeTruthy();
    expect(newBtn!.closest('.swipe-hint')?.className ?? '', '新建层可点').toContain('pointer-events-auto');
    // 左滑（屏幕右侧）露出「工作区设置」次级操作
    await swipe(row!, 190, 100);
    await swipe(row!, 200, 100);
    expect(trackLayer('agents')!.style.transform).toContain('translateX(-104');
    expect(buttonByLabel('工作区设置'), '左滑应露出设置').toBeTruthy();
    expect(buttonByLabel('工作区设置')!.closest('.swipe-hint')?.className ?? '', '设置层可点').toContain('pointer-events-auto');
    // 回到右滑新建态继续验证面板
    await swipe(row!, 100, 190);
    await click(newBtn);
    expect(host.textContent ?? '').toContain('在「agents」中新建对话');
    // 副标题方案 A 横向微胶囊流：主目录高光胶囊 + 协同目录胶囊 + 目录数，绝不给绝对路径
    expect(host.textContent ?? '').toContain('主目录 alpha');
    expect(host.textContent ?? '').toContain('beta');
    expect(host.textContent ?? '').toContain('共 2 个目录');
    expect(host.textContent ?? '').not.toContain('D:\\repo');
    const startBtn = [...host.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '开始对话');
    await click(startBtn);
    const create = calls.find((c) => c.method === 'session.create');
    expect(create!.params).toMatchObject({ engineId: 'kimi', workspaceId: 'ws-agents', cwd: '' });
  });

  it('纯聊天组不可滑：无 cwd 时不挂手势、不渲染新建圆钮', async () => {
    useRemoteStore.setState({
      sessions: [{ ...workSession('c1', '闲聊', ''), chatMode: 'chat' } as SessionSummary],
    });
    await render();
    const row = headerRow('聊天');
    expect(row, '应渲染聊天组头').toBeTruthy();
    await swipe(row!, 100, 190);
    // 作用域必须收窄到组行：首页右下角 FAB 也叫「新建对话」
    expect(row!.querySelector('button[aria-label="新建对话"]')).toBeNull();
  });

  it('左边缘 20px 豁免区内起手不触发横滑（让位系统返回手势）', async () => {
    useRemoteStore.setState({ sessions: [workSession('p1', '甲', 'D:\\Repo\\Alpha')] });
    await render();
    const row = headerRow('Alpha');
    // 从最左 12px 起手向右滑：豁免区一律不进入横滑
    await swipe(row!, 12, 110);
    expect(trackLayer('Alpha')!.style.transform).not.toContain('translateX(104');
    const hint = row!.querySelector('button[aria-label="新建对话"]')?.closest('.swipe-hint');
    expect(hint?.className ?? '').toContain('pointer-events-none');
  });

  it('项目组左滑不接管：无设置动作时不让出位移（保持折叠热区不被抢）', async () => {
    useRemoteStore.setState({ sessions: [workSession('p1', '甲', 'D:\\Repo\\Alpha')] });
    await render();
    const row = headerRow('Alpha');
    await swipe(row!, 200, 100);
    // 项目组只有「新建」这一侧动作，左滑不产生位移
    expect(trackLayer('Alpha')!.style.transform).not.toContain('translateX(-');
  });
});
