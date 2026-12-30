/**
 * @vitest-environment jsdom
 *
 * 桌面 TaskCard 与 ExecTranscriptModalHost 对外置/延迟子代理转录（transcriptRef）的按需加载锚点：
 *  1. 折叠态不触发 sessionMessageTranscript，仍展示展开箭头与 ⤢ 放大入口；
 *  2. 点击展开按需拉取全文并渲染全部转录正文；拉取失败展示重试入口，点击重试可恢复；
 *  3. 打开 ⤢ 大窗（live-only / 无独立文件通道）按需通过 sessionMessageTranscript 呈现完整转录。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import { TaskCard } from './TaskCard';
import ExecTranscriptModalHost from './ExecTranscriptModalHost';
import { useExecTranscriptStore } from '../store/execTranscriptStore';
import { clearTaskCardExpansion } from '../store/taskCardExpansion';

const mockChat = vi.hoisted(() => ({
  sessions: [{ id: 's1', status: 'idle' as const }],
  sending: {},
  dispatching: {},
  settings: { language: 'zh' as const },
  undoing: {},
  ui: {},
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

vi.mock('../store/chatStore', () => {
  const useChatStore = (selector: (s: typeof mockChatState) => unknown): unknown => selector(mockChatState);
  useChatStore.getState = (): typeof mockChatState => mockChatState;
  return { useChatStore };
});

vi.mock('../store/raceStore', () => ({
  useRaceStore: (selector: (s: { races: Record<string, never>; raceRoleSessionIds: ReadonlySet<string> }) => unknown): unknown =>
    selector({ races: {}, raceRoleSessionIds: new Set() }),
}));

const roots: Root[] = [];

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
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

function deferredTaskMsg(id = 'msg-task-1'): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: `tc-${id}`,
    title: 'Explore codebase',
    toolKind: 'task',
    toolName: 'task',
    status: 'completed',
    content: {
      text: 'Summary line',
      progress: {
        line: 'done',
        transcriptRef: '0123456789abcdef0123456789abcdef.json',
        transcriptCount: 2,
      },
    },
    createdAt: 1,
  };
}

const SAMPLE_ENTRIES: SubagentTranscriptEntry[] = [
  { seq: 1, kind: 'text', text: 'DEFERRED_STEP_ONE', ts: 10 },
  { seq: 2, kind: 'text', text: 'DEFERRED_STEP_TWO', ts: 20 },
];

beforeEach(() => {

  // 全新安装默认语言已改为 en（df276b09e）；本文件锚定中文文案，显式切 zh。

  setI18nLang('zh');
  useExecTranscriptStore.setState({ target: null });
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
  delete (window as unknown as { cyberslots?: unknown }).cyberslots;
  vi.restoreAllMocks();
});

import { setI18nLang } from '../i18nLang';

describe('TaskCard & ExecTranscriptModalHost · 外置转录按需拉取', () => {
  it('折叠态零拉取且保留 ⤢ 入口；展开后按需加载全文，失败后可手动重试恢复', async () => {
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) throw new Error('disk busy');
      return SAMPLE_ENTRIES;
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchMock,
    };

    const msg = deferredTaskMsg();
    const host = mount(<TaskCard msg={msg} sessionId="s1" />);

    // 折叠态不得触发拉取，但必须保留 ⤢ 入口
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.querySelector('[role="button"]')).not.toBeNull();

    // 首次展开 → 拉取失败 → 显示重试按钮
    const headerBtn = host.querySelector('button')!;
    await act(async () => {
      headerBtn.click();
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('s1', 'msg-task-1');

    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('重试'));
    expect(retryBtn).toBeDefined();

    // 点重试 → 拉取成功并渲染完整转录正文
    await act(async () => {
      retryBtn!.click();
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('DEFERRED_STEP_ONE');
    expect(host.textContent).toContain('DEFERRED_STEP_TWO');
  });

  it('TaskCard: 加载与失败态保留 taskPrompt，加载期不闪现冗余摘要，失败态回退展示摘要；__inline__→hash 过渡不重拉，Wave 2 复醒立清旧态', async () => {
    let resolveFetch!: (v: SubagentTranscriptEntry[] | null) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<SubagentTranscriptEntry[] | null>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchMock,
    };

    const inlineDeferredMsg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...deferredTaskMsg('msg-prompt'),
      content: {
        taskPrompt: 'DISPATCH_BRIEF_TEXT',
        text: 'REDUNDANT_SUMMARY_TEXT',
        progress: {
          line: 'done',
          transcriptRef: '__inline__',
          transcriptCount: 2,
        },
      },
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<TaskCard msg={inlineDeferredMsg} sessionId="s1" />);
    });

    // 展开后处于 loading：taskPrompt 立即可见，不得提前闪现冗余 summary
    await act(async () => {
      host.querySelector('button')!.click();
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('DISPATCH_BRIEF_TEXT');
    expect(host.textContent).not.toContain('REDUNDANT_SUMMARY_TEXT');

    // 返回空数组 [] 视为失败（不把卡关掉），保留 taskPrompt 并兜底展示 summary 与重试按钮
    await act(async () => {
      resolveFetch([]);
    });
    await flush();
    expect(host.textContent).toContain('DISPATCH_BRIEF_TEXT');
    expect(host.textContent).toContain('REDUNDANT_SUMMARY_TEXT');
    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('重试'));
    expect(retryBtn).toBeDefined();

    // 重试成功加载全文
    fetchMock.mockResolvedValueOnce(SAMPLE_ENTRIES);
    await act(async () => {
      retryBtn!.click();
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('DEFERRED_STEP_ONE');

    // 后台一次性瘦身把 '__inline__' 换成真实 hash（同 identity）：不重拉、不闪烁
    const hashedMsg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...inlineDeferredMsg,
      content: {
        ...inlineDeferredMsg.content,
        progress: {
          line: 'done',
          transcriptRef: '0123456789abcdef0123456789abcdef.json',
          transcriptCount: 2,
        },
      },
    };
    act(() => {
      root.render(<TaskCard msg={hashedMsg} sessionId="s1" />);
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('DEFERRED_STEP_ONE');

    // Round-6 P1 回归：同 transcriptCount 的 '__inline__' 新对象引用（如 transcriptAppend 改写尾条目）必须重新拉取，不得复用旧缓存
    fetchMock.mockResolvedValueOnce([
      ...SAMPLE_ENTRIES.slice(0, 1),
      { seq: 2, kind: 'text', text: 'UPDATED_SAME_COUNT_STEP_TWO', ts: 25 },
    ]);
    const inlineUpdatedSameCount: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...inlineDeferredMsg,
      content: {
        ...inlineDeferredMsg.content,
        progress: {
          line: 'done-v2',
          transcriptRef: '__inline__',
          transcriptCount: 2,
        },
      },
    };
    act(() => {
      root.render(<TaskCard msg={inlineUpdatedSameCount} sessionId="s1" />);
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain('UPDATED_SAME_COUNT_STEP_TWO');

    // Wave 2 复醒带回内联 transcript：立即切换到最新内联转录
    const wave2Msg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...hashedMsg,
      status: 'in_progress',
      content: {
        ...hashedMsg.content,
        subagent: { wave: 2 },
        progress: {
          line: 'wave 2',
          transcript: [{ seq: 3, kind: 'text', text: 'WAVE_TWO_LIVE', ts: 30 }],
        },
      },
    };
    act(() => {
      root.render(<TaskCard msg={wave2Msg} sessionId="s1" />);
    });
    await flush();
    expect(host.textContent).toContain('WAVE_TWO_LIVE');
    expect(host.textContent).not.toContain('DEFERRED_STEP_ONE');
  });

  it('ExecTranscriptModalHost: 带 transcriptIds 的 live-only 卡等主通道落定后再回退侧车；主通道非空时零双拉；双通道失败显式提示', async () => {
    const fetchSidecar = vi.fn(async () => SAMPLE_ENTRIES);
    const fetchWorkflow = vi.fn(async () => ({ entries: [] as SubagentTranscriptEntry[], source: 'live-only' as const }));
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchSidecar,
      sessionWorkflowTranscript: fetchWorkflow,
      sessionCancelSubagents: vi.fn(async () => ({ cancelled: 0, noop: 0, failed: 0 })),
    };

    const msgWithAgent: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...deferredTaskMsg('msg-modal-1'),
      content: {
        ...deferredTaskMsg('msg-modal-1').content,
        subagent: { transcriptIds: ['agent-1'] },
      },
    };
    const msgFull: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...msgWithAgent,
      id: 'msg-modal-full',
      content: {
        ...msgWithAgent.content,
        subagent: { transcriptIds: ['agent-full'] },
      },
    };
    const msgBroken = deferredTaskMsg('msg-modal-broken');
    const allMsgs = [msgWithAgent, msgFull, msgBroken];

    useExecTranscriptStore.getState().open({
      sessionId: 's1',
      msgId: msgWithAgent.id,
      kind: 'task',
      agentId: 'agent-1',
      label: 'Explore codebase',
    });

    mount(<ExecTranscriptModalHost sessionId="s1" messages={allMsgs} />);
    await flush();

    expect(fetchWorkflow).toHaveBeenCalledTimes(1);
    expect(fetchSidecar).toHaveBeenCalledTimes(1);
    expect(fetchSidecar).toHaveBeenCalledWith('s1', 'msg-modal-1');
    expect(document.body.textContent).toContain('DEFERRED_STEP_ONE');
    expect(document.body.textContent).toContain('DEFERRED_STEP_TWO');

    // 主通道直接返回完整 entries 时：不得触发冗余的 sessionMessageTranscript IPC
    fetchSidecar.mockClear();
    fetchWorkflow.mockResolvedValueOnce({
      entries: [{ seq: 1, kind: 'text', text: 'WORKFLOW_FULL_HISTORY', ts: 1 }],
      source: 'file' as unknown as 'live-only',
    });
    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: msgFull.id,
        kind: 'task',
        agentId: 'agent-full',
        label: 'Full history',
      });
    });
    await flush();
    expect(fetchSidecar).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('WORKFLOW_FULL_HISTORY');

    // 无 transcriptIds 且侧车返回 null：必须显式展示不可用提示，不得静默空白
    fetchSidecar.mockResolvedValueOnce(null as unknown as SubagentTranscriptEntry[]);
    await act(async () => {
      useExecTranscriptStore.getState().open({
        sessionId: 's1',
        msgId: msgBroken.id,
        kind: 'task',
        label: 'Broken sidecar',
      });
    });
    await flush();
    expect(document.body.textContent).toContain('执行过程');
  });

  it('Round-7 P1：在途 __inline__ 修订 B 期间到达 hash C 时禁止误复用旧终态 A，且重拉期间保留旧条目防闪烁', async () => {
    let resolveB!: (v: SubagentTranscriptEntry[] | null) => void;
    let resolveC!: (v: SubagentTranscriptEntry[] | null) => void;
    const fetchMock = vi
      .fn<(sid: string, msgId: string) => Promise<SubagentTranscriptEntry[] | null>>()
      .mockResolvedValueOnce([{ seq: 1, kind: 'text', text: 'REV_A_ENTRIES', ts: 1 }])
      .mockImplementationOnce(
        () => new Promise<SubagentTranscriptEntry[] | null>((r) => { resolveB = r; }),
      )
      .mockImplementationOnce(
        () => new Promise<SubagentTranscriptEntry[] | null>((r) => { resolveC = r; }),
      );
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessageTranscript: fetchMock,
    };

    const msgA: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...deferredTaskMsg('msg-r7-handoff'),
      content: { progress: { line: 'done', transcriptRef: '__inline__', transcriptCount: 1 } },
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<TaskCard msg={msgA} sessionId="s1" />);
    });
    await act(async () => {
      host.querySelector('button')!.click();
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('REV_A_ENTRIES');

    // 修订 B（新引用、同 identity、仍为 __inline__）：发起重拉但先不返回；旧条目应保留避免闪烁
    const msgB: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...msgA,
      content: { progress: { line: 'done-b', transcriptRef: '__inline__', transcriptCount: 1 } },
    };
    act(() => {
      root.render(<TaskCard msg={msgB} sessionId="s1" />);
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('REV_A_ENTRIES');

    // B 尚未返回时 hash C 到达：A 的 loadedMetaRef 已失效，必须重新发起第 3 次拉取
    const msgC: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
      ...msgA,
      content: {
        progress: {
          line: 'done-c',
          transcriptRef: 'abcdef0123456789abcdef0123456789.json',
          transcriptCount: 1,
        },
      },
    };
    act(() => {
      root.render(<TaskCard msg={msgC} sessionId="s1" />);
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveB([{ seq: 1, kind: 'text', text: 'STALE_B_ENTRIES', ts: 2 }]);
      resolveC([{ seq: 1, kind: 'text', text: 'FINAL_C_ENTRIES', ts: 3 }]);
    });
    await flush();
    expect(host.textContent).toContain('FINAL_C_ENTRIES');
    expect(host.textContent).not.toContain('STALE_B_ENTRIES');
  });
});
