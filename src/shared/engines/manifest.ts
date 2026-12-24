/**
 * EngineManifest — 引擎声明式元数据包的单一契约（双端 + 主进程共享）。
 *
 * 依赖纪律（R2）：本文件及 `src/shared/engines/*.ts` 只允许 `import type`，
 * 禁止引入 React / Electron / Node / 业务 runtime 模块，避免任何环形依赖。
 */

import type { EngineCliPlanReading } from '../engineCliReadings';
import type { EngineTier } from '../engineTiers';
import type { ToolTerminalSemantics, SubagentTranscriptFileLayout } from '../engineCapabilities';
import type { ModelVisibilitySpec } from '../modelVisibilityTypes';
import type { ModelSwitchEffect } from '../modelSwitchEffect';
import type { PermissionSwitchEffect } from '../permissionSwitchEffect';
import type { RaceRoleMode } from '../race';
import type { SubagentCapability } from '../subagentCapabilities';
import type { EngineBuiltinAgent } from '../subagentPresets';
import type { EngineConfigsSnapshot, EngineId, McpToolSupport, PermissionMode, SubagentRole } from '../types';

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

export type NativeSlashTrailingSeedMode = 'non-control' | 'skill-prefix';

export type PermissionEffectI18nKey =
  | 'settingEffectPermAntigravity'
  | 'settingEffectPermClaude'
  | 'settingEffectPermCodex'
  | 'settingEffectPermDsh'
  | 'settingEffectPermKimi'
  | 'settingEffectPermOmp'
  | 'settingEffectPermOpencode'
  | 'settingEffectPermPi';

export interface SlashEnginePolicy {
  readonly hideAllScanned?: boolean;
  readonly hideUnnamedSkills?: boolean;
  readonly hideGenericSkills?: boolean;
  readonly narrowProjectGenericToGitRoot?: boolean;
  readonly usesBuiltinFallbackCache?: boolean;
  readonly skillCommandDispatch?: boolean;
  readonly topLevelFlatMdSkills?: boolean;
  readonly allowedHiddenSkillDir?: string;
  readonly commandSeparator: ':' | '/';
  /** 原生斜杠透传（`nativeSlash && !route`）遇待投递 `contextSeed` 时是否允许将 seed
   *  追加到斜杠命令之后（保持 `/` 在行首，避免切号/转 worktree/跨引擎后首条任务指令失忆）：
   *  - `'non-control'`：非控制/维护命令且未转由路由层展开（已推送项、未知命令，或空/不可读未推送本地文件）追加 `\n\n${seed}`；
   *  - `'skill-prefix'`：仅未转由路由层展开的 `/skill:<name>` 后置追加并在缺空格时补 ASCII 空格；
   *  - 缺省：来源准入且有非空本地正文的文件型技能/命令由路由层展开并折入 seed（聚合引擎 `hideAllScanned`
   *    允许跨目录显式技能但拒收所有命令文件）；控制命令、常规注册表命令（`command` 仅接受缺省/`'file'`/`'non-skill'`）、
   *    跨引擎不可见文件、无本地正文内建命令及空/不可读未推送原生文件保留 seed 到下一条非斜杠消息。 */
  readonly nativeSlashTrailingSeed?: NativeSlashTrailingSeedMode;
}

export type EngineModelCatalogSource =
  | 'codex-config'
  | 'kimi-catalog'
  | 'opencode-catalog'
  | 'omp-catalog'
  | 'dsh-catalog'
  | 'pi-probe'
  | 'antigravity-probe'
  | 'claude-aliases';

export type ReadOnlyEnforcement =
  | 'native-tool-fence'
  | 'os-sandbox'
  | 'permission-ruleset'
  | 'approval-veto';

export type ReadOnlyGuarantee = 'hard' | 'best-effort';

export type ReadOnlyDisclosure = 'upstream-policy-prelock' | 'acp-plan-artifacts' | 'windows-partial' | 'pi-tools-disabled';

/** 引擎只读保障声明（编译期穷举，替代旧 sidechatIsolation）。 */
export interface EngineReadOnlySpec {
  readonly enforcement: ReadOnlyEnforcement;
  readonly guarantee: ReadOnlyGuarantee;
  /** 是否需要每回合瞬态只读约束（L3 turn guard）辅助。 */
  readonly requiresTurnGuard: boolean;
  /** UI Tooltip 需如实披露的上游边界/平台说明键。 */
  readonly disclosures?: readonly ReadOnlyDisclosure[];
  /** 未知引擎兜底标记：任何只读断言失败一律 fail-closed。 */
  readonly failClosed?: boolean;
}

export type EngineCliPathSettingKey = 'claudeCliPath' | 'dshCliPath' | 'piCliPath' | 'antigravityCliPath';

export type OnboardingEngineStatus = 'checking' | 'ready' | 'needs-auth' | 'missing';

export interface EngineOnboardingReading {
  readonly status: OnboardingEngineStatus;
  readonly version?: string;
}

export interface EngineOnboardingSpec {
  /** Default CLI install command (Linux / macOS / npm global). */
  readonly installCmd?: string;
  /** Optional Windows PowerShell install override. */
  readonly win32InstallCmd?: string;
  /** Login / initial CLI setup command when applicable. */
  readonly loginCmd?: string;
  /** Technical config directory / binary path hint shown in onboarding. */
  readonly configHint: string;
  /** Derive 3-state onboarding readiness (`ready` / `needs-auth` / `missing`) from EngineConfigsSnapshot. */
  readonly readStatus: (snap: EngineConfigsSnapshot) => EngineOnboardingReading;
}

export interface EngineManifest<Id extends EngineId = EngineId> {
  readonly id: Id;
  readonly label: string;
  readonly shortLabel: string;
  readonly tier: EngineTier;

  // i18n keys（permissionEffectKey 已收窄为 8 引擎枚举，消费端静态校验与 MsgKey 对齐）
  readonly hintKey: string;
  readonly pseudoWsKey?: string;
  readonly permissionEffectKey: PermissionEffectI18nKey;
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
  readonly acpEffortCatalog?: 'antigravity';
  readonly usesOmpCatalog?: boolean;
  readonly usesOpencodeCatalog?: boolean;
  readonly usesDshCatalog?: boolean;
  readonly usesPiProbeCatalog?: boolean;
  readonly usesAntigravityProbeCatalog?: boolean;
  readonly usesCatalogProvider?: boolean;
  readonly sharesOmpRuntimeCatalog?: boolean;
  readonly usesClaudeModelLabels?: boolean;
  readonly antigravityAccountPool?: boolean;
  readonly stripsModelPrefix: boolean;
  readonly canonicalizesModelId: boolean;
  readonly modelVisibilitySpec?: ModelVisibilitySpec;

  // 子代理 / 侧聊 / 赛马 / UI / CLI 规格
  readonly subagentCapability?: SubagentCapability;
  readonly subagentModelCatalog?: SubagentModelCatalogKind;
  readonly subagentModelSyntax: SubagentModelSyntaxKind;
  readonly subagentTranscriptFileLayout?: SubagentTranscriptFileLayout;
  readonly builtinSubagentRoles?: readonly SubagentRole[];
  readonly builtinRoleInheritPattern?: Readonly<Record<string, string>>;
  readonly engineBuiltinAgents?: readonly EngineBuiltinAgent[];
  readonly readOnlySpec: EngineReadOnlySpec;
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
  /** 可选自定义 CLI 路径设置键（用于 Display-Only 展示缓存的 cliIdentity 隔离）。 */
  readonly cliPathSettingKey?: EngineCliPathSettingKey;
  readonly documentChannel?: 'kimiKap' | 'opencodePdf';
  readonly handoverSinglePromptLimit?: number;
  /** 出站单帧序列化 UTF-8 字节硬上限（含 JSON 转义/信封/尾随换行）；仅按字节限帧且出站不分片的引擎声明（如 omp 1MiB）。 */
  readonly handoverSinglePromptByteLimit?: number;
  /** 目标引擎的 `/compact` 是否支持在活跃上下文已超模型窗口时分片/降预算压缩（仅 `omp` 为 true）。 */
  readonly overflowCompactSupported: boolean;
  readonly cwdBoundResume: boolean;
  /** 普通空闲会话派生隔离 Worktree（切换 cwd）时，原生文件/lazy fork 是否已实证改写目标 cwd（未证明一律 false 走 text-seed）。 */
  readonly worktreeForkNativeCwdSafe: boolean;
  readonly hydratesRemoteCatalog: boolean;
  readonly hydratesThinkingFallback: boolean;
  readonly slashPolicy: SlashEnginePolicy;
  readonly multiRootSkillSubdirs?: { readonly skills: string; readonly commands: string };
  readonly cliPlanReading: (snap: EngineConfigsSnapshot) => EngineCliPlanReading;
  readonly availableInSnapshot: (snap: EngineConfigsSnapshot) => boolean;
  readonly onboarding: EngineOnboardingSpec;
}
