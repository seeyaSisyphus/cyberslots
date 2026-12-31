/**
 * @vitest-environment jsdom
 *
 * WorktreeMergeSheet 合流抽屉状态机测试：
 *  - dirty 单仓：标题输入框常显，「让 AI 提交」发 mergeDispatch 且 title 透传，成功即关；
 *  - dirty 双仓：输入框照常显示；AI 提交不带 title（多仓语义不同），立即提交可带 title；
 *  - dirty 立即提交：quickCommit 以 { sessionId, title } 调用，成功清输入框 + onChanged；
 *    空标题禁用；「带入对话标题」填入会话标题（未命名会话隐藏该钮）；
 *  - merge 态：主按钮 → mergeApply，readyToFinalize 自动接 mergeFinalize(cleanup=true)；
 *    lastRef=false 时 cleanup 勾选置灰、finalize 携带 cleanup=false；
 *  - conflict 态：「放弃合并」行内两段确认（第一次点不 abort，第二次点才调 mergeAbort）；
 *  - blocked（baseDirtyFiles）：源目录指引文案 + 无主按钮；
 *  - dirty 键盘避让（契约 180）：标题输入与动作钮钉底在滚动区之外，键盘抬起时
 *    卡片扣高只压缩文件清单滚动区，输入框与按钮不被顶出卡片下沿。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';



vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import WorktreeMergeSheet from './WorktreeMergeSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type {
  SessionSummary,
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
  WorktreeQuickCommitResult,
} from '../rpc/protocol';

const SID = 'sess-wt-1';

function makeSession(id: string, title: string): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd: 'D:\\repo\\alpha',
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
  } as SessionSummary;
}

function entry(extra: Partial<WorktreeMergePrecheckEntry>): WorktreeMergePrecheckEntry {
  return {
    sourceRepo: 'D:\\repo\\alpha',
    branch: 'cs/0907-a1b2',
    path: 'C:\\Users\\x\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-0907-a1b2',
    baseBranch: 'main',
    baseBranchFallback: false,
    baseMissing: false,
    branchSwitched: false,
    checkoutMissing: false,
    mergeInProgress: false,
    unresolvedFiles: [],
    dirtyFiles: [],
    commitsAhead: 0,
    baseMoved: false,
    behind: 0,
    conflictFiles: null,
    baseCheckedOutAt: 'D:\\repo\\alpha',
    ...extra,
  };
}

function precheck(entries: WorktreeMergePrecheckEntry[], flags?: Partial<WorktreeMergePrecheck>): WorktreeMergePrecheck {
  return {
    entries,
    dirty: entries.some((e) => e.dirtyFiles.length > 0),
    mergeable: entries.some((e) => e.commitsAhead > 0 && !e.baseMissing && !e.branchSwitched),
    nothingToMerge: entries.every((e) => e.commitsAhead === 0 || e.alreadyMerged),
    ...flags,
  };
}

const FULL_HEIGHT = 844;

/** visualViewport 替身：键盘弹出时只缩可视视口，布局盒（body 底）保持全高。 */
class VisualViewportMock {
  height: number;
  offsetTop = 0;
  private listeners = new Map<string, Set<() => void>>();

  constructor(height: number) {
    this.height = height;
  }

  addEventListener(type: string, cb: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(cb);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, cb: () => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  emit(type: string): void {
    this.listeners.get(type)?.forEach((cb) => cb());
  }
}

function restoreProperty(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else delete (target as Record<string, unknown>)[key];
}

describe('WorktreeMergeSheet 合流抽屉', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let precheckResult: { precheck: WorktreeMergePrecheck | null; lastRef: boolean };
  let applyResult: WorktreeMergeApplyResult;
  let finalizeResult: WorktreeMergeFinalizeResult;
  let quickCommitResult: WorktreeQuickCommitResult;
  let onClose: ReturnType<typeof vi.fn>;
  let onChanged: ReturnType<typeof vi.fn>;
  let onFinalized: ReturnType<typeof vi.fn>;
  let vv: VisualViewportMock;
  let mockBodyBottom = 0;
  const originals: Array<[object, string, PropertyDescriptor | undefined]> = [];

  beforeEach(() => {
    precheckResult = { precheck: null, lastRef: true };
    applyResult = { entries: [], conflicted: false, readyToFinalize: true };
    finalizeResult = { entries: [], ok: true, returned: true };
    quickCommitResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'done', hash: 'c0ffee12' }],
      ok: true,
    };
    onClose = vi.fn();
    onChanged = vi.fn();
    onFinalized = vi.fn();
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'worktree.mergePrecheck') return precheckResult;
      if (method === 'worktree.mergeApply') return applyResult;
      if (method === 'worktree.mergeFinalize') return finalizeResult;
      if (method === 'worktree.mergeAbort') return {};
      if (method === 'worktree.mergeDispatch') return { accepted: true, messageId: 'm-1' };
      if (method === 'worktree.quickCommit') return quickCommitResult;
      return {};
    });
    // 键盘几何环境：布局盒（body 底）与可视视口分家，才能量出被键盘遮挡的高度。
    // jsdom 原生无 visualViewport，不铺设时 useKeyboardInset() 恒 0，键盘路径不可测。
    originals.length = 0;
    const capture = (target: object, key: string): void => {
      originals.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
    };
    capture(window, 'visualViewport');
    capture(window, 'innerHeight');
    capture(document.documentElement, 'clientHeight');
    capture(document.body, 'getBoundingClientRect');
    mockBodyBottom = 0;
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => FULL_HEIGHT });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => FULL_HEIGHT });
    Object.defineProperty(document.body, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: mockBodyBottom }) as DOMRect,
    });
    vv = new VisualViewportMock(FULL_HEIGHT);
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ sessions: [], worktreeMergeActionError: {} });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
  });

  afterEach(() => {
    if (root) {
      const r = root;
      act(() => {
        r.unmount();
      });
    }
    host.remove();
    vi.restoreAllMocks();
    // defineProperty 覆盖不在 vi.restoreAllMocks() 的还原范围内，必须显式还原
    for (const [target, key, descriptor] of originals.reverse()) restoreProperty(target, key, descriptor);
  });

  async function mount(): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <WorktreeMergeSheet
          open
          sessionId={SID}
          busy={false}
          onClose={onClose as () => void}
          onChanged={onChanged as () => void}
          onFinalized={onFinalized as () => void}
        />,
      );
    });
  }

  async function click(el: Element | null | undefined): Promise<void> {
    expect(el).toBeTruthy();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  function btnByText(text: string): HTMLButtonElement | null {
    return [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) ?? null;
  }

  /** 受控输入框填值（native setter + input 事件）。 */
  async function typeTitle(value: string): Promise<void> {
    const input = host.querySelector('input');
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    await act(async () => {
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function inputValue(): string {
    return (host.querySelector('input') as HTMLInputElement | null)?.value ?? '';
  }

  it('dirty 单仓：标题输入框出现，「让 AI 提交」透传 title 并在成功后关闭抽屉', async () => {
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts', 'src/b.ts'] })]), lastRef: true };
    await mount();

    const input = host.querySelector('input');
    expect(input).not.toBeNull();
    expect(host.textContent).toContain('src/a.ts');

    // 输入自定义提交标题（受控组件：走 native setter + input 事件）
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, '修复登录闪退');
    await act(async () => {
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await click(btnByText('让 AI 提交'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeDispatch', {
      sessionId: SID,
      kind: 'commit',
      title: '修复登录闪退',
    });
    expect(onChanged).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('dirty 双仓：输入框常显；AI 提交不带 title（多仓语义不同），立即提交可带 title', async () => {
    precheckResult = {
      precheck: precheck([
        entry({ dirtyFiles: ['src/a.ts'] }),
        entry({ sourceRepo: 'D:\\repo\\beta', branch: 'cs/0907-b2c3', dirtyFiles: ['lib/b.ts'] }),
      ]),
      lastRef: true,
    };
    await mount();

    expect(host.querySelector('input')).not.toBeNull();
    await typeTitle('双仓统一标题');

    await click(btnByText('让 AI 提交'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeDispatch', {
      sessionId: SID,
      kind: 'commit',
      title: undefined,
    });
    expect(onClose).toHaveBeenCalled();

    // 程序化路径不受单仓限制：多仓共用同一标题
    await click(btnByText('立即提交'));
    expect(client.call).toHaveBeenCalledWith('worktree.quickCommit', { sessionId: SID, title: '双仓统一标题' });
  });

  it('dirty 立即提交：quickCommit 以 { sessionId, title } 调用，成功后 onChanged + 输入框清空 + 完成反馈（横幅/Toast）+ 提交钮随视图流转消失', async () => {
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts'] })]), lastRef: true };
    await mount();

    // 挂载的首轮 precheck 已消费脏态 —— 换成「提交后」干净态供重拉
    precheckResult = { precheck: precheck([entry({ commitsAhead: 1 })]), lastRef: true };
    await typeTitle('修复登录闪退');
    await click(btnByText('立即提交'));
    expect(client.call).toHaveBeenCalledWith('worktree.quickCommit', { sessionId: SID, title: '修复登录闪退' });
    expect(onChanged).toHaveBeenCalled();
    // 程序化提交不关抽屉（视图随 precheck 重拉自然流转）
    expect(onClose).not.toHaveBeenCalled();
    expect(inputValue()).toBe('');
    // 完成反馈：顶部横幅（标题 + 短哈希）+ Toast
    expect(host.textContent).toContain('已提交「修复登录闪退」');
    expect(host.textContent).toContain('c0ffee12');
    expect(useRemoteStore.getState().toast).toBeTruthy();
    // 视图流转到可合流：提交表单消失（不可重复提交），合并钮出现
    expect(btnByText('立即提交')).toBeNull();
    expect(btnByText('合并回 main')).not.toBeNull();
  });

  it('dirty 立即提交零产出（noop）：中性横幅 + 中性 Toast，不制造「已提交」假象', async () => {
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts'] })]), lastRef: true };
    quickCommitResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'noop' }],
      ok: true,
    };
    await mount();

    await typeTitle('修复登录闪退');
    await click(btnByText('立即提交'));
    expect(client.call).toHaveBeenCalledWith('worktree.quickCommit', { sessionId: SID, title: '修复登录闪退' });
    // 重拉仍是脏态（视图不流转）→ noop 横幅是唯一反馈，必须显式可见
    expect(host.textContent).toContain('没有需要提交的改动');
    expect(host.textContent).not.toContain('已提交「');
    expect(useRemoteStore.getState().toast?.message ?? '').toContain('没有需要提交的改动');
    expect(inputValue()).toBe('');
  });

  it('dirty 立即提交部分失败（ok=false）：逐仓错误行内展示且保留输入框内容', async () => {
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts'] })]), lastRef: true };
    quickCommitResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'error', error: 'pre-commit hook failed' }],
      ok: false,
    };
    await mount();

    await typeTitle('fix');
    await click(btnByText('立即提交'));
    expect(host.textContent).toContain('pre-commit hook failed');
    expect(inputValue()).toBe('fix');
    expect(onChanged).toHaveBeenCalled();
  });

  it('dirty 标题为空时「立即提交」禁用；「带入对话标题」追加到已有标题', async () => {
    useRemoteStore.setState({ sessions: [makeSession(SID, '修 worktree 合流')] });
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts'] })]), lastRef: true };
    await mount();

    expect(btnByText('立即提交')!.disabled).toBe(true);
    await typeTitle('已有提交标题');
    await click(btnByText('带入对话标题'));
    expect(inputValue()).toBe('已有提交标题 修 worktree 合流');
    // 连点幂等：已包含的标题片段不再重复追加
    await click(btnByText('带入对话标题'));
    expect(inputValue()).toBe('已有提交标题 修 worktree 合流');
    expect(btnByText('立即提交')!.disabled).toBe(false);
  });

  it('dirty 会话未命名（新会话）时隐藏「带入对话标题」', async () => {
    useRemoteStore.setState({ sessions: [makeSession(SID, '新会话')] });
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts'] })]), lastRef: true };
    await mount();

    expect(host.querySelector('input')).not.toBeNull();
    expect(btnByText('带入对话标题')).toBeNull();
  });

  it('dirty 提交标题输入框一键清空：仅 focus 且有内容时浮现，pointerdown 防失焦，点击清空并保留 focus', async () => {
    useRemoteStore.setState({ sessions: [makeSession(SID, '修 worktree 合流')] });
    precheckResult = { precheck: precheck([entry({ dirtyFiles: ['src/a.ts'] })]), lastRef: true };
    await mount();

    const input = host.querySelector('input')!;
    // 1. 初始空标题：无清空按钮
    expect(host.querySelector('button[aria-label="清空标题"]')).toBeNull();

    // 2. 带入标题后，输入框未 focus：清空按钮保持隐藏（移动端浏览态不遮挡文本）
    await click(btnByText('带入对话标题'));
    expect(inputValue()).toBe('修 worktree 合流');
    expect(host.querySelector('button[aria-label="清空标题"]')).toBeNull();

    // 3. 输入框聚焦：清空按钮浮现
    await act(async () => {
      input.focus();
    });
    const clearBtn = host.querySelector('button[aria-label="清空标题"]') as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();

    // 4. pointerdown 验证：必须 preventDefault 阻止失焦
    const pdEvent = new PointerEvent('pointerdown', { bubbles: true, cancelable: true });
    clearBtn.dispatchEvent(pdEvent);
    expect(pdEvent.defaultPrevented).toBe(true);

    // 5. 点击清空按钮：标题清空且按钮隐退
    await click(clearBtn);
    expect(inputValue()).toBe('');
    expect(host.querySelector('button[aria-label="清空标题"]')).toBeNull();

    // 6. 输入框再次失焦：按钮依然保持隐藏
    await act(async () => {
      input.blur();
    });
    expect(host.querySelector('button[aria-label="清空标题"]')).toBeNull();
  });

  it('merge 态：主按钮 mergeApply → readyToFinalize 自动接 mergeFinalize(cleanup=true) → success', async () => {
    precheckResult = { precheck: precheck([entry({ commitsAhead: 3 })]), lastRef: true };
    applyResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'ready' }],
      conflicted: false,
      readyToFinalize: true,
    };
    finalizeResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'done', baseTip: 'abcdef1234567890' }],
      ok: true,
      returned: true,
    };
    await mount();

    // cleanup 勾选默认勾上
    const checkbox = host.querySelector('button[role="checkbox"]');
    expect(checkbox?.getAttribute('aria-checked')).toBe('true');

    await click(btnByText('合并回 main'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeApply', { sessionId: SID });
    expect(client.call).toHaveBeenCalledWith('worktree.mergeFinalize', { sessionId: SID, cleanup: true });
    expect(onFinalized).toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
    // success 反馈：短哈希前 8 位与就地绿底成功按钮
    expect(host.textContent).toContain('abcdef12');
    expect(btnByText('已合并回主分支')).not.toBeNull();
    // 600ms 后自动关闭抽屉并触发全局 Toast 反馈
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 650);
    await act(async () => {
      await promise;
    });
    expect(onClose).toHaveBeenCalled();
    expect(useRemoteStore.getState().toast?.message).toContain('已合并回源仓库');
  });
  it('merge 态 lastRef=false：cleanup 勾选置灰，finalize 携带 cleanup=false', async () => {
    precheckResult = { precheck: precheck([entry({ commitsAhead: 2 })]), lastRef: false };
    applyResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'ready' }],
      conflicted: false,
      readyToFinalize: true,
    };
    await mount();

    const checkbox = host.querySelector('button[role="checkbox"]') as HTMLButtonElement | null;
    expect(checkbox).not.toBeNull();
    expect(checkbox!.disabled).toBe(true);
    expect(host.textContent).toContain('其他会话仍在共享该隔离区');

    await click(btnByText('合并回 main'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeFinalize', { sessionId: SID, cleanup: false });
  });

  it('conflict 态：「放弃合并」两段确认——第一次点不 abort，第二次点才调 mergeAbort', async () => {
    precheckResult = {
      precheck: precheck([entry({ mergeInProgress: true, unresolvedFiles: ['src/x.ts'] })], { mergeable: false }),
      lastRef: true,
    };
    await mount();

    expect(host.textContent).toContain('src/x.ts');
    const abortBtn = btnByText('放弃合并');
    await click(abortBtn);
    // 第一次点：只变为确认态，不调 abort
    expect(client.call).not.toHaveBeenCalledWith('worktree.mergeAbort', { sessionId: SID });
    expect(btnByText('再次点击确认放弃')).not.toBeNull();

    await click(btnByText('再次点击确认放弃'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeAbort', { sessionId: SID });
    expect(onChanged).toHaveBeenCalled();
  });

  it('conflict 态主按钮：「让 AI 解冲突」发 mergeDispatch kind=conflict 并关闭', async () => {
    precheckResult = {
      precheck: precheck([entry({ mergeInProgress: true, unresolvedFiles: ['src/x.ts'] })], { mergeable: false }),
      lastRef: true,
    };
    await mount();

    await click(btnByText('让 AI 解冲突'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeDispatch', {
      sessionId: SID,
      kind: 'conflict',
      title: undefined,
    });
    expect(onClose).toHaveBeenCalled();
  });

  it('blocked（baseDirtyFiles）：源目录指引文案 + 无主按钮', async () => {
    precheckResult = {
      precheck: precheck([entry({ commitsAhead: 2, baseDirtyFiles: ['src/shared.ts'] })]),
      lastRef: true,
    };
    await mount();

    expect(host.textContent).toContain('请回电脑端在源目录提交或 stash 后再合并');
    expect(host.textContent).toContain('src/shared.ts');
    expect(btnByText('合并回 main')).toBeNull();
    expect(btnByText('让 AI 提交')).toBeNull();
    expect(btnByText('清理并回主目录')).toBeNull();
  });

  it('纯修改型源目录脏重叠（baseAutoStashFiles）：如实披露 + merge 态可发起', async () => {
    precheckResult = {
      precheck: precheck([entry({ commitsAhead: 2, baseAutoStashFiles: ['src/shared.ts'] })]),
      lastRef: true,
    };
    await mount();

    // 披露文案 + 文件名呈现；不进 blocked 视图，主按钮可发起合流。
    expect(host.textContent).toContain('自动临时收起');
    expect(host.textContent).toContain('src/shared.ts');
    expect(host.textContent).not.toContain('请回电脑端在源目录提交或 stash');
    expect(btnByText('合并回 main')).not.toBeNull();
  });

  it('nothing 态：已并入基线徽标 + 清理主按钮 → finalize cleanup=true → success', async () => {
    precheckResult = {
      precheck: precheck([entry({ alreadyMerged: true })], { mergeable: false, nothingToMerge: true }),
      lastRef: true,
    };
    finalizeResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'done', baseTip: 'ffee0011223344' }],
      ok: true,
      returned: true,
    };
    await mount();

    expect(host.textContent).toContain('已并入基线');
    await click(btnByText('清理并回主目录'));
    expect(client.call).toHaveBeenCalledWith('worktree.mergeFinalize', { sessionId: SID, cleanup: true });
    expect(onFinalized).toHaveBeenCalled();
    expect(host.textContent).toContain('ffee0011');
  });

  it('nothing 态二分：从未产生提交 → 中性「无新增提交」徽标（不暗示发生过并入）', async () => {
    precheckResult = {
      precheck: precheck([entry({ commitsAhead: 0 })], { mergeable: false, nothingToMerge: true }),
      lastRef: true,
    };
    await mount();
    expect(host.textContent).toContain('无新增提交');
    expect(host.textContent).not.toContain('已并入基线');
    expect(host.textContent).toContain('隔离区没有新增提交');
    // 清理入口仍可用
    expect(btnByText('清理并回主目录')).not.toBeNull();
  });

  it('dirty 文件很多：清单容器内可滚动且全量渲染（不再截断成 … +N）', async () => {
    const files = Array.from(
      { length: 34 },
      (_, i) => `mobile/src/components/file-${String(i + 1).padStart(2, '0')}.tsx`,
    );
    precheckResult = { precheck: precheck([entry({ dirtyFiles: files })]), lastRef: true };
    await mount();

    const list = host.querySelector('[data-testid="worktree-file-list"]');
    expect(list).not.toBeNull();
    // 容器自身滚动（抽屉整体滚动之外，清单区独立可滚，动作钮保持可见）
    expect(list!.className).toContain('overflow-y-auto');
    // 旧实现被截掉的首条（第 21 条）与最后一条都必须真实在 DOM 里
    expect(host.textContent).toContain('file-21.tsx');
    expect(host.textContent).toContain('file-34.tsx');
    expect(host.textContent).not.toContain('… +');
    // 提交标题输入与动作钮仍在（限高滚动不挤压）
    expect(host.querySelector('input')).not.toBeNull();
    expect(btnByText('立即提交')).not.toBeNull();
  });

  it('dirty 态键盘抬起：标题输入与动作钮钉底常驻滚动区之外，卡片扣高只压缩文件清单', async () => {
    // 真机复现（契约 180）：键盘抬起时 Sheet 把卡片扣成 82vh - inset。若标题输入框与
    // 两枚动作钮仍留在滚动区内，max-h-[38vh] 的文件清单会把它们顶出卡片下沿 —— 正好
    // 压在键盘后面，用户看不见也点不到。钉底后卡片高度压缩只作用于滚动区。
    const files = Array.from(
      { length: 34 },
      (_, i) => `mobile/src/components/file-${String(i + 1).padStart(2, '0')}.tsx`,
    );
    precheckResult = { precheck: precheck([entry({ dirtyFiles: files })]), lastRef: true };
    await mount();

    const card = host.querySelector('.sheet-layer') as HTMLElement;
    const input = host.querySelector('input') as HTMLInputElement;
    const list = host.querySelector('[data-testid="worktree-file-list"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(input).not.toBeNull();
    expect(list).not.toBeNull();

    // 键盘未抬起：零补偿（不制造二次位移）
    expect(card.style.marginBottom).toBe('');
    expect(card.style.maxHeight).toBe('');

    await act(async () => {
      mockBodyBottom = FULL_HEIGHT;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });

    // 卡片被抬到键盘上方并扣掉键盘高度 —— 此时卡片内可用高度只剩 82vh - 320px
    expect(card.style.marginBottom).toBe('320px');
    expect(card.style.maxHeight).toBe('calc(82vh - 320px)');

    // 文件清单所在的可滚动容器（从清单往上找第一层 overflow 容器）
    const scroll = list.parentElement!.closest('.overflow-y-auto') as HTMLElement;
    expect(scroll).not.toBeNull();
    expect(scroll.className).toContain('flex-1');
    expect(scroll.className).toContain('min-h-0');

    // 标题输入与两枚动作钮必须**不在**该滚动容器内 —— 否则卡片一扣高就被清单顶出下沿
    const quickCommit = btnByText('立即提交')!;
    const aiCommit = btnByText('让 AI 提交')!;
    expect(quickCommit).not.toBeNull();
    expect(aiCommit).not.toBeNull();
    expect(scroll.contains(input)).toBe(false);
    expect(scroll.contains(quickCommit)).toBe(false);
    expect(scroll.contains(aiCommit)).toBe(false);

    // 它们所在的容器是卡片的直接子节点，且 shrink-0（不参与 flex 压缩、不吃键盘扣高）
    let actionBar: HTMLElement | null = input;
    while (actionBar && actionBar.parentElement !== card) actionBar = actionBar.parentElement;
    expect(actionBar).not.toBeNull();
    expect(actionBar!.className).toContain('shrink-0');
    expect(actionBar!.className).not.toContain('flex-1');
    expect(actionBar!.contains(quickCommit)).toBe(true);
    expect(actionBar!.contains(aiCommit)).toBe(true);
  });

  it('mergeApply 行级冲突失败上常驻卡：precheck 成功不清卡（闪失根治），机器前缀剥成徽标，「知道了」可清', async () => {
    precheckResult = { precheck: precheck([entry({ commitsAhead: 3 })]), lastRef: true };
    applyResult = {
      entries: [{ sourceRepo: 'D:\\repo\\alpha', branch: 'cs/0907-a1b2', status: 'error', error: 'WORKTREE_MERGE_FAILED: 源目录的未提交改动与本次合流在同一文件行级冲突，合流未执行、一切已恢复原状。请在源目录提交或 stash 这些改动后重试：\nsrc/main/config/settings.ts\nsrc/shared/types.ts' }],
      conflicted: false,
      readyToFinalize: false,
    };
    await mount();

    const precheckCallsBefore = (client.call as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'worktree.mergePrecheck').length;
    await click(btnByText('合并回'));

    // 失败后确实重跑了 precheck 且成功（这是旧实现「闪失」的触发条件）
    const precheckCalls = (client.call as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'worktree.mergePrecheck').length;
    expect(precheckCalls).toBeGreaterThan(precheckCallsBefore);

    // 常驻卡仍在：标题 + 剥前缀后的正文；机器码只在小字徽标里
    expect(host.textContent).toContain('上次合流动作未执行');
    expect(host.textContent).toContain('源目录的未提交改动与本次合流在同一文件行级冲突');
    expect(host.textContent).not.toContain('WORKTREE_MERGE_FAILED:');
    expect(useRemoteStore.getState().worktreeMergeActionError[SID]?.msg).toContain('行级冲突');

    // 文件清单**逐行渲染**（不再被 HTML 折叠成一行 + break-all 从中间截断）
    const list = host.querySelector('[data-testid="worktree-file-list"]');
    expect(list).not.toBeNull();
    expect(list!.querySelectorAll('div').length).toBe(2);
    expect(list!.textContent).toContain('src/main/config/settings.ts');
    expect(list!.textContent).toContain('src/shared/types.ts');

    // 下方 precheck 数据照常展示（卡是历史事件，数据是最新的）
    expect(host.textContent).toContain('合并回 main');

    // 「知道了」清除
    await click(btnByText('知道了'));
    expect(host.textContent).not.toContain('上次合流动作未执行');
    expect(useRemoteStore.getState().worktreeMergeActionError[SID]).toBeUndefined();
  });

  it('抽屉重开常驻卡仍在（store 键控恢复），「重试」清卡并重新预检', async () => {
    useRemoteStore.getState().setWorktreeMergeActionError(SID, 'WORKTREE_MERGE_FAILED: 上次失败的现场记录');
    precheckResult = { precheck: precheck([entry({ commitsAhead: 3 })]), lastRef: true };
    await mount();

    // 重开即见（等价于失败后关抽屉再打开）
    expect(host.textContent).toContain('上次合流动作未执行');
    expect(host.textContent).toContain('上次失败的现场记录');

    const before = (client.call as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'worktree.mergePrecheck').length;
    await click(btnByText('重试'));
    expect(host.textContent).not.toContain('上次合流动作未执行');
    const after = (client.call as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === 'worktree.mergePrecheck').length;
    expect(after).toBeGreaterThan(before);
  });

  it('returnTrimsContext：勾选回主目录且为真时展示精简提示，取消勾选即收起', async () => {
    precheckResult = {
      precheck: precheck([entry({ commitsAhead: 2 })], { returnTrimsContext: true }),
      lastRef: true,
    };
    await mount();
    expect(host.textContent).toContain('回到主目录需重建引擎会话并精简早期工具输出');

    const checkbox = host.querySelector('button[role="checkbox"]') as HTMLButtonElement;
    await click(checkbox);
    expect(host.textContent).not.toContain('回到主目录需重建引擎会话并精简早期工具输出');
  });

  it('nothing 清理回主目录路径同样展示 returnTrimsContext 提示', async () => {
    precheckResult = {
      precheck: precheck([entry({ commitsAhead: 0 })], { mergeable: false, nothingToMerge: true, returnTrimsContext: true }),
      lastRef: true,
    };
    await mount();
    expect(host.textContent).toContain('回到主目录需重建引擎会话并精简早期工具输出');
  });
});
