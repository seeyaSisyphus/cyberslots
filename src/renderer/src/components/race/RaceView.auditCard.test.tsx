// @vitest-environment jsdom
/**
 * AuditCard 三态行为测试（完成页交互契约）：
 * - done + 通过：退化为单行标识卡（shrink-0），无正文、无 ⤢
 * - done + 未通过：弹性占据剩余高度，结论行 + 正文卡内滚动 + ⤢ 放大
 * - ⤢ 打开 ArtifactZoom 全屏全文（issues 无 body 时以 md 列表兜底），Esc 关闭
 * - dock 现场态：审计中展示**实时泳道**（不再是静态占位）无 ⤢；未通过出放行按钮；通过仅一行
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { SessionMeta } from '@shared/types';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '../../../../../test/raceViewModelFixture';

import RaceView, { AuditCard, BuilderSection } from './RaceView';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function race(partial: {
  stage?: RaceGroup['stage'];
  audit?: RaceGroup['audit'];
  delivered?: boolean;
  roles?: TestRaceGroupOverrides['roles'];
  sessions?: RaceGroup['sessions'];
}): RaceViewModel {
  return makeTestRaceViewModel({
    id: 'r1',
    stage: partial.stage ?? 'done',
    roles: partial.roles ?? {},
    sessions: partial.sessions ?? {},
    audit: partial.audit,
    delivered: partial.delivered ?? false,
  });
}

const failedAudit = { passed: false, issues: ['问题一', '问题二'], body: '# 审计报告\n\n零写盘被违反。' };
const passedAudit = { passed: true, issues: [], body: '一切正常。' };

/**
 * 审计中的**实时进展**回归锚点 —— 2026-09-29 用户报障「审计中怎么看不到实时进展」。
 *
 * 事故：审计卡在 `stage === 'auditing'` 时只渲染静态占位（BrandHero + 一行
 * 「审计中（对照最终方案复查执行改动）…」），而执行者泳道有完整实时流。审计是
 * 本流程里唯一完全依赖会话上下文、提示词不自包含的长回合，用户只能干等。
 *
 * 修法：审计中的正文区复用 `RaceLane`（与执行者同一条管线）。
 * 本组锁两件事：① 审计员的实时输出**真的渲染出来**；② 静态占位文案彻底消失。
 */
describe('AuditCard · 审计中实时进展', () => {
  const AUDITOR_SID = 'sess-auditor';

  function liveAuditRace(
    over: TestRaceGroupOverrides = {},
    options: MakeTestRaceViewModelOptions = { sessionStatuses: { auditor: 'running' } },
  ): RaceViewModel {
    return makeTestRaceViewModel(
      {
        id: 'r-live',
        stage: 'auditing',
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
        sessions: { auditor: AUDITOR_SID },
        delivered: false,
        ...over,
      },
      {},
      options,
    );
  }

  function auditorMeta(status: SessionMeta['status']): SessionMeta {
    return {
      id: AUDITOR_SID,
      engine: 'kimi',
      title: '独立审计',
      cwd: 'D:/repo',
      chatMode: 'work',
      modelId: 'k3-256k',
      permissionMode: 'default',
      planMode: true,
      status,
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      raceId: 'r-live',
    };
  }

  it('审计员的实时输出真的渲染出来（走 RaceLane 同一条管线）', async () => {
    // 审计员正在读文件 + 已输出一段结论 —— 这两条都必须可见
    const origStopRole = useRaceStore.getState().stopRole;
    const stopSpy = vi.fn().mockResolvedValue(true);
    useRaceStore.setState({ stopRole: stopSpy });
    try {
      useChatStore.setState({
        sessions: [auditorMeta('running')],
        ui: {
          [AUDITOR_SID]: {
            hydrated: true,
            messages: [
              { id: 'm1', kind: 'tool_call', turnId: 1, toolCallId: 'c1', title: 'Read', toolName: 'Read', toolKind: 'read', status: 'in_progress', createdAt: 10 },
              { id: 'm2', kind: 'text', turnId: 1, text: '正在对照最终方案复查第 3 处越权写入…', streaming: true, createdAt: 11 },
            ],
          },
        },
      } as never);

      const c = await mount(<AuditCard race={liveAuditRace()} layout="dock" />);

      // 实时输出可见
      expect(c.textContent).toContain('正在对照最终方案复查第 3 处越权写入');
      // 静态占位必须彻底消失（否则等于没接上实时流）
      expect(c.textContent).not.toContain('对照最终方案复查执行改动');

      // 单一标题行：外层「🛡 独立审计」，内层不重复展示「审计」小方框标题与副标题（契约 2）
      const card = c.firstElementChild as HTMLElement;
      expect(card.className).toContain('overflow-hidden');
      // 泳道内部滚动容器消除嵌套小方盒边框（borderless）
      const scrollArea = c.querySelector('.overflow-y-auto');
      expect(scrollArea).not.toBeNull();
      expect(scrollArea?.className).not.toContain('border-line');
      expect(scrollArea?.className).not.toContain('bg-bg-panel');

      // 顶部标题行挂载运行态指示与二段确认中止按钮
      expect(c.textContent).toContain('进行中');
      const stopBtn = c.querySelector('svg.lucide-square')?.closest('button');
      expect(stopBtn).not.toBeNull();
      // 首次点击进入原地确认态，不直接中止
      await act(async () => {
        stopBtn?.click();
      });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(stopBtn?.textContent).toContain('确认停止？');
      // 二次点击才调用 stopRole('auditor')
      await act(async () => {
        stopBtn?.click();
      });
      expect(stopSpy).toHaveBeenCalledWith('auditor');
    } finally {
      useRaceStore.setState({ stopRole: origStopRole });
    }
  });

  it('审计进行中：顶部标题行提供 ⤢ 放大入口，打开 LaneZoom 实时流弹窗（无轨迹页签与顶部重复 header）', async () => {
    useChatStore.setState({
      sessions: [auditorMeta('running')],
      ui: {
        [AUDITOR_SID]: {
          hydrated: true,
          messages: [
            { id: 'm2', kind: 'text', turnId: 1, text: '正在对照最终方案复查第 3 处越权写入…', streaming: true, createdAt: 11 },
          ],
        },
      },
    } as never);

    const c = await mount(<AuditCard race={liveAuditRace()} layout="dock" />);
    const zoomBtn = c.querySelector('svg.lucide-maximize2')?.closest('button');
    expect(zoomBtn, '审计进行中必须提供放大入口').not.toBeNull();

    await act(async () => {
      zoomBtn!.click();
    });

    // 弹层出现且去掉了顶部 header 与「直播 / 轨迹」双页签，关闭按钮收归泳道头，正文可放大观看
    const overlay = document.querySelector('[data-layer-source="race.laneZoom"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).not.toContain('直播');
    expect(overlay!.textContent).not.toContain('轨迹');
    expect(overlay!.querySelector('button[aria-label="关闭（Esc）"]')).not.toBeNull();
    expect(overlay!.textContent).toContain('正在对照最终方案复查第 3 处越权写入');

    // Esc 关闭（契约 226：先进入 leaving 态让出指针，动画播完后卸载）
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    const leavingEl = document.querySelector<HTMLElement>('[data-layer-source="race.laneZoom"]');
    expect(leavingEl?.className).toContain('overlay-fade-out');
    expect(leavingEl?.style.pointerEvents).toBe('none');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(document.querySelector('[data-layer-source="race.laneZoom"]')).toBeNull();
  });
  it('有会话才给泳道：无会话时退回如实的等待态，绝不谎报「已停止」', async () => {
    // `setStage('auditing')` 与 auditor 会话 spawn 之间有真实窗口（中间还夹着
    // changesDigest 的影子快照扫描，可能数秒）。此窗口若无条件渲染 RaceLane，
    // 它的 busy 判据（要求 `!!sessionId`）会落进「已停止」分支 —— 谎报已停止。
    window.cyberslots = {
      ...window.cyberslots,
      sessionShadowRefusal: vi.fn().mockResolvedValue(undefined),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
    } as never;
    useChatStore.setState({ sessions: [], ui: {} } as never);
    const noSession = await mount(
      <AuditCard
        race={liveAuditRace({ sessions: {} }, {})}
        layout="dock"
      />,
    );
    expect(noSession.textContent).toContain('对照最终方案复查执行改动');
    expect(noSession.textContent).not.toContain('已停止');

    // 对照组：有会话时必须给实时泳道（而不是退回占位）
    useChatStore.setState({
      sessions: [auditorMeta('running')],
      ui: { [AUDITOR_SID]: { hydrated: true, messages: [] } },
    } as never);
    const withSession = await mount(<AuditCard race={liveAuditRace()} layout="dock" />);
    expect(withSession.textContent).not.toContain('对照最终方案复查执行改动');
  });

  it('审计员已停止时：顶部标题行如实显示「已停止」与「重试当前阶段」入口', async () => {
    // 用户 ■ 中止（stopReason=cancelled）不进收笔宽限 —— 立即如实显示已停止。
    useChatStore.setState({
      sessions: [auditorMeta('idle')],
      ui: {
        [AUDITOR_SID]: {
          hydrated: true,
          messages: [{ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'cancelled', createdAt: 5 }],
        },
      },
    } as never);
    const stoppedCard = await mount(
      <AuditCard race={liveAuditRace({}, { sessionStatuses: { auditor: 'idle' } })} layout="dock" />,
    );
    expect(stoppedCard.textContent).toContain('已停止');
    expect(stoppedCard.textContent).toContain('重试');
    const retryBtn = stoppedCard.querySelector('svg.lucide-rotate-ccw')?.closest('button');
    expect(retryBtn).not.toBeNull();
    // 重试必须走编排器的「重试当前阶段」（resume），而不是给会话直发「继续」——
    // 后者是假修复：阶段链不会复活，审计产物也没人收。
    const resumeSpy = vi.spyOn(useRaceStore.getState(), 'resumeRaceById').mockResolvedValue(undefined);
    await act(async () => {
      retryBtn?.click();
    });
    expect(resumeSpy).toHaveBeenCalledWith('r-live');
  });

  it('赛马被打断（interrupted）时：会话未水合/重启已关闭/空闲显示「已停止」，本进程仍在跑保持「进行中」并可单角色停止', async () => {
    // 重启恢复或正常停摆时 SessionManager 将历史置 closed/idle，未水合为 undefined → 如实「已停止」+ 重试入口。
    for (const [sessions, status] of [
      [[], undefined],
      [[auditorMeta('closed')], 'closed'],
      [[auditorMeta('idle')], 'idle'],
    ] as const) {
      useChatStore.setState({ sessions: [...sessions], ui: { [AUDITOR_SID]: { hydrated: true, messages: [] } } } as never);
      const interrupted = liveAuditRace(
        { interrupted: true, error: '审计员未输出裁决行' },
        { sessionStatuses: status ? { auditor: status } : {} },
      );
      const c = await mount(<AuditCard race={interrupted} layout="dock" />);
      expect(c.textContent).toContain('已停止');
      expect(c.textContent).not.toContain('进行中');
      expect(c.querySelector('svg.lucide-rotate-ccw')).not.toBeNull();
    }

    // 但若会话仍在本进程真正在飞（running，如前步失败打断后后台回合仍在继续），
    // 如实保留「进行中」与单角色停止钮（不开放 steer，与 RaceOrchestrator 口径一致）。
    useChatStore.setState({
      sessions: [auditorMeta('running')],
      ui: {
        [AUDITOR_SID]: {
          hydrated: true,
          messages: [{ id: 'm-live', kind: 'text', turnId: 1, text: '仍在审计中…', streaming: true, createdAt: 10 }],
        },
      },
    } as never);
    const liveCard = await mount(
      <AuditCard
        race={liveAuditRace({ interrupted: true, error: '审计员未输出裁决行' }, { sessionStatuses: { auditor: 'running' } })}
        layout="dock"
      />,
    );
    expect(liveCard.textContent).toContain('进行中');
    expect(liveCard.textContent).not.toContain('已停止');
    expect(liveCard.querySelector('svg.lucide-rotate-ccw')).toBeNull();
    expect(liveCard.querySelector('svg.lucide-message-circle')).toBeNull();
    expect(liveCard.querySelector('svg.lucide-square')).not.toBeNull();

    // 放大审计实时泳道弹窗后，阶段离开 auditing（如进入 repairing）时弹窗必须自动关闭，不得悬空
    const liveRoot = roots[roots.length - 1]!;
    const zoomBtn = liveCard.querySelector('svg.lucide-maximize2')?.closest('button');
    expect(zoomBtn).not.toBeNull();
    await act(async () => {
      zoomBtn!.click();
    });
    expect(document.querySelector('[data-layer-source="race.laneZoom"]')?.textContent).toContain('仍在审计中…');
    await act(async () => {
      liveRoot.render(
        <AuditCard
          race={liveAuditRace(
            { stage: 'repairing', interrupted: true, error: '审计员未输出裁决行' },
            { sessionStatuses: { auditor: 'running' } },
          )}
          layout="dock"
        />,
      );
    });
    const leavingZoom = document.querySelector<HTMLElement>('[data-layer-source="race.laneZoom"]');
    expect(leavingZoom?.className).toContain('overlay-fade-out');
    expect(leavingZoom?.style.pointerEvents).toBe('none');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(document.querySelector('[data-layer-source="race.laneZoom"]')).toBeNull();

    // 下一轮修复重回 auditing 时，已自动收起的 LaneZoom 不得自行复活弹出
    await act(async () => {
      liveRoot.render(
        <AuditCard
          race={liveAuditRace(
            { stage: 'auditing', repairRound: 1, error: undefined },
            { sessionStatuses: { auditor: 'running' } },
          )}
          layout="dock"
        />,
      );
    });
    expect(document.querySelector('[data-layer-source="race.laneZoom"]')).toBeNull();
  });

  it('回合收笔结算窗（memberStatus=running）内不闪「已停止」，settled 后落「已停止」', async () => {
    useChatStore.setState({
      sessions: [auditorMeta('idle')],
      ui: {
        [AUDITOR_SID]: {
          hydrated: true,
          messages: [{ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'end_turn', createdAt: 5 }],
        },
      },
    } as never);
    // 主进程 RoleTurnRunner 在 settling 期投影 memberStatus='running'（即使底层会话 status 已 idle）
    const settlingVm = liveAuditRace({}, { sessionStatuses: { auditor: 'idle' } });
    settlingVm.roleViews.auditor = {
      ...settlingVm.roleViews.auditor!,
      memberStatus: 'running',
      canStop: true,
    };
    const c1 = await mount(<AuditCard race={settlingVm} layout="dock" />);
    expect(c1.textContent).toContain('进行中');
    expect(c1.textContent).not.toContain('已停止');

    // settling 结束但阶段未推进 → memberStatus 收敛到 'stopped'
    const settledVm = liveAuditRace({}, { sessionStatuses: { auditor: 'idle' } });
    const c2 = await mount(<AuditCard race={settledVm} layout="dock" />);
    expect(c2.textContent).toContain('已停止');
    expect(c2.textContent).not.toContain('进行中');
  });

  it('二次审计进行中（repairRound=1 首轮复审起）：卡头与放大 LaneZoom 均显示「复审中」而非「进行中 / 已冲线」', async () => {
    useChatStore.setState({
      sessions: [auditorMeta('running')],
      ui: {
        [AUDITOR_SID]: {
          hydrated: true,
          messages: [{ id: 'm-re', kind: 'text', turnId: 2, text: '复核修复后的 diff…', streaming: true, createdAt: 20 }],
        },
      },
    } as never);
    const reauditRace = liveAuditRace(
      { repairRound: 1, audit: failedAudit },
      { sessionStatuses: { auditor: 'running' } },
    );
    const c = await mount(<AuditCard race={reauditRace} layout="dock" />);
    expect(c.textContent).toContain('复审中');
    expect(c.textContent).not.toContain('已冲线');

    const zoomBtn = c.querySelector('svg.lucide-maximize2')?.closest('button');
    expect(zoomBtn).not.toBeNull();
    await act(async () => {
      zoomBtn!.click();
    });
    const overlay = document.querySelector('[data-layer-source="race.laneZoom"]');
    expect(overlay?.textContent).toContain('复审中');
    expect(overlay?.textContent).not.toContain('已冲线');
  });

  it('二次审计前置 changesDigest 窗口（preparingRoles 含 auditor）：跨过 2s 宽限仍显示「待复审」，绝不误显「已停止」或重试按钮', async () => {
    vi.useFakeTimers();
    try {
      useChatStore.setState({
        sessions: [auditorMeta('idle')],
        ui: {
          [AUDITOR_SID]: {
            hydrated: true,
            messages: [{ kind: 'turn_end', id: 'e-prev', turnId: 1, stopReason: 'end_turn', createdAt: 5 }],
          },
        },
      } as never);
      const preparingRace = liveAuditRace(
        { repairRound: 1, preparingRoles: ['auditor'], audit: failedAudit },
        { sessionStatuses: { auditor: 'idle' } },
      );
      const c = await mount(<AuditCard race={preparingRace} layout="dock" />);
      await act(async () => {
        vi.advanceTimersByTime(2200);
      });
      expect(c.textContent).toContain('待复审');
      expect(c.textContent).not.toContain('已停止');
      expect(c.querySelector('svg.lucide-rotate-ccw')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('修复回环期间（stage=repairing）：审计卡头显示「待复审」而非「已冲线」', async () => {
    const repairingRace = liveAuditRace(
      { stage: 'repairing', repairRound: 1, audit: failedAudit },
      { sessionStatuses: { auditor: 'idle' } },
    );
    const c = await mount(<AuditCard race={repairingRace} layout="dock" />);
    expect(c.textContent).toContain('待复审');
    expect(c.textContent).not.toContain('已冲线');
  });
});

describe('AuditCard · 完成页三态', () => {
  it('done + 通过：单行标识卡，无正文无放大按钮', async () => {
    const c = await mount(<AuditCard race={race({ audit: passedAudit })} layout="done" />);
    const card = c.firstElementChild as HTMLElement;
    expect(card.className).toContain('shrink-0');
    expect(card.className).not.toContain('flex-1');
    expect(c.textContent).toContain('审计通过');
    expect(c.querySelector('svg.lucide-maximize2')).toBeNull();
    expect(c.textContent).not.toContain('一切正常');
  });

  it('done + 未通过：弹性占位 + 卡内滚动正文 + ⤢ 放大全文，Esc 关闭', async () => {
    const c = await mount(<AuditCard race={race({ audit: failedAudit })} layout="done" />);
    const card = c.firstElementChild as HTMLElement;
    expect(card.className).toContain('min-h-0 flex-1');
    expect(c.textContent).toContain('✗ 未通过 · 2 处问题');
    expect(c.textContent).toContain('零写盘被违反');
    expect(c.querySelector('svg.lucide-maximize2')).not.toBeNull();
    // 放行按钮**出现在完成页**（2026-09-26 语义变更）：修复预算耗尽未交付的
    // 场次此前在终态零可达动作（用户点进来什么也做不了），放行门卫已按终局
    // 性质放开 —— 见 RaceOrchestrator.overrideAudit 与 rpcHandler 的同口径门卫。
    expect(c.textContent).toContain('接受当前实现并交付');

    await act(async () => {
      (c.querySelector('svg.lucide-maximize2')!.closest('button') as HTMLElement).click();
    });
    const overlay = document.querySelector('[data-layer-source="race.artifactZoom"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('零写盘被违反');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.querySelector('[data-layer-source="race.artifactZoom"]')).toBeNull();
  });

  it('done + 未通过但无 body：⤢ 兜底为 issues 的 markdown 列表', async () => {
    const c = await mount(
      <AuditCard race={race({ audit: { passed: false, issues: ['越权写入'], body: undefined } })} layout="done" />,
    );
    await act(async () => {
      (c.querySelector('svg.lucide-maximize2')!.closest('button') as HTMLElement).click();
    });
    const overlay = document.querySelector('[data-layer-source="race.artifactZoom"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('越权写入');
  });
  it('dock 现场：审计中无会话时给如实的等待态（不谎报已停止）；未通过出放行按钮', async () => {
    const waiting = await mount(
      <AuditCard race={race({ stage: 'auditing' })} layout="dock" />,
    );
    // 该场次无 auditor 会话（`setStage('auditing')` 与 spawn 之间的真实窗口）：
    // 必须退回静态等待态 —— 若硬塞 RaceLane，其 busy 判据要求有会话，会落进
    // 「已停止」分支**谎报已停止**（2026-09-29 自查发现）。有会话的实时泳道由
    // 下方「审计中实时进展」组锁。
    expect(waiting.textContent).toContain('对照最终方案复查执行改动');
    expect(waiting.textContent).not.toContain('已停止');
    expect(waiting.querySelector('svg.lucide-maximize2')).toBeNull();

    const failedLive = await mount(
      <AuditCard race={race({ stage: 'repairing', audit: failedAudit })} layout="dock" />,
    );
    const card = failedLive.firstElementChild as HTMLElement;
    expect(card.className).toContain('max-h-[50%]');
    expect(failedLive.textContent).toContain('接受当前实现并交付');

    const delivered = await mount(
      <AuditCard race={race({ stage: 'repairing', audit: failedAudit, delivered: true })} layout="dock" />,
    );
    expect(delivered.textContent).not.toContain('接受当前实现并交付');
  });

  it('claude 审计角色被网关转接时，标题位显示真实模型名而不是裸槽位名', async () => {
    // 用户配了 ANTHROPIC_DEFAULT_SONNET_MODEL=deepseek-v4-pro：审计卡副标题必须
    // 显示 deepseek-v4-pro。显示裸 sonnet 会被读成「跑的就是 Sonnet」——与真实
    // 下发的网关模型不符（本用例锁的就是这条）。
    useChatStore.setState({ claudeModelLabels: { sonnet: 'deepseek-v4-pro' } });
    const c = await mount(
      <AuditCard
        race={race({ audit: passedAudit, roles: { auditor: { engine: 'claude', modelId: 'sonnet' } } as RaceGroup['roles'] })}
        layout="done"
      />,
    );
    expect(c.textContent).toContain('deepseek-v4-pro');
    expect(c.textContent).not.toContain('sonnet');
  });

  it('claude 审计角色未配映射时回落内置友好名', async () => {
    useChatStore.setState({ claudeModelLabels: null });
    const c = await mount(
      <AuditCard
        race={race({ audit: passedAudit, roles: { auditor: { engine: 'claude', modelId: 'sonnet' } } as RaceGroup['roles'] })}
        layout="done"
      />,
    );
    expect(c.textContent).toContain('Claude Sonnet');
  });

  it('full 回看态：通过也展示正文与放大按钮', async () => {
    const c = await mount(<AuditCard race={race({ audit: passedAudit })} review layout="full" />);
    expect((c.firstElementChild as HTMLElement).className).toContain('min-h-0 flex-1');
    expect(c.textContent).toContain('一切正常');
    expect(c.querySelector('svg.lucide-maximize2')).not.toBeNull();
  });

  it('回看优先于现场分支：重审进行中打开回环，必须展示被回看的 trigger 报告而非新一轮实时泳道', async () => {
    // 2026-09-29 评审发现的组合：审计第 1 轮 FAIL → repairing → 重审进行中
    // （stage='auditing' 且 auditor 会话已在跑）时点回环看「触发本轮的审计报告」。
    // 若 stage 分支压过 audit 分支：会渲染**新一轮审计的实时泳道**（错内容），
    // 且 `running={!review}=false` 让头部谎报「已冲线 🏁」（审计其实在跑）——
    // 整个重审窗口（分钟级）trigger 报告无处可看。
    useChatStore.setState({
      sessions: [],
      ui: { 's-auditor-live': { hydrated: true, messages: [] } },
    } as never);
    const c = await mount(
      <AuditCard
        race={race({ stage: 'auditing', audit: failedAudit, sessions: { auditor: 's-auditor-live' } })}
        review
        layout="dock"
      />,
    );
    // 展示的是被回看的 trigger 报告（含其正文，而非新一轮实时流）
    expect(c.textContent).toContain('✗ 未通过 · 2 处问题');
    expect(c.textContent).toContain('零写盘被违反');
    // 绝不谎报「已冲线」，也不是实时泳道
    expect(c.textContent).not.toContain('已冲线');
    expect(c.textContent).not.toContain('对照最终方案复查执行改动');
    // 回看旧报告时 ⤢ 必须仍在（正文可放大；`zoomable` 里 `review ||` 那一项）
    expect(c.querySelector('svg.lucide-maximize2')).not.toBeNull();
  });
});

/**
 * 审计卡的走针必须与两端 rail **同口径**（阶段累积 AI 时间）—— 2026-09-30 评审发现。
 *
 * 旧实现只吃 `stageAt`（当前这段运行窗）：中断恢复后 `resume` 清 `stageAt`，
 * 这块表从 0:00 重走，而同屏 rail 与统计卡都显示累计值 → 同一阶段三块表三个数。
 * 用户同日问的「继续后 rail 时间就是继续后的时间，合理吗」正是同一口径问题。
 */
describe('AuditCard · 审计走针口径', () => {
  it('中断恢复后从**累计值**起算（不是从 0 重来）', async () => {
    // 审计阶段此前已累计 90s；resume 后 stageAt 刚起表 2s。
    // 旧实现只吃 stageAt → 显示 0:02，而同屏 rail/统计卡都显示累计值，
    // 同一阶段三块表三个数（2026-09-30 评审发现，与用户第③问同源）。
    const AUDITOR = 'sess-auditor-live';
    const raceVm = makeTestRaceViewModel(
      {
        id: 'r-live',
        stage: 'auditing',
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
        sessions: { auditor: AUDITOR },
        delivered: false,
        stats: { auditing: { durationMs: 90_000, inputTokens: 0, outputTokens: 0 } },
        stageAt: Date.now() - 2_000,
      },
      {},
      { sessionStatuses: { auditor: 'running' } },
    );
    useChatStore.setState({
      sessions: [
        {
          id: AUDITOR, engine: 'kimi', title: '独立审计', cwd: 'D:/repo', chatMode: 'work',
          modelId: 'k3-256k', permissionMode: 'default', planMode: true, status: 'running',
          createdAt: 1, updatedAt: 1, pinned: false, raceId: 'r-live',
        },
      ],
      ui: { [AUDITOR]: { hydrated: true, messages: [] } },
    } as never);

    const c = await mount(<AuditCard race={raceVm} layout="dock" />);

    // 累计 90s + 在飞 ~2s ≈ 1:32；旧实现只会显示 0:02
    expect(c.textContent ?? '').toMatch(/1:3\d/);
  });

  it('★ 审计员回合回 idle 但仍处于 bgDrainSessions / 后台任务运行中时，保持「进行中」不误显示「已停止」', async () => {
    const AUDITOR = 'sess-auditor-bgdrain';
    const raceVm = makeTestRaceViewModel(
      {
        id: 'r-bgdrain',
        stage: 'auditing',
        roles: { auditor: { engine: 'kimi', modelId: 'k3.1-pro' } },
        sessions: { auditor: AUDITOR },
        bgDrainSessions: [AUDITOR],
        delivered: false,
      },
      {},
      { sessionStatuses: { auditor: 'idle' } },
    );
    useChatStore.setState({
      sessions: [
        {
          id: AUDITOR, engine: 'kimi', title: '独立审计', cwd: 'D:/repo', chatMode: 'work',
          modelId: 'k3.1-pro', permissionMode: 'default', planMode: false, status: 'idle',
          createdAt: 1, updatedAt: 1, pinned: false, raceId: 'r-bgdrain',
        },
      ],
      ui: { [AUDITOR]: { hydrated: true, messages: [] } },
    } as never);

    const c = await mount(<AuditCard race={raceVm} layout="dock" />);

    expect(c.textContent).toContain('进行中');
    expect(c.textContent).not.toContain('已停止');
    expect(c.querySelector('svg.lucide-square')).not.toBeNull();
  });

  it('审计卡头按钮遵循「追加指令 → 调整角色 → 停止/重试 → 放大」统一顺序', async () => {
    const isBefore = (a: Element | null, b: Element | null): boolean =>
      Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    const AUDITOR = 'sess-auditor-order';
    const runningVm = makeTestRaceViewModel(
      {
        id: 'r-order',
        stage: 'auditing',
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
        sessions: { auditor: AUDITOR },
        delivered: false,
      },
      {},
      { sessionStatuses: { auditor: 'running' } },
    );
    useChatStore.setState({
      sessions: [
        {
          id: AUDITOR, engine: 'kimi', title: '独立审计', cwd: 'D:/repo', chatMode: 'work',
          modelId: 'k3-256k', permissionMode: 'default', planMode: true, status: 'running',
          createdAt: 1, updatedAt: 1, pinned: false, raceId: 'r-order',
        },
      ],
      ui: { [AUDITOR]: { hydrated: true, messages: [] } },
    } as never);

    const runningCard = await mount(<AuditCard race={runningVm} layout="dock" />);
    const steerBtn = runningCard.querySelector('button[aria-label="追加指令"]');
    const tuneBtn = runningCard.querySelector('button[aria-label="调整角色"]');
    const stopBtn = runningCard.querySelector('svg.lucide-square')?.closest('button') ?? null;
    const zoomBtn = runningCard.querySelector('svg.lucide-maximize2')?.closest('button') ?? null;
    expect(isBefore(steerBtn, tuneBtn)).toBe(true);
    expect(isBefore(tuneBtn, stopBtn)).toBe(true);
    expect(isBefore(stopBtn, zoomBtn)).toBe(true);

    const stoppedVm = makeTestRaceViewModel(
      {
        id: 'r-order',
        stage: 'auditing',
        roles: { auditor: { engine: 'kimi', modelId: 'k3-256k' } },
        sessions: { auditor: AUDITOR },
        delivered: false,
      },
      {},
      { sessionStatuses: { auditor: 'idle' } },
    );
    useChatStore.setState({
      sessions: [
        {
          id: AUDITOR, engine: 'kimi', title: '独立审计', cwd: 'D:/repo', chatMode: 'work',
          modelId: 'k3-256k', permissionMode: 'default', planMode: true, status: 'idle',
          createdAt: 1, updatedAt: 1, pinned: false, raceId: 'r-order',
        },
      ],
      ui: {
        [AUDITOR]: {
          hydrated: true,
          messages: [{ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'cancelled', createdAt: 5 }],
        },
      },
    } as never);

    const stoppedCard = await mount(<AuditCard race={stoppedVm} layout="dock" />);
    const stoppedTune = stoppedCard.querySelector('button[aria-label="调整角色"]');
    const retryBtn = stoppedCard.querySelector('svg.lucide-rotate-ccw')?.closest('button') ?? null;
    const stoppedZoom = stoppedCard.querySelector('svg.lucide-maximize2')?.closest('button') ?? null;
    expect(isBefore(stoppedTune, retryBtn)).toBe(true);
    expect(isBefore(retryBtn, stoppedZoom)).toBe(true);
  });

  it('执行阶段 BuilderSection 中止执行者需要二段原地确认（首次武装、3秒自动复位、二次确认才调用 cancelSession）', async () => {
    vi.useFakeTimers();
    const BUILDER_SID = 'sess-builder-confirm';
    const vm = makeTestRaceViewModel(
      {
        id: 'r-builder-confirm',
        stage: 'building',
        roles: { builder: { engine: 'codex', modelId: 'gpt-5' } },
        sessions: { builder: BUILDER_SID },
        delivered: false,
      },
      {},
      { sessionStatuses: { builder: 'running' } },
    );
    useChatStore.setState({
      sessions: [
        {
          id: BUILDER_SID, engine: 'codex', title: '执行者', cwd: 'D:/repo', chatMode: 'work',
          modelId: 'gpt-5', permissionMode: 'default', planMode: false, status: 'running',
          createdAt: 1, updatedAt: 1, pinned: false, raceId: 'r-builder-confirm',
        },
      ],
      ui: { [BUILDER_SID]: { hydrated: true, messages: [] } },
    } as never);

    const origStopRole = useRaceStore.getState().stopRole;
    const stopSpy = vi.fn().mockResolvedValue(true);
    useRaceStore.setState({ stopRole: stopSpy });
    try {
      const c = await mount(<BuilderSection race={vm} />);
      const stopBtn = c.querySelector('svg.lucide-square')?.closest('button') as HTMLButtonElement | null;
      expect(stopBtn).not.toBeNull();
      expect(stopBtn?.getAttribute('aria-label')).toContain('中止执行者');

      // 首次点击进入武装态，不调用 stopRole
      await act(async () => {
        stopBtn?.click();
      });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(stopBtn?.textContent).toContain('确认停止？');

      // 3 秒未确认自动复位
      await act(async () => {
        vi.advanceTimersByTime(3100);
      });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(stopBtn?.textContent).not.toContain('确认停止？');

      // 再次点击武装并在 3 秒内二次点击才调用 stopRole('builder')
      await act(async () => {
        stopBtn?.click();
      });
      expect(stopBtn?.textContent).toContain('确认停止？');
      await act(async () => {
        stopBtn?.click();
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith('builder');
    } finally {
      useRaceStore.setState({ stopRole: origStopRole });
      vi.useRealTimers();
    }
  });

  it('修复回环执行者活跃时平时无常驻提示；点击灰置放行后就地展开提示与「停止修复」，停稳后自动解锁', async () => {
    vi.useFakeTimers();
    const origOverride = useRaceStore.getState().overrideAudit;
    const origStopRole = useRaceStore.getState().stopRole;
    const overrideSpy = vi.fn().mockResolvedValue(true);
    const stopSpy = vi.fn().mockResolvedValue(true);
    useRaceStore.setState({ overrideAudit: overrideSpy, stopRole: stopSpy });

    const runningGroup = {
      id: 'r-override-guard',
      stage: 'repairing' as const,
      audit: failedAudit,
      repairRound: 1,
      maxRepairRounds: 3,
      roles: {
        builder: { engine: 'codex' as const, modelId: 'gpt-5' },
        auditor: { engine: 'kimi' as const, modelId: 'k3' },
      },
      sessions: { builder: 's-b-guard', auditor: 's-a-guard' },
      delivered: false,
    };

    try {
      const vmRunning = makeTestRaceViewModel(runningGroup, {}, { sessionStatuses: { builder: 'running', auditor: 'idle' } });
      const div = document.createElement('div');
      document.body.appendChild(div);
      const root = createRoot(div);
      roots.push(root);

      await act(async () => {
        root.render(<AuditCard race={vmRunning} layout="dock" />);
      });

      // 平时零常驻提示、无「停止修复」按钮
      expect(div.querySelector('[data-testid="race-override-repair-guard"]')).toBeNull();
      expect(div.textContent).not.toContain('停止修复');
      const findOverrideBtn = () =>
        Array.from(div.querySelectorAll('button')).find(
          (b) => b.textContent?.includes('接受当前实现并交付') || b.textContent?.includes('确认放行'),
        ) as HTMLButtonElement | undefined;

      const btn0 = findOverrideBtn();
      expect(btn0).toBeDefined();
      expect(btn0?.getAttribute('aria-disabled')).toBe('true');
      expect(btn0?.disabled).toBe(false);

      // 首次点击受阻的放行按钮：展开提示 + 「停止修复」，绝不进入确认放行或调用 overrideAudit
      await act(async () => {
        btn0?.click();
      });
      expect(overrideSpy).not.toHaveBeenCalled();
      expect(btn0?.textContent).not.toContain('确认放行');
      const guardEl = div.querySelector('[data-testid="race-override-repair-guard"]');
      expect(guardEl).not.toBeNull();
      expect(guardEl?.textContent).toContain('执行者正在修复中');
      const findStopRepairBtn = () =>
        Array.from(guardEl?.querySelectorAll('button') ?? []).find(
          (b) => b.textContent?.includes('停止修复') || b.textContent?.includes('确认停止'),
        ) as HTMLButtonElement | undefined;
      expect(findStopRepairBtn()).toBeDefined();

      // 点击「停止修复」两次（3s 二段确认）调用 stopRole('builder')
      await act(async () => {
        findStopRepairBtn()?.click();
      });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(findStopRepairBtn()?.textContent).toContain('确认停止？');
      await act(async () => {
        findStopRepairBtn()?.click();
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith('builder');

      // 执行者停稳后：提示自动收起，放行按钮解锁可二段确认交付
      const vmStopped = makeTestRaceViewModel(
        { ...runningGroup, interrupted: true },
        {},
        { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
      );
      await act(async () => {
        root.render(<AuditCard race={vmStopped} layout="dock" />);
      });
      expect(div.querySelector('[data-testid="race-override-repair-guard"]')).toBeNull();
      const btnUnlocked = findOverrideBtn();
      expect(btnUnlocked?.getAttribute('aria-disabled')).toBeNull();

      await act(async () => {
        btnUnlocked?.click();
      });
      expect(btnUnlocked?.textContent).toContain('确认放行？');
      await act(async () => {
        btnUnlocked?.click();
      });
      expect(overrideSpy).toHaveBeenCalledTimes(1);
    } finally {
      useRaceStore.setState({ overrideAudit: origOverride, stopRole: origStopRole });
      vi.useRealTimers();
    }
  });

  it('审计条目截断时显示 100+ 计数，未截断时显示精确数字', async () => {
    const exactIssues = Array.from({ length: 100 }, (_, i) => `问题 ${i + 1}`);
    const vmExact = makeTestRaceViewModel(
      {
        id: 'race-exact-100',
        stage: 'done',
        outcome: 'undelivered',
        delivered: false,
        audit: { passed: false, issues: exactIssues, body: '### 必须修复的问题' },
      },
      {},
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    const exactNode = await mount(<AuditCard race={vmExact} layout="done" />);
    expect(exactNode.textContent).toContain('✗ 未通过 · 100 处问题');
    expect(exactNode.textContent).not.toContain('100+');

    const vmTruncated = makeTestRaceViewModel(
      {
        id: 'race-trunc-100',
        stage: 'done',
        outcome: 'undelivered',
        delivered: false,
        audit: { passed: false, issues: exactIssues, issuesTruncated: true, body: '### 必须修复的问题' },
      },
      {},
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    const truncNode = await mount(<AuditCard race={vmTruncated} layout="done" />);
    expect(truncNode.textContent).toContain('✗ 未通过 · 100+ 处问题');
  });

  it('TOCTOU 被驳回后自动展开护栏；停止失败保留护栏；done+undelivered（canReopen）正常放行', async () => {
    const origOverride = useRaceStore.getState().overrideAudit;
    const origStopRole = useRaceStore.getState().stopRole;
    const origRaces = useRaceStore.getState().races;

    const baseGroup = {
      id: 'r-override-toctou',
      stage: 'repairing' as const,
      audit: failedAudit,
      repairRound: 1,
      maxRepairRounds: 3,
      roles: {
        builder: { engine: 'codex' as const, modelId: 'gpt-5' },
        auditor: { engine: 'kimi' as const, modelId: 'k3' },
      },
      sessions: { builder: 's-b-toctou', auditor: 's-a-toctou' },
      delivered: false,
    };
    const vmUnlocked = makeTestRaceViewModel(
      { ...baseGroup, interrupted: true },
      {},
      { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
    );
    const vmBlocked = makeTestRaceViewModel(
      baseGroup,
      {},
      { sessionStatuses: { builder: 'running', auditor: 'idle' } },
    );

    const stopSpy = vi.fn().mockResolvedValue(false);
    const overrideSpy = vi.fn().mockImplementation(async () => {
      useRaceStore.setState({ races: { ...origRaces, [vmBlocked.id]: vmBlocked } });
      return false;
    });
    useRaceStore.setState({
      overrideAudit: overrideSpy,
      stopRole: stopSpy,
      races: { ...origRaces, [vmUnlocked.id]: vmUnlocked },
    });

    const div = document.createElement('div');
    document.body.appendChild(div);
    const root = createRoot(div);
    roots.push(root);

    try {
      await act(async () => {
        root.render(<AuditCard race={vmUnlocked} layout="dock" />);
      });

      const findOverrideBtn = () =>
        Array.from(div.querySelectorAll('button')).find(
          (b) => b.textContent?.includes('接受当前实现并交付') || b.textContent?.includes('确认放行'),
        ) as HTMLButtonElement | undefined;

      // 1) 未阻断下二段确认 → 后端竞态驳回（store 刷新为运行态）→ 自动展开护栏
      await act(async () => {
        findOverrideBtn()?.click();
      });
      await act(async () => {
        findOverrideBtn()?.click();
      });
      expect(overrideSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.render(<AuditCard race={vmBlocked} layout="dock" />);
      });
      const guardEl = div.querySelector('[data-testid="race-override-repair-guard"]');
      expect(guardEl).not.toBeNull();

      // 2) 停止修复返回 false → 护栏保留
      const findStopBtn = () =>
        Array.from(guardEl?.querySelectorAll('button') ?? []).find(
          (b) => b.textContent?.includes('停止修复') || b.textContent?.includes('确认停止'),
        ) as HTMLButtonElement | undefined;
      await act(async () => {
        findStopBtn()?.click();
      });
      await act(async () => {
        findStopBtn()?.click();
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(div.querySelector('[data-testid="race-override-repair-guard"]')).not.toBeNull();

      // 3) done + undelivered（canReopen 终态）→ 无护栏阻断且可二段确认放行
      const overrideDone = vi.fn().mockResolvedValue(true);
      useRaceStore.setState({ overrideAudit: overrideDone });
      const vmDone = makeTestRaceViewModel(
        { ...baseGroup, stage: 'done', outcome: 'undelivered', delivered: false },
        {},
        { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
      );
      await act(async () => {
        root.render(<AuditCard race={vmDone} layout="done" />);
      });
      expect(div.querySelector('[data-testid="race-override-repair-guard"]')).toBeNull();
      expect(findOverrideBtn()?.getAttribute('aria-disabled')).toBeNull();
      await act(async () => {
        findOverrideBtn()?.click();
      });
      await act(async () => {
        findOverrideBtn()?.click();
      });
      expect(overrideDone).toHaveBeenCalledTimes(1);
    } finally {
      useRaceStore.setState({ overrideAudit: origOverride, stopRole: origStopRole, races: origRaces });
    }
  });

  it('P1-2: 桌面 store + AuditCard 在 workspace 写盘拒绝放行（含 error/closed）时露出工作区忙碌提示，done 时自动清掉', async () => {
    const origRaces = useRaceStore.getState().races;
    const origActiveId = useRaceStore.getState().activeRaceId;
    const origReject = useRaceStore.getState().overrideRejectNotice;
    const origRaceOverride = window.cyberslots?.raceOverrideAudit;
    const origRaceGet = window.cyberslots?.raceGet;

    const vmWs = makeTestRaceViewModel(
      {
        id: 'r-desktop-ws',
        stage: 'repairing',
        audit: failedAudit,
        repairRound: 1,
        maxRepairRounds: 3,
        roles: { builder: { engine: 'codex', modelId: 'gpt-5' }, auditor: { engine: 'kimi', modelId: 'k3' } },
        sessions: { builder: 's-b-ws', auditor: 's-a-ws' },
        delivered: false,
      },
      {},
      { sessionStatuses: { builder: 'error', auditor: 'idle' } },
    );

    const raceOverrideMock = vi.fn().mockRejectedValue(new Error('race_override_blocked_by_repair'));
    const raceGetMock = vi.fn().mockResolvedValue(vmWs);
    window.cyberslots = {
      ...window.cyberslots,
      raceOverrideAudit: raceOverrideMock,
      raceGet: raceGetMock,
    } as never;

    useRaceStore.setState({
      activeRaceId: vmWs.id,
      races: { ...origRaces, [vmWs.id]: vmWs },
      overrideRejectNotice: null,
    });

    try {
      const div = await mount(<AuditCard race={vmWs} layout="dock" />);
      const findOverrideBtn = () =>
        Array.from(div.querySelectorAll('button')).find(
          (b) => b.textContent?.includes('接受当前实现并交付') || b.textContent?.includes('确认放行'),
        ) as HTMLButtonElement | undefined;

      await act(async () => {
        findOverrideBtn()?.click();
      });
      await act(async () => {
        findOverrideBtn()?.click();
      });

      expect(raceOverrideMock).toHaveBeenCalledWith('r-desktop-ws');
      expect(raceGetMock).toHaveBeenCalledWith('r-desktop-ws');
      expect(useRaceStore.getState().overrideRejectNotice?.kind).toBe('blocked');
      const notice = div.querySelector('[data-testid="race-override-reject-notice"]');
      expect(notice).not.toBeNull();
      expect(notice?.textContent).toContain('工作区正在执行撤销或文件操作');
      expect(div.querySelector('[data-testid="race-override-repair-guard"]')).toBeNull();

      // 进入 done 后自动清理提示
      const vmDone = makeTestRaceViewModel(
        { id: vmWs.id, stage: 'done', outcome: 'overridden', audit: failedAudit, delivered: true },
        {},
        { sessionStatuses: { builder: 'idle', auditor: 'idle' } },
      );
      await act(async () => {
        useRaceStore.setState({ races: { ...origRaces, [vmWs.id]: vmDone } });
      });
      const div2 = await mount(<AuditCard race={vmDone} layout="done" />);
      expect(div2.querySelector('[data-testid="race-override-reject-notice"]')).toBeNull();
    } finally {
      window.cyberslots = {
        ...window.cyberslots,
        raceOverrideAudit: origRaceOverride,
        raceGet: origRaceGet,
      } as never;
      useRaceStore.setState({ activeRaceId: origActiveId, races: origRaces, overrideRejectNotice: origReject });
    }
  });

  it('修复回环与单路审计同屏时左右并列（lg:flex-row + full 高审计卡），纯执行保持单列居中', async () => {
    const repairVm = makeTestRaceViewModel(
      {
        id: 'r-split-repair',
        stage: 'repairing',
        repairRound: 1,
        audit: failedAudit,
        sessions: { builder: 'b-1', auditor: 'a-1' },
      },
      { bodies: { auditBody: '## 审计详情\n- 问题 1' } },
    );
    const repairEl = await mount(<BuilderSection race={repairVm} />);
    const split = repairEl.querySelector('[data-race-split="builder-audit"]') as HTMLElement | null;
    expect(split).not.toBeNull();
    expect(split!.className).toContain('max-w-[1320px]');
    expect(split!.className).toContain('lg:flex-row');
    const panes = Array.from(split!.children).filter((el) => el.tagName === 'DIV');
    expect(panes.length).toBeGreaterThanOrEqual(2);
    expect(panes[0]!.textContent).toContain('执行者');
    expect(panes[1]!.textContent).toContain('独立审计');
    expect((panes[0]!.firstElementChild as HTMLElement).className).toContain('rounded-2xl border border-line bg-bg-panel p-4');
    expect(panes[1]!.className).toContain('max-lg:max-h-[50%]');
    const auditCardEl = panes[1]!.firstElementChild as HTMLElement;
    expect(auditCardEl.className).toContain('flex-1');
    expect(auditCardEl.className).not.toContain('max-h-[50%]');

    const buildingVm = makeTestRaceViewModel({
      id: 'r-single-build',
      stage: 'building',
      sessions: { builder: 'b-1' },
    });
    const buildEl = await mount(<BuilderSection race={buildingVm} />);
    expect(buildEl.querySelector('[data-race-split="builder-audit"]')).toBeNull();
    expect((buildEl.firstElementChild as HTMLElement).className).toContain('max-w-3xl');
  });

  it('audit_repair 首轮审计无执行者会话时仅渲染单列 AuditCard，不出现空执行者左栏与已停止', async () => {
    const auditOnlyVm: RaceViewModel = {
      ...makeTestRaceViewModel({
        id: 'r-audit-only-round0',
        mode: 'audit_repair',
        stage: 'auditing',
        repairRound: 0,
        sessions: { auditor: 'a-only-1' },
      }),
      mode: 'audit_repair',
    };
    const el = await mount(<BuilderSection race={auditOnlyVm} />);
    expect(el.querySelector('[data-race-split="builder-audit"]')).toBeNull();
    expect((el.firstElementChild as HTMLElement).className).toContain('max-w-3xl');
    expect(el.textContent).toContain('独立审计');
    expect(el.textContent).not.toContain('执行者');
    expect(el.textContent).not.toContain('已停止');

    // 标准全流程 auditing 且存在执行者会话时保留左右分栏
    const standardAuditVm = makeTestRaceViewModel({
      id: 'r-standard-audit',
      mode: 'full',
      stage: 'auditing',
      sessions: { builder: 'b-1', auditor: 'a-1' },
    });
    const splitEl = await mount(<BuilderSection race={standardAuditVm} />);
    expect(splitEl.querySelector('[data-race-split="builder-audit"]')).not.toBeNull();
  });

  it('执行者拒绝全部审计意见：桌面顶部暖色裁决卡含理由与人工放行（去重下方审计卡），关闭后下方自动回显', async () => {
    const origActiveId = useRaceStore.getState().activeRaceId;
    const origRaces = useRaceStore.getState().races;
    const origDismissed = useRaceStore.getState().errorDismissed;
    const origOverride = useRaceStore.getState().overrideAudit;
    const overrideSpy = vi.fn().mockResolvedValue(true);

    const rejectedVm = makeTestRaceViewModel(
      {
        id: 'r-reject-desktop',
        stage: 'repairing',
        interrupted: true,
        error: '执行者拒绝全部审计意见，回合已停止，请人工介入',
        repairRound: 2,
        maxRepairRounds: 5,
        audit: failedAudit,
        delivered: false,
        sessions: { builder: 'b-1', auditor: 'a-1' },
      },
      { bodies: { auditBody: '## 审计详情\n- 问题 1' } },
      {
        sessionStatuses: { builder: 'idle', auditor: 'idle' },
        activities: { builder: '不同意全部问题：改动摘要不是本会话产出' },
      },
    );

    useRaceStore.setState({
      activeRaceId: rejectedVm.id,
      races: { [rejectedVm.id]: rejectedVm },
      errorDismissed: {},
      overrideAudit: overrideSpy,
    });
    try {
      const el = await mount(<RaceView raceId={rejectedVm.id} />);
      const banner = el.querySelector('[data-testid="desktop-builder-rejected-banner"]');
      expect(banner).not.toBeNull();
      expect(banner!.textContent).toContain('执行者拒绝全部审计意见，等你裁决');
      expect(banner!.textContent).toContain('不同意全部问题');
      expect(banner!.textContent).toContain('调整角色');
      expect(banner!.textContent).toContain('重试当前阶段');

      const findOverrides = () =>
        Array.from(el.querySelectorAll('button')).filter(
          (b) => b.textContent?.includes('接受当前实现并交付') || b.textContent?.includes('确认放行'),
        );
      // 仅顶部横幅显示一次，审计卡内不重复
      expect(findOverrides()).toHaveLength(1);
      expect(banner!.contains(findOverrides()[0]!)).toBe(true);

      // 3s 二段确认
      await act(async () => {
        findOverrides()[0]!.click();
      });
      expect(findOverrides()[0]!.textContent).toContain('确认放行？');
      expect(overrideSpy).not.toHaveBeenCalled();

      // 关闭横幅 → 下方审计卡自动回显人工放行按钮
      const closeBtn = banner!.querySelector('button[aria-label="关闭"]') as HTMLButtonElement;
      expect(closeBtn).not.toBeNull();
      await act(async () => {
        closeBtn.click();
      });
      expect(el.querySelector('[data-testid="desktop-builder-rejected-banner"]')).toBeNull();
      expect(findOverrides()).toHaveLength(1);
    } finally {
      useRaceStore.setState({
        activeRaceId: origActiveId,
        races: origRaces,
        errorDismissed: origDismissed,
        overrideAudit: origOverride,
      });
    }
  });
});
