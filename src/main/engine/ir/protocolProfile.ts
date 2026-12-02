import {
  DEFAULT_STEER_HANDOFF_TIMEOUT_MS,
  type SteerPolicy,
} from '@shared/steerPolicy';

export type { SteerAckMode, SteerTurnTopology } from '@shared/steerPolicy';
import { satisfiesVersionRange } from '../semver';

/**
 * ProtocolProfile — 引擎差异的数据化策略描述（挂在 MainEnginePlugin 上）。
 *
 * 硬规则 R3：共享语义内核只读本结构（绝不出现引擎 id 字面量比较或分支）；
 * 版本区间差异通过 `versionOverrides` 声明并经 `resolveProtocolProfile` 求值。
 */

export type KernelId =
  | 'background'
  | 'turnSettlement'
  | 'usage'
  | 'compaction'
  | 'retry'
  | 'question'
  | 'subagentCard'
  | 'steer';

export type KernelMode = 'legacy' | 'shadow' | 'authoritative';

/** `background` 场景与多回合后台接续契约分类（声明式真源，供录制器 / eval 共用）。 */
export type BackgroundScenarioLifecycle =
  | 'spontaneous-two-turn'
  | 'intra-or-spontaneous'
  | 'held-single-turn'
  | 'dispatch-pending'
  | 'subagent-intra-turn'
  | 'unsupported';

export interface BackgroundKernelProfile {
  /** 是否按 key 去重/索引（true = keyed + tombstone/live 校验）。 */
  readonly keyed: boolean;
  /** 是否存在「任务已结束、等待自起接续回合」的 pending 槽。 */
  readonly pendingChannel: boolean;
  /** pending 槽保鲜上限（ms；0 = 不武装）。 */
  readonly pendingTtlMs: number;
  /** tombstone 上限（0 = 关闭 tombstone，同 key 终态后允许重开）。 */
  readonly retiredMax: number;
  /** 匿名或早于登记到达的终态处理口径。 */
  readonly underflowPolicy: 'compensate' | 'ignore';
  /** 快照对账时豁免清扫的 task kind（如 `'task'`）。 */
  readonly exemptTaskKinds: readonly string[];
  /** 单作业兜底生命周期上限（ms；缺省表示不单另武装 per-job 定时器）。 */
  readonly perJobCeilingMs?: number;
  /** 模型化测试与不变量白名单：声明允许合法跨回合存活的任务种类。 */
  readonly survivableAcrossTurnKinds: readonly string[];
  /** `background` 场景生命周期契约分类。 */
  readonly scenarioLifecycle?: BackgroundScenarioLifecycle;
}

export interface TurnSettlementKernelProfile {
  /** 回合结束后的默认静默交卷窗口（ms，取代分散的 quiet window 常量）。 */
  readonly quietWindowMs: number;
  /** 自起续跑回合的静默收口窗口（ms）。 */
  readonly selfResumedQuietMs: number;
  /** 空转/重放 `turn.ended` 的延长确认窗（ms）。 */
  readonly noOpVerifyMs: number;
  /** 引擎是否会自发开启接续/后台回合（无在途 prompt）。 */
  readonly supportsSpontaneousTurns: boolean;
  /** 自发回合正常收尾时的默认 stopReason。 */
  readonly spontaneousStopReason: 'background' | 'end_turn';
  /** 续跑/注入标志模式。 */
  readonly continuationFlagMode: 'held' | 'spontaneous' | 'none';
  /** 是否启用空转重放终态守卫（`isNoOpTurnEnd`）。 */
  readonly supportsNoOpReplayGuard: boolean;
  /** 看门狗强杀时的终态 stopReason 口径。 */
  readonly watchdogKillStopReason: 'cancelled' | 'interrupted' | 'error';
  /** 回合终态时是否主动结清尚未作答的提问流。 */
  readonly settleOpenQuestionsOnTurnEnd: boolean;
  /** 自起回合收尾时是否附带 showStats（缺省 true；pi/antigravity 关闭）。 */
  readonly spontaneousShowStats?: boolean;
  /** `turn.ended` 是否恒定保留 `durationMs` 键（even when undefined，pi 口径）。 */
  readonly keepDurationKey?: boolean;
  /** `turn.ended` 是否恒定保留 `usage` 键（even when undefined，pi 口径）。 */
  readonly keepUsageKey?: boolean;
  /** error 帧缺省 `code` 时是否自动回退到 `errorMessage`（antigravity 口径）。 */
  readonly errorCodeFallbackToMessage?: boolean;
}
export interface UsageTimingProfile {
  readonly main: 'per-call' | 'wall-minus-busy' | 'none';
  readonly subagent: 'transcript-clock' | 'step-boundary' | 'none';
}

export interface UsageKernelProfile {
  readonly accountingSource: 'cumulative' | 'delta' | 'step-snapshot' | 'result-only';
  /** 原始输入字段是否已包含缓存命中量。 */
  readonly rawInputIncludesCache: boolean;
  readonly foldSubagentIntoParent: boolean;
  readonly allowApproxFallback: boolean;
  readonly contextResetOnCompaction: boolean;
  readonly supportsNegativeResetDetection: boolean;
  /** 用量生成时长能力声明（仅服务门禁、测试与 TurnInvariantMonitor；K3 禁读引擎 id）。 */
  readonly timing: UsageTimingProfile;
}

export interface CompactionKernelProfile {
  readonly mode: 'prompt-command' | 'control-rpc' | 'slash-execute' | 'rest-async';
  readonly autoTriggersSpontaneousTurn: boolean;
  readonly noopMeansCancel: boolean;
  readonly requiresProjectionRefreshAfter: boolean;
  /** 是否产出 `tool.upsert(toolKind:'compact')` 对话卡（缺省 true；pi / unsupported 关闭）。 */
  readonly emitsCard?: boolean;
  /** 开卡帧模式（缺省 `'patch'`；codex 使用 `'snapshot'`）。 */
  readonly openCardMode?: 'patch' | 'snapshot';
  /** 终态结卡帧模式（缺省 `'snapshot'`；codex / claude / dsh 使用 `'patch'`）。 */
  readonly settleCardMode?: 'patch' | 'snapshot';
  /** 自动压缩已完成 id 的有界去重容量（0 = 禁用；缺省 16）。 */
  readonly autoCardDedupMax?: number;
  /** 手动请求后等待自发回合认领的时间窗（ms；缺省 120_000）。 */
  readonly requestPendingWindowMs?: number;
  /** 压缩完成卡不含数值时，是否在随后的 token 水位下降帧上二次补全标题（codex）。 */
  readonly enrichTitleOnTokenDrop?: boolean;
  /** 终态卡是否同步写入 `content.text` 摘要/错误细节（opencode）。 */
  readonly includeSummaryContent?: boolean;
  /** 空闲且无在途/重置续接卡时是否允许孤立 `completed` 直接落卡（缺省 true；kimi 为 false）。 */
  readonly allowStandaloneCompleted?: boolean;
  /** 主/后台非压缩回合在途时，是否忽略 `compaction.started` 开卡（缺省 false；kimi 为 true，由完成帧独立落卡）。 */
  readonly ignoreStartedDuringActiveTurn?: boolean;
  /** 同一回合内多帧（如 boundary + result）是否按手动/自动车道复用同回合合成卡 id（claude）。 */
  readonly reuseCardWithinTurn?: boolean;
}

export interface RetryKernelProfile {
  readonly ownership: 'engine-frames' | 'client-chain' | 'hybrid';
  readonly maxEngineAttempts: number;
  readonly supportsCancelRetry: boolean;
  readonly retryableStopReasons: readonly string[];
  /** 是否向外发射结构化 `turn.retry.*` 帧（缺省由 `ownership === 'engine-frames'` 推断）。 */
  readonly emitsRetryFrames?: boolean;
  /** 用户可见 `system.notice` 公告策略（缺省 `'none'`）。 */
  readonly noticeMode?: 'none' | 'first-per-chain' | 'threshold';
  /** `noticeMode === 'threshold'` 时的连续失败触发阈值（缺省 3）。 */
  readonly noticeThreshold?: number;
  /** 回合终态时是否自动结清尚未收口的在途重试链（omp / opencode / kimi）。 */
  readonly settleOpenOnTurnEnd?: boolean;
  /** 帧未带 maxAttempts 时的默认值（缺省回落 `maxEngineAttempts`）。 */
  readonly defaultMaxAttempts?: number;
  /** `recovered` / `exhausted` 到来时是否要求当前已登记活跃链（缺省 true）。 */
  readonly requireActiveOnEnd?: boolean;
  /** 主动调用 `cancel` 时是否同步发射 `turn.retry.cancelled`（缺省 true）。 */
  readonly emitsCancelOnAbort?: boolean;
}

/** 提问真源通道：交互通道（interaction 承载提问，可跨回合）/ 工具生命周期（随工具调用收口）。 */
export type QuestionKernelAuthority = 'interaction-channel' | 'tool-lifecycle';

export interface QuestionKernelProfile {
  /** 提问权威通道（缺省 `tool-lifecycle`；Kimi 为 `interaction-channel`）。 */
  readonly authority?: QuestionKernelAuthority;
  readonly flow: 'multi-step-form' | 'single-request' | 'unsupported';
  readonly settleOpenOnTurnEnd: boolean;
  /** 是否支持多步提问中的「返回上一题」（`__back__`；缺省 true）。 */
  readonly supportsBackNavigation?: boolean;
  /** 显式跳过选项 id（缺省 `'skip'`；`null` 表示不做空答案回填跳过）。 */
  readonly defaultSkipOptionId?: string | null;
  /** `turn-end` 自动结清开放提问时是否同时下发 `permission.resolved`（缺省 false）。 */
  readonly emitResolvedOnSettleOpen?: boolean;
  /** `settleOpen` 未显式指定时是否默认清理空提问流（缺省 true）。 */
  readonly clearFlowsOnSettleOpen?: boolean;
}

export interface SubagentCardKernelProfile {
  readonly cardMode: 'patch' | 'snapshot';
  readonly closeDebounceMs: number;
  readonly splitCardsSupported: boolean;
  /** 是否发射子代理任务卡（pi 无子代理机制设为 false，缺省 true）。 */
  readonly supportsCards?: boolean;
  /** 开卡时是否默认带 `background: true` 标记（缺省 false）。 */
  readonly defaultBackground?: boolean;
  /** 已结清子代理元数据/回执墓碑的有界保留上限（缺省 64）。 */
  readonly boundedClosedMax?: number;
  /** 中断 / 断开时是否对在途卡统一补发 `canceled` 终态帧（缺省 false）。 */
  readonly emitCancelOnInterrupt?: boolean;
}

/** 无逐条确认引擎可用的干净切段信号（宿主据此放行边界回显）。 */
export type SteerBoundarySignalKind = 'protocol-ack' | 'step-boundary' | 'none';

/**
 * K8 steer 画像 —— 只描述协议事实，不含任何引擎 id 分支。
 *
 * `handoffTimeoutMs` 用于 turn-splitting 交接/撤回裁决；K8 自身不产出
 * `user.echo`，回显位置由 SessionManager 的共享策略决定。
 */
export interface SteerKernelProfile extends SteerPolicy {
  readonly cancelSupported: boolean;
  readonly boundarySignalKind: SteerBoundarySignalKind;
  readonly handoffTimeoutMs: number;
}

export const DEFAULT_STEER_KERNEL_PROFILE: SteerKernelProfile = {
  ackMode: 'unsupported',
  turnTopology: 'in-turn',
  cancelSupported: false,
  boundarySignalKind: 'none',
  handoffTimeoutMs: DEFAULT_STEER_HANDOFF_TIMEOUT_MS,
};

export interface ProtocolProfileBase {
  readonly kernels: Readonly<Record<KernelId, KernelMode>>;
  readonly background: BackgroundKernelProfile;
  readonly turnSettlement: TurnSettlementKernelProfile;
  readonly usage: UsageKernelProfile;
  readonly compaction: CompactionKernelProfile;
  readonly retry: RetryKernelProfile;
  readonly question: QuestionKernelProfile;
  readonly subagentCard: SubagentCardKernelProfile;
  readonly steer: SteerKernelProfile;
  readonly versionGates?: Readonly<Record<string, boolean | number | string>>;
}

export interface ProtocolProfilePatch {
  readonly kernels?: Partial<Record<KernelId, KernelMode>>;
  readonly background?: Partial<BackgroundKernelProfile>;
  readonly turnSettlement?: Partial<TurnSettlementKernelProfile>;
  readonly usage?: Partial<UsageKernelProfile>;
  readonly compaction?: Partial<CompactionKernelProfile>;
  readonly retry?: Partial<RetryKernelProfile>;
  readonly question?: Partial<QuestionKernelProfile>;
  readonly subagentCard?: Partial<SubagentCardKernelProfile>;
  readonly steer?: Partial<SteerKernelProfile>;
  readonly versionGates?: Readonly<Record<string, boolean | number | string>>;
}

export interface ProtocolVersionOverride {
  /** semver 区间表达式，如 `>=2.1.220` / `>=2.1.0 <2.1.251`。 */
  readonly range: string;
  readonly description?: string;
  readonly patch: ProtocolProfilePatch;
}

export interface ProtocolProfile extends ProtocolProfileBase {
  readonly versionOverrides?: readonly ProtocolVersionOverride[];
}

export interface ResolvedProtocolProfile extends ProtocolProfileBase {
  readonly resolvedVersion?: string;
  readonly matchedOverrides: readonly string[];
}

/** @deprecated 仅保留给历史影子对照测试；生产管线使用 createAuthoritativeKernelModes。 */
export function createLegacyKernelModes(overrides: Partial<Record<KernelId, KernelMode>> = {}): Readonly<Record<KernelId, KernelMode>> {
  return {
    background: 'legacy',
    turnSettlement: 'legacy',
    usage: 'legacy',
    compaction: 'legacy',
    retry: 'legacy',
    question: 'legacy',
    subagentCard: 'legacy',
    steer: 'legacy',
    ...overrides,
  };
}

export function createAuthoritativeKernelModes(
  overrides: Partial<Record<KernelId, KernelMode>> = {},
): Readonly<Record<KernelId, KernelMode>> {
  return {
    background: 'authoritative',
    turnSettlement: 'authoritative',
    usage: 'authoritative',
    compaction: 'authoritative',
    retry: 'authoritative',
    question: 'authoritative',
    subagentCard: 'authoritative',
    steer: 'authoritative',
    ...overrides,
  };
}

export function resolveProtocolProfile(
  profile: ProtocolProfile,
  engineVersion?: string,
): ResolvedProtocolProfile {
  let merged: ProtocolProfileBase = {
    kernels: { ...profile.kernels },
    background: { ...profile.background },
    turnSettlement: { ...profile.turnSettlement },
    usage: { ...profile.usage, timing: { ...profile.usage.timing } },
    compaction: { ...profile.compaction },
    retry: { ...profile.retry },
    question: { ...profile.question },
    subagentCard: { ...profile.subagentCard },
    steer: { ...profile.steer },
    ...(profile.versionGates ? { versionGates: { ...profile.versionGates } } : {}),
  };
  const matchedOverrides: string[] = [];

  if (profile.versionOverrides && profile.versionOverrides.length > 0) {
    for (const entry of profile.versionOverrides) {
      if (!satisfiesVersionRange(engineVersion, entry.range)) continue;
      matchedOverrides.push(entry.range);
      const p = entry.patch;
      merged = {
        kernels: p.kernels ? { ...merged.kernels, ...p.kernels } : merged.kernels,
        background: p.background ? { ...merged.background, ...p.background } : merged.background,
        turnSettlement: p.turnSettlement ? { ...merged.turnSettlement, ...p.turnSettlement } : merged.turnSettlement,
        usage: p.usage
          ? {
              ...merged.usage,
              ...p.usage,
              timing: p.usage.timing ? { ...merged.usage.timing, ...p.usage.timing } : merged.usage.timing,
            }
          : merged.usage,
        compaction: p.compaction ? { ...merged.compaction, ...p.compaction } : merged.compaction,
        retry: p.retry ? { ...merged.retry, ...p.retry } : merged.retry,
        question: p.question ? { ...merged.question, ...p.question } : merged.question,
        subagentCard: p.subagentCard ? { ...merged.subagentCard, ...p.subagentCard } : merged.subagentCard,
        steer: p.steer ? { ...merged.steer, ...p.steer } : merged.steer,
        ...(merged.versionGates || p.versionGates
          ? { versionGates: { ...(merged.versionGates ?? {}), ...(p.versionGates ?? {}) } }
          : {}),
      };
    }
  }

  return {
    ...merged,
    ...(engineVersion ? { resolvedVersion: engineVersion } : {}),
    matchedOverrides,
  };
}

const DEFAULT_PROTOCOL_PROFILE_BASE: ProtocolProfileBase = {
  kernels: createLegacyKernelModes(),
  background: {
    keyed: true,
    pendingChannel: false,
    pendingTtlMs: 0,
    retiredMax: 64,
    underflowPolicy: 'ignore',
    exemptTaskKinds: [],
    survivableAcrossTurnKinds: [],
  },
  turnSettlement: {
    quietWindowMs: 2_000,
    selfResumedQuietMs: 0,
    noOpVerifyMs: 45_000,
    supportsSpontaneousTurns: false,
    spontaneousStopReason: 'end_turn',
    continuationFlagMode: 'none',
    supportsNoOpReplayGuard: false,
    watchdogKillStopReason: 'interrupted',
    settleOpenQuestionsOnTurnEnd: false,
  },
  usage: {
    accountingSource: 'delta',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: true,
    allowApproxFallback: false,
    contextResetOnCompaction: false,
    supportsNegativeResetDetection: false,
    timing: { main: 'none', subagent: 'none' },
  },
  compaction: {
    mode: 'prompt-command',
    autoTriggersSpontaneousTurn: false,
    noopMeansCancel: false,
    requiresProjectionRefreshAfter: false,
  },
  retry: {
    ownership: 'engine-frames',
    maxEngineAttempts: 3,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
  },
  question: {
    authority: 'tool-lifecycle',
    flow: 'multi-step-form',
    settleOpenOnTurnEnd: false,
  },
  subagentCard: {
    cardMode: 'snapshot',
    closeDebounceMs: 0,
    splitCardsSupported: false,
  },
  steer: DEFAULT_STEER_KERNEL_PROFILE,
};

export function defineProtocolProfile(
  spec: ProtocolProfilePatch & { readonly versionOverrides?: readonly ProtocolVersionOverride[] },
): ProtocolProfile {
  const base = DEFAULT_PROTOCOL_PROFILE_BASE;
  return {
    kernels: spec.kernels ? { ...base.kernels, ...spec.kernels } : base.kernels,
    background: spec.background ? { ...base.background, ...spec.background } : base.background,
    turnSettlement: spec.turnSettlement ? { ...base.turnSettlement, ...spec.turnSettlement } : base.turnSettlement,
    usage: spec.usage ? { ...base.usage, ...spec.usage } : base.usage,
    compaction: spec.compaction ? { ...base.compaction, ...spec.compaction } : base.compaction,
    retry: spec.retry ? { ...base.retry, ...spec.retry } : base.retry,
    question: spec.question ? { ...base.question, ...spec.question } : base.question,
    subagentCard: spec.subagentCard ? { ...base.subagentCard, ...spec.subagentCard } : base.subagentCard,
    steer: spec.steer ? { ...base.steer, ...spec.steer } : base.steer,
    ...(spec.versionGates ? { versionGates: spec.versionGates } : {}),
    ...(spec.versionOverrides ? { versionOverrides: spec.versionOverrides } : {}),
  };
}
