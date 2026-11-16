/**
 * EngineManifest — 引擎声明式元数据包的单一契约（双端 + 主进程共享）。
 *
 * 依赖纪律（R2）：本文件及 `src/shared/engines/*.ts` 只允许 `import type`，
 * 禁止引入 React / Electron / Node / 业务 runtime 模块，避免任何环形依赖。
 */

import type { EngineTier } from '../engineTiers';
import type { ToolTerminalSemantics, SubagentTranscriptFileLayout } from '../engineCapabilities';
import type { ModelSwitchEffect } from '../modelSwitchEffect';
import type { PermissionSwitchEffect } from '../permissionSwitchEffect';
import type { RaceRoleMode } from '../race';
import type { SidechatIsolation } from '../sidechat';
import type { EngineId, McpToolSupport, PermissionMode } from '../types';

export type PlanReviewNoteStrategy = 'none' | 'reject-with-note' | 'note-only';

export type SystemPromptInjectionKind = 'developer' | 'context-seed' | 'append';

export type EffortSelectionStrategy =
  | 'codex-config'
  | 'kimi-catalog'
  | 'opencode-catalog'
  | 'omp-runtime-or-catalog'
  | 'acp-runtime-or-catalog'
  | 'pi-runtime-or-catalog'
  | 'dsh-catalog'
  | 'claude-static';

export type EffortControlVariant =
  | 'compact-refresh'
  | 'pill-spinner-gated'
  | 'pill-direct'
  | 'pill-follow-default';

export type SubagentModelCatalogKind = 'claude' | 'opencode' | 'codex' | 'omp';

export type SubagentModelSyntaxKind = 'kimi-alias' | 'claude-slot-or-slug' | 'default';

export type EngineModelCatalogSource =
  | 'codex-config'
  | 'kimi-catalog'
  | 'opencode-catalog'
  | 'omp-catalog'
  | 'dsh-catalog'
  | 'pi-probe'
  | 'antigravity-probe'
  | 'qoder-probe'
  | 'claude-aliases';

export interface EngineManifest<Id extends EngineId = EngineId> {
  readonly id: Id;
  readonly label: string;
  readonly shortLabel: string;
  readonly tier: EngineTier;

  // i18n keys（字符串字面量，具体类型窄化在渲染层消费端校验）
  readonly hintKey: string;
  readonly pseudoWsKey?: string;
  readonly permissionEffectKey: string;
  readonly trustConsequenceKey: string;

  // 能力 / 开关 / 会话策略
  readonly mcpToolSupport: McpToolSupport;
  readonly planModeSupport: boolean;
  readonly planModeWithPreset?: (agentPreset: string | undefined) => boolean;
  readonly supportsAgentPreset: boolean;
  readonly planStreamsAsText: boolean;
  readonly planReviewCarriesNote: boolean;
  readonly planReviewNoteStrategy: PlanReviewNoteStrategy;
  readonly systemPromptInjection: SystemPromptInjectionKind;

  readonly permissionModes: readonly PermissionMode[];
  readonly permissionSwitchEffect: PermissionSwitchEffect;
  readonly modelSwitchEffect: ModelSwitchEffect;

  // 模型目录与思考深度策略
  readonly modelCatalogSource: EngineModelCatalogSource;
  readonly effortStrategy: EffortSelectionStrategy;
  readonly effortControl: EffortControlVariant;
  readonly defaultEfforts: readonly string[];
  readonly acpEffortCatalog?: 'antigravity' | 'qoder';
  readonly usesOmpCatalog?: boolean;
  readonly usesOpencodeCatalog?: boolean;
  readonly usesDshCatalog?: boolean;
  readonly usesPiProbeCatalog?: boolean;
  readonly usesAntigravityProbeCatalog?: boolean;
  readonly usesQoderProbeCatalog?: boolean;
  readonly usesCatalogProvider?: boolean;
  readonly sharesOmpRuntimeCatalog?: boolean;
  readonly usesClaudeModelLabels?: boolean;
  readonly antigravityAccountPool?: boolean;
  readonly stripsModelPrefix: boolean;
  readonly canonicalizesModelId: boolean;

  // 子代理 / 侧聊 / 赛马 / UI 规格
  readonly subagentModelCatalog?: SubagentModelCatalogKind;
  readonly subagentModelSyntax: SubagentModelSyntaxKind;
  readonly subagentTranscriptFileLayout?: SubagentTranscriptFileLayout;
  readonly sidechatIsolation: SidechatIsolation;
  readonly raceReadOnlyMode: RaceRoleMode;
  readonly fiveImageLimit: boolean;
  readonly toolTerminalSemantics: ToolTerminalSemantics;
  readonly turnSettleQuietMs: number;
  readonly usageRepairedOnWrite: boolean;
  readonly unstartedGoalSupported: boolean;
  readonly goalBlockedIsTerminal: boolean;
  readonly magicKeywords: boolean;
  readonly hidesApproxTokens: boolean;
  readonly glyphScale: number;
  readonly defaultCliChannel: 'npm' | 'native';
}
