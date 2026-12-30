/**
 * @vitest-environment jsdom
 *
 * 子代理执行过程大窗（`ExecTranscriptModalHost` + `SubagentTranscriptModal`）回归锚点：
 *
 *  ① **终态折叠不关窗**（用户 2026-09-28 报障：「我查看时还在执行，subagent 完成后
 *     自动把我弹窗关了」）。根因不是关闭按钮：大窗原先长在 `WorkflowCard` 内部，而卡片
 *     是回合折叠的子树 —— 子代理一终态，`foldFinishedTurns` 把整张卡折进 `Worked for`
 *     一行，卡片连同大窗一起被卸载。故本用例必须走**完整消息流**（MessageList）：
 *     运行态点开大窗 → 重渲染为终态 + turn_end（回合封闭触发折叠）→ 断言大窗仍在。
 *     只测 Modal 组件本身**证伪不了**本缺陷（它压根没被卸载过），故必须从折叠层进。
 *
 *  ② **状态徽标**（用户：「弹窗需要加上执行中还是已完成、取消的状态」）：header 按被查看
 *     子代理的实时 `WorkflowAgentState` 出徽标，文案复用既有 `workflowAgent*` 键。
 *
 * 「能红」自检：把 `MessageList` 里的 `<ExecTranscriptModalHost …/>` 摘掉（或把它挪回
 * `WorkflowCard` 内部），用例 ① 必须失败。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import MessageList from './MessageList';
import { SubagentTranscriptModal } from './SubagentTranscript';
import { useExecTranscriptStore } from '../store/execTranscriptStore';
import { useToastStore } from '../store/toastStore';
import type { SubagentTranscriptEntry, UnifiedMessage, WorkflowAgentTranscript } from '@shared/types';

const mockChat = vi.hoisted(() => ({
  sessions: [{ id: 's1', status: 'running' as const }],
  sending: {},
  dispatching: {},
  settings: {},
  undoing: {},
}));

/** 未声明字段回落到**稳定**空对象引用：`useLayoutWake()` 把 `rightPanels` /
 *  `dockFocusBySession` 等 store 字段放进 effect 依赖，若 mock 每次读取都新建 `{}`，
 *  依赖每帧都变 → `setTick` → 重渲染 → 依赖再变，直接刷成
 *  「Maximum update depth exceeded」日志风暴。 */
const EMPTY_STORE_SLICE: Record<string, unknown> = Object.freeze({});
const mockChatState = new Proxy(mockChat, {
  get(target, prop) {
    if (prop in target) return Reflect.get(target, prop);
    return EMPTY_STORE_SLICE;
  },
});

vi.mock('../store/chatStore', () => {
  const useChatStore = (selector: (s: typeof mockChatState) => unknown): unknown => selector(mockChatState);
  useChatStore.getState = (): typeof mockChatState => mockChatState;
  return { useChatStore };
});

vi.mock('../store/raceStore', () => ({
  useRaceStore: (selector: (s: { races: Record<string, never>; raceRoleSessionIds: ReadonlySet<string> }) => unknown): unknown =>
    selector({ races: {}, raceRoleSessionIds: new Set() }),
}));

/** 读盘转录：运行中返回两条、终态返回三条 —— 用例靠条数差证明「终态后仍在拉新数据」。
 *  `unavailable` 置真时应答恒为「拉不到内容」（子路径 B 的引擎侧形态）。 */
const transcriptMock = vi.hoisted(() => ({ calls: 0, unavailable: false }));

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
  useExecTranscriptStore.setState({ target: null });
  vi.useRealTimers();
});

beforeEach(() => {

  // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

  setI18nLang('zh');
  transcriptMock.calls = 0;
  transcriptMock.unavailable = false;
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    // MessageList 自身会拉单条回答费用（与本次被测行为无关，缺了会抛）。
    turnUsageCosts: vi.fn(async () => []),
    // 后台子代理单独停止（大窗 header）；默认按「两个都在跑」应答。
    sessionCancelSubagents: vi.fn(async () => ({ cancelled: 2, noop: 0, failed: 0 })),
    sessionWorkflowTranscript: vi.fn(async (): Promise<WorkflowAgentTranscript> => {
      transcriptMock.calls += 1;
      if (transcriptMock.unavailable) return { entries: [], unavailable: true };
      // 取 `text` 条目（而非 think）：思考块默认收起，正文不在 DOM 里 —— 用它断言
      // 「大窗还在」会退化成断言一个不可见的节点，本用例要的是「内容照旧可读」。
      const n = transcriptMock.calls === 1 ? 2 : 3;
      return {
        entries: Array.from({ length: n }, (_, i) => ({ seq: i + 1, kind: 'text' as const, text: `BODY_${i}`, ts: i + 1 })),
      };
    }),
  };
});

/** 冲掉读盘转录的微任务链（`await act` 只保证本轮队列，续体可能落在其后）。 */
async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

function user(id: string, turnId: number): UnifiedMessage {
  return { kind: 'user', id, turnId, text: 'go', createdAt: 1000 } as UnifiedMessage;
}

/** Workflow 卡（toolKind='workflow' → buildStream 里不入组，独立成项，终态可折叠）。
 *  status 含 canceled：前台 turn 崩溃收口（turn.ended aborted → messageFold 把
 *  in_progress 卡收敛 canceled）是「卡终态 + 成员卡 running」的**生产可达**组合 ——
 *  completed+running 在 DSH 生产不可达（run-end 一到成员必被 sweep 收口）。 */
function workflowCard(status: 'in_progress' | 'completed' | 'canceled', agentState: 'running' | 'done'): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-wf',
    turnId: 1,
    toolCallId: 'tc-wf',
    toolKind: 'workflow',
    toolName: 'Workflow',
    title: 'deep-research',
    status,
    createdAt: 1000,
    content: {
      workflow: {
        name: 'deep-research',
        status,
        phases: [
          {
            title: 'Phase-A',
            agents: [{ id: 'a1', label: 'AGENT_LABEL', state: agentState, tokens: 10 }],
          },
        ],
        agentsTotal: 1,
        agentsDone: agentState === 'done' ? 1 : 0,
      },
    },
  } as unknown as UnifiedMessage;
}

function turnEnd(): UnifiedMessage {
  return { kind: 'turn_end', id: 'te-1', turnId: 1, durationMs: 5000, createdAt: 6000 } as UnifiedMessage;
}

/** ⤢ 按钮（`aria-label` 走 workflowViewProcess，与卡头按钮同款）。 */
function execButton(container: HTMLElement): HTMLButtonElement {
  const btn = [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '查看执行过程');
  if (!btn) throw new Error('找不到「查看执行过程」按钮');
  return btn as HTMLButtonElement;
}

/** 大窗本体：以标题（agent label）为锚。 */
function modal(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('.max-w-4xl');
}

import { setI18nLang } from '../i18nLang';

describe('子代理执行过程大窗：终态折叠不关窗', () => {
  it('运行中点开大窗后，卡片终态被折进 Worked for 也不关窗（旧实现随卡卸载 → 红）', async () => {
    const running: UnifiedMessage[] = [user('u1', 1), workflowCard('in_progress', 'running')];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={running} />);

    // 运行态：卡片在流里（未被折叠），点 ⤢ 开窗。
    expect(container.textContent).toContain('AGENT_LABEL');
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(modal(container), '大窗没打开').toBeTruthy();
    expect(container.textContent).toContain('BODY_0');

    // 子代理完成 + 回合封闭：折叠层把整张卡折成 `Worked for`（卡片本身消失）。
    const settled: UnifiedMessage[] = [user('u1', 1), workflowCard('completed', 'done'), turnEnd()];
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={settled} />);
    });
    await flush();

    // 卡片确实被折掉了（证明本用例真的走到了折叠路径，而不是卡片还在）。
    // 判据取 `Phase-A`（阶段标题，只有卡内有）；`AGENT_LABEL` 不能断言「不出现」——
    // 大窗标题正是它，改断计数：卡内一行 + 大窗一处 → 折叠后只剩大窗那处。
    expect(container.textContent).toContain('Worked for');
    expect(container.textContent, '卡片应已被折叠').not.toContain('Phase-A');
    expect((container.textContent?.match(/AGENT_LABEL/g) ?? []).length, '折叠后只剩大窗标题').toBe(1);

    // 但大窗必须还在（这正是用户报障的那一条）。
    expect(modal(container), '终态折叠把大窗一起卸载了（用户报障）').toBeTruthy();
    expect(container.textContent).toContain('BODY_0');
  });

  it('终态后大窗自动转「已完成」徽标，且继续读到终态转录（未被关掉、也没停表）', async () => {
    const running: UnifiedMessage[] = [user('u1', 1), workflowCard('in_progress', 'running')];
    const { container, root } = await mount(<MessageList sessionId="s1" messages={running} />);
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(modal(container)!.textContent).toContain('运行中');

    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('completed', 'done'), turnEnd()]} />);
    });
    await flush();
    // 徽标随子代理状态翻转（不靠正文有没有 Worked for 反推）。
    expect(modal(container)!.textContent).toContain('完成');
    expect(modal(container)!.textContent).not.toContain('运行中');
  });

  it('用户点 ✕ 才关窗（终态不自动关，关窗是用户动作）', async () => {
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('in_progress', 'running')]} />);
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(modal(container)).toBeTruthy();
    const close = [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '关闭');
    expect(close, '找不到 ✕').toBeTruthy();
    await act(async () => {
      close!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 离场动画（modal-scale-out）期间仍在 DOM，故只断言「目标已清」（重开即回到初始态）。
    expect(useExecTranscriptStore.getState().target).toBeNull();
  });
});

describe('子代理执行过程大窗：TaskCard 入口同源', () => {
  /** TaskCard：toolKind='task' + progress.transcript（卡头 ⤢ 的判据）。 */
  function taskCard(status: 'in_progress' | 'completed'): UnifiedMessage {
    return {
      kind: 'tool_call',
      id: 'm-task',
      turnId: 1,
      toolCallId: 'tc-task',
      toolKind: 'task',
      toolName: 'task',
      title: '审计代码',
      status,
      createdAt: 1000,
      content: {
        text: 'SUMMARY_TEXT',
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: 'TASK_BODY', ts: 1 }] },
      },
    } as unknown as UnifiedMessage;
  }

  it('TaskCard 卡头 ⤢ 也走同一大窗（aria-label 为 subagentExpand）', async () => {
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), taskCard('in_progress')]} />);
    const btn = [...container.querySelectorAll('[role="button"]')].find((b) => b.getAttribute('aria-label') === '放大查看执行过程');
    expect(btn, '找不到 TaskCard 的 ⤢').toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    const m = modal(container);
    expect(m, 'TaskCard ⤢ 没打开大窗').toBeTruthy();
    expect(m!.textContent).toContain('TASK_BODY');
    // task 卡无逐成员快照，但卡自身状态就是它的执行状态 → 徽标同样如实呈现「运行中」。
    expect(m!.textContent).toContain('运行中');
  });

  it('TaskCard 终态折叠后大窗仍在（同一缺陷的另一入口）', async () => {
    const { container, root } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), taskCard('in_progress')]} />);
    const btn = [...container.querySelectorAll('[role="button"]')].find((b) => b.getAttribute('aria-label') === '放大查看执行过程');
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(modal(container)).toBeTruthy();

    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), taskCard('completed'), turnEnd()]} />);
    });
    await flush();
    expect(container.textContent).toContain('Worked for');
    // `审计代码` 是大窗标题，折叠后必然还在 —— 改断计数：卡头一行 + 大窗标题 → 折叠后只剩大窗那处。
    expect((container.textContent?.match(/审计代码/g) ?? []).length, '折叠后只剩大窗标题').toBe(1);
    expect(modal(container), 'TaskCard 终态折叠把大窗一起卸载了').toBeTruthy();
    expect(container.textContent).toContain('TASK_BODY');
  });
});

describe('子代理执行过程大窗：header 状态徽标', () => {
  const entries: SubagentTranscriptEntry[] = [{ seq: 1, kind: 'text', text: '正文', ts: 1 }];

  async function renderModal(status?: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'): Promise<HTMLElement> {
    const { container } = await mount(
      <SubagentTranscriptModal
        open
        title="子代理"
        status={status}
        entries={entries}
        closed={status !== 'running' && status !== 'queued'}
        sessionId="s1"
        onClose={() => undefined}
      />,
    );
    return container;
  }

  it('运行中 → 「运行中」', async () => {
    expect((await renderModal('running')).textContent).toContain('运行中');
  });

  it('排队中 → 「排队中」', async () => {
    expect((await renderModal('queued')).textContent).toContain('排队中');
  });

  it('已完成 → 「完成」', async () => {
    expect((await renderModal('done')).textContent).toContain('完成');
  });

  it('失败 → 「失败」', async () => {
    expect((await renderModal('failed')).textContent).toContain('失败');
  });

  it('已取消 → 「已取消」', async () => {
    expect((await renderModal('cancelled')).textContent).toContain('已取消');
  });

  it('状态未知（缺省）不挂徽标 —— 不猜状态', async () => {
    const text = (await renderModal(undefined)).textContent ?? '';
    for (const word of ['运行中', '排队中', '完成', '失败', '已取消']) expect(text).not.toContain(word);
  });

  it('徽标在 header 里（标题与 ✕ 之间），不落进正文', async () => {
    const container = await renderModal('done');
    const header = container.querySelector('.max-w-4xl > div');
    expect(header, '找不到 header').toBeTruthy();
    expect(header!.textContent).toContain('子代理');
    expect(header!.textContent).toContain('完成');
  });
});

describe('子代理执行过程大窗：轮询停表（run 终态兜底收口）', () => {
  // 续排判据 = 成员状态 ∧ 卡（run）未终态。成员状态依赖引擎的 agent-end 帧，丢帧时成员
  // 会永久停在 running —— 只认成员状态会让大窗每 3s 拉一次读盘转录且无上界。run 终态
  // （run-end 兜底收口）必须能独立停表。
  // 「能红」自检：把 `live` 判据里的 `&& cardActive` 摘掉（退回只认成员状态），前两例必红。
  it('成员卡在 running 但卡（run）已终态：冷开首拉后不续排', async () => {
    vi.useFakeTimers();
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('completed', 'running')]} />,
    );
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    // 首拉照常发生且数据落地：停表 ≠ 不拉，终态冷开也要能读到已落盘的转录。
    expect(transcriptMock.calls).toBe(1);
    expect(container.textContent).toContain('BODY_0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 * 3);
    });
    await flush();
    expect(transcriptMock.calls, 'run 已终态必须停表（成员状态卡 running 也不续排）').toBe(1);
  });

  it('运行中开着大窗 → run 终态但成员卡 running：在飞一拍走完后收口', async () => {
    vi.useFakeTimers();
    const { container, root } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('in_progress', 'running')]} />,
    );
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(transcriptMock.calls).toBe(1); // 首拉完成，t=3s 的一拍已排上
    // run 收口（run-end 兜底）但 agent-end 丢失：成员仍停在 running。
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('completed', 'running'), turnEnd()]} />);
    });
    await flush();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 * 3);
    });
    await flush();
    // 在飞的一拍（t=3s）照常完成、随后停表：恰好 2 次，而不是每 3s 无上界地拉下去。
    expect(transcriptMock.calls, 'run 终态后在飞一拍收口，不得继续续排').toBe(2);
  });

  it('重启兜底 Workflow：卡面未知，大窗无运行徽标且首拉后停表', async () => {
    vi.useFakeTimers();
    const base = workflowCard('in_progress', 'running');
    if (base.kind !== 'tool_call') throw new Error('kind mismatch');
    const recovered = {
      ...base,
      content: { ...base.content, bgFallbackSettled: true },
    } as UnifiedMessage;
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), recovered]} />);
    expect(container.textContent).toContain('状态未知');
    expect(container.querySelector('.engine-orbit-ring')).toBeNull();
    expect(container.querySelector('.card-sweep')).toBeNull();
    expect(container.querySelector('svg[aria-label="loading"]')).toBeNull();
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(modal(container)!.textContent).not.toContain('运行中');
    expect(modal(container)!.textContent).toContain('状态未知');
    expect(transcriptMock.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000);
    });
    await flush();
    expect(transcriptMock.calls, '兜底 Workflow 不得继续轮询').toBe(1);
  });

  it('子路径 A：前台 turn 崩溃收口 → 卡 canceled + 成员卡 running：首拉后不续排', async () => {
    // 生产可达组合：server 在 turn 在飞时死亡 → turn.ended(aborted) 把卡收敛 canceled，
    // 但成员状态无 run-end sweep、保持 running —— 卡终态判据必须能独立停表。
    vi.useFakeTimers();
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('canceled', 'running')]} />,
    );
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(transcriptMock.calls).toBe(1);
    expect(container.textContent).toContain('BODY_0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000 * 3);
    });
    await flush();
    expect(transcriptMock.calls, '卡 canceled（终态）必须停表').toBe(1);
  });

  it('子路径 B：卡与成员都卡运行态 + 恒 unavailable（零推进）→ 阶梯退避后停表', async () => {
    // 生产可达组合：后台 run 期间 server 死亡 → 无 turn.ended（卡恒 in_progress）也无
    // run-end（成员恒 running），拉取恒 unavailable —— 终态判据永不满足，唯一的有界性
    // 兜底是零推进停表（阶梯 10s + 30s×8 = 250s，共 10 次零推进后停）。
    // 「能红」自检：把 pull 里的 stall 退避摘掉（退回恒 3s 续排），本例必红。
    vi.useFakeTimers();
    transcriptMock.unavailable = true;
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('in_progress', 'running')]} />,
    );
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(transcriptMock.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250_000);
    });
    await flush();
    expect(transcriptMock.calls).toBe(10);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600_000);
    });
    await flush();
    expect(transcriptMock.calls, '连续零推进必须停表，不得无上界续排').toBe(10);
  });

  it('对照：run 与成员都在跑 → 3s 照常续排（停表判据不得误伤正常轮询）', async () => {
    vi.useFakeTimers();
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), workflowCard('in_progress', 'running')]} />,
    );
    await act(async () => {
      execButton(container).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(transcriptMock.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await flush();
    expect(transcriptMock.calls, '运行中必须照常续排').toBe(2);
  });
});

describe('子代理执行过程大窗：后台子代理单独停止', () => {
  /** 可取消的 task 卡：后台 + 引擎侧 ids（批量派发一张卡多个 id）。 */
  function cancelableTask(status: 'in_progress' | 'completed', background = true): UnifiedMessage {
    return {
      kind: 'tool_call',
      id: 'm-task',
      turnId: 1,
      toolCallId: 'tc-task',
      toolKind: 'task',
      toolName: 'task',
      title: '审计代码',
      status,
      createdAt: 1000,
      content: {
        text: 'SUMMARY_TEXT',
        background,
        subagent: { agentType: 'reviewer', ids: ['A', 'B'] },
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: 'TASK_BODY', ts: 1 }] },
      },
    } as unknown as UnifiedMessage;
  }

  const openTaskModal = async (container: HTMLElement): Promise<void> => {
    const btn = [...container.querySelectorAll('[role="button"]')].find(
      (b) => b.getAttribute('aria-label') === '放大查看执行过程',
    );
    expect(btn, '找不到 TaskCard 的 ⤢').toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
  };
  const stopButton = (container: HTMLElement): HTMLButtonElement | undefined =>
    [...container.querySelectorAll('button')].find((b) =>
      (b.getAttribute('aria-label') ?? '').startsWith('停止'),
    ) as HTMLButtonElement | undefined;
  const cancelSpy = (): ReturnType<typeof vi.fn> =>
    (window as unknown as { cyberslots: { sessionCancelSubagents: ReturnType<typeof vi.fn> } }).cyberslots
      .sessionCancelSubagents;

  it('★ 后台运行中：显示「停止」，点击按卡上 ids 一次取消并进入停止中', async () => {
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), cancelableTask('in_progress')]} />,
    );
    await openTaskModal(container);
    const btn = stopButton(container);
    expect(btn, '后台运行卡没有停止按钮').toBeTruthy();

    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(cancelSpy()).toHaveBeenCalledWith('s1', ['A', 'B']);
    // 引擎终态帧未到之前保持「停止中…」（不乐观改卡状态，终态由引擎帧收）。
    expect(stopButton(container)?.getAttribute('aria-label')).toBe('停止中…');
  });

  it('前台运行中同样显示停止（OMP cancel_subagent 支持任意运行中成员，不停主回合）', async () => {
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), cancelableTask('in_progress', false)]} />,
    );
    await openTaskModal(container);
    const btn = stopButton(container);
    expect(btn, '前台运行卡没有停止按钮').toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(cancelSpy()).toHaveBeenCalledWith('s1', ['A', 'B']);
  });

  it('终态卡不显示停止（无可取消）', async () => {
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), cancelableTask('completed')]} />,
    );
    await openTaskModal(container);
    expect(stopButton(container)).toBeUndefined();
  });

  it('引擎回报 no-op（已结束）→ 提示「已结束」，不进入停止中', async () => {
    (cancelSpy() as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ cancelled: 0, noop: 2, failed: 0 });
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), cancelableTask('in_progress')]} />,
    );
    await openTaskModal(container);
    await act(async () => {
      stopButton(container)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(useToastStore.getState().active?.message).toBe('子代理已结束');
    expect(stopButton(container)?.getAttribute('aria-label')).toBe('停止');
  });

  it('重启兜底卡：大窗无运行徽标与停止按钮，冷开首拉后不续排', async () => {
    vi.useFakeTimers();
    const base = cancelableTask('in_progress');
    if (base.kind !== 'tool_call') throw new Error('kind mismatch');
    const recovered = {
      ...base,
      content: {
        ...base.content,
        bgFallbackSettled: true,
        subagent: { ...base.content?.subagent, transcriptIds: ['A'] },
      },
    } as UnifiedMessage;
    const { container } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), recovered]} />);
    await openTaskModal(container);
    expect(modal(container)!.textContent).not.toContain('运行中');
    expect(modal(container)!.textContent).toContain('状态未知');
    expect(stopButton(container)).toBeUndefined();
    expect(transcriptMock.calls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    await flush();
    expect(transcriptMock.calls, '兜底卡不得继续轮询').toBe(1);
  });

  it('部分失败 → toast 带失败计数（不静默）', async () => {
    (cancelSpy() as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ cancelled: 1, noop: 0, failed: 1 });
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), cancelableTask('in_progress')]} />,
    );
    await openTaskModal(container);
    await act(async () => {
      stopButton(container)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    expect(useToastStore.getState().active?.message).toContain('1 个子代理取消失败');
  });
});

/**
 * TaskCard 完整历史（2026-10-19 OMP 子代理体验修复）：
 *  · 卡上有 transcriptIds 时，大窗优先用按需读到的完整历史覆盖 live 2000 条窗口；
 *  · 完整历史不可用时回退 live，并显示降级提示（不能把仍在更新的内容换成空白）。
 */
describe('子代理执行过程大窗：TaskCard 完整历史', () => {
  function taskWithTranscript(liveText: string): UnifiedMessage {
    return {
      kind: 'tool_call',
      id: 'm-task',
      turnId: 1,
      toolCallId: 'tc-task',
      toolKind: 'task',
      toolName: 'task',
      title: '审计代码',
      status: 'in_progress',
      createdAt: 1000,
      content: {
        text: 'SUMMARY_TEXT',
        subagent: { transcriptIds: ['SubA'], ids: ['SubA'] },
        progress: { line: '', transcript: [{ seq: 1, kind: 'text', text: liveText, ts: 1 }] },
      },
    } as unknown as UnifiedMessage;
  }

  const transcriptSpy = (): ReturnType<typeof vi.fn> =>
    (window as unknown as { cyberslots: { sessionWorkflowTranscript: ReturnType<typeof vi.fn> } }).cyberslots
      .sessionWorkflowTranscript;

  async function openTaskModal(container: HTMLElement): Promise<void> {
    const btn = [...container.querySelectorAll('[role="button"]')].find(
      (b) => b.getAttribute('aria-label') === '放大查看执行过程',
    );
    expect(btn, '找不到 TaskCard 的 ⤢').toBeTruthy();
    await act(async () => {
      btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
  }

  it('完整历史非空时覆盖 live（2500 条仍能取到尾部最新条目）', async () => {
    const full = Array.from({ length: 2500 }, (_, i) => ({
      seq: i + 1,
      kind: 'text' as const,
      text: `FULL_${i}`,
      ts: i + 1,
    }));
    transcriptSpy().mockResolvedValueOnce({ entries: full, nextByte: 12345, source: 'file' });
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), taskWithTranscript('LIVE_ONLY')]} />,
    );
    await openTaskModal(container);
    expect(transcriptSpy()).toHaveBeenCalledWith('s1', 'm-task', 'SubA');
    expect(container.textContent).toContain('FULL_2499');
    expect(container.textContent).not.toContain('LIVE_ONLY');
  });

  it('完整历史不可用时回退 live 并提示降级', async () => {
    transcriptSpy().mockResolvedValueOnce({ entries: [], unavailable: true });
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), taskWithTranscript('LIVE_ONLY')]} />,
    );
    await openTaskModal(container);
    expect(container.textContent).toContain('LIVE_ONLY');
    expect(container.textContent).toContain('完整历史暂不可用');
  });

  it('后端返回 source=live-only（无独立完整历史通道）→ 展示 live、不弹降级提示且首探即停表', async () => {
    vi.useFakeTimers();
    transcriptSpy().mockResolvedValue({ entries: [], source: 'live-only' });
    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), taskWithTranscript('LIVE_ONLY')]} />,
    );
    await openTaskModal(container);
    expect(transcriptSpy()).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('LIVE_ONLY');
    expect(container.textContent).not.toContain('完整历史暂不可用');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await flush();
    expect(transcriptSpy(), 'live-only 引擎首探后不得继续退避轮询').toHaveBeenCalledTimes(1);
  });

  it('显式 summary 已被去重隐藏时，大窗不得穿透兜底展示 structured_output；无 summary 时正常兜底', async () => {
    const structuredEntries: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'text', text: 'FINAL_PROSE', ts: 1 },
      {
        seq: 2,
        kind: 'tool_call',
        toolCallId: 'so-ok',
        toolName: 'structured_output',
        text: 'structured_output',
        input: JSON.stringify({ summary: 'LEAKED_STRUCTURED' }),
        ok: true,
        output: 'Structured output recorded.',
        ts: 2,
      },
    ];
    const suppressedTask: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm-task-sup',
      turnId: 1,
      toolCallId: 'tc-task-sup',
      toolKind: 'task',
      toolName: 'task',
      title: '审计任务',
      status: 'completed',
      createdAt: 1000,
      content: {
        text: 'FINAL_PROSE',
        progress: { line: '', transcript: structuredEntries },
      },
    } as unknown as UnifiedMessage;

    const { container, root } = await mount(<MessageList sessionId="s1" messages={[user('u1', 1), suppressedTask]} />);
    await openTaskModal(container);
    expect(modal(container)!.textContent).not.toContain('LEAKED_STRUCTURED');

    const noSummaryTask: UnifiedMessage = {
      ...suppressedTask,
      content: {
        progress: { line: '', transcript: structuredEntries },
      },
    } as unknown as UnifiedMessage;
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), noSummaryTask]} />);
    });
    await flush();
    expect(modal(container)!.textContent).toContain('LEAKED_STRUCTURED');
  });
});
