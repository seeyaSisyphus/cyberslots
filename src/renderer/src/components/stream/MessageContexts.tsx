/**
 * MessageContexts — MessageList / TranscriptPane 根部共享的 3 域轻量只读 Context + UserBubble 状态 Context。
 *
 * 所有 Context 均提供中性默认值（`provided: false`），**严禁 throw** —— 单测直挂
 * `<MessageList>` / `<TurnStats>` / `<UserBubble>` 时无缝回落 store 读取。
 * 位于 `stream/` 内核层，仅依赖 `react` 与 `@shared/*` 共享类型（守 `streamKernel.imports.test.ts`）。
 */

import { createContext, useContext } from 'react';
import type { AntigravityCatalogModelView } from '@shared/antigravity';
import type { BootstrapCliPathHint } from '@shared/bootstrapDisplay';
import type {
  CodexCatalogModel,
  DshCatalog,
  EngineId,
  KimiCatalogModel,
  KimiConfigModel,
  OmpCatalog,
  OpencodeCatalog,
  PiConfigModelView,
  SessionMeta,
} from '@shared/types';

export const EMPTY_ANTIGRAVITY_MODELS: AntigravityCatalogModelView[] = [];

export interface SessionModelsView {
  current: string;
  available: string[];
  catalog?: KimiCatalogModel[];
}

export interface SessionThinkingView {
  current: string;
  available: string[];
  model?: string;
}

export interface SessionMetaContextValue {
  readonly provided: boolean;
  readonly sessionId?: string;
  readonly engine?: EngineId;
  readonly modelId?: string;
  readonly codexProviderId?: string;
  readonly antigravityAccountSlot?: number;
  readonly models?: SessionModelsView;
  readonly agySlotModels?: AntigravityCatalogModelView[];
}

export interface EngineLabelsContextValue {
  readonly provided: boolean;
  readonly codexCatalog?: CodexCatalogModel[];
  readonly codexDefaultEffort?: string;
  readonly opencodeCatalog?: OpencodeCatalog | null;
  readonly ompCatalog?: OmpCatalog | null;
  readonly dshCatalog?: DshCatalog | null;
  readonly piModels?: PiConfigModelView[];
  readonly antigravityModels?: AntigravityCatalogModelView[];
  readonly kimiModels?: KimiConfigModel[];
  readonly claudeModelLabels?: Record<string, string> | null;
  readonly cliPaths?: BootstrapCliPathHint;
  readonly lang?: 'zh' | 'en';
}

export interface SessionEffortContextValue {
  readonly provided: boolean;
  readonly sessionId?: string;
  readonly effort?: string;
  readonly thinking?: SessionThinkingView;
}

export interface UserBubbleStatusContextValue {
  readonly provided: boolean;
  readonly sessionId?: string;
  readonly status?: SessionMeta['status'];
  readonly archived?: boolean;
  readonly sending?: boolean;
  readonly dispatching?: boolean;
  readonly undoing?: boolean;
}

export const EMPTY_CODEX_CATALOG: CodexCatalogModel[] = [];
export const EMPTY_KIMI_MODELS: KimiConfigModel[] = [];
export const EMPTY_PI_MODELS: PiConfigModelView[] = [];

const DEFAULT_META: SessionMetaContextValue = { provided: false };
const DEFAULT_LABELS: EngineLabelsContextValue = { provided: false };
const DEFAULT_EFFORT: SessionEffortContextValue = { provided: false };
const DEFAULT_BUBBLE_STATUS: UserBubbleStatusContextValue = { provided: false };

export const SessionMetaContext = createContext<SessionMetaContextValue>(DEFAULT_META);
export const EngineLabelsContext = createContext<EngineLabelsContextValue>(DEFAULT_LABELS);
export const SessionEffortContext = createContext<SessionEffortContextValue>(DEFAULT_EFFORT);
export const UserBubbleStatusContext = createContext<UserBubbleStatusContextValue>(DEFAULT_BUBBLE_STATUS);

export function useSessionMetaContext(sessionId: string): SessionMetaContextValue {
  const ctx = useContext(SessionMetaContext);
  return ctx.provided && ctx.sessionId === sessionId ? ctx : DEFAULT_META;
}

export function useEngineLabelsContext(): EngineLabelsContextValue {
  return useContext(EngineLabelsContext);
}

export function useSessionEffortContext(sessionId: string): SessionEffortContextValue {
  const ctx = useContext(SessionEffortContext);
  return ctx.provided && ctx.sessionId === sessionId ? ctx : DEFAULT_EFFORT;
}

export function useUserBubbleStatusContext(sessionId: string): UserBubbleStatusContextValue {
  const ctx = useContext(UserBubbleStatusContext);
  return ctx.provided && ctx.sessionId === sessionId ? ctx : DEFAULT_BUBBLE_STATUS;
}
