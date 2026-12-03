/**
 * @vitest-environment jsdom
 *
 * 会话页待审批 / 提问卡缺失自愈与点击对账弹卡回归（2026-12-03 真机事故）。
 *
 * 覆盖：
 *  1. 流内已有未作答 `ask_user` 卡但 store.approvals 为空时，点击问题正文或「等待回答」
 *     主动调用 `approval.list` 对账，追回后立即弹出含选项的 ApprovalCard；
 *  2. 宿主确认该提问已处理（approval.list 返回空）时，弹出「该审批已处理或已超时」toast
 *     并触发 `invalidateMessages` 刷新流内状态；
 *  3. 挂载后 250ms 未收到 `approval.new` 推送时，一次性自动对账自愈并弹出 ApprovalCard。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { __resetNavigateRefreshForTest, client, useRemoteStore } from '../store/remoteStore';
import { remoteSyncGate } from '../store/syncRequestGate';
import { useI18nStore } from '../i18n';
import type { PendingApproval, RemoteMessage } from '../rpc/protocol';

const SID = 'ses-ask-recover';
const REQ_ID = 'elicitation-1:0';
const now = 1_700_000_000_000;

const askMsg: RemoteMessage = {
  kind: 'ask_user',
  id: 'msg-ask-1',
  turnId: 2,
  requestId: REQ_ID,
  question: '请确认下一步处理方式：',
  options: [
    { optionId: '1', name: '(Recommended) 方案一', kind: 'allow_once' },
    { optionId: '2', name: '方案二', kind: 'allow_once' },
    { optionId: 'skip', name: '跳过', kind: 'reject_once' },
  ],
  createdAt: now,
};

const hostApproval: PendingApproval = {
  sessionId: SID,
  requestId: REQ_ID,
  isQuestion: true,
  canBack: false,
  allowFreeText: true,
  title: '请确认下一步处理方式：',
  options: [
    { optionId: '1', name: '(Recommended) 方案一', kind: 'allow_once' },
    { optionId: '2', name: '方案二', kind: 'allow_once' },
    { optionId: 'skip', name: '跳过', kind: 'reject_once' },
  ],
  dangerous: false,
  createdAt: now,
};

describe('SessionPage · 提问卡缺失自愈与点击对账弹卡', () => {
  let host: HTMLDivElement;
  let root: Root;
  let callSpy: ReturnType<typeof vi.spyOn>;
  let isConnectedSpy: ReturnType<typeof vi.spyOn>;
  let hostApprovals: PendingApproval[];

  beforeEach(() => {
    localStorage.clear();
    remoteSyncGate.resetAll();
    __resetNavigateRefreshForTest();
    useI18nStore.getState().setLocale('zh');
    hostApprovals = [hostApproval];

    isConnectedSpy = vi.spyOn(client, 'isConnected').mockReturnValue(true);
    callSpy = vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
        return Promise.resolve({ total: 1, items: [askMsg], messages: [askMsg] });
      }
      if (method === 'session.getRuntime') {
        return Promise.resolve({
          models: { current: 'gemini-4-hydrogen', available: ['gemini-4-hydrogen'] },
          modes: { current: 'yolo', available: ['default', 'auto', 'yolo'], planMode: false },
          capabilities: { tower: true, goal: true, steer: true, fork: true, compact: true },
        });
      }
      if (method === 'approval.list') {
        return Promise.resolve(hostApprovals);
      }
      if (method === 'session.changesList') {
        return Promise.resolve({ entries: [], truncated: false });
      }
      if (method === 'session.getQueued') {
        return Promise.resolve([]);
      }
      if (method === 'screencast.activity') {
        return Promise.resolve({ activities: [] });
      }
      return Promise.resolve({ ok: true });
    }) as unknown as typeof client.call);

    useRemoteStore.setState({
      connState: 'ready',
      sessionsLoaded: true,
      sessions: [
        {
          id: SID,
          title: '适配OpenCode更新',
          engine: 'antigravity',
          status: 'awaiting',
          cwd: '/repo',
          modelId: 'gemini-4-hydrogen',
          permissionMode: 'yolo',
          updatedAt: now,
          createdAt: now - 10_000,
        } as never,
      ],
      approvals: [],
      notifications: [],
      crons: [],
      digests: {},
      settings: null,
      toast: null,
      queues: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshDigests: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
      refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    isConnectedSpy.mockRestore();
    callSpy.mockRestore();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('本地 approvals 为空时点击流内提问卡正文：主动对账 approval.list 并弹出选项', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    const questionBody = host.querySelector('.max-h-40') as HTMLElement;
    expect(questionBody).toBeTruthy();
    expect(questionBody.textContent).toContain('请确认下一步处理方式');

    await act(async () => {
      questionBody.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(callSpy).toHaveBeenCalledWith('approval.list', undefined, 8_000);
    // ApprovalCard 弹层通过 Sheet 渲染在 document.body 或 host 中，检查选项文案出现。
    expect(document.body.textContent).toContain('(Recommended) 方案一');
    expect(document.body.textContent).toContain('方案二');
  });

  it('宿主确认该提问已处理时，点击流内提问卡给出明确提示并触发消息刷新', async () => {
    hostApprovals = [];
    const showToast = vi.fn();
    useRemoteStore.setState({ showToast });

    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    const beforeInv = useRemoteStore.getState().messagesInvalidated[SID] ?? 0;
    const questionBody = host.querySelector('.max-h-40') as HTMLElement;
    await act(async () => {
      questionBody.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(showToast).toHaveBeenCalledWith('该审批已处理或已超时，列表已刷新');
    expect(useRemoteStore.getState().messagesInvalidated[SID]).toBe(beforeInv + 1);
  });

  it('存在未作答提问卡且本地 approvals 缺失时，250ms 后自动触发一次性对账自愈并弹卡', async () => {
    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 320));
    });

    expect(callSpy).toHaveBeenCalledWith('approval.list', undefined, 8_000);
    expect(useRemoteStore.getState().approvals.map((a) => a.requestId)).toEqual([REQ_ID]);
    expect(document.body.textContent).toContain('(Recommended) 方案一');
  });
});
