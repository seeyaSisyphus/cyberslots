// @vitest-environment jsdom
/**
 * PlanDocCard / PlanDocPanel 1A 并排「在 Worktree 中实施」回归测试：
 * - 展开态依据预检显隐次钮；收起态单行小条隐藏次钮（零 IPC）
 * - Card 与 Panel 同挂载共享单飞预检去重
 * - 点击零打断直达 worktreeImplementPlanInWorktree；在途时双钮禁用
 * - 成功后 adoptBranchedSession + success Toast；prompt-failed 弹 warn Toast
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeImplementPlanResult } from '@shared/ipc';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { resetPlanWorktreeIsolateCacheForTest } from '../../../hooks/usePlanWorktreeIsolate';
import { setI18nLang } from '../../../i18nLang';
import { useChatStore } from '../../../store/chatStore';
import { resetPlanImplementForTest } from '../../../store/promptDelivery';
import { useRaceStore } from '../../../store/raceStore';
import { useToastStore } from '../../../store/toastStore';
import PlanDocPanel from '../../PlanDocPanel';
import { PlanDocCard } from './PlanDocCard';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePlanMsg(overrides: Partial<Extract<UnifiedMessage, { kind: 'text' }>> = {}): Extract<UnifiedMessage, { kind: 'text' }> {
  return {
    id: 'msg-plan-1',
    kind: 'text',
    text: '# 实施计划\n\n1. 修改组件\n2. 补齐单测',
    streaming: false,
    createdAt: 100,
    turnId: 1,
    planDoc: true,
    ...overrides,
  };
}

function makePrecheck(eligible: boolean): WorktreeIsolatePrecheck {
  return {
    eligible,
    ...(eligible ? {} : { reason: 'has-changes' as const }),
    changedCount: eligible ? 0 : 2,
    nonGitFolders: [],
    baseBranches: ['main'],
    sourceDirtyCount: 0,
  };
}

function makeBranchedMeta(branch = 'cs/plan-wt'): SessionMeta {
  return {
    id: 's-plan-wt',
    engine: 'codex',
    title: 'Plan WT',
    cwd: '/wt/plan',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 10,
    updatedAt: 20,
    pinned: false,
    worktree: {
      branch,
      entries: [
        {
          sourceRepo: '/repo',
          repoRoot: '/repo',
          branch,
          path: '/wt/plan',
          managed: true,
          baseCommit: 'abc',
          baseBranch: 'main',
        },
      ],
    },
  };
}

function findButton(rootEl: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...rootEl.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;
}

const mockPrecheck = vi.fn();
const mockImplement = vi.fn();
const mockAdopt = vi.fn();
const originalAdopt = useChatStore.getState().adoptBranchedSession;
const originalSendPromptTo = useChatStore.getState().sendPromptTo;

async function mountNode(node: JSX.Element): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(node);
  });
  await act(async () => {});
  return container;
}

function seedSession(sessionId: string, msg: Extract<UnifiedMessage, { kind: 'text' }>, previewing = false): void {
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        engine: 'codex',
        title: 'Plan Test',
        cwd: '/repo',
        chatMode: 'work',
        modelId: 'gpt-5',
        permissionMode: 'default',
        planMode: true,
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
      },
    ],
    ui: {
      [sessionId]: {
        messages: [msg],
        models: { current: 'gpt-5', available: [] },
        modes: { current: 'default', available: ['default'], planMode: true },
        commands: [],
      },
    },
    planPreview: previewing ? { [sessionId]: msg.id } : {},
    activeSessionId: sessionId,
    sending: {},
    dispatching: {},
    changesRefreshTick: {},
    adoptBranchedSession: mockAdopt,
  });
}

beforeEach(() => {
  setI18nLang('zh');
  resetPlanWorktreeIsolateCacheForTest();
  resetPlanImplementForTest();
  useToastStore.getState().dismiss();
  useRaceStore.setState({ races: {} });
  mockPrecheck.mockReset();
  mockImplement.mockReset();
  mockAdopt.mockReset();
  window.cyberslots = {
    ...window.cyberslots,
    worktreeIsolatePrecheck: mockPrecheck,
    worktreeImplementPlanInWorktree: mockImplement,
  };
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  for (const c of containers.splice(0)) c.remove();
  resetPlanWorktreeIsolateCacheForTest();
  resetPlanImplementForTest();
  useToastStore.getState().dismiss();
  useChatStore.setState({
    adoptBranchedSession: originalAdopt,
    sendPromptTo: originalSendPromptTo,
    sessions: [],
    ui: {},
    planPreview: {},
    activeSessionId: null,
  });
  vi.restoreAllMocks();
});

describe('PlanDocCard 1A 并排按钮', () => {
  it('展开态 precheck eligible=true 显示次钮；eligible=false 隐藏次钮', async () => {
    const msg = makePlanMsg();
    seedSession('s-card-yes', msg, false);
    mockPrecheck.mockResolvedValueOnce(makePrecheck(true));
    const el1 = await mountNode(<PlanDocCard msg={msg} sessionId="s-card-yes" />);
    expect(findButton(el1, '在 Worktree 中实施')).toBeTruthy();
    expect(findButton(el1, '按此计划实施')).toBeTruthy();

    await act(async () => roots.pop()!.unmount());
    containers.pop()!.remove();

    seedSession('s-card-no', msg, false);
    mockPrecheck.mockResolvedValueOnce(makePrecheck(false));
    const el2 = await mountNode(<PlanDocCard msg={msg} sessionId="s-card-no" />);
    expect(findButton(el2, '在 Worktree 中实施')).toBeUndefined();
    expect(findButton(el2, '按此计划实施')).toBeTruthy();
  });

  it('收起态单行小条不显示次钮且零 IPC 请求', async () => {
    const msg = makePlanMsg();
    seedSession('s-card-collapsed', msg, true);
    mockPrecheck.mockResolvedValue(makePrecheck(true));

    const el = await mountNode(<PlanDocCard msg={msg} sessionId="s-card-collapsed" />);

    expect(mockPrecheck).not.toHaveBeenCalled();
    expect(findButton(el, '在 Worktree 中实施')).toBeUndefined();
    expect(findButton(el, '按此计划实施')).toBeTruthy();
  });

  it('点击直达 worktreeImplementPlanInWorktree，在途双钮禁用且 Card+Panel 预检单飞去重', async () => {
    const msg = makePlanMsg();
    seedSession('s-card-fly', msg, false);
    const precheckDef = deferred<WorktreeIsolatePrecheck>();
    mockPrecheck.mockReturnValue(precheckDef.promise);
    const d = deferred<WorktreeImplementPlanResult>();
    mockImplement.mockReturnValueOnce(d.promise);

    // 同挂载窗口内同时挂载 Card 与 Panel（precheck 尚在途）：只发一次 IPC 单飞去重
    const cardHost = document.createElement('div');
    const panelHost = document.createElement('div');
    document.body.append(cardHost, panelHost);
    containers.push(cardHost, panelHost);
    const cardRoot = createRoot(cardHost);
    const panelRoot = createRoot(panelHost);
    roots.push(cardRoot, panelRoot);

    await act(async () => {
      cardRoot.render(<PlanDocCard msg={msg} sessionId="s-card-fly" />);
      panelRoot.render(
        <PlanDocPanel sessionId="s-card-fly" text={msg.text} width={360} onClose={vi.fn()} />,
      );
    });

    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(mockPrecheck).toHaveBeenCalledWith({
      sessionId: 's-card-fly',
      forPlan: true,
    });

    await act(async () => {
      precheckDef.resolve(makePrecheck(true));
      await Promise.resolve();
    });

    const cardIsoBtn = findButton(cardHost, '在 Worktree 中实施')!;
    expect(cardIsoBtn).toBeTruthy();
    expect(findButton(panelHost, '在 Worktree 中实施')).toBeTruthy();

    await act(async () => {
      cardIsoBtn.click();
    });

    expect(mockImplement).toHaveBeenCalledTimes(1);
    expect(mockImplement).toHaveBeenCalledWith({
      sessionId: 's-card-fly',
      messageId: 'msg-plan-1',
    });

    // 在途态：Card 与 Panel 的双钮均禁用且显示「正在准备隔离区…」，且 Panel 批注输入与重审按钮也锁定
    expect(findButton(cardHost, '正在准备隔离区…')?.disabled).toBe(true);
    expect(findButton(cardHost, '按此计划实施')?.disabled).toBe(true);
    const panelIsoBtn = findButton(panelHost, '正在准备隔离区…');
    const panelImplBtn = findButton(panelHost, '按此计划实施');
    expect(panelIsoBtn?.disabled).toBe(true);
    expect(panelIsoBtn?.className).toContain('whitespace-nowrap');
    expect(panelIsoBtn?.className).toContain('min-w-[172px]');
    expect(panelImplBtn?.disabled).toBe(true);
    expect(panelImplBtn?.className).toContain('whitespace-nowrap');
    expect(panelImplBtn?.className).toContain('min-w-[172px]');

    const panelTextarea = panelHost.querySelector<HTMLTextAreaElement>('textarea')!;
    const sendPromptSpy = vi.fn(async () => undefined);
    useChatStore.setState({ sendPromptTo: sendPromptSpy });
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(panelTextarea, '修改意见');
      panelTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(findButton(panelHost, '根据批注重审方案')?.disabled).toBe(true);
    await act(async () => {
      panelTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(sendPromptSpy).not.toHaveBeenCalled();

    const branchedMeta = makeBranchedMeta('cs/plan-9');
    await act(async () => {
      d.resolve({ meta: branchedMeta, warnings: [], stage: 'prompt-failed', promptError: 'busy' });
      await Promise.resolve();
    });

    expect(mockAdopt).toHaveBeenCalledWith(branchedMeta);
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('warn');
    expect(toast?.message).toContain('cs/plan-9');
  });

  it('awaiting 计划审批挂起期：Card 与 Panel 的「在 Worktree 中实施」保持可点击，同时「按此计划实施」保持禁用（P1-1）', async () => {
    const msg = makePlanMsg();
    const permMsg: UnifiedMessage = {
      id: 'perm-plan-awaiting',
      kind: 'permission',
      createdAt: 2,
      turnId: 1,
      requestId: 'req-plan-awaiting',
      title: 'ExitPlanMode',
      body: msg.text,
      planReview: true,
      options: [
        { optionId: 'approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    };
    const sid = 's-awaiting-plan';
    useChatStore.setState({
      sessions: [
        {
          id: sid,
          engine: 'claude',
          cwd: '/repo',
          title: 'Plan awaiting',
          modelId: 'claude-sonnet-4-6',
          permissionMode: 'default',
          pinned: false,
          status: 'awaiting',
          createdAt: 1,
          updatedAt: 2,
          chatMode: 'work',
          planMode: true,
        },
      ],
      activeSessionId: sid,
      planPreview: {},
      ui: {
        [sid]: {
          messages: [msg, permMsg],
          models: { current: 'claude-sonnet-4-6', available: [] },
          modes: { current: 'default', available: ['default'], planMode: true },
          commands: [],
        },
      },
    });
    mockPrecheck.mockResolvedValue(makePrecheck(true));

    const cardHost = document.createElement('div');
    const panelHost = document.createElement('div');
    document.body.append(cardHost, panelHost);
    containers.push(cardHost, panelHost);
    const cardRoot = createRoot(cardHost);
    const panelRoot = createRoot(panelHost);
    roots.push(cardRoot, panelRoot);

    await act(async () => {
      cardRoot.render(<PlanDocCard msg={msg} sessionId={sid} />);
      panelRoot.render(<PlanDocPanel sessionId={sid} text={msg.text} width={360} onClose={vi.fn()} />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const cardIso = findButton(cardHost, '在 Worktree 中实施');
    const cardImpl = findButton(cardHost, '按此计划实施');
    const panelIso = findButton(panelHost, '在 Worktree 中实施');
    const panelImpl = findButton(panelHost, '按此计划实施');
    expect(cardIso?.disabled).toBe(false);
    expect(cardImpl?.disabled).toBe(true);
    expect(panelIso?.disabled).toBe(false);
    expect(panelImpl?.disabled).toBe(true);
  });

  it('PlanDocPanel 批注重审（非 noteCarrier 引擎）：应答后若会话仍在收尾则走有界忙等重试，非忙错立即还原草稿', async () => {
    vi.useFakeTimers();
    const origAnswer = useChatStore.getState().answerPermissionTo;
    const origSend = useChatStore.getState().sendPromptTo;
    const sid = 's-plan-review-retry';
    const msg = makePlanMsg();
    const permMsg: UnifiedMessage = {
      id: 'perm-codex',
      kind: 'permission',
      createdAt: 2,
      turnId: 1,
      requestId: 'req-codex',
      title: 'Plan Review',
      body: msg.text,
      planReview: true,
      options: [
        { optionId: 'approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    };
    const answerSpy = vi.fn(async () => {
      // 模拟应答刚发出、引擎回合尚未收尾（status 仍为 running），且权限卡标为已答复
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'running' as const } : m)),
        ui: {
          ...s.ui,
          [sid]: {
            ...s.ui[sid]!,
            messages: s.ui[sid]!.messages.map((m) =>
              m.kind === 'permission' && m.requestId === 'req-codex' ? { ...m, answeredOptionId: 'reject' } : m,
            ),
          },
        },
      }));
    });
    const sendSpy = vi.fn(async (..._args: unknown[]) => undefined);
    try {
      useChatStore.setState({
        sessions: [
          {
            id: sid,
            engine: 'codex',
            cwd: '/repo',
            title: 'Plan Retry',
            modelId: 'gpt-5',
            permissionMode: 'default',
            pinned: false,
            status: 'awaiting',
            createdAt: 1,
            updatedAt: 2,
            chatMode: 'work',
            planMode: true,
          },
        ],
        sending: {},
        dispatching: {},
        undoing: {},
        activeSessionId: sid,
        ui: {
          [sid]: {
            messages: [msg, permMsg],
            models: { current: 'gpt-5', available: [] },
            modes: { current: 'default', available: ['default'], planMode: true },
            commands: [],
          },
        },
        answerPermissionTo: answerSpy as never,
        sendPromptTo: sendSpy as never,
      });
      mockPrecheck.mockResolvedValue(makePrecheck(false));
      const panelHost = await mountNode(<PlanDocPanel sessionId={sid} text={msg.text} width={360} onClose={vi.fn()} />);

      const textarea = panelHost.querySelector<HTMLTextAreaElement>('textarea')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(textarea, '补充错误处理步骤');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const reviewBtn = findButton(panelHost, '根据批注重审方案')!;
      expect(reviewBtn).toBeTruthy();

      // 触发重审：先应答拒绝，但此时会话仍 running，首次尝试不得裸发 sendPromptTo
      await act(async () => {
        reviewBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(answerSpy).toHaveBeenCalledWith(sid, 'req-codex', 'reject');
      expect(sendSpy).not.toHaveBeenCalled();

      // 引擎 600ms 内收尾回落 idle → retryWhileBusy 自动补发并清空草稿
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'idle' as const } : m)),
      }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(700);
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]![7]).toBe('dispatch');
      expect(textarea.value).toBe('');

      // 非忙错立即失败并完整还原用户输入
      sendSpy.mockRejectedValueOnce(new Error('network down'));
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(textarea, '保留这条意见');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        findButton(panelHost, '根据批注重审方案')!.click();
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(sendSpy).toHaveBeenCalledTimes(2);
      expect(textarea.value).toBe('保留这条意见');
      expect(useToastStore.getState().active?.kind).toBe('warn');
    } finally {
      useChatStore.setState({ answerPermissionTo: origAnswer, sendPromptTo: origSend });
      vi.useRealTimers();
    }
  });

  it('PlanDocPanel 批注重审（空闲但已有排队项）：绝不绕过既有队列直发，走 deliverOrQueuePrompt(resumeHeldQueue) 并在失败时保留草稿', async () => {
    vi.useFakeTimers();
    const origAnswer = useChatStore.getState().answerPermissionTo;
    const origSend = useChatStore.getState().sendPromptTo;
    const origEnqueue = useChatStore.getState().enqueueTo;
    const sid = 's-plan-review-fifo';
    const msg = makePlanMsg();
    const permMsg: UnifiedMessage = {
      id: 'perm-fifo',
      kind: 'permission',
      createdAt: 2,
      turnId: 1,
      requestId: 'req-fifo',
      title: 'Plan Review',
      body: msg.text,
      planReview: true,
      options: [
        { optionId: 'approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    };
    const answerSpy = vi.fn(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, status: 'idle' as const } : m)),
        ui: {
          ...s.ui,
          [sid]: {
            ...s.ui[sid]!,
            messages: s.ui[sid]!.messages.map((m) =>
              m.kind === 'permission' && m.requestId === 'req-fifo' ? { ...m, answeredOptionId: 'reject' } : m,
            ),
          },
        },
      }));
    });
    const sendSpy = vi.fn(async (..._args: unknown[]) => undefined);
    const enqueueSpy = vi.fn(async (..._args: unknown[]) => true);
    try {
      useChatStore.setState({
        sessions: [
          {
            id: sid,
            engine: 'codex',
            cwd: '/repo',
            title: 'Plan FIFO',
            modelId: 'gpt-5',
            permissionMode: 'default',
            pinned: false,
            status: 'awaiting',
            createdAt: 1,
            updatedAt: 2,
            chatMode: 'work',
            planMode: true,
          },
        ],
        queues: { [sid]: [{ id: 'q-existing-head', text: 'earlier queued prompt' }] },
        sending: {},
        dispatching: {},
        undoing: {},
        activeSessionId: sid,
        ui: {
          [sid]: {
            messages: [msg, permMsg],
            models: { current: 'gpt-5', available: [] },
            modes: { current: 'default', available: ['default'], planMode: true },
            commands: [],
          },
        },
        answerPermissionTo: answerSpy as never,
        sendPromptTo: sendSpy as never,
        enqueueTo: enqueueSpy as never,
      });
      mockPrecheck.mockResolvedValue(makePrecheck(false));
      const panelHost = await mountNode(<PlanDocPanel sessionId={sid} text={msg.text} width={360} onClose={vi.fn()} />);

      const textarea = panelHost.querySelector<HTMLTextAreaElement>('textarea')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(textarea, '排在旧队首后面的重审意见');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        findButton(panelHost, '根据批注重审方案')!.click();
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });

      // 空闲但已有排队项 q-existing-head → 不得裸调 sendPromptTo，必须经 enqueueTo(..., { resumeHeldQueue: true })
      expect(sendSpy).not.toHaveBeenCalled();
      expect(enqueueSpy).toHaveBeenCalledTimes(1);
      expect(enqueueSpy.mock.calls[0]![4]).toEqual({ resumeHeldQueue: true });
      expect(textarea.value).toBe('');

      // 入队失败（enqueueTo 返回 false）→ 不得清草稿并弹 warn Toast
      enqueueSpy.mockResolvedValueOnce(false);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(textarea, '入队失败须保留');
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        findButton(panelHost, '根据批注重审方案')!.click();
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      });
      expect(sendSpy).not.toHaveBeenCalled();
      expect(textarea.value).toBe('入队失败须保留');
      expect(useToastStore.getState().active?.kind).toBe('warn');
    } finally {
      useChatStore.setState({ answerPermissionTo: origAnswer, sendPromptTo: origSend, enqueueTo: origEnqueue, queues: {} });
      vi.useRealTimers();
    }
  });

  it('PlanDocCard 与 PlanDocPanel 桌面计划实施：投递失败不提前落标且保留可重试，防重入，成功后才落标并关面板', async () => {
    vi.useFakeTimers();
    const prevApi = window.cyberslots;
    const origSetPlanMode = useChatStore.getState().setPlanMode;
    const origDeliver = useChatStore.getState().deliverOrQueuePrompt;
    const origMark = useChatStore.getState().markPlanImplemented;
    const sid = 's-plan-impl-guard';
    const msg = makePlanMsg({ id: 'msg-impl-1' });
    try {
      let deliverOutcome: 'sent' | 'queued' | 'blocked' | 'failed' = 'failed';
      const setPlanModeSpy = vi.fn(async () => undefined);
      const deliverSpy = vi.fn(async () => deliverOutcome);
      const markIpcSpy = vi.fn(async () => undefined);
      window.cyberslots = {
        ...prevApi,
        worktreeIsolatePrecheck: mockPrecheck,
        worktreeImplementPlanInWorktree: mockImplement,
        sessionMarkPlanImplemented: markIpcSpy,
      } as unknown as typeof window.cyberslots;
      mockPrecheck.mockResolvedValue(makePrecheck(false));
      seedSession(sid, msg, false);
      useChatStore.setState({
        planPreview: { [sid]: msg.id },
        setPlanMode: setPlanModeSpy as never,
        deliverOrQueuePrompt: deliverSpy as never,
      });

      // 1) PlanDocCard：首次投递失败 → 不落 planImplemented、不调 IPC、按钮仍可见可重试
      const cardEl = await mountNode(<PlanDocCard msg={msg} sessionId={sid} />);
      expect(findButton(cardEl, '按此计划实施')).toBeTruthy();
      await act(async () => {
        findButton(cardEl, '按此计划实施')!.click();
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(deliverSpy).toHaveBeenCalledTimes(1);
      expect(markIpcSpy).not.toHaveBeenCalled();
      const cardMsgAfterFail = useChatStore.getState().ui[sid]!.messages[0]!;
      expect(cardMsgAfterFail.kind === 'text' && cardMsgAfterFail.planImplemented).toBeFalsy();
      expect(findButton(cardEl, '按此计划实施')).toBeTruthy();

      // 2) PlanDocPanel：首次投递失败 → 不落标且不关闭面板；第二次连点只触发一次并在成功后落标 + 关面板
      const onClose = vi.fn();
      const panelEl = await mountNode(<PlanDocPanel sessionId={sid} text={msg.text} width={360} onClose={onClose} />);
      expect(findButton(panelEl, '按此计划实施')).toBeTruthy();
      await act(async () => {
        findButton(panelEl, '按此计划实施')!.click();
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(deliverSpy).toHaveBeenCalledTimes(2);
      expect(markIpcSpy).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(findButton(panelEl, '按此计划实施')).toBeTruthy();

      // 重试并快速连点两次：防重入只触发 1 次投递，成功后落标并关闭面板
      deliverOutcome = 'queued';
      await act(async () => {
        const btn = findButton(panelEl, '按此计划实施')!;
        btn.click();
        btn.click();
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(deliverSpy).toHaveBeenCalledTimes(3);
      expect(markIpcSpy).toHaveBeenCalledWith(sid, msg.id);
      expect(onClose).toHaveBeenCalledTimes(1);
      const msgAfterOk = useChatStore.getState().ui[sid]!.messages[0]!;
      expect(msgAfterOk.kind === 'text' && msgAfterOk.planImplemented).toBe(true);
    } finally {
      window.cyberslots = prevApi;
      useChatStore.setState({
        setPlanMode: origSetPlanMode,
        deliverOrQueuePrompt: origDeliver,
        markPlanImplemented: origMark,
      });
      vi.useRealTimers();
    }
  });

  it('PlanDocCard 与 PlanDocPanel 同时挂载预览：共享单飞锁阻止跨入口并发点击，仅允许一次 setPlanMode/投递/落标并在失败后同步解锁', async () => {
    vi.useFakeTimers();
    const prevApi = window.cyberslots;
    const origSetPlanMode = useChatStore.getState().setPlanMode;
    const origDeliver = useChatStore.getState().deliverOrQueuePrompt;
    const origMark = useChatStore.getState().markPlanImplemented;
    const sid = 's-plan-impl-cross';
    const msg = makePlanMsg({ id: 'msg-cross-1' });
    try {
      let pendingDelivery = deferred<'sent' | 'queued' | 'blocked' | 'failed'>();
      const setPlanModeSpy = vi.fn(async () => undefined);
      const deliverSpy = vi.fn(() => pendingDelivery.promise);
      const markIpcSpy = vi.fn(async () => undefined);
      window.cyberslots = {
        ...prevApi,
        worktreeIsolatePrecheck: mockPrecheck,
        worktreeImplementPlanInWorktree: mockImplement,
        sessionMarkPlanImplemented: markIpcSpy,
      } as unknown as typeof window.cyberslots;
      mockPrecheck.mockResolvedValue(makePrecheck(false));
      // previewing=true：收起的 PlanDocCard 单行条与右侧 PlanDocPanel 同时渲染「按此计划实施」按钮
      seedSession(sid, msg, true);
      useChatStore.setState({
        setPlanMode: setPlanModeSpy as never,
        deliverOrQueuePrompt: deliverSpy as never,
      });

      const onClose = vi.fn();
      const cardHost = document.createElement('div');
      const panelHost = document.createElement('div');
      document.body.append(cardHost, panelHost);
      containers.push(cardHost, panelHost);
      const cardRoot = createRoot(cardHost);
      const panelRoot = createRoot(panelHost);
      roots.push(cardRoot, panelRoot);

      await act(async () => {
        cardRoot.render(<PlanDocCard msg={msg} sessionId={sid} />);
        panelRoot.render(<PlanDocPanel sessionId={sid} text={msg.text} width={360} onClose={onClose} />);
        await Promise.resolve();
      });

      const cardBtn = findButton(cardHost, '按此计划实施')!;
      const panelBtn = findButton(panelHost, '按此计划实施')!;
      expect(cardBtn).toBeTruthy();
      expect(panelBtn).toBeTruthy();

      // 1) 同一拍内先后点击卡片与面板两颗按钮，随后推进 300ms 让投递保持 pending：
      //    共享单飞锁必须拦截第二次点击，双按钮同步禁用，且只触发 1 次 setPlanMode 与 1 次 deliverOrQueuePrompt
      await act(async () => {
        cardBtn.click();
        panelBtn.click();
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(findButton(cardHost, '按此计划实施')?.disabled).toBe(true);
      expect(findButton(panelHost, '按此计划实施')?.disabled).toBe(true);
      // 投递仍在 pending 期间再点一次面板按钮同样无效
      await act(async () => {
        findButton(panelHost, '按此计划实施')?.click();
      });
      expect(setPlanModeSpy).toHaveBeenCalledTimes(1);
      expect(deliverSpy).toHaveBeenCalledTimes(1);
      expect(markIpcSpy).not.toHaveBeenCalled();

      // 2) 首次投递失败 → 不落标、不关面板，且单飞锁释放后双按钮均恢复可重试
      await act(async () => {
        pendingDelivery.resolve('failed');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(markIpcSpy).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(findButton(cardHost, '按此计划实施')?.disabled).toBe(false);
      expect(findButton(panelHost, '按此计划实施')?.disabled).toBe(false);

      // 3) 反向顺序（先点面板再点卡片）重试并成功 → 仍只允许 1 次 setPlanMode/投递，成功后落标 1 次并关闭面板
      pendingDelivery = deferred<'sent' | 'queued' | 'blocked' | 'failed'>();
      await act(async () => {
        findButton(panelHost, '按此计划实施')!.click();
        findButton(cardHost, '按此计划实施')!.click();
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(setPlanModeSpy).toHaveBeenCalledTimes(2);
      expect(deliverSpy).toHaveBeenCalledTimes(2);

      await act(async () => {
        pendingDelivery.resolve('sent');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(markIpcSpy).toHaveBeenCalledTimes(1);
      expect(markIpcSpy).toHaveBeenCalledWith(sid, msg.id);
      expect(onClose).toHaveBeenCalledTimes(1);
      const finalMsg = useChatStore.getState().ui[sid]!.messages[0]!;
      expect(finalMsg.kind === 'text' && finalMsg.planImplemented).toBe(true);
    } finally {
      window.cyberslots = prevApi;
      useChatStore.setState({
        setPlanMode: origSetPlanMode,
        deliverOrQueuePrompt: origDeliver,
        markPlanImplemented: origMark,
      });
      vi.useRealTimers();
    }
  });

  it('sidechat 分支内的 PlanDocCard：点击直接弹窗预览，不向宿主或自身写无效 planPreview', async () => {
    const sid = 's-side-plan';
    const setPlanPreviewSpy = vi.fn();
    const origSetPlanPreview = useChatStore.getState().setPlanPreview;
    useChatStore.setState({
      sessions: [
        { id: 's-parent-plan', chatMode: 'work', cwd: '/tmp', engine: 'codex', status: 'idle' } as never,
        { id: sid, chatMode: 'work', sidechat: true, parentId: 's-parent-plan', cwd: '/tmp', engine: 'codex', status: 'idle' } as never,
      ],
      ui: { [sid]: { messages: [], models: { current: '', available: [] }, modes: { current: 'default', available: [], planMode: false }, commands: [] } },
      planPreview: {},
      setPlanPreview: setPlanPreviewSpy,
    } as never);
    const msg = makePlanMsg({
      id: 'm-side-plan',
      turnId: 1,
      text: '# Side Plan\n\n- step 1',
      planDoc: true,
      streaming: false,
      createdAt: 1,
    });
    try {
      const host = await mountNode(<PlanDocCard msg={msg} sessionId={sid} />);
      expect(document.querySelector('.modal-scale-in')).toBeNull();
      const card = host.querySelector('.cursor-pointer') as HTMLElement | null;
      expect(card).toBeTruthy();
      await act(async () => {
        card!.click();
      });
      expect(setPlanPreviewSpy).not.toHaveBeenCalled();
      const modal = document.querySelector('.modal-scale-in');
      expect(modal).not.toBeNull();
      expect(modal!.textContent).toContain('Side Plan');
      expect(modal!.textContent).toContain('step 1');
      // 关闭弹窗后模态卸载而原卡片保留
      const closeBtn = modal!.querySelectorAll('button');
      const dismissBtn = closeBtn[closeBtn.length - 1];
      expect(dismissBtn).toBeTruthy();
      await act(async () => {
        dismissBtn!.click();
      });
      expect(document.querySelector('.modal-scale-in')).toBeNull();
    } finally {
      useChatStore.setState({ setPlanPreview: origSetPlanPreview });
    }
  });
});
