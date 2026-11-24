/**
 * RaceCircuit — 赛程电路 HUD：六个节点（五阶段 + 📊「统计」终点）+ 连线，
 * 随 RaceStage 点亮；审计节点下方挂一条**修复回环支线**（审计 ⇄ 执行的折返，
 * 原型 loop-path 的纯 CSS 版），可点进逐轮回看。中性配色，进行中节点脉冲。
 */

import { Check } from 'lucide-react';

import { Tip } from '../Tip';
import type { RaceStage } from '@shared/race';
import { raceCircuitRank } from '@shared/raceRoleState';
import type { RaceSteerBadgeSummary } from '@shared/raceViewModel';
import { useT, type MsgKey } from '../../i18n';

const NODES: { labelKey: MsgKey; labelKeyThree?: MsgKey; icon: string; stage: RaceStage }[] = [
  { labelKey: 'raceStagePlanning', labelKeyThree: 'raceStagePlanningThree', icon: '⚑', stage: 'planning' },
  { labelKey: 'raceStageRebuttal', icon: '⚔', stage: 'rebuttal' },
  { labelKey: 'raceRoleJudge', icon: '⚖', stage: 'judging' },
  { labelKey: 'raceStageBuilding', icon: '🔨', stage: 'building' },
  { labelKey: 'raceRoleAuditor', icon: '🛡', stage: 'auditing' },
  { labelKey: 'raceStageStats', icon: '📊', stage: 'done' },
];

/** 回环支线的几何。节点行**不是六等分**：前 5 个是 `flex-1`、末位是
 *  `flex-none w-16`（64px，见下方 NODES.map 的 `last:flex-none`）——
 *  故单个格宽 `S = (100% − 64px) / 5`。每格内图标簇（`w-16` = 64px）靠左摆放、
 *  右侧余宽给连线，因此第 `i` 格图标中心在 `i × S + 32px`：
 *    · 执行（i=3）中心 = `(100% − 64px) × 0.6 + 32px`
 *    · 审计（i=4）中心 = `(100% − 64px) × 0.8 + 32px`
 *  支线两侧 `border-x` 各占 1px（`border-box` 向内画），故左边界左移 `0.5px`、
 *  宽度补 `+ 1px`，使两侧上扬虚线描边中线与两图标圆心几何重合。
 *  ⚠️ 别写成 `3.5 × S` 或 `100%/6`：节点不在格内居中，前者会把弧整体右偏 `0.5×S − 32px`。
 *  （手机端 RacePage 用的是 `grid-cols-6` 真等分，那边才用 1/6 口径。） */
const LOOP_LEFT = 'calc((100% - 64px) * 0.6 + 31.5px)';
const LOOP_WIDTH = 'calc((100% - 64px) * 0.2 + 1px)';

/** 当前阶段 → 激活节点下标；done → 全部完成（返回节点数）。 */
function activeIndex(stage: RaceStage): number {
  switch (stage) {
    case 'planning':
      return 0;
    case 'rebuttal':
      return 1;
    case 'judging':
      return 2;
    case 'building':
      return 3;
    case 'auditing':
      return 4;
    case 'repairing':
      return 3; // 修复 = Builder 节点重新激活 + 回环标记
    case 'done':
      return NODES.length;
    default:
      return -1;
  }
}

export default function RaceCircuit({
  stage,
  repairRound,
  repairEnd,
  viewing,
  viewingRepair,
  hasRacerC,
  steerBadges,
  onPick,
  onPickRepair,
}: {
  stage: RaceStage;
  repairRound: number;
  /** 回环已收场时的结局（回看标注用）：通过 / 未通过；live 或未发生过 = 缺省。 */
  repairEnd?: 'passed' | 'failed';
  /** 当前正在查看的阶段（回看时高亮对应节点）；缺省=跟随实际 stage。 */
  viewing?: RaceStage;
  /** 回看目标是否为回环支线（高亮弧线而非节点）。 */
  viewingRepair?: boolean;
  /** 是否有三个选手（首节点展示「三规划」）。 */
  hasRacerC?: boolean;
  /** 待读取 / 已退回 steer 指令角标（R8 统一口径）。 */
  steerBadges?: RaceSteerBadgeSummary;
  /** 提供则节点可点击回看（仅已到达、且不是当前进行中的节点）。 */
  onPick?: (stage: RaceStage) => void;
  /** 提供则回环弧可点击回看（**仅当有已收笔轮次可看**时才由父层传入 ——
   *  第 1 轮正在跑时弧线仍展示但不可点）。 */
  onPickRepair?: () => void;
}): JSX.Element {
  const t = useT();
  const active = activeIndex(stage);
  const progress = raceCircuitRank(stage);
  const live = stage === 'repairing';
  // 回环是否已发生过（有轮次）或正在发生：没发生过就整条支线不渲染，
  // 电路与未引入回环时逐像素一致。
  const loopShown = repairRound > 0 || live;
  const loopClickable = !!onPickRepair;
  // 回看态：正在看的节点与实际进行节点不同时，给它一道环高亮。
  const viewIdx = NODES.findIndex((n) => n.stage === viewing);
  const viewingNode = !!onPick && !viewingRepair && viewIdx >= 0 && viewIdx !== active;
  const loopLabel = live
    ? t('raceRepairRound', { n: repairRound })
    : `${t('raceRepairRoundHistory', { n: repairRound })}${
        repairEnd ? t(repairEnd === 'passed' ? 'raceRepairOutcomePassed' : 'raceRepairOutcomeFailed') : ''
      }`;
  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-4">
      <div className="flex w-full items-start">
        {NODES.map((n, i) => {
          const label = t(n.labelKeyThree && hasRacerC ? n.labelKeyThree : n.labelKey);
          const finished = stage === 'done';
          const done = finished || active > i;
          const isActive = !finished && active === i;
          const reached = progress >= raceCircuitRank(n.stage);
          // 回环进行中：审计节点已跑过且判了 FAIL —— 既不是「未达」（灰），
          // 也不是「已完成」（✓），用回环色（err）+ 🛡 如实表达。
          const looping = live && n.stage === 'auditing';
          // 当前进行中的节点不可点回看：点了会立刻被判成「回看」而与实际
          // 状态打架（横幅说只读、内容却是现场）。回环期间执行节点即当前
          // 位置，回看入口在下方弧线。
          const clickable = !!onPick && reached && !isActive && !looping;
          const steerBadge =
            n.stage === 'building'
              ? steerBadges?.building
              : n.stage === 'auditing'
                ? steerBadges?.auditing
                : undefined;
          return (
            <div key={n.stage} className="flex flex-1 items-start last:flex-none">
              <div
                className={`group flex w-16 shrink-0 flex-col items-center gap-1.5 ${clickable ? 'cursor-pointer' : ''}`}
                onClick={clickable ? () => onPick!(n.stage) : undefined}
                title={clickable ? t('raceCircuitViewTitle', { label }) : undefined}
              >
                <div
                  className={`relative flex h-9 w-9 items-center justify-center rounded-full border text-[15px] transition ${done
                    ? 'border-accent bg-accent-soft text-accent'
                    : looping
                      ? 'border-err bg-err/10 text-err'
                      : isActive
                        ? 'animate-pulse border-accent bg-accent-soft text-accent'
                        : 'border-line bg-bg-input text-ink-faint'
                    }${viewingNode && viewIdx === i ? ' ring-2 ring-accent' : ''}${clickable && !isActive ? ' group-hover:border-ink-soft group-hover:text-ink-soft' : ''}`}
                >
                  {done ? <Check size={15} /> : n.icon}
                  {steerBadge && steerBadge.count > 0 && (
                    <Tip
                      content={t(
                        steerBadge.returned ? 'raceCircuitSteerReturnedTip' : 'raceCircuitSteerWaitingTip',
                        { n: steerBadge.count },
                      )}
                    >
                      <span
                        data-race-circuit-steer-badge={n.stage}
                        className={`absolute -right-1.5 -top-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[9.5px] font-bold leading-none text-white shadow-sm ${
                          steerBadge.returned ? 'bg-warn' : 'bg-accent'
                        }`}
                      >
                        {steerBadge.count}
                      </span>
                    </Tip>
                  )}
                </div>
                <span className={`whitespace-nowrap text-[11px] ${looping ? 'font-semibold text-err' : isActive ? 'font-semibold text-accent' : done ? 'text-ink-soft' : 'text-ink-faint'}`}>
                  {label}
                </span>
              </div>
              {i < NODES.length - 1 && (
                <div className={`mt-[17px] h-px flex-1 ${active > i ? 'bg-accent' : 'bg-line'}`} />
              )}
            </div>
          );
        })}
      </div>
      {/* 修复回环支线（审计 → 执行 的折返）。居中落在两节点中心之间，
          纯百分比定位 —— 不测量、不挂 ResizeObserver。 */}
      {loopShown && (
        <div className="relative mt-0.5 h-9 w-full">
          <Tip content={loopClickable ? t('raceRepairLoopTitle') : ''}>
            <div
              role={loopClickable ? 'button' : undefined}
              tabIndex={loopClickable ? 0 : undefined}
              onClick={loopClickable ? onPickRepair : undefined}
              onKeyDown={
                loopClickable
                  ? (e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onPickRepair!();
                      }
                    }
                  : undefined
              }
              className={`absolute flex flex-col items-center ${loopClickable ? 'cursor-pointer' : ''}`}
              style={{ left: LOOP_LEFT, width: LOOP_WIDTH }}
            >
              <div
                className={`h-3 w-full rounded-b-[10px] border-x border-b border-dashed transition ${
                  live ? 'race-repair-loop--live border-err' : viewingRepair ? 'border-accent' : 'border-line'
                }${viewingRepair ? ' ring-2 ring-accent' : ''}`}
              />
              <span
                className={`mt-0.5 whitespace-nowrap text-[10px] transition ${
                  live ? 'text-err' : viewingRepair ? 'font-semibold text-accent' : 'text-ink-faint'
                }`}
              >
                {loopLabel}
              </span>
            </div>
          </Tip>
        </div>
      )}
    </div>
  );
}
