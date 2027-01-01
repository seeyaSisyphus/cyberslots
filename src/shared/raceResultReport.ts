/**
 * raceResultReport — 赛马结果汇报**文本**、交付派生与结果卡徽标的唯一真源（纯函数，零平台依赖）。
 *
 * 两轴严格正交：
 *  - **模式轴 `deliveryKind`**（`'code' | 'plan' | 'audit'`）：`isPlanOnly` 唯一判据为 `deliveryKind === 'plan'`；
 *  - **审计轴 `auditStatus`**（`'passed' | 'failed' | 'not_run'`）：`not_run` 仅抑制审计徽标并输出「未审计 / Not audited」，
 *    且不推断人工放行，绝不与 `plan_only` 混判（防审计前中止的 `full`/`build_audit`/`audit_repair` 误印成「仅出方案」）。
 *
 * 边界：本模块只依赖 `@shared` 纯类型与纯函数，供主进程 / 桌面 / 手机三端共用。
 */

import type { RaceAuditResult, RaceOutcome, RaceStage } from './race';
import {
  raceFlowSpec,
  type RaceAuditStatus,
  type RaceDeliveryKind,
  type RaceWorkflowMode,
} from './raceFlow';
import type { RaceResultPayload } from './domain/session';

/** 汇报文本的输入（与 `RaceResultPayload` 对齐，`finalPlan` 可选以兼容 `audit_repair`）。 */
export interface RaceResultReportInput {
  prompt: string;
  finalPlan?: string;
  version: number;
  delivered: boolean;
  /** 审计未通过但用户人工放行交付。 */
  overridden?: boolean;
  /** 从未交付显式追加轮数重新进入修复回环中。 */
  reopened?: boolean;
  auditPassed: boolean;
  repairRound: number;
  deliveryKind?: RaceDeliveryKind;
  auditStatus?: RaceAuditStatus;
  auditSummary?: string;
}

export type RaceResultReportLang = 'zh' | 'en';

export type RaceResultAuditBadgeKind = 'none' | 'passed' | 'failed';
export type RaceResultDeliveryBadgeKind =
  | 'plan_finalized'
  | 'plan_not_finalized'
  | 'overridden'
  | 'delivered'
  | 'reopened'
  | 'not_delivered';

export type RaceResultTitleKind = 'plan_only' | 'audit' | 'final_plan';

export interface ResolvedRaceResultCardBadges {
  readonly isPlanOnly: boolean;
  readonly showVersion: boolean;
  readonly overridden: boolean;
  readonly titleKind: RaceResultTitleKind;
  readonly auditBadgeKind: RaceResultAuditBadgeKind;
  readonly deliveryBadgeKind: RaceResultDeliveryBadgeKind;
}

export interface RaceResultOverriddenLike {
  delivered: boolean;
  overridden?: boolean;
  auditPassed?: boolean;
  auditStatus?: RaceAuditStatus;
  deliveryKind?: RaceDeliveryKind;
}

export interface RaceResultCardBadgesInput extends RaceResultOverriddenLike {
  version: number;
  finalPlan?: string;
  reopened?: boolean;
}

export interface RaceResultDeliverySource {
  mode?: RaceWorkflowMode;
  promptDerived?: boolean;
  finalPlan?: string;
  finalPlanVersion: number;
  repairRound: number;
  delivered?: boolean;
  auditOverridden?: boolean;
  outcome?: RaceOutcome;
  stage?: RaceStage;
  maxRepairRounds?: number;
  audit?: Pick<RaceAuditResult, 'passed' | 'issues' | 'body'>;
}

/** 从审计结果提取可回落的审修摘要（供无 `finalPlan` 的 `audit_repair` 报告/上下文使用）。 */
export function summarizeRaceAuditForResult(
  audit: Pick<RaceAuditResult, 'passed' | 'issues' | 'body'> | undefined,
): string | undefined {
  if (!audit) return undefined;
  const body = audit.body?.trim();
  if (body) return body;
  const issues = (audit.issues ?? []).map((x) => x.trim()).filter(Boolean);
  if (issues.length > 0) return issues.map((x, idx) => `${idx + 1}. ${x}`).join('\n');
  return undefined;
}

/**
 * 端到端唯一生产函数：由权威 `RaceGroup` 派生完整 `Omit<RaceResultPayload, 'raceId' | 'prompt'>`
 * （统一覆盖 `deliverRaceDoneToHost`、`patchHostCardReopened`、`reconcileDoneRaceCards`、`raceDeliveryFromAuthority`）。
 */
export function buildRaceResultDeliveryFromGroup(
  g: RaceResultDeliverySource,
  opts?: {
    delivered?: boolean;
    overridden?: boolean;
    reopened?: boolean;
    fallback?: Partial<Omit<RaceResultPayload, 'raceId' | 'prompt'>>;
  },
): Omit<RaceResultPayload, 'raceId' | 'prompt'> {
  const spec = raceFlowSpec(g.mode);
  const deliveryKind = spec.deliveryKind;
  const auditStatus: RaceAuditStatus = spec.participatesInAuditing
    ? g.audit
      ? g.audit.passed
        ? 'passed'
        : 'failed'
      : 'not_run'
    : 'not_run';
  const auditPassed = auditStatus === 'passed';
  const auditSummary = summarizeRaceAuditForResult(g.audit) ?? opts?.fallback?.auditSummary;
  const finalPlan = g.finalPlan !== undefined ? g.finalPlan : opts?.fallback?.finalPlan;
  const delivered = opts?.delivered ?? Boolean(g.delivered);
  const overridden = opts?.overridden ?? Boolean(g.auditOverridden);
  const reopened = opts?.reopened ?? false;
  return {
    ...(g.promptDerived ? { promptDerived: true } : {}),
    ...(finalPlan !== undefined ? { finalPlan } : {}),
    version: g.finalPlanVersion,
    delivered,
    overridden,
    reopened,
    auditPassed,
    repairRound: g.repairRound,
    deliveryKind,
    auditStatus,
    ...(auditSummary ? { auditSummary } : {}),
  };
}

/** 首行固定语（中英各一，含审计专用版）—— 既是汇报开头，也是**语言自识别**的判据。 */
const REPORT_HEAD_ZH = '以下是刚完成的方案赛马结果，请阅读了解，后续我会就方案提问：';
const REPORT_HEAD_EN =
  'The following is the result of a just-completed plan race. Please read and understand it; I will ask questions about the plan next.';
const REPORT_HEAD_AUDIT_ZH = '以下是刚完成的审计结果，请阅读了解：';
const REPORT_HEAD_AUDIT_EN =
  'The following is the result of a just-completed audit. Please read and understand it:';

/** 交付段起始标签（中英各自独立，rewrite 同时兼容历史遗留标签）。 */
const DELIVERY_MARK_ZH = '【执行结果】';
const DELIVERY_MARK_EN = '[Execution Result] ';

/** 从正文自识别语言（首行固定语判定，兼容历史前缀）；非本模块产出的文本返回 undefined。 */
export function detectRaceResultReportLang(text: string): RaceResultReportLang | undefined {
  if (text.startsWith(REPORT_HEAD_ZH) || text.startsWith(REPORT_HEAD_AUDIT_ZH)) return 'zh';
  if (text.startsWith(REPORT_HEAD_EN) || text.startsWith(REPORT_HEAD_AUDIT_EN)) return 'en';
  return undefined;
}

/**
 * 「人工放行」判据（**全仓唯一真源**）：
 * - `deliveryKind === 'plan'` 或 `auditStatus === 'not_run'` 时只认显式 `overridden`，绝不误推人工放行；
 * - 其余分支沿用严格 `auditPassed === false`（兼容缺省 `auditPassed` 的旧 Seed 夹具）。
 */
export function isRaceResultOverridden(r: RaceResultOverriddenLike): boolean {
  if (r.deliveryKind === 'plan' || r.auditStatus === 'not_run') {
    return !!r.overridden;
  }
  return !!r.overridden || (r.delivered && r.auditPassed === false);
}

/** 双端结果卡徽标与显隐的唯一真源（桌面 `RaceResultDivider` 与手机 `MessageBubble` 共用）。 */
export function resolveRaceResultCardBadges(r: RaceResultCardBadgesInput): ResolvedRaceResultCardBadges {
  const isPlanOnly = r.deliveryKind === 'plan';
  const hasFinalPlan = Boolean(r.finalPlan?.trim());
  const showVersion = r.version > 0 && hasFinalPlan && (!isPlanOnly || r.delivered);
  const overridden = isRaceResultOverridden(r);
  const auditBadgeKind: RaceResultAuditBadgeKind =
    isPlanOnly || r.auditStatus === 'not_run' ? 'none' : r.auditPassed ? 'passed' : 'failed';
  let deliveryBadgeKind: RaceResultDeliveryBadgeKind;
  if (isPlanOnly) {
    deliveryBadgeKind = r.delivered ? 'plan_finalized' : 'plan_not_finalized';
  } else if (overridden) {
    deliveryBadgeKind = 'overridden';
  } else if (r.delivered) {
    deliveryBadgeKind = 'delivered';
  } else if (r.reopened) {
    deliveryBadgeKind = 'reopened';
  } else {
    deliveryBadgeKind = 'not_delivered';
  }
  const titleKind: RaceResultTitleKind = isPlanOnly
    ? 'plan_only'
    : hasFinalPlan
      ? 'final_plan'
      : 'audit';
  return {
    isPlanOnly,
    showVersion,
    overridden,
    titleKind,
    auditBadgeKind,
    deliveryBadgeKind,
  };
}

/** 交付摘要（「审计未通过 · 修复 3 轮 · 已交付（人工放行）」/「仅出方案 · 方案已定稿」/「未审计 · 未交付」）。 */
export function raceResultDeliveryLine(r: RaceResultReportInput, lang: RaceResultReportLang): string {
  if (r.deliveryKind === 'plan') {
    const planLabel = lang === 'zh' ? '仅出方案' : 'Plan only';
    const planState = r.delivered
      ? lang === 'zh'
        ? '方案已定稿'
        : 'Plan finalized'
      : lang === 'zh'
        ? '未完成'
        : 'Not finalized';
    return `${planLabel} · ${planState}`;
  }
  const auditSummary =
    r.auditStatus === 'not_run'
      ? lang === 'zh'
        ? '未审计'
        : 'Not audited'
      : r.auditPassed
        ? lang === 'zh'
          ? '审计通过'
          : 'Audit passed'
        : lang === 'zh'
          ? '审计未通过'
          : 'Audit failed';
  // 审计未通过 + 已交付 = 用户人工放行：必须与普通「已交付」区分，
  // 否则下游会把流程放行误读成「问题已解决/代码已实施」。
  const overridden = isRaceResultOverridden(r);
  const deliverySummary = overridden
    ? lang === 'zh'
      ? '已交付（人工放行）'
      : 'Delivered (manual override)'
    : r.delivered
      ? lang === 'zh'
        ? '已交付'
        : 'Delivered'
      : r.reopened
        ? lang === 'zh'
          ? '继续修复中'
          : 'Resumed repairing'
        : lang === 'zh'
          ? '未交付'
          : 'Not delivered';
  const repairSummary =
    r.repairRound > 0 ? ` · ${lang === 'zh' ? `修复 ${r.repairRound} 轮` : `${r.repairRound} repair round(s)`}` : '';
  return `${auditSummary}${repairSummary} · ${deliverySummary}`;
}

/** 完整汇报文本（发给引擎 = 落库正文，同一份；无 `finalPlan` 时回落 `auditSummary`，永不插值 `"undefined"`）。 */
export function buildRaceResultReport(r: RaceResultReportInput, lang: RaceResultReportLang): string {
  const isEn = lang === 'en';
  const planBody = r.finalPlan?.trim();
  const auditBody = !planBody ? r.auditSummary?.trim() : undefined;
  const isAuditReport = r.deliveryKind === 'audit' || (!planBody && Boolean(auditBody));
  const head = isAuditReport
    ? isEn
      ? REPORT_HEAD_AUDIT_EN
      : REPORT_HEAD_AUDIT_ZH
    : isEn
      ? REPORT_HEAD_EN
      : REPORT_HEAD_ZH;
  const parts: string[] = [
    head,
    '',
    `${isEn ? '[Task]' : '【任务】'}\n${r.prompt}`,
  ];
  if (planBody) {
    parts.push('', `${isEn ? `[Final Plan v${r.version}]` : `【最终方案 v${r.version}】`}\n${r.finalPlan}`);
  } else if (auditBody) {
    parts.push('', `${isEn ? '[Audit Summary]' : '【审计结果】'}\n${auditBody}`);
  }
  parts.push('', `${isEn ? DELIVERY_MARK_EN : DELIVERY_MARK_ZH}${raceResultDeliveryLine(r, lang)}`);
  if (isRaceResultOverridden(r)) {
    parts.push(
      isEn
        ? 'Note: audit failed; delivered via manual override. This does not mean the issue is fixed or the code was implemented.'
        : '注意：审计未通过，交付为人工放行，不代表问题已解决或代码已实施。',
    );
  }
  return parts.join('\n');
}

/** 从正文尾部定位最后一个交付段标签位置（【执行结果】或 [Execution Result] ）。 */
function findLastDeliveryMarker(text: string): { idx: number; mark: string } | undefined {
  const idxZh = text.lastIndexOf(DELIVERY_MARK_ZH);
  const idxEn = text.lastIndexOf(DELIVERY_MARK_EN);
  const idx = Math.max(idxZh, idxEn);
  if (idx < 0) return undefined;
  return { idx, mark: idxEn > idxZh ? DELIVERY_MARK_EN : DELIVERY_MARK_ZH };
}

export interface ParsedRaceResultDeliveryBadges {
  auditPassed: boolean;
  overridden: boolean;
  delivered: boolean;
  reopened: boolean;
  auditStatus?: RaceAuditStatus;
  deliveryKind?: RaceDeliveryKind;
}

/**
 * 从正文尾部的交付段解析审计通过/人工放行/交付状态徽标；仅扫描最后一个交付标签之后（避免正文误匹配）。
 * 仅在命中 `仅出方案 / Plan only` 或 `未审计 / Not audited` 分支时按条件附带 `auditStatus`/`deliveryKind`，
 * 保持普通已审计分支严格 4 键输出（兼容既有精确 `toEqual` 断言）。
 */
export function parseRaceResultDeliveryBadges(text: string): ParsedRaceResultDeliveryBadges {
  const found = findLastDeliveryMarker(text);
  const tail = found ? text.slice(found.idx) : text;
  if (tail.includes('仅出方案') || tail.includes('Plan only')) {
    const notFinalized = tail.includes('未完成') || tail.includes('Not finalized');
    const delivered = !notFinalized;
    const overridden = tail.includes('人工放行') || tail.includes('manual override');
    return {
      auditPassed: false,
      overridden,
      delivered,
      reopened: false,
      auditStatus: 'not_run',
      deliveryKind: 'plan',
    };
  }
  if (tail.includes('未审计') || tail.includes('Not audited')) {
    const reopened = tail.includes('继续修复中') || tail.includes('Resumed repairing');
    const notDelivered = reopened || tail.includes('未交付') || tail.includes('Not delivered');
    const delivered = !notDelivered;
    const overridden = tail.includes('人工放行') || tail.includes('manual override');
    return {
      auditPassed: false,
      overridden,
      delivered,
      reopened,
      auditStatus: 'not_run',
    };
  }
  const auditPassed = tail.includes('审计通过') || tail.includes('Audit passed');
  const reopened = tail.includes('继续修复中') || tail.includes('Resumed repairing');
  const notDelivered = reopened || tail.includes('未交付') || tail.includes('Not delivered');
  const delivered = !notDelivered;
  const overridden =
    tail.includes('人工放行') ||
    tail.includes('manual override') ||
    (delivered && (tail.includes('审计未通过') || tail.includes('Audit failed')));
  return { auditPassed, overridden, delivered, reopened };
}

/**
 * 只重写正文尾部的**交付段**（从交付标签到文末，含可选的「注意：…」/ `Note:` 行），
 * 其余部分（任务书、最终方案、以及模型自己写的任何内容）**逐字节保留**。
 * 幂等：`rewrite(rewrite(x)) === rewrite(x)`。
 */
export function rewriteRaceResultReportDelivery(
  text: string,
  r: RaceResultReportInput,
  fallbackLang: RaceResultReportLang = 'zh',
): string {
  const found = findLastDeliveryMarker(text);
  if (!found) return text;
  const { idx, mark } = found;
  const lang = detectRaceResultReportLang(text) ?? fallbackLang;
  const note = isRaceResultOverridden(r)
    ? [
        '',
        lang === 'zh'
          ? '注意：审计未通过，交付为人工放行，不代表问题已解决或代码已实施。'
          : 'Note: audit failed; delivered via manual override. This does not mean the issue is fixed or the code was implemented.',
      ].join('\n')
    : '';
  return `${text.slice(0, idx)}${mark}${raceResultDeliveryLine(r, lang)}${note}`;
}
