// @vitest-environment jsdom
/**
 * SessionPage 归档只读视图测试：
 * - 用 #session/:id?archive=1 对应的 archivedView 模式挂载；
 * - 归档会话可读取标题与历史消息；
 * - 输入区隐藏，展示只读提示与还原/删除管理条；
 * - 不唤醒引擎（不调用 session.warmUp）；
 * - 点击还原调用 session.setArchived(archived:false)。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestRaceViewModel } from '@test/raceViewModelFixture';

// jsdom 缺失 API stub


vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

const archivedMeta = {
  id: 'a-1',
  title: '归档只读会话',
  engine: 'codex',
  status: 'idle',
  cwd: 'D:/work',
  chatMode: 'work',
  modelId: 'gpt-5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: now,
  createdAt: now,
} as never;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  useI18nStore.getState().setLocale('zh');
  useRemoteStore.setState({
    connState: 'ready',
    deviceToken: 'token',
    sessionsLoaded: true,
    sessions: [],
    archivedLoaded: true,
    archivedSessions: [archivedMeta],
    approvals: [],
    notifications: [],
    races: [],
    runtimeBySession: {},
    messagesInvalidated: {},
    queues: {},
    drafts: {},
    draftImages: {},
    crons: [],
    settings: undefined,
  });

  callMock.mockImplementation((method: string) => {
    if (method === 'session.getMessagesTail') {
      return Promise.resolve({ total: 1, items: [{ id: 'm-1', kind: 'user', turnId: 1, text: '归档历史消息', createdAt: now }] });
    }
    if (method === 'session.listArchived') return Promise.resolve([archivedMeta]);
    if (method === 'session.list') return Promise.resolve([]);
    if (method === 'session.setArchived') return Promise.resolve({});
    if (method === 'session.delete') return Promise.resolve({});
    return Promise.resolve({});
  });
});

afterEach(async () => {
  document.body.innerHTML = '';
});

describe('SessionPage archived view', () => {
  it('renders archived history read-only and restores the session', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<SessionPage sessionId="a-1" archivedView />);
    });

    expect(container.textContent).toContain('归档只读会话');
    expect(container.textContent).toContain('归档历史消息');
    expect(container.textContent).toContain('归档会话为只读');
    // 输入框不渲染
    expect(container.querySelector('textarea')).toBeNull();
    expect(callMock).not.toHaveBeenCalledWith('session.warmUp', expect.anything(), expect.any(Number));

    const restoreButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes('还原'));
    expect(restoreButtons.length).toBeGreaterThan(0);
    await act(async () => {
      restoreButtons[restoreButtons.length - 1]!.click();
    });

    expect(callMock).toHaveBeenCalledWith('session.setArchived', { sessionId: 'a-1', archived: false });
    await act(async () => {
      root.unmount();
    });
  });

  it('归档会话存在未交付待处理宿主赛马时，删除确认框追加 1 行 text-warn 警告', async () => {
    const unresolvedRaceVm = makeTestRaceViewModel(
      {
        id: 'race-arch-host-1',
        parentSessionId: 'a-1',
        prompt: '归档宿主的未交付赛马',
        stage: 'done',
        outcome: 'undelivered',
        delivered: false,
        roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
        sessions: { racerA: 'sa', racerB: 'sb' },
        createdAt: 1000,
        updatedAt: 2000,
      },
      { outcomeKind: 'undelivered', needsAttention: true },
    );
    useRemoteStore.setState({
      raceViewModels: { [unresolvedRaceVm.id]: unresolvedRaceVm },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(<SessionPage sessionId="a-1" archivedView />);
    });

    const delButtons = Array.from(container.querySelectorAll('button')).filter((b) => b.textContent?.includes('删除'));
    expect(delButtons.length).toBeGreaterThan(0);
    await act(async () => {
      delButtons[delButtons.length - 1]!.click();
    });

    const warn = container.querySelector('.text-warn');
    expect(warn?.textContent).toContain('该对话有 1 场未交付待处理赛马，删除将一并移除');

    await act(async () => {
      root.unmount();
    });
  });
});
