/**
 * raceView — 赛马状态 pill 的「状态 / 动作」判定（桌面 + 手机单一真源）。
 *
 * 背景：桌面 `RaceStatusPill` 与手机 `MobileRaceStatusPill` 历史上各写一条顺序链
 * （色调 / 标题 / 动作），已经出现口径漂移：手机把「终态未交付」归 error 档，
 * 桌面归 attention；手机标题链把 done 判在 interrupted 之前，桌面相反。
 * 本模块只回答一个问题：**这场赛马当前「是什么状态、主操作是什么」**。
 *
 * 刻意**不**统一颜色档位与 i18n 文案：
 *  - 色档是各端设计（桌面 `attention` / 手机 `error`），由各端按 `kind` 映射；
 *  - 文案键由各端词表决定，本模块不 import 任何 i18n。
 *
 * 依赖纪律：只依赖 `@shared/race` 的 `RaceStage` 词表，不 import `RaceGroup` /
 * `RemoteRaceGroup` —— 两端投影字段不同（桌面现算 awaiting*，手机读投影字段），
 * 事实归一由各端适配器就地完成。
 */

import type { RaceStage } from './race';

/** pill 表达的状态（与色档正交：同一 kind 在两端可以是不同颜色）。 */
export type RacePillKind =
  | 'running'
  | 'decision'
  | 'finalize'
  | 'interrupted'
  | 'undelivered'
  | 'error'
  | 'done';

/** pill 的主操作语义（右侧按钮点击后要做的事）。 */
export type RacePillActionKind = 'decision' | 'finalize' | 'resume' | 'release' | 'error' | 'open';

/**
 * 判定所需的最小事实（桌面 `RaceGroup` 与手机 `RemoteRaceGroup` 都能就地映射）。
 *
 * `awaitingDecision` / `awaitingFinalize` / `terminalNeedsAttention` 是**归一后的
 * 语义位**：桌面现算（`raceAwaitingDecision` / `raceTerminalNeedsAttention`），
 * 手机直接读投影字段；本模块只消费归一结果。
 */
export interface RacePillFacts {
  stage: RaceStage;
  /** 阶段失败摘要（桌面来自 `errors` 映射，手机来自投影 `race.error`）。 */
  error?: string;
  /** 任一角色会话以 error 收场（手机投影专有；桌面无此事实）。 */
  roleError?: boolean;
  /** 应用重启 / 回合异常打断：链已死，需要「继续」。 */
  interrupted?: boolean;
  /** judging 且等待用户选采纳策略（桌面 `raceAwaitingDecision` / 手机投影同名字段）。 */
  awaitingDecision?: boolean;
  /** judging 且最终方案已出、等待用户批注 / 定稿。 */
  awaitingFinalize?: boolean;
  /** 终局需要人工处理（修复预算耗尽未交付；契约 250 的 `raceTerminalNeedsAttention`）。 */
  terminalNeedsAttention?: boolean;
  /** 已有最终方案正文 —— 调用方派生 `awaitingFinalize` 的输入。本模块不单独消费：
   *  「有方案」≠「等定稿」，还要看环节（judging）与交付态。 */
  hasFinalPlan?: boolean;
  /** 是否已交付 —— 同上，`awaitingFinalize` 的派生输入。 */
  delivered?: boolean;
}

/** 状态 → 主操作（穷尽映射，新增 kind 时编译期即报缺项）。 */
const RACE_PILL_ACTION_BY_KIND: Record<RacePillKind, RacePillActionKind> = {
  error: 'error',
  undelivered: 'release',
  interrupted: 'resume',
  decision: 'decision',
  finalize: 'finalize',
  running: 'open',
  done: 'open',
};

/**
 * 判定顺序（**与桌面既有 `pillToneForRace` / `pillTitleKeyForRace` 一致，勿调整**）：
 * `error` → 终态未交付 → 打断 → judging 待决策 → judging 待定稿 → `done` → `running`。
 *
 * 为什么 error / 终态未交付必须先于 interrupted：一场被打断的赛马若同时带着失败
 * 摘要或「修复预算耗尽」，用户要看到的是「去处理 / 放行」，而不是「继续」——
 * 后者会把「需要人决策」的事实盖掉。
 */
function racePillKind(f: RacePillFacts): RacePillKind {
  if (f.error || f.roleError) return 'error';
  if (f.terminalNeedsAttention) return 'undelivered';
  if (f.interrupted) return 'interrupted';
  if (f.stage === 'judging') {
    if (f.awaitingDecision) return 'decision';
    if (f.awaitingFinalize) return 'finalize';
  }
  if (f.stage === 'done') return 'done';
  return 'running';
}

/**
 * 赛马状态 pill 的唯一判定入口。
 *
 * `shortAction` = 与 `action` 同值，但 `open` 时缺省 —— 「打开赛马视图」在两端都是
 * icon-only 导航入口，没有短按钮文案；其余动作（去决策 / 去定稿 / 继续 / 放行 /
 * 去处理）都有实心短按钮。
 */
export function deriveRacePill(facts: RacePillFacts): {
  kind: RacePillKind;
  action: RacePillActionKind;
  shortAction?: RacePillActionKind;
} {
  const kind = racePillKind(facts);
  const action = RACE_PILL_ACTION_BY_KIND[kind];
  return { kind, action, shortAction: action === 'open' ? undefined : action };
}
