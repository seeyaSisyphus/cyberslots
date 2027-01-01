/**
 * raceBattleReport — 赛马结果战报的跨端领域模型与纯构造函数（零平台依赖）。
 *
 * 架构与文案纪律：
 *  - 只消费权威只读投影 `RaceViewModel`（遵守 R8），不反向依赖编排器或桌面/移动 store；
 *  - 彻底摒弃「主框架 / 定稿版本 / 血统 / A-B-C 代号 / API provider 前缀 / 数量炫耀指标」；
 *  - 所有参赛与协作角色一律以「Agent 载体 + 干净模型名」直呼身份（同 Agent 同模型自动以思考档位或 #1/#2 消歧）；
 *  - 分享图保持 3 秒可读的 F1 领奖台 + 交付接力 + 纯数字指标；全量明细（来源表/反驳原文/取舍/审计/账单）下沉 Markdown。
 */

import { raceRoleDisplayModelLabel } from './claudeModelLabels';
import { two } from './dates';
import { effortLabel, fmtCost, fmtDurationPadded, fmtTokens } from './format';
import {
  RACE_WORK_STAGES,
  RACER_ROLES,
  formatAuditIssueCount,
  formatRaceStatsCost,
  raceFlowSpec,
  raceOutcome,
  resolveRaceStats,
  resolveRaceWorkflowMode,
  strategyTargetRacer,
  type RaceArtifacts,
  type RaceOutcome,
  type RaceRepairDecision,
  type RaceRole,
  type RaceWorkStage,
  type RaceWorkflowMode,
  type RacerRole,
} from './race';
import {
  activeAuditorRoles,
  BUILTIN_AUDIT_ROLE_PRESET_MAP,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  resolveAuditRoleLabels,
  type AuditorRole,
} from './raceAuditRoles';
import {
  mapOutsideMarkdownCode,
  parseProvenanceTable,
  parseRebuttalHighlights,
  parseTradeoffHighlights,
  sanitizePublicBlock,
  sanitizePublicText,
  type ParsedProvenanceSummary,
  type ProvenanceSourceKind,
} from './raceBattleReportParsers';
import { preJudgeModeHasRole } from './raceSpec';
import type { RaceViewBodies, RaceViewModel } from './raceViewModel';
import { coerceEngineId, engineLabel, type EngineId } from './types';

export const CYBERSLOTS_REPO_LABEL = 'github.com/seeyaSisyphus/cyberslots';
export const CYBERSLOTS_REPO_URL = 'https://github.com/seeyaSisyphus/cyberslots';

export type BattleReportStyleId = 'broadcast' | 'editorial';
export type BattleReportThemeId = 'editorial-light' | 'pure-studio' | 'onyx-gold';
export type BattleReportLang = 'zh' | 'en';
export type BattleReportCurrency = 'usd' | 'cny';

export interface BattleReportPrivacy {
  redactPaths: boolean;
  hideAuditDetails: boolean;
  hideCost: boolean;
}

export interface BattleReportOverrides {
  title?: string;
  /** 可选的一句话公开点评/备注（默认不显示，由用户在弹窗手动开启填写）。 */
  note?: string;
}

export interface RaceBattleReportOptions {
  lang: BattleReportLang;
  currency: BattleReportCurrency;
  cnyRate: number;
  privacy: BattleReportPrivacy;
  overrides?: BattleReportOverrides;
  /** 是否在 Markdown 报告末尾附带脱敏后的最终方案正文（折叠块）。 */
  includeFinalPlan?: boolean;
  /** 可选正文覆盖（手机端按需拉取后透传；桌面缺省直接读 `race.bodies`）。 */
  bodies?: RaceViewBodies;
  /** 可选覆盖日期戳（显式传入优先，缺省取 `race.updatedAt || race.createdAt`）。 */
  nowMs?: number;
}

export type BattleVerdictTone = 'ok' | 'accent' | 'warn' | 'err' | 'neutral';

export interface BattleVerdictBadge {
  label: string;
  tone: BattleVerdictTone;
  icon: 'check' | 'warn' | 'fail' | 'trophy';
}

export interface BattleRacerItem {
  role: RacerRole;
  engine: EngineId;
  engineName: string;
  /** 剥离 API provider 前缀后的干净模型名。 */
  modelName: string;
  /** 原始配置模型 ID（仅当存在被剥离前缀时用于 Markdown 折叠配置表）。 */
  rawModelId?: string;
  /** 完整可读身份（Agent · 干净模型名，含同款消歧后缀）。 */
  displayIdentity: string;
  /** 同 Agent 同模型撞名时的最小消歧标签（思考档位或 `#1` / `#2`）。 */
  disambiguator?: string;
  effort?: string;
  isWinner: boolean;
  statusTag: string;
  eliminated: boolean;
  durationText?: string;
  tokensText?: string;
  costText?: string;
  /** 仅用于海报内部差值比较（纯数值，不对外暴露）。 */
  durationMs?: number;
  costUsd?: number;
  /** 相对胜出选手的真实用时差（如 `+23s`）与费用差（如 `+¥1.22`）。 */
  deltaDurationText?: string;
  deltaCostText?: string;
}

export interface BattleSupportRoleItem {
  roleKey: 'preJudge' | 'judge' | 'builder' | 'auditor';
  roleLabel: string;
  engine: EngineId;
  engineName: string;
  modelName: string;
  rawModelId?: string;
  displayIdentity: string;
  effort?: string;
  /** 非默认审计角色预设名（如「安全与权限」）。 */
  detail?: string;
}

export interface BattleAuditVoteView {
  role: AuditorRole;
  label: string;
  engine: EngineId;
  engineName: string;
  modelName: string;
  displayIdentity: string;
  status: 'pass' | 'fail' | 'fault';
  issueCountText?: string;
}

export type BattleRepairLoopKind =
  | 'clean_pass'
  | 'fixed_pass'
  | 'overridden'
  | 'undelivered'
  | 'aborted'
  | 'in_progress';

export interface BattleRepairLoopView {
  kind: BattleRepairLoopKind;
  rounds: number;
  maxRounds: number;
  label: string;
  tone: BattleVerdictTone;
}

export interface BattleAuditSection {
  ran: boolean;
  passed: boolean;
  overridden: boolean;
  repairRounds: number;
  maxRepairRounds: number;
  filesChangedCount?: number;
  votes: BattleAuditVoteView[];
  loop?: BattleRepairLoopView;
  topIssues: string[];
  totalCaughtIssues: number;
  totalCaughtIssuesTruncated: boolean;
  issuesHiddenByPrivacy: boolean;
}

export interface BattleStageLedgerRow {
  stage: RaceWorkStage;
  label: string;
  durationMs: number;
  durationText: string;
  inputTokensText: string;
  outputTokensText: string;
  costText: string;
  settled: boolean;
}

export interface BattleTelemetrySummary {
  totalDurationText: string;
  totalTokensText: string;
  tokenBreakdownText: string;
  cacheHitPct?: number;
  totalCostText: string;
  secondaryCostText?: string;
  costPartial: boolean;
  costHidden: boolean;
  filesChangedCount?: number;
  stages: BattleStageLedgerRow[];
}

export interface BattleMarkdownCritiqueItem {
  kind: 'rebuttal' | 'adopt';
  actorLabel: string;
  targetLabel?: string;
  actorEngine?: EngineId;
  actorModelName?: string;
  targetEngine?: EngineId;
  targetModelName?: string;
  text: string;
}

export interface BattleMarkdownRepairRound {
  round: number;
  decisionLabel: string;
  triggerIssues: string[];
  triggerIssuesTruncated: boolean;
  outcomePassed?: boolean;
  outcomeIssues: string[];
  outcomeIssuesTruncated: boolean;
}

export interface BattleMarkdownRawModelEntry {
  roleLabel: string;
  engineName: string;
  rawModelId: string;
}

export interface BattleMarkdownDetails {
  provenance?: ParsedProvenanceSummary;
  /** 将来源键（racerA/B/C 等）直接映射为真实 Agent + 干净模型名（绝不出现 A/B/C）。 */
  provenanceLabels: Record<ProvenanceSourceKind, string>;
  rebuttals: BattleMarkdownCritiqueItem[];
  adopts: BattleMarkdownCritiqueItem[];
  tradeoffs: string[];
  repairRounds: BattleMarkdownRepairRound[];
  finalPlanMarkdown?: string;
  rawModelConfigs: BattleMarkdownRawModelEntry[];
}

export interface RaceBattleReportModel {
  raceId: string;
  lang: BattleReportLang;
  mode: RaceWorkflowMode;
  modeLabel: string;
  dateLabel: string;
  title: string;
  defaultTitle: string;
  note?: string;
  hasSourcePlan: boolean;
  outcome?: RaceOutcome;
  verdict: BattleVerdictBadge;
  winner?: BattleRacerItem;
  adoptSummary?: string;
  racers: BattleRacerItem[];
  supportRoles: BattleSupportRoleItem[];
  audit: BattleAuditSection;
  telemetry: BattleTelemetrySummary;
  markdownDetails: BattleMarkdownDetails;
}

function safeEngineLabel(engine: EngineId): string {
  const label = engineLabel(engine);
  return typeof label === 'string' ? label : 'Agent';
}

function pluralEn(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** 剥离 API provider 路由前缀（含前导 `/` 的本地路径，如 `/home/x/model`、`minimax-cn/MiniMax-M4`）及尾部孤立斜杠。 */
export function cleanModelDisplayName(raw: string): string {
  const leadTrimmed = raw.trim();
  let end = leadTrimmed.length;
  while (end > 0 && (leadTrimmed[end - 1] === '/' || leadTrimmed[end - 1] === '\\')) {
    end -= 1;
  }
  const trimmed = leadTrimmed.slice(0, end).trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^(?:[^\s/]*\/)+(?=\S)/, '');
  return stripped || trimmed;
}

/** 战报内部本地化词典（独立于界面语言，支持用户一键切换中文 / English 导出）。 */
export interface BattleReportStrings {
  mode: Record<RaceWorkflowMode, string>;
  verdictDeliveredCode: string;
  verdictDeliveredPlan: string;
  verdictDeliveredAudit: string;
  verdictDeliveredUnaudited: string;
  verdictOverridden: string;
  verdictUndelivered: string;
  verdictAborted: string;
  verdictInProgress: string;
  tagWinner: string;
  tagPeer: string;
  tagEliminated: string;
  rolePreJudge: string;
  roleJudge: string;
  roleBuilder: string;
  roleAuditor: string;
  adoptDirect: (winner: string) => string;
  adoptBlend: (winner: string) => string;
  adoptSourceDirect: string;
  adoptSourceBlend: string;
  designSourcesTitle: string;
  designSourcesNote: string;
  designSourcesExpand: (n: number) => string;
  designSourceLabel: Record<Exclude<ProvenanceSourceKind, 'racerA' | 'racerB' | 'racerC'>, string>;
  rebuttalsTitle: string;
  adoptsTitle: string;
  critiqueAction: (actor: string, target?: string) => string;
  adoptAction: (actor: string, target?: string) => string;
  tradeoffsTitle: string;
  auditSectionTitle: string;
  auditPass: string;
  auditFailPlain: string;
  auditFailCount: (n: string | number) => string;
  auditFault: string;
  auditPrivacyMasked: (n: string | number) => string;
  repairCleanPass: string;
  repairFixedPass: (n: number) => string;
  repairOverridden: (n: number) => string;
  repairUndelivered: (n: number, max: number) => string;
  repairAborted: string;
  repairInProgress: (n: number) => string;
  repairRoundTitle: (n: number) => string;
  repairColLabel: string;
  timelineDecision: Record<RaceRepairDecision | 'unverified' | 'running', string>;
  kpiDuration: string;
  kpiDurationSub: string;
  kpiTokens: string;
  kpiCost: string;
  kpiCostHidden: string;
  kpiCostUnpricedSub: string;
  kpiFilesChanged: string;
  kpiFilesChangedValue: (n: number) => string;
  kpiFilesChangedSub: string;
  stageLabel: (stage: RaceWorkStage, hasRacerC: boolean) => string;
  stageTableTitle: string;
  colStage: string;
  colTime: string;
  colInput: string;
  colOutput: string;
  colCost: string;
  rawModelsSummary: string;
  finalPlanSummary: string;
  footerTagline: string;
  defaultUntitled: string;
  cacheCompact: (pct: number) => string;
  posterEyebrowTask: string;
  posterEyebrowFusion: string;
  posterEyebrowChallengers: string;
  posterEyebrowHighlights: string;
  posterEyebrowCrew: string;
  posterLabelClash: string;
  posterLabelAuditCatch: (n: string | number) => string;
  posterAuditFixedSub: (rounds: number) => string;
  posterCleanPassNote: string;
  posterConsensus: string;
  broadcastTaskPrefix: string;
  broadcastPlanDuration: string;
  broadcastPlanCost: string;
  broadcastBlueprintShare: (pct: number) => string;
  broadcastFusionTitle: string;
  broadcastStandingsTitle: string;
  broadcastStandingsCols: string;
  broadcastStatusMain: string;
  broadcastStatusFusion: (pct: number) => string;
  broadcastStatusOut: string;
  broadcastOutRank: string;
  broadcastClashTitle: string;
  broadcastClashVerb: string;
  broadcastAuditTitle: (n: string | number) => string;
  broadcastAuditClean: string;
  broadcastBugTag: (idx: number) => string;
  broadcastLoopPass: (rounds: number) => string;
  broadcastPipelineTitle: string;
  broadcastPipelineRoles: (n: number) => string;
  broadcastTagline: string;
  broadcastTotalTime: string;
  broadcastFilesUnit: (n: number) => string;
  broadcastVerdictDeliveredCaught: (n: string | number) => string;
  broadcastRolePreJudge: string;
  broadcastRoleJudge: string;
  broadcastRoleBuilder: string;
  broadcastRoleAuditor: (n: number) => string;
  broadcastModelRaceMeta: (n: number) => string;
  broadcastTrackTitle: string;
  broadcastTrackCols: string;
  broadcastTrackColsNoWin: string;
  broadcastMainBlueprint: (pct: number) => string;
  broadcastFusionInline: string;
}

export const BATTLE_REPORT_STRINGS: Readonly<Record<BattleReportLang, BattleReportStrings>> = {
  zh: {
    mode: {
      full: '全流程对抗赛马',
      plan_only: '方案双盲赛马',
      build_audit: '执行与独立审计',
      audit_repair: '代码审计战报',
    },
    verdictDeliveredCode: '审计通过 · 已交付',
    verdictDeliveredPlan: '方案已定稿',
    verdictDeliveredAudit: '审计通过 · 已交付',
    verdictDeliveredUnaudited: '未配置审计 · 已交付',
    verdictOverridden: '人工放行交付',
    verdictUndelivered: '修复耗尽 · 未交付',
    verdictAborted: '赛中中止快照',
    verdictInProgress: '赛程进行中',
    tagWinner: '方案胜出',
    tagPeer: '同场对照',
    tagEliminated: '已淘汰',
    rolePreJudge: '初审',
    roleJudge: '裁判',
    roleBuilder: '执行',
    roleAuditor: '独立审计',
    adoptDirect: (winner) => `胜出方案：${winner}`,
    adoptBlend: (winner) => `胜出方案：${winner}（融合其余方案改进）`,
    adoptSourceDirect: '保留原方案并完成澄清',
    adoptSourceBlend: '以原方案为基础，融合改进建议',
    designSourcesTitle: '最终方案设计来源',
    designSourcesNote: '来源按条目计数统计，仅反映归属分布，不代表重要性权重。',
    designSourcesExpand: (n) => `展开全部 ${n} 条设计来源明细`,
    designSourceLabel: {
      source: '原方案',
      consensus: '多方共识',
      judge: '裁判补充',
      user: '用户批注',
    },
    rebuttalsTitle: '交叉反驳全文要点',
    adoptsTitle: '互相吸纳要点',
    critiqueAction: (actor, target) => (target ? `${actor} → ${target}` : actor),
    adoptAction: (actor, target) => (target ? `${actor} 吸纳 ${target}` : actor),
    tradeoffsTitle: '裁判取舍说明',
    auditSectionTitle: '独立审计与修复记录',
    auditPass: '通过',
    auditFailPlain: '未通过',
    auditFailCount: (n) => `${n} 项问题`,
    auditFault: '异常',
    auditPrivacyMasked: (n) => `已隐藏具体审计细节（共 ${n} 项待修复问题）`,
    repairCleanPass: '直通冲线 · 0 轮修复',
    repairFixedPass: (n) => `进站修复 ×${n} · 已过审`,
    repairOverridden: (n) => (n > 0 ? `${n} 轮未过 · 人工放行` : '审计未过 · 人工放行'),
    repairUndelivered: (n, max) => `${n}/${max} 轮 · 未交付`,
    repairAborted: '赛程已中止',
    repairInProgress: (n) => (n > 0 ? `修复进行中 · 第 ${n} 轮` : '审计进行中'),
    repairRoundTitle: (n) => `第 ${n} 轮修复`,
    repairColLabel: '修复回环',
    timelineDecision: {
      accept_all: '全盘接受',
      accept_partial: '部分接受',
      reject_all: '拒绝意见',
      unverified: '未表态',
      running: '修复中',
    },
    kpiDuration: '纯 AI 用时',
    kpiDurationSub: '不含人工等待',
    kpiTokens: '总 Token',
    kpiCost: '估算费用',
    kpiCostHidden: '已隐藏',
    kpiCostUnpricedSub: '暂无费率数据',
    kpiFilesChanged: '改动文件',
    kpiFilesChangedValue: (n) => `${n} 个`,
    kpiFilesChangedSub: '工作区实际变更',
    stageLabel: (stage, hasRacerC) => {
      switch (stage) {
        case 'planning':
          return hasRacerC ? '三规划' : '双规划';
        case 'rebuttal':
          return '交叉反驳';
        case 'judging':
          return '裁判融合';
        case 'building':
          return '执行实施';
        case 'auditing':
          return '独立审计';
        case 'repairing':
          return '修复回环';
      }
    },
    stageTableTitle: '分阶段用时与成本账单',
    colStage: '阶段',
    colTime: 'AI 用时',
    colInput: '上行',
    colOutput: '下行',
    colCost: '估算费用',
    rawModelsSummary: '原始模型配置 ID',
    finalPlanSummary: '最终方案正文（已脱敏）',
    footerTagline: '多模型对抗赛马工作台',
    defaultUntitled: '多模型对抗赛马任务',
    cacheCompact: (pct) => `缓存率 ${pct}%`,
    posterEyebrowTask: 'TASK / 竞赛任务',
    posterEyebrowFusion: 'DESIGN SHARE · 方案融合',
    posterEyebrowChallengers: 'CHALLENGERS · 角逐对手',
    posterEyebrowHighlights: 'HIGHLIGHTS · 对决亮点',
    posterEyebrowCrew: 'DELIVERY CREW · 交付流',
    posterLabelClash: '交锋',
    posterLabelAuditCatch: (n) => `拦截 ${n} 项`,
    posterAuditFixedSub: (rounds) => (rounds > 0 ? `${rounds} 轮修复清零` : '审计已过审'),
    posterCleanPassNote: '首轮零阻塞过审，直通交付',
    posterConsensus: '多方共识',
    broadcastTaskPrefix: '本局任务 //',
    broadcastPlanDuration: '规划耗时',
    broadcastPlanCost: '规划成本',
    broadcastBlueprintShare: (pct) => `核心蓝图占比 ${pct}%`,
    broadcastFusionTitle: '最终架构融合占比',
    broadcastStandingsTitle: '赛马成绩单',
    broadcastStandingsCols: '耗时差 · 成本 · 结果',
    broadcastStatusMain: '主方案',
    broadcastStatusFusion: (pct) => `融合 ${pct}%`,
    broadcastStatusOut: '直接淘汰',
    broadcastOutRank: '出局',
    broadcastClashTitle: '交叉反驳名场面',
    broadcastClashVerb: '反驳',
    broadcastAuditTitle: (n) => `独立审计拦截 ×${n}`,
    broadcastAuditClean: '独立审计全票通过',
    broadcastBugTag: (idx) => `问题 ${idx}`,
    broadcastLoopPass: (rounds) => (rounds > 0 ? `${rounds} 轮修复通过` : '零修复直通'),
    broadcastPipelineTitle: '赛马交付流水线',
    broadcastPipelineRoles: (n) => `${n} 个模型接力`,
    broadcastTagline: '开源 · 本地多引擎 AI 编程赛马台',
    broadcastTotalTime: '总耗时',
    broadcastFilesUnit: (n) => `${n} 个变更文件`,
    broadcastVerdictDeliveredCaught: (n) => `审计拦截 ${n} 项 · 已交付`,
    broadcastRolePreJudge: '预审',
    broadcastRoleJudge: '裁判融合',
    broadcastRoleBuilder: '代码执行',
    broadcastRoleAuditor: (n) => (n > 1 ? '多重审计' : '独立审计'),
    broadcastModelRaceMeta: (n) => `${n} 个模型同台竞技`,
    broadcastTrackTitle: '赛马冲线对比',
    broadcastTrackCols: '相对耗时 · 成本 · 裁决',
    broadcastTrackColsNoWin: '耗时 · 成本 · 裁决',
    broadcastMainBlueprint: (pct) => `主蓝图 ${pct}%`,
    broadcastFusionInline: '融合构成',
  },
  en: {
    mode: {
      full: 'Adversarial Multi-Agent Race',
      plan_only: 'Blind Plan Race',
      build_audit: 'Build & Independent Audit',
      audit_repair: 'Code Audit & Repair',
    },
    verdictDeliveredCode: 'Audit Passed · Delivered',
    verdictDeliveredPlan: 'Plan Finalized',
    verdictDeliveredAudit: 'Audit Cleared · Delivered',
    verdictDeliveredUnaudited: 'Unaudited · Delivered',
    verdictOverridden: 'Delivered (Override)',
    verdictUndelivered: 'Repair Limit · Undelivered',
    verdictAborted: 'Aborted Snapshot',
    verdictInProgress: 'Race In Progress',
    tagWinner: 'Winning Plan',
    tagPeer: 'Finalist',
    tagEliminated: 'Eliminated',
    rolePreJudge: 'Pre-Judge',
    roleJudge: 'Judge',
    roleBuilder: 'Builder',
    roleAuditor: 'Audit',
    adoptDirect: (winner) => `Winner: ${winner}`,
    adoptBlend: (winner) => `Winner: ${winner} (with peer refinements)`,
    adoptSourceDirect: 'Kept source plan with clarifications',
    adoptSourceBlend: 'Built on source plan with peer refinements',
    designSourcesTitle: 'Final Plan Design Sources',
    designSourcesNote: 'Percentages reflect item counts only, not importance weight.',
    designSourcesExpand: (n) => `Expand all ${pluralEn(n, 'design source')}`,
    designSourceLabel: {
      source: 'Source Plan',
      consensus: 'Consensus',
      judge: 'Judge Added',
      user: 'User Edit',
    },
    rebuttalsTitle: 'Cross-Critique Notes',
    adoptsTitle: 'Adopted Refinements',
    critiqueAction: (actor, target) => (target ? `${actor} → ${target}` : actor),
    adoptAction: (actor, target) => (target ? `${actor} adopted from ${target}` : actor),
    tradeoffsTitle: 'Judge Trade-offs',
    auditSectionTitle: 'Independent Audit & Repair Log',
    auditPass: 'PASS',
    auditFailPlain: 'FAIL',
    auditFailCount: (n) =>
      n === 1 || n === '1'
        ? '1 issue'
        : typeof n === 'number'
          ? pluralEn(n, 'issue')
          : `${n} issues`,
    auditFault: 'Fault',
    auditPrivacyMasked: (n) => {
      const label = n === 1 || n === '1' ? '1 blocking issue' : `${n} blocking issues`;
      return `Audit details redacted (${label} caught)`;
    },
    repairCleanPass: 'Clean Pass · 0 Repairs',
    repairFixedPass: (n) => `${pluralEn(n, 'Repair Loop')} · Passed`,
    repairOverridden: (n) => (n > 0 ? `Failed (${n}R) · Override` : 'Failed · Override'),
    repairUndelivered: (n, max) => `${n}/${max} ${max === 1 ? 'Round' : 'Rounds'} · Undelivered`,
    repairAborted: 'Aborted',
    repairInProgress: (n) => (n > 0 ? `Repairing · Round ${n}` : 'Audit in progress'),
    repairRoundTitle: (n) => `Repair Round #${n}`,
    repairColLabel: 'Repair Loop',
    timelineDecision: {
      accept_all: 'Accepted all',
      accept_partial: 'Partial fix',
      reject_all: 'Rejected',
      unverified: 'No verdict',
      running: 'Repairing',
    },
    kpiDuration: 'Active AI Time',
    kpiDurationSub: 'Excl. human wait',
    kpiTokens: 'Total Tokens',
    kpiCost: 'Est. Cost',
    kpiCostHidden: 'Hidden',
    kpiCostUnpricedSub: 'Unpriced models',
    kpiFilesChanged: 'Files Changed',
    kpiFilesChangedValue: (n) => `${n}`,
    kpiFilesChangedSub: 'Workspace diff',
    stageLabel: (stage, hasRacerC) => {
      switch (stage) {
        case 'planning':
          return hasRacerC ? 'Triple Plan' : 'Dual Plan';
        case 'rebuttal':
          return 'Cross-Critique';
        case 'judging':
          return 'Judge Fusion';
        case 'building':
          return 'Build';
        case 'auditing':
          return 'Audit';
        case 'repairing':
          return 'Repair Loop';
      }
    },
    stageTableTitle: 'Stage-by-Stage Telemetry & Cost',
    colStage: 'Stage',
    colTime: 'AI Time',
    colInput: 'Input',
    colOutput: 'Output',
    colCost: 'Est. Cost',
    rawModelsSummary: 'Raw model config IDs',
    finalPlanSummary: 'Final Plan (Redacted)',
    footerTagline: 'Multi-Agent Adversarial Race Workbench',
    defaultUntitled: 'Adversarial Multi-Agent Race',
    cacheCompact: (pct) => `${pct}% hit`,
    posterEyebrowTask: 'TASK',
    posterEyebrowFusion: 'DESIGN SHARE',
    posterEyebrowChallengers: 'CHALLENGERS',
    posterEyebrowHighlights: 'BATTLE HIGHLIGHTS',
    posterEyebrowCrew: 'DELIVERY CREW',
    posterLabelClash: 'CLASH',
    posterLabelAuditCatch: (n) => `CAUGHT ${n}`,
    posterAuditFixedSub: (rounds) => (rounds > 0 ? `Resolved in ${pluralEn(rounds, 'repair')}` : 'Cleared'),
    posterCleanPassNote: 'Zero blockers on first audit pass',
    posterConsensus: 'Consensus',
    broadcastTaskPrefix: 'TASK //',
    broadcastPlanDuration: 'PLAN TIME',
    broadcastPlanCost: 'PLAN COST',
    broadcastBlueprintShare: (pct) => `Blueprint share ${pct}%`,
    broadcastFusionTitle: 'FINAL ARCHITECTURE SPLIT',
    broadcastStandingsTitle: 'RACE STANDINGS',
    broadcastStandingsCols: 'DELTA · COST · STATUS',
    broadcastStatusMain: 'PRIMARY',
    broadcastStatusFusion: (pct) => `FUSED ${pct}%`,
    broadcastStatusOut: 'OUT',
    broadcastOutRank: 'OUT',
    broadcastClashTitle: 'CROSS-CRITIQUE CLASH',
    broadcastClashVerb: 'vs',
    broadcastAuditTitle: (n) => `AUDIT CAUGHT ×${n}`,
    broadcastAuditClean: 'AUDIT PASSED CLEAN',
    broadcastBugTag: (idx) => `ISSUE ${idx}`,
    broadcastLoopPass: (rounds) => (rounds > 0 ? `${pluralEn(rounds, 'repair')} passed` : 'Clean pass'),
    broadcastPipelineTitle: 'DELIVERY PIPELINE',
    broadcastPipelineRoles: (n) => `${n} models in relay`,
    broadcastTagline: 'Open-Source · Local Multi-Agent AI Race Workbench',
    broadcastTotalTime: 'TOTAL',
    broadcastFilesUnit: (n) => `${pluralEn(n, 'file')} changed`,
    broadcastVerdictDeliveredCaught: (n) => `Audit caught ${n} · Delivered`,
    broadcastRolePreJudge: 'Pre-Judge',
    broadcastRoleJudge: 'Judge Fusion',
    broadcastRoleBuilder: 'Builder',
    broadcastRoleAuditor: (n) => (n > 1 ? 'Multi-Audit' : 'Audit'),
    broadcastModelRaceMeta: (n) => `${n} models racing`,
    broadcastTrackTitle: 'FINISH TRACK',
    broadcastTrackCols: 'DELTA · COST · VERDICT',
    broadcastTrackColsNoWin: 'TIME · COST · VERDICT',
    broadcastMainBlueprint: (pct) => `Blueprint ${pct}%`,
    broadcastFusionInline: 'SPLIT',
  },
};

/** 本场赛马是否具备可导出的战报内容（完赛全模式，或已进入定稿/产出最终方案/审计）。 */
export function canExportRaceBattleReport(
  race: Pick<RaceViewModel<string>, 'stage' | 'hasFinalPlan' | 'audit'> | undefined,
): boolean {
  if (!race) return false;
  return race.stage === 'done' || Boolean(race.hasFinalPlan) || Boolean(race.audit);
}

function formatDateLabel(ts: number): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function resolveCleanModel(
  race: RaceViewModel<string>,
  role: RaceRole,
  fallbackDefault: string,
  lang: BattleReportLang,
  privacy: BattleReportPrivacy,
): { modelName: string; rawModelId?: string } {
  const cfg = race.roles[role];
  const rv = race.roleViews[role];
  const rawId = cfg?.modelId?.trim();
  // Claude 优先按当前报告语言解析，防止宿主预计算的中文 displayModelLabel 泄漏进英文战报；
  // 其余引擎复用主进程/目录预投影的 displayModelLabel（覆盖全目录型引擎别名）。
  const baseLabel = (() => {
    if (cfg) {
      // 传 { short: true } 避免 Claude 网关映射拼出全角「（Sonnet）」漏入英文战报
      const resolved = raceRoleDisplayModelLabel(
        cfg.engine,
        cfg.modelId,
        rv?.displayModelLabel,
        race.modelLabels,
        lang,
        { short: true },
      );
      if (resolved?.trim()) return resolved.trim();
    }
    if (rv?.displayModelLabel?.trim()) return rv.displayModelLabel.trim();
    return rawId || fallbackDefault;
  })();

  const cleanedBase = cleanModelDisplayName(baseLabel) || fallbackDefault;
  const cleaned =
    sanitizePublicText(cleanedBase, { redactPaths: privacy.redactPaths }) || fallbackDefault;
  const stripped = Boolean(
    rawId && rawId !== cleaned && /[A-Za-z0-9]/.test(rawId) && (rawId.includes('/') || rawId.includes('\\')),
  );
  const safeRawId = stripped
    ? sanitizePublicText(rawId!, { redactPaths: privacy.redactPaths })
    : undefined;
  return {
    modelName: cleaned,
    rawModelId: safeRawId && safeRawId !== cleaned ? safeRawId : undefined,
  };
}

function resolveRoleTotalDurationMs(race: RaceViewModel<string>, role: RaceRole): number {
  let sum = 0;
  for (const stage of RACE_WORK_STAGES) {
    const ms = race.stats?.[stage]?.roleDurations?.[role];
    if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) sum += ms;
  }
  if (sum === 0) {
    const fallback = race.roleViews[role]?.stageRoleDurationMs;
    if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0) return fallback;
  }
  return sum;
}

function resolveEffectiveOutcome(race: RaceViewModel<string>, mode: RaceWorkflowMode): RaceOutcome | undefined {
  const canonical = raceOutcome({ ...race, outcome: race.outcomeKind });
  if (canonical === 'delivered' && mode !== 'plan_only' && race.audit != null && !race.audit.passed) {
    return 'overridden';
  }
  return canonical;
}

function resolveVerdict(
  race: RaceViewModel<string>,
  mode: RaceWorkflowMode,
  outcome: RaceOutcome | undefined,
  S: BattleReportStrings,
): BattleVerdictBadge {
  if (race.stage !== 'done') {
    return { label: S.verdictInProgress, tone: 'accent', icon: 'trophy' };
  }
  if (outcome === 'overridden') {
    return { label: S.verdictOverridden, tone: 'warn', icon: 'warn' };
  }
  if (outcome === 'delivered') {
    if (race.unaudited) {
      return { label: S.verdictDeliveredUnaudited, tone: 'warn', icon: 'warn' };
    }
    if (mode === 'plan_only') {
      return { label: S.verdictDeliveredPlan, tone: 'ok', icon: 'check' };
    }
    if (mode === 'audit_repair') {
      return { label: S.verdictDeliveredAudit, tone: 'ok', icon: 'check' };
    }
    return { label: S.verdictDeliveredCode, tone: 'ok', icon: 'check' };
  }
  if (outcome === 'undelivered') {
    return { label: S.verdictUndelivered, tone: 'err', icon: 'fail' };
  }
  return { label: S.verdictAborted, tone: 'neutral', icon: 'warn' };
}

function resolveAuditorVoteLabel(
  race: RaceViewModel<string>,
  role: AuditorRole,
  roleLabels: Record<AuditorRole, string>,
  sub: { presetId?: string; label?: string } | undefined,
  lang: BattleReportLang,
  privacy: BattleReportPrivacy,
  fallback: string,
): string {
  const binding = race.auditRoleBindings?.[role];
  const raw = (() => {
    if (binding) return roleLabels[role] || fallback;
    if (sub?.presetId && BUILTIN_AUDIT_ROLE_PRESET_MAP.has(sub.presetId)) {
      return BUILTIN_AUDIT_ROLE_PRESET_MAP.get(sub.presetId)!.name[lang];
    }
    return sub?.label?.trim() || roleLabels[role] || fallback;
  })();
  return sanitizePublicText(raw, { redactPaths: privacy.redactPaths }) || fallback;
}

function resolveRepairLoopView(
  race: RaceViewModel<string>,
  outcome: RaceOutcome | undefined,
  ran: boolean,
  S: BattleReportStrings,
): BattleRepairLoopView | undefined {
  if (!ran) return undefined;
  const rounds = Number.isFinite(race.repairRound) ? Math.max(0, Math.round(race.repairRound)) : 0;
  const maxRounds = Number.isFinite(race.maxRepairRounds) ? Math.max(0, Math.round(race.maxRepairRounds)) : 0;
  if (race.stage !== 'done') {
    return { kind: 'in_progress', rounds, maxRounds, label: S.repairInProgress(rounds), tone: 'accent' };
  }
  if (outcome === 'overridden') {
    return { kind: 'overridden', rounds, maxRounds, label: S.repairOverridden(rounds), tone: 'warn' };
  }
  if (outcome === 'undelivered') {
    return {
      kind: 'undelivered',
      rounds,
      maxRounds,
      label: S.repairUndelivered(rounds, maxRounds),
      tone: 'err',
    };
  }
  if (outcome === 'aborted') {
    return { kind: 'aborted', rounds, maxRounds, label: S.repairAborted, tone: 'neutral' };
  }
  if (rounds <= 0) {
    return { kind: 'clean_pass', rounds: 0, maxRounds, label: S.repairCleanPass, tone: 'ok' };
  }
  return { kind: 'fixed_pass', rounds, maxRounds, label: S.repairFixedPass(rounds), tone: 'ok' };
}

function buildAuditSection(
  race: RaceViewModel<string>,
  outcome: RaceOutcome | undefined,
  participatesInAuditing: boolean,
  S: BattleReportStrings,
  lang: BattleReportLang,
  privacy: BattleReportPrivacy,
): { section: BattleAuditSection; repairRounds: BattleMarkdownRepairRound[] } {
  const auditors = activeAuditorRoles({
    roles: race.roles,
    eliminatedAuditors: race.eliminatedAuditors,
  });
  const roleLabels = resolveAuditRoleLabels(auditors, race.auditRoleBindings, lang);
  const filesChangedCount = race.roleViews.builder?.builderChangeSummary?.fileCount;
  const subAudits = race.audit?.subAudits;

  const votes: BattleAuditVoteView[] = auditors.flatMap<BattleAuditVoteView>((role) => {
    const cfg = race.roles[role];
    if (!cfg) return [];
    const engine = coerceEngineId(cfg.engine);
    const engName = safeEngineLabel(engine);
    const { modelName } = resolveCleanModel(race, role, engName, lang, privacy);
    const displayIdentity = `${engName} · ${modelName}`;
    const sub = subAudits?.find((s) => s.role === role);
    const label = resolveAuditorVoteLabel(race, role, roleLabels, sub, lang, privacy, S.roleAuditor);
    if (sub?.fault) {
      return [{ role, label, engine, engineName: engName, modelName, displayIdentity, status: 'fault' }];
    }
    if (sub) {
      return [
        {
          role,
          label,
          engine,
          engineName: engName,
          modelName,
          displayIdentity,
          status: sub.passed ? 'pass' : 'fail',
          issueCountText: sub.passed || sub.issues.length === 0 ? undefined : String(formatAuditIssueCount(sub)),
        },
      ];
    }
    // 仅有单路总结果（不存在 subAudits）且 race.audit 已产出时才回退；防止部分槽位未完成时误领其他审计员的失败票
    if ((subAudits && subAudits.length > 0) || !race.audit) {
      return [];
    }
    const singlePassed = race.audit.passed;
    return [
      {
        role,
        label,
        engine,
        engineName: engName,
        modelName,
        displayIdentity,
        status: singlePassed ? 'pass' : 'fail',
        issueCountText:
          !singlePassed && race.audit.issues.length > 0
            ? String(formatAuditIssueCount(race.audit))
            : undefined,
      },
    ];
  });

  const history = race.repairHistory ?? [];
  const uniqueIssueKeys = new Set<string>();
  const topIssueKeys = new Set<string>();
  let totalCaughtIssuesTruncated = false;
  const rawCaughtIssues: string[] = [];
  const trackIssue = (raw: string): void => {
    const key = raw.trim().toLowerCase();
    if (!key) return;
    uniqueIssueKeys.add(key);
  };
  const pushTopIssues = (items: readonly string[]): void => {
    for (const item of items) {
      const key = item.trim().toLowerCase();
      if (!key || topIssueKeys.has(key)) continue;
      topIssueKeys.add(key);
      rawCaughtIssues.push(item);
    }
  };

  const repairRounds: BattleMarkdownRepairRound[] = history.map((round) => {
    round.trigger.issues.forEach(trackIssue);
    (round.outcome?.issues ?? []).forEach(trackIssue);
    if (round.trigger.issuesTruncated || round.outcome?.issuesTruncated) {
      totalCaughtIssuesTruncated = true;
    }
    if (rawCaughtIssues.length === 0) {
      pushTopIssues(round.trigger.issues);
    }
    const decKey: RaceRepairDecision | 'unverified' | 'running' =
      round.decision ?? (round.endedAt === undefined ? 'running' : 'unverified');
    return {
      round: round.round,
      decisionLabel: S.timelineDecision[decKey],
      triggerIssues: privacy.hideAuditDetails
        ? []
        : round.trigger.issues
            .map((s) => sanitizePublicText(s, { redactPaths: privacy.redactPaths }))
            .filter(Boolean),
      triggerIssuesTruncated: Boolean(round.trigger.issuesTruncated),
      outcomePassed: round.outcome?.passed,
      outcomeIssues: privacy.hideAuditDetails
        ? []
        : (round.outcome?.issues ?? [])
            .map((s) => sanitizePublicText(s, { redactPaths: privacy.redactPaths }))
            .filter(Boolean),
      outcomeIssuesTruncated: Boolean(round.outcome?.issuesTruncated),
    };
  });

  if (race.audit && !race.audit.passed) {
    race.audit.issues.forEach(trackIssue);
    if (race.audit.issuesTruncated) totalCaughtIssuesTruncated = true;
    if (rawCaughtIssues.length === 0) {
      pushTopIssues(race.audit.issues);
    }
    const fillSubIssues = rawCaughtIssues.length === 0;
    for (const sub of race.audit.subAudits ?? []) {
      if (!sub.passed) {
        sub.issues.forEach(trackIssue);
        if (sub.issuesTruncated) totalCaughtIssuesTruncated = true;
        if (fillSubIssues) {
          pushTopIssues(sub.issues);
        }
      }
    }
  }
  const totalCaughtIssues = uniqueIssueKeys.size;

  const topIssues = privacy.hideAuditDetails
    ? []
    : rawCaughtIssues
        .map((issue) => sanitizePublicText(issue, { redactPaths: privacy.redactPaths }))
        .filter(Boolean);
  const ran = participatesInAuditing && Boolean(race.audit || history.length > 0);

  const safeRounds = Number.isFinite(race.repairRound) ? Math.max(0, Math.round(race.repairRound)) : 0;
  const safeMaxRounds = Number.isFinite(race.maxRepairRounds) ? Math.max(0, Math.round(race.maxRepairRounds)) : 0;
  return {
    section: {
      ran,
      passed: Boolean(race.audit?.passed),
      overridden: outcome === 'overridden',
      repairRounds: safeRounds,
      maxRepairRounds: safeMaxRounds,
      filesChangedCount,
      votes: ran ? votes : [],
      loop: resolveRepairLoopView(race, outcome, ran, S),
      topIssues,
      totalCaughtIssues,
      totalCaughtIssuesTruncated,
      issuesHiddenByPrivacy: Boolean(
        privacy.hideAuditDetails && (totalCaughtIssues > 0 || totalCaughtIssuesTruncated),
      ),
    },
    repairRounds,
  };
}

/** 对同 Agent + 同模型撞名选手做最小可读消歧（优先思考档位，其次 `#1/#2`），绝不使用 A/B/C。 */
function applyRacerDisambiguation(racers: BattleRacerItem[]): void {
  const groups = new Map<string, BattleRacerItem[]>();
  for (const r of racers) {
    const key = `${r.engine}::${r.modelName.toLowerCase()}`;
    const bucket = groups.get(key) ?? [];
    bucket.push(r);
    groups.set(key, bucket);
  }
  for (const bucket of groups.values()) {
    if (bucket.length <= 1) continue;
    const distinctEfforts = new Set(bucket.map((r) => r.effort ?? ''));
    if (distinctEfforts.size === bucket.length && bucket.every((r) => Boolean(r.effort))) {
      for (const r of bucket) {
        r.disambiguator = r.effort;
        r.displayIdentity = `${r.engineName} · ${r.modelName} (${r.effort})`;
      }
    } else {
      bucket.forEach((r, idx) => {
        r.disambiguator = `#${idx + 1}`;
        r.displayIdentity = `${r.engineName} · ${r.modelName} #${idx + 1}`;
      });
    }
  }
}

/** 将正文里的 `选手/方案 A-C` / `Racer/Plan A-C` 替换为真实模型名（跳过代码块与行内代码，零代号残留）。 */
function replaceRacerAliases(
  text: string,
  racers: readonly BattleRacerItem[],
): string {
  if (!text || racers.length === 0) return text;
  const modelCounts = new Map<string, number>();
  for (const r of racers) {
    const k = r.modelName.toLowerCase();
    modelCounts.set(k, (modelCounts.get(k) ?? 0) + 1);
  }
  const labelFor = (role: RacerRole): string | undefined => {
    const r = racers.find((x) => x.role === role);
    if (!r) return undefined;
    return (modelCounts.get(r.modelName.toLowerCase()) ?? 0) > 1 ? r.displayIdentity : r.modelName;
  };
  const aLabel = labelFor('racerA');
  const bLabel = labelFor('racerB');
  const cLabel = labelFor('racerC');
  // 单遍替换全部 A/B/C 代号（避免某模型名含 "Plan B" 时发生级联误替），英文保持严格大写
  const aliasRe =
    /(?:(?:选手|方案)\s*([ABC])(?![A-Za-z0-9_])|\b(?:[Rr]acer|[Pp]lan)\s+([ABC])(?![A-Za-z0-9_]))/g;
  const rewritePlainCaseSafe = (segment: string): string =>
    segment.replace(aliasRe, (match, zhLetter?: string, enLetter?: string, offset = 0, src = '') => {
      const letter = zhLetter ?? enLetter;
      const label = letter === 'A' ? aLabel : letter === 'B' ? bLabel : letter === 'C' ? cLabel : undefined;
      if (!label) return match;
      const prev = offset > 0 ? src[offset - 1]! : '';
      const next = offset + match.length < src.length ? src[offset + match.length]! : '';
      const needLead = /[\u4e00-\u9fff]/.test(prev);
      const needTrail = /[\u4e00-\u9fff]/.test(next);
      return `${needLead ? ' ' : ''}${label}${needTrail ? ' ' : ''}`;
    });

  // 共享 CommonMark 围栏/行内代码扫描器，防止误改 `~~~` / 4 反引号代码块与行内代码
  return mapOutsideMarkdownCode(text, rewritePlainCaseSafe);
}

/** 构造战报跨端权威视图模型（纯函数，无副作用）。 */
export function buildRaceBattleReportModel(
  race: RaceViewModel<string>,
  options: RaceBattleReportOptions,
): RaceBattleReportModel {
  const { lang, currency, privacy, overrides, includeFinalPlan } = options;
  const cnyRate = Number.isFinite(options.cnyRate) && options.cnyRate > 0 ? options.cnyRate : 7.2;
  const S = BATTLE_REPORT_STRINGS[lang];
  const mode = resolveRaceWorkflowMode(race.mode);
  const flowSpec = raceFlowSpec(mode);
  const outcome = resolveEffectiveOutcome(race, mode);
  const bodies: RaceViewBodies | undefined = options.bodies ?? race.bodies;
  const hasRacerC = Boolean(race.roles.racerC);

  const defaultTitle =
    sanitizePublicText(race.prompt, { redactPaths: privacy.redactPaths, maxChars: 140 }) || S.defaultUntitled;
  const rawOverrideTitle = overrides?.title?.trim();
  const title = rawOverrideTitle
    ? sanitizePublicText(rawOverrideTitle, { redactPaths: privacy.redactPaths, maxChars: 140 }) || defaultTitle
    : defaultTitle;

  const rawNote = overrides?.note?.trim();
  const note = rawNote
    ? sanitizePublicText(rawNote, { redactPaths: privacy.redactPaths, maxChars: 140 }) || undefined
    : undefined;

  const primaryTarget = strategyTargetRacer(race.adoptStrategy);
  const isStrictAdopt = Boolean(race.adoptStrategy?.startsWith('adopt'));

  const racers: BattleRacerItem[] = [];
  const activeRacers: RacerRole[] = [];
  const rawModelConfigs: BattleMarkdownRawModelEntry[] = [];

  if (flowSpec.participatesInPlanning) {
    for (const role of RACER_ROLES) {
      const cfg = race.roles[role];
      if (!cfg) continue;
      const eliminated = race.eliminated.includes(role);
      if (!eliminated) activeRacers.push(role);
      const engine = coerceEngineId(cfg.engine);
      const engName = safeEngineLabel(engine);
      const { modelName, rawModelId } = resolveCleanModel(race, role, engName, lang, privacy);
      const rv = race.roleViews[role];
      const durMs = resolveRoleTotalDurationMs(race, role);
      const totalTok = (rv?.inputTokens ?? 0) + (rv?.outputTokens ?? 0);
      const isWinner = !eliminated && primaryTarget === role;
      const costStr =
        !privacy.hideCost && rv?.costUsd && Number.isFinite(rv.costUsd) && rv.costUsd > 0
          ? formatRaceStatsCost(rv.costUsd, rv.costPartial, currency, cnyRate)
          : undefined;

      const rawCostUsd =
        !privacy.hideCost && rv?.costUsd && Number.isFinite(rv.costUsd) && rv.costUsd > 0
          ? rv.costUsd
          : undefined;
      const item: BattleRacerItem = {
        role,
        engine,
        engineName: engName,
        modelName,
        rawModelId,
        displayIdentity: `${engName} · ${modelName}`,
        effort: cfg.effort ? effortLabel(cfg.effort) : undefined,
        isWinner,
        statusTag: eliminated ? S.tagEliminated : isWinner ? S.tagWinner : S.tagPeer,
        eliminated,
        durationText: durMs > 0 ? fmtDurationPadded(durMs) : undefined,
        tokensText: totalTok > 0 ? fmtTokens(totalTok) : undefined,
        costText: costStr && costStr !== '—' ? costStr : undefined,
        durationMs: durMs > 0 ? durMs : undefined,
        costUsd: rawCostUsd,
      };
      racers.push(item);
    }
    applyRacerDisambiguation(racers);
    // 严格基于真实数据计算挑战者用时/费用差值（不生成「快 X% / 省 X%」标签，保持克制客观）
    const winItem = racers.find((r) => r.isWinner);
    const peers = racers.filter((r) => !r.isWinner);
    if (winItem && peers.length > 0) {
      for (const p of peers) {
        if (winItem.durationMs && p.durationMs) {
          const diffMs = p.durationMs - winItem.durationMs;
          if (Math.abs(diffMs) >= 1000) {
            const sign = diffMs > 0 ? '+' : '−';
            const absSec = Math.round(Math.abs(diffMs) / 1000);
            p.deltaDurationText =
              absSec < 60
                ? `${sign}${absSec}s`
                : `${sign}${Math.floor(absSec / 60)}m${absSec % 60 > 0 ? ` ${absSec % 60}s` : ''}`;
          }
        }
        if (!privacy.hideCost && winItem.costUsd && p.costUsd) {
          const diffUsd = p.costUsd - winItem.costUsd;
          const absDisplay = Math.abs(diffUsd) * (currency === 'cny' ? cnyRate : 1);
          if (absDisplay >= 0.01) {
            const sign = diffUsd > 0 ? '+' : '−';
            const formatted = fmtCost(Math.abs(diffUsd), currency, cnyRate);
            if (!formatted.startsWith('<')) p.deltaCostText = `${sign}${formatted}`;
          }
        }
      }
    }
    for (const r of racers) {
      if (r.rawModelId) {
        rawModelConfigs.push({ roleLabel: r.statusTag, engineName: r.engineName, rawModelId: r.rawModelId });
      }
    }
  }

  const supportRoles: BattleSupportRoleItem[] = [];
  if (flowSpec.participatesInPlanning && preJudgeModeHasRole(race.preJudgeMode)) {
    const pjCfg = race.roles.preJudge ?? race.roles.judge;
    if (pjCfg) {
      const eng = coerceEngineId(pjCfg.engine);
      const engName = safeEngineLabel(eng);
      const sourceRole: RaceRole = race.roles.preJudge ? 'preJudge' : 'judge';
      const { modelName, rawModelId } = resolveCleanModel(race, sourceRole, engName, lang, privacy);
      supportRoles.push({
        roleKey: 'preJudge',
        roleLabel: S.rolePreJudge,
        engine: eng,
        engineName: engName,
        modelName,
        rawModelId,
        displayIdentity: `${engName} · ${modelName}`,
        effort: pjCfg.effort ? effortLabel(pjCfg.effort) : undefined,
      });
    }
  }
  if (flowSpec.participatesInPlanning && race.roles.judge) {
    const eng = coerceEngineId(race.roles.judge.engine);
    const engName = safeEngineLabel(eng);
    const { modelName, rawModelId } = resolveCleanModel(race, 'judge', engName, lang, privacy);
    supportRoles.push({
      roleKey: 'judge',
      roleLabel: S.roleJudge,
      engine: eng,
      engineName: engName,
      modelName,
      rawModelId,
      displayIdentity: `${engName} · ${modelName}`,
      effort: race.roles.judge.effort ? effortLabel(race.roles.judge.effort) : undefined,
    });
  }
  const incompleteSnapshot = race.stage !== 'done' || outcome === 'aborted';
  const builderActuallyRan =
    race.repairRound > 0 ||
    Boolean(race.sessions.builder) ||
    Boolean(race.stats?.building && race.stats.building.durationMs > 0) ||
    Boolean(race.roleViews.builder?.builderChangeSummary?.fileCount);
  const builderRanOrExpected =
    flowSpec.participatesInBuilding &&
    Boolean(race.roles.builder) &&
    (mode === 'audit_repair' || incompleteSnapshot ? builderActuallyRan : true);
  if (builderRanOrExpected && race.roles.builder) {
    const eng = coerceEngineId(race.roles.builder.engine);
    const engName = safeEngineLabel(eng);
    const { modelName, rawModelId } = resolveCleanModel(race, 'builder', engName, lang, privacy);
    supportRoles.push({
      roleKey: 'builder',
      roleLabel: S.roleBuilder,
      engine: eng,
      engineName: engName,
      modelName,
      rawModelId,
      displayIdentity: `${engName} · ${modelName}`,
      effort: race.roles.builder.effort ? effortLabel(race.roles.builder.effort) : undefined,
    });
  }

  const auditors = activeAuditorRoles({
    roles: race.roles,
    eliminatedAuditors: race.eliminatedAuditors,
  });
  const auditorsActuallyRan =
    Boolean(race.audit) ||
    Boolean(race.repairHistory && race.repairHistory.length > 0) ||
    auditors.some((r) => Boolean(race.sessions[r])) ||
    Boolean(race.stats?.auditing && race.stats.auditing.durationMs > 0);
  if (
    flowSpec.participatesInAuditing &&
    auditors.length > 0 &&
    (!incompleteSnapshot || auditorsActuallyRan)
  ) {
    const labels = resolveAuditRoleLabels(auditors, race.auditRoleBindings, lang);
    for (const audRole of auditors) {
      const audCfg = race.roles[audRole];
      if (!audCfg) continue;
      const eng = coerceEngineId(audCfg.engine);
      const engName = safeEngineLabel(eng);
      const binding = race.auditRoleBindings?.[audRole];
      const { modelName, rawModelId } = resolveCleanModel(race, audRole, engName, lang, privacy);
      const isDefaultGeneral =
        auditors.length === 1 && (!binding || binding.presetId === DEFAULT_BUILTIN_AUDIT_PRESET_ID);
      supportRoles.push({
        roleKey: 'auditor',
        roleLabel: S.roleAuditor,
        engine: eng,
        engineName: engName,
        modelName,
        rawModelId,
        displayIdentity: `${engName} · ${modelName}`,
        effort: audCfg.effort ? effortLabel(audCfg.effort) : undefined,
        detail: isDefaultGeneral
          ? undefined
          : sanitizePublicText(labels[audRole] ?? '', { redactPaths: privacy.redactPaths }) || undefined,
      });
    }
  }
  for (const sr of supportRoles) {
    if (sr.rawModelId) {
      const lbl = sr.detail ? `${sr.roleLabel} · ${sr.detail}` : sr.roleLabel;
      rawModelConfigs.push({ roleLabel: lbl, engineName: sr.engineName, rawModelId: sr.rawModelId });
    }
  }

  const racerIdentityByRole = new Map<RacerRole, string>();
  for (const r of racers) {
    racerIdentityByRole.set(r.role, r.displayIdentity);
  }
  const fallbackMissingRacer = !flowSpec.participatesInPlanning ? S.designSourceLabel.source : '—';
  const provenanceLabels: Record<ProvenanceSourceKind, string> = {
    racerA: racerIdentityByRole.get('racerA') ?? fallbackMissingRacer,
    racerB: racerIdentityByRole.get('racerB') ?? fallbackMissingRacer,
    racerC: racerIdentityByRole.get('racerC') ?? fallbackMissingRacer,
    source: S.designSourceLabel.source,
    consensus: S.designSourceLabel.consensus,
    judge: S.designSourceLabel.judge,
    user: S.designSourceLabel.user,
  };

  // 全量解析供 Markdown 详报消费（不截断 110 字、不限制条数，并把正文内 A/B/C 替换为真实模型名）
  const rawProvenance = parseProvenanceTable(bodies?.finalPlan, {
    redactPaths: privacy.redactPaths,
    fullText: true,
  });
  const provenance: ParsedProvenanceSummary | undefined = rawProvenance
    ? {
        ...rawProvenance,
        rows: rawProvenance.rows.map((row) => ({
          ...row,
          point: replaceRacerAliases(row.point, racers),
          note: replaceRacerAliases(row.note, racers),
        })),
      }
    : undefined;
  const fullCritiques = parseRebuttalHighlights(bodies?.artifacts as RaceArtifacts | undefined, activeRacers, {
    redactPaths: privacy.redactPaths,
    fullText: true,
  });
  const rebuttals: BattleMarkdownCritiqueItem[] = [];
  const adopts: BattleMarkdownCritiqueItem[] = [];
  const racerByRole = new Map<RacerRole, BattleRacerItem>();
  for (const r of racers) racerByRole.set(r.role, r);
  for (const item of fullCritiques) {
    const actorItem = item.actor ? racerByRole.get(item.actor) : undefined;
    if (!actorItem) continue;
    const targetItem = item.target ? racerByRole.get(item.target) : undefined;
    const entry: BattleMarkdownCritiqueItem = {
      kind: item.kind === 'adopt' ? 'adopt' : 'rebuttal',
      actorLabel: actorItem.displayIdentity,
      targetLabel: targetItem?.displayIdentity,
      actorEngine: actorItem.engine,
      actorModelName: actorItem.modelName,
      targetEngine: targetItem?.engine,
      targetModelName: targetItem?.modelName,
      text: replaceRacerAliases(item.text, racers),
    };
    if (entry.kind === 'adopt') adopts.push(entry);
    else rebuttals.push(entry);
  }
  const tradeoffs = parseTradeoffHighlights(bodies?.finalPlan, {
    redactPaths: privacy.redactPaths,
    fullText: true,
  }).map((t) => replaceRacerAliases(t.text, racers));

  const { section: audit, repairRounds } = buildAuditSection(
    race,
    outcome,
    flowSpec.participatesInAuditing,
    S,
    lang,
    privacy,
  );

  // 统计账单（复用 @shared/race.resolveRaceStats，进行中赛马同步计入 stageClock.elapsedMs）
  const liveElapsedMs =
    race.stage !== 'done' && Number.isFinite(race.stageClock.elapsedMs)
      ? Math.max(0, race.stageClock.elapsedMs)
      : 0;
  const resolvedStats = resolveRaceStats(race, liveElapsedMs);
  const rawTotalDurMs = resolvedStats?.total.durationMs ?? 0;
  const totalDurMs = Number.isFinite(rawTotalDurMs) && rawTotalDurMs > 0 ? rawTotalDurMs : 0;
  const totalIn = resolvedStats?.total.inputTokens ?? 0;
  const totalOut = resolvedStats?.total.outputTokens ?? 0;
  const totalCached = resolvedStats?.total.cachedTokens ?? 0;
  const totalTok = totalIn + totalOut;
  const cacheHitPct =
    totalIn > 0 && totalCached > 0 ? Math.min(99, Math.round((totalCached / totalIn) * 100)) : undefined;

  const costUsd = resolvedStats?.total.costUsd;
  const costPartial = Boolean(resolvedStats?.costPartial);
  const primaryCostText = privacy.hideCost
    ? S.kpiCostHidden
    : formatRaceStatsCost(costUsd, costPartial, currency, cnyRate);
  const altCurrency: BattleReportCurrency = currency === 'cny' ? 'usd' : 'cny';
  const rawAltCost =
    !privacy.hideCost && costUsd !== undefined && costUsd > 0
      ? fmtCost(costUsd, altCurrency, cnyRate)
      : undefined;
  const secondaryCostText = rawAltCost
    ? costPartial && !rawAltCost.startsWith('<')
      ? `≈ ≥${rawAltCost}`
      : `≈ ${rawAltCost}`
    : !privacy.hideCost && totalTok > 0
      ? S.kpiCostUnpricedSub
      : undefined;

  const stages: BattleStageLedgerRow[] = (resolvedStats?.rows ?? []).map((row) => {
    const safeDur = Number.isFinite(row.durationMs) && row.durationMs > 0 ? row.durationMs : 0;
    return {
      stage: row.stage,
      label: S.stageLabel(row.stage, hasRacerC),
      durationMs: safeDur,
      durationText: fmtDurationPadded(safeDur),
      inputTokensText: row.settled ? fmtTokens(row.stats.inputTokens) : '—',
      outputTokensText: row.settled ? fmtTokens(row.stats.outputTokens) : '—',
      costText: privacy.hideCost
        ? '—'
        : row.settled
          ? formatRaceStatsCost(row.stats.costUsd, row.stats.costPartial, currency, cnyRate)
          : '—',
      settled: row.settled,
    };
  });

  const tokenBreakdownText =
    totalTok > 0
      ? `↑${fmtTokens(totalIn)} · ↓${fmtTokens(totalOut)}${cacheHitPct ? ` · ${S.cacheCompact(cacheHitPct)}` : ''}`
      : '—';

  const winner = racers.find((r) => r.isWinner);
  const adoptSummary = (() => {
    if (!race.adoptStrategy) return undefined;
    if (race.adoptStrategy === 'adoptSource') return S.adoptSourceDirect;
    if (race.adoptStrategy === 'preferSource') return S.adoptSourceBlend;
    if (!winner) return undefined;
    return isStrictAdopt ? S.adoptDirect(winner.displayIdentity) : S.adoptBlend(winner.displayIdentity);
  })();

  const verdict = resolveVerdict(race, mode, outcome, S);
  const dateTs = options.nowMs ?? (race.updatedAt || race.createdAt || Date.now());
  const finalPlanMarkdown =
    includeFinalPlan && bodies?.finalPlan?.trim()
      ? replaceRacerAliases(
          sanitizePublicBlock(bodies.finalPlan, { redactPaths: privacy.redactPaths }),
          racers,
        )
      : undefined;

  return {
    raceId: race.id,
    lang,
    mode,
    modeLabel: S.mode[mode],
    dateLabel: formatDateLabel(dateTs),
    title,
    defaultTitle,
    note,
    hasSourcePlan: Boolean(race.hasSourcePlan),
    outcome,
    verdict,
    winner,
    adoptSummary,
    racers,
    supportRoles,
    audit,
    telemetry: {
      totalDurationText: totalDurMs > 0 ? fmtDurationPadded(totalDurMs) : '—',
      totalTokensText: totalTok > 0 ? fmtTokens(totalTok) : '—',
      tokenBreakdownText,
      cacheHitPct,
      totalCostText: primaryCostText,
      secondaryCostText,
      costPartial,
      costHidden: privacy.hideCost,
      filesChangedCount: mode === 'plan_only' || !builderRanOrExpected ? undefined : audit.filesChangedCount,
      stages,
    },
    markdownDetails: {
      provenance,
      provenanceLabels,
      rebuttals,
      adopts,
      tradeoffs,
      repairRounds,
      finalPlanMarkdown,
      rawModelConfigs,
    },
  };
}
