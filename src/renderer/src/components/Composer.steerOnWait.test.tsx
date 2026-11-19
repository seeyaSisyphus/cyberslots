// @vitest-environment jsdom
/**
 * 桌面 Composer「等待中 / 塔会话 → 立即注入当前回合」契约。
 *
 * 规则对齐上游 TUI（kimi-code `tui/kimi-tui.ts` 的 `canSteerQueueIntoRunningTurn`）：
 * `towerMode || isWaitForRunning()` 时，新输入 **steer 进当前回合**、立刻结束等待，
 * 而不是排队等到 WaitFor 超时（其单次上限 90s，见 agent-core-v2
 * `agent/tools/task/task-wait/task-wait.ts` 的 `WAIT_FOR_MAX_TIMEOUT_S`）。
 *
 * 此前 CyberSlots 一律排队（`Composer` 的 `if (inFlight) enqueue(...)`），等待期
 * 最长 90s 的输入延迟 +「发了却没反应」的错觉。信号取会话级投影（`bgPending.alive`
 * 来自 `background.status`、`tower` 来自 `tower.update`），不解析消息流里的等待卡。
 *
 * 反向约束（同样钉住）：
 *   · 无后台任务、非塔会话的在途回合仍走排队（行为不扩散）；
 *   · 只有「引擎确在跑」才注入 —— 投递在途（dispatching）/ 回退事务（undoing）
 *     没有可注入的回合，注入会被引擎拒或与在途投递抢跑。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
import { resetQueueDispatchForTest, useChatStore } from '../store/chatStore';
import { bindOutboxSnapshotListener } from '../store/outboxBridge';
import Composer from './Composer';

const SID = 's-steer-wait';
const TEXT = '先别等它了，改用方案 B';

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'kimi',
  title: SID,
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'kimi/k3',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  // kimi KAP 会话在 adapter 构建后必带能力快照（含 steer:true）；注入判据
  // 按能力面门控（契约 311），fixture 如实模拟。
  capabilities: { goal: true, steer: true, fork: true, compact: true },
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let steer: Mock;
let dbl: OutboxIpcTestDouble;

/** 真实入口：往 contenteditable 写入文本并派发 input（ChipInput.onInput → emit）。 */
function type(text: string): void {
  const el = container.querySelector<HTMLElement>('[data-composer-input]')!;
  act(() => {
    el.textContent = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** 发送钮（在途且有草稿时：排队/注入两种形态共用同一个按钮位）。 */
function sendBtn(label: string): HTMLButtonElement {
  const btn = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(btn, `找不到 aria-label=${label} 的发送钮`).not.toBeNull();
  return btn!;
}

function clickSend(label: string): void {
  act(() => {
    sendBtn(label).click();
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** 队列里本会话的排队项（undefined = 没入队）。 */
const queued = (): { text: string }[] => (useChatStore.getState().queues[SID] ?? []) as { text: string }[];

describe('Composer · 等待中/塔会话立即注入', () => {
  beforeEach(() => {
    resetQueueDispatchForTest();
    dbl = new OutboxIpcTestDouble({
      readSessionGate: (sessionId) => {
        const m = useChatStore.getState().sessions.find((s) => s.id === sessionId);
        return m ? { exists: true, status: m.status, archived: m.archived === true } : { exists: false };
      },
    });
    dbl.installOnWindow({
      sessionSteer: steer = vi.fn().mockResolvedValue(true),
      worktreeMergePrecheck: vi.fn().mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
      sessionChangesList: vi.fn().mockResolvedValue([]),
    });
    bindOutboxSnapshotListener(useChatStore.setState);

    vi.stubGlobal('electron', {
      ipcRenderer: { invoke: vi.fn().mockResolvedValue(null), on: vi.fn(), removeListener: vi.fn() },
    });

    useChatStore.setState({
      settings: { language: 'zh', browserUse: { enabled: false }, computerUse: false } as never,
      sessions: [session()],
      ui: {},
      queues: dbl.snapshot(),
      sending: {},
      dispatching: {},
      undoing: {},
      cancelling: {},
      drafts: {},
      draftAttachments: {},
      selections: {},
      efforts: {},
      activeSessionId: SID,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    document.body.innerHTML = '';
    dbl.dispose();
    resetQueueDispatchForTest();
    vi.clearAllMocks();
  });

  const mount = (): void => {
    act(() => {
      root.render(<Composer sessionId={SID} />);
    });
  };

  it('后台任务在跑（bgPending.alive=1）：发送走注入，不入队；按钮形态改为「注入当前回合」', async () => {
    useChatStore.setState({ ui: { [SID]: { modes: { planMode: false }, bgPending: { alive: 1, pending: 0 } } } as never });
    mount();
    type(TEXT);

    clickSend('注入当前回合');
    await flush();

    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0]![0]).toBe(SID);
    expect(steer.mock.calls[0]![1]).toBe(TEXT);
    expect(queued()).toHaveLength(0);
  });

  it('塔模式开启：发送同样走注入（上游对塔会话无条件注入）', async () => {
    useChatStore.setState({ ui: { [SID]: { modes: { planMode: false }, tower: true } } as never });
    mount();
    type(TEXT);

    clickSend('注入当前回合');
    await flush();

    expect(steer).toHaveBeenCalledTimes(1);
    expect(queued()).toHaveLength(0);
  });

  it('无后台任务、非塔会话的在途回合：仍走排队，按钮形态保持「加入等待队列」', async () => {
    mount();
    type(TEXT);

    clickSend('加入等待队列');
    await flush();

    expect(steer).not.toHaveBeenCalled();
    expect(queued()).toHaveLength(1);
    expect(queued()[0]!.text).toBe(TEXT);
  });

  it('投递在途（dispatching）叠加 running：不注入 —— 没有可注入的回合，仍走排队', async () => {
    // status 必须给 running：判据首个合取项就是「引擎确在跑」，用 idle 会让
    // 用例在实现完全忽略 dispatching 时照样绿（钉不住判据）。
    useChatStore.setState({
      sessions: [session({ status: 'running' })],
      dispatching: { [SID]: true },
      ui: { [SID]: { modes: { planMode: false }, bgPending: { alive: 1, pending: 0 } } } as never,
    });
    mount();
    type(TEXT);

    clickSend('加入等待队列');
    await flush();

    expect(steer).not.toHaveBeenCalled();
    expect(queued()).toHaveLength(1);
  });

  it('已有排队消息：不注入 —— steer 只送新输入会插队（提交顺序倒置），仍走排队', async () => {
    dbl.seed(SID, [{ id: 'q1', text: '先前排队的消息' }] as never);
    useChatStore.setState({
      sessions: [session()],
      ui: { [SID]: { modes: { planMode: false }, bgPending: { alive: 1, pending: 0 } } } as never,
      queues: dbl.snapshot(),
    });
    mount();
    type(TEXT);

    clickSend('加入等待队列');
    await flush();

    expect(steer).not.toHaveBeenCalled();
    expect(queued()).toHaveLength(2);
  });

  it('无原生 steer 能力（如 omp）：不注入，按钮保持排队形态（不谎报注入）', async () => {
    useChatStore.setState({
      sessions: [session({ capabilities: { goal: true, steer: false, fork: true, compact: true } })],
      ui: { [SID]: { modes: { planMode: false }, bgPending: { alive: 1, pending: 0 } } } as never,
    });
    mount();
    type(TEXT);

    clickSend('加入等待队列');
    await flush();

    expect(steer).not.toHaveBeenCalled();
    expect(queued()).toHaveLength(1);
  });
});
