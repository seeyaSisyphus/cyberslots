/**
 * RacePitWall — 赛马态势条（见同类 swarm visualizer 的 frosted
 * member chips 形态）：赛程电路 HUD 下方的一行「全员状态芯片」。
 *
 * 与泳道的关系：RaceLane 是角色级全文直播；本组件是阶段级态势缩略。
 * 芯片只读渲染（状态点 + 引擎 + 最新活动），点击选手芯片只触发泳道
 * 放大（onFocusRacer），任何中止/重试/剔除操作仍留在 RaceLane 原位，
 * 不在此复制操作语义。
 *
 * 纯函数导出供单测：chip 状态判定、当前阶段角色集合、产物完成判定、
 * 最新活动摘要 —— 不依赖 React / store，方便覆盖「已冲线 / 等待 /
 * 已停止 / 回看只读 / 剔除」等边界。
 */

import { useEffect, useState } from 'react';

import type { RaceGroup, RaceRole, RaceRoleConfig, RaceStage, RacerRole } from '@shared/race';
import { RACER_ROLES, preJudgeFailed } from '@shared/race';
import type { UnifiedMessage } from '@shared/types';

import { raceRoleKey, raceRoleShortKey, useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { EngineIcon } from '../EngineIcon';
import { FinishFlag } from './RaceStatusPill';
import { useRoleModelLabel } from './modelCatalogs';
import { EdgeFade } from '../FadeScroll';
import { useEdgeFade } from '../../hooks/useEdgeFade';
import { fmtCost, fmtElapsed, fmtTokens } from '@shared/format';

export type RaceChipStatus = 'running' | 'finished' | 'stopped' | 'waiting' | 'done';

const STAGE_ORDER: readonly RaceStage[] = [
  'config',
  'planning',
  'rebuttal',
  'judging',
  'building',
  'auditing',
  'repairing',
  'done',
];

/** preJudge 是编排器内部临时角色：只有显式开启 AI 初审模式时才上态势条。 */
export function preJudgeVisible(race: RaceGroup): boolean {
  return race.preJudgeMode !== undefined && race.preJudgeMode !== 'off';
}

/** preJudge 缺省复用 judge 配置（与编排器口径一致）。 */
export function roleConfigOf(race: RaceGroup, role: RaceRole): RaceRoleConfig | undefined {
  if (role === 'preJudge') return race.roles.preJudge ?? race.roles.judge;
  return race.roles[role];
}

/**
 * 当前（或正在回看的）阶段该把哪些角色放上态势条。
 * done = 全体收束摘要；config = 尚未发令，无芯片。
 */
export function pitRolesForStage(race: RaceGroup, stage: RaceStage): RaceRole[] {
  if (stage === 'config') return [];
  if (stage === 'planning' || stage === 'rebuttal') {
    return RACER_ROLES.filter((r) => !!race.roles[r] && !race.eliminated?.includes(r));
  }
  if (stage === 'judging') {
    return [...(preJudgeVisible(race) ? (['preJudge'] as RaceRole[]) : []), 'judge'];
  }
  if (stage === 'building') return ['builder'];
  if (stage === 'auditing' || stage === 'repairing') return ['builder', 'auditor'];
  if (stage === 'done') {
    return [
      ...RACER_ROLES.filter((r) => !!race.roles[r]),
      'judge',
      'builder',
      'auditor',
    ];
  }
  return [];
}

/**
 * 角色在当前实际阶段是否「应处于工作态」。等待中的角色（如选手完赛、
 * 裁判尚未发车）返回 false，芯片显示等待而不是错误地显示已停止。
 */
export function raceRoleActive(race: RaceGroup, role: RaceRole, stage: RaceStage): boolean {
  if (stage === 'planning' || stage === 'rebuttal') {
    return (RACER_ROLES as readonly RaceRole[]).includes(role) && !race.eliminated?.includes(role as RacerRole);
  }
  if (stage === 'judging') {
    if (role === 'preJudge') {
      return preJudgeVisible(race) && !race.preJudgeSettled && !race.preJudgeRecommendation && !race.adopt;
    }
    if (role === 'judge') return !!race.adopt && !race.finalPlan;
    return false;
  }
  if (stage === 'building') return role === 'builder';
  if (stage === 'auditing') return role === 'auditor';
  // 修复回环：执行者修 + 审计员随后重审，二者都算环节相关（与手机端
  // raceProjection.roleActive 同口径）。
  if (stage === 'repairing') return role === 'builder' || role === 'auditor';
  return false;
}

/**
 * 该角色在 `stage` 阶段的产物是否已落盘。
 * `actualStage` = 编排器真实阶段；回看已结束阶段时（如回看执行、
 * 实际已进入审计）需要用它判断 Builder 是否已真正冲线。
 */
export function raceRoleFinished(
  race: RaceGroup,
  role: RaceRole,
  stage: RaceStage,
  actualStage: RaceStage = stage,
): boolean {
  if (stage === 'done') return true;
  const art = race.artifacts ?? {};
  switch (role) {
    case 'racerA':
      return stage === 'planning' ? !!art.planA : stage === 'rebuttal' ? !!art.rebuttalA : false;
    case 'racerB':
      return stage === 'planning' ? !!art.planB : stage === 'rebuttal' ? !!art.rebuttalB : false;
    case 'racerC':
      return stage === 'planning' ? !!art.planC : stage === 'rebuttal' ? !!art.rebuttalC : false;
    case 'judge':
      return !!race.finalPlan;
    case 'preJudge':
      // 降级收场（失败）不算冲线，芯片走停止态（见 RacePitChip.status）。
      return !preJudgeFailed(race) && (race.preJudgeSettled === true || !!race.preJudgeRecommendation || !!race.adopt);
    case 'builder': {
      // 修复回环里 Builder 重新上场，live repairing 时不能算已冲线；
      // 但回看「执行」环节而实际已到 repairing/done 时，执行段确已完成。
      if (stage === 'repairing' && actualStage === 'repairing') return false;
      return actualStage === 'done' || STAGE_ORDER.indexOf(actualStage) > STAGE_ORDER.indexOf('building');
    }
    case 'auditor':
      return !!race.audit;
    default:
      return false;
  }
}

/** 芯片可展示的最新活动行：优先工具调用，其次正文/思考，最后用户回声。 */
export function latestChipActivity(messages: readonly UnifiedMessage[] | undefined): string | null {
  if (!messages || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m) continue;
    if (m.kind === 'tool_call') {
      const name = m.toolName ?? m.title;
      const running = m.status === 'pending' || m.status === 'in_progress';
      return `⚙ ${name}${running ? '…' : ''}`;
      }
    if (m.kind === 'text' && m.text.trim()) {
      const text = m.text.trim().replace(/\s+/g, ' ');
      return text.length > 60 ? `${text.slice(0, 60)}…` : text;
    }
    if (m.kind === 'thinking' && m.text.trim()) {
      const text = m.text.trim().replace(/\s+/g, ' ');
      return `💭 ${text.length > 48 ? `${text.slice(0, 48)}…` : text}`;
    }
    if (m.kind === 'user' && m.text.trim()) {
      const text = m.text.trim().replace(/\s+/g, ' ');
      return `↑ ${text.length > 48 ? `${text.slice(0, 48)}…` : text}`;
    }
  }
  return null;
}

/** 最近一个回合的收尾原因（与 RaceLane 同口径，用于冲线宽限防闪烁）。 */
function lastStopReason(messages: readonly UnifiedMessage[] | undefined): string | undefined {
  if (!messages) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.kind === 'turn_end') return m.stopReason;
  }
  return undefined;
}

const STATUS_TEXT_KEY = {
  running: 'raceLaneRunning',
  finished: 'raceLaneFinished',
  stopped: 'raceLaneStopped',
  waiting: 'racePitWaiting',
  done: 'raceStageDone',
} as const;

const STATUS_DOT_CLASS = {
  running: 'race-pit-dot--running',
  finished: 'race-pit-dot--finished',
  stopped: 'race-pit-dot--stopped',
  waiting: 'race-pit-dot--waiting',
  done: 'race-pit-dot--done',
} as const;

/** 单个角色芯片。每个角色一个组件实例，hooks 数量稳定。 */
function RacePitChip({
  race,
  role,
  stage,
  live,
  onFocus,
}: {
  race: RaceGroup;
  role: RaceRole;
  stage: RaceStage;
  live: boolean;
  onFocus?: () => void;
}): JSX.Element {
  const t = useT();
  const modelLabel = useRoleModelLabel();
  const sessionId = race.sessions[role];
  const meta = useChatStore((s) => (sessionId ? s.sessions.find((m) => m.id === sessionId) : undefined));
  const messages = useChatStore((s) => (sessionId ? s.ui[sessionId]?.messages : undefined));
  const hydrated = useChatStore((s) => (sessionId ? s.ui[sessionId]?.hydrated : undefined));
  const hydrateSession = useChatStore((s) => s.hydrateSession);

  // 芯片是缩略视图，水合采用按需：挂载后拉一次历史（幂等），
  // 活动行/回合收尾原因才能跨重启显示。
  useEffect(() => {
    if (sessionId && !hydrated) hydrateSession(sessionId);
  }, [sessionId, hydrated, hydrateSession]);

  const finished = raceRoleFinished(race, role, stage, race.stage);
  const active = raceRoleActive(race, role, race.stage);
  const settling =
    live &&
    active &&
    !finished &&
    !!sessionId &&
    meta?.status === 'idle' &&
    lastStopReason(messages) !== 'cancelled';

  // 冲线宽限：与 RaceLane 同策略 —— 回合正常收笔与产物落盘是两条 IPC
  // 链路，前者先到会闪一帧「已停止」。宽限内继续按运行态展示。
  const [graceBusy, setGraceBusy] = useState(false);
  useEffect(() => {
    if (!settling) {
      setGraceBusy(false);
      return;
    }
    setGraceBusy(true);
    const timer = window.setTimeout(() => setGraceBusy(false), 2000);
    return () => window.clearTimeout(timer);
  }, [settling]);

  // 与 RaceLane 一致：会话已创建但 renderer 会话表尚未收录时先按忙碌
  // 处理（列表刷新前防闪「已停止」）。
  const busy =
    live &&
    active &&
    !!sessionId &&
    (meta === undefined || meta.status === 'running' || meta.status === 'awaiting' || meta.status === 'starting') &&
    !race.interrupted;
  const status: RaceChipStatus =
    stage === 'done'
      ? 'done'
      : finished
        ? 'finished'
        : role === 'preJudge' && preJudgeFailed(race)
          ? 'stopped'
          : busy || graceBusy
            ? 'running'
            : !live
              ? sessionId
                ? 'stopped'
                : 'waiting'
              : active
                ? 'stopped'
                : 'waiting';

  const activity = latestChipActivity(messages);
  const statusText = t(STATUS_TEXT_KEY[status]);
  const roleLabel = t(raceRoleKey(role));
  const cfg = roleConfigOf(race, role);
  const model = cfg ? modelLabel(cfg.engine, cfg.modelId) || t('raceDefaultModel') : '';
  const title = `${roleLabel}${cfg ? ` · ${cfg.engine}/${model}` : ''} · ${statusText}${activity ? ` · ${activity}` : ''}`;

  const focusable = !!onFocus;
  return (
    <button
      type="button"
      aria-disabled={!focusable}
      onClick={focusable ? onFocus : undefined}
      title={title}
      className={`race-pit-chip ${focusable ? 'race-pit-chip--focusable' : 'cursor-default'}${status === 'running' ? ' race-pit-chip--running' : ''}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="flex h-3 w-3 shrink-0 items-center justify-center">
          {status === 'running' ? (
            <BrandSpinner size={11} />
          ) : status === 'done' || status === 'finished' ? (
            <FinishFlag size={11} className="text-accent" />
          ) : (
            <span className={`race-pit-dot ${STATUS_DOT_CLASS[status]}`} />
          )}
        </span>
        <span className={`race-pit-badge ${status === 'done' || status === 'finished' ? 'text-accent' : 'text-ink-soft'}`}>
          {t(raceRoleShortKey(role))}
        </span>
        {cfg && <EngineIcon engine={cfg.engine} size={12} className="shrink-0 text-ink-faint" />}
        <span className="shrink-0 text-[11.5px] font-semibold text-ink">{roleLabel}</span>
        <span className={`shrink-0 text-[10px] ${status === 'running' ? 'text-accent' : status === 'stopped' ? 'text-warn' : 'text-ink-faint'}`}>
          {statusText}
        </span>
      </span>
      <span className="race-pit-activity">{activity ?? (status === 'waiting' ? t('racePitNoActivity') : '')}</span>
    </button>
  );
}


/** 阶段计时：有 AI 在跑（since 非空）时每秒走针；等人工/回看不续跑计时。 */
function StageElapsed({ since, live }: { since?: number; live: boolean }): JSX.Element | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!live || since == null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live, since]);
  if (since == null) return null;
  return <span className="tabular-nums">{fmtElapsed(Math.max(0, now - since))}</span>;
}

/** 态势条右端 meta：当前阶段实时用时 + 已入账的阶段 token/费用。 */
function RacePitMeta({ race, stage, live }: { race: RaceGroup; stage: RaceStage; live: boolean }): JSX.Element | null {
  const t = useT();
  const stats = (stage === 'config' || stage === 'done' ? undefined : race.stats?.[stage]);
  const since = live && race.stage === stage ? race.stageAt : undefined;
  if (stats === undefined && since == null) return null;
  return (
    <div className="race-pit-meta shrink-0">
      {since != null && (
        <span className="flex items-center gap-1">
          <span className="text-ink-faint">{t('racePitStageElapsed')}</span>
          <StageElapsed since={since} live={live} />
        </span>
      )}
      {stats && (
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span>↑ {fmtTokens(stats.inputTokens)}</span>
          <span>↓ {fmtTokens(stats.outputTokens)}</span>
          {(stats.cachedTokens ?? 0) > 0 && <span>{t('raceStatsCached')} {fmtTokens(stats.cachedTokens ?? 0)}</span>}
          {(stats.costUsd ?? 0) > 0 && <span>{t('raceStatsCost')} {fmtCost(stats.costUsd ?? 0)}</span>}
        </span>
      )}
    </div>
  );
}

/**
 * RacePitWall 主组件。`stage` = 正在展示的环节（回看时 = viewStage，
 * live=false）；芯片状态永远按编排器真实 race.stage 判定工作态。
 */
export default function RacePitWall({
  race,
  stage,
  live,
  onFocusRacer,
}: {
  race: RaceGroup;
  stage: RaceStage;
  live: boolean;
  /** 提供时选手芯片可点击 → 放大该选手泳道（仅当前竞速阶段）。 */
  onFocusRacer?: (role: RacerRole) => void;
}): JSX.Element | null {
  const roles = pitRolesForStage(race, stage);
  const fade = useEdgeFade<HTMLDivElement>('x');
  if (roles.length === 0) return null;
  const isRacer = (role: RaceRole): role is RacerRole =>
    role === 'racerA' || role === 'racerB' || role === 'racerC';
  return (
    <div className="race-pit-wall">
      <div className="relative min-w-0 flex-1">
        <div ref={fade.ref} className="race-pit-chips">
          {roles.map((role) => (
            <RacePitChip
              key={role}
              race={race}
              role={role}
              stage={stage}
              live={live}
              onFocus={onFocusRacer && isRacer(role) && live ? () => onFocusRacer(role) : undefined}
            />
          ))}
        </div>
        <EdgeFade axis="x" from="canvas" start={fade.start} end={fade.end} />
      </div>
      <RacePitMeta race={race} stage={stage} live={live} />
    </div>
  );
}
