/**
 * ToolCardController —— 生命周期内核控制反转壳（Knife 1a）。
 *
 * 把各适配器里各自重写的 `ToolCardRegistry` / `SettledTools` / `buildToolCard` /
 * `openToolCard` / `settleToolCard` / `toolCardFrame` / `changedToolContent` /
 * `declaredToolContent` / `lostToolContentKeys` 收口为统一状态控制器。
 */
import type { ToolCallContent, ToolCallStatus } from '@shared/types';

import {
  buildToolCard,
  SettledTools,
  type TitleCleanPolicy,
  type ToolCardFrame,
  type ToolCardOpts,
  type ToolUpsertEvent,
} from '../toolCard';
import {
  isTerminal,
  ToolCardRegistry,
  type SweepReason,
  type ToolCardPatch,
  type ToolCardState,
} from './toolCardRegistry';

export type ToolCardFrameMode = 'patch' | 'snapshot';

export interface ToolCardLostContentInfo {
  toolCallId: string;
  lostKeys: string[];
}

export interface ToolCardControllerOptions {
  emit?: (event: ToolUpsertEvent) => void;
  getCwd?: () => string | undefined;
  cleanTitle?: TitleCleanPolicy;
  settledGuard?: boolean;
  settled?: SettledTools;
  onLostContent?: (info: ToolCardLostContentInfo) => void;
}

export interface ToolCardControllerFrame extends ToolCardFrame {
  mode?: ToolCardFrameMode;
}

export interface ToolCardControllerCallOpts extends ToolCardOpts {
  emit?: boolean;
  mode?: ToolCardFrameMode;
}

function sameToolContentValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => sameToolContentValue(item, b[idx]));
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.hasOwn(recB, k) && sameToolContentValue(recA[k], recB[k]));
}

export function changedToolContent(
  previous: ToolCallContent | undefined,
  next: ToolCallContent | undefined,
): ToolCallContent | undefined {
  if (next === undefined) return undefined;
  const before = previous as Record<string, unknown> | undefined;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(next as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (before !== undefined && sameToolContentValue(before[key], value)) continue;
    patch[key] = value;
  }
  return Object.keys(patch).length > 0 ? (patch as ToolCallContent) : undefined;
}

export function declaredToolContent(
  merged: ToolCallContent | undefined,
  declared: ToolCallContent | undefined,
): ToolCallContent | undefined {
  if (merged === undefined || declared === undefined) return undefined;
  const source = merged as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(declared as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (source[key] !== undefined) out[key] = source[key];
  }
  return Object.keys(out).length > 0 ? (out as ToolCallContent) : undefined;
}

export function lostToolContentKeys(
  before: ToolCallContent | undefined,
  after: ToolCallContent | undefined,
): string[] {
  if (before === undefined) return [];
  const afterRec = after as Record<string, unknown> | undefined;
  const lost: string[] = [];
  for (const [key, value] of Object.entries(before as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (afterRec?.[key] === undefined) lost.push(key);
  }
  return lost;
}

export function toolCardFrameFromState(state: ToolCardState, turnId: number): ToolCardFrame {
  return {
    turnId,
    toolCallId: state.toolCallId,
    ...(state.toolName === undefined ? {} : { toolName: state.toolName }),
    ...(state.toolKind === undefined ? {} : { toolKind: state.toolKind }),
    ...(state.title === undefined ? {} : { title: state.title }),
    status: state.status,
    ...(state.content === undefined ? {} : { content: state.content }),
    ...(state.locations === undefined ? {} : { locations: state.locations }),
  };
}

function patchFromFrame(frame: ToolCardFrame): ToolCardPatch {
  return {
    ...(frame.toolName === undefined ? {} : { toolName: frame.toolName }),
    ...(frame.toolKind === undefined ? {} : { toolKind: frame.toolKind }),
    ...(frame.title === undefined ? {} : { title: frame.title }),
    ...(frame.status === undefined ? {} : { status: frame.status }),
    ...(frame.content === undefined ? {} : { content: frame.content }),
    ...(frame.locations === undefined ? {} : { locations: frame.locations }),
  };
}

function stripControllerMeta(frame: ToolCardControllerFrame): ToolCardFrame {
  const { mode: _mode, ...plain } = frame;
  return plain;
}

export class ToolCardController {
  private readonly registry = new ToolCardRegistry();
  private readonly settled: SettledTools | undefined;
  private readonly emitFn: ((event: ToolUpsertEvent) => void) | undefined;
  private readonly getCwd: (() => string | undefined) | undefined;
  private readonly cleanTitle: TitleCleanPolicy | undefined;
  private readonly onLostContent: ((info: ToolCardLostContentInfo) => void) | undefined;

  constructor(options: ToolCardControllerOptions = {}) {
    this.emitFn = options.emit;
    this.getCwd = options.getCwd;
    this.cleanTitle = options.cleanTitle;
    this.settled = options.settled ?? (options.settledGuard ? new SettledTools() : undefined);
    this.onLostContent = options.onLostContent;
  }

  open(frame: ToolCardControllerFrame, opts?: ToolCardControllerCallOpts): ToolUpsertEvent | undefined {
    const mergedOpts = this.mergeOpts(opts);
    const plain = stripControllerMeta(frame);
    if (!frame.toolCallId) {
      return this.maybeEmit(buildToolCard(plain, mergedOpts), opts?.emit);
    }
    const existing = this.registry.get(frame.toolCallId);
    const waveAdvanced =
      (plain.content?.subagent?.wave ?? 1) > (existing?.content?.subagent?.wave ?? 1);
    if (waveAdvanced) {
      this.settled?.delete(frame.toolCallId);
    }
    const state = this.registry.upsert(
      frame.toolCallId,
      existing?.turnId ?? frame.turnId,
      patchFromFrame(plain),
    );
    const effectiveMode: ToolCardFrameMode = frame.mode ?? opts?.mode ?? 'patch';
    const targetFrame =
      effectiveMode === 'snapshot' ? toolCardFrameFromState(state, frame.turnId) : plain;
    return this.maybeEmit(buildToolCard(targetFrame, mergedOpts), opts?.emit);
  }

  patch(
    toolCallId: string,
    turnId: number,
    content: ToolCallContent | undefined,
  ): ToolCardState | undefined {
    if (!toolCallId) return undefined;
    const existing = this.registry.get(toolCallId);
    return this.registry.upsert(
      toolCallId,
      existing?.turnId ?? turnId,
      content === undefined ? {} : { content },
    );
  }

  settle(
    frame: ToolCardControllerFrame & { status?: ToolCallStatus },
    opts?: ToolCardControllerCallOpts,
  ): ToolUpsertEvent | undefined {
    const plain = stripControllerMeta(frame);
    if (!frame.toolCallId) {
      return this.maybeEmit(buildToolCard(plain, this.mergeOpts(opts)), opts?.emit);
    }
    if (!isTerminal(frame.status)) {
      return this.open(frame, opts);
    }
    const mergedOpts = this.mergeOpts(opts);
    const existing = this.registry.get(frame.toolCallId);
    const effectiveMode: ToolCardFrameMode = frame.mode ?? opts?.mode ?? 'snapshot';

    if (existing === undefined) {
      const state = this.registry.openAndSettle(
        frame.toolCallId,
        frame.turnId,
        patchFromFrame(plain),
      );
      const targetFrame =
        effectiveMode === 'patch'
          ? { ...plain, status: state.status }
          : toolCardFrameFromState(state, frame.turnId);
      return this.maybeEmit(buildToolCard(targetFrame, mergedOpts), opts?.emit);
    }

    const before = existing.content;
    const waveAdvanced =
      (plain.content?.subagent?.wave ?? 1) > (before?.subagent?.wave ?? 1);
    if (waveAdvanced) {
      this.settled?.delete(frame.toolCallId);
    }
    if (effectiveMode === 'snapshot') {
      const state = this.registry.settle(
        frame.toolCallId,
        existing.turnId,
        patchFromFrame(plain),
      );
      const rawLostKeys = lostToolContentKeys(before, state.content);
      const lostKeys =
        waveAdvanced && plain.content?.text === undefined
          ? rawLostKeys.filter((k) => k !== 'text')
          : rawLostKeys;
      if (lostKeys.length > 0) {
        this.onLostContent?.({ toolCallId: frame.toolCallId, lostKeys });
      }
      return this.maybeEmit(
        buildToolCard(toolCardFrameFromState(state, frame.turnId), mergedOpts),
        opts?.emit,
      );
    }

    const state = this.registry.settle(
      frame.toolCallId,
      existing.turnId,
      patchFromFrame(plain),
    );
    const rawLostKeys = lostToolContentKeys(before, state.content);
    const lostKeys =
      waveAdvanced && plain.content?.text === undefined
        ? rawLostKeys.filter((k) => k !== 'text')
        : rawLostKeys;
    let content = frame.content;
    if (lostKeys.length > 0 && before !== undefined) {
      this.onLostContent?.({ toolCallId: frame.toolCallId, lostKeys });
      const beforeRec = before as Record<string, unknown>;
      const repaired: Record<string, unknown> = {};
      for (const key of lostKeys) {
        repaired[key] = beforeRec[key];
      }
      content = { ...repaired, ...frame.content } as ToolCallContent;
    }
    return this.maybeEmit(
      buildToolCard(
        {
          ...plain,
          status: state.status,
          ...(content === undefined ? {} : { content }),
        },
        mergedOpts,
      ),
      opts?.emit,
    );
  }

  settleSingle(
    frame: ToolCardControllerFrame & { status: ToolCallStatus },
    opts?: ToolCardControllerCallOpts,
  ): ToolUpsertEvent | undefined {
    return this.settle(frame, opts);
  }

  upsert(frame: ToolCardControllerFrame, opts?: ToolCardControllerCallOpts): ToolUpsertEvent | undefined {
    return isTerminal(frame.status) ? this.settle(frame, opts) : this.open(frame, opts);
  }

  emitOpen(frame: ToolCardControllerFrame, opts?: ToolCardControllerCallOpts): ToolUpsertEvent | undefined {
    return this.open(frame, this.withDefaultEmit(opts));
  }

  emitSettle(
    frame: ToolCardControllerFrame & { status?: ToolCallStatus },
    opts?: ToolCardControllerCallOpts,
  ): ToolUpsertEvent | undefined {
    return this.settle(frame, this.withDefaultEmit(opts));
  }

  emitSingle(
    frame: ToolCardControllerFrame & { status: ToolCallStatus },
    opts?: ToolCardControllerCallOpts,
  ): ToolUpsertEvent | undefined {
    return this.settleSingle(frame, this.withDefaultEmit(opts));
  }

  emitUpsert(frame: ToolCardControllerFrame, opts?: ToolCardControllerCallOpts): ToolUpsertEvent | undefined {
    return this.upsert(frame, this.withDefaultEmit(opts));
  }

  get(toolCallId: string): ToolCardState | undefined {
    return this.registry.get(toolCallId);
  }

  snapshot(): readonly ToolCardState[] {
    return this.registry.snapshot();
  }

  sweepOpen(reason: SweepReason): readonly ToolCardState[] {
    const swept = this.registry.sweepOpen(reason);
    if (this.settled) {
      for (const card of swept) {
        this.settled.mark(card.toolCallId, card.status);
      }
    }
    return swept;
  }

  clear(opts?: { keepSettled?: boolean }): void {
    this.registry.clear();
    if (!opts?.keepSettled) this.settled?.clear();
  }

  private mergeOpts(opts?: ToolCardControllerCallOpts): ToolCardOpts {
    const cwd = opts?.cwd !== undefined ? opts.cwd : this.getCwd?.();
    const cleanTitle = opts?.cleanTitle ?? this.cleanTitle;
    const settled = opts?.settled ?? this.settled;
    return {
      ...(cwd === undefined ? {} : { cwd }),
      ...(cleanTitle === undefined ? {} : { cleanTitle }),
      ...(settled === undefined ? {} : { settled }),
      ...(opts?.isExecute === undefined ? {} : { isExecute: opts.isExecute }),
    };
  }

  private withDefaultEmit(opts?: ToolCardControllerCallOpts): ToolCardControllerCallOpts {
    if (!opts) return { emit: true };
    return opts.emit === undefined ? { ...opts, emit: true } : opts;
  }

  private maybeEmit(
    card: ToolUpsertEvent | undefined,
    shouldEmit = false,
  ): ToolUpsertEvent | undefined {
    if (card && shouldEmit) this.emitFn?.(card);
    return card;
  }
}
