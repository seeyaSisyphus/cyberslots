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
});
