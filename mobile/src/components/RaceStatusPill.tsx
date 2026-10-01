/**
 * MobileRaceStatusPill — 手机端输入卡上方的赛马状态横条（贴在输入框上方，比输入框小一点）。
 * 默认收起显示状态摘要，点击原地平滑展开成员态势网格，无需弹出抽屉。
 *
 * 数据源 = 桌面 race.list 投影（remoteStore.races）。手机端每 5s 静默
 * 轮询一次（P0，后续 race.updated 推送到达后改为事件驱动 + 兜底轮询）。
 */

import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ArrowLeft, ArrowUpRight, ChevronRight } from 'lucide-react';

import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { EngineIcon } from './EngineIcon';
import { BrandSpinner } from './BrandSpinner';
import { PlanetOrbit } from './PlanetOrbit';
import RaceArtifactSheet from './RaceArtifactSheet';
import type { OpenLocalFile } from './MobileMdLink';
import { haptics } from '../services/haptics';
import type { MobileMsgKey } from '../i18n/types';
import type {
  RemoteRaceGroup,
  RemoteRaceRole,
  RemoteRaceRoleView,
  RemoteRaceStage,
} from '../rpc/protocol';
import { fmtElapsedClock } from '@shared/format';
import { isTerminalStage, raceResumeDirectly, raceTerminalNeedsAttention, stageAccumulatedMs as stageElapsedMs } from '@shared/race';
import { formatRaceArtifactSnippet } from '@shared/selectionChips';
import { rpcErrorMessage } from '../rpc/errors';
export type MobileRaceTone = 'running' | 'attention' | 'error' | 'done';

export function findSessionRole(race: RemoteRaceGroup | undefined, sessionId: string): RemoteRaceRole | undefined {
  if (!race) return undefined;
  for (const [role, sid] of Object.entries(race.sessions)) {
    if (sid === sessionId) return role as RemoteRaceRole;
  }
  return undefined;
}

export function activeMobileRace(races: readonly RemoteRaceGroup[] | undefined, sessionId: string): RemoteRaceGroup | undefined {
  const list = (races ?? []).filter((r) => r.parentSessionId === sessionId || Object.values(r.sessions).includes(sessionId));
  if (!list.length) return undefined;

  // 1. 优先取未完成赛马（运行中/待决策/被打断等）
  const uncompleted = list.filter((r) => !isTerminalStage(r.stage) && r.stage !== 'config').sort((a, b) => b.updatedAt - a.updatedAt);
  if (uncompleted.length > 0) return uncompleted[0];

  // 2. 若当前会话本身是角色会话，即便已完成也返回（角色会话需要回跳赛马与宿主）
  const asRole = list.find((r) => Object.values(r.sessions).includes(sessionId));
  if (asRole) return asRole;

  // 3. 若最近一场赛马是意外终结（明确未交付 delivered === false），依然保留展示供回看排查
  const undelivered = list
    .filter((r) => isTerminalStage(r.stage) && r.delivered === false)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (undelivered.length > 0) return undelivered[0];

  // 4. 赛马完成后：宿主会话保留最近一场已产出最终方案的赛马，作为「最终方案」栏目展示供用户查看
  const doneWithPlan = list
    .filter((r) => isTerminalStage(r.stage) && (r.hasFinalPlan || (r.finalPlanVersion ?? 0) > 0))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (doneWithPlan.length > 0) return doneWithPlan[0];

  return undefined;
}

export function mobileRaceTone(race: RemoteRaceGroup): MobileRaceTone {
  if (race.error || Object.values(race.roleViews).some((v) => v?.status === 'error')) return 'error';
  // 终态未交付：只有「修复预算耗尽」才是 error 档（需要人决策）；用户中止
  // 是自己停的 → done 档。旧实现用裸 `!delivered` 把两者混为一谈。
  if (raceTerminalNeedsAttention(race)) return 'error';
  if (race.interrupted || race.awaitingDecision || race.awaitingFinalize) return 'attention';
  if (isTerminalStage(race.stage)) return 'done';
  return 'running';
}

export type MobileRaceTitleKey =
  | 'racePillRunning'
  | 'racePillDecision'
  | 'racePillFinalize'
  | 'racePillInterrupted'
  | 'racePillError'
  | 'racePillUndelivered'
  | 'racePillDone';

export function mobileRaceTitleKey(race: RemoteRaceGroup): MobileRaceTitleKey {
  if (race.error || Object.values(race.roleViews).some((v) => v?.status === 'error')) return 'racePillError';
  if (raceTerminalNeedsAttention(race)) return 'racePillUndelivered';
  if (isTerminalStage(race.stage)) return 'racePillDone';
  if (race.interrupted) return 'racePillInterrupted';
  if (race.awaitingDecision) return 'racePillDecision';
  if (race.awaitingFinalize) return 'racePillFinalize';
  return 'racePillRunning';
}

export function mobileRaceRolesForStage(race: RemoteRaceGroup, stage: RemoteRaceStage): RemoteRaceRole[] {
  const has = (r: RemoteRaceRole): boolean => !!race.roles[r];
  if (stage === 'planning' || stage === 'rebuttal') {
    return (['racerA', 'racerB', 'racerC'] as RemoteRaceRole[]).filter(
      (r) => has(r) && !race.eliminated?.includes(r),
    );
  }
    if (stage === 'judging') return (['preJudge', 'judge'] as RemoteRaceRole[]).filter(has);
  if (stage === 'building') return ['builder'];
  if (stage === 'auditing' || stage === 'repairing') return ['builder', 'auditor'];
  if (isTerminalStage(stage)) return (['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor'] as RemoteRaceRole[]).filter(has);
  return [];
}

/** 成员状态圆点：stopped 琥珀 / waiting 线色。
 *  （已冲线 finished 与进行中 running 严禁使用黄色状态圆点，彻底杜绝与应用内未读金点混淆）。 */
export function mobileMemberDotStyle(status: 'stopped' | 'waiting'): CSSProperties {
  return {
    width: 7,
    height: 7,
    borderRadius: 99,
    flexShrink: 0,
    background: status === 'stopped' ? 'var(--warn)' : 'var(--line)',
  };
}

export function mobileMemberStatus(
  view: RemoteRaceRoleView | undefined,
  hasSession: boolean,
): 'running' | 'finished' | 'stopped' | 'waiting' {
  if (view?.finished) return 'finished';
  if (!view?.active) return 'waiting';
  if (!hasSession) return 'waiting';
  if (view.status === undefined || view.status === 'starting' || view.status === 'running' || view.status === 'awaiting') {
    return 'running';
  }
  return 'stopped';
}

/** 首页会话卡的赛马状态提示（与桌面侧栏 RowIndicator 同口径）：
 *  宿主会话有赛马在进行 → 'running'；等待采纳决策/定稿 → 'awaiting'（优先于 running）；
 *  被打断 / 已完成 / 配置中 → null（不占状态位）。 */
export function mobileRaceHintForSession(
  races: readonly RemoteRaceGroup[] | undefined,
  sessionId: string,
): 'awaiting' | 'running' | null {
  let running = false;
  for (const r of races ?? []) {
    if (r.parentSessionId !== sessionId) continue;
    if (isTerminalStage(r.stage) || r.stage === 'config') continue;
    if (r.awaitingDecision || r.awaitingFinalize) return 'awaiting';
    if (!r.interrupted) running = true;
  }
  return running ? 'running' : null;
}

/** 赛马对宿主会话的排序信号（首页列表排序期消费）。 */
export interface RaceSortSignal {
  /** 梯队提示：与卡片状态图标 / 桌面 RowIndicator 同口径（mobileRaceHintForSession）。 */
  hint: 'running' | 'awaiting' | null;
  /** 赛马最近活动时刻 = max(名下各赛马 activeAt ?? updatedAt)；无数据时 0。 */
  activeAt: number;
}

/**
 * 宿主 id -> 排序信号。手机端 session.list 按 `isRemoteVisible` 滤掉赛马角色会话，
 * 家族时间戳冒泡缺「角色会话 -> 宿主」这条边（桌面靠 linkRaceRoleFamilies 的真实
 * parentId 挂接）—— 本函数用投影字段合成等价信号，让赛马在跑的宿主在「最近活跃」
 * 排序里被顶起、在「进行中优先」里进对应梯队。
 * hint 判定复用 mobileRaceHintForSession，与卡片状态图标严格同源。
 */
export function raceHostSignals(
  races: readonly RemoteRaceGroup[] | undefined,
): Map<string, RaceSortSignal> {
  const list = races ?? [];
  const hosts = new Set<string>();
  for (const r of list) if (r.parentSessionId) hosts.add(r.parentSessionId);
  const map = new Map<string, RaceSortSignal>();
  for (const hostId of hosts) {
    let activeAt = 0;
    for (const r of list) {
      if (r.parentSessionId !== hostId) continue;
      activeAt = Math.max(activeAt, r.activeAt ?? r.updatedAt);
    }
    map.set(hostId, { hint: mobileRaceHintForSession(list, hostId), activeAt });
  }
  return map;
}

const STAGE_KEY: Record<RemoteRaceStage, MobileMsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

/** 角色名 i18n key（RacePage / RaceLaneSheet 共用出口）。 */
export const MOBILE_ROLE_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};

/** 角色徽标短名键（与桌面 `raceRoleShortKey` 同源同值）。**严禁 `t(MOBILE_ROLE_KEYS[r]).slice(-1)`**
 *  —— 中文全名取末字会得到「者」（执行者）/「计」（审计）这类无意义残字
 *  （2026-09-30 用户报障「『者』是啥，显示不全啊」）。 */
export const MOBILE_ROLE_SHORT_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleShortRacerA',
  racerB: 'raceRoleShortRacerB',
  racerC: 'raceRoleShortRacerC',
  judge: 'raceRoleShortJudge',
  builder: 'raceRoleShortBuilder',
  auditor: 'raceRoleShortAuditor',
  preJudge: 'raceRoleShortPreJudge',
};

const EMPTY_RACES: RemoteRaceGroup[] = [];

/** 赛马图标圆片（运行态挂载行星引力星轨公转绕转动效，无独立状态圆点） */
function RaceHorseOrbitIcon({
  running,
  tone,
  interrupted,
}: {
  running: boolean;
  tone: MobileRaceTone;
  interrupted?: boolean;
}): JSX.Element {
  return (
    <span
      className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
        running ? 'ring-1 ring-accent/35 shadow-sm' : ''
      }`}
      style={{
        background: running
          ? 'color-mix(in srgb, var(--accent) 14%, var(--bg-hover))'
          : 'var(--bg-hover)',
      }}
      aria-hidden
    >
      <span className="text-[12px] leading-none select-none">🏇</span>
      {running ? (
        <PlanetOrbit targetSize={24} orbitRadius={14} />
      ) : tone === 'error' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-err ring-1 ring-bg-panel" />
      ) : interrupted ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warn ring-1 ring-bg-panel" />
      ) : tone === 'attention' ? (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-accent animate-pulse ring-1 ring-bg-panel" />
      ) : null}
    </span>
  );
}

export default function MobileRaceStatusPill({ sessionId, onOpenFile }: {
  sessionId: string;
  /** 最终方案抽屉里的本地文件链接出口（宿主会话文件预览）；未传则链接不外跳、不动作。 */
  onOpenFile?: OpenLocalFile;
}): JSX.Element | null {
  const t = useT();
  const races = useRemoteStore((s) => s.races ?? EMPTY_RACES);
  const refreshRaces = useRemoteStore((s) => s.refreshRaces);
  const resumeRace = useRemoteStore((s) => s.resumeRace);
  const showToast = useRemoteStore((s) => s.showToast);
  const [open, setOpen] = useState(false);
  const [viewPlan, setViewPlan] = useState(false);

  const race = useMemo(() => activeMobileRace(races, sessionId), [races, sessionId]);

  // P0 轮询：5s 一次。race.updated 推送接入后改为事件驱动，轮询降为 30s 兜底。
  useEffect(() => {
    void refreshRaces(sessionId);
    const timer = window.setInterval(() => void refreshRaces(sessionId), 5000);
    return () => window.clearInterval(timer);
  }, [sessionId, refreshRaces]);

  useEffect(() => {
    if (!race) setOpen(false);
  }, [race?.id]);

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // 走针只在有 AI 在跑时启动（stageAt 为空 = 等人工/无在飞回合 → 停表）。
    if (!race || race.interrupted || race.stageAt == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [race, race?.interrupted, race?.stageAt]);

  // 当前会话在赛马里的角色槽位：hook 必须在 early return 之前无条件执行（React Hook 规则）。
  const currentRole = useMemo(() => (race ? findSessionRole(race, sessionId) : null), [race, sessionId]);
  // 一键继续的在途态：同 hook 规则，必须在 `if (!race) return null` 之前声明。
  const [resuming, setResuming] = useState(false);

  if (!race) return null;

  const handleQuote = (text: string, title: string) => {
    const snippet = formatRaceArtifactSnippet(title, text);
    const cur = useRemoteStore.getState().drafts[sessionId] ?? '';
    const next = cur ? `${cur}\n\n${snippet}\n` : `${snippet}\n`;
    useRemoteStore.getState().setDraft(sessionId, next);
    showToast(t('raceQuotedToChat'));
  };

  const tone = mobileRaceTone(race);
  const stageLabel = currentRole
    ? t('raceRoleSessionBanner', { role: t(MOBILE_ROLE_KEYS[currentRole]) })
    : tone === 'error'
      // 判据与 mobileRaceTitleKey 同源（该函数此前只有单测在调，组件内是另
      // 一份手写内联链 —— 两份口径迟早分叉）。这里按 key 取文案，消掉重复。
      ? t(mobileRaceTitleKey(race))
      : race.interrupted
        ? t('racePillStopped')
        : race.awaitingDecision || race.awaitingFinalize
          ? t('raceStageJudging')
          : race.stage === 'planning'
            ? race.roles?.racerC
              ? t('raceStagePlanningThree')
              : t('raceStagePlanning')
            : race.stage === 'building' && race.repairRound
              ? t('raceStageRepairing')
              : isTerminalStage(race.stage)
                ? race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0
                  ? `${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`
                  : t('raceStageDone')
                : t(STAGE_KEY[race.stage] ?? 'raceStagePlanning');
  // 走针口径 = **本阶段累积的 AI 运行时间**（与桌面同源，见桌面 RaceStatusPill 的
  // 长注释）：已结算累计 `stats[stage].durationMs` + 在飞窗实时增量。两者不重叠
  // （窗口关闭时既已入账、stageAt 也清空），故相加不重复计数；人工等待自然停表。
  const stageAccumulatedMs = stageElapsedMs(race.stats, race.stage);
  const liveMs = race.stageAt != null ? Math.max(0, now - race.stageAt) : 0;
  const elapsedMs = stageAccumulatedMs + liveMs;
  const elapsed = elapsedMs > 0 ? fmtElapsedClock(elapsedMs) : null;
  const roles = mobileRaceRolesForStage(race, race.stage);
  const isDonePlan = isTerminalStage(race.stage) && (race.hasFinalPlan || (race.finalPlanVersion ?? 0) > 0);

  const handleOpenRace = (): void => {
    haptics.impact('light');
    location.hash = `race/${race.id}`;
  };

  const handleRowClick = (): void => {
    haptics.impact('light');
    if (isDonePlan) {
      setViewPlan(true);
    } else {
      setOpen((v) => !v);
    }
  };

  const handleBackToHost = (): void => {
    haptics.impact('light');
    if (race.parentSessionId) location.hash = `session/${race.parentSessionId}`;
  };

  // 一键继续：被打断且停在可重跑阶段时就地 resume，不再需要进赛马页点第二次。
  // 判据走 @shared/race 单一真源（与桌面 RaceStatusPill 同口径）。
  //
  // 与桌面的一处**刻意不对称**（勿当 bug 修掉）：桌面在错误档（`errors[raceId]`
  // 有值）时把按钮让给「去处理」，因为那个按钮是**同一个**、文案必须与行为同档；
  // 手机端的「继续」是**独立新增**的按钮，文案恒为「继续」、行为恒为 resume，
  // 不存在标签/行为分叉。错误档在场时它仍然可用 —— `race.resume` 正是
  // RacePage 错误横幅上「重试当前阶段」的同一动作，隐藏它反而少一条恢复路径。
  const canResumeDirectly = raceResumeDirectly(race);
  const handleResume = (): void => {
    if (resuming) return;
    haptics.impact('light');
    setResuming(true);
    void resumeRace(race.id)
      .then(() => showToast(t('racePageResume')))
      .catch((err) => showToast(rpcErrorMessage(err, t('raceDecisionError'))))
      .finally(() => setResuming(false));
  };

  return (
    <div className="bg-bg-panel">
      <div className="flex items-center gap-1.5 px-3 py-1.5 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <button
          type="button"
          onClick={handleRowClick}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          <ChevronRight
            size={12}
            className={`shrink-0 text-ink-faint transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <RaceHorseOrbitIcon
            running={tone === 'running' && !race.interrupted}
            tone={tone}
            interrupted={!!race.interrupted}
          />

          {/* 任务标题优先展示：独占横向主要视口 */}
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
            {race.prompt}
          </span>

          {/* 右侧展示当前环节名或角色身份 */}
          <span
            className="shrink-0 text-[11px] font-medium"
            style={{
              color:
                tone === 'error'
                  ? 'var(--err)'
                  : race.interrupted
                    ? 'var(--warn)'
                    : tone === 'attention'
                      ? 'var(--accent)'
                      : 'var(--accent)',
            }}
          >
            {stageLabel}
          </span>

          {elapsed != null && (
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-faint">
              {elapsed}
            </span>
          )}
        </button>
        {/* 角色会话支持一键返回发起该赛马的宿主对话 */}
        {currentRole && race.parentSessionId && (
          <button
            type="button"
            aria-label={t('racePillBackToHost')}
            onClick={handleBackToHost}
            className="flex h-5 items-center gap-0.5 shrink-0 px-1 rounded text-[10px] active:bg-bg-hover"
            style={{ color: 'var(--ink-faint)', border: '1px solid var(--line)' }}
          >
            <ArrowLeft size={11} />
            <span>{t('racePillBackToHost')}</span>
          </button>
        )}
        {/* 一键继续：被打断时就地 resume，不必进赛马页点第二次（与桌面横条同款）。
            其余状态仍走「查看赛马」进页面在环节上下文里操作。 */}
        {canResumeDirectly && (
          <button
            type="button"
            aria-label={t('racePageResume')}
            onClick={handleResume}
            disabled={resuming}
            className="flex h-5 shrink-0 items-center gap-1 rounded bg-accent px-2 text-[10.5px] font-semibold text-white transition active:scale-95 disabled:opacity-60"
          >
            {resuming && <BrandSpinner size={10} color="#fff" />}
            {t('racePageResume')}
          </button>
        )}
        <button
          type="button"
          aria-label={t('racePillOpen')}
          onClick={handleOpenRace}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded active:bg-bg-hover"
          style={{ color: 'var(--ink-faint)' }}
        >
          <ArrowUpRight size={13} />
        </button>
      </div>

      {/* 原地展开：使用 collapsible 机制 */}
      <div className={`collapsible ${open ? 'open' : ''}`}>
        <div>
          <div className="space-y-1 px-3 pb-2 pt-1 border-t" style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}>
            {roles.map((role) => {
              const view = race.roleViews[role];
              const cfg = race.roles[role];
              const hasSession = !!race.sessions[role];
              const status = mobileMemberStatus(view, hasSession);
              const statusText =
                status === 'finished'
                  ? `${t('racePillFinished')} 🏁`
                  : status === 'running'
                    ? t('racePillRunningShort')
                    : status === 'stopped'
                      ? t('racePillStopped')
                      : t('racePillWaiting');
              return (
                <div
                  key={role}
                  onClick={handleOpenRace}
                  className="flex items-center gap-2 rounded-lg px-2 py-1 text-[11px] active:bg-bg-hover cursor-pointer"
                >
                  <span
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold"
                    style={{
                      border: '1px solid var(--line)',
                      background: 'var(--bg-input)',
                      color: status === 'finished' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-soft)',
                    }}
                  >
                    {t(MOBILE_ROLE_SHORT_KEYS[role])}
                  </span>
                  {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
                  <span className="shrink-0 font-semibold" style={{ color: 'var(--ink)' }}>
                    {t(MOBILE_ROLE_KEYS[role])}
                  </span>
                  <span
                    className="shrink-0 text-[10px]"
                    style={{
                      color: status === 'running' ? 'var(--accent)' : status === 'stopped' ? 'var(--warn)' : 'var(--ink-faint)',
                      fontWeight: status === 'running' ? 500 : 400,
                    }}
                  >
                    {statusText}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[10px]" style={{ color: 'var(--ink-faint)' }}>
                    {view?.activity ?? ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 最终方案查看器抽屉 */}
      {isDonePlan && (
        <RaceArtifactSheet
          race={race}
          raceId={race.id}
          kind={viewPlan ? 'finalPlan' : null}
          title={`${t('raceFinalPlanTitle')}${race.finalPlanVersion ? ` v${race.finalPlanVersion}` : ''}`}
          roleConfig={race.roles.judge}
          onQuote={handleQuote}
          onClose={() => setViewPlan(false)}
          onOpenFile={onOpenFile}
        />
      )}
    </div>
  );
}
