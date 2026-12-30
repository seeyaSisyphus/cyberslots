/**
 * @vitest-environment jsdom
 *
 * 总控台实况卡（mission-card）subagent / 工作流明细统一走窗口级大窗回归锚点：
 *  1. TaskCard 在 mission-card 禁止原地展开（即便此前在 mission-zoom 已展开），仅渲染单枚 Maximize2，点击直开大窗；
 *  2. 涵盖 runEpoch 拆卡、legacyBatch 成员选择器、外置转录不预拉取及 mission-zoom ↔ main 展开态跨卸载保留；
 *  3. WorkflowCard 在 mission-card 收紧列表高度，成员行无折叠箭头/无嵌套按钮，点击直开大窗且不展开内联预览；
 *  4. ExecTranscriptModalHost（无 messages prop）支持 useLiveTailStore 回退、非权威增量不误关、权威水合删卡关窗、
 *     legacyBatch 选择器零预轮询及切换成员、旧卡 events/tail/summary 兜底渲染。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, StrictMode, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubagentTranscriptEntry, UnifiedMessage, WorkflowAgentTranscript } from '@shared/types';
import { setI18nLang } from '../../i18nLang';
import LayerRoot from '../../layers/LayerRoot';
import { LayerScopeProvider } from '../../layers/LayerScope';
import { invalidateLiveTail, useLiveTailStore } from '../../store/chatStoreLiveTail';
import { useExecTranscriptStore } from '../../store/execTranscriptStore';
import {
  clearTaskCardExpansion,
  getTaskCardOpen,
  setTaskCardOpen,
  subscribeTaskCardExpansion,
  taskCardKey,
} from '../../store/taskCardExpansion';
import { clearWorkflowCardState } from '@shared/workflowCardState';
import ExecTranscriptModalHost from '../ExecTranscriptModalHost';
import { TaskCard } from '../TaskCard';
import { WorkflowCard } from '../WorkflowCard';
import { ConversationColumnShell, ConversationSurfaceReset } from '../stream/ConversationColumnShell';

interface MockUiEntry {
  hydrated?: boolean;
  messages?: UnifiedMessage[];
}

const mockChat = vi.hoisted(() => ({
  sessions: [{ id: 's1', status: 'idle' as const }],
  sending: {} as Record<string, boolean>,
  dispatching: {} as Record<string, boolean>,
  settings: { language: 'zh' as const },
  undoing: {} as Record<string, boolean>,
  ui: {} as Record<string, MockUiEntry>,
  pinHistory: vi.fn(),
  unpinHistory: vi.fn(),
  hydrateSession: vi.fn(),
  listeners: new Set<() => void>(),
}));

// 未声明字段回落到稳定空对象：`useLayoutWake()` 等把 store 字段放进 effect 依赖，
// 每次读取新建 `{}` 会让依赖每帧都变 → setTick → 重渲染的死循环。
const EMPTY_STORE_SLICE: Record<string, unknown> = Object.freeze({});
const mockChatState = new Proxy(mockChat, {
  get(target, prop) {
    if (prop in target) return Reflect.get(target, prop);
    return EMPTY_STORE_SLICE;
  },
});

vi.mock('../../store/chatStore', async () => {
  const { useSyncExternalStore } = await import('react');
  const useChatStore = (selector: (s: typeof mockChatState) => unknown): unknown =>
    useSyncExternalStore(
      (listener) => {
        mockChat.listeners.add(listener);
        return () => {
          mockChat.listeners.delete(listener);
        };
      },
      () => selector(mockChatState),
    );
  useChatStore.getState = (): typeof mockChatState => mockChatState;
  return { useChatStore };
});

vi.mock('../../store/raceStore', () => ({
  useRaceStore: (selector: (s: { races: Record<string, never>; raceRoleSessionIds: ReadonlySet<string> }) => unknown): unknown =>
    selector({ races: {}, raceRoleSessionIds: new Set() }),
}));

const roots: Root[] = [];

function notifyChat(): void {
  for (const l of mockChat.listeners) l();
}

function mount(node: JSX.Element): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return host;
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function taskMsg(
  id: string,
  content: NonNullable<Extract<UnifiedMessage, { kind: 'tool_call' }>['content']>,
  extra?: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>>,
): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: `tc-${id}`,
    title: `Task ${id}`,
    toolKind: 'task',
    toolName: 'task',
    status: 'completed',
    content,
    createdAt: 1000,
    ...extra,
  };
}

function workflowMsg(id: string): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: `tc-${id}`,
    title: 'Workflow Run',
    toolKind: 'workflow',
    toolName: 'workflow',
    status: 'completed',
    content: {
      workflow: {
        name: 'Workflow Run',
        status: 'completed',
        agentsTotal: 2,
        agentsDone: 2,
        phases: [
          {
            title: 'Phase 1',
            agents: [
              {
                id: 'ag-with-preview',
                label: 'Agent Preview',
                state: 'done',
                promptPreview: 'PROMPT_SHOULD_NOT_EXPAND',
                resultPreview: 'RESULT_SHOULD_NOT_EXPAND',
              },
              {
                id: 'ag-no-preview',
                label: 'Agent Plain',
                state: 'done',
              },
            ],
          },
        ],
      },
    },
    createdAt: 1000,
  };
}

beforeEach(() => {
  setI18nLang('zh');
  mockChat.sessions = [{ id: 's1', status: 'idle' }];
  mockChat.ui = {};
  mockChat.pinHistory.mockClear();
  mockChat.unpinHistory.mockClear();
  mockChat.hydrateSession.mockClear();
  useLiveTailStore.setState({ entries: {}, turnLimits: {}, invalidationSeq: 0 });
  useExecTranscriptStore.setState({ target: null });
  clearTaskCardExpansion();
  clearWorkflowCardState();
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  useExecTranscriptStore.setState({ target: null });
  clearTaskCardExpansion();
  clearWorkflowCardState();
  delete (window as unknown as { cyberslots?: unknown }).cyberslots;
  vi.restoreAllMocks();
});

describe('mission-card subagent / workflow 弹窗分流与跨卸载态', () => {
  it('TaskCard 在 mission-card 禁止原地展开，支持 runEpoch 拆卡与外置转录零预拉取', async () => {
    const fetchTranscript = vi.fn(async (): Promise<SubagentTranscriptEntry[]> => []);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchTranscript,
    };

    // 模拟此前已在 mission-zoom 展开过同一张卡：回到 mission-card 仍必须保持折叠态。
    setTaskCardOpen(taskCardKey('s1', 'm-epoch'), true);

    const epochMsg = taskMsg('m-epoch', {
      taskPrompt: 'PROMPT_IN_EPOCH',
      subagent: { runEpoch: 2 },
      progress: {
        line: 'done',
        transcriptRef: 'deadbeef.json',
        transcriptCount: 1,
      },
    });

    const host = mount(
      <ConversationColumnShell surface="mission-card">
        <TaskCard msg={epochMsg} sessionId="s1" />
      </ConversationColumnShell>,
    );

    const card = host.querySelector<HTMLElement>('[data-task-card-mode="modal"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).not.toContain('PROMPT_IN_EPOCH');
    expect(card.querySelectorAll('svg.lucide-chevron-right, svg.lucide-chevron-down').length).toBe(0);
    expect(card.querySelectorAll('svg.lucide-maximize2, svg.lucide-maximize-2').length).toBe(1);
    expect(fetchTranscript).not.toHaveBeenCalled();

    const headerBtn = card.querySelector('button')!;
    expect(headerBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(headerBtn.getAttribute('aria-label')).toContain('Task m-epoch');
    expect(headerBtn.getAttribute('aria-label')).toContain('放大');
    await act(async () => {
      headerBtn.click();
    });

    expect(useExecTranscriptStore.getState().target).toEqual({
      sessionId: 's1',
      msgId: 'm-epoch',
      kind: 'task',
      label: 'Task m-epoch',
    });
    expect(fetchTranscript).not.toHaveBeenCalled();
  });

  it('Live 卡 TaskCard 点开子代理大窗时使用与放大 Live 卡相同的毛玻璃遮罩', async () => {
    const msg = taskMsg('m-window-backdrop', {
      taskPrompt: 'WINDOW_BACKDROP_PROMPT',
      progress: {
        line: 'done',
        transcript: [{ seq: 1, kind: 'text', text: 'WINDOW_BACKDROP_STEP', ts: 1 }],
      },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [msg] } };

    const host = mount(
      <LayerScopeProvider scope="window">
        <LayerRoot scope="window" />
        <ConversationColumnShell surface="mission-card">
          <TaskCard msg={msg} sessionId="s1" />
        </ConversationColumnShell>
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </LayerScopeProvider>,
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-task-card-mode="modal"] button')!.click();
    });
    await flush();

    const surface = document.body.querySelector<HTMLElement>('[data-layer-source="subagent.transcript"]');
    expect(surface).not.toBeNull();
    expect(surface?.dataset.layerScope).toBe('window');
    expect(surface?.className).toContain('modal-backdrop');
    expect(surface?.className).not.toContain('bg-transparent');
  });

  it('TaskCard 在 mission-zoom 展开后卸载，重挂到 main 仍保留展开态，收起后清除', async () => {
    const msg = taskMsg('m-persist', {
      taskPrompt: 'PERSISTED_TASK_PROMPT',
      progress: {
        line: 'done',
        transcript: [{ seq: 1, kind: 'text', text: 'STEP_BODY', ts: 1 }],
      },
    });

    const zoomHost = mount(
      <ConversationColumnShell surface="mission-zoom">
        <TaskCard msg={msg} sessionId="s1" />
      </ConversationColumnShell>,
    );

    const zoomBtn = zoomHost.querySelector('button')!;
    await act(async () => {
      zoomBtn.click();
    });
    expect(zoomHost.textContent).toContain('PERSISTED_TASK_PROMPT');

    // 卸载 Quick Zoom 实例后，在 main 中重新挂载同一张卡
    const zoomRoot = roots.pop()!;
    act(() => {
      zoomRoot.unmount();
    });
    zoomHost.remove();

    const mainHost = mount(
      <ConversationColumnShell surface="main">
        <TaskCard msg={msg} sessionId="s1" />
      </ConversationColumnShell>,
    );
    expect(mainHost.textContent).toContain('PERSISTED_TASK_PROMPT');

    // 收起后再重挂，恢复折叠态
    await act(async () => {
      mainHost.querySelector('button')!.click();
    });
    const mainRoot = roots.pop()!;
    act(() => {
      mainRoot.unmount();
    });
    mainHost.remove();

    const mainHost2 = mount(
      <ConversationColumnShell surface="main">
        <TaskCard msg={msg} sessionId="s1" />
      </ConversationColumnShell>,
    );
    expect(mainHost2.textContent).not.toContain('PERSISTED_TASK_PROMPT');
  });

  it('WorkflowCard 在 mission-card 收紧列表高度，所有成员行无预览展开且点击直开大窗', async () => {
    const host = mount(
      <ConversationColumnShell surface="mission-card">
        <WorkflowCard msg={workflowMsg('wf-1')} sessionId="s1" />
      </ConversationColumnShell>,
    );

    expect(host.querySelector('.max-h-\\[200px\\]')).not.toBeNull();
    const agentButtons = Array.from(host.querySelectorAll('button')).filter(
      (b) => b.textContent?.includes('Agent Preview') || b.textContent?.includes('Agent Plain'),
    );
    expect(agentButtons).toHaveLength(2);
    for (const btn of agentButtons) {
      expect(btn.getAttribute('aria-expanded')).toBeNull();
      expect(btn.getAttribute('aria-haspopup')).toBe('dialog');
      expect(btn.getAttribute('aria-label')).toContain(btn.textContent?.includes('Agent Preview') ? 'Agent Preview' : 'Agent Plain');
      expect(btn.getAttribute('aria-label')).toContain('查看执行过程');
      expect(btn.querySelectorAll('svg.lucide-chevron-right').length).toBe(0);
      expect(btn.querySelectorAll('svg.lucide-maximize2, svg.lucide-maximize-2').length).toBe(1);
    }

    await act(async () => {
      agentButtons[0]!.click();
    });
    expect(host.textContent).not.toContain('PROMPT_SHOULD_NOT_EXPAND');
    expect(useExecTranscriptStore.getState().target).toEqual({
      sessionId: 's1',
      msgId: 'wf-1',
      kind: 'workflow',
      agentId: 'ag-with-preview',
      label: 'Agent Preview',
    });

    await act(async () => {
      agentButtons[1]!.click();
    });
    expect(useExecTranscriptStore.getState().target?.agentId).toBe('ag-no-preview');
  });

  it('ExecTranscriptModalHost 支持 liveTailStore 回退、局部增量不误关与权威水合删卡关窗', async () => {
    const tailMsg = taskMsg('m-tail', {
      taskPrompt: 'TAIL_PROMPT_OK',
      progress: {
        line: 'done',
        transcript: [{ seq: 1, kind: 'text', text: 'TAIL_STEP_OK', ts: 1 }],
      },
    });
    // ui.messages 仅含一条无关局部增量，权威消息在 liveTailStore
    mockChat.ui = {
      s1: {
        hydrated: false,
        messages: [{ kind: 'user', id: 'u-partial', turnId: 2, text: 'hi', createdAt: 2 }],
      },
    };
    useLiveTailStore.setState({
      entries: {
        s1: {
          messages: [tailMsg],
          maxTurns: 2,
          omittedTurns: 0,
          hasEarlier: false,
          updatedAt: 1000,
          bytes: 128,
          loading: false,
        },
      },
    });

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-tail',
      kind: 'task',
      label: 'Tail Task',
    });

    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();

    expect(document.body.textContent).toContain('TAIL_PROMPT_OK');
    expect(document.body.textContent).toContain('TAIL_STEP_OK');
    expect(useExecTranscriptStore.getState().target).not.toBeNull();

    // 模拟权威水合完成且消息列表已不包含 m-tail（如被回退/删除）→ 自动关窗
    await act(async () => {
      mockChat.ui = {
        s1: {
          hydrated: true,
          messages: [{ kind: 'user', id: 'u-only', turnId: 1, text: 'only', createdAt: 1 }],
        },
      };
      notifyChat();
    });
    await flush();
    expect(useExecTranscriptStore.getState().target).toBeNull();
  });

  it('ExecTranscriptModalHost: legacyBatch 选择器模式零预轮询，点击成员无缝切至该成员转录', async () => {
    const workflowTranscriptSpy = vi.fn(
      async (_sid: string, _mid: string, agentId: string): Promise<WorkflowAgentTranscript> => ({
        entries: [{ seq: 1, kind: 'text', text: `MEMBER_BODY_${agentId}`, ts: 10 }],
      }),
    );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionWorkflowTranscript: workflowTranscriptSpy,
    };

    const batchMsg = taskMsg('m-batch', {
      subagent: { transcriptIds: ['mem-1', 'mem-2'] },
      text: 'LAST_WRITER_SHOULD_NOT_BLEED',
    });
    mockChat.ui = { s1: { hydrated: true, messages: [batchMsg] } };

    // mission-card 下点 legacyBatch 卡头 → agentId 缺省进入成员选择模式
    const host = mount(
      <>
        <LayerRoot scope="window" />
        <ConversationColumnShell surface="mission-card">
          <TaskCard msg={batchMsg} sessionId="s1" />
        </ConversationColumnShell>
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-task-card-mode="modal"] button')!.click();
    });
    await flush();

    expect(useExecTranscriptStore.getState().target?.agentId).toBeUndefined();
    expect(workflowTranscriptSpy).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('mem-1');
    expect(document.body.textContent).toContain('mem-2');
    expect(document.body.textContent).not.toContain('LAST_WRITER_SHOULD_NOT_BLEED');

    // 点击 mem-2 的放大入口 → 切换目标而不关窗，按 mem-2 拉取转录
    const memBtns = Array.from(document.body.querySelectorAll<HTMLElement>('[role="button"][aria-label="放大查看执行过程"]'));
    expect(memBtns).toHaveLength(2);
    await act(async () => {
      memBtns[1]!.click();
    });
    await flush();

    expect(useExecTranscriptStore.getState().target?.agentId).toBe('mem-2');
    expect(useExecTranscriptStore.getState().target?.batchMember).toBe(true);
    expect(workflowTranscriptSpy).toHaveBeenCalledWith('s1', 'm-batch', 'mem-2');
    expect(document.body.textContent).toContain('MEMBER_BODY_mem-2');
  });

  it('ExecTranscriptModalHost: 无转录旧卡经 bodyOverride 完整展示 events / tail / summary / stats', async () => {
    const legacyMsg = taskMsg('m-legacy', {
      text: 'LEGACY_SUMMARY_TEXT',
      subagent: { stats: { totalTokens: 1200, totalDurationMs: 4000, totalToolUseCount: 3 } },
      progress: {
        line: 'done',
        events: [{ kind: 'tool_call', title: 'read_file', detail: 'README.md', ts: 1000 }],
        tail: ['LEGACY_TAIL_LINE'],
      },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [legacyMsg] } };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-legacy',
      kind: 'task',
      label: 'Legacy Task',
    });

    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();

    const text = document.body.textContent ?? '';
    expect(text).toContain('1.2k tok');
    expect(text).toContain('4s');
    expect(text).toContain('3 tools');
    expect(text).toContain('read_file');
    expect(text).toContain('README.md');
    expect(text).toContain('LEGACY_TAIL_LINE');
    expect(text).toContain('LEGACY_SUMMARY_TEXT');
  });

  it('StrictMode + 常驻挂载宿主：空目标零转录 IPC，点开目标不会自关，且 MissionControl 保持常驻接线', async () => {
    const fetchMessageTranscript = vi.fn(async (): Promise<SubagentTranscriptEntry[]> => []);
    const fetchWorkflowTranscript = vi.fn(async (): Promise<WorkflowAgentTranscript> => ({ entries: [] }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchMessageTranscript,
      sessionWorkflowTranscript: fetchWorkflowTranscript,
    };
    const msg = taskMsg('m-strict', {
      taskPrompt: 'STRICT_MODE_BODY',
      progress: {
        line: 'done',
        transcript: [{ seq: 1, kind: 'text', text: 'STRICT_STEP', ts: 1 }],
      },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [msg] } };

    function Harness(): JSX.Element {
      const targetSid = useSyncExternalStore(
        useExecTranscriptStore.subscribe,
        () => useExecTranscriptStore.getState().target?.sessionId ?? '',
      );
      return (
        <StrictMode>
          <LayerRoot scope="window" />
          <ExecTranscriptModalHost sessionId={targetSid} fallbackScope="window" />
        </StrictMode>
      );
    }

    mount(<Harness />);
    await flush();
    expect(fetchMessageTranscript).not.toHaveBeenCalled();
    expect(fetchWorkflowTranscript).not.toHaveBeenCalled();

    // 接线回归锚点：防止 MissionControl 退回条件挂载 `{execTargetSessionId && <ExecTranscriptModalHost .../>}`
    const mcSource = readFileSync(resolve(__dirname, 'MissionControl.tsx'), 'utf8');
    expect(mcSource).not.toMatch(/execTargetSessionId\s*&&\s*<ExecTranscriptModalHost\b/);
    expect(mcSource).toMatch(/<ExecTranscriptModalHost[\s\S]{0,120}sessionId=\{execTargetSessionId\s*\?\?\s*''\}/);

    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: 'm-strict',
        kind: 'task',
        label: 'Strict Task',
      });
    });
    await flush();

    expect(useExecTranscriptStore.getState().target?.msgId).toBe('m-strict');
    expect(document.body.textContent).toContain('STRICT_MODE_BODY');
    expect(document.body.textContent).toContain('STRICT_STEP');
  });

  it('非权威尾段 invalidateLiveTail 清空条目时不关窗，且未水合优先读尾段真源', async () => {
    const staleUiMsg = taskMsg('m-prio', {
      taskPrompt: 'STALE_UI_PROMPT',
      progress: { line: 'old', transcript: [{ seq: 1, kind: 'text', text: 'STALE_UI_STEP', ts: 1 }] },
    });
    const freshTailMsg = taskMsg('m-prio', {
      taskPrompt: 'FRESH_TAIL_PROMPT',
      progress: { line: 'new', transcript: [{ seq: 1, kind: 'text', text: 'FRESH_TAIL_STEP', ts: 2 }] },
    });
    mockChat.ui = { s1: { hydrated: false, messages: [staleUiMsg] } };
    useLiveTailStore.setState({
      entries: {
        s1: {
          messages: [freshTailMsg],
          maxTurns: 2,
          omittedTurns: 0,
          hasEarlier: false,
          updatedAt: 2000,
          bytes: 128,
          loading: false,
        },
      },
    });

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-prio',
      kind: 'task',
      label: 'Tail Priority',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();
    expect(document.body.textContent).toContain('FRESH_TAIL_STEP');
    expect(document.body.textContent).not.toContain('STALE_UI_STEP');

    // 清空尾段并同步清掉 ui，模拟非权威态瞬时缺失 → 大窗仍保持打开并保留同目标快照
    await act(async () => {
      mockChat.ui = { s1: { hydrated: false, messages: [] } };
      notifyChat();
      invalidateLiveTail('s1');
    });
    await flush();

    expect(useExecTranscriptStore.getState().target?.msgId).toBe('m-prio');
    expect(document.body.textContent).toContain('FRESH_TAIL_STEP');
    const layer = document.body.querySelector<HTMLElement>('[data-layer-source="subagent.transcript"]');
    expect(layer).not.toBeNull();
    expect(layer?.className).not.toContain('overlay-fade-out');
  });

  it('ExecTranscriptModalHost: deferred 失败时保留旧卡兜底内容并支持重试恢复', async () => {
    let calls = 0;
    const fetchSidecar = vi.fn(async (): Promise<SubagentTranscriptEntry[]> => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return [{ seq: 1, kind: 'text', text: 'RETRY_RECOVERED_STEP', ts: 10 }];
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchSidecar,
    };

    const msg = taskMsg('m-retry', {
      text: 'FALLBACK_SUMMARY',
      progress: {
        line: 'done',
        transcriptRef: 'abc123.json',
        transcriptCount: 1,
        tail: ['FALLBACK_TAIL_LINE'],
      },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [msg] } };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-retry',
      kind: 'task',
      label: 'Retry Task',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();

    expect(fetchSidecar).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('FALLBACK_TAIL_LINE');
    expect(document.body.textContent).toContain('FALLBACK_SUMMARY');

    const retryBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retryBtn).toBeTruthy();
    await act(async () => {
      retryBtn!.click();
    });
    await flush();

    expect(fetchSidecar).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('RETRY_RECOVERED_STEP');
  });

  it('ExecTranscriptModalHost: 有 agentId 无 transcriptRef 在首轮 poll 未落定前显示加载提示', async () => {
    const pendingPoll = new Promise<WorkflowAgentTranscript>(() => {});
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionWorkflowTranscript: vi.fn(() => pendingPoll),
    };
    const msg = taskMsg('m-first-frame', {
      subagent: { transcriptIds: ['ag-pending'] },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [msg] } };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-first-frame',
      kind: 'task',
      agentId: 'ag-pending',
      label: 'Pending Poll',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();

    expect(document.body.textContent).toContain('加载');
  });

  it('taskCardExpansion LRU 淘汰通知旧订阅者；ConversationSurfaceReset 按禁用内联处理', () => {
    const oldestKey = taskCardKey('s-lru', 'm-0');
    const listener = vi.fn();
    const unsub = subscribeTaskCardExpansion(oldestKey, listener);
    setTaskCardOpen(oldestKey, true);
    // 清除首次写入自身的通知，严格验证第 501 条插入触发的淘汰通知恰好一次。
    listener.mockClear();
    for (let i = 1; i <= 500; i += 1) {
      setTaskCardOpen(taskCardKey('s-lru', `m-${i}`), true);
    }
    expect(getTaskCardOpen(oldestKey)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    unsub();

    const msg = taskMsg('m-portal', {
      taskPrompt: 'PORTAL_HIDDEN_PROMPT',
      progress: { line: 'done', transcript: [{ seq: 1, kind: 'text', text: 'STEP', ts: 1 }] },
    });
    const host = mount(
      <ConversationColumnShell surface="main">
        <ConversationSurfaceReset>
          <TaskCard msg={msg} sessionId="s1" />
        </ConversationSurfaceReset>
      </ConversationColumnShell>,
    );
    expect(host.querySelector('[data-task-card-mode="modal"]')).not.toBeNull();
  });

  it('WorkflowCard 在 mission-card 展开失败原因与说明揭示条均收紧为 max-h-[120px]', async () => {
    const msg = workflowMsg('wf-bounds');
    msg.status = 'failed';
    msg.content!.workflow!.status = 'failed';
    msg.content!.workflow!.error = 'FAILURE_DETAIL_LINE';
    msg.content!.workflow!.description = 'WORKFLOW_DESC_DETAIL';

    const host = mount(
      <ConversationColumnShell surface="mission-card">
        <WorkflowCard msg={msg} sessionId="s1" />
      </ConversationColumnShell>,
    );

    const expandReasonBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-controls')?.startsWith(':'),
    );
    expect(expandReasonBtn).toBeTruthy();
    const descBtn = host.querySelector<HTMLButtonElement>('button[aria-controls="wf-desc-wf-bounds"]');
    expect(descBtn).toBeTruthy();

    await act(async () => {
      expandReasonBtn!.click();
      descBtn!.click();
    });

    const reasonBody = host.querySelector('[data-workflow-failure-body="1"]');
    const descBody = host.querySelector('#wf-desc-wf-bounds');
    expect(reasonBody?.className).toContain('max-h-[120px]');
    expect(descBody?.className).toContain('max-h-[120px]');
  });

  it('ExecTranscriptModalHost: 无外部 messages 打开时提升全量水合并 pin，尾段被轮数裁切后仍持续更新', async () => {
    const oldMsg = taskMsg('m-tail-slice', {
      taskPrompt: 'LIVE_SLICE_PROMPT',
      progress: { line: 'running', transcript: [{ seq: 1, kind: 'text', text: 'OLD_BEFORE_SLICE', ts: 1 }] },
    }, { status: 'in_progress' });
    const updatedMsg = taskMsg('m-tail-slice', {
      taskPrompt: 'LIVE_SLICE_PROMPT',
      progress: { line: 'done', transcript: [{ seq: 1, kind: 'text', text: 'UPDATED_AFTER_SLICE', ts: 2 }] },
    }, { status: 'completed' });
    const newerTurnMsg = taskMsg('m-newer', { taskPrompt: 'NEWER_TURN' });

    mockChat.ui = { s1: { hydrated: false, messages: [] } };
    useLiveTailStore.setState({
      entries: {
        s1: {
          messages: [oldMsg],
          maxTurns: 2,
          omittedTurns: 0,
          hasEarlier: false,
          updatedAt: 1000,
          bytes: 64,
          loading: false,
        },
      },
    });

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-tail-slice',
      kind: 'task',
      label: 'Live Slice',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();

    expect(mockChat.pinHistory).toHaveBeenCalledWith('s1');
    expect(mockChat.hydrateSession).toHaveBeenCalledWith('s1');
    expect(document.body.textContent).toContain('OLD_BEFORE_SLICE');

    // 模拟全量水合完成且尾段已被后续回合裁掉旧卡 m-tail-slice
    await act(async () => {
      useLiveTailStore.setState({
        entries: {
          s1: {
            messages: [newerTurnMsg],
            maxTurns: 2,
            omittedTurns: 1,
            hasEarlier: true,
            updatedAt: 2000,
            bytes: 64,
            loading: false,
          },
        },
      });
      mockChat.ui = { s1: { hydrated: true, messages: [updatedMsg, newerTurnMsg] } };
      notifyChat();
    });
    await flush();

    expect(useExecTranscriptStore.getState().target?.msgId).toBe('m-tail-slice');
    expect(document.body.textContent).toContain('UPDATED_AFTER_SLICE');
    expect(document.body.textContent).not.toContain('OLD_BEFORE_SLICE');

    await act(async () => {
      useExecTranscriptStore.getState().close();
    });
    await flush();
    expect(mockChat.unpinHistory).toHaveBeenCalledWith('s1');
  });

  it('ExecTranscriptModalHost: 权威消息变为空数组 [] 时触发 gone 并关窗', async () => {
    const msg = taskMsg('m-empty-gone', {
      taskPrompt: 'GONE_SOON_PROMPT',
      progress: { line: 'done', transcript: [{ seq: 1, kind: 'text', text: 'GONE_SOON_STEP', ts: 1 }] },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [msg] } };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-empty-gone',
      kind: 'task',
      label: 'Empty Gone',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();
    expect(document.body.textContent).toContain('GONE_SOON_STEP');

    await act(async () => {
      mockChat.ui = { s1: { hydrated: true, messages: [] } };
      notifyChat();
    });
    await flush();
    expect(useExecTranscriptStore.getState().target).toBeNull();
  });

  it('ExecTranscriptModalHost: 跨会话同 msgId+agentId 切换时，旧宿主 cleanup 不误关新目标', async () => {
    const msgA = taskMsg('m-same', {
      taskPrompt: 'PROMPT_A',
      progress: { line: 'done', transcript: [{ seq: 1, kind: 'text', text: 'STEP_A', ts: 1 }] },
    });
    const msgB = taskMsg('m-same', {
      taskPrompt: 'PROMPT_B',
      progress: { line: 'done', transcript: [{ seq: 1, kind: 'text', text: 'STEP_B', ts: 2 }] },
    });
    mockChat.sessions = [{ id: 's1', status: 'idle' }, { id: 's2', status: 'idle' }];
    mockChat.ui = {
      s1: { hydrated: true, messages: [msgA] },
      s2: { hydrated: true, messages: [msgB] },
    };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-same',
      kind: 'task',
      agentId: 'ag-same',
      label: 'Target A',
    });
    mount(<ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />);
    const rootA = roots.pop()!;
    await flush();

    // 切到会话 s2 上相同 msgId+agentId 的目标，再卸载 s1 宿主
    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's2',
        msgId: 'm-same',
        kind: 'task',
        agentId: 'ag-same',
        label: 'Target B',
      });
    });
    await flush();
    act(() => {
      rootA.unmount();
    });

    expect(useExecTranscriptStore.getState().target).toEqual({
      sessionId: 's2',
      msgId: 'm-same',
      kind: 'task',
      agentId: 'ag-same',
      label: 'Target B',
    });
  });

  it('ExecTranscriptModalHost: 从已加载 A 切到未加载 B 后立即关闭 B，离场帧不闪回 A', async () => {
    const msgA = taskMsg('m-a', {
      taskPrompt: 'PROMPT_A',
      progress: { line: 'done', transcript: [{ seq: 1, kind: 'text', text: 'A_LOADED_STEP', ts: 1 }] },
    });
    mockChat.ui = { s1: { hydrated: false, messages: [msgA] } };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-a',
      kind: 'task',
      label: 'Target A',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();
    expect(document.body.textContent).toContain('A_LOADED_STEP');

    // 切到尚未加载出的目标 B（非权威态下显示 B 的 loading 占位）
    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: 'm-b',
        kind: 'task',
        label: 'Target B',
      });
    });
    await flush();
    expect(document.body.textContent).toContain('Target B');
    expect(document.body.textContent).not.toContain('A_LOADED_STEP');

    // 立即关闭 B：离场动画帧必须保留 B 的占位，不能闪回 A
    await act(async () => {
      useExecTranscriptStore.getState().close();
    });
    expect(document.body.textContent).toContain('Target B');
    expect(document.body.textContent).not.toContain('A_LOADED_STEP');
  });

  it('ExecTranscriptModalHost: 带 taskPrompt 的转录分支 deferred 失败也支持就地重试', async () => {
    let calls = 0;
    const fetchSidecar = vi.fn(async (): Promise<SubagentTranscriptEntry[]> => {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return [{ seq: 1, kind: 'text', text: 'PROMPT_RETRY_RECOVERED', ts: 10 }];
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchSidecar,
    };

    const msg = taskMsg('m-retry-prompt', {
      taskPrompt: 'KEEP_TASK_PROMPT_VISIBLE',
      progress: {
        line: 'done',
        transcriptRef: 'prompt-ref.json',
        transcriptCount: 1,
      },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [msg] } };

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: 'm-retry-prompt',
      kind: 'task',
      label: 'Retry With Prompt',
    });
    mount(
      <>
        <LayerRoot scope="window" />
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    await flush();

    expect(fetchSidecar).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('KEEP_TASK_PROMPT_VISIBLE');
    const retryBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn!.click();
    });
    await flush();
    expect(fetchSidecar).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('PROMPT_RETRY_RECOVERED');
  });

  it('TaskCard ↔ ExecTranscriptModalHost 共享子代理展开现场，且 legacyBatch 成员隔离并在瞬时 msg 缺失/离场期保键不重挂', async () => {
    const entriesA: SubagentTranscriptEntry[] = [
      { seq: 1, kind: 'tool_call', toolCallId: 'a1', toolKind: 'read', toolName: 'read', text: 'shared-card-a1.ts', ts: 1 },
      { seq: 2, kind: 'tool_result', toolCallId: 'a1', ok: true, output: 'ok', ts: 2 },
      { seq: 3, kind: 'tool_call', toolCallId: 'a2', toolKind: 'read', toolName: 'read', text: 'shared-card-a2.ts', ts: 3 },
      { seq: 4, kind: 'tool_result', toolCallId: 'a2', ok: true, output: 'ok', ts: 4 },
      { seq: 5, kind: 'text', text: '单卡完成', ts: 5 },
    ];
    const singleMsg = taskMsg('m-shared-exp', {
      subagent: { transcriptIds: ['t-single'] },
      progress: { line: 'done', transcript: entriesA },
    });
    mockChat.ui = { s1: { hydrated: true, messages: [singleMsg] } };

    // 1) 在 TaskCard 卡内展开 Worked for 与 Read 2 files
    const cardHost = mount(
      <>
        <LayerRoot scope="window" />
        <ConversationColumnShell surface="main">
          <TaskCard msg={singleMsg} sessionId="s1" />
        </ConversationColumnShell>
        <ExecTranscriptModalHost sessionId="s1" fallbackScope="window" />
      </>,
    );
    const clickIn = (el: HTMLElement, text: string): void => {
      const btn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
      if (!btn) throw new Error(`button not found: ${text}`);
      act(() => {
        btn.click();
      });
    };
    // 展开卡头
    clickIn(cardHost, 'Task m-shared-exp');
    clickIn(cardHost, 'Worked');
    clickIn(cardHost, 'Read 2 files');
    expect(cardHost.textContent).toContain('shared-card-a1.ts');

    // 打开同张单成员卡的大窗（真实 TaskCard 带单条 transcriptId 会传 agentId）：
    // 仍必须与卡内共享同一作用域 msgId，直接处于展开态
    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: 'm-shared-exp',
        kind: 'task',
        agentId: 't-single',
        label: 'Shared Modal',
      });
    });
    await flush();
    const modalDialog = document.body.querySelector<HTMLElement>('.max-w-4xl');
    expect(modalDialog).toBeTruthy();
    expect(cardHost.contains(modalDialog)).toBe(false);
    expect(modalDialog!.textContent).toContain('Shared Modal');
    expect(modalDialog!.textContent).toContain('shared-card-a1.ts');
    await act(async () => {
      useExecTranscriptStore.getState().close();
    });

    // 2) legacyBatch 多成员大窗：成员间严格隔离，且总控台非权威态瞬时 msg 缺失（回退 matchedSnapshot）不丢 :agentId
    const batchMsg = taskMsg('m-batch-exp', {
      subagent: { transcriptIds: ['mem-1', 'mem-2'] },
    });
    const fetchTx = vi.fn(async (_sid: string, _mid: string, agentId: string): Promise<WorkflowAgentTranscript> => ({
      entries: [
        { seq: 1, kind: 'tool_call', toolCallId: `${agentId}-1`, toolKind: 'read', toolName: 'read', text: `${agentId}-file-1.ts`, ts: 1 },
        { seq: 2, kind: 'tool_result', toolCallId: `${agentId}-1`, ok: true, output: 'ok', ts: 2 },
        { seq: 3, kind: 'tool_call', toolCallId: `${agentId}-2`, toolKind: 'read', toolName: 'read', text: `${agentId}-file-2.ts`, ts: 3 },
        { seq: 4, kind: 'tool_result', toolCallId: `${agentId}-2`, ok: true, output: 'ok', ts: 4 },
        { seq: 5, kind: 'text', text: `${agentId} summary`, ts: 5 },
      ],
    }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionWorkflowTranscript: fetchTx,
    };
    // 首帧 msg 尚未水合时以 batchMember=true 打开 mem-1 大窗，随后 msg 水合到达：
    // 作用域键首帧即为 `${msgId}:mem-1` 不丢 `:agentId`，水合后 SubagentTranscriptBody 复用同一 DOM 节点不重挂
    mockChat.ui = { s1: { hydrated: false, messages: [] } };
    notifyChat();

    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: 'm-batch-exp',
        kind: 'task',
        agentId: 'mem-1',
        batchMember: true,
        label: 'Batch mem-1',
      });
    });
    await flush();
    const paneBefore = document.body.querySelector<HTMLElement>('.max-w-4xl .min-h-0.flex-1 > div');
    expect(paneBefore).toBeTruthy();
    mockChat.ui = { s1: { hydrated: false, messages: [batchMsg] } };
    await act(async () => {
      notifyChat();
    });
    await flush();
    const paneAfter = document.body.querySelector<HTMLElement>('.max-w-4xl .min-h-0.flex-1 > div');
    expect(paneAfter).toBe(paneBefore);
    expect(document.body.textContent).toContain('mem-1 summary');
    // 在大窗内展开 mem-1 的 Worked for 与工具组
    const modalRoot = document.body.querySelector<HTMLElement>('.max-w-4xl')!;
    clickIn(modalRoot, 'Worked');
    clickIn(modalRoot, 'Read 2 files');
    expect(modalRoot.textContent).toContain('mem-1-file-1.ts');

    // 模拟非权威态尾段 invalidate 导致的瞬时 msg 缺失：matchedSnapshot 必须保住 :mem-1 作用域，不闪折
    mockChat.ui = { s1: { hydrated: false, messages: [] } };
    await act(async () => {
      notifyChat();
    });
    await flush();
    expect(document.body.querySelector<HTMLElement>('.max-w-4xl')?.textContent).toContain('mem-1-file-1.ts');

    // 恢复 msg 并切换到 mem-2：mem-2 必须保持默认折叠，不被 mem-1 串态
    mockChat.ui = { s1: { hydrated: false, messages: [batchMsg] } };
    await act(async () => {
      notifyChat();
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: 'm-batch-exp',
        kind: 'task',
        agentId: 'mem-2',
        batchMember: true,
        label: 'Batch mem-2',
      });
    });
    await flush();
    const modalMem2 = document.body.querySelector<HTMLElement>('.max-w-4xl')!;
    expect(modalMem2.textContent).toContain('mem-2 summary');
    expect(modalMem2.textContent).not.toContain('mem-2-file-1.ts');

    // 先在 mem-2 内展开 Worked for 与工具组，再关闭大窗：离场帧必须保住展开态明细不闪折
    clickIn(modalMem2, 'Worked');
    clickIn(modalMem2, 'Read 2 files');
    expect(modalMem2.textContent).toContain('mem-2-file-1.ts');
    await act(async () => {
      useExecTranscriptStore.getState().close();
    });
    expect(document.body.querySelector<HTMLElement>('.max-w-4xl')?.textContent).toContain('mem-2-file-1.ts');
  });
});
