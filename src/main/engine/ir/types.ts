import type {
  BrowserActionPreview,
  ComputerActionPreview,
  GoalInfo,
  KimiCatalogModel,
  PermissionMode,
  PermissionOptionView,
  PlanEntry,
  SessionMeta,
  SessionStatus,
  SlashCommandInfo,
  ToolCallContent,
  ToolCallStatus,
  TurnOrigin,
  UsageInfo,
} from '@shared/types';
import type { ErrorDetail, ErrorRawDetail } from '@shared/errorDetail';
import type { BackgroundTaskStatus, BackgroundTaskView } from '@shared/backgroundTask';
import type { ToolCardFrameMode } from '../lifecycle/toolCardController';
export type { ToolCardFrameMode };

/**
 * Canonical IR —— 适配器协议解码器与生命周期内核之间的统一中间帧（Stage 3）。
 *
 * 设计约束：
 *  1. 只承接「适配器可从引擎协议解码的帧」（host / product 事件如 `cron.*`、
 *     `remote.*`、`background.task.*`、`session.dispatch*` 不在此列）；
 *  2. 工具卡帧 `tool.upsert` 强制显式声明 `mode: 'patch' | 'snapshot'`，各适配器逐帧显式
 *     选择方言，不再依赖 Controller 全局开关；
 *  3. 解码器只负责 Wire -> CanonicalFrame[]（纯函数，无副作用），状态融合与
 *     `EngineEvent` 发射一律经由 `CanonicalLifecycleKernel`。
 */
export type CanonicalFrame =
  | { kind: 'session.status'; status: SessionStatus; detail?: string }
  | { kind: 'session.meta'; patch: Partial<SessionMeta> & { resumeDowngraded?: boolean } }
  | {
      kind: 'session.contextLost';
      turnId?: number;
      reason: 'provider-session-conflict' | string;
      transcript: string;
    }
  | { kind: 'turn.started'; turnId: number; origin?: TurnOrigin }
  | {
      kind: 'turn.ended';
      turnId: number;
      stopReason: string;
      usage?: UsageInfo;
      durationMs?: number;
      apiDurationMs?: number;
      outputDurationMs?: number;
      subagentDurationMs?: number;
      resolvedModel?: string;
      showStats?: boolean;
      backgroundKind?: 'compact' | 'goal-idle' | 'task';
      backgroundPending?: boolean;
      quotaExhausted?: boolean;
      userStopped?: boolean;
    }
  | {
      kind: 'user.echo';
      turnId: number;
      text: string;
      attachments?: string[];
      messageId?: string;
      sentAsGoal?: boolean;
    }
  | { kind: 'steer.confirmed'; turnId: number; messageId: string }
  | { kind: 'steer.cancelled'; messageId: string; reason: 'user' | 'engine' }
  | { kind: 'text.delta'; turnId: number; text: string; messageId?: string }
  | { kind: 'thinking.delta'; turnId: number; text: string; durationMs?: number; messageId?: string }
  | { kind: 'thinking.promote'; turnId: number; text: string; messageId?: string }
  | { kind: 'text.continued'; turnId: number; messageId: string; reason: 'todo_reminder' }
  | CanonicalToolUpsertFrame
  | { kind: 'plan.update'; turnId: number; entries: PlanEntry[]; sessionLevel?: boolean }
  | { kind: 'plan.document'; turnId: number; text: string; questionRequestId?: string }
  | {
      kind: 'permission.request';
      turnId: number;
      requestId: string;
      isQuestion: boolean;
      multiSelect?: boolean;
      canBack?: boolean;
      title: string;
      body?: string;
      placeholder?: string;
      prefill?: string;
      defaultSelected?: string[];
      planReview?: boolean;
      planReviewIntent?: boolean;
      allowFreeText?: boolean;
      background?: boolean;
      /** 是否阻塞前台回合（缺省由 background 推导，见 `@shared/interactionPolicy`）。 */
      blocking?: boolean;
      /** 存活维度：turn = 回合末收口；session = 跨回合等待作答。 */
      persistence?: 'turn' | 'session';
      /** 显式「返回上一题」重开：折叠层据此复位旧卡（普通服务端重放不得携带）。 */
      reopen?: boolean;
      toolCallId?: string;
      options: PermissionOptionView[];
      origin?: 'engine' | 'browser' | 'computer';
      browserAction?: BrowserActionPreview;
      computerAction?: ComputerActionPreview;
    }
  | { kind: 'permission.resolved'; requestId: string; optionId?: string | string[]; note?: string }
  | { kind: 'commands.update'; commands: SlashCommandInfo[] }
  | { kind: 'models.update'; current: string; available: string[]; catalog?: KimiCatalogModel[] }
  | { kind: 'subagents.update'; applied: boolean; key?: string; degraded?: boolean; reverted?: boolean }
  | { kind: 'subagents.conflict'; env?: string; active: boolean }
  | { kind: 'modes.update'; current: PermissionMode; available: PermissionMode[]; planMode: boolean }
  | { kind: 'thinking.update'; current: string; available: string[]; model?: string }
  | {
      kind: 'usage.update';
      used: number;
      size: number;
      costUsd?: number;
      origin?: 'model-switch' | 'resume-seed';
    }
  | { kind: 'usage.subagent-duration'; turnId?: number; durationMs: number }
  | { kind: 'swarm.update'; active: boolean }
  | { kind: 'tower.update'; active: boolean }
  | { kind: 'tower.members'; running: number; total: number }
  | { kind: 'goal.update'; goal: GoalInfo | null }
  | {
      kind: 'background.status';
      change: 'started' | 'terminated' | 'timeout' | 'reset';
      alive: number;
      pending: number;
      title?: string;
      expectContinuation?: false;
    }
  | { kind: 'background.task.upsert'; task: BackgroundTaskView }
  | {
      kind: 'background.task.settled';
      taskId: string;
      status: BackgroundTaskStatus;
      exitCode?: number;
      error?: string;
      timedOut?: boolean;
      endedAt?: number;
    }
  | { kind: 'background.task.lost'; reason?: string }
  | { kind: 'background.task.reset' }
  | {
      kind: 'turn.retry.scheduled';
      turnId: number;
      retryId: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      nextAt: number;
      message: string;
    }
  | {
      kind: 'turn.retry.started';
      turnId: number;
      retryId: string;
      attempt: number;
      maxAttempts?: number;
      phase?: 'waiting' | 'running';
      message?: string;
      source?: 'client' | 'engine' | 'provider';
    }
  | {
      kind: 'turn.retry.recovered';
      turnId: number;
      retryId: string;
      attempts?: number;
      source?: 'client' | 'engine' | 'provider';
    }
  | {
      kind: 'turn.retry.exhausted';
      turnId: number;
      retryId: string;
      attempts: number;
      message?: string;
      source?: 'client' | 'engine' | 'provider';
    }
  | { kind: 'turn.retry.cancelled'; turnId: number; retryId: string }
  | { kind: 'system.notice'; turnId: number; text: string }
  | {
      kind: 'error';
      turnId?: number;
      message: string;
      source: 'client' | 'engine' | 'provider';
      quotaExhausted?: boolean;
      detail?: ErrorDetail;
      code?: string;
      transient?: boolean;
      status?: number;
      raw?: ErrorRawDetail | string;
      quotaEmail?: string;
      quotaResetsInSeconds?: number;
      retryText?: string;
      retryDisplayText?: string;
      retryMaxAttempts?: number;
      retryDelayMs?: number;
    };

export interface CanonicalToolUpsertFrame {
  kind: 'tool.upsert';
  turnId: number;
  toolCallId: string;
  /** 显式结构语义：'patch' = 增量/终态防丢键补全，'snapshot' = 全量累积视图。 */
  mode: ToolCardFrameMode;
  toolName?: string;
  title?: string;
  toolKind?: string;
  status?: ToolCallStatus;
  content?: ToolCallContent;
  locations?: string[];
}

export type CanonicalFrameKind = CanonicalFrame['kind'];

export const IR_FRAME_KINDS = [
  'session.status',
  'session.meta',
  'session.contextLost',
  'turn.started',
  'turn.ended',
  'user.echo',
  'steer.confirmed',
  'steer.cancelled',
  'text.delta',
  'thinking.delta',
  'thinking.promote',
  'text.continued',
  'tool.upsert',
  'plan.update',
  'plan.document',
  'permission.request',
  'permission.resolved',
  'commands.update',
  'models.update',
  'subagents.update',
  'subagents.conflict',
  'modes.update',
  'thinking.update',
  'usage.update',
  'usage.subagent-duration',
  'swarm.update',
  'tower.update',
  'tower.members',
  'goal.update',
  'background.status',
  'background.task.upsert',
  'background.task.settled',
  'background.task.lost',
  'background.task.reset',
  'turn.retry.scheduled',
  'turn.retry.started',
  'turn.retry.recovered',
  'turn.retry.exhausted',
  'turn.retry.cancelled',
  'system.notice',
  'error',
] as const satisfies readonly CanonicalFrameKind[];

export const IR_FRAME_KIND_SET: ReadonlySet<string> = new Set<string>(IR_FRAME_KINDS);
