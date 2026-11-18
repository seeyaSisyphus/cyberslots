/**
 * acpSessionCore —— ACP 会话状态与生命周期共享核（Knife 2）。
 *
 * 把 Antigravity / Qoder 两家 ACP 适配器里同形的会话状态与工具卡管线收口：
 *  1. ToolCardController（各适配器经 WireDecoder / 调用方逐帧显式声明 mode='patch'|'snapshot'）；
 *  2. toolArgs（toolCallId -> 累积 rawInput）与 planTextByTool（toolCallId -> plan正文）；
 *  3. contextUsed / contextSize / costUsd + TurnUsageAccumulator；
 *  4. configOptions 读取与查找（经 acpConfigOption 统一语义）；
 *  5. pendingPermissions 账本与统一取消清理。
 *
 * 差异语义（Antigravity 自起回合/Elicitation/quota 文案；Qoder BYOK 重试/排队公告/
 * error 前缀剥离）及顶层 capability emit 锚点仍保留在各自适配器中。
 */
import type { EmittedEventSink, UsageKernelProfile } from '../ir';
import type { ToolCallContent, ToolCallStatus, UsageInfo } from '@shared/types';

import { ToolCardController, type ToolCardFrameMode } from '../lifecycle/toolCardController';
import type { ToolCardPatch } from '../lifecycle/toolCardRegistry';
import type { ToolUpsertEvent } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import type { TurnWatchdog } from '../turnWatchdog';
import { acpConfigOption, isAcpRecord, type AcpConfigOptionLike } from './acpWire';

export interface AcpSessionCoreOptions {
  emit?: EmittedEventSink;
  toolCards?: ToolCardController;
  getCwd: () => string | undefined;
  initialContextSize?: number;
  usageProfile?: UsageKernelProfile;
  onToolNonTerminal?: (toolCallId: string) => void;
  onToolTerminal?: (toolCallId: string) => void;
}

export interface AcpToolUpdateInput {
  toolCallId: string;
  turnId: number;
  mode?: ToolCardFrameMode;
  toolName?: string;
  title?: string;
  toolKind?: string;
  status?: ToolCallStatus;
  content?: ToolCallContent;
  locations?: string[];
  watchdog: TurnWatchdog;
}

export interface AcpUsageSnapshot {
  used: number;
  size: number;
  costUsd?: number;
}

export class AcpSessionCore<
  TPerm,
  TConfigOpt extends AcpConfigOptionLike = AcpConfigOptionLike,
> {
  readonly toolCards: ToolCardController;
  readonly toolArgs = new Map<string, Record<string, unknown>>();
  readonly planTextByTool = new Map<string, string>();
  readonly pendingPermissions = new Map<string, TPerm>();
  readonly turnUsage: TurnUsageAccumulator;

  configOptions: TConfigOpt[] = [];
  contextUsed = 0;
  contextSize: number;
  costUsd = 0;

  private readonly onToolNonTerminal: ((toolCallId: string) => void) | undefined;
  private readonly onToolTerminal: ((toolCallId: string) => void) | undefined;

  constructor(opts: AcpSessionCoreOptions) {
    this.turnUsage = new TurnUsageAccumulator({ profile: opts.usageProfile });
    this.contextSize = opts.initialContextSize ?? 0;
    this.onToolNonTerminal = opts.onToolNonTerminal;
    this.onToolTerminal = opts.onToolTerminal;
    if (opts.toolCards) {
      this.toolCards = opts.toolCards;
    } else if (opts.emit) {
      this.toolCards = new ToolCardController({
        emit: opts.emit,
        getCwd: opts.getCwd,
        cleanTitle: 'execute-only',
        settledGuard: true,
      });
    } else {
      throw new Error('AcpSessionCore requires either toolCards or emit');
    }
  }

  /** 合并并持久化同一 toolCallId 的增量 rawInput。 */
  mergeToolArgs(toolCallId: string, rawInput: unknown): Record<string, unknown> | undefined {
    const merged = isAcpRecord(rawInput)
      ? { ...(this.toolArgs.get(toolCallId) ?? {}), ...rawInput }
      : this.toolArgs.get(toolCallId);
    if (merged) this.toolArgs.set(toolCallId, merged);
    return merged;
  }

  /** 按需登记首次出现的 planText；返回 true 时由适配器负责 emit plan.document。 */
  capturePlanText(toolCallId: string, planText: string | undefined, isUpdate: boolean): boolean {
    if (!planText || isUpdate) return false;
    this.planTextByTool.set(toolCallId, planText);
    return true;
  }

  /** 统一推进工具卡生命周期、看门狗租约与终态清理。 */
  emitToolUpdate(input: AcpToolUpdateInput): ToolUpsertEvent | undefined {
    const frame: ToolCardPatch & { turnId: number; toolCallId: string } = {
      turnId: input.turnId,
      toolCallId: input.toolCallId,
      ...(input.toolName === undefined ? {} : { toolName: input.toolName }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.toolKind === undefined ? {} : { toolKind: input.toolKind }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.locations === undefined ? {} : { locations: input.locations }),
    };
    const event = this.toolCards.emitUpsert(frame, input.mode ? { mode: input.mode } : undefined);
    if (input.status === 'in_progress' || input.status === 'pending') {
      input.watchdog.holdTool(input.toolCallId);
      this.onToolNonTerminal?.(input.toolCallId);
    } else if (
      input.status === 'completed' ||
      input.status === 'failed' ||
      input.status === 'canceled'
    ) {
      input.watchdog.releaseTool(input.toolCallId);
      this.toolArgs.delete(input.toolCallId);
      this.onToolTerminal?.(input.toolCallId);
    }
    return event;
  }

  setConfigOptions(options: readonly TConfigOpt[]): void {
    this.configOptions = [...options];
  }

  findConfigOption(id: string): TConfigOpt | undefined {
    return acpConfigOption(this.configOptions, id);
  }

  /** 写入 ACP usage_update 水位与费用；事件发射留在适配器保持 emit parity 可见性。 */
  applyUsageUpdate(usage: { used: number; size: number; costUsd?: number }): void {
    this.contextUsed = usage.used;
    if (usage.size > 0) this.contextSize = usage.size;
    if (usage.costUsd !== undefined) this.costUsd = usage.costUsd;
  }

  setContextWindow(size: number): boolean {
    if (!(size > 0)) return false;
    this.contextSize = size;
    return true;
  }

  usageUpdateSnapshot(): AcpUsageSnapshot {
    return {
      used: this.contextUsed,
      size: this.contextSize,
      ...(this.costUsd > 0 ? { costUsd: this.costUsd } : {}),
    };
  }

  finishTurnUsage(): UsageInfo | undefined {
    this.turnUsage.setContext({
      used: this.contextUsed || undefined,
      max: this.contextSize || undefined,
    });
    return this.turnUsage.finish();
  }

  cancelPermissions(onCancel: (requestId: string, entry: TPerm) => void): number {
    const count = this.pendingPermissions.size;
    if (count === 0) return 0;
    for (const [requestId, entry] of this.pendingPermissions) {
      onCancel(requestId, entry);
    }
    this.pendingPermissions.clear();
    return count;
  }

  resetTurnState(): void {
    this.turnUsage.reset();
    this.toolArgs.clear();
    this.toolCards.clear();
    this.planTextByTool.clear();
  }

  clearGenerationState(): void {
    this.toolCards.clear();
    this.toolArgs.clear();
    this.planTextByTool.clear();
  }
}
