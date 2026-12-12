/**
 * @vitest-environment jsdom
 *
 * BackgroundRailPill 规格单测（移动端输入框上方「后台任务」行条）：
 * 1. 无任务（原生台账与消息派生皆空）→ 不渲染；
 * 2. 原生台账优先：`tasks` 非空时不再展示消息派生的后台卡；
 * 3. 统一任务字段：标题 / 进度 / 事件数 / 耗时 / kind / status 双处（行条 + 展开区）一致；
 * 4. 终态任务保留窗口：窗口内可见，超时后随 rails 容器一起退场；
 * 5. 左滑隐藏记录任务集合签名，任务变化（状态跃迁）后自动重新出现；
 * 6. 撤销隐藏清签名；
 * 7. 定位只认 link.messageId（摊平后的 `messageId`），无锚点只展开详情。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import BackgroundRailPill, {
  BACKGROUND_RAIL_TERMINAL_GRACE_MS,
  backgroundRailItemSignature,
  buildBackgroundRailItems,
  createBackgroundRailClock,
  hasVisibleBackgroundRail,
  useBackgroundRailVisible,
  visibleBackgroundRailItems,
} from './BackgroundRailPill';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { resetMobileInteractionStateForTest } from '../store/interactionStateStore';
import type { RemoteBackgroundTask, RemoteMessage } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;

const NOW = 1_700_000_000_000;

function makeTask(over: Partial<RemoteBackgroundTask> = {}): RemoteBackgroundTask {
  return {
    id: 'task-1',
    kind: 'shell',
    status: 'running',
    title: 'npm run build',
    startedAt: NOW - 5000,
    updatedAt: NOW - 1000,
    cancellable: true,
    tracking: 'live',
    ...over,
  };
}

/** 消息派生回落样本：Monitor 工具卡（仍在进行）。 */
function makeMonitorMsg(id: string, title = 'watch server'): RemoteMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    title,
    toolKind: 'monitor',
    toolName: 'Monitor',
    status: 'in_progress',
    createdAt: NOW - 3000,
    monitor: { kind: 'ws', target: 'ws://127.0.0.1:9', timeoutMs: 0, eventCount: 4, lastEvent: 'tick' },
  } as unknown as RemoteMessage;
}

function render(props: React.ComponentProps<typeof BackgroundRailPill>): void {
  act(() => {
    root.render(React.createElement(BackgroundRailPill, props));
  });
}

/** 左滑贯穿（dx <= -110）松手直接触发隐藏，走 SwipeRail 的真实手势链路。 */
function swipeDismiss(): void {
  const track = host.querySelector('.swipe-track') as HTMLElement;
  act(() => {
    track.dispatchEvent(
      new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 200, clientY: 10 }] as never }),
    );
    track.dispatchEvent(
      new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 40, clientY: 10 }] as never }),
    );
    track.dispatchEvent(
      new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 40, clientY: 10 }] as never }),
    );
  });
}

function toggleExpand(): void {
  // 行条主体带 aria-expanded；SwipeRail 底层的「隐藏」按钮没有（且 DOM 序更前）。
  const row = host.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
  expect(row).not.toBeNull();
  act(() => {
    row!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('BackgroundRailPill 移动端后台任务行条', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    localStorage.clear();
    resetMobileInteractionStateForTest();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ backgroundRailDismissed: {} });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('无任务（原生台账与消息派生皆空）→ 不渲染', () => {
    render({ sessionId: 's1', messages: [] });
    expect(host.innerHTML).toBe('');
  });

  it('★ 只有 bg 计数、无任务级明细 → 出 counts 行条（与输入框「后台任务运行中」同源）', () => {
    render({ sessionId: 's1', messages: [], bg: { alive: 2, pending: 1 } });

    expect(host.textContent).toContain('后台任务');
    expect(host.textContent).toContain('运行中');
    expect(host.textContent).toContain('(3)');
    // 无明细 → 不可展开（不渲染 aria-expanded 行按钮）
    expect(host.querySelector('button[aria-expanded]')).toBeNull();
  });

  it('计数归零 → counts 行条消失（不得残留幽灵行条）', () => {
    render({ sessionId: 's1', messages: [], bg: { alive: 0, pending: 0 } });
    expect(host.innerHTML).toBe('');
  });

  it('★ 台账存在但通用条目为空（全被专属 rail 过滤）→ 不出 counts 死行条（dsh workflow 实证）', () => {
    // dsh 在跑 workflow：主进程台账里有这条 run（kind workflow），远端投影按专属
    // rail 去重后是空数组 —— 权威空 ≠ 无台账，不得再出一行点不开的「运行中」。
    render({ sessionId: 's1', messages: [], tasks: [], bg: { alive: 1, pending: 0 } });
    expect(host.innerHTML).toBe('');
    expect(
      hasVisibleBackgroundRail({ tasks: [], messages: [], bg: { alive: 1, pending: 0 }, dismissed: undefined, now: NOW }),
    ).toBe(false);
  });

  it('★ hasVisibleBackgroundRail 与行条同源：counts-only 可见、计数归零不可见、隐藏后按签名判定', () => {
    const base = { tasks: undefined, messages: [] as unknown[], now: NOW };
    expect(hasVisibleBackgroundRail({ ...base, bg: { alive: 1, pending: 0 }, dismissed: undefined })).toBe(true);
    expect(hasVisibleBackgroundRail({ ...base, bg: { alive: 0, pending: 0 }, dismissed: undefined })).toBe(false);
    expect(
      hasVisibleBackgroundRail({ ...base, bg: { alive: 1, pending: 0 }, dismissed: 'bgPending:1:0' }),
    ).toBe(false);
    // 计数变化即视为「任务有变化」→ 已隐藏的行条重新出现
    expect(
      hasVisibleBackgroundRail({ ...base, bg: { alive: 2, pending: 0 }, dismissed: 'bgPending:1:0' }),
    ).toBe(true);
  });

  it('★ 原生台账优先：有 tasks 时不再展示消息派生的后台卡', () => {
    render({ sessionId: 's1', messages: [makeMonitorMsg('msg-1')], tasks: [makeTask()] });
    expect(host.textContent).toContain('npm run build');
    expect(host.textContent).not.toContain('watch server');
  });

  it('★ 统一任务字段：行条展示标题/事件数/耗时，原地展开面板展示进度正文', () => {
    render({
      sessionId: 's1',
      tasks: [makeTask({ eventCount: 3, elapsedMs: 5000, progressText: 'compiling...' })],
    });

    expect(host.textContent).toContain('后台任务');
    expect(host.textContent).toContain('npm run build');
    expect(host.textContent).toContain('3 事件');
    expect(host.textContent).toContain('5s');

    toggleExpand();
    const headerRow = host.querySelector('button[aria-expanded]') as HTMLElement;
    expect(headerRow.textContent).toContain('后台任务');
    expect(headerRow.textContent).not.toContain('npm run build');
    expect(headerRow.textContent).not.toContain('3 事件');
    expect(headerRow.textContent).not.toContain('5s');

    const collapsible = host.querySelector('.collapsible') as HTMLElement;
    expect(collapsible).not.toBeNull();
    expect(collapsible.classList.contains('open')).toBe(true);
    expect(collapsible.textContent).toContain('npm run build');
    expect(collapsible.textContent).toContain('compiling...');
    expect(collapsible.textContent).toContain('3 事件');
    expect(collapsible.textContent).toContain('5s');
  });

  it('★ 子代理行不展示实时执行过程（thinking / tool:xxx），其他任务行照旧展示进度', () => {
    render({
      sessionId: 's1',
      tasks: [
        makeTask({ id: 'sa', kind: 'subagent', title: 'Kimi Reviewer', progressText: 'tool:Grep' }),
        makeTask({ id: 'cmd', kind: 'shell', title: 'npm run build', progressText: 'compiling...' }),
      ],
    });

    toggleExpand();
    const collapsible = host.querySelector('.collapsible') as HTMLElement;
    expect(collapsible.textContent).toContain('Kimi Reviewer');
    expect(collapsible.textContent).not.toContain('tool:Grep');
    expect(collapsible.textContent).toContain('compiling...');
  });

  it('★ 点击行条切换原地折叠展开状态与 aria-expanded，展开态主行隐藏单任务标题与耗时、收起后恢复', () => {
    render({
      sessionId: 's1',
      tasks: [
        makeTask({ id: 't1', title: 'task 1', eventCount: 2, elapsedMs: 3000 }),
        makeTask({ id: 't2', title: 'task 2', eventCount: 4, elapsedMs: 8000 }),
      ],
    });

    const row = host.querySelector('button[aria-expanded]') as HTMLButtonElement;
    const collapsible = host.querySelector('.collapsible') as HTMLElement;
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(collapsible.classList.contains('open')).toBe(false);
    expect(row.textContent).toContain('(2)');
    expect(row.textContent).toContain('task 2');
    expect(row.textContent).toContain('4 事件');
    expect(row.textContent).toContain('8s');

    // 展开
    toggleExpand();
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(collapsible.classList.contains('open')).toBe(true);
    expect(row.textContent).toContain('后台任务');
    expect(row.textContent).toContain('(2)');
    expect(row.textContent).not.toContain('task 1');
    expect(row.textContent).not.toContain('task 2');
    expect(row.textContent).not.toContain('4 事件');
    expect(row.textContent).not.toContain('8s');
    expect(collapsible.textContent).toContain('task 1');
    expect(collapsible.textContent).toContain('task 2');

    // 收起
    toggleExpand();
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(collapsible.classList.contains('open')).toBe(false);
    expect(row.textContent).toContain('task 2');
    expect(row.textContent).toContain('4 事件');
    expect(row.textContent).toContain('8s');
  });

  it('无原生台账时回落消息派生（Monitor 卡）', () => {
    render({ sessionId: 's1', messages: [makeMonitorMsg('msg-1')] });
    expect(host.textContent).toContain('watch server');
    expect(host.textContent).toContain('4 事件');
  });

  it('★ 终态任务只在保留窗口内可见，超时后退场', () => {
    render({
      sessionId: 's1',
      tasks: [makeTask({ status: 'completed', updatedAt: NOW - 1000, settledAgoMs: 1000 })],
    });
    expect(host.textContent).toContain('npm run build');

    act(() => {
      vi.advanceTimersByTime(BACKGROUND_RAIL_TERMINAL_GRACE_MS);
    });
    expect(host.innerHTML).toBe('');
  });

  it('终态任务已超出保留窗口 → 初始即不渲染', () => {
    render({
      sessionId: 's1',
      tasks: [
        makeTask({
          status: 'failed',
          updatedAt: NOW - BACKGROUND_RAIL_TERMINAL_GRACE_MS - 1,
          settledAgoMs: BACKGROUND_RAIL_TERMINAL_GRACE_MS + 1,
        }),
      ],
    });
    expect(host.innerHTML).toBe('');
  });

  it('★ 左滑隐藏记录签名；任务状态跃迁（签名变化）后自动重新出现', () => {
    render({ sessionId: 's1', tasks: [makeTask()] });
    expect(host.textContent).toContain('npm run build');

    swipeDismiss();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(host.innerHTML).toBe('');
    const recorded = useRemoteStore.getState().backgroundRailDismissed['s1'];
    expect(recorded).toBe(backgroundRailItemSignature(buildBackgroundRailItems([makeTask()], [], NOW)));

    // 同一签名：保持隐藏。
    render({ sessionId: 's1', tasks: [makeTask()] });
    expect(host.innerHTML).toBe('');

    // 状态跃迁 → 签名变化 → 重新出现。
    render({ sessionId: 's1', tasks: [makeTask({ status: 'waiting' })] });
    expect(host.textContent).toContain('npm run build');
  });

  it('撤销隐藏：清空签名后立即恢复显示', () => {
    const sig = backgroundRailItemSignature(buildBackgroundRailItems([makeTask()], [], NOW));
    useRemoteStore.setState({ backgroundRailDismissed: { s1: sig } });
    render({ sessionId: 's1', tasks: [makeTask()] });
    expect(host.innerHTML).toBe('');

    act(() => {
      useRemoteStore.getState().dismissBackgroundRail('s1', '');
    });
    expect(host.textContent).toContain('npm run build');
    expect(useRemoteStore.getState().backgroundRailDismissed['s1']).toBeUndefined();
  });

  it('★ 原地展开定位只认 link.messageId：有锚点跳转，无锚点不跳转，定位不改写展开偏好', () => {
    const onLocate = vi.fn();
    render({
      sessionId: 's1',
      tasks: [
        makeTask({ id: 'linked', title: 'linked-task', messageId: 'msg-1' }),
        makeTask({ id: 'plain', title: 'plain-task', progressText: 'step 1/2' }),
      ],
      onLocate,
    });

    toggleExpand();
    const collapsible = host.querySelector('.collapsible') as HTMLElement;
    expect(collapsible).not.toBeNull();
    expect(collapsible.classList.contains('open')).toBe(true);

    const plainBtn = Array.from(collapsible.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('plain-task'),
    ) as HTMLButtonElement;
    act(() => {
      plainBtn.click();
    });
    expect(onLocate).not.toHaveBeenCalled();
    expect(collapsible.textContent).toContain('step 1/2');

    const linkedBtn = Array.from(collapsible.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('linked-task'),
    ) as HTMLButtonElement;
    act(() => {
      linkedBtn.click();
    });
    expect(onLocate).toHaveBeenCalledWith('msg-1');
    // 定位是跳转动作，不得顺手把用户偏好写成收起。
    expect(collapsible.classList.contains('open')).toBe(true);
  });

  it('★ 仅有待回传 askReturnCount 且无后台任务时：显示摘要 + 回传按钮、不可展开，签名含 |ask:N', async () => {
    const onDispatch = vi.fn().mockResolvedValue(true);
    render({
      sessionId: 's1',
      tasks: [],
      messages: [],
      askReturnCount: 2,
      onDispatchAskReturn: onDispatch,
    });

    expect(host.textContent).toContain('子代理已完成（2），等待回传');
    const btn = host.querySelector<HTMLButtonElement>('[data-xagent-return-btn]');
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain('回传结果 (2)');
    expect(host.querySelector('button[aria-expanded]')).toBeNull();

    expect(
      hasVisibleBackgroundRail({
        tasks: [],
        messages: [],
        bg: undefined,
        dismissed: undefined,
        askReturnCount: 2,
        now: NOW,
      }),
    ).toBe(true);
    // 左滑隐藏：签名变化（askCount 从 2 涨到 3）后重新弹出。
    expect(
      hasVisibleBackgroundRail({
        tasks: [],
        messages: [],
        bg: undefined,
        dismissed: 'xagent|ask:2',
        askReturnCount: 2,
        now: NOW,
      }),
    ).toBe(false);
    expect(
      hasVisibleBackgroundRail({
        tasks: [],
        messages: [],
        bg: undefined,
        dismissed: 'xagent|ask:2',
        askReturnCount: 3,
        now: NOW,
      }),
    ).toBe(true);

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });
    expect(onDispatch).toHaveBeenCalledTimes(1);
  });

  it('★ 同时存在后台任务与待回传：点回传不误触展开，回传失败弹失败 toast', async () => {
    const showToast = vi.fn();
    useRemoteStore.setState({ showToast } as never);
    const onDispatch = vi.fn().mockResolvedValue(false);

    render({
      sessionId: 's1',
      tasks: [makeTask({ id: 'xagent:t1', kind: 'subagent', owner: 'host', title: 'claude · review' })],
      askReturnCount: 1,
      onDispatchAskReturn: onDispatch,
    });

    const row = host.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(row).not.toBeNull();
    const btn = host.querySelector<HTMLButtonElement>('[data-xagent-return-btn]')!;
    expect(btn.closest('button[aria-expanded]')).toBeNull();

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(showToast).toHaveBeenCalledWith('回传结果失败，请重试');

    // 有待回传动作按钮（RailRow bare 模式）时展开：主行保留标题与回传按钮，隐藏单任务标题
    toggleExpand();
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(row.textContent).toContain('后台任务');
    expect(row.textContent).not.toContain('claude · review');
    expect(host.querySelector('[data-xagent-return-btn]')?.textContent).toContain('回传结果 (1)');
  });

  it('★ subagent 展开行不渲染中止钮，并展示失败任务 error 摘要', () => {
    render({
      sessionId: 's1',
      tasks: [
        makeTask({
          id: 'xagent:task-run-1',
          kind: 'subagent',
          owner: 'host',
          cancellable: true,
          status: 'running',
          title: 'claude: inspect logs',
        }),
        makeTask({
          id: 'xagent:task-err-2',
          kind: 'subagent',
          owner: 'host',
          cancellable: false,
          status: 'failed',
          title: 'kimi: analyze trace',
          error: 'child crashed with exit 1',
          settledAgoMs: 500,
        }),
        makeTask({
          id: 'native-engine-3',
          kind: 'subagent',
          owner: 'engine',
          cancellable: true,
          status: 'running',
          title: 'engine owned subagent',
        }),
      ],
    });

    toggleExpand();
    expect(host.querySelector('[data-xagent-cancel]')).toBeNull();
    expect(host.textContent).toContain('claude: inspect logs');
    expect(host.textContent).toContain('child crashed with exit 1');
  });

  it('★ 展开列表滚动容器使用 no-scrollbar 且尾部槽位与主行等宽（事件/耗时垂直对齐，契约 49）', () => {
    render({
      sessionId: 's1',
      tasks: [
        makeTask({ id: 't1', title: 'plain', eventCount: 3, elapsedMs: 5000 }),
        makeTask({ id: 't2', title: 'linked', messageId: 'msg-2', eventCount: 2, elapsedMs: 5000 }),
        makeTask({
          id: 'xagent:t3',
          owner: 'host',
          cancellable: true,
          title: 'host-owned',
          eventCount: 4,
          elapsedMs: 5000,
        }),
      ],
    });

    toggleExpand();
    const listBox = host.querySelector('.collapsible .overflow-y-auto') as HTMLElement | null;
    expect(listBox).not.toBeNull();
    expect(listBox!.className).toContain('no-scrollbar');
    expect(listBox!.className).not.toContain('scroll-quiet');

    // 无锚点 / 有锚点跳转 / host-owned 任务的尾部均保持 h-5 w-5 槽位，与主行 RailChevron 同宽
    const itemRows = Array.from(listBox!.children) as HTMLElement[];
    expect(itemRows).toHaveLength(3);
    for (const row of itemRows) {
      const trailingSlot = row.querySelector('.h-5.w-5:last-child, button.h-5.w-5');
      expect(trailingSlot).not.toBeNull();
    }
  });

  it('useBackgroundRailVisible 与 hasVisibleBackgroundRail 同步终态 5s 退场与 askReturnCount', () => {
    let latest = false;
    function Probe({ ask }: { ask: number }): null {
      latest = useBackgroundRailVisible({
        tasks: [makeTask({ status: 'completed', updatedAt: NOW - 1000, settledAgoMs: 1000 })],
        messages: [],
        bg: undefined,
        dismissed: undefined,
        askReturnCount: ask,
      });
      return null;
    }

    act(() => {
      root.render(React.createElement(Probe, { ask: 0 }));
    });
    expect(latest).toBe(true);

    // 终态满 5s（> BACKGROUND_RAIL_TERMINAL_GRACE_MS）：定时器重算后自动退场。
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_RAIL_TERMINAL_GRACE_MS);
    });
    expect(latest).toBe(false);

    // askReturnCount 变为 1 → 即使终态已过窗口，行条依然可见。
    act(() => {
      root.render(React.createElement(Probe, { ask: 1 }));
    });
    expect(latest).toBe(true);
  });

  it('★ 仅有宿主 XAgent 任务（hasEngineLedger=false）时仍合并消息派生的引擎后台卡，且不重复派生 xagent 卡', () => {
    const xagentMsg = {
      kind: 'tool_call',
      id: 'msg-xa-1',
      turnId: 1,
      toolName: 'xagent',
      toolKind: 'task',
      title: 'duplicate xagent',
      status: 'in_progress',
      background: true,
      createdAt: NOW - 4000,
    } as unknown as RemoteMessage;
    const nativeXAgent = makeTask({
      id: 'xagent:xa-1',
      kind: 'subagent',
      owner: 'host',
      title: 'Kimi · reviewer',
    });

    const items = buildBackgroundRailItems([nativeXAgent], [xagentMsg, makeMonitorMsg('msg-mon-1')], NOW, undefined, false);
    expect(items.map((i) => i.key)).toEqual(['native:xagent:xa-1', 'derived:msg-mon-1']);

    render({
      sessionId: 's1',
      tasks: [nativeXAgent],
      hasEngineLedger: false,
      messages: [xagentMsg, makeMonitorMsg('msg-mon-1')],
      bg: { alive: 1, pending: 0 },
    });
    toggleExpand();
    expect(host.textContent).toContain('Kimi · reviewer');
    expect(host.textContent).toContain('watch server');
    expect(host.textContent).not.toContain('duplicate xagent');
  });

  it('★ 原生台账任务仅带 toolCallId（缺 messageId）时从 messages 反查锚点并支持点击跳转', () => {
    const onLocate = vi.fn();
    const subMsg = {
      kind: 'tool_call',
      id: 'msg-sub-77',
      turnId: 1,
      toolCallId: 'call-sub-77',
      toolName: 'invoke_subagent',
      toolKind: 'task',
      title: 'Final Auditor',
      status: 'in_progress',
      background: true,
      createdAt: NOW - 2000,
    } as unknown as RemoteMessage;
    render({
      sessionId: 's1',
      tasks: [makeTask({ id: 'subagent:call-sub-77', kind: 'subagent', title: 'Final Auditor', toolCallId: 'call-sub-77' })],
      messages: [subMsg],
      onLocate,
    });

    toggleExpand();
    const collapsible = host.querySelector('.collapsible') as HTMLElement;
    const btn = Array.from(collapsible.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Final Auditor'),
    ) as HTMLButtonElement;
    act(() => {
      btn.click();
    });
    expect(onLocate).toHaveBeenCalledWith('msg-sub-77');
  });
});

describe('buildBackgroundRailItems / 签名', () => {
  it('原生任务归一：kind/status/title/progress/eventCount/elapsedMs 全量映射', () => {
    const [item] = buildBackgroundRailItems(
      [makeTask({ kind: 'subagent', status: 'waiting', progressText: '2/5', eventCount: 7, elapsedMs: 9000 })],
      [],
      NOW,
    );
    expect(item).toMatchObject({
      key: 'native:task-1',
      kind: 'subagent',
      status: 'waiting',
      title: 'npm run build',
      progressText: '2/5',
      eventCount: 7,
      elapsedMs: 9000,
    });
  });

  it('签名只含身份/类型/状态：进度与耗时变化不改签名，且与顺序无关', () => {
    const a = buildBackgroundRailItems(
      [makeTask({ id: 'a', progressText: '1/3', elapsedMs: 1000 }), makeTask({ id: 'b', status: 'waiting' })],
      [],
      NOW,
    );
    const b = buildBackgroundRailItems(
      [makeTask({ id: 'b', status: 'waiting', progressText: '9/9', elapsedMs: 9999 }), makeTask({ id: 'a' })],
      [],
      NOW,
    );
    expect(backgroundRailItemSignature(a)).toBe('native:a:shell:running|native:b:shell:waiting');
    expect(backgroundRailItemSignature(a)).toBe(backgroundRailItemSignature(b));
  });

  it('原生台账排除有专属 rail 的 workflow，普通后台任务仍保留', () => {
    const items = buildBackgroundRailItems(
      [
        makeTask({ id: 'workflow', kind: 'workflow', title: 'Workflow' }),
        makeTask({ id: 'ordinary', kind: 'subagent', title: '普通子代理' }),
      ],
      [],
      NOW,
    );
    expect(items.map((item) => item.key)).toEqual(['native:ordinary']);
  });

  it('★ 原生台账为空数组 = 权威「没有任务」：不回落消息派生（防已 lost 任务复活）', () => {
    const items = buildBackgroundRailItems([], [makeMonitorMsg('msg-1')], NOW);
    expect(items).toEqual([]);
  });

  it('原生台账缺省（undefined）= 无台账引擎 → 回落消息派生', () => {
    const items = buildBackgroundRailItems(undefined, [makeMonitorMsg('msg-1')], NOW);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: 'derived:msg-1', kind: 'monitor', status: 'in_progress' });
  });

  it('★ 可见性过滤只裁终态保留窗：全量列表（签名口径）不随退场变化', () => {
    const settled = makeTask({ id: 'done', status: 'completed', updatedAt: NOW - 1000, settledAgoMs: 1000 });
    const running = makeTask({ id: 'live' });
    const all = buildBackgroundRailItems([settled, running], [], NOW);
    // 全量保留（签名稳定）；可见列表只留活跃 + 窗口内终态。
    expect(all.map((i) => i.key)).toEqual(['native:done', 'native:live']);
    expect(visibleBackgroundRailItems(all, NOW).map((i) => i.key)).toEqual(['native:done', 'native:live']);
    expect(visibleBackgroundRailItems(all, NOW + BACKGROUND_RAIL_TERMINAL_GRACE_MS + 1).map((i) => i.key)).toEqual([
      'native:live',
    ]);
    // 退场前后签名一致 —— 退场不得触发「有变化再出现」。
    const allLater = buildBackgroundRailItems([settled, running], [], NOW + BACKGROUND_RAIL_TERMINAL_GRACE_MS + 1);
    expect(backgroundRailItemSignature(all)).toBe(backgroundRailItemSignature(allLater));
  });

  it('★ 终态任务退场（保留窗结束 / 主进程剪枝）不改变签名，已隐藏行条不无端复现', () => {
    const settled = makeTask({ id: 'done', status: 'completed', settledAgoMs: 0 });
    const running = makeTask({ id: 'live' });
    const withTerminal = buildBackgroundRailItems([settled, running], [], NOW);
    const afterExit = buildBackgroundRailItems([running], [], NOW + BACKGROUND_RAIL_TERMINAL_GRACE_MS + 1);
    expect(backgroundRailItemSignature(withTerminal)).toBe(backgroundRailItemSignature(afterExit));
    expect(backgroundRailItemSignature(withTerminal)).toBe('native:live:shell:running');
  });

  it('★ 收帧锚点外推：不拿本地时钟减远端 startedAt（时钟偏差不出现负数/跳变）', () => {
    const clock = createBackgroundRailClock();
    // 远端时钟比本地快 5 分钟：startedAt 在未来，裸减会得到负数。
    const task = makeTask({ startedAt: NOW + 300_000, updatedAt: NOW + 300_000, elapsedMs: 2000 });
    const [first] = buildBackgroundRailItems([task], [], NOW, clock);
    expect(first!.elapsedMs).toBe(2000);
    const [later] = buildBackgroundRailItems([task], [], NOW + 3000, clock);
    expect(later!.elapsedMs).toBe(5000); // 锚点外推：2000 + 3s
  });

  it('★ 迟到帧源值更大也不让显示耗时回拨（单调钳制）', () => {
    const clock = createBackgroundRailClock();
    expect(clock.advance('native:task-1', 'elapsed', 10_000, NOW)).toBe(10_000);
    expect(clock.advance('native:task-1', 'elapsed', 10_000, NOW + 4000)).toBe(14_000);
    // 旧投影迟到：源值从 10s 涨到 12s，但按当前锚点已应显示 14s，不得退回 12s。
    expect(clock.advance('native:task-1', 'elapsed', 12_000, NOW + 4000)).toBe(14_000);
  });

  it('★ 收帧锚点按当前任务集回收：删除的任务重新出现时从最新源值重新起锚', () => {
    const clock = createBackgroundRailClock();
    clock.advance('native:a', 'elapsed', 1000, NOW);
    clock.advance('native:b', 'elapsed', 2000, NOW);
    clock.prune(new Set(['native:a']));
    expect(clock.advance('native:b', 'elapsed', 2000, NOW + 1000)).toBe(2000);
    expect(clock.advance('native:a', 'elapsed', 1000, NOW + 1000)).toBe(2000);
  });

  it('★ 终态保留窗按收帧锚点外推（远端 updatedAt 偏差不导致立刻消失/长期滞留）', () => {
    const clock = createBackgroundRailClock();
    const task = makeTask({ status: 'completed', updatedAt: NOW + 300_000, settledAgoMs: 0 });
    const items = buildBackgroundRailItems([task], [], NOW, clock);
    expect(visibleBackgroundRailItems(items, NOW).map((i) => i.key)).toEqual(['native:task-1']);
    const itemsLater = buildBackgroundRailItems([task], [], NOW + BACKGROUND_RAIL_TERMINAL_GRACE_MS + 1, clock);
    expect(visibleBackgroundRailItems(itemsLater, NOW + BACKGROUND_RAIL_TERMINAL_GRACE_MS + 1)).toEqual([]);
  });
});
