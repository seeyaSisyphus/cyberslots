/**
 * 引擎能力、生命周期、适配器装配与宿主差异的唯一编译期穷举注册表（Stage 4）。
 *
 * `ENGINE_REGISTRY` 类型强制为 `Readonly<Record<EngineId, EngineDescriptor>>`：
 * 任何新引擎在 `src/shared/types.ts` 加入 `EngineId` 联合后，本表缺一项即触发
 * TypeScript 编译报错，同时把 `SessionManager` / UI / RPC 对引擎id 的硬编码分发
 * 收敛到描述表查表，消除 33 处 `check-engine-literals` 命中。
 */

import { app } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';

import {
  ENGINE_CAPABILITIES,
} from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER, type EngineTier } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { BUILTIN_SUBAGENT_ROLES, mergedSubagentRoles } from '@shared/subagentPresets';
import { subagentCapability } from '@shared/subagentCapabilities';
import type {
  AppSettings,
  EngineId,
  EngineSwitchPlan,
  McpServerEntry,
  ResolvedSubagentDef,
  SessionMeta,
  UnifiedMessage,
  WorkflowAgentTranscript,
} from '@shared/types';
import { L } from '../i18n';
import { log } from '../log/logger';
import { readCodexConfig } from '../config/engineConfigs';
import { registryAcpServers, tomlScalar } from '../extension/mcpProjection';
import type { LedgerEngineId, UsageRow } from '../usage/usageLedger';
import type { EngineEventSink, FacetedEngineAdapter } from './EngineAdapter';
import type { MessageStartupFacts } from './messageStore';
import type { BrowserToolProvider, ComputerToolProvider } from './toolProviders';
import { codexDeveloperInstructionsArgs, mcpInjectedToolHint } from './mcpToolHints';
import { mergeSystemPrompt } from './systemPromptSeed';
import { catalogEntryBySlug } from './modelContextWindow';
import { findClaudeTranscript } from './compactionHistory';
import { cwdBoundResumeBlocked } from './sessionCwdBinding';
import { RuntimeWireRecorder } from './runtimeWire/recorder';
import { createRuntimeRecordingOmpTransport } from './runtimeWire/ompTap';
import { createRuntimeRecordingProcess } from './runtimeWire/processTap';
import { createPiRuntimeTap } from './runtimeWire/piTap';
import { createQoderRuntimeTap } from './runtimeWire/qoderTap';
import { createOpencodeRuntimeTap } from './runtimeWire/opencodeTap';
import { createAntigravityRuntimeTap } from './runtimeWire/antigravityTap';
import { createKimiRuntimeTap } from './runtimeWire/kimiTap';
import { KimiKapAdapter } from './kimi/KimiKapAdapter';
import type { KapServerHost } from './kimi/KapServerHost';
import { CodexAdapter } from './codex/CodexAdapter';
import { codexDirectCatalogArgs } from './codex/directExposureCatalog';
import { OpencodeAdapter } from './opencode/OpencodeAdapter';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import type { OpencodeEventHub } from './opencode/OpencodeEventHub';
import { buildOpencodeSubagentConfig } from './opencode/subagentConfig';
import { OmpAdapter, OMP_GOAL_OVERLAY_YAML } from './omp/OmpAdapter';
import { OmpTransport } from './omp/rpcTransport';
import { resolveOmpResumeTarget, sameOmpSessionRef } from './omp/resumeTarget';
import type { HostMcpServerSpec } from './omp/hostToolsBridge';
import { PiAdapter } from './pi/PiAdapter';
import { mergePiMcpServers, piMcpConfigFromAcp, piMcpServersFromRegistry } from './pi/piMcp';
import { piSessionsDir } from './pi/resolvePi';
import { DshAdapter } from './dsh/DshAdapter';
import type { DshServerHost } from './dsh/DshServerHost';
import type { DshCatalogService } from './dsh/DshCatalog';
import { buildDshTranscript } from './dsh/dshTranscript';
import { AntigravityAdapter } from './antigravity/AntigravityAdapter';
import { createAntigravityAcpProcess } from './antigravity/AntigravityAcpProcess';
import { reconcileAntigravityToolHistory } from './antigravity/antigravityAcp';
import { resolveAntigravitySessionAccount } from '../providers/antigravity/accountPool';
import { QoderAdapter } from './qoder/QoderAdapter';
import { ClaudeAdapter } from './claude/ClaudeAdapter';
import { claudeMergedMcpConfigPath, registryCodexArgsSafe } from './claude/claudeMcpConfig';
import { baselineSnapshots, cumulativeRowView, diffLedgerRows } from './claude/cumulativeUsageRepair';
import { DSH_TRANSCRIPT_MAX_MESSAGES, DSH_TRANSCRIPT_TAIL_ENTRIES } from './session/sessionTypes';

export interface EngineHostRefs {
  kapHost: KapServerHost;
  opencodeHost: OpencodeServerHost;
  opencodeHub: OpencodeEventHub;
  dshHost: DshServerHost;
  dshCatalog: DshCatalogService;
}

export interface EngineAdapterBuildContext {
  meta: SessionMeta;
  settings: AppSettings;
  userDataDir: string;
  sink: EngineEventSink;
  hosts: EngineHostRefs;
  resumeSessionId?: string;
  effectiveResumeSessionId?: string;
  quietResumeFallback?: boolean;
  startupFacts?: MessageStartupFacts;
  extraRoots: string[];
  browserTools?: BrowserToolProvider;
  computerTools?: ComputerToolProvider;
  acpMcpServers: McpServer[];
  mcpEntries: McpServerEntry[];
  runtimeWire?: RuntimeWireRecorder;
  subagentDefs: ResolvedSubagentDef[];
}

export interface EngineDescriptor {
  readonly id: EngineId;
  readonly tier: EngineTier;
  readonly capability: (typeof ENGINE_CAPABILITIES)[EngineId];
  readonly certification: readonly string[] | undefined;
  /** 是否使用 dsh 专属 `agentPreset`（其余引擎忽略该字段）。 */
  readonly supportsAgentPreset: boolean;
  /** 是否支持主进程主动账号额度切换恢复（antigravity 账号池交接）。 */
  readonly hasNativeAccountRecovery: boolean;
  /** 是否对写路径已差分过的用量台账行打 `usageRepaired` 标，并在读侧重建链差分。 */
  readonly tagsUsageRepairedOnWrite: boolean;
  /** 是否在模型启动报错「不存在」时自动拉目录替补自愈（omp）。 */
  readonly supportsModelNotFoundHeal: boolean;
  /** 历史加载期是否清除回归期写坏的 opencode 超窗水位。 */
  readonly stripsImplausibleContextUsed: boolean;
  /** 是否拥有按会话复用的子代理宿主转录读取通路（dsh 500/400 快照通道）。 */
  readonly supportsHostSubagentTranscript: boolean;
  /** cwd 绑定会话存储的 resume 拦截判据。 */
  readonly isResumeBlockedByCwd: (meta: SessionMeta, resumeId?: string) => boolean;
  /** 若该引擎的 resume 目标可预检并已在磁盘失效，返回 true 以清空 stale id。 */
  readonly isMissingResumeTarget?: (engineSessionId: string) => boolean;
  /** 将两种等效会话标识（如 omp 会话文件路径 vs codec id）视作同一会话。 */
  readonly matchesLiveSessionRef?: (cwd: string, priorId: string, newId: string) => boolean;
  /** 历史加载期清洗陈旧 ACP 能力快照。 */
  readonly stripLegacyStaleCapabilities?: (meta: SessionMeta) => boolean;
  /** 历史加载期的引擎专属工具卡对账（antigravity）。 */
  readonly reconcileToolHistory?: (messages: UnifiedMessage[], sessionId?: string) => UnifiedMessage[];
  /** 共享常驻进程在途探测（供 CLI 升级前热停检测）。 */
  readonly isSharedHostRunning?: (hosts: EngineHostRefs) => boolean;
  /** CLI 升级前的共享常驻进程热停动作。 */
  readonly stopSharedHostForUpdate?: (hosts: EngineHostRefs) => Promise<void>;
  /** 共享 server 全局子代理配置刷新动作（返回 'flush' | 'degrade' | 'none'）。 */
  readonly sharedSubagentRefreshKind?: 'opencode' | 'kimi';
  /** 是否有外部独立运行的 CLI/Web 实例被 adopt（CLI 升级闸门用）。 */
  readonly externalEngineRunning?: (hosts: EngineHostRefs) => boolean;
  /** CLI 升级停进程阶段同步停止共享常驻 host。 */
  readonly stopSharedHostSync?: (hosts: EngineHostRefs) => void;
  /** 全引擎空闲时换代重启共享 server 以让子代理配置生效。 */
  readonly restartSharedHostForSubagents?: (hosts: EngineHostRefs) => 'restarted' | 'external-adopted';
  /** 子代理配置当前是否处于「无法应用 / 有残留」降级态。 */
  readonly subagentApplyDegradedReason?: (
    settings: AppSettings,
    hosts: EngineHostRefs,
  ) => 'external' | 'residual' | undefined;
  /** 组合根接线：把动态配置供给器与所有权变更监听挂到共享常驻 host 上。 */
  readonly attachConfigProviders?: (
    hosts: EngineHostRefs,
    getSettings: () => AppSettings,
    notifyApplyChange: () => void,
  ) => void;
  /** 切引擎前基于目录的目标模型可用性检查（opencode / dsh）。 */
  readonly checkTargetModelIssue?: (
    modelId: string,
    hosts: Pick<EngineHostRefs, 'opencodeHost' | 'dshCatalog'>,
  ) => Promise<EngineSwitchPlan['targetModelIssue']>;
  /** 通过宿主按需读取子代理转录快照（dsh workflow）。 */
  readonly readHostSubagentTranscript?: (
    dshHost: DshServerHost,
    parentEngineId: string,
    agentId: string,
  ) => Promise<WorkflowAgentTranscript>;
  /** 生产装配入口：创建并接线具体引擎适配器。 */
  readonly createAdapter: (ctx: EngineAdapterBuildContext) => Promise<FacetedEngineAdapter>;
}

/** 全局角色表 ⊕ 会话覆盖 ⊖ 最终下发 defs（model='inherit' 折叠为 undefined）。 */
export function resolveSubagentDefsForMeta(
  meta: Pick<SessionMeta, 'engine' | 'subagentOverrides'>,
  settings: AppSettings,
): ResolvedSubagentDef[] {
  const engine = meta.engine;
  const roles = mergedSubagentRoles(engine, settings.subagentRoles?.[engine]);
  const overrides = subagentCapability(engine)?.scope === 'global' ? {} : (meta.subagentOverrides?.[engine] ?? {});
  const builtins = BUILTIN_SUBAGENT_ROLES[engine] ?? [];
  return roles.flatMap((role) => {
    const model = overrides[role.slug] ?? role.model;
    const effective = model && model !== 'inherit' ? model : undefined;
    if (builtins.some((b) => b.slug === role.slug) && !effective && !role.prompt) return [];
    return [
      {
        slug: role.slug,
        description: role.description,
        prompt: role.prompt,
        ...(role.tools?.length ? { tools: role.tools } : {}),
        ...(effective ? { model: effective } : {}),
      },
    ];
  });
}

/** KAP 次级模型（子代理全局覆盖）配置载荷。 */
export function buildKimiSecondaryModelConfig(
  settings: AppSettings,
): { key: string; payload: Record<string, unknown> } | undefined {
  const cfg = settings.kimiSubagentModel;
  if (!cfg || !cfg.model || cfg.model === 'inherit') return undefined;
  const key = JSON.stringify(cfg);
  const payload: Record<string, unknown> = { default_model: cfg.model, force: cfg.force === true };
  return { key, payload };
}

/** opencode 全局角色表 OPENCODE_CONFIG_CONTENT。 */
export function buildOpencodeGlobalSubagentConfig(
  settings: AppSettings,
): { content: string; key: string } | undefined {
  return buildOpencodeSubagentConfig(settings.subagentRoles?.opencode ?? []);
}

function acpServerToHostSpec(server: McpServer): HostMcpServerSpec | undefined {
  if ('type' in server && server.type === 'http') return { name: server.name, type: 'http', url: server.url, headers: server.headers };
  if ('type' in server && server.type === 'sse') return { name: server.name, type: 'sse', url: server.url, headers: server.headers };
  if ('command' in server) return { name: server.name, command: server.command, args: server.args, env: server.env };
  return undefined;
}

export function codexSubagentOverrideArgsFor(defs: ResolvedSubagentDef[]): string[] {
  const args: string[] = [];
  if (!defs.length) return args;
  const dir = join(app.getPath('userData'), 'codex-agents');
  mkdirSync(dir, { recursive: true });
  for (const def of defs) {
    const isBuiltin = (BUILTIN_SUBAGENT_ROLES.codex ?? []).some((b) => b.slug === def.slug);
    const slug = isBuiltin ? def.slug : 'cs-' + def.slug;
    const lines = [
      'name = ' + tomlScalar(slug),
      'description = ' + tomlScalar(def.description || def.slug),
    ];
    if (def.model && def.model !== 'inherit') lines.push('model = ' + tomlScalar(def.model));
    if (def.prompt) lines.push('developer_instructions = ' + tomlScalar(def.prompt));
    const key = createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12);
    const file = join(dir, slug + '-' + key + '.toml');
    writeFileSync(file, lines.join('\n'), 'utf8');
    args.push('-c', 'agents.' + slug + '.config_file=' + tomlScalar(file));
  }
  return args;
}

function ompSubagentConfigFileFor(defs: ResolvedSubagentDef[]): string | undefined {
  const overrides: Record<string, string> = {};
  for (const def of defs) {
    if (def.model && def.model !== 'inherit') overrides[def.slug] = def.model;
  }
  if (!Object.keys(overrides).length) return undefined;
  const content = JSON.stringify({ task: { agentModelOverrides: overrides } }, null, 2);
  const key = createHash('sha1').update(content).digest('hex').slice(0, 12);
  const dir = join(app.getPath('userData'), 'omp-agents');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, key + '.json');
  writeFileSync(file, content, 'utf8');
  return file;
}

function ompConfigFilesFor(userDataDir: string, defs: ResolvedSubagentDef[]): string[] {
  const dir = join(userDataDir, 'omp');
  mkdirSync(dir, { recursive: true });
  const goalFile = join(dir, 'goal-continuation.yml');
  const tmp = `${goalFile}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, OMP_GOAL_OVERLAY_YAML, 'utf8');
    renameSync(tmp, goalFile);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* best-effort cleanup */
    }
    log.warn('session', 'omp goal overlay materialize failed', { file: goalFile }, err);
    return [];
  }
  const files = [goalFile];
  const subagent = ompSubagentConfigFileFor(defs);
  if (subagent) files.push(subagent);
  return files;
}

function logKimiRegistryDegraded(entries: McpServerEntry[]): void {
  const count = entries.filter((e) => e.engines.kimi).length;
  if (count > 0) {
    log.info('extension.mcp', 'engine MCP surface not wired on this channel, registry MCP servers degraded off', { engine: 'kimi', count });
  }
}

function defaultCwdResumeBlocked(meta: SessionMeta, resumeId?: string): boolean {
  return cwdBoundResumeBlocked(meta, resumeId);
}

/** 唯一编译期穷举的 9 引擎能力与装配注册表。 */
export const ENGINE_REGISTRY: Readonly<Record<EngineId, EngineDescriptor>> = {
  kimi: {
    id: 'kimi',
    tier: ENGINE_TIER.kimi,
    capability: ENGINE_CAPABILITIES.kimi,
    certification: ENGINE_CERTIFIED_VERSIONS.kimi,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    isSharedHostRunning: ({ kapHost }) => kapHost.running,
    stopSharedHostForUpdate: async ({ kapHost }) => { kapHost.stop(); },
    sharedSubagentRefreshKind: 'kimi',
    externalEngineRunning: ({ kapHost }) => Boolean(kapHost.adoptedExternal),
    stopSharedHostSync: ({ kapHost }) => { kapHost.stop(); },
    restartSharedHostForSubagents: ({ kapHost }) => {
      if (kapHost.adoptedExternal) return 'external-adopted';
      kapHost.stop();
      return 'restarted';
    },
    subagentApplyDegradedReason: (settings, { kapHost }) => {
      if (buildKimiSecondaryModelConfig(settings) !== undefined) {
        return kapHost.adoptedExternal === true ? 'external' : undefined;
      }
      return kapHost.hasResidualSecondary === true ? 'residual' : undefined;
    },
    attachConfigProviders: ({ kapHost }, getSettings, notifyApplyChange) => {
      kapHost.setSecondaryModelProvider(() => buildKimiSecondaryModelConfig(getSettings()));
      if (typeof kapHost.onServerOwnershipChange === 'function') {
        kapHost.onServerOwnershipChange(notifyApplyChange);
      }
    },
    createAdapter: async (ctx) => {
      const { meta, settings, sink, hosts, resumeSessionId, quietResumeFallback, browserTools, computerTools, mcpEntries, runtimeWire } = ctx;
      const kimiOpts = {
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId,
        towerRetainFromSessionId: meta.towerRetainFromEngineSessionId,
        quietResumeFallback,
        unattended: sessionPolicyFor(meta).unattended,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
      };
      await hosts.kapHost.ensure();
      browserTools?.logDegraded('kimi');
      computerTools?.logDegraded('kimi');
      logKimiRegistryDegraded(mcpEntries);
      return new KimiKapAdapter(
        {
          ...kimiOpts,
          host: hosts.kapHost,
          ...(runtimeWire ? createKimiRuntimeTap(runtimeWire) : {}),
        },
        sink,
      );
    },
  },

  codex: {
    id: 'codex',
    tier: ENGINE_TIER.codex,
    capability: ENGINE_CAPABILITIES.codex,
    certification: ENGINE_CERTIFIED_VERSIONS.codex,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    createAdapter: async (ctx) => {
      const { meta, settings, sink, resumeSessionId, quietResumeFallback, extraRoots, browserTools, computerTools, mcpEntries, runtimeWire, subagentDefs } = ctx;
      const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
      let availableModels: string[] = [];
      const codexCfg = readCodexConfig();
      const catalog = codexCfg.catalogModels ?? [];
      if (catalog.length) availableModels = catalog.map((m) => m.slug);
      else if (codexCfg.model) availableModels = [codexCfg.model];
      if (codexCfg.model && !availableModels.includes(codexCfg.model)) availableModels.unshift(codexCfg.model);
      const configuredModelId = meta.modelId || codexCfg.model || '';
      const codexModelInputModalities = codexCfg.catalogModels?.find((m) => m.slug === configuredModelId)?.inputModalities;
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
      });
      const mcpOverrideArgs = [
        ...(browserTools?.codexConfigArgs(meta.id) ?? []),
        ...(computerTools?.codexConfigArgs(meta.id) ?? []),
        ...registryCodexArgsSafe(mcpEntries),
      ];
      browserTools?.prewarm?.();
      return new CodexAdapter(
        {
          ...(runtimeWire ? { createProcess: createRuntimeRecordingProcess(spawn, runtimeWire) } : {}),
          cwd: meta.cwd,
          modelId: configuredModelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeThreadId: resumeSessionId,
          quietResumeFallback,
          forkFromThreadId: resumeSessionId ? undefined : meta.forkPendingFromId,
          forkFromLastTurnId: resumeSessionId ? undefined : meta.forkPendingLastTurnId,
          unattended: sessionPolicyFor(meta).unattended,
          configOverrideArgs: [
            ...mcpOverrideArgs,
            ...(mcpOverrideArgs.length ? codexDirectCatalogArgs(codexCfg, app.getPath('userData')) : []),
            ...codexDeveloperInstructionsArgs(codexCfg, mergeSystemPrompt(engineSysPrompt, toolHint) ?? ''),
            ...codexSubagentOverrideArgsFor(subagentDefs),
          ],
          extraWritableRoots: extraRoots,
          availableModels,
          subagentRoleModels: Object.fromEntries(
            subagentDefs.filter((d) => d.model).map((d) => [d.slug, d.model as string]),
          ),
          modelInputModalities: codexModelInputModalities,
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        sink,
      );
    },
  },

  opencode: {
    id: 'opencode',
    tier: ENGINE_TIER.opencode,
    capability: ENGINE_CAPABILITIES.opencode,
    certification: ENGINE_CERTIFIED_VERSIONS.opencode,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: true,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    isSharedHostRunning: ({ opencodeHost }) => opencodeHost.running,
    stopSharedHostForUpdate: async ({ opencodeHost }) => { opencodeHost.stop(); },
    sharedSubagentRefreshKind: 'opencode',
    stopSharedHostSync: ({ opencodeHost }) => { opencodeHost.stop(); },
    restartSharedHostForSubagents: ({ opencodeHost }) => {
      opencodeHost.stop();
      return 'restarted';
    },
    attachConfigProviders: ({ opencodeHost }, getSettings) => {
      opencodeHost.setSubagentConfigProvider(() => buildOpencodeGlobalSubagentConfig(getSettings()));
    },
    checkTargetModelIssue: async (modelId, { opencodeHost }) => {
      const catalog = opencodeHost?.getCatalog ? await opencodeHost.getCatalog(false) : undefined;
      if (!catalog || catalog.models.length === 0) return 'catalog-unavailable';
      const hit = catalogEntryBySlug(catalog.models, modelId, (m) => m.slug);
      if (!hit) return catalog.settled === false || catalog.error ? 'catalog-unavailable' : 'not-in-catalog';
      return hit.entry.contextWindow === undefined ? 'window-not-declared' : undefined;
    },
    createAdapter: async (ctx) => {
      const { meta, settings, sink, hosts, effectiveResumeSessionId, quietResumeFallback, extraRoots, browserTools, computerTools, runtimeWire } = ctx;
      browserTools?.logDegraded('opencode');
      computerTools?.logDegraded('opencode');
      return new OpencodeAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId: effectiveResumeSessionId,
          quietResumeFallback,
          unattended: sessionPolicyFor(meta).unattended,
          ...(runtimeWire ? createOpencodeRuntimeTap(runtimeWire) : {}),
          turnTimeoutMin: settings.engineTurnTimeoutMin,
          extraDirs: extraRoots,
          subagentConfig: buildOpencodeGlobalSubagentConfig(settings),
        },
        hosts.opencodeHost,
        hosts.opencodeHub,
        sink,
      );
    },
  },

  omp: {
    id: 'omp',
    tier: ENGINE_TIER.omp,
    capability: ENGINE_CAPABILITIES.omp,
    certification: ENGINE_CERTIFIED_VERSIONS.omp,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: true,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    matchesLiveSessionRef: (cwd, priorId, newId) => sameOmpSessionRef(cwd, priorId, newId),
    stripLegacyStaleCapabilities: (meta) => {
      if (meta.capabilities && !meta.capabilities.goal && !meta.capabilities.steer) {
        delete meta.capabilities;
        return true;
      }
      return false;
    },
    createAdapter: async (ctx) => {
      const { meta, settings, userDataDir, sink, effectiveResumeSessionId, extraRoots, browserTools, computerTools, acpMcpServers, mcpEntries, runtimeWire, subagentDefs } = ctx;
      const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
      const hostMcpServers: HostMcpServerSpec[] = [
        ...acpMcpServers,
        ...registryAcpServers(mcpEntries, 'omp'),
      ].flatMap((server) => {
        const spec = acpServerToHostSpec(server);
        if (!spec) {
          log.warn('extension.mcp', 'mcp server has unsupported transport for omp host tools, skipped', {
            sessionId: meta.id,
            name: server.name,
          });
        }
        return spec ? [spec] : [];
      });
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
      });
      browserTools?.prewarm?.();
      return new OmpAdapter(
        {
          ...(runtimeWire ? { createTransport: createRuntimeRecordingOmpTransport(OmpTransport, runtimeWire) } : {}),
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          resumeSessionId: resolveOmpResumeTarget(meta.cwd, effectiveResumeSessionId),
          systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
          extraDirs: extraRoots,
          unattended: sessionPolicyFor(meta).unattended,
          configFiles: ompConfigFilesFor(userDataDir, subagentDefs),
          hostMcpServers: hostMcpServers.length ? hostMcpServers : undefined,
          turnTimeoutMin: settings.engineTurnTimeoutMin,
        },
        sink,
      );
    },
  },

  antigravity: {
    id: 'antigravity',
    tier: ENGINE_TIER.antigravity,
    capability: ENGINE_CAPABILITIES.antigravity,
    certification: ENGINE_CERTIFIED_VERSIONS.antigravity,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: true,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    reconcileToolHistory: (messages, sessionId) => reconcileAntigravityToolHistory(messages, sessionId),
    createAdapter: async (ctx) => {
      const { meta, settings, userDataDir, sink, effectiveResumeSessionId, quietResumeFallback, extraRoots, browserTools, computerTools, acpMcpServers, mcpEntries, runtimeWire } = ctx;
      const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
      const cliPath = settings.antigravityCliPath || undefined;
      const { account, quota } = resolveAntigravitySessionAccount({
        rootDir: join(userDataDir, 'antigravity'),
        cliPath,
        slot: meta.antigravityAccountSlot,
      });
      meta.antigravityAccountSlot = account.slot;
      const antigravityMcpServers = [...acpMcpServers, ...registryAcpServers(mcpEntries, 'antigravity')];
      const toolHint = mcpInjectedToolHint({ browser: !!browserTools, computer: !!computerTools });
      browserTools?.prewarm?.();
      return new AntigravityAdapter({
        cwd: meta.cwd,
        modelId: meta.modelId,
        effort: meta.effort,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        quietResumeFallback,
        extraDirs: extraRoots,
        mcpServers: antigravityMcpServers.length ? antigravityMcpServers : undefined,
        systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
        contextWindow: meta.contextWindow,
        unattended: sessionPolicyFor(meta).unattended,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        cliPath,
        acpArgs: account.acpArgs,
        accountSlot: account.slot,
        credentialIsolated: account.credentialIsolated,
        quota,
        ...(account.env ? { env: account.env } : {}),
        ...(runtimeWire
          ? {
              createProcess: (processOptions: Parameters<typeof createAntigravityAcpProcess>[0]) =>
                createAntigravityAcpProcess({
                  ...processOptions,
                  tap: createAntigravityRuntimeTap(runtimeWire),
                }),
            }
          : {}),
      }, sink);
    },
  },

  claude: {
    id: 'claude',
    tier: ENGINE_TIER.claude,
    capability: ENGINE_CAPABILITIES.claude,
    certification: ENGINE_CERTIFIED_VERSIONS.claude,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: true,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    isMissingResumeTarget: (engineSessionId) => !findClaudeTranscript(engineSessionId),
    createAdapter: async (ctx) => {
      const { meta, settings, userDataDir, sink, resumeSessionId, quietResumeFallback, extraRoots, browserTools, computerTools, mcpEntries, runtimeWire, subagentDefs } = ctx;
      const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
      const toolHint = mcpInjectedToolHint({ browser: !!browserTools, computer: !!computerTools });
      const claudeMcp = claudeMergedMcpConfigPath({
        sessionId: meta.id,
        browserTools,
        computerTools,
        mcpEntries,
        legacyPath: settings.claudeMcpConfig || undefined,
        userDataDir,
      });
      browserTools?.prewarm?.();
      return new ClaudeAdapter({
        ...(runtimeWire ? { createProcess: createRuntimeRecordingProcess(spawn, runtimeWire) } : {}),
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId,
        quietResumeFallback,
        extraDirs: extraRoots,
        unattended: sessionPolicyFor(meta).unattended,
        subagentRoles: subagentDefs,
        builtinAgentSwitches: settings.builtinAgentSwitches,
        builtinAgentTakeovers: settings.builtinAgentTakeovers,
        skillProposals: settings.claudeSkillProposals === true,
        forkFromSessionId: meta.forkPendingFromId,
        mcpConfigPath: claudeMcp.path,
        mcpServerNames: claudeMcp.serverNames,
        systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
        cliEntry: settings.claudeCliPath || undefined,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
      }, sink);
    },
  },

  dsh: {
    id: 'dsh',
    tier: ENGINE_TIER.dsh,
    capability: ENGINE_CAPABILITIES.dsh,
    certification: ENGINE_CERTIFIED_VERSIONS.dsh,
    supportsAgentPreset: true,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: true,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    isSharedHostRunning: ({ dshHost }) => dshHost.running,
    stopSharedHostForUpdate: async ({ dshHost }) => { dshHost.stop(); },
    stopSharedHostSync: ({ dshHost }) => { dshHost.stop(); },
    checkTargetModelIssue: async (modelId, { dshCatalog }) => {
      const catalog = dshCatalog?.get ? await dshCatalog.get(false) : undefined;
      if (!catalog || catalog.models.length === 0) return 'catalog-unavailable';
      const hit = catalogEntryBySlug(catalog.models, modelId, (m) => m.slug);
      if (!hit) return catalog.error ? 'catalog-unavailable' : 'not-in-catalog';
      return undefined;
    },
    readHostSubagentTranscript: async (dshHost, parentEngineId, agentId) => {
      const snap = await dshHost
        .readSubagentSnapshot(parentEngineId, agentId, 'unknown', 15_000, DSH_TRANSCRIPT_MAX_MESSAGES)
        .catch(() => null);
      if (!snap) return { entries: [], unavailable: true };
      const built = buildDshTranscript(snap.events);
      const clipped = built.entries.length > DSH_TRANSCRIPT_TAIL_ENTRIES
        ? built.entries.slice(-DSH_TRANSCRIPT_TAIL_ENTRIES)
        : built.entries;
      const truncated = snap.hasMore || clipped.length < built.entries.length;
      if (clipped.length === 0 && built.taskPrompt === undefined) {
        return { entries: [], unavailable: true };
      }
      return {
        entries: clipped,
        ...(built.taskPrompt === undefined ? {} : { taskPrompt: built.taskPrompt }),
        ...(truncated ? { tooLarge: true } : {}),
      };
    },
    createAdapter: async (ctx) => {
      const { meta, settings, sink, hosts, effectiveResumeSessionId, quietResumeFallback, browserTools, computerTools } = ctx;
      browserTools?.logDegraded('dsh');
      computerTools?.logDegraded('dsh');
      await hosts.dshHost.ensure({ cliPath: settings.dshCliPath, sourceDir: settings.dshSourceDir });
      return new DshAdapter({
        cwd: meta.cwd,
        sessionId: meta.id,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        agentPreset: meta.agentPreset,
        planMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        quietResumeFallback,
        unattended: sessionPolicyFor(meta).unattended,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
      }, hosts.dshHost, sink, hosts.dshCatalog);
    },
  },

  pi: {
    id: 'pi',
    tier: ENGINE_TIER.pi,
    capability: ENGINE_CAPABILITIES.pi,
    certification: ENGINE_CERTIFIED_VERSIONS.pi,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    createAdapter: async (ctx) => {
      const { meta, settings, userDataDir, sink, effectiveResumeSessionId, quietResumeFallback, browserTools, computerTools, acpMcpServers, mcpEntries, runtimeWire } = ctx;
      const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
      const toolHint = mcpInjectedToolHint({
        browser: !!browserTools,
        computer: !!computerTools,
      });
      const builtinMcp = acpMcpServers.flatMap((server) => {
        const config = piMcpConfigFromAcp(server);
        if (!config) {
          log.warn('extension.mcp', 'mcp server has unsupported transport for pi, skipped', {
            sessionId: meta.id,
            name: server.name,
          });
          return [];
        }
        return [{ name: server.name, config }];
      });
      const mcpServers = mergePiMcpServers(builtinMcp, piMcpServersFromRegistry(mcpEntries));
      browserTools?.prewarm?.();
      return new PiAdapter(
        {
          cwd: meta.cwd,
          modelId: meta.modelId,
          permissionMode: meta.permissionMode,
          planMode: meta.planMode,
          resumeSessionId: effectiveResumeSessionId,
          forkFromSessionPath: effectiveResumeSessionId ? undefined : meta.forkPendingFromId,
          quietResumeFallback,
          systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
          sessionDir: piSessionsDir(userDataDir),
          cliPath: settings.piCliPath || undefined,
          extensionDir: join(userDataDir, 'pi-extensions'),
          mcpServers: mcpServers.length ? mcpServers : undefined,
          unattended: sessionPolicyFor(meta).unattended,
          turnTimeoutMin: settings.engineTurnTimeoutMin,
          ...(runtimeWire ? { createChannel: createPiRuntimeTap(runtimeWire) } : {}),
        },
        sink,
      );
    },
  },

  qoder: {
    id: 'qoder',
    tier: ENGINE_TIER.qoder,
    capability: ENGINE_CAPABILITIES.qoder,
    certification: ENGINE_CERTIFIED_VERSIONS.qoder,
    supportsAgentPreset: false,
    hasNativeAccountRecovery: false,
    tagsUsageRepairedOnWrite: false,
    supportsModelNotFoundHeal: false,
    stripsImplausibleContextUsed: false,
    supportsHostSubagentTranscript: false,
    isResumeBlockedByCwd: defaultCwdResumeBlocked,
    createAdapter: async (ctx) => {
      const { meta, settings, sink, effectiveResumeSessionId, quietResumeFallback, extraRoots, browserTools, acpMcpServers, mcpEntries, runtimeWire } = ctx;
      const qoderMcpServers = [...acpMcpServers, ...registryAcpServers(mcpEntries, 'qoder')];
      browserTools?.prewarm?.();
      return new QoderAdapter({
        cwd: meta.cwd,
        modelId: meta.modelId,
        effort: meta.effort,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        forkFromSessionId: meta.forkPendingFromId,
        quietResumeFallback,
        extraDirs: extraRoots,
        mcpServers: qoderMcpServers.length ? qoderMcpServers : undefined,
        unattended: sessionPolicyFor(meta).unattended,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        cliPath: settings.qoderCliPath || undefined,
        ...(runtimeWire ? { createChannel: createQoderRuntimeTap(runtimeWire) } : {}),
      }, sink);
    },
  },
};

export function engineDescriptorOf(engine: EngineId): EngineDescriptor {
  const desc = ENGINE_REGISTRY[engine];
  if (!desc) throw new Error(L(`未知引擎: ${engine}`, `Unknown engine: ${engine}`));
  return desc;
}

export async function buildEngineAdapterFromRegistry(ctx: EngineAdapterBuildContext): Promise<FacetedEngineAdapter> {
  return engineDescriptorOf(ctx.meta.engine).createAdapter(ctx);
}

export function isLiveEngineId(engine: string): engine is EngineId {
  return Object.hasOwn(ENGINE_REGISTRY, engine);
}

export function repairEngineLedgerRows(
  engine: LedgerEngineId,
  rows: readonly UsageRow[],
  getHistory: () => { messages: UnifiedMessage[]; sessionCreatedAt?: number },
): UsageRow[] {
  const desc = isLiveEngineId(engine) ? ENGINE_REGISTRY[engine] : undefined;
  if (!desc?.tagsUsageRepairedOnWrite || !rows.some((r) => r.byModel?.length && !r.usageRepaired)) {
    return rows as UsageRow[];
  }
  try {
    const { messages, sessionCreatedAt } = getHistory();
    const chain = [...baselineSnapshots(messages, sessionCreatedAt)];
    for (const r of rows) {
      if (r.byModel?.length && !r.usageRepaired && r.turnId !== undefined) {
        chain.push(cumulativeRowView(r.turnId, r.input, r.output, r.byModel));
      }
    }
    if (!chain.length) return rows as UsageRow[];
    return diffLedgerRows(rows, chain) as UsageRow[];
  } catch {
    return rows as UsageRow[];
  }
}
