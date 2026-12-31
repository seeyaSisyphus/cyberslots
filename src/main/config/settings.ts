/**
 * App settings — persisted under userData/settings.json. 自「配置只读」
 * 改版后不再存储任何供应商/密钥：模型端点的唯一真源是
 * CLI 自己的配置文件（~/.kimi-code、~/.codex，只读），这里只保留
 * UI 偏好。
 */

import { app } from 'electron';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AppSettings, EngineId, RaceRoleDefaultSetting, RemoteDeviceRecord } from '@shared/types';
import { LEGACY_ENGINE_ID_OMP_RPC, LEGACY_OMP_RPC_HIDDEN_MODELS_KEY, coerceEngineId } from '@shared/types';
import { MODEL_VISIBILITY_SPEC_LIST, type HiddenModelField } from '@shared/modelCatalog';
import { defaultSTTSettings } from '@shared/stt';
import { DEFAULT_DEVICE_MONITOR_CONFIG, sanitizeDeviceThresholds } from '@shared/deviceMetrics';
import { sanitizeFsGuardRules } from '@shared/fsGuard';
import { mergeEngineDefaultsPatch, sanitizeCliSettings, sanitizeEngineUpdateRegistry } from '@shared/engineDefaults';
import { defaultAntigravityWarmupSettings, mergeAntigravityWarmupPatch, sanitizeAntigravityWarmup } from '@shared/antigravityWarmup';
import { DEFAULT_MAX_REPAIR_ROUNDS, sanitizeRaceMaxRepairRounds } from '@shared/race';
import {
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  migrateAuditorDefaultToGeneralPreset,
  sanitizeAuditRolePresets,
  sanitizeAuditorPresetIds,
} from '@shared/raceAuditRoles';
import { RACE_DEFAULT_ROLES, mergeRaceSettingsPatch, sanitizePersistedRaceRoles } from '@shared/raceSettings';
import { mergeSubagentRolesPatch } from '@shared/subagentPresets';
import { DEFAULT_XAGENT_SETTINGS, sanitizeXAgentSettings } from '@shared/xagent';
import { DEFAULT_SESSION_LINK_SETTINGS, sanitizeSessionLinkSettings } from '@shared/sessionLink';
import { mergeComposerLayout, sanitizeComposerLayout } from '@shared/composerLayout';
import { sanitizeVerboseTranscriptMap } from '@shared/transcriptFold';
import { sanitizeChatContentWidth } from '@shared/chatWidth';
import { WEB_TAB_LIMIT_DEFAULT, WEB_VIEW_LRU_LIMIT_DEFAULT } from '@shared/webBrowser';
import type { SettingsWritePatch } from '@shared/remote';
import { harnessEnabled } from '../devHarness/isolationPolicy';
import { log } from '../log/logger';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';
import { SCHEMA_VERSION } from './schemaVersion';
import {
  registryDroppedCount,
  retentionDays,
  sanitizeBrowserSettings,
  sanitizeBrowserUseSettings,
  sanitizeBuiltinAgentSwitches,
  sanitizeBuiltinAgentTakeovers,
  sanitizeDocumentAttachments,
  sanitizeEngineDefaults,
  sanitizeEngineOrder,
  sanitizeErrorRetry,
  sanitizeKimiSubagentModel,
  sanitizeMcpServers,
  sanitizePetPos,
  sanitizePricingExcluded,
  sanitizeRemoteSettings,
  sanitizeShadowGitSettings,
  sanitizeSkills,
  sanitizeSTTSettings,
  sanitizeSubagentRoles,
  sanitizeUsageGrouping,
  sanitizeUserPricing,
  sanitizeWindowBounds,
  sanitizeZoomFactor,
  timeoutMin,
} from './settingsSanitizers';

export { sanitizeBuiltinAgentSwitches, sanitizeBuiltinAgentTakeovers, sanitizeKimiSubagentModel };

// 顺序即「全新安装的默认展示序」（engineOrder = [...ENGINE_IDS]）→ 必须与
// `EngineIcon.tsx` 的 DEFAULT_ENGINE_ORDER 及 i18n 的 engineHint 序号（第N引擎）
// 一致：新引擎一律**追加到末尾**（老用户 sanitizeEngineOrder 也是补到末尾）。
const ENGINE_IDS: EngineId[] = ['codex', 'opencode', 'kimi', 'claude', 'dsh', 'omp', 'pi', 'antigravity'];

function hiddenModelDefaults(): Record<HiddenModelField, string[]> {
  const out = {} as Record<HiddenModelField, string[]>;
  for (const spec of MODEL_VISIBILITY_SPEC_LIST) out[spec.field] = [];
  return out;
}

function sanitizeHiddenModels(s: Record<string, unknown>): Record<HiddenModelField, string[]> {
  const out = {} as Record<HiddenModelField, string[]>;
  for (const spec of MODEL_VISIBILITY_SPEC_LIST) {
    const raw = s[spec.field];
    out[spec.field] = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  }
  return out;
}

const DEFAULTS: AppSettings = {
  // 全新安装默认深色（与手机端 remote.mobileTheme 缺省 dark 同口径）。
  themeMode: 'dark',
  // 全新安装的默认语言 = 英文（开源对外口径）：只有「首装无 settings.json」或
  // 「老配置缺 language 字段」才落到这里；已存值的用户（zh / en）原样保留，
  // 见下方 migrate 的 `language: s.language ?? DEFAULTS.language`。
  language: 'en',
  closeBehavior: 'tray',
  folderPickerMode: 'builtin',
  // 起始位置平台默认：Windows 沿用「此电脑」盘符列表（Explorer 惯例），
  // Linux/macOS 落主目录 ~（GTK/VS Code 惯例；根层只有一条 `/`，从它起步纯负担）。
  folderPickerStart: process.platform === 'win32' ? 'roots' : 'home',
  defaultPermissionMode: 'default',
  defaultPlanMode: false,
  sendKey: 'enter',
  cronParallelConcurrency: 5,
  notifications: { taskComplete: true, question: true, error: true },
  errorRetry: {
    enabled: true,
    maxAttempts: 5,
    initialDelayMs: 5_000,
    maxDelayMs: 300_000,
    jitterRatio: 0.25,
    rateLimitPolicy: 'delay',
  },
  titleGen: { mode: 'program', baseUrl: '', apiKey: '', model: '' },
  workspaces: [],
  ...hiddenModelDefaults(),
  engineOrder: [...ENGINE_IDS],
  engineTurnTimeoutMin: 30,
  engineWireRuntime: false,
  /** 默认不预置角色：保持零配置零行为变化；模板经设置页「恢复出厂模板」写入。 */
  subagentRoles: {},

  workspaceAutoTrust: false,
  claudeSkillProposals: false,
  dshCliPath: '',
  dshSourceDir: '',
  engineUpdateRegistry: '',
  piCliPath: '',
  antigravityCliPath: '',
  antigravityAutoSwitch: false,
  antigravityWarmup: defaultAntigravityWarmupSettings(),
  browserUse: {
    enabled: false,
    mode: 'managed',
    warmStart: true,
    navWhitelist: [],
    devtoolsWhitelist: [],
    agentTabs: false,
    devtoolsReadPolicy: 'ask',
    automationLevel: 'off',
    automationWhitelist: [],
  },
  computerUse: false,
  computerUseMode: 'foreground',
  controlGlow: 'computer',
  pet: 'overlay',
  documentAttachments: {
    kimiKap: 'auto',
    opencodePdf: 'auto',
    overrides: [],
  },
  browser: {
    urlOpenPreference: 'ask',
    partitionScope: 'project',
    ownershipRules: [],
    trustedCerts: [],
    tabLimit: WEB_TAB_LIMIT_DEFAULT,
    viewLruLimit: WEB_VIEW_LRU_LIMIT_DEFAULT,
    viewportDefault: 'adaptive',
    devtoolsMode: 'detach',
    annotateDefaultAction: 'send',
    envAnnotateConfirm: true,
    ntlmWhitelist: '',
    passwordManager: true,
    pageNotifications: true,
    permissions: {
      geolocation: 'ask',
      notifications: 'ask',
      media: 'ask',
      pointerLock: 'ask',
      fullscreen: 'allow',
      openExternal: 'ask',
    },
    popupBounds: null,
    restoreTabs: true,
  },
  fsGuard: [],
  shadowGit: {
    maxFiles: 200_000,
    maxBytes: 1 * 1024 ** 3,
    minFreeBytes: 1.5 * 1024 ** 3,
    maxRepoBytes: 1 * 1024 ** 3,
    maxFileBytes: 10 * 1024 * 1024,
    allowDriveRoot: false,
  },
  deviceMonitor: {
    thresholdPercent: DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
    minDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
  },
  mcpServers: [],
  skills: [],
  userPricing: [],
  pricingExcluded: [],
  displayCurrency: 'usd',
  cnyRate: 7.2,
  usageGrouping: { enabled: false },
  mcpManager: true,
  skillManager: true,
  xagent: DEFAULT_XAGENT_SETTINGS,
  sessionLink: DEFAULT_SESSION_LINK_SETTINGS,
  race: {
    enableRacerC: false,
    defaultPreJudgeMode: 'off',
    defaultMaxRepairRounds: DEFAULT_MAX_REPAIR_ROUNDS,
    worktreeIsolation: false,
    diffReview: false,
    raceReport: false,
    snapshotReplay: false,
    diffArena: false,
    roleLibrary: false,
    resumeTimeline: false,
    roles: {
      racerA: { engine: 'codex', modelId: '', effort: '' },
      racerB: { engine: 'kimi', modelId: '', effort: '' },
      racerC: { engine: 'opencode', modelId: '', effort: '' },
      judge: { engine: 'codex', modelId: '', effort: '' },
      builder: { engine: 'codex', modelId: '', effort: '' },
      auditor: { engine: 'codex', modelId: '', effort: '' },
      preJudge: { engine: 'codex', modelId: '', effort: '' },
    },
  },
  quickOpen: false,
  quickOpenIndexLimit: 1000,
  aiVault: false,
  budgetGuard: false,
  cliEnabled: false,
  externalTriggers: false,
  notifyCenter: false,
  agentStatus: false,
  onboardingCompleted: false,
  logRetentionDays: 14,
  codeCollapseThreshold: 20,
  htmlPreviewEnabled: true,
  htmlPreviewExternalResources: false,
  panelDefaultWidth: 800,
  treeMiniWidth: 240,
  stt: defaultSTTSettings(),
};

/** Backfill fields added over time; silently drop the legacy provider
 *  store (legacy builds kept providers/keys in settings.json). */
function migrate(stored: Record<string, unknown>): AppSettings {
  const s = stored as Partial<AppSettings> & {
    providers?: unknown;
    defaultModelId?: unknown;
    theme?: 'notion' | 'light' | 'dark';
    /** 旧版 claude 专属看门狗键 — 正名全引擎 engineTurnTimeoutMin 前的字段。 */
    claudeTurnTimeoutMin?: unknown;
    /** 退役引擎 id `omp-rpc` 的隐藏模型黑名单（2026-10-21 正名；migrate 时并入 ompHiddenModels）。 */
    ompRpcHiddenModels?: unknown;
  };

  // ── 引擎正名迁移 omp-rpc → omp（幂等；必须早于下方 sanitize）──────────────
  // 2026-10-21 起 oh-my-pi 只剩一条协议壳，引擎 id 由 `omp-rpc` 正名为 `omp`。
  // ENGINE_IDS 已不含旧值：若先 sanitize，旧配置会被静默丢掉。合并只补空缺，
  // 当前引擎已有的显式值优先；重复执行结果不变。
  const legacyOmpRpcHidden = Array.isArray(s.ompRpcHiddenModels)
    ? s.ompRpcHiddenModels.filter((x): x is string => typeof x === 'string')
    : [];
  const ompHidden = Array.isArray(s.ompHiddenModels)
    ? s.ompHiddenModels.filter((x): x is string => typeof x === 'string')
    : [];
  s.ompHiddenModels = [...new Set([...ompHidden, ...legacyOmpRpcHidden])];

  const engineDefaultsRaw = s.engineDefaults as Record<string, unknown> | undefined;
  const legacyDefaults = engineDefaultsRaw?.[LEGACY_ENGINE_ID_OMP_RPC];
  if (engineDefaultsRaw && legacyDefaults && typeof legacyDefaults === 'object') {
    const target = engineDefaultsRaw.omp;
    // 两键同存（异常路径）时以 `omp-rpc`（较新世代）为准；只有 ACP 时代键的用户不受影响。
    engineDefaultsRaw.omp = {
      ...(target && typeof target === 'object' ? (target as Record<string, unknown>) : {}),
      ...(legacyDefaults as Record<string, unknown>),
    };
    delete engineDefaultsRaw[LEGACY_ENGINE_ID_OMP_RPC];
    s.engineDefaults = engineDefaultsRaw as AppSettings['engineDefaults'];
  }

  const subagentRolesRaw = s.subagentRoles as unknown as Record<string, unknown> | undefined;
  const legacyRoles = subagentRolesRaw?.[LEGACY_ENGINE_ID_OMP_RPC];
  if (subagentRolesRaw && Array.isArray(legacyRoles)) {
    const target = Array.isArray(subagentRolesRaw.omp) ? (subagentRolesRaw.omp as unknown[]) : [];
    const seen = new Set<string>();
    const merged: unknown[] = [];
    // 旧键（omp-rpc，较新世代）在前：同 slug 以它为准；ACP 时代独有的 slug 原样保留。
    for (const item of [...legacyRoles, ...target]) {
      const slug = item && typeof item === 'object' ? (item as { slug?: unknown }).slug : undefined;
      if (typeof slug === 'string') {
        if (seen.has(slug)) continue;
        seen.add(slug);
      }
      merged.push(item);
    }
    subagentRolesRaw.omp = merged;
    delete subagentRolesRaw[LEGACY_ENGINE_ID_OMP_RPC];
    s.subagentRoles = subagentRolesRaw as AppSettings['subagentRoles'];
  }

  // ── MCP 注册表引擎启用位 omp-rpc → omp（幂等；必须早于 sanitizeMcpServers）──
  // MCP_ENGINE_IDS 已不含旧值：只给旧 `omp-rpc` 勾选过 server 的条目会被消毒成
  // 「未启用任何引擎」，升级后该 server 不再注入 omp 会话（设置页也显示未启用）。
  // 合并口径与上面一致：当前引擎已有显式值优先；旧键无论真假都清除。
  const mcpServersRaw: unknown = s.mcpServers;
  if (Array.isArray(mcpServersRaw)) {
    let migratedFlags = 0;
    for (const item of mcpServersRaw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const engines = (item as { engines?: unknown }).engines;
      if (!engines || typeof engines !== 'object' || Array.isArray(engines)) continue;
      const flags = engines as Record<string, unknown>;
      if (flags[LEGACY_ENGINE_ID_OMP_RPC] === true && typeof flags.omp !== 'boolean') {
        flags.omp = true;
        migratedFlags += 1;
      }
      delete flags[LEGACY_ENGINE_ID_OMP_RPC];
    }
    if (migratedFlags > 0) {
      log.info('settings', 'mcp server engine flags migrated: omp-rpc -> omp', {
        entries: migratedFlags,
        phase: 'migrate',
      });
    }
  }

  // ── 赛马角色默认引擎 omp-rpc → omp（幂等）────────────────────────────────
  // race.roles 仍可能存着旧值：不迁移则新开赛马在 spawnRole →
  // SessionManager.buildAdapter 抛「未知引擎」（且角色会话已按 omp 迁移时，
  // 只读角色会因旧引擎名误判 planMode 而漏挂 READONLY_GUARD）。
  // 非法/未知引擎回落该角色默认并留痕（与其它设置消毒同口径）。
  const rawRaceRolesFiltered =
    s.race?.roles && typeof s.race.roles === 'object' && !Array.isArray(s.race.roles)
      ? Object.fromEntries(
          Object.entries(s.race.roles).filter(([role]) => (RACE_DEFAULT_ROLES as readonly string[]).includes(role)),
        )
      : s.race?.roles;
  const raceRoles = sanitizePersistedRaceRoles(
    rawRaceRolesFiltered,
    DEFAULTS.race.roles,
    DEFAULTS.race.roles.racerA?.engine ?? 'codex',
    {
      onInvalidRole: (role) => log.warn('settings', 'race role config invalid, using default', { role, phase: 'migrate' }),
      onLegacyMigrated: (role) => log.info('settings', 'race role engine migrated: omp-rpc -> omp', { role, phase: 'migrate' }),
      onUnknownEngine: (role, engine, fallback) =>
        log.warn('settings', 'race role engine unknown, falling back to default', { role, engine, fallback, phase: 'migrate' }),
    },
  );
  const sanitizedAuditPresets = sanitizeAuditRolePresets(s.race?.auditRolePresets, {
    onLegacyMigrated: (id) =>
      log.info('settings', 'race audit preset engine migrated: omp-rpc -> omp', { id, phase: 'migrate' }),
    onUnknownEngine: (id, engine) =>
      log.warn('settings', 'race audit preset engine unknown, clearing binding', { id, engine, phase: 'migrate' }),
  });
  const { auditRolePresets } = migrateAuditorDefaultToGeneralPreset(sanitizedAuditPresets, raceRoles.auditor);
  const defaultAuditorPresetIds = sanitizeAuditorPresetIds(s.race?.defaultAuditorPresetIds, auditRolePresets, {
    allowDuplicates: false,
    minCount: 1,
    fallbackToGeneral: true,
  });
  const rememberedAuditorPresetIds = sanitizeAuditorPresetIds(s.race?.rememberedAuditorPresetIds, auditRolePresets, {
    allowDuplicates: false,
    minCount: 0,
    fallbackToGeneral: false,
  });

  // ── 文档附件模型级覆盖的引擎 id 正名（幂等；必须早于 sanitizeDocumentAttachments）──
  // sanitizeDocumentAttachments 按 ENGINE_IDS 过滤条目 —— 旧 `omp-rpc` 条目会在加载时
  // 被静默丢弃（该模型的附件策略悄悄回落到默认），故先就地改名。
  const docRaw = s.documentAttachments as unknown as Record<string, unknown> | undefined;
  if (docRaw && Array.isArray(docRaw.overrides)) {
    let renamed = 0;
    for (const item of docRaw.overrides as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const o = item as Record<string, unknown>;
      if (o.engine === LEGACY_ENGINE_ID_OMP_RPC) {
        o.engine = 'omp';
        renamed += 1;
      }
    }
    if (renamed > 0) {
      log.info('settings', 'document attachment overrides migrated: omp-rpc -> omp', {
        entries: renamed,
        phase: 'migrate',
      });
    }
  }

  // 详细过程（CLI 风格）：按引擎布尔表，双端分设。两张表都过同一份消毒
  // （键必须是当前在册引擎、值必须是 boolean），全部非法时省略字段 = 不落盘。
  const verboseTranscript = sanitizeVerboseTranscriptMap(s.verboseTranscript);
  const mobileVerboseTranscript = sanitizeVerboseTranscriptMap(s.mobileVerboseTranscript);

  return {
    // legacy `theme` 字段（只有 themeMode 缺失的老配置）：显式 dark / light 原样保留 ——
    // 默认值从 light 改成 dark 后，老用户的浅色偏好不得被静默翻成深色。
    themeMode: s.themeMode ?? (s.theme === 'dark' ? 'dark' : s.theme === 'light' ? 'light' : DEFAULTS.themeMode),
    language: s.language ?? DEFAULTS.language,
    closeBehavior: s.closeBehavior === 'quit' ? 'quit' : 'tray',
    folderPickerMode: s.folderPickerMode === 'native' ? 'native' : 'builtin',
    // 合法值原样保留；缺字段/脏值回退平台默认（Windows 'roots' / 其余 'home'）。
    folderPickerStart:
      s.folderPickerStart === 'home' || s.folderPickerStart === 'roots'
        ? s.folderPickerStart
        : DEFAULTS.folderPickerStart,
    defaultPermissionMode:
      (s.defaultPermissionMode as string) === 'plan'
        ? DEFAULTS.defaultPermissionMode
        : (s.defaultPermissionMode ?? DEFAULTS.defaultPermissionMode),
    sendKey: s.sendKey ?? DEFAULTS.sendKey,
    defaultPlanMode: typeof s.defaultPlanMode === 'boolean' ? s.defaultPlanMode : DEFAULTS.defaultPlanMode,
    cronParallelConcurrency:
      typeof s.cronParallelConcurrency === 'number' && Number.isFinite(s.cronParallelConcurrency)
        ? Math.max(1, Math.min(20, Math.round(s.cronParallelConcurrency)))
        : DEFAULTS.cronParallelConcurrency,
    notifications: { ...DEFAULTS.notifications, ...(s.notifications ?? {}) },
    errorRetry: sanitizeErrorRetry(s.errorRetry, DEFAULTS.errorRetry),
    titleGen: { ...DEFAULTS.titleGen, ...(s.titleGen ?? {}) },
    workspaces: s.workspaces ?? [],
    ...sanitizeHiddenModels(s),
    engineOrder: sanitizeEngineOrder(s.engineOrder, ENGINE_IDS),
      subagentRoles: sanitizeSubagentRoles(s.subagentRoles, ENGINE_IDS),
      // 引擎内置代理开关（进程级 env 注入集）：非法条目丢弃，空表 = 不注入。
      ...(sanitizeBuiltinAgentSwitches(s.builtinAgentSwitches)
        ? { builtinAgentSwitches: sanitizeBuiltinAgentSwitches(s.builtinAgentSwitches) }
        : {}),
      // 同名接管（默认关闭）：非法键丢弃，空表 = 不接管。
      ...(sanitizeBuiltinAgentTakeovers(s.builtinAgentTakeovers)
        ? { builtinAgentTakeovers: sanitizeBuiltinAgentTakeovers(s.builtinAgentTakeovers) }
        : {}),

    claudeMcpConfig: typeof s.claudeMcpConfig === 'string' ? s.claudeMcpConfig : DEFAULTS.claudeMcpConfig,
    claudeSkillProposals:
      typeof s.claudeSkillProposals === 'boolean' ? s.claudeSkillProposals : DEFAULTS.claudeSkillProposals,
    ...sanitizeCliSettings(s as Record<string, unknown>, DEFAULTS),
    antigravityWarmup: sanitizeAntigravityWarmup(s.antigravityWarmup),
    // 活性看门狗分钟数（全引擎）：0–720 取整；0 = 关闭（超长无人值守任务显式放手）。
    engineTurnTimeoutMin: timeoutMin(s.engineTurnTimeoutMin) ?? timeoutMin(s.claudeTurnTimeoutMin) ?? DEFAULTS.engineTurnTimeoutMin,
    engineWireRuntime:
      typeof s.engineWireRuntime === 'boolean' ? s.engineWireRuntime : DEFAULTS.engineWireRuntime,
    ...(typeof s.flightRecorder === 'boolean' ? { flightRecorder: s.flightRecorder } : {}),
    workspaceAutoTrust: typeof s.workspaceAutoTrust === 'boolean' ? s.workspaceAutoTrust : DEFAULTS.workspaceAutoTrust,
    browserUse: sanitizeBrowserUseSettings(s.browserUse, s as { browserUse?: unknown; browserUseMode?: unknown; browserUseWarmStart?: unknown; browserNavWhitelist?: unknown }, DEFAULTS.browserUse),
    computerUse: typeof s.computerUse === 'boolean' ? s.computerUse : DEFAULTS.computerUse,
    computerUseMode: s.computerUseMode === 'background' ? 'background' : DEFAULTS.computerUseMode,
    // 四个档位都是合法用户值（both 不再等于默认值，必须显式放行，否则被消毒成默认档）。
    controlGlow:
      s.controlGlow === 'off' || s.controlGlow === 'browser' || s.controlGlow === 'computer' || s.controlGlow === 'both'
        ? s.controlGlow
        : DEFAULTS.controlGlow,
    pet: s.pet === 'overlay' ? 'overlay' : s.pet === 'desktop' ? 'desktop' : s.pet === 'off' ? 'off' : DEFAULTS.pet,
    petPos: sanitizePetPos(s.petPos),
    documentAttachments: sanitizeDocumentAttachments(s.documentAttachments, ENGINE_IDS, DEFAULTS.documentAttachments),
    browser: sanitizeBrowserSettings(s.browser, DEFAULTS.browser),
    fsGuard: sanitizeFsGuardRules(s.fsGuard),
    shadowGit: sanitizeShadowGitSettings(s.shadowGit, DEFAULTS.shadowGit),
    deviceMonitor: sanitizeDeviceThresholds(
      (s.deviceMonitor && typeof s.deviceMonitor === 'object' ? s.deviceMonitor : {}) as Record<string, unknown>,
    ),
    mcpServers: sanitizeMcpServers(s.mcpServers, DEFAULTS.mcpServers),
    skills: sanitizeSkills(s.skills, DEFAULTS.skills),
    userPricing: sanitizeUserPricing(s.userPricing),
    pricingExcluded: sanitizePricingExcluded(s.pricingExcluded),
    displayCurrency: s.displayCurrency === 'cny' ? 'cny' : 'usd',
    cnyRate: typeof s.cnyRate === 'number' && Number.isFinite(s.cnyRate) && s.cnyRate > 0 ? s.cnyRate : DEFAULTS.cnyRate,
    usageGrouping: sanitizeUsageGrouping(s.usageGrouping),
    mcpManager: typeof s.mcpManager === 'boolean' ? s.mcpManager : DEFAULTS.mcpManager,
    skillManager: typeof s.skillManager === 'boolean' ? s.skillManager : DEFAULTS.skillManager,
    xagent: sanitizeXAgentSettings(s.xagent),
    sessionLink: sanitizeSessionLinkSettings(s.sessionLink),
    race: {
      enableRacerC: s.race?.enableRacerC ?? DEFAULTS.race.enableRacerC,
      defaultPreJudgeMode: s.race?.defaultPreJudgeMode ?? DEFAULTS.race.defaultPreJudgeMode,
      defaultDesignateStrategy: s.race?.defaultDesignateStrategy,
      defaultMaxRepairRounds: sanitizeRaceMaxRepairRounds(
        s.race?.defaultMaxRepairRounds,
        DEFAULTS.race.defaultMaxRepairRounds ?? DEFAULT_MAX_REPAIR_ROUNDS,
      ),
      auditRolePresets,
      defaultAuditorPresetIds: defaultAuditorPresetIds.length ? defaultAuditorPresetIds : [DEFAULT_BUILTIN_AUDIT_PRESET_ID],
      ...(rememberedAuditorPresetIds.length ? { rememberedAuditorPresetIds } : {}),
      worktreeIsolation:
        typeof s.race?.worktreeIsolation === 'boolean' ? s.race.worktreeIsolation : DEFAULTS.race.worktreeIsolation,
      diffReview: typeof s.race?.diffReview === 'boolean' ? s.race.diffReview : DEFAULTS.race.diffReview,
      raceReport: typeof s.race?.raceReport === 'boolean' ? s.race.raceReport : DEFAULTS.race.raceReport,
      snapshotReplay:
        typeof s.race?.snapshotReplay === 'boolean' ? s.race.snapshotReplay : DEFAULTS.race.snapshotReplay,
      diffArena: typeof s.race?.diffArena === 'boolean' ? s.race.diffArena : DEFAULTS.race.diffArena,
      roleLibrary: typeof s.race?.roleLibrary === 'boolean' ? s.race.roleLibrary : DEFAULTS.race.roleLibrary,
      resumeTimeline: typeof s.race?.resumeTimeline === 'boolean' ? s.race.resumeTimeline : DEFAULTS.race.resumeTimeline,
      roles: { ...DEFAULTS.race.roles, ...raceRoles },
    },
    quickOpen: typeof s.quickOpen === 'boolean' ? s.quickOpen : DEFAULTS.quickOpen,
    quickOpenIndexLimit:
      typeof s.quickOpenIndexLimit === 'number' && Number.isFinite(s.quickOpenIndexLimit)
        ? Math.max(50, Math.round(s.quickOpenIndexLimit))
        : DEFAULTS.quickOpenIndexLimit,
    aiVault: typeof s.aiVault === 'boolean' ? s.aiVault : DEFAULTS.aiVault,
    budgetGuard: typeof s.budgetGuard === 'boolean' ? s.budgetGuard : DEFAULTS.budgetGuard,
    cliEnabled: typeof s.cliEnabled === 'boolean' ? s.cliEnabled : DEFAULTS.cliEnabled,
    externalTriggers: typeof s.externalTriggers === 'boolean' ? s.externalTriggers : DEFAULTS.externalTriggers,
    notifyCenter: typeof s.notifyCenter === 'boolean' ? s.notifyCenter : DEFAULTS.notifyCenter,
    agentStatus: typeof s.agentStatus === 'boolean' ? s.agentStatus : DEFAULTS.agentStatus,
    onboardingCompleted:
      typeof s.onboardingCompleted === 'boolean' ? s.onboardingCompleted : DEFAULTS.onboardingCompleted,
    logRetentionDays: retentionDays(s.logRetentionDays, DEFAULTS.logRetentionDays),
    codeCollapseThreshold:
      typeof s.codeCollapseThreshold === 'number' && Number.isFinite(s.codeCollapseThreshold)
        ? Math.max(0, Math.min(200, Math.round(s.codeCollapseThreshold)))
        : DEFAULTS.codeCollapseThreshold,
    htmlPreviewEnabled:
      typeof s.htmlPreviewEnabled === 'boolean' ? s.htmlPreviewEnabled : DEFAULTS.htmlPreviewEnabled,
    htmlPreviewExternalResources:
      typeof s.htmlPreviewExternalResources === 'boolean'
        ? s.htmlPreviewExternalResources
        : DEFAULTS.htmlPreviewExternalResources,
    panelDefaultWidth:
      typeof s.panelDefaultWidth === 'number' && Number.isFinite(s.panelDefaultWidth)
        ? Math.max(200, Math.min(1140, Math.round(s.panelDefaultWidth)))
        : DEFAULTS.panelDefaultWidth,
    ...(s.composerLayout !== undefined ? { composerLayout: sanitizeComposerLayout(s.composerLayout) } : {}),
    treeMiniWidth:
      typeof s.treeMiniWidth === 'number' && Number.isFinite(s.treeMiniWidth)
        ? Math.max(180, Math.min(320, Math.round(s.treeMiniWidth)))
        : DEFAULTS.treeMiniWidth,
    windowBounds: sanitizeWindowBounds(s.windowBounds),
    zoomFactor: sanitizeZoomFactor(s.zoomFactor),
    chatContentWidth: sanitizeChatContentWidth(s.chatContentWidth),
    remote: sanitizeRemoteSettings(s.remote),
    openAtLogin: typeof s.openAtLogin === 'boolean' ? s.openAtLogin : undefined,
    engineDefaults: sanitizeEngineDefaults(s.engineDefaults, ENGINE_IDS),
    ...(verboseTranscript ? { verboseTranscript } : {}),
    ...(mobileVerboseTranscript ? { mobileVerboseTranscript } : {}),
    stt: s.stt ? sanitizeSTTSettings(s.stt) : DEFAULTS.stt,
      ...(sanitizeKimiSubagentModel(s.kimiSubagentModel) ? { kimiSubagentModel: sanitizeKimiSubagentModel(s.kimiSubagentModel) } : {}),

  };
}

/** 远程控制身份（hostId / hostSecret / 设备台账）——独立落盘 remote-identity.json。
 *  2026-09-15 磁盘写满事故教训：身份与高频重写的偏好设置共用 settings.json，
 *  文件被 ENOSPC 截断后身份连带丢失（hostId/secret 重置 + 设备台账清空），全端失联。
 *  分离后偏好文件损坏不再连坐身份；get()/set() 对外接口不变——读取时合并、
 *  写入时拆分，settings.json 落盘投影恒剥离身份字段。 */
interface RemoteIdentity {
  hostId: string;
  hostSecretEncrypted: string;
  devices: RemoteDeviceRecord[];
}

const EMPTY_IDENTITY: RemoteIdentity = { hostId: '', hostSecretEncrypted: '', devices: [] };

function sameDevices(a: RemoteDeviceRecord[], b: RemoteDeviceRecord[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((d, i) => {
    const e = b[i]!;
    return (
      d.deviceId === e.deviceId &&
      d.deviceName === e.deviceName &&
      d.tokenHash === e.tokenHash &&
      d.pairedAt === e.pairedAt &&
      d.lastSeenAt === e.lastSeenAt
    );
  });
}

/** 把补丁里以引擎 id 为键/字段的退役值 `omp-rpc` 就地归一为 `omp`（幂等）。
 *
 *  `set()` **不跑 migrate**（旧版移动端 / 手编 IPC 载荷会直接写进来），而下游的
 *  `mergeEngineDefaultsPatch` / `sanitizeSubagentRoles` / `sanitizeDocumentAttachments`
 *  一律按 `ENGINE_IDS` 白名单丢弃未知引擎 ——
 *  不在这里归一就是**静默落空**（用户改了设置却没生效，两端都不报错）。
 *  合并口径与 `migrate` 一致：当前引擎已有的显式值优先。 */
function normalizeLegacyEngineIdsInPatch(patch: SettingsWritePatch): SettingsWritePatch {
  const legacy = LEGACY_ENGINE_ID_OMP_RPC;
  const out: SettingsWritePatch = { ...patch };
  const raw = out as Record<string, unknown>;

  // 隐藏模型整表（旧 JSON 键名是驼峰形态，不是引擎 id）
  const legacyHidden = raw[LEGACY_OMP_RPC_HIDDEN_MODELS_KEY];
  if (Array.isArray(legacyHidden)) {
    const legacyList = legacyHidden.filter((x): x is string => typeof x === 'string');
    const cur = Array.isArray(raw.ompHiddenModels) ? raw.ompHiddenModels : [];
    raw.ompHiddenModels = [...new Set([...cur, ...legacyList])];
    delete raw[LEGACY_OMP_RPC_HIDDEN_MODELS_KEY];
  }

  // engineDefaults：整键改名（先浅拷容器，绝不改写调用方传入的 patch 对象）
  if (out.engineDefaults && typeof out.engineDefaults === 'object') {
    const rec = { ...(out.engineDefaults as Record<string, unknown>) };
    const legacyEntry = rec[legacy];
    if (legacyEntry && typeof legacyEntry === 'object' && !Array.isArray(legacyEntry)) {
      const cur = rec.omp;
      // 两键同存时以退役 id（`omp-rpc`，较新世代）为准。
      rec.omp = {
        ...(cur && typeof cur === 'object' ? (cur as Record<string, unknown>) : {}),
        ...(legacyEntry as Record<string, unknown>),
      };
      delete rec[legacy];
      out.engineDefaults = rec as AppSettings['engineDefaults'];
    }
  }

  // subagentRoles：整键改名（两键同存时以退役 id 的较新表为准）
  if (out.subagentRoles && typeof out.subagentRoles === 'object') {
    const rec = { ...(out.subagentRoles as unknown as Record<string, unknown>) };
    if (Array.isArray(rec[legacy])) {
      rec.omp = rec[legacy];
      delete rec[legacy];
      out.subagentRoles = rec as AppSettings['subagentRoles'];
    }
  }

  // documentAttachments.overrides / race.roles：容器里的 engine 字段
  if (out.documentAttachments && Array.isArray(out.documentAttachments.overrides)) {
    let touched = false;
    const overrides = out.documentAttachments.overrides.map((o) => {
      if ((o.engine as string) === legacy) {
        touched = true;
        return { ...o, engine: coerceEngineId(o.engine as string) };
      }
      return o;
    });
    if (touched) out.documentAttachments = { ...out.documentAttachments, overrides };
  }
  if (out.race && (out.race.roles || out.race.auditRolePresets)) {
    const nextRace: AppSettings['race'] = { ...out.race };
    let touched = false;
    if (nextRace.roles && typeof nextRace.roles === 'object') {
      const roles: Record<string, RaceRoleDefaultSetting> = {};
      for (const [role, cfg] of Object.entries(nextRace.roles)) {
        if (cfg && (cfg.engine as string) === legacy) {
          roles[role] = { ...cfg, engine: 'omp' };
          touched = true;
        } else {
          roles[role] = cfg;
        }
      }
      if (touched) nextRace.roles = roles;
    }
    if (Array.isArray(nextRace.auditRolePresets)) {
      let presetTouched = false;
      const presets = nextRace.auditRolePresets.map((p) => {
        if (p && typeof p === 'object' && (p.defaultEngine as string | undefined) === legacy) {
          presetTouched = true;
          return { ...p, defaultEngine: 'omp' as const };
        }
        return p;
      });
      if (presetTouched) {
        nextRace.auditRolePresets = presets;
        touched = true;
      }
    }
    if (touched) out.race = nextRace as AppSettings['race'];
  }
  return out;
}

export class SettingsStore {
  private cached: AppSettings | undefined;
  private identity: RemoteIdentity | undefined;
  private settingsCorrupt = false;
  private identityCorrupt = false;
  private readonly changeListeners = new Set<(next: AppSettings, before: AppSettings) => void>();

  constructor(private readonly dir = app.getPath('userData')) {}

  /** 订阅 settings 持久化变更（仅真实变化时同步触发）。 */
  onChanged(listener: (next: AppSettings, before: AppSettings) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private get file(): string {
    return join(this.dir, 'settings.json');
  }

  private get identityFile(): string {
    return join(this.dir, 'remote-identity.json');
  }

  /** 启动自检：设置/身份文件是否因损坏回退（index.ts 据此对用户告警，不再静默）。 */
  corruptLoadInfo(): { settings: boolean; identity: boolean } {
    this.get(); // 强制完成惰性加载（含身份文件）
    return { settings: this.settingsCorrupt, identity: this.identityCorrupt };
  }

  /** 身份文件惰性加载；解析失败留证后按「无身份」处理（远程需重新配置/配对）。 */
  private loadIdentity(): RemoteIdentity {
    if (this.identity) return this.identity;
    let id = EMPTY_IDENTITY;
    if (existsSync(this.identityFile)) {
      try {
        const raw = readFileSync(this.identityFile, 'utf8').replace(/^\uFEFF/, '');
        const r = sanitizeRemoteSettings(JSON.parse(raw));
        if (r) id = { hostId: r.hostId, hostSecretEncrypted: r.hostSecretEncrypted, devices: r.devices };
      } catch (err) {
        this.identityCorrupt = true;
        const kept = retainCorruptCopy(this.identityFile);
        log.error('settings', 'failed to read remote-identity.json, identity unavailable', { file: this.identityFile, kept }, err);
      }
    }
    this.identity = id;
    return id;
  }

  private persistIdentity(): void {
    if (!this.identity) return;
    mkdirSync(this.dir, { recursive: true });
    try {
      writeJsonAtomicSync(this.identityFile, this.identity);
    } catch (err) {
      reportPersistError('settings', this.identityFile, err);
    }
  }

  get(): AppSettings {
    if (this.cached) return this.cached;
    let settings = { ...DEFAULTS };
    let diskRemoteHadIdentity = false;
    /** 磁盘上是否仍有旧 vision 配置块（含明文 apiKey）：首次读取时顺手剔除并落盘
     *  （见下方一次性 persist）。 */
    let diskHadVisionKey = false;
    if (existsSync(this.file)) {
      try {
        // BOM 容忍：外部工具（如 PowerShell）重写过的文件可能带 UTF-8 BOM。
        const raw = readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        // 判据必须在 migrate() **之前**取：migrate 是白名单重建，产物里永远没有退役键。
        const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(parsed, k);
        // 视觉子系统已删除：旧 vision 配置块（含明文 apiKey）首次读取时剔除并落盘。
        // 其他退役功能的旧键由 migrate/sanitize 白名单自然丢弃，不做额外探测。
        const hadRetired = has('vision');
        settings = migrate(parsed);
        // 只有 migrate 成功才认账：损坏文件（catch 分支）绝不写盘覆盖原件。
        diskHadVisionKey = hadRetired;
      } catch (err) {
        // 损坏留证：被截断的 JSON 往往大部分内容还在，留证才能事后人工捞回配置。
        this.settingsCorrupt = true;
        const kept = retainCorruptCopy(this.file);
        log.error('settings', 'failed to read settings.json, using defaults', { file: this.file, kept }, err);
      }
    }
    // 身份迁移（一次性）：旧版身份字段在 settings.json 内 → 挪到 remote-identity.json
    // 权威源；随后的 persist 落盘投影自动把 settings.json 里的身份字段剥离。
    const diskRemote = settings.remote;
    if (diskRemote && (diskRemote.hostId || diskRemote.hostSecretEncrypted || diskRemote.devices.length)) {
      diskRemoteHadIdentity = true;
      const cur = this.loadIdentity();
      if (!cur.hostId && !cur.hostSecretEncrypted && cur.devices.length === 0) {
        this.identity = { hostId: diskRemote.hostId, hostSecretEncrypted: diskRemote.hostSecretEncrypted, devices: diskRemote.devices };
        this.persistIdentity();
      }
    }
    const identity = this.loadIdentity();
    const hasIdentity = !!(identity.hostId || identity.hostSecretEncrypted || identity.devices.length);
    if (settings.remote || hasIdentity) {
      const base = settings.remote ?? sanitizeRemoteSettings({})!;
      settings = {
        ...settings,
        remote: { ...base, hostId: identity.hostId, hostSecretEncrypted: identity.hostSecretEncrypted, devices: identity.devices },
      };
    }
    this.cached = settings;
    // 一次性清理（与身份迁移合并为**一次**写盘）：退役功能键已不在 sanitize 产物里，
    // persist 后磁盘上的旧 vision（含明文 apiKey）随之消失；不是 schema 迁移，故不产生 .bak。
    if (diskRemoteHadIdentity || diskHadVisionKey) this.persist(settings);
    return settings;
  }

  set(patch: SettingsWritePatch): AppSettings {
    if (harnessEnabled() && patch.browserUse?.mode === 'everyday') {
      throw new Error('everyday Chrome mode is forbidden in Harness mode');
    }
    const before = this.get();
    // 退役引擎 id 归一必须**先于**任何 merge/sanitize：后者按 ENGINE_IDS 白名单
    // 丢弃未知引擎，归一晚了就是静默落空（见该函数的注释）。
    patch = normalizeLegacyEngineIdsInPatch(patch);
    // 注册表字段走与 migrate 同一套逐条校验（set 通道同样可能收到非法条目）。
    // 剥离退役 motionPack，避免旧端/历史载荷透传重新落盘；composerLayout 走下方增量合并。
    const {
      composerLayout: _composerPatch,
      motionPack: _retiredMotionPack,
      ...plainPatch
    } = patch as SettingsWritePatch & { motionPack?: unknown };
    const clean: Partial<AppSettings> = { ...plainPatch };
    if (patch.mcpServers !== undefined) clean.mcpServers = sanitizeMcpServers(patch.mcpServers, DEFAULTS.mcpServers);
    if (patch.claudeSkillProposals !== undefined) {
      // IPC 载荷是信任边界：非布尔一律回退 false（与 migrate 同口径）。
      clean.claudeSkillProposals = typeof patch.claudeSkillProposals === 'boolean' ? patch.claudeSkillProposals : false;
    }
    if (patch.engineUpdateRegistry !== undefined) {
      clean.engineUpdateRegistry = sanitizeEngineUpdateRegistry(patch.engineUpdateRegistry);
    }
    if (patch.engineWireRuntime !== undefined) {
      // IPC 载荷是信任边界：非布尔一律回退 false（与 migrate 同口径）。
      clean.engineWireRuntime =
        typeof patch.engineWireRuntime === 'boolean' ? patch.engineWireRuntime : false;
    }
    if (patch.flightRecorder !== undefined) {
      clean.flightRecorder = typeof patch.flightRecorder === 'boolean' ? patch.flightRecorder : undefined;
    }
    const hasChatContentWidth = Object.prototype.hasOwnProperty.call(patch, 'chatContentWidth');
    if (hasChatContentWidth) {
      const sanitizedWidth = sanitizeChatContentWidth(patch.chatContentWidth);
      if (sanitizedWidth !== undefined) clean.chatContentWidth = sanitizedWidth;
      else delete clean.chatContentWidth;
    }
    if (patch.skills !== undefined) clean.skills = sanitizeSkills(patch.skills, DEFAULTS.skills);
      if (patch.subagentRoles !== undefined) {
        // 逐引擎合并（先合并再 sanitize：sanitize 会丢空数组键，之后就分不清
        // 「清空该引擎」与「未提供」）—— 跨端只提交自己改的引擎，整字段覆盖会
        // 洗掉其它引擎的角色表（同 engineDefaults 的教训）。
        clean.subagentRoles = sanitizeSubagentRoles(
          mergeSubagentRolesPatch(this.get().subagentRoles, patch.subagentRoles),
          ENGINE_IDS,
        );
      }
      if (patch.kimiSubagentModel !== undefined) clean.kimiSubagentModel = sanitizeKimiSubagentModel(patch.kimiSubagentModel);
      // 引擎内置代理开关：整体覆盖（用户取消勾选即从集合里移除；空数组 = 清空 → undefined）。
      if (patch.builtinAgentSwitches !== undefined) {
        clean.builtinAgentSwitches = sanitizeBuiltinAgentSwitches(patch.builtinAgentSwitches);
      }
      if (patch.builtinAgentTakeovers !== undefined) {
        clean.builtinAgentTakeovers = sanitizeBuiltinAgentTakeovers(patch.builtinAgentTakeovers);
      }

    if (patch.userPricing !== undefined) clean.userPricing = sanitizeUserPricing(patch.userPricing);
    if (patch.pricingExcluded !== undefined) clean.pricingExcluded = sanitizePricingExcluded(patch.pricingExcluded);
    if (patch.displayCurrency !== undefined) clean.displayCurrency = patch.displayCurrency === 'cny' ? 'cny' : 'usd';
    if (patch.cnyRate !== undefined && Number.isFinite(patch.cnyRate) && patch.cnyRate > 0) clean.cnyRate = patch.cnyRate;
    if (patch.usageGrouping !== undefined) clean.usageGrouping = sanitizeUsageGrouping(patch.usageGrouping);
    if (patch.documentAttachments !== undefined) clean.documentAttachments = sanitizeDocumentAttachments(patch.documentAttachments, ENGINE_IDS, DEFAULTS.documentAttachments);
    if (patch.browser !== undefined) clean.browser = sanitizeBrowserSettings(patch.browser, DEFAULTS.browser);
    if (patch.browserUse !== undefined) {
      if (patch.browserUse.automationLevel === 'all' && before.browserUse.automationLevel !== 'all') {
        throw new Error('browserUse.automationLevel="all" requires main-process confirmation');
      }
      clean.browserUse = sanitizeBrowserUseSettings({ ...this.get().browserUse, ...patch.browserUse }, {}, DEFAULTS.browserUse);
    }
    if (patch.remote !== undefined) clean.remote = sanitizeRemoteSettings(patch.remote);
    if (patch.errorRetry !== undefined) clean.errorRetry = sanitizeErrorRetry({ ...this.get().errorRetry, ...patch.errorRetry }, DEFAULTS.errorRetry);
    if (patch.antigravityWarmup !== undefined) clean.antigravityWarmup = mergeAntigravityWarmupPatch(this.get().antigravityWarmup, patch.antigravityWarmup);
    if (patch.shadowGit !== undefined) clean.shadowGit = sanitizeShadowGitSettings({ ...this.get().shadowGit, ...patch.shadowGit }, DEFAULTS.shadowGit);
    if (patch.xagent !== undefined) clean.xagent = sanitizeXAgentSettings({ ...this.get().xagent, ...patch.xagent });
    if (patch.sessionLink !== undefined) {
      clean.sessionLink = sanitizeSessionLinkSettings({ ...this.get().sessionLink, ...patch.sessionLink });
    }
    // 硬件告警阈值：与 migrate 共用同一消毒（set 通道同样可能收到越界/非法值）；
    // 非法输入保留用户原值（传 current 作 fallback），不静默重置为默认。
    if (patch.deviceMonitor !== undefined) {
      const cur = this.get().deviceMonitor;
      clean.deviceMonitor = sanitizeDeviceThresholds({ ...cur, ...patch.deviceMonitor }, cur);
    }
    // 写入路径必须传 current：用户清空某字段（如全选删除 projectId 准备重输）时
    // patch 带空字段，无兜底会把整套 Vertex 凭据连同私钥/腾讯云 SecretKey 静默删掉。
    if (patch.stt !== undefined) clean.stt = sanitizeSTTSettings(
      { ...(this.get().stt ?? defaultSTTSettings()), ...patch.stt },
      this.get().stt?.vertex,
      this.get().stt?.tencentAsr,
    );
    // 详细过程（CLI 风格）：IPC/RPC 载荷同是信任边界，与 migrate 共用同一份消毒。
    // 全部非法时**删键**（不写空对象）：空表会让「全部引擎显式关」与「未配置」不可分辨。
    if (patch.verboseTranscript !== undefined) {
      const next = sanitizeVerboseTranscriptMap(patch.verboseTranscript);
      if (next) clean.verboseTranscript = next;
      else delete clean.verboseTranscript;
    }
    if (patch.mobileVerboseTranscript !== undefined) {
      const next = sanitizeVerboseTranscriptMap(patch.mobileVerboseTranscript);
      if (next) clean.mobileVerboseTranscript = next;
      else delete clean.mobileVerboseTranscript;
    }
    // engineDefaults 是「每引擎一条」映射：按引擎维度合并（未提供的引擎保留原值，
    //  '' / null / 纯空白 = 清除该字段），避免部分表写入洗掉其它引擎的默认值。
    if (patch.engineDefaults !== undefined) {
      clean.engineDefaults = mergeEngineDefaultsPatch(this.get().engineDefaults, patch.engineDefaults);
    }
    // Composer 位置偏好按设备/引擎/动作增量合并：整字段覆盖会洗掉另一端改的其它引擎。
    if (patch.composerLayout !== undefined) {
      clean.composerLayout = mergeComposerLayout(this.get().composerLayout, patch.composerLayout);
    }
    // 赛马设置统一走 mergeRaceSettingsPatch（覆盖桌面布尔位、角色默认与审计角色预设/删除命令）。
    if (patch.race !== undefined) {
      const mergedRace = mergeRaceSettingsPatch(before.race, patch.race);
      if (mergedRace) {
        clean.race = mergedRace;
      } else {
        log.warn('settings', 'invalid race settings patch ignored');
        clean.race = before.race;
      }
    }
    // 身份字段拆分写 remote-identity.json（settings.json 落盘投影由 persist 剥离）。
    if (clean.remote) {
      const { hostId, hostSecretEncrypted, devices } = clean.remote;
      const prevId = this.loadIdentity();
      if (!hostId && !hostSecretEncrypted && devices.length === 0) {
        // 空身份 = 补丁不携带身份（或 sanitize 剥掉了非法身份）：回填当前身份，
        // 绝不把空身份当「清空身份」落盘——防部分 remote 补丁误抹配对台账。
        clean.remote = { ...clean.remote, ...prevId };
      } else if (hostId !== prevId.hostId || hostSecretEncrypted !== prevId.hostSecretEncrypted || !sameDevices(devices, prevId.devices)) {
        this.identity = { hostId, hostSecretEncrypted, devices };
        this.persistIdentity();
      }
    }
    const next = { ...before, ...clean };
    if (hasChatContentWidth && clean.chatContentWidth === undefined) {
      delete next.chatContentWidth;
    }
    this.persist(next);
    this.cached = next;
    if (this.changeListeners.size > 0 && JSON.stringify(before) !== JSON.stringify(next)) {
      for (const listener of [...this.changeListeners]) {
        try {
          listener(next, before);
        } catch (err) {
          log.warn('settings', 'settings onChanged listener failed', undefined, err);
        }
      }
    }
    return next;
  }

  /** 经主进程原生确认弹窗通过后，将 browserUse.automationLevel 提升为 'all'（绕开通用 set 升权禁令）。 */
  confirmBrowserAutomationAll(): AppSettings {
    const before = this.get();
    if (before.browserUse.automationLevel === 'all') return before;
    const next: AppSettings = {
      ...before,
      browserUse: sanitizeBrowserUseSettings(
        { ...before.browserUse, automationLevel: 'all' },
        {},
        DEFAULTS.browserUse,
      ),
    };
    this.persist(next);
    this.cached = next;
    if (this.changeListeners.size > 0) {
      for (const listener of [...this.changeListeners]) {
        try {
          listener(next, before);
        } catch (err) {
          log.warn('settings', 'settings onChanged listener failed', undefined, err);
        }
      }
    }
    return next;
  }

  /** 注册表非法条目丢弃计数（设置页 UI 计数提示用）。 */
  registryDropped(): { mcp: number; skills: number; subagentRoles: number } {
    return registryDroppedCount();
  }

  private persist(settings: AppSettings): void {
    mkdirSync(this.dir, { recursive: true });
    // 落盘投影剥离身份字段（权威源在 remote-identity.json）；内存快照不受影响。
    // schemaVersion 必须随每次落盘写回：AppSettings 内存对象没有该字段，若这里
    // 不补，启动迁移写下的版本标记会被第一次 set() 抹掉 → 下次启动又被当 v0 重迁。
    const disk: AppSettings & { schemaVersion: number } = settings.remote
      ? { ...settings, schemaVersion: SCHEMA_VERSION, remote: { ...settings.remote, hostId: '', hostSecretEncrypted: '', devices: [] as RemoteDeviceRecord[] } }
      : { ...settings, schemaVersion: SCHEMA_VERSION };
    try {
      writeJsonAtomicSync(this.file, disk);
    } catch (err) {
      // 不再向上抛：内存态已更新、磁盘保留旧值（原子写不会留半截文件）；
      // ENOSPC 等失败由 reportPersistError 一等告警，用户可见。
      reportPersistError('settings', this.file, err);
    }
  }
}
