// @vitest-environment jsdom
/**
 * PermissionSheet 计划评审卡「在 Worktree 中实施」回归测试：
 * - 命中 isPlanReviewSurface（permission planReview / ask_user planReviewIntent）且 precheck eligible 时显示次钮
 * - 次钮不挂数字快捷键徽标（<kbd>）
 * - 点击直达 worktreeImplementPlanInWorktree，在途禁用按钮
 * - 普通工具权限卡 / 普通提问卡 / 已在 worktree 会话绝不发预检也不显示次钮
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeImplementPlanResult } from '@shared/ipc';
import { annotationCache } from '@shared/planAnnotation';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { resetPlanWorktreeIsolateCacheForTest } from '../hooks/usePlanWorktreeIsolate';
import { setI18nLang } from '../i18nLang';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useToastStore } from '../store/toastStore';
import PermissionSheet, { resolvePlanDocMessageId } from './PermissionSheet';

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

function makePrecheck(eligible: boolean): WorktreeIsolatePrecheck {
  return {
    eligible,
    ...(eligible ? {} : { reason: 'has-changes' as const }),
    changedCount: eligible ? 0 : 1,
    nonGitFolders: [],
    baseBranches: ['main'],
    sourceDirtyCount: 0,
  };
}

function makeBranchedMeta(branch = 'cs/perm-plan'): SessionMeta {
  return {
    id: 's-perm-wt',
    engine: 'claude',
    title: 'Perm Plan WT',
    cwd: '/wt/perm-plan',
    chatMode: 'work',
    modelId: 'claude-sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 2,
    pinned: false,
    worktree: {
      branch,
      entries: [
        {
          sourceRepo: '/repo',
          repoRoot: '/repo',
          branch,
          path: '/wt/perm-plan',
          managed: true,
          baseCommit: 'abc',
          baseBranch: 'main',
        },
      ],
    },
  };
}

function seedSheet(
  sessionId: string,
  msg: UnifiedMessage | UnifiedMessage[],
  sessionOverrides: Partial<SessionMeta> = {},
): void {
  const messages = Array.isArray(msg) ? msg : [msg];
  useChatStore.setState({
    sessions: [
      {
        id: sessionId,
        engine: 'claude',
        title: 'Perm Test',
        cwd: '/repo',
        chatMode: 'work',
        modelId: 'claude-sonnet',
        permissionMode: 'default',
        planMode: true,
        status: 'awaiting',
        createdAt: 1,
        updatedAt: 1,
        pinned: false,
        ...sessionOverrides,
      },
    ],
    ui: {
      [sessionId]: {
        messages,
        models: { current: 'claude-sonnet', available: [] },
        modes: { current: 'default', available: ['default'], planMode: true },
        commands: [],
      },
    },
    activeSessionId: sessionId,
    snoozedDecisions: {},
    queues: {},
    changesRefreshTick: {},
    adoptBranchedSession: mockAdopt,
  });
}

async function mountSheet(sessionId: string): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<PermissionSheet sessionId={sessionId} />);
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

function findButton(rootEl: ParentNode, text: string): HTMLButtonElement | undefined {
  return [...rootEl.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined;
}

const mockPrecheck = vi.fn();
const mockImplement = vi.fn();
const mockAdopt = vi.fn();
const originalAdopt = useChatStore.getState().adoptBranchedSession;

beforeEach(() => {
  setI18nLang('zh');
  resetPlanWorktreeIsolateCacheForTest();
  annotationCache.clear();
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
  annotationCache.clear();
  useToastStore.getState().dismiss();
  useChatStore.setState({
    adoptBranchedSession: originalAdopt,
    sessions: [],
    ui: {},
    snoozedDecisions: {},
    activeSessionId: null,
  });
  vi.restoreAllMocks();
});

describe('PermissionSheet 计划评审卡隔离实施按钮', () => {
  it('planReview permission 卡且 precheck eligible=true 时显示无快捷键徽标的次钮并直达实施', async () => {
    const msg: UnifiedMessage = {
      id: 'perm-plan-1',
      kind: 'permission',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-plan-1',
      title: 'ExitPlanMode',
      body: '# 计划内容',
      planReview: true,
      options: [
        { optionId: 'allow', name: '批准并实施', kind: 'allow_once' },
        { optionId: 'reject', name: '继续规划', kind: 'reject_once' },
      ],
    };
    seedSheet('s-perm-plan', msg);
    mockPrecheck.mockResolvedValueOnce(makePrecheck(true));
    const d = deferred<WorktreeImplementPlanResult>();
    mockImplement.mockReturnValueOnce(d.promise);

    const el = await mountSheet('s-perm-plan');

    expect(mockPrecheck).toHaveBeenCalledWith({
      sessionId: 's-perm-plan',
      forPlan: true,
      planRequestId: 'req-plan-1',
    });

    const isoBtn = findButton(el, '在 Worktree 中实施')!;
    expect(isoBtn).toBeTruthy();
    expect(isoBtn.querySelector('kbd')).toBeNull();
    expect(findButton(el, '批准并实施')?.querySelector('kbd')?.textContent).toBe('1');

    await act(async () => {
      isoBtn.click();
    });

    expect(mockImplement).toHaveBeenCalledWith({
      sessionId: 's-perm-plan',
      planRequestId: 'req-plan-1',
    });
    expect(findButton(el, '正在准备隔离区…')?.disabled).toBe(true);
    expect(findButton(el, '批准并实施')?.disabled).toBe(true);

    const branchedMeta = makeBranchedMeta('cs/perm-1');
    await act(async () => {
      d.resolve({ meta: branchedMeta, warnings: [], stage: 'dispatched' });
      await Promise.resolve();
    });

    expect(mockAdopt).toHaveBeenCalledWith(branchedMeta);
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('success');
    expect(toast?.message).toContain('cs/perm-1');
  });

  it('dsh planReviewIntent ask_user 卡且 eligible=true 时显示次钮并直达实施', async () => {
    const msg: UnifiedMessage = {
      id: 'ask-plan-1',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-dsh-plan',
      question: 'Approve this plan?',
      body: '# 方案正文',
      planReviewIntent: true,
      options: [
        { optionId: 'Approve', name: 'Approve', kind: 'allow_once' },
        { optionId: 'Keep planning', name: 'Keep planning', kind: 'reject_once' },
      ],
    };
    seedSheet('s-ask-plan', msg, { engine: 'dsh' });
    mockPrecheck.mockResolvedValueOnce(makePrecheck(true));
    mockImplement.mockResolvedValueOnce({
      meta: makeBranchedMeta('cs/dsh-1'),
      warnings: [],
      stage: 'dispatched',
    });

    const el = await mountSheet('s-ask-plan');
    const isoBtn = findButton(el, '在 Worktree 中实施')!;
    expect(isoBtn).toBeTruthy();

    await act(async () => {
      isoBtn.click();
    });

    expect(mockImplement).toHaveBeenCalledWith({
      sessionId: 's-ask-plan',
      planRequestId: 'req-dsh-plan',
    });
  });

  it('普通工具权限卡绝不显示次钮也不发预检 IPC', async () => {
    const msg: UnifiedMessage = {
      id: 'perm-bash-1',
      kind: 'permission',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-bash-1',
      title: 'Run bash command: ls -la',
      options: [
        { optionId: 'allow', name: '允许', kind: 'allow_once' },
        { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      ],
    };
    seedSheet('s-perm-bash', msg);
    mockPrecheck.mockResolvedValue(makePrecheck(true));

    const el = await mountSheet('s-perm-bash');
    expect(mockPrecheck).not.toHaveBeenCalled();
    expect(findButton(el, '在 Worktree 中实施')).toBeUndefined();
  });

  it('已在 worktree 会话上的计划评审卡绝不发预检也不显示次钮', async () => {
    const msg: UnifiedMessage = {
      id: 'perm-plan-wt',
      kind: 'permission',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-plan-wt',
      title: 'ExitPlanMode',
      body: '# 计划',
      planReview: true,
      options: [{ optionId: 'allow', name: '批准', kind: 'allow_once' }],
    };
    seedSheet('s-perm-already-wt', msg, { worktree: makeBranchedMeta().worktree });
    mockPrecheck.mockResolvedValue(makePrecheck(true));

    const el = await mountSheet('s-perm-already-wt');
    expect(mockPrecheck).not.toHaveBeenCalled();
    expect(findButton(el, '在 Worktree 中实施')).toBeUndefined();
  });

  it('普通 ask_user 卡绝不发预检也不显示次钮', async () => {
    const msg: UnifiedMessage = {
      id: 'ask-plain-1',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-plain-1',
      question: 'Choose an option',
      options: [{ optionId: 'a', name: 'Option A', kind: 'allow_once' }],
    };
    seedSheet('s-ask-plain', msg);
    mockPrecheck.mockResolvedValue(makePrecheck(true));

    const el = await mountSheet('s-ask-plain');
    expect(mockPrecheck).not.toHaveBeenCalled();
    expect(findButton(el, '在 Worktree 中实施')).toBeUndefined();
  });

  it('resolvePlanDocMessageId 按优先级匹配关联 PlanDoc，ApprovalCard 与 QuestionCard 均透传 messageId', async () => {
    const msgs: UnifiedMessage[] = [
      {
        id: 'plan-implemented',
        kind: 'text',
        text: '# 计划内容',
        streaming: false,
        createdAt: 1,
        turnId: 1,
        planDoc: true,
        planImplemented: true,
        planExitRequestId: 'req-match',
      },
      {
        id: 'plan-by-body',
        kind: 'text',
        text: '# 计划内容',
        streaming: false,
        createdAt: 2,
        turnId: 1,
        planDoc: true,
      },
      {
        id: 'plan-by-req',
        kind: 'text',
        text: '# 别的正文',
        streaming: false,
        createdAt: 3,
        turnId: 1,
        planDoc: true,
        planExitRequestId: 'req-match',
      },
      {
        id: 'plan-latest',
        kind: 'text',
        text: '# 最新计划',
        streaming: false,
        createdAt: 4,
        turnId: 2,
        planDoc: true,
      },
    ];
    expect(resolvePlanDocMessageId(msgs, 'req-match', '# 计划内容')).toBe('plan-by-req');
    expect(resolvePlanDocMessageId(msgs, 'req-other', '# 计划内容')).toBe('plan-by-body');
    expect(resolvePlanDocMessageId(msgs, 'req-other', '# 不存在')).toBe('plan-latest');
    expect(resolvePlanDocMessageId([msgs[0]!], 'req-match', '# 计划内容')).toBeUndefined();

    // ApprovalCard 传入 messageId
    const permMsg: UnifiedMessage = {
      id: 'perm-with-doc',
      kind: 'permission',
      createdAt: 5,
      turnId: 2,
      requestId: 'req-perm-doc',
      title: 'ExitPlanMode',
      body: '# 计划内容',
      planReview: true,
      options: [{ optionId: 'allow', name: '批准', kind: 'allow_once' }],
    };
    seedSheet('s-perm-doc', [...msgs, permMsg]);
    mockPrecheck.mockResolvedValue(makePrecheck(true));
    mockImplement.mockResolvedValue({
      meta: makeBranchedMeta('cs/perm-doc'),
      warnings: [],
      stage: 'dispatched',
    });

    const elPerm = await mountSheet('s-perm-doc');
    await act(async () => {
      findButton(elPerm, '在 Worktree 中实施')!.click();
    });
    expect(mockImplement).toHaveBeenCalledWith({
      sessionId: 's-perm-doc',
      messageId: 'plan-by-body',
      planRequestId: 'req-perm-doc',
    });

    await act(async () => {
      roots.pop()!.unmount();
    });
    containers.pop()!.remove();

    // QuestionCard 传入 messageId
    mockImplement.mockClear();
    const askMsg: UnifiedMessage = {
      id: 'ask-with-doc',
      kind: 'ask_user',
      createdAt: 6,
      turnId: 2,
      requestId: 'req-match',
      question: 'Approve?',
      body: '# 计划内容',
      planReviewIntent: true,
      options: [{ optionId: 'Approve', name: 'Approve', kind: 'allow_once' }],
    };
    seedSheet('s-ask-doc', [...msgs, askMsg], { engine: 'dsh' });
    const elAsk = await mountSheet('s-ask-doc');
    await act(async () => {
      findButton(elAsk, '在 Worktree 中实施')!.click();
    });
    expect(mockImplement).toHaveBeenCalledWith({
      sessionId: 's-ask-doc',
      messageId: 'plan-by-req',
      planRequestId: 'req-match',
    });
  });

  it('planWt.busy 在途时彻底锁定 QuestionCard 所有次级操作，防止误唤醒源引擎', async () => {
    const answerSpy = vi.fn(async () => undefined);
    window.cyberslots = {
      ...window.cyberslots,
      sessionAnswerPermission: answerSpy,
    };

    const askMsg: UnifiedMessage = {
      id: 'ask-busy-lock',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-busy-lock',
      question: 'Approve plan?',
      body: '# Plan',
      planReviewIntent: true,
      multiSelect: true,
      options: [
        { optionId: 'opt1', name: 'Option 1', kind: 'allow_once' },
        { optionId: 'reject', name: 'Keep planning', kind: 'reject_once' },
      ],
    };
    seedSheet('s-ask-busy-lock', askMsg, { engine: 'dsh' });
    annotationCache.set('s-ask-busy-lock\0req-busy-lock', [
      { id: 'ann-1', selectedText: 'Plan', comment: '补充细节' },
    ]);
    mockPrecheck.mockResolvedValue(makePrecheck(true));
    const implDef = deferred<WorktreeImplementPlanResult>();
    mockImplement.mockReturnValueOnce(implDef.promise);

    const el = await mountSheet('s-ask-busy-lock');
    // 先勾选一个多选项，使 confirmSelection 按钮本应可用
    await act(async () => {
      findButton(el, 'Option 1')!.click();
    });
    expect(findButton(el, '确认')?.disabled).toBe(false);
    expect(findButton(el, '根据批注重审方案')?.disabled).toBe(false);

    // 触发实施进入 planWt.busy=true
    await act(async () => {
      findButton(el, '在 Worktree 中实施')!.click();
    });

    // 验证全部操作钮均被禁用
    expect(findButton(el, '正在准备隔离区…')?.disabled).toBe(true);
    expect(findButton(el, 'Option 1')?.disabled).toBe(true);
    expect(findButton(el, 'Keep planning')?.disabled).toBe(true);
    expect(findButton(el, '确认')?.disabled).toBe(true);
    expect(findButton(el, '根据批注重审方案')?.disabled).toBe(true);
    const dismissBtn = el.querySelector<HTMLButtonElement>('button[aria-label="关闭（取消该提问）"]');
    expect(dismissBtn?.disabled).toBe(true);

    // 输入自由文本后按回车与点击发送均不触发引擎应答
    const input = el.querySelector<HTMLInputElement>('input')!;
    expect(input.disabled).toBe(true);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(findButton(el, '发送')?.disabled).toBe(true);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(answerSpy).not.toHaveBeenCalled();

    await act(async () => {
      implDef.resolve({
        meta: makeBranchedMeta('cs/ask-busy-done'),
        warnings: [],
        stage: 'dispatched',
      });
      await Promise.resolve();
    });
  });
});

describe('PermissionSheet 外部链接渲染', () => {
  it('非 planReview 卡片将 http/https 链接（含大写与尾标点剥离）渲染为可点击浏览器按钮，并忽略 javascript: 协议', async () => {
    const openInSpy = vi.fn(async () => undefined);
    window.cyberslots = {
      ...window.cyberslots,
      openIn: openInSpy,
    };

    const askMsg: UnifiedMessage = {
      id: 'ask-ext-link',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-ext-link',
      question: 'Authorize MCP server',
      body: 'Open https://auth.example.com/oauth?x=1. Or HTTPS://EXAMPLE.COM/A, ignore javascript:alert(1)',
      options: [
        { optionId: '__external_ack__', name: 'Done — continue', kind: 'allow_once' },
        { optionId: 'skip', name: 'Cancel', kind: 'reject_once' },
      ],
    };
    seedSheet('s-ask-ext-link', askMsg, { engine: 'opencode' });

    const el = await mountSheet('s-ask-ext-link');
    const buttons = [...el.querySelectorAll('button')];
    const httpsBtn = buttons.find((b) => b.textContent === 'https://auth.example.com/oauth?x=1');
    const upperBtn = buttons.find((b) => b.textContent === 'HTTPS://EXAMPLE.COM/A');
    const jsBtn = buttons.find((b) => b.textContent?.includes('javascript:alert(1)'));

    expect(httpsBtn).toBeDefined();
    expect(upperBtn).toBeDefined();
    expect(jsBtn).toBeUndefined();

    await act(async () => {
      httpsBtn!.click();
      upperBtn!.click();
    });
    expect(openInSpy).toHaveBeenCalledWith('browser', 'https://auth.example.com/oauth?x=1');
    expect(openInSpy).toHaveBeenCalledWith('browser', 'HTTPS://EXAMPLE.COM/A');
  });
});

describe('PermissionSheet defaultSelected 预选与提交失败反馈', () => {
  it('多选 defaultSelected 初始勾选直接可确认；单选 defaultSelected 高亮推荐项', async () => {
    const answerSpy = vi.fn(async () => undefined);
    window.cyberslots = { ...window.cyberslots, sessionAnswerPermission: answerSpy };

    const multiMsg: UnifiedMessage = {
      id: 'ask-def-multi',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-def-multi',
      question: 'Select modules',
      multiSelect: true,
      defaultSelected: ['b'],
      options: [
        { optionId: 'a', name: 'Alpha', kind: 'allow_once' },
        { optionId: 'b', name: 'Beta', kind: 'allow_once' },
      ],
    };
    seedSheet('s-def-multi', multiMsg, { engine: 'opencode' });
    const elMulti = await mountSheet('s-def-multi');
    const confirmBtn = findButton(elMulti, '确认');
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn!.disabled).toBe(false);
    await act(async () => {
      confirmBtn!.click();
      await Promise.resolve();
    });
    expect(answerSpy).toHaveBeenCalledWith({ sessionId: 's-def-multi', requestId: 'req-def-multi', optionId: ['b'], note: undefined });

    const singleMsg: UnifiedMessage = {
      id: 'ask-def-single',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-def-single',
      question: 'Choose mode',
      defaultSelected: ['safe'],
      options: [
        { optionId: 'fast', name: 'Fast', kind: 'allow_once' },
        { optionId: 'safe', name: 'Safe', kind: 'allow_once' },
      ],
    };
    seedSheet('s-def-single', singleMsg, { engine: 'opencode' });
    const elSingle = await mountSheet('s-def-single');
    const safeBtn = findButton(elSingle, 'Safe');
    expect(safeBtn?.className).toContain('bg-accent/10');
  });

  it('点击选项后端拒绝时弹出 warn toast 且卡片保持未答状态', async () => {
    const answerSpy = vi.fn(async () => {
      throw new Error('Error invoking remote method: HTTP 500');
    });
    window.cyberslots = { ...window.cyberslots, sessionAnswerPermission: answerSpy };

    const msg: UnifiedMessage = {
      id: 'ask-err-1',
      kind: 'ask_user',
      createdAt: 1,
      turnId: 1,
      requestId: 'req-err-1',
      question: 'Proceed?',
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    };
    seedSheet('s-err-1', msg, { engine: 'opencode' });
    const el = await mountSheet('s-err-1');
    const yesBtn = findButton(el, 'Yes')!;
    await act(async () => {
      yesBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useToastStore.getState().active?.kind).toBe('warn');
    expect(useToastStore.getState().active?.message).toContain('HTTP 500');
    // 卡片仍可再次交互（未被本地错误定格）
    expect(findButton(el, 'Yes')).toBeDefined();
  });
});
