// @vitest-environment jsdom
/**
 * CronRail 移动端行条测试（对话内「自动任务去向」，fork / 切引擎产物）：
 * 1. 未表态 + 候选实时存在 → 单行标题 + 「处理」，整行点按呼起底部抽屉（候选清单 + 三动作）；
 * 2. 已表态（decision 落定）→ 不渲染；
 * 3. 候选已被别的分支取走 / 任务已删 → 不渲染（行条自动收起）；
 * 4. 候选含一次性任务 → 「复制一份」禁用（复制会双触发）且不动主进程；
 * 5. 点「移动到本对话」→ 调 cron.railAct 同源动作 actCronRail(sessionId,'move')，落定后行条消失 + toast。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CronRail from './CronRail';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { CronRailActResult, RemoteCronTask, SessionSummary } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
}

const originalActCronRail = useRemoteStore.getState().actCronRail;

let host: HTMLDivElement;
let root: Root;

const session = (over: Partial<SessionSummary>): SessionSummary => ({
  id: 's-child',
  engine: 'omp',
  title: '切引擎后的会话',
  cwd: 'C:/repo',
  status: 'idle',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: 1,
  ...over,
});

const task = (over: Partial<RemoteCronTask>): RemoteCronTask => ({
  id: 't1',
  name: '每日巡检',
  cron: '0 9 * * *',
  prompt: '巡检',
  engine: 'codex',
  cwd: 'C:/repo',
  enabled: true,
  createdAt: 1,
  sessionId: 's-src',
  ...over,
});

const okResult = (over: Partial<CronRailActResult> = {}): CronRailActResult => ({
  applied: [],
  skipped: [],
  remaining: [],
  resolved: true,
  session: session({ cronRail: { from: 's-src', taskIds: ['t1'], decision: 'move', at: 2 } }),
  ...over,
});

const mockAct = vi.fn();

async function mount(onSheetVisibilityChange?: (visible: boolean) => void): Promise<void> {
  await act(async () => {
    root.render(<CronRail sessionId="s-child" onSheetVisibilityChange={onSheetVisibilityChange} />);
  });
}

/** 模拟真实的 actCronRail：表态成功后落定本会话投影（rail.decision 写入 → 行条收起）。 */
function settleRail(decision: 'move' | 'copy' | 'keep'): void {
  useRemoteStore.setState({
    sessions: useRemoteStore.getState().sessions.map((s) =>
      s.id === 's-child' && s.cronRail
        ? { ...s, cronRail: { ...s.cronRail, decision, at: 2 } }
        : s,
    ),
  });
}

const findButton = (text: string): HTMLButtonElement | undefined =>
  Array.from(document.body.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes(text)) as
    | HTMLButtonElement
    | undefined;

beforeEach(() => {
  localStorage.clear();
  useI18nStore.setState({ locale: 'zh' });
  mockAct.mockReset();
  useRemoteStore.setState({
    actCronRail: mockAct as unknown as typeof originalActCronRail,
    sessions: [
      session({ id: 's-src', title: '原对话', engine: 'codex' }),
      session({ cronRail: { from: 's-src', taskIds: ['t1', 't2'] } }),
    ],
    crons: [
      task({ id: 't1', name: '每日巡检' }),
      task({ id: 't2', name: '周报汇总', cron: '0 18 * * 5' }),
    ],
    toast: null,
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  localStorage.clear();
  useRemoteStore.setState({ actCronRail: originalActCronRail, sessions: [], crons: [] });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CronRail 移动端「自动任务去向」行条', () => {
  it('未表态且有候选：单行标题 + 处理；整行点按呼起抽屉列出候选与三个动作', async () => {
    await mount();
    expect(host.textContent).toContain('原对话有 2 个自动任务');
    expect(host.textContent).toContain('处理');
    // 行条未展开时抽屉不挂载
    expect(findButton('移动到本对话')).toBeUndefined();

    const row = host.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      row.click();
    });

    expect(document.body.textContent).toContain('自动任务去向');
    expect(document.body.textContent).toContain('每日巡检');
    expect(document.body.textContent).toContain('周报汇总');
    expect(findButton('移动到本对话')).toBeTruthy();
    expect(findButton('复制一份')).toBeTruthy();
    expect(findButton('保持原样')).toBeTruthy();
  });

  it('抽屉打开/卸载时上抛可见性，RailStack 不会在表态后提前硬切抽屉', async () => {
    const events: boolean[] = [];
    await mount((visible) => events.push(visible));
    expect(events.at(-1)).toBe(false);
    const row = host.querySelector('button') as HTMLButtonElement;
    await act(async () => {
      row.click();
    });
    expect(events.at(-1)).toBe(true);

    await act(async () => {
      root.render(<div />);
    });
    expect(events.at(-1)).toBe(false);
  });

  it('表态后 drain 420ms 内抽屉不硬切，缓存与可见性到点才释放', async () => {
    vi.useFakeTimers();
    mockAct.mockImplementation(async () => {
      const result = okResult({ applied: ['t1', 't2'] });
      settleRail('move');
      return result;
    });
    const events: boolean[] = [];
    await mount((visible) => events.push(visible));
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });
    await act(async () => {
      findButton('移动到本对话')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(events.at(-1)).toBe(true);
    expect(document.body.textContent).toContain('自动任务去向');
    expect(document.body.textContent).toContain('每日巡检');
    await act(async () => {
      vi.advanceTimersByTime(420);
      await Promise.resolve();
    });
    expect(events.at(-1)).toBe(false);
  });

  it('候选被外部取走时同样走 420ms drain，过期抽屉不长期滞留', async () => {
    vi.useFakeTimers();
    const events: boolean[] = [];
    await mount((visible) => events.push(visible));
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });
    expect(events.at(-1)).toBe(true);

    await act(async () => {
      useRemoteStore.setState({
        sessions: [session({ cronRail: { from: 's-src', taskIds: ['t1', 't2'], decision: 'keep', at: 2 } })],
      });
    });
    expect(events.at(-1)).toBe(true);
    expect(document.body.textContent).toContain('自动任务去向');
    await act(async () => {
      vi.advanceTimersByTime(420);
      await Promise.resolve();
    });
    expect(events.at(-1)).toBe(false);
  });

  it('候选含一次性任务：「复制一份」禁用并给出理由，点击不动主进程', async () => {
    await act(async () => {
      useRemoteStore.setState({
        crons: [task({ id: 't1', name: '上线提醒', cron: '', onceAt: Date.now() + 3_600_000 })],
        sessions: [
          session({ id: 's-src', title: '原对话' }),
          session({ cronRail: { from: 's-src', taskIds: ['t1'] } }),
        ],
      });
    });
    await mount();
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });

    const copyBtn = findButton('复制一份');
    expect(copyBtn?.disabled).toBe(true);
    expect(document.body.textContent).toContain('复制会两边都触发');
    act(() => {
      copyBtn?.click();
    });
    expect(mockAct).not.toHaveBeenCalled();
    // 一次性任务仍可移动（只有这一次触发机会，必须能带走）
    expect(findButton('移动到本对话')?.disabled).toBe(false);
  });

  it('已表态 / 候选已被别的分支取走 / 任务已删：整条不渲染', async () => {
    await act(async () => {
      useRemoteStore.setState({
        sessions: [session({ cronRail: { from: 's-src', taskIds: ['t1'], decision: 'keep', at: 1 } })],
      });
    });
    await mount();
    expect(host.innerHTML).toBe('');

    await act(async () => {
      useRemoteStore.setState({
        sessions: [session({ cronRail: { from: 's-src', taskIds: ['t1'] } })],
        crons: [task({ id: 't1', sessionId: 's-other' })],
      });
    });
    await mount();
    expect(host.textContent).toBe('');
  });

  it('点「移动到本对话」→ 落定后行条消失并提示已移动', async () => {
    mockAct.mockImplementation(async () => {
      const result = okResult({ applied: ['t1', 't2'] });
      settleRail('move');
      return result;
    });
    await mount();
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });
    await act(async () => {
      findButton('移动到本对话')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockAct).toHaveBeenCalledWith('s-child', 'move');
    expect(host.textContent).toBe('');
    expect(useRemoteStore.getState().toast?.message).toContain('已移动 2 个任务');
  });

  it('部分成功（任务正在触发）：行条保留并说明原因，不落定', async () => {
    mockAct.mockResolvedValue(
      okResult({
        applied: ['t1'],
        skipped: [{ id: 't2', reason: 'running' }],
        remaining: ['t2'],
        resolved: false,
      }),
    );
    await act(async () => {
      useRemoteStore.setState({
        sessions: [
          session({ id: 's-src', title: '原对话' }),
          session({ cronRail: { from: 's-src', taskIds: ['t1', 't2'] } }),
        ],
      });
    });
    await mount();
    await act(async () => {
      (host.querySelector('button') as HTMLButtonElement).click();
    });
    await act(async () => {
      findButton('移动到本对话')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('原对话有 2 个自动任务');
    expect(document.body.textContent).toContain('正在触发中');
  });
});
