/**
 * @vitest-environment jsdom
 *
 * 手机端「后台运行中」徽标（与桌面 Sidebar / mission SessionCard 对齐）：
 * 门槛照抄桌面 —— 仅当会话不在跑/未启动/无需行动/未出错、且非投递在途时，
 * digest.bg 计数非零才显示；raceAwaiting 与 error 优先；bg 盖过 interrupted。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionCard } from './SessionCard';
import type { SessionStatus, SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const SID = 's-bg';

function sessionOf(status: SessionStatus, interrupted = false): SessionSummary {
  return {
    id: SID,
    title: '桌面端 vitest 全量回归',
    engine: 'claude',
    status,
    // SessionSummary.interrupted 是 `{ at: number }`（非布尔）—— 显式构造，别强转。
    interrupted: interrupted ? { at: Date.now() } : undefined,
    cwd: '/workspace/cyberslots',
    updatedAt: Date.now(),
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
  } as SessionSummary;
}

const badge = (host: HTMLElement): HTMLElement | null => host.querySelector('[role="img"][aria-label="后台运行中"]');

describe('手机端后台任务徽标（与桌面同门槛）', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ activeSwipeId: null, sessions: [], toast: null, dispatching: {} });
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  /** 渲染（断言在测试体内做，卸载交给 afterEach —— 先卸载会清空 DOM 拿到 null）。 */
  async function render(session: SessionSummary, bg?: { alive: number; pending: number }): Promise<void> {
    useRemoteStore.setState({ digests: bg ? { [SID]: { id: SID, bg } } : {} });
    await act(async () => {
      root.render(<SessionCard session={session} onOpen={vi.fn()} depth={0} isBranch={false} />);
    });
  }

  it('idle + 后台任务存活 → 显示「后台运行中」徽标', async () => {
    await render(sessionOf('idle'), { alive: 1, pending: 0 });
    expect(badge(host)).toBeTruthy();
  });

  it('idle + 待接续（alive 0 / pending 1）同样显示', async () => {
    await render(sessionOf('idle'), { alive: 0, pending: 1 });
    expect(badge(host)).toBeTruthy();
  });

  it('idle + 计数归零 → 不显示', async () => {
    await render(sessionOf('idle'), { alive: 0, pending: 0 });
    expect(badge(host)).toBeNull();
  });

  it.each(['running', 'starting', 'awaiting', 'error'] as const)('门槛：%s 会话不显示后台徽标（由自身状态表达）', async (status) => {
    await render(sessionOf(status), { alive: 2, pending: 1 });
    expect(badge(host)).toBeNull();
  });

  it('投递在途（dispatching）时不显示', async () => {
    useRemoteStore.setState({ dispatching: { [SID]: true } });
    await render(sessionOf('idle'), { alive: 1, pending: 0 });
    expect(badge(host)).toBeNull();
  });

  it('优先级：bg 盖过 interrupted（与桌面同序）', async () => {
    await render(sessionOf('idle', true), { alive: 1, pending: 0 });
    expect(badge(host)).toBeTruthy();
  });
});
