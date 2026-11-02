// @vitest-environment jsdom
/**
 * ContextOverflowRail 组件级测试：上下文超窗行条的可见性、关闭与自愈链路。
 *
 * 防御契约（本行条存在的理由）：超窗是**派生状态**（used > size），不是对话事件 ——
 * 它必须在输入框上方行条里表达，切回大窗口模型 / 压缩完成即同帧消失。
 * 历史事故（2026-09-30 用户报障）：切模型时经 appendSystemNote 把警告永久写进
 * 消息流，用户改回大模型后那行「已超过新模型窗口」仍横在历史里。
 *
 * 覆盖 chatStore 选择器 → dismissContextOverflow → 状态解除清记忆的完整链路；
 * 判据与签名口径的纯逻辑由 src/shared/contextWindowNotice.test.ts 覆盖。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { contextOverflowSignature } from '@shared/contextWindowNotice';
import ContextOverflowRail, { useContextOverflowRailState } from './ContextOverflowRail';
import { applyEnvelope, useChatStore } from '../store/chatStore';

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const SID = 's-ctx-overflow';
const USED = 571_000;
const SIZE = 200_000;

/** 会话 + usage 状态种子；dismissed 给出时预置关闭记忆。 */
function seed(usage: { used: number; size: number } | undefined, dismissed?: string): void {
  useChatStore.setState({
    settings: { language: 'zh' } as never,
    sessions: [{ id: SID, status: 'idle', title: 't', cwd: 'D:/demo', engine: 'kimi' } as never],
    ui: usage ? ({ [SID]: { usage, messages: [] } } as never) : ({} as never),
    dismissedContextOverflow: dismissed === undefined ? {} : { [SID]: dismissed },
  });
}

/** 直接渲染 rail（TopRails 内的接法同款）。 */
function renderRail(used = USED, size = SIZE): void {
  act(() => {
    root.render(<ContextOverflowRail sessionId={SID} used={used} size={size} />);
  });
}

/** 走真实选择器渲染：断言可见性判据本身（TopRails 的空壳守卫共用它）。 */
function Probe(): JSX.Element {
  const state = useContextOverflowRailState(SID);
  return <>{state ? <span data-testid="visible">{`${state.used}/${state.size}`}</span> : null}</>;
}

let host: HTMLDivElement;
let root: Root;

describe('ContextOverflowRail 超窗行条可见性与自愈接线', () => {
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('超窗时渲染主文案（含用量与窗口），并带「立即压缩」入口', () => {
    seed({ used: USED, size: SIZE });
    renderRail();
    expect(host.textContent).toContain('已超出当前模型窗口');
    expect(host.textContent).toContain('571k');
    expect(host.textContent).toContain('200k');
    expect(host.textContent).toContain('立即压缩');
  });

  it('关闭后同状态保持隐藏（签名一致 = 同一状态）', () => {
    seed({ used: USED, size: SIZE });
    renderRail();
    const closeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('隐藏'),
    ) as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    act(() => {
      closeBtn.click();
    });
    expect(host.textContent ?? '').not.toContain('已超出当前模型窗口');
    expect(useChatStore.getState().dismissedContextOverflow[SID]).toBe(contextOverflowSignature(USED, SIZE));
  });

  it('已关闭 + 占用跨 10k 桶 → 行条重新出现（情况明显变糟）', () => {
    seed({ used: USED, size: SIZE }, contextOverflowSignature(USED, SIZE));
    renderRail(USED + 20_000, SIZE);
    expect(host.textContent).toContain('已超出当前模型窗口');
  });

  it('★ 超窗时选择器可见；引擎 usage.update 报回不再超窗 → 同帧不可见且关闭记忆被清', () => {
    // 未关闭时选择器可见（超窗状态本身成立）。
    seed({ used: USED, size: SIZE });
    act(() => {
      root.render(<Probe />);
    });
    expect(host.querySelector('[data-testid="visible"]')).not.toBeNull();
    // 用户手动关闭（记忆写入）→ 守卫把关闭态折进可见性，整块随之收起。
    act(() => {
      useChatStore.getState().dismissContextOverflow(SID, contextOverflowSignature(USED, SIZE));
    });
    expect(host.querySelector('[data-testid="visible"]')).toBeNull();

    // 引擎回推「压缩后 / 换大窗口后」的 usage（走真实归约入口）→ 状态解除。
    act(() => {
      applyEnvelope(
        (fn) => useChatStore.setState(fn as never),
        useChatStore.getState,
        {
          sessionId: SID,
          ts: Date.now(),
          event: { type: 'usage.update', used: USED, size: 1_000_000 },
        } as never,
      );
    });
    act(() => {
      root.render(<Probe />);
    });
    expect(host.querySelector('[data-testid="visible"]')).toBeNull();
    // 关闭记忆被清：下一次超窗必须重新提示（否则用户的「已读」会跨状态延续）。
    expect(useChatStore.getState().dismissedContextOverflow[SID]).toBeUndefined();
  });

  it('窗口未知 / 恰好贴满 → 不超窗（贴满仍可发送）', () => {
    seed({ used: USED, size: 0 });
    act(() => {
      root.render(<Probe />);
    });
    expect(host.querySelector('[data-testid="visible"]')).toBeNull();

    seed({ used: SIZE, size: SIZE });
    act(() => {
      root.render(<Probe />);
    });
    expect(host.querySelector('[data-testid="visible"]')).toBeNull();
  });

  it('已归档会话不渲染「立即压缩」入口（只读态不可写）', () => {
    seed({ used: USED, size: SIZE });
    useChatStore.setState({
      sessions: [{ id: SID, status: 'idle', title: 't', cwd: 'D:/demo', engine: 'kimi', archived: true } as never],
    });
    renderRail();
    expect(host.textContent).toContain('已超出当前模型窗口');
    expect(host.textContent ?? '').not.toContain('立即压缩');
  });

  it('点「立即压缩」调 compactSession（能力缺失时不渲染入口）', () => {
    const compact = vi.fn(async () => undefined);
    seed({ used: USED, size: SIZE });
    useChatStore.setState({ compactSession: compact as never });
    renderRail();
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('立即压缩'),
    ) as HTMLButtonElement;
    act(() => {
      btn.click();
    });
    expect(compact).toHaveBeenCalled();

    // 引擎不支持压缩 → 入口前置隐藏，不再「点击后报错」。
    useChatStore.setState({
      sessions: [
        { id: SID, status: 'idle', title: 't', cwd: 'D:/demo', engine: 'kimi', capabilities: { compact: false } } as never,
      ],
    });
    renderRail();
    expect(host.textContent ?? '').not.toContain('立即压缩');
  });
});

describe('「换大模型」快捷入口接线', () => {
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('点「换大模型」递增该会话的 modelPickerRequests nonce（ModelPicker 消费即展开）', () => {
    seed({ used: USED, size: SIZE });
    act(() => {
      root.render(<ContextOverflowRail sessionId={SID} used={USED} size={SIZE} />);
    });
    const before = useChatStore.getState().modelPickerRequests[SID] ?? 0;
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('换大模型'),
    ) as HTMLButtonElement;
    expect(btn).not.toBeUndefined();
    act(() => {
      btn.click();
    });
    expect(useChatStore.getState().modelPickerRequests[SID]).toBe(before + 1);
  });
});

describe('TopRails 集成：超窗行条真的挂在输入框上方（真实渲染面）', () => {
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    // TopRails 会挂载 GoalBar / useChangedFiles / 合流 precheck 等旁路：
    // 与既有 Composer.topRailsOrder.test.tsx 同款桩（缺桩会让无关 hook 抛错）。
    window.cyberslots = {
      ...window.cyberslots,
      worktreeMergePrecheck: vi.fn().mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
      sessionChangesList: vi.fn().mockResolvedValue([]),
    } as never;
    useChatStore.setState({
      queues: {},
      goals: {},
      dismissedChanges: {},
      planDismissed: {},
      dismissedShadowRefusal: {},
      dismissedContextOverflow: {},
      ui: {
        [SID]: {
          usage: { used: USED, size: SIZE },
          messages: [],
          models: { current: 'm', available: ['m'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
    } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  async function mountTopRails(): Promise<void> {
    const { TopRails } = await import('./Composer');
    await act(async () => {
      root.render(
        <TopRails sessionId={SID} onEditGoal={() => {}} onEditItem={() => {}} onViewSelection={() => {}} />,
      );
    });
    await act(async () => {});
  }

  it('★ 超窗时行条出现在 TopRails 容器内（不是只测纯函数）', async () => {
    await mountTopRails();
    expect(host.textContent).toContain('已超出当前模型窗口');
    // 挂在 rails 卡（mx-6 容器）里，与变更/待办同区。
    const railCard = host.querySelector('.mx-6');
    expect(railCard).not.toBeNull();
    expect(railCard?.textContent ?? '').toContain('已超出当前模型窗口');
  });

  it('★ 不超窗时 TopRails 只剩空壳且被 empty:hidden 隐藏（不出现可见空卡）', async () => {
    useChatStore.setState((st) => ({
      ui: { ...st.ui, [SID]: { ...st.ui[SID]!, usage: { used: 100_000, size: SIZE } } },
    }));
    await mountTopRails();
    // 契约 492：行条壳单一真源常驻（顺序=注册表），空态由 `empty:hidden` 在
    // CSS 层隐藏。断言「壳内零子节点 + 隐藏类在位」—— 去掉任一条件，空卡就会
    // 重新可见（保留 2026-09-30 审核 F1 的真实意图）。
    const shell = host.querySelector('.mx-6');
    expect(shell).not.toBeNull();
    expect(shell!.childElementCount).toBe(0);
    expect(shell!.textContent).toBe('');
    expect(shell!.className).toContain('empty:hidden');
  });
});

describe('归档只读态：行条两个写动作都必须门控（2026-09-30 自查发现）', () => {
  // 复用模块级 host/root：renderRail 助手绑定的是它们（局部同名变量会遮蔽）。
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('★ 已归档：不渲染「换大模型」也不渲染「立即压缩」，但保留只读提示与关闭', () => {
    seed({ used: USED, size: SIZE });
    useChatStore.setState({
      sessions: [{ id: SID, status: 'idle', title: 't', cwd: 'D:/demo', engine: 'kimi', archived: true } as never],
    });
    renderRail();
    // 信息仍如实呈现（派生状态，与 ShadowGitRail 同口径：只读面不隐藏状态）。
    expect(host.textContent).toContain('已超出当前模型窗口');
    // 两个写动作都不挂（TopRails 不在归档 pointer-events-none 包裹内，
    // ModelPicker 与主进程 setModel 均无归档门 → 必须在此显式门控）。
    expect(host.textContent ?? '').not.toContain('换大模型');
    expect(host.textContent ?? '').not.toContain('立即压缩');
    // 关闭（纯展示态）仍可用。
    expect(
      Array.from(host.querySelectorAll('button')).some((b) => (b.getAttribute('aria-label') ?? '').includes('隐藏')),
    ).toBe(true);
  });

  it('未归档：两个动作都在（对照组，防门控写反）', () => {
    seed({ used: USED, size: SIZE });
    renderRail();
    expect(host.textContent).toContain('换大模型');
    expect(host.textContent).toContain('立即压缩');
  });
});

describe('clear-on-resolve 的窗口已知守卫（size=0 ≠ 状态解除）', () => {
  it('★ 窗口未知（size=0）回推不清关闭记忆（同状态不该被重新弹一遍）', () => {
    seed({ used: USED, size: SIZE }, contextOverflowSignature(USED, SIZE));
    act(() => {
      applyEnvelope(
        (fn) => useChatStore.setState(fn as never),
        useChatStore.getState,
        { sessionId: SID, ts: Date.now(), event: { type: 'usage.update', used: USED, size: 0 } } as never,
      );
    });
    // 记忆保留：窗口恢复上报后签名依旧相同 → 用户已读的那条不会复活。
    expect(useChatStore.getState().dismissedContextOverflow[SID]).toBe(contextOverflowSignature(USED, SIZE));
  });

  it('对照组：窗口已知且不再超窗 → 记忆被清（下次超窗重新提示）', () => {
    seed({ used: USED, size: SIZE }, contextOverflowSignature(USED, SIZE));
    act(() => {
      applyEnvelope(
        (fn) => useChatStore.setState(fn as never),
        useChatStore.getState,
        { sessionId: SID, ts: Date.now(), event: { type: 'usage.update', used: USED, size: 1_000_000 } } as never,
      );
    });
    expect(useChatStore.getState().dismissedContextOverflow[SID]).toBeUndefined();
  });
});

describe('空壳守卫：关闭态不得留带边框空卡（2026-09-30 审核 F1）', () => {
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('★ 超窗为唯一行条 + 已关闭 → 选择器返回 null，TopRails 整块不渲染', async () => {
    // 关闭记忆与当前签名一致。
    seed({ used: USED, size: SIZE }, contextOverflowSignature(USED, SIZE));
    useChatStore.setState({
      queues: {},
      goals: {},
      dismissedChanges: {},
      planDismissed: {},
      dismissedShadowRefusal: {},
      ui: {
        [SID]: {
          usage: { used: USED, size: SIZE },
          messages: [],
          models: { current: 'm', available: ['m'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
    } as never);
    window.cyberslots = {
      ...window.cyberslots,
      worktreeMergePrecheck: vi.fn().mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
      sessionChangesList: vi.fn().mockResolvedValue([]),
    } as never;
    const { TopRails } = await import('./Composer');
    await act(async () => {
      root.render(<TopRails sessionId={SID} onEditGoal={() => {}} onEditItem={() => {}} onViewSelection={() => {}} />);
    });
    await act(async () => {});
    // 契约 492 单一壳：壳可以留在 DOM（empty:hidden 在 CSS 层隐藏），但不得
    // 有任何子节点 / 文本；去掉隐藏类就是可见空卡。
    const shell = host.querySelector('.mx-6');
    expect(shell).not.toBeNull();
    expect(shell!.childElementCount).toBe(0);
    expect(shell!.textContent).toBe('');
    expect(shell!.className).toContain('empty:hidden');
  });
});

describe('压缩在途闩：双击不得发两次（2026-09-30 桌面审核 F2）', () => {
  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('★ 同一批连点两次「立即压缩」→ 只调用一次（busy 要等 IPC 往返才翻转）', async () => {
    let resolveCompact: () => void = () => undefined;
    const compact = vi.fn(
      () =>
        new Promise<void>((r) => {
          resolveCompact = () => r();
        }),
    );
    seed({ used: USED, size: SIZE });
    useChatStore.setState({ compactSession: compact as never });
    renderRail();
    const btn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('立即压缩'),
    ) as HTMLButtonElement;
    // 真实双击 = 两次独立 click 事件（React 在每个事件收尾各冲刷一次状态）；
    // 第一次点击置位本地闩后，第二次必须被拦下（status 此刻仍未翻转）。
    await act(async () => {
      btn.click();
    });
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(compact).toHaveBeenCalledTimes(1);
    // 在途可见反馈（与手机端同构）。
    expect(host.textContent).toContain('压缩中');
    await act(async () => {
      resolveCompact();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('立即压缩');
  });
});
