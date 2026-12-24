/**
 * MainEnginePlugin — 主进程引擎插件的统一接口契约（仅 type，零运行时依赖）。
 */

import type { AntigravityAccountPoolSnapshot, AntigravityAccountSlotId } from '@shared/antigravity';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { ENGINE_CAPABILITIES } from '@shared/engineCapabilities';
import type { EngineTier } from '@shared/engineTiers';
import type {
  AntigravityCatalogSnapshot,
  ClaudeSkillProposalsProbeResult,
  PiCatalogSnapshot,
} from '@shared/ipc';
import type {
  AppSettings,
  DshCatalog,
  EngineId,
  EngineSwitchPlan,
  McpServerEntry,
  OmpCatalog,
  OpencodeCatalog,
  OpencodeIntegrationsSnapshot,
  ResolvedSubagentDef,
  SessionMeta,
  UnifiedMessage,
  WorkflowAgentTranscript,
} from '@shared/types';
import type { CollectedBuiltinMcp } from '../builtinMcp';
import type { BuiltinMcpHttpGateway } from '../../infra/builtinMcpHttpGateway';
import type { SessionMcpAccessSnapshot } from '../mcp/sessionMcpAccess';
import type { SessionMcpRouter } from '../mcp/SessionMcpRouter';
import type { CliInstallType } from '../cliInstallType';
import type { NativeCodec } from '../codec/types';
import type { DshCatalogService } from '../dsh/DshCatalog';
import type { DshServerHost } from '../dsh/DshServerHost';
import type { FacetedEngineAdapter } from '../EngineAdapter';
import type { SelfCheckResult } from '../engineCliUpdateParsers';
import type { EmittedEventSink, ProtocolProfile } from '../ir';
import type { KapServerHost } from '../kimi/KapServerHost';
import type { MessageStartupFacts } from '../messageStore';
import type { OpencodeEventHub } from '../opencode/OpencodeEventHub';
import type { OpencodeServerHost } from '../opencode/OpencodeServerHost';
import type { RuntimeWireRecorder } from '../runtimeWire/recorder';

export interface EngineHostRefs {
  kapHost: KapServerHost;
  opencodeHost: OpencodeServerHost;
  opencodeHub: OpencodeEventHub;
  dshHost: DshServerHost;
  dshCatalog: DshCatalogService;
  sharedMcpRouter?: SessionMcpRouter;
  builtinMcpGateway?: BuiltinMcpHttpGateway;
}

export interface EngineAdapterBuildContext {
  meta: SessionMeta;
  settings: AppSettings;
  userDataDir: string;
  sink: EmittedEventSink;
  hosts: EngineHostRefs;
  adapterEpoch?: number;
  resolveLiveMcpAccess?: () => SessionMcpAccessSnapshot;
  resumeSessionId?: string;
  effectiveResumeSessionId?: string;
  quietResumeFallback?: boolean;
  startupFacts?: MessageStartupFacts;
  extraRoots: string[];
  /** 只读 sidechat 构造期冻结（策略真源 sessionPolicyFor，运行期不可放宽）。 */
  readonly readOnly: boolean;
  builtinMcp: CollectedBuiltinMcp;
  mcpEntries: McpServerEntry[];
  runtimeWire?: RuntimeWireRecorder;
  subagentDefs: ResolvedSubagentDef[];
}

export interface ResolvedCliSpec {
  command: string;
  args: string[];
  managedRoot?: string;
  installType?: CliInstallType;
  shell?: boolean;
}

export interface CliSelfUpdater {
  updateArgs: string[];
  checkArgs?: string[];
  parseCheck?: (out: string) => SelfCheckResult | undefined;
  timeoutMs?: number;
  stallTimeoutMs?: number;
  checkTimeoutMs?: number;
  prependCommandDir?: boolean;
  upToDatePattern?: RegExp;
  manualPattern?: RegExp;
  resumable?: {
    repo: string;
    assetName: (platform: NodeJS.Platform, arch: string) => string | undefined;
    tagOf: (version: string) => string;
    updaterTimeoutMs?: number;
  };
}

export interface EngineCliSpec {
  npmPackage?: string;
  distTag?: string;
  allowScripts?: readonly string[];
  resolve: (settings: AppSettings) => ResolvedCliSpec;
  resolveAsync?: (settings: AppSettings) => Promise<ResolvedCliSpec>;
  selfUpdater?: CliSelfUpdater;
  versionError?: () => string | undefined;
}

export type EffortView = { efforts: string[]; defaultEffort?: string };
export type EffortProviderHosts = {
  opencode: OpencodeServerHost;
  dsh: DshCatalogService;
  antigravityCatalogKey?: string;
  antigravityCliPath?: string;
};
export type EngineEffortProvider = (
  modelId: string,
  hosts: EffortProviderHosts,
) => EffortView | undefined | Promise<EffortView | undefined>;

export interface KimiTrustBridgeLike {
  check(cwd: string): Promise<boolean | undefined>;
  confirm(cwd: string): Promise<void>;
}

export interface TrustDriverDeps {
  kimiBridge?: KimiTrustBridgeLike;
}

export interface EngineTrustDriver {
  read: (deps: TrustDriverDeps, cwd: string) => Promise<boolean | undefined>;
  write: (deps: TrustDriverDeps, cwd: string) => Promise<boolean>;
}

/** 从引擎原生会话存储提取出的最近一次压缩摘要。 */
export interface NativeCompactionExtract {
  /** 压缩摘要正文。 */
  summary: string;
  /** 原生会话里位于最后一次压缩之后的真实用户提问轮数。 */
  postUserTurns: number;
  /** true = 该引擎自身原生压缩条目；false = 跨引擎交接继承的 `<compaction_summary>` 块。 */
  nativeCompacted: boolean;
}

export type NativeCompactionReader = (sid: string, cwd: string) => NativeCompactionExtract | undefined;

export interface FileLevelForkResult {
  parentOverflowing: boolean;
  engineSessionId?: string;
  forkPendingFromId?: string;
  claudeForkKind: 'file' | 'lazy' | false;
  ompForkFile: boolean;
}

export type RemoveTranscriptResult =
  | { status: 'skipped' }
  | { status: 'removed' }
  | { status: 'failed'; error: unknown };

export type SidechatTranscriptRemover = (
  meta: Pick<SessionMeta, 'id' | 'sidechat' | 'engine' | 'cwd' | 'engineSessionId'>,
  allSessions: Iterable<{ meta: Pick<SessionMeta, 'id' | 'engine' | 'cwd' | 'engineSessionId'> }>,
) => Promise<RemoveTranscriptResult>;

export interface FileForkHandlerOptions {
  /** 源会话忙态或历史发生中断收敛时，允许在副本上回退至最近闭合回合边界。 */
  trimToClosedTurn?: boolean;
}

export type FileForkHandler = (
  meta: Pick<SessionMeta, 'cwd'>,
  sid: string,
  targetCwd: string,
  opts?: FileForkHandlerOptions,
) => FileLevelForkResult | undefined;

export interface OpencodeCatalogHostPort {
  getCatalog(force?: boolean, refresh?: boolean, directory?: string): Promise<OpencodeCatalog>;
  getIntegrationsSnapshot?(refresh?: boolean): Promise<OpencodeIntegrationsSnapshot>;
}

export interface DshCatalogHostPort {
  get(force?: boolean): Promise<DshCatalog>;
}

export interface EngineCatalogFetchContext {
  settings: AppSettings;
  userDataDir: string;
  force?: boolean;
  slot?: AntigravityAccountSlotId | 'active';
}

export type EngineCatalogSnapshot = OmpCatalog | PiCatalogSnapshot | AntigravityCatalogSnapshot;

export interface EngineCatalogPort<TSnapshot = unknown> {
  readonly mode: 'remote-catalog' | 'shared-runtime' | 'cli-probe' | 'static';
  readonly refresh?: (hosts: EngineHostRefs, settings: AppSettings, force?: boolean) => Promise<TSnapshot>;
  readonly fetchSnapshot?: (ctx: EngineCatalogFetchContext) => Promise<TSnapshot>;
}

export interface EngineAccountPoolHandle {
  readonly activeSlot: AntigravityAccountSlotId;
  queryAll(
    refresh?: boolean,
    background?: boolean,
    opts?: { prioritySlot?: AntigravityAccountSlotId },
  ): Promise<AntigravityAccountPoolSnapshot>;
  refreshSlot(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  addSlot(): AntigravityAccountPoolSnapshot;
  removeSlot(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  setActiveSlot(slot: AntigravityAccountSlotId): AntigravityAccountPoolSnapshot;
  login(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  submitLogin(slot: AntigravityAccountSlotId, input: string): Promise<AntigravityAccountPoolSnapshot>;
  cancelLogin(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
  logout(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot>;
}

export interface EngineWarmupPort {
  status(): AntigravityWarmupStatus;
  runNow(slots?: AntigravityAccountSlotId[]): Promise<AntigravityWarmupStatus>;
}

export interface EngineAccountPoolPort {
  readonly kind: 'antigravity';
  readonly multiAccountSupported: boolean;
  readonly openPool?: (opts: { rootDir: string; cliPath?: string }) => EngineAccountPoolHandle;
  readonly getWarmupService?: () => EngineWarmupPort | undefined;
}

export interface EngineSharedHostLifecyclePort {
  readonly isRunning: (hosts: EngineHostRefs) => boolean;
  readonly stopForUpdate: (hosts: EngineHostRefs) => Promise<void>;
  readonly stopSync?: (hosts: EngineHostRefs) => void;
  readonly restartForSubagents?: (hosts: EngineHostRefs) => 'restarted' | 'external-adopted';
  readonly externalEngineRunning?: (hosts: EngineHostRefs) => boolean;
  readonly subagentDegradedReason?: (settings: AppSettings, hosts: EngineHostRefs) => 'external' | 'residual' | undefined;
}

export interface EngineRuntimePolicy {
  /** 进程形态：shared-host（复用共享守护进程，轻量会话适配器）vs per-session（每会话独立子进程）。 */
  readonly processModel: 'shared-host' | 'per-session';
  /** 空闲挂起 TTL（毫秒）。 */
  readonly idleTtlMs: number;
  /** 重启代价权重（1=低，2=中，3=高；超常驻上限时先淘汰低代价引擎）。 */
  readonly restartCost: 1 | 2 | 3;
}

export interface EngineDescriptor<Id extends EngineId = EngineId> {
  readonly id: Id;
  readonly tier: EngineTier;
  readonly capability: (typeof ENGINE_CAPABILITIES)[Id];
  readonly certification: readonly string[] | undefined;
  readonly protocolProfile: ProtocolProfile;
  readonly runtimePolicy: EngineRuntimePolicy;
  /** Structured capability ports (P4.1 unified facade alongside flat hooks). */
  readonly catalogProvider?: EngineCatalogPort;
  readonly accountPoolProvider?: EngineAccountPoolPort;
  readonly sharedHostLifecycle?: EngineSharedHostLifecyclePort;
  readonly supportsAgentPreset: boolean;
  readonly hasNativeAccountRecovery: boolean;
  readonly tagsUsageRepairedOnWrite: boolean;
  readonly supportsModelNotFoundHeal: boolean;
  /** Lazy fork reads source session/thread metadata from the live adapter (`forkSource`). */
  readonly usesRuntimeForkSource?: boolean;
  readonly stripsImplausibleContextUsed: boolean;
  readonly supportsHostSubagentTranscript: boolean;
  readonly isResumeBlockedByCwd: (meta: SessionMeta, resumeId?: string) => boolean;
  readonly isMissingResumeTarget?: (engineSessionId: string, cwd?: string) => boolean;
  readonly matchesLiveSessionRef?: (cwd: string, priorId: string, newId: string) => boolean;
  readonly stripLegacyStaleCapabilities?: (meta: SessionMeta) => boolean;
  readonly reconcileToolHistory?: (messages: UnifiedMessage[], sessionId?: string) => UnifiedMessage[];
  readonly isSharedHostRunning?: (hosts: EngineHostRefs) => boolean;
  readonly stopSharedHostForUpdate?: (hosts: EngineHostRefs) => Promise<void>;
  readonly sharedSubagentRefreshKind?: 'opencode' | 'kimi';
  readonly externalEngineRunning?: (hosts: EngineHostRefs) => boolean;
  readonly stopSharedHostSync?: (hosts: EngineHostRefs) => void;
  readonly restartSharedHostForSubagents?: (hosts: EngineHostRefs) => 'restarted' | 'external-adopted';
  readonly subagentApplyDegradedReason?: (
    settings: AppSettings,
    hosts: EngineHostRefs,
  ) => 'external' | 'residual' | undefined;
  readonly attachConfigProviders?: (
    hosts: EngineHostRefs,
    getSettings: () => AppSettings,
    notifyApplyChange: () => void,
  ) => void;
  readonly checkTargetModelIssue?: (
    modelId: string,
    hosts: Pick<EngineHostRefs, 'opencodeHost' | 'dshCatalog'>,
  ) => Promise<EngineSwitchPlan['targetModelIssue']>;
  readonly readHostSubagentTranscript?: (
    dshHost: DshServerHost,
    parentEngineId: string,
    agentId: string,
  ) => Promise<WorkflowAgentTranscript>;
  readonly disposeStandbyPool?: () => Promise<void>;
  readonly invalidateStandbySlot?: (slot: AntigravityAccountSlotId) => Promise<void>;
  readonly createAdapter: (ctx: EngineAdapterBuildContext) => Promise<FacetedEngineAdapter>;
}

export interface MainEnginePlugin<Id extends EngineId = EngineId> extends EngineDescriptor<Id> {
  readonly nativeCodec?: NativeCodec;
  readonly effortsFor?: EngineEffortProvider;
  readonly cliSpec?: EngineCliSpec;
  readonly trustDriver?: EngineTrustDriver;
  readonly compactionReader?: NativeCompactionReader;
  readonly fileForkHandler?: FileForkHandler;
  /** 源会话忙态/中断收敛时，是否支持在原生会话文件副本上回退至闭合回合边界。 */
  readonly supportsTrimmedFileFork?: boolean;
  /** 删除不再被其他会话共享的 sidechat 专属原生转录副本。 */
  readonly removeUnsharedSidechatTranscript?: SidechatTranscriptRemover;
  readonly probeSkillProposals?: (settings: AppSettings, force?: boolean) => Promise<ClaudeSkillProposalsProbeResult>;
}
