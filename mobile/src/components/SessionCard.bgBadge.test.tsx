/**
 * @vitest-environment jsdom
 *
 * 手机端「后台运行中」态表达（方案 1，用户拍板）：回合已收尾但引擎侧后台任务
 * 仍存活/待接续时，动效收归**左侧引擎圆片的星芒公转轨道**（与前台在跑同一个
 * 动效位），标题行不再另挂 BrandSpinner —— 后者会把标题右推、破坏标题列左对齐。
 *
 * 门槛唯一真源：`@shared/boardSessions.isBackgroundRunning`（桌面 Sidebar /
 * mission SessionCard / 看板分桶 / 萌宠同源）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionCard } from './SessionCard';
import type { SessionDigest, SessionStatus, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { resetMobileXAgentStore, useMobileXAgentStore } from '../store/xagentRemoteActions';
import { useI18nStore } from '../i18n';
import { activityRace } from '@test/sessionActivityHookFixture';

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

/** 左侧引擎圆片的公转星轨（AgentOrbitRing 的动效钩子，index.css 依赖该 class）。 */
const orbit = (host: HTMLElement): Element | null => host.querySelector('g.engine-orbit-ring');
/** 标题行的 BrandSpinner（`svg[aria-label="loading"]`）—— 方案 1 下必须绝迹。 */
const titleSpinner = (host: HTMLElement): Element | null => host.querySelector('svg[aria-label="loading"]');

describe('手机端后台任务态：收归左侧引擎圆片（方案 1）', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ activeSwipeId: null, sessions: [], toast: null, dispatching: {}, raceViewModels: {}, locallyRead: {} });
    root = createRoot(host);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await act(async () => root.unmount());
    host.remove();
    resetMobileXAgentStore();
  });

  /** 渲染（断言在测试体内做，卸载交给 afterEach —— 先卸载会清空 DOM 拿到 null）。 */
  async function render(
    session: SessionSummary,
    bg?: { alive: number; pending: number },
    extraDigest?: Partial<SessionDigest>,
  ): Promise<void> {
    // 统一裁决读 store 事实：卡片必须先把会话投影写入 store（与生产路径一致）。
    useRemoteStore.setState({ sessions: [session], digests: bg || extraDigest ? { [SID]: { id: SID, bg, ...extraDigest } } : {} });
    await act(async () => {
      root.render(<SessionCard session={session} onOpen={vi.fn()} depth={0} isBranch={false} />);
    });
  }

  it('idle + 后台任务存活 → 左侧圆片亮星轨，标题行无 spinner', async () => {
    await render(sessionOf('idle'), { alive: 1, pending: 0 });
    expect(orbit(host)).not.toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('idle + 待接续（alive 0 / pending 1）同样点亮', async () => {
    await render(sessionOf('idle'), { alive: 0, pending: 1 });
    expect(orbit(host)).not.toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('idle + 计数归零 → 无星轨、无 spinner', async () => {
    await render(sessionOf('idle'), { alive: 0, pending: 0 });
    expect(orbit(host)).toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('starting + 真实后台工作 → 亮星轨（共享门槛把 starting 纳入后台在跑）', async () => {
    await render(sessionOf('starting'), { alive: 2, pending: 1 });
    expect(orbit(host)).not.toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('starting 无后台工作 → 不亮星轨（纯引擎预热）', async () => {
    await render(sessionOf('starting'));
    expect(orbit(host)).toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it.each(['awaiting', 'error'] as const)(
    '门槛：%s 会话不点亮后台星轨（由自身状态表达）',
    async (status) => {
      await render(sessionOf(status), { alive: 2, pending: 1 });
      expect(orbit(host)).toBeNull();
      expect(titleSpinner(host)).toBeNull();
    },
  );

  it('running 会话 + 后台计数 → 星轨来自前台在跑，标题行仍无 spinner', async () => {
    await render(sessionOf('running'), { alive: 1, pending: 0 });
    expect(orbit(host)).not.toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('投递在途（dispatching）→ 星轨来自前台投递，不计后台态', async () => {
    useRemoteStore.setState({ dispatching: { [SID]: true } });
    await render(sessionOf('idle'), { alive: 1, pending: 0 });
    expect(orbit(host)).not.toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('优先级：bg 盖过 interrupted（与桌面同序），星轨点亮', async () => {
    await render(sessionOf('idle', true), { alive: 1, pending: 0 });
    expect(orbit(host)).not.toBeNull();
    expect(titleSpinner(host)).toBeNull();
  });

  it('digest.bgActive 与实时 XAgent parentSignals 均能点亮空闲会话星轨且不越过状态门槛', async () => {
    await render(sessionOf('idle'), undefined, { bgActive: true });
    expect(orbit(host)).not.toBeNull();

    await render(sessionOf('awaiting'), undefined, { bgActive: true });
    expect(orbit(host)).toBeNull();

    useMobileXAgentStore.getState().syncTasks(SID, [
      {
        taskId: 'tx-1',
        parentSessionId: SID,
        engine: 'claude',
        access: 'shared',
        status: 'running',
        startedAt: 1000,
        updatedAt: 2000,
        elapsedMs: 1000,
      },
    ]);
    await render(sessionOf('idle'));
    expect(orbit(host)).not.toBeNull();
  });

  it('全量 refreshDigests 对账 xagentActive=false 后星轨熄灭；普通后台任务仍跑时继续点亮', async () => {
    useMobileXAgentStore.getState().syncTasks(SID, [
      {
        taskId: 'tx-1',
        parentSessionId: SID,
        engine: 'claude',
        access: 'shared',
        status: 'running',
        startedAt: 1000,
        updatedAt: 2000,
        elapsedMs: 1000,
      },
    ]);
    await render(sessionOf('idle'));
    expect(orbit(host)).not.toBeNull();

    // 模拟断线漏掉终态推送、重连全量刷新 session.digests：xagentActive=false 且无普通后台任务 → 星轨熄灭
    const call = vi.spyOn(client, 'call').mockResolvedValueOnce([
      { id: SID, xagentActive: false, xagentAt: 5000 },
    ] as never);
    await act(async () => {
      // 断线重连属「强制全量对账」：跳过 2s 冷却闸（连续两次 refreshDigests 会被冷却静默吞掉）。
      await useRemoteStore.getState().refreshDigests(true);
    });
    expect(orbit(host)).toBeNull();

    // XAgent 已终态但普通后台任务仍活跃（bgActive: true, xagentActive: false）→ 星轨继续点亮
    call.mockResolvedValueOnce([
      { id: SID, bgActive: true, xagentActive: false, xagentAt: 5000 },
    ] as never);
    await act(async () => {
      await useRemoteStore.getState().refreshDigests(true);
    });
    expect(orbit(host)).not.toBeNull();
    expect(useMobileXAgentStore.getState().parentSignals[SID]).toEqual({ activeAt: 5000, active: false });
  });

  it('赛马 awaiting/interrupted 不进运行星轨；interrupted 点亮 StatusBadge 琥珀点', async () => {
    useRemoteStore.setState({
      raceViewModels: {
        ra: activityRace({
          id: 'ra',
          host: SID,
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 100,
        }),
      },
    });
    await render(sessionOf('idle'));
    expect(orbit(host)).toBeNull();
    expect(host.querySelector('svg.breathe'), '赛马等待人工 → 黄问号，不是运行星轨').not.toBeNull();

    useRemoteStore.setState({
      raceViewModels: {
        ri: activityRace({ id: 'ri', host: SID, stage: 'building', interrupted: true, updatedAt: 200 }),
      },
    });
    await render(sessionOf('idle'));
    expect(orbit(host)).toBeNull();
    expect(host.innerHTML).toContain('bg-[var(--warn)]');
  });

  it('运行中/后台等待期间即使 session.unread 为真也不亮未读黄点；收口后恢复', async () => {
    const unreadDot = (): Element | null =>
      host.querySelector('span.rounded-full[style*="var(--accent)"]');

    await render({ ...sessionOf('idle'), unread: true }, { alive: 1, pending: 0 });
    expect(orbit(host)).not.toBeNull();
    expect(unreadDot()).toBeNull();

    await render({ ...sessionOf('running'), unread: true });
    expect(orbit(host)).not.toBeNull();
    expect(unreadDot()).toBeNull();

    // 等待用户确认（awaiting）时展示问号徽章，同样不得叠加未读金点
    await render({ ...sessionOf('awaiting'), unread: true });
    expect(unreadDot()).toBeNull();

    // starting / error / interrupted 即使残留 unread 也不亮未读金点
    await render({ ...sessionOf('starting'), unread: true });
    expect(unreadDot()).toBeNull();

    await render({ ...sessionOf('error'), unread: true });
    expect(unreadDot()).toBeNull();

    await render({ ...sessionOf('idle', true), unread: true });
    expect(unreadDot()).toBeNull();

    await render({ ...sessionOf('idle'), unread: true }, { alive: 0, pending: 0 });
    expect(orbit(host)).toBeNull();
    expect(unreadDot()).not.toBeNull();

    // 本机已读覆盖 updatedAt 时压制未读金点
    const readSession = { ...sessionOf('idle'), unread: true };
    useRemoteStore.setState({ locallyRead: { [SID]: readSession.updatedAt } });
    await render(readSession, { alive: 0, pending: 0 });
    expect(unreadDot()).toBeNull();
  });
});
