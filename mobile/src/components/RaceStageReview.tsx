/**
 * RaceStageReview — 移动端赛马历史环节只读回看视图 + 统一角色卡（MobileRaceRoleCard）。
 *
 * - MobileRaceRoleCard 收口赛马角色卡渲染（现场 `RacePage` 与回看 `RaceStageReview` 共用，避免双份实现）。
 * - RaceStageReview 按阶段分流呈现只读快照：
 *   planning / rebuttal → 选手角色卡 + 本环节产物芯片；
 *   judging → 初审摘要（只读）+ 最终方案（只读）+ 裁判角色卡；
 *   building → 执行者角色卡 + 最终方案芯片；
 *   auditing → 审计/执行角色卡 + 只读审计结论卡；
 *   repairing → 修复回环逐轮选择器 + 轮次表态/耗时 + 该轮执行者卡（带消息锚点切片）+ 触发审计卡。
 *
 * R8 边界：仅消费只读投影 `RaceViewModel` 与纯视图派生，禁止导入 `RaceGroup` / `RemoteRaceGroup` / 状态派生真源。
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronRight, Eye, Maximize2, RotateCcw, Scissors, SlidersHorizontal, Trash2 } from 'lucide-react';

import { engineRoleModelLabel, raceModelDisplayLabelForPair, raceRoleDisplayModelLabel } from '@shared/claudeModelLabels';
import { fmtCost, fmtElapsed, fmtTokens } from '@shared/format';
import { hasAuditBody, type RaceRole, type RaceStage } from '@shared/race';
import type { RaceMemberStatus } from '@shared/raceMemberStatus';
import { resolveRaceRoleDisplayStatus } from '@shared/raceRoleState';
import { raceArtifactCacheKey } from '@shared/raceArtifactCacheKey';
import { RACE_CONFIRM_ARMED_TIMEOUT_MS, type RaceConfirmMode } from '@shared/raceSpec';
import {
  pitRolesForStageView,
  resolveRaceAdoptRacer,
  roleStatusForStageView,
  type RaceTerminalRoleState,
  type RaceViewModel,
} from '@shared/raceViewModel';
import { useArmedConfirm } from '@shared-ui/hooks/useArmedConfirm';
import { useI18nStore, useT } from '../i18n';
import type { MobileMsgKey } from '../i18n/types';
import type { RemoteRaceArtifactKind } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { MdShell } from './MdBody';
import { PlanetOrbit } from './PlanetOrbit';
import RaceAuditCard from './RaceAuditCard';
import { RaceRoleElapsed } from './RaceRoleElapsed';
import { StopRoleButton } from './RaceStopRoleButton';
import { mobileRoleDisplayText, mobileTerminalRoleDisplayText } from './RaceStatusPill';

export const ROLE_KEYS: Record<RaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  auditor2: 'raceRoleAuditor2',
  auditor3: 'raceRoleAuditor3',
  preJudge: 'raceRolePreJudge',
};

const STRATEGY_KEYS: Record<string, MobileMsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
};

const STAGE_KEYS: Record<RaceStage, MobileMsgKey> = {
  config: 'raceStageConfig',
  planning: 'raceStagePlanning',
  rebuttal: 'raceStageRebuttal',
  judging: 'raceStageJudging',
  building: 'raceStageBuilding',
  auditing: 'raceStageAuditing',
  repairing: 'raceStageRepairing',
  done: 'raceStageDone',
};

function mobileStageLabel(
  t: (key: MobileMsgKey, params?: Record<string, string | number>) => string,
  stage: RaceStage,
  hasRacerC: boolean,
): string {
  if (stage === 'planning' && hasRacerC) return t('raceStagePlanningThree');
  return t(STAGE_KEYS[stage]);
}

/** ✂ 剔除选手：二段确认（武装 3s 自动复位，同桌面 EliminateButton 交互）。
 *  剔除不可逆，由父级保证仅在允许窗口内渲染。 */
export function EliminateLaneButton({
  onConfirm,
  isDesignatedTarget = false,
  confirmMode = 'two-step-3s',
  resetKey,
}: {
  onConfirm: () => void;
  isDesignatedTarget?: boolean;
  confirmMode?: RaceConfirmMode;
  resetKey?: string;
}): JSX.Element {
  const t = useT();
  const { armed, trigger } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode,
    resetKey,
    onConfirm,
  });
  const label = armed
    ? isDesignatedTarget
      ? t('raceEliminateDesignatedArmed')
      : t('raceEliminateArmed')
    : t('raceEliminate');
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        trigger();
      }}
      aria-label={label}
      title={isDesignatedTarget ? t('raceEliminateDesignatedWarn') : label}
      className="flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px]"
      style={armed ? { background: 'var(--err)', color: '#fff' } : { border: '1px solid var(--line)', color: 'var(--ink-faint)' }}
    >
      <Scissors size={10} /> {label}
    </button>
  );
}

/** 单角色/单环节停止按钮由 RaceStopRoleButton 单一实现，此处重导出保持外部导入路径兼容。 */
export { StopRoleButton };

/** 角色卡动作钮（停止/重试/换角色）：触屏无 hover 必须常驻（契约 346），
 *  28px 热区；stopPropagation 防触发整卡的「打开执行过程」。 */
export function RoleActionButton({
  label,
  onClick,
  danger = false,
  children,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition active:scale-90 ${
        danger ? 'text-ink-faint active:bg-err/10 active:text-err' : 'text-ink-faint active:bg-bg-hover active:text-ink'
      }`}
    >
      {children}
    </button>
  );
}

/** 角色卡预估费用：紧随 token 数量。
 *  - `≈` = 估算值；`≥` = 有模型未匹配费率，仅报下限；金额恒由主进程下发 USD，
 *    端内按设置币种折算（与用量页 / 赛马统计卡同口径，契约 376）。
 *  - `fmtCost` 已用 `<¥0.07` / `<$0.01` 表达极小额时**不再叠前缀**。 */
export function RoleCost({
  costUsd,
  costPartial,
  currency,
  cnyRate,
}: {
  costUsd?: number;
  costPartial?: boolean;
  currency: 'usd' | 'cny';
  cnyRate: number;
}): JSX.Element | null {
  if (!((costUsd ?? 0) > 0)) return null;
  const text = fmtCost(costUsd ?? 0, currency, cnyRate);
  const mark = costPartial ? '≥' : text.startsWith('<') ? '' : '≈';
  return (
    <span data-testid="race-role-cost" className="inline-flex items-center gap-1 whitespace-nowrap">
      {mark && <span className="font-semibold text-ink-soft">{mark}</span>}
      <span>{text}</span>
    </span>
  );
}

/** 选手与实施角色引擎图标圆片（运行态挂载行星引力公转星轨 Loading 动效） */
export function RacerEngineBadge({
  engine,
  status,
  awaiting = false,
}: {
  engine?: string;
  status: RaceMemberStatus;
  awaiting?: boolean;
}): JSX.Element | null {
  if (!engine) return null;
  const isRunning = status === 'running' && !awaiting;
  return (
    <span
      className={`relative flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-all duration-300 ${
        isRunning ? 'ring-1 ring-accent/35 shadow-sm' : ''
      }`}
      style={{
        background: isRunning
          ? 'color-mix(in srgb, var(--accent) 12%, var(--bg-hover))'
          : 'var(--bg-hover)',
      }}
      aria-hidden
    >
      <EngineIcon engine={engine} size={14} className="shrink-0" />
      {isRunning && <PlanetOrbit orbitRadius={14} starSizes={[3.2, 2.6, 2.0]} />}
      {(status === 'stopped' || awaiting) && (
        <span className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warn ring-1 ring-bg-panel" />
      )}
    </span>
  );
}

export interface MobileRaceRoleCardProps {
  race: RaceViewModel<string>;
  role: RaceRole;
  /** 可选显示名覆盖（多审计槽位显示解析后的角色预设名）。 */
  roleLabelOverride?: string;
  readOnly?: boolean;
  viewStage?: RaceStage;
  statusOverride?: RaceMemberStatus;
  awaitingApproval?: boolean;
  isWinner?: boolean;
  isDesignatedTarget?: boolean;
  eliminateConfirmMode?: RaceConfirmMode;
  canStop?: boolean;
  canRetry?: boolean;
  canTune?: boolean;
  canEliminate?: boolean;
  /** 故障审计槽位 3s 武装移除（方案 A：严格限定无有效裁决的故障槽位）。 */
  canEliminateFaultAuditor?: boolean;
  eliminateFaultConfirmMode?: RaceConfirmMode;
  /** 槽位故障横幅文案（如失败/停止/滞留/无裁决）。 */
  faultBannerText?: string;
  onStop?: () => void;
  onRetry?: () => void;
  onTune?: () => void;
  onEliminate?: () => void;
  onEliminateFaultAuditor?: () => void;
  currency?: 'usd' | 'cny';
  cnyRate?: number;
  onOpen: () => void;
}

function FaultRemoveRoleButton({
  confirmMode = 'two-step-3s',
  resetKey,
  onConfirm,
}: {
  confirmMode?: RaceConfirmMode;
  resetKey: string;
  onConfirm: () => void;
}): JSX.Element {
  const t = useT();
  const { armed, trigger } = useArmedConfirm({
    timeoutMs: RACE_CONFIRM_ARMED_TIMEOUT_MS,
    confirmMode,
    resetKey,
    onConfirm,
  });
  return (
    <button
      type="button"
      data-mobile-audit-eliminate=""
      aria-label={armed ? t('raceAuditEliminateArmedTitle') : t('raceAuditEliminateTitle')}
      onClick={(e) => {
        e.stopPropagation();
        trigger();
      }}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition active:scale-90 ${
        armed ? 'bg-err/15 text-err' : 'text-ink-faint active:bg-err/10 active:text-err'
      }`}
    >
      <Trash2 size={14} />
    </button>
  );
}

/** 统一角色卡片：现场（RacePage）与只读回看（RaceStageReview）共用同一份渲染实现。 */
export function MobileRaceRoleCard({
  race,
  role,
  roleLabelOverride,
  readOnly = false,
  viewStage,
  statusOverride,
  awaitingApproval = false,
  isWinner = false,
  isDesignatedTarget = false,
  eliminateConfirmMode,
  canStop = false,
  canRetry = false,
  canTune = false,
  canEliminate = false,
  canEliminateFaultAuditor = false,
  eliminateFaultConfirmMode,
  faultBannerText,
  onStop,
  onRetry,
  onTune,
  onEliminate,
  onEliminateFaultAuditor,
  currency = 'usd',
  cnyRate = 7.2,
  onOpen,
}: MobileRaceRoleCardProps): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const view = race.roleViews[role];
  const cfg = race.roles[role];
  const hasSession = view?.hasSession ?? Boolean(race.sessions[role]);
  const targetStage = viewStage ?? race.stage;

  const status: RaceMemberStatus = statusOverride
    ? statusOverride
    : readOnly || viewStage
      ? (() => {
          const rawStatus = roleStatusForStageView(race, role, targetStage);
          return rawStatus === 'done' ? 'finished' : rawStatus;
        })()
      : view?.memberStatus ?? (hasSession ? 'stopped' : 'waiting');

  const terminalState: RaceTerminalRoleState | undefined =
    !readOnly && !viewStage && !statusOverride && race.stage === 'done'
      ? view?.terminalRoleState
      : undefined;
  const isSkipped = terminalState === 'skipped';
  const isTerminalStopped = terminalState === 'stopped';
  const isAwaitingApproval = awaitingApproval && !readOnly && !viewStage;
  const badgeStatus: RaceMemberStatus = isTerminalStopped ? 'stopped' : isSkipped ? 'waiting' : status;

  const displayStage = readOnly || viewStage ? (status === 'finished' ? 'done' : targetStage) : race.stage;
  const displayStatus = resolveRaceRoleDisplayStatus({
    role,
    stage: displayStage,
    repairRound: race.repairRound,
    status,
  });
  const statusText = isAwaitingApproval
    ? t('pendingApprovalItem')
    : terminalState
      ? mobileTerminalRoleDisplayText(t, terminalState)
      : mobileRoleDisplayText(t, displayStatus);
  const statusColor = isAwaitingApproval
    ? 'var(--warn)'
    : status === 'running'
      ? 'var(--accent)'
      : isTerminalStopped || (!terminalState && status === 'stopped')
        ? 'var(--warn)'
        : 'var(--ink-faint)';
  const steers = !readOnly ? view?.pendingSteers : undefined;
  const waitN = steers?.filter((s) => s.status === 'accepted' || s.status === 'queued_after_turn').length ?? 0;
  const retN = steers?.filter((s) => s.status === 'returned').length ?? 0;
  const showElapsed = !isSkipped && (!readOnly || (targetStage === race.stage && statusOverride === undefined));

  return (
    <div
      onClick={isSkipped ? undefined : onOpen}
      aria-disabled={isSkipped || undefined}
      data-terminal-state={terminalState}
      data-race-role-card={role}
      data-awaiting-approval={isAwaitingApproval || undefined}
      className={`w-full rounded-2xl border p-3 text-left transition ${
        isSkipped ? 'cursor-default opacity-60' : 'cursor-pointer active:scale-[0.99]'
      }`}
      style={{
        borderColor: isAwaitingApproval
          ? 'color-mix(in srgb, var(--warn) 38%, var(--line))'
          : isWinner
            ? 'color-mix(in srgb, var(--accent) 30%, var(--line))'
            : 'var(--line)',
        background: isAwaitingApproval ? 'color-mix(in srgb, var(--warn) 5%, var(--bg-panel))' : 'var(--bg-panel)',
      }}
    >
      <div className="flex items-center gap-2">
        <RacerEngineBadge engine={cfg?.engine} status={badgeStatus} awaiting={isAwaitingApproval} />
        <span className="shrink-0 text-[13px] font-semibold leading-none" style={{ color: 'var(--ink)' }}>
          {roleLabelOverride ?? t(ROLE_KEYS[role])}
        </span>
        {/* 型号名吸收全部剩余宽度、只在真正放不下时才省略：同排其余项一律 shrink-0。 */}
        {cfg?.modelId && (
          <span className="min-w-0 truncate text-[10.5px] font-mono leading-[1.2] text-ink-faint">
            {raceRoleDisplayModelLabel(cfg.engine, cfg.modelId, race.roleViews[role]?.displayModelLabel, race.modelLabels, locale, { short: true })}
          </span>
        )}
        {isWinner && (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-accent"
            style={{ background: 'var(--accent-soft)' }}
          >
            {t('raceWinnerBadge')}
          </span>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {!readOnly && canEliminate && onEliminate && (
            <EliminateLaneButton
              isDesignatedTarget={isDesignatedTarget}
              confirmMode={eliminateConfirmMode}
              resetKey={`${race.id}:${race.stage}:${role}`}
              onConfirm={onEliminate}
            />
          )}
          <span
            className="whitespace-nowrap text-[10.5px] leading-none"
            style={{ color: statusColor }}
          >
            {statusText}
          </span>
          {showElapsed && (
            <RaceRoleElapsed
              raceId={race.id}
              stage={race.stage}
              role={role}
              view={view}
              running={status === 'running' && !isAwaitingApproval}
            />
          )}
        </div>
      </div>

      {view?.activity && (
        <div
          className={`mt-1.5 text-[11px] font-sans ${status === 'running' ? 'line-clamp-2 min-h-8 leading-4 pb-[2px]' : 'truncate'}`}
          style={{ color: 'var(--ink-soft)' }}
        >
          {view.activity}
        </div>
      )}

      {steers && steers.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {waitN > 0 && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
              style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}
            >
              {t('raceRoleSteerWaiting', { n: waitN })}
            </span>
          )}
          {retN > 0 && (
            <span
              className="rounded px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                background: 'color-mix(in srgb, var(--warn) 16%, transparent)',
                color: 'var(--warn)',
              }}
            >
              {t('raceRoleSteerReturned', { n: retN })}
            </span>
          )}
        </div>
      )}

      {view && (view.inputTokens != null || view.outputTokens != null || (view.costUsd ?? 0) > 0) && (
        <div
          className="mt-1.5 inline-flex items-center gap-x-4 font-mono text-[10.5px] tabular-nums"
          style={{ color: 'var(--ink-faint)' }}
        >
          <span className="inline-flex items-center gap-1">
            <span className="font-semibold text-ink-soft">↑</span>
            <span>{fmtTokens(view.inputTokens)}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="font-semibold text-ink-soft">↓</span>
            <span>{fmtTokens(view.outputTokens)}</span>
          </span>
          <RoleCost
            costUsd={view.costUsd}
            costPartial={view.costPartial}
            currency={currency}
            cnyRate={cnyRate}
          />
        </div>
      )}

      {faultBannerText && !readOnly && (
        <div
          data-mobile-audit-fault={role}
          className="mt-1.5 flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11px]"
          style={{ background: 'color-mix(in srgb, var(--warn) 10%, transparent)', color: 'var(--warn)' }}
        >
          <span className="min-w-0 truncate">{faultBannerText}</span>
          {onRetry && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRetry();
              }}
              className="shrink-0 font-semibold"
            >
              {t('raceRetry')}
            </button>
          )}
        </div>
      )}

      {!isSkipped && (
        <div
          className="mt-2 flex items-center gap-0.5 border-t pt-1.5"
          style={{ borderColor: 'color-mix(in srgb, var(--line) 40%, transparent)' }}
        >
          <span
            className="min-w-0 flex-1 truncate text-[10.5px] text-ink-faint"
            style={isAwaitingApproval ? { color: 'var(--warn)', fontWeight: 500 } : undefined}
          >
            {isAwaitingApproval
              ? t('reviewApproval')
              : !readOnly && status === 'running'
                ? t('raceLaneRunningAction')
                : t('raceLaneViewAction')}
          </span>
          {/* 按钮顺序统一（契约 687）：故障移除 → 调整配置 → 重试/暂停 → 放大视图最右。 */}
          {!readOnly && canEliminateFaultAuditor && onEliminateFaultAuditor && (
            <FaultRemoveRoleButton
              confirmMode={eliminateFaultConfirmMode}
              resetKey={`${race.id}:${role}:${race.auditSlotFaults?.[role as import('@shared/raceAuditRoles').AuditorRole]?.at ?? 0}`}
              onConfirm={onEliminateFaultAuditor}
            />
          )}
          {!readOnly && canTune && onTune && (
            <RoleActionButton label={t('raceTuneAdjust')} onClick={onTune}>
              <SlidersHorizontal size={14} />
            </RoleActionButton>
          )}
          {!readOnly && canRetry && onRetry && (
            <RoleActionButton label={t('raceRetry')} onClick={onRetry}>
              <RotateCcw size={14} />
            </RoleActionButton>
          )}
          {!readOnly && canStop && onStop && (
            <StopRoleButton resetKey={`${race.id}:${role}`} onConfirm={onStop} />
          )}
          <Maximize2 size={13} className="text-ink-faint shrink-0" />
        </div>
      )}
    </div>
  );
}

/** 修复回环单轮耗时（已结束轮按 endedAt - startedAt 冻结；进行中每秒外推）。 */
function RepairRoundElapsed({
  startedAt,
  endedAt,
}: {
  startedAt: number | undefined;
  endedAt?: number;
}): JSX.Element | null {
  const ticking = startedAt != null && endedAt == null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  if (startedAt == null) return null;
  const ms = Math.max(0, (endedAt ?? now) - startedAt);
  return <span className="font-mono text-[11px] tabular-nums text-ink-faint">· {fmtElapsed(ms)}</span>;
}

interface ReviewArtifactChip {
  kind: RemoteRaceArtifactKind;
  title: string;
  engine?: string;
  modelId?: string;
}

function ReviewArtifactChips({
  chips,
  race,
  modelLabels,
  onViewArtifact,
}: {
  chips: ReviewArtifactChip[];
  race?: RaceViewModel<string>;
  modelLabels?: Record<string, string>;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
}): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  if (chips.length === 0) return null;
  return (
    <div className="mb-3">
      <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
        {t('raceArtifacts')}
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        {chips.map((c) => {
          const isFinal = c.kind === 'finalPlan';
          return (
            <button
              key={c.kind}
              type="button"
              onClick={() => onViewArtifact(c.kind, c.title)}
              className="flex w-full min-w-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-left text-[11px] font-medium transition active:scale-95 box-border"
              style={{
                border: isFinal ? '1px solid color-mix(in srgb, var(--accent) 35%, transparent)' : '1px solid var(--line)',
                background: isFinal ? 'var(--accent-soft)' : 'var(--bg-panel)',
                color: isFinal ? 'var(--accent)' : 'var(--ink-soft)',
              }}
            >
              {c.engine && <EngineIcon engine={c.engine} size={12} className="shrink-0 text-ink-faint" />}
              <span className="shrink-0">{c.title}</span>
              {c.modelId && (
                <span className="min-w-0 flex-1 truncate font-mono text-[9.5px] opacity-60">
                  {race
                    ? raceModelDisplayLabelForPair(race, c.engine, c.modelId, locale, { short: true })
                    : engineRoleModelLabel(c.engine, c.modelId, modelLabels, locale, { short: true })}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface RaceStageReviewProps {
  race: RaceViewModel<string>;
  viewStage: RaceStage;
  repairRound?: number;
  onPickRepairRound?: (round: number) => void;
  onBackToCurrent: () => void;
  onOpenLane: (role: RaceRole, anchorMessageId?: string) => void;
  onViewArtifact: (kind: RemoteRaceArtifactKind, title: string) => void;
}

export default function RaceStageReview({
  race,
  viewStage,
  repairRound,
  onPickRepairRound,
  onBackToCurrent,
  onOpenLane,
  onViewArtifact,
}: RaceStageReviewProps): JSX.Element {
  const t = useT();
  const raceSettings = useRemoteStore((s) => s.settings);
  const currency = (raceSettings?.displayCurrency ?? 'usd') as 'usd' | 'cny';
  const cnyRate = raceSettings?.cnyRate ?? 7.2;
  const planText = useRemoteStore((s) => s.raceArtifacts[raceArtifactCacheKey(race.id, 'finalPlan')]);

  const [localRound, setLocalRound] = useState<number>(
    () => repairRound ?? race.repairReviewRound ?? (race.repairRound || 1),
  );
  useEffect(() => {
    setLocalRound(repairRound ?? race.repairReviewRound ?? (race.repairRound || 1));
  }, [race.id, repairRound, race.repairReviewRound, race.repairRound]);

  // 裁判环节回看：有最终方案时自动按需拉取正文并缓存进 raceArtifacts。
  useEffect(() => {
    if (viewStage === 'judging' && race.hasFinalPlan) {
      void useRemoteStore.getState().loadRaceArtifact?.(race.id, 'finalPlan');
    }
  }, [viewStage, race.id, race.hasFinalPlan, race.finalPlanVersion]);

  const adoptedRacer = useMemo(() => resolveRaceAdoptRacer(race), [race]);
  const hasRacerC = Boolean(race.roles.racerC);

  const history = race.repairHistory ?? [];
  const requestedRound = repairRound ?? localRound;
  const repairEntry =
    history.find((h) => h.round === requestedRound) ??
    (repairRound == null && history.length > 0 ? history[history.length - 1] : undefined);
  const shownRound = repairEntry?.round ?? requestedRound;
  const pickRound = onPickRepairRound ?? setLocalRound;

  const reviewStageName =
    viewStage === 'repairing'
      ? `${t('raceRepairLoopStage')} · ${t('raceRepairRoundPick', { n: shownRound })}`
      : mobileStageLabel(t, viewStage, hasRacerC);
  const liveStageName = mobileStageLabel(t, race.stage, hasRacerC);

  const renderStageBody = (): JSX.Element | null => {
    if (viewStage === 'planning' || viewStage === 'rebuttal') {
      const roles = pitRolesForStageView(race, viewStage);
      const art: Record<string, boolean | undefined> = race.artifacts ?? {};
      const chips: ReviewArtifactChip[] = [];
      for (const letter of ['A', 'B', 'C'] as const) {
        const role = `racer${letter}` as const;
        const cfg = race.roles[role];
        if (!cfg) continue;
        const kind = (viewStage === 'planning' ? `plan${letter}` : `rebuttal${letter}`) as RemoteRaceArtifactKind;
        if (art[kind]) {
          chips.push({
            kind,
            title: t(viewStage === 'planning' ? 'raceArtifactPlan' : 'raceArtifactRebuttal', { letter }),
            engine: cfg.engine,
            modelId: cfg.modelId,
          });
        }
      }
      return (
        <>
          {roles.length > 0 && (
            <div className="mb-3">
              <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
                {t('raceSectionRacers')}
              </div>
              <div className="space-y-2">
                {roles.map((role) => (
                  <MobileRaceRoleCard
                    key={role}
                    race={race}
                    role={role}
                    viewStage={viewStage}
                    readOnly
                    isWinner={adoptedRacer === role}
                    currency={currency}
                    cnyRate={cnyRate}
                    onOpen={() => onOpenLane(role)}
                  />
                ))}
              </div>
            </div>
          )}
          <ReviewArtifactChips chips={chips} race={race} modelLabels={race.modelLabels} onViewArtifact={onViewArtifact} />
        </>
      );
    }

    if (viewStage === 'judging') {
      const preJudge = race.preJudgeRecommendation;
      const preStrategyKey = preJudge ? STRATEGY_KEYS[preJudge.strategy] : undefined;
      const adoptStrategyKey = race.adoptStrategy ? STRATEGY_KEYS[race.adoptStrategy] : undefined;
      const judgeRoles = pitRolesForStageView(race, 'judging').filter(
        (r) => r === 'judge' || (!preJudge && Boolean(race.sessions.preJudge)),
      );
      return (
        <>
          {preJudge && (
            <button
              type="button"
              onClick={() => onViewArtifact('preJudgeDetail', t('racePreJudgeDetail'))}
              aria-label={t('racePreJudgeDetail')}
              className="mb-2 flex w-full items-center gap-1.5 rounded-xl px-3 py-2 text-left text-[11.5px] transition active:scale-[0.99]"
              style={{ background: 'color-mix(in srgb, var(--accent) 10%, var(--bg-panel))' }}
            >
              <span className="shrink-0 select-none text-[12px]" aria-hidden>⚡</span>
              <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--ink-soft)' }}>
                <span className="font-medium" style={{ color: 'var(--ink)' }}>
                  {t('racePreJudgeRec')}
                  {t('punctColon')}
                </span>
                {preStrategyKey ? t(preStrategyKey) : preJudge.strategy}
                {preJudge.summary ? <span style={{ color: 'var(--ink-faint)' }}> · {preJudge.summary}</span> : null}
              </span>
              <ChevronRight size={13} className="shrink-0" style={{ color: 'var(--ink-faint)' }} aria-hidden />
            </button>
          )}

          {race.hasFinalPlan ? (
            <div
              className="mb-3 rounded-2xl px-3.5 py-3"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}
            >
              <div className="flex items-baseline gap-1.5">
                <span className="shrink-0 text-[13px] font-semibold" style={{ color: 'var(--ink)' }}>
                  {t('raceFinalPlanTitle')}
                </span>
                <span
                  className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]"
                  style={{ background: 'var(--bg-hover)', color: 'var(--ink-soft)' }}
                >
                  v{race.finalPlanVersion}
                </span>
                {race.adoptStrategy && (
                  <span className="min-w-0 flex-1 truncate text-[11px]" style={{ color: 'var(--ink-faint)' }}>
                    {t('raceStrategyLabel', {
                      strategy: adoptStrategyKey ? t(adoptStrategyKey) : race.adoptStrategy,
                    })}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => onViewArtifact('finalPlan', t('raceFinalPlanTitle'))}
                  className="ml-auto flex h-7 w-7 shrink-0 self-center items-center justify-center rounded-lg transition active:scale-90 active:bg-bg-hover"
                  style={{ color: 'var(--ink-faint)' }}
                  aria-label={t('raceFinalPlanTitle')}
                >
                  <Maximize2 size={13} />
                </button>
              </div>
              <div className="no-scrollbar mt-2.5 max-h-60 overflow-y-auto overscroll-contain">
                {planText ? (
                  <MdShell text={planText} className="md-body text-[12.5px] leading-relaxed" />
                ) : (
                  <div className="flex justify-center py-4">
                    <BrandSpinner size={16} color="var(--accent)" />
                  </div>
                )}
              </div>
              {race.lastAnnotation && (
                <div
                  className="mt-2.5 border-l-2 pl-2.5 text-[11.5px] leading-relaxed"
                  style={{ borderColor: 'var(--warn)', color: 'var(--ink-soft)' }}
                >
                  {race.lastAnnotation}
                </div>
              )}
            </div>
          ) : (
            <div
              className="mb-3 rounded-2xl px-3.5 py-4 text-center text-[12px]"
              style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-faint)' }}
            >
              {t('raceJudgeNoFinal')}
            </div>
          )}

          {judgeRoles.length > 0 && (
            <div className="mb-3">
              <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
                {t('raceSectionExecution')}
              </div>
              <div className="space-y-2">
                {judgeRoles.map((role) => (
                  <MobileRaceRoleCard
                    key={role}
                    race={race}
                    role={role}
                    viewStage="judging"
                    readOnly
                    currency={currency}
                    cnyRate={cnyRate}
                    onOpen={() => onOpenLane(role)}
                  />
                ))}
              </div>
            </div>
          )}
        </>
      );
    }

    if (viewStage === 'building') {
      const roles = pitRolesForStageView(race, 'building');
      const chips: ReviewArtifactChip[] = race.hasFinalPlan
        ? [
            {
              kind: 'finalPlan',
              title: t('raceFinalPlanTitle'),
              engine: race.roles.judge?.engine,
              modelId: race.roles.judge?.modelId,
            },
          ]
        : [];
      return (
        <>
          {roles.length > 0 && (
            <div className="mb-3">
              <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
                {t('raceSectionExecution')}
              </div>
              <div className="space-y-2">
                {roles.map((role) => (
                  <MobileRaceRoleCard
                    key={role}
                    race={race}
                    role={role}
                    viewStage="building"
                    readOnly
                    currency={currency}
                    cnyRate={cnyRate}
                    onOpen={() => onOpenLane(role)}
                  />
                ))}
              </div>
            </div>
          )}
          <ReviewArtifactChips chips={chips} race={race} modelLabels={race.modelLabels} onViewArtifact={onViewArtifact} />
        </>
      );
    }

    if (viewStage === 'auditing') {
      const roles = pitRolesForStageView(race, 'auditing');
      return (
        <>
          {(race.audit || race.auditOverridden) && (
            <RaceAuditCard race={race} review onViewArtifact={onViewArtifact} />
          )}
          {roles.length > 0 && (
            <div className="mb-3">
              <div className="mb-1.5 px-0.5 text-[10.5px] font-medium uppercase tracking-wider text-ink-faint">
                {t('raceSectionExecution')}
              </div>
              <div className="space-y-2">
                {roles.map((role) => (
                  <MobileRaceRoleCard
                    key={role}
                    race={race}
                    role={role}
                    viewStage="auditing"
                    readOnly
                    currency={currency}
                    cnyRate={cnyRate}
                    onOpen={() => onOpenLane(role)}
                  />
                ))}
              </div>
            </div>
          )}
        </>
      );
    }

    if (viewStage === 'repairing') {
      const decisionKey: MobileMsgKey | undefined = repairEntry?.decision
        ? ({
            accept_all: 'raceRepairDecisionAcceptAll',
            accept_partial: 'raceRepairDecisionAcceptPartial',
            reject_all: 'raceRepairDecisionRejectAll',
          } as const)[repairEntry.decision]
        : repairEntry
          ? 'raceRepairDecisionNone'
          : undefined;

      const triggerRace: RaceViewModel<string> | null = repairEntry?.trigger
        ? {
            ...race,
            audit: {
              passed: repairEntry.trigger.passed,
              issues: repairEntry.trigger.issues,
              ...(repairEntry.trigger.issuesTruncated ? { issuesTruncated: true } : {}),
              hasBody:
                hasAuditBody(repairEntry.trigger.body) ||
                (race.stage === 'repairing' && shownRound === race.repairRound && Boolean(race.audit?.hasBody)),
            },
          }
        : shownRound === race.repairRound && race.audit
          ? race
          : null;

      const roundBuilderStatus: RaceMemberStatus | undefined = repairEntry
        ? repairEntry.endedAt != null || race.stage === 'done'
          ? 'finished'
          : undefined
        : race.stage !== 'repairing'
          ? 'finished'
          : undefined;

      return (
        <>
          {/* 轮次选择条：多轮出切换胶囊，单轮只留一行说明（同桌面 RepairRoundView） */}
          <div className="mb-2.5 flex flex-wrap items-center gap-1.5 px-0.5 text-[11.5px] text-ink-soft">
            <span className="font-semibold text-ink">⟲ {t('raceRepairLoopStage')}</span>
            {history.length > 1 ? (
              <span className="flex flex-wrap items-center gap-1">
                {history.map((h) => (
                  <button
                    key={h.round}
                    type="button"
                    onClick={() => pickRound(h.round)}
                    className={`rounded-lg border px-2 py-0.5 text-[11px] font-medium transition active:scale-95 ${
                      h.round === shownRound
                        ? 'border-accent bg-accent-soft font-semibold text-accent'
                        : 'border-line text-ink-faint active:bg-bg-hover'
                    }`}
                  >
                    {t('raceRepairRoundPick', { n: h.round })}
                  </button>
                ))}
              </span>
            ) : (
              <span className="text-ink-faint">{t('raceRepairRoundPick', { n: shownRound })}</span>
            )}
            {decisionKey && <span className="text-ink-faint">· {t(decisionKey)}</span>}
            {repairEntry && !repairEntry.endedAt && (
              <span className="text-accent">· {t('raceRepairRoundRunning')}</span>
            )}
            {repairEntry && <RepairRoundElapsed startedAt={repairEntry.startedAt} endedAt={repairEntry.endedAt} />}
          </div>

          {!repairEntry && history.length === 0 && (
            <div className="mb-2.5 px-0.5 text-[11.5px] text-ink-faint">{t('raceRepairNoHistory')}</div>
          )}

          <div className="mb-3">
            <MobileRaceRoleCard
              race={race}
              role="builder"
              viewStage="repairing"
              readOnly
              statusOverride={roundBuilderStatus}
              currency={currency}
              cnyRate={cnyRate}
              onOpen={() => onOpenLane('builder', repairEntry?.builderMessageId)}
            />
          </div>

          {triggerRace && <RaceAuditCard race={triggerRace} review onViewArtifact={onViewArtifact} />}
        </>
      );
    }

    return null;
  };

  return (
    <div>
      {/* 只读回看横幅 */}
      <div
        className="mb-3 flex flex-wrap items-center gap-2 rounded-2xl px-3 py-2.5"
        style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)' }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[11.5px] leading-snug" style={{ color: 'var(--ink-soft)' }}>
          <Eye size={13} className="shrink-0 text-accent" aria-hidden />
          <span className="min-w-0">{t('raceReviewingBanner', { stage: reviewStageName })}</span>
        </div>
        <button
          type="button"
          onClick={onBackToCurrent}
          className="ml-auto shrink-0 rounded-xl px-2.5 py-1 text-[11px] font-medium transition active:scale-95"
          style={{
            border: '1px solid color-mix(in srgb, var(--accent) 35%, var(--line))',
            background: 'var(--accent-soft)',
            color: 'var(--accent)',
          }}
        >
          {t('raceBackToCurrent', { stage: liveStageName })}
        </button>
      </div>

      {renderStageBody()}
    </div>
  );
}

export { RaceStageReview };
