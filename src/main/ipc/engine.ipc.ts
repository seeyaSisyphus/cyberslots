/**
 * Engine config/CLI update, catalog, Antigravity account pool, usage, pricing & quota IPC domain registration.
 */

import { BrowserWindow, app, dialog } from 'electron';
import { join } from 'node:path';
import { antigravityAccountPoolSupported, isAntigravityAccountSlot, type AntigravityAccountSlotId } from '@shared/antigravity';
import type { AdminCustomAcpProfileInput, CustomAcpGroupAnchor } from '@shared/customAcp';
import { BUILT_IN_ENGINE_IDS } from '@shared/engines';
import { bootstrapCliIdentityOf } from '@shared/bootstrapDisplay';
import { IPC } from '@shared/ipc';
import type { EngineConfigsSnapshot, EngineId, TurnUsageCostRequest, UsageStatsQuery } from '@shared/types';
import { customAcpProfileStore } from '../config/customAcpProfileStore';
import { readCodexConfigAsync, readEngineConfigs } from '../config/engineConfigs';
import {
  engineConfigProbeKey,
  engineProbeStore,
  type EngineProbeOpts,
  type EngineProbeTier,
} from '../config/engineProbeStore';
import { codexProviderCatalogsWithActiveProfile, discoverCodexProviderCatalog } from '../config/codexProviders';
import { getBootstrapDisplayStore } from '../engine/bootstrapDisplayStore';
import { invalidateFailedCliVersionProbes } from '../engine/cliVersionProbe';
import { emitMetadataInvalidated } from '../engine/metadataInvalidation';
import { compatAudit } from '../engine/compatAudit';
import { invalidateAntigravityCliPresence, invalidateEngineSettingsCatalog } from '../engine/engineCatalogFacade';
import { projectMetaForBroadcast } from '../engine/session/sessionTypes';
import { engineCliReadingFromSnapshot, engineCliReadingsFromSnapshot } from '../engine/engineCliReadings';
import {
  cancelEngineCliUpdate,
  computeAllEngineCliPlans,
  engineCliUpdateProgressSnapshot,
  engineCliUpdateQueued,
  engineCliUpdateQueuedRollingBack,
  engineCliUpdateRollingBack,
  engineCliUpdateRunning,
  engineCliUpdateTerminals,
  flushQueuedEngineCliUpdate,
  runEngineCliRollback,
  runEngineCliUpdate,
  setEngineCliUpdateOutcomeListener,
  setEngineCliUpdateProgressListener,
} from '../engine/engineCliUpdate';
import {
  discoverPluginCustomAcp,
  fetchPluginCatalogSnapshot,
  getPluginWarmupService,
  openPluginAccountPool,
  probePluginCustomAcp,
  probePluginSkillProposals,
} from '../engine/plugins';
import { clearUpgradeMarker, readUpgradeMarker, reconcileUpgradeMarker } from '../engine/upgradeMarker';
import { harnessEnabled, harnessOffline } from '../devHarness/isolationPolicy';
import { log } from '../log/logger';
import { waitForDarwinLoginShellEnv } from '../platform/loginShellPath';
import { registerManagedInterval } from '../system/managedRuntime';
import { holidayCalendar, holidayCalendarStatus, refreshHolidayCalendar } from '../usage/holidayCalendar';
import { queryOmpQuota } from '../usage/ompQuota';
import { effectivePricingTable, pricingRefreshStatus, refreshModelPricing, setHolidayCalendar } from '../usage/pricing';
import { getProviderQuotas } from '../usage/providerQuota';
import { handleIpc as handle, summarizeIpcArgs } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

/** engineConfigsGet 的短 TTL（10s）策略常量；存储本体归 `engineProbeStore`。 */
const ENGINE_CONFIGS_CACHE_TTL = 10_000;

/**
 * 作废 engineConfigs 分槽快照缓存 —— 传入 `engines` 时仅作废指定引擎槽位，否则作废全部 16 个分槽并推进全局世代。
 */
export function invalidateEngineConfigsSnapshot(engines?: readonly EngineId[]): void {
  if (engines && engines.length > 0) {
    for (const engine of engines) engineProbeStore.invalidateEngine(engine);
    return;
  }
  engineProbeStore.invalidate();
}

function engineConfigProbeOpts(s: ReturnType<IpcRegisterContext['settings']['get']>): EngineProbeOpts {
  return {
    claudeCliPath: s.claudeCliPath ?? '',
    dshCliPath: s.dshCliPath,
    dshSourceDir: s.dshSourceDir,
    piCliPath: s.piCliPath,
    antigravityCliPath: s.antigravityCliPath,
  };
}

function entryHasUnknownProbe(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const rec = entry as { probeState?: string; authProbeState?: string; catalogProbeState?: string };
  return rec.probeState === 'unknown' || rec.authProbeState === 'unknown' || rec.catalogProbeState === 'unknown';
}

function persistBootstrapDisplayEntry(
  engine: EngineId,
  opts: { claudeCliPath?: string; dshCliPath?: string; piCliPath?: string; antigravityCliPath?: string },
  labels: Record<string, string>,
  slot?: string,
  preserveExistingLabels = false,
): void {
  const store = getBootstrapDisplayStore();
  if (!store || Object.keys(labels).length === 0) return;
  const now = Date.now();
  void store
    .setEntry({
      engine,
      cliIdentity: bootstrapCliIdentityOf(engine, opts),
      ...(slot ? { slot } : {}),
      // 使用跨进程单调时间戳作 revision，避免重启后归零的进程内计数器永久阻塞更新。
      revision: now,
      updatedAt: now,
      labels,
    }, { preserveExistingLabels })
    .catch(() => undefined);
}

function persistBootstrapDisplayFromSnapshot(
  snap: EngineConfigsSnapshot,
  opts: { claudeCliPath?: string; dshCliPath?: string; piCliPath?: string; antigravityCliPath?: string },
  onlyEngines?: ReadonlySet<EngineId>,
): void {
  const store = getBootstrapDisplayStore();
  if (!store) return;
  const allow = (engine: EngineId): boolean => !onlyEngines || onlyEngines.has(engine);
  const isConfirmedUninstalled = (entry: { installed?: boolean; probeState?: string } | undefined): boolean =>
    entry?.installed === false && entry.probeState !== 'unknown';
  const clearIfConfirmedUninstalled = (engine: EngineId, entry: { installed?: boolean; probeState?: string } | undefined): void => {
    if (allow(engine) && isConfirmedUninstalled(entry)) {
      void store.clearEngine(engine).catch(() => undefined);
    }
  };
  clearIfConfirmedUninstalled('codex', snap.codex);
  clearIfConfirmedUninstalled('claude', snap.claude);
  clearIfConfirmedUninstalled('pi', snap.pi);
  clearIfConfirmedUninstalled('opencode', snap.opencode);
  clearIfConfirmedUninstalled('omp', snap.omp);
  clearIfConfirmedUninstalled('dsh', snap.dsh);
  clearIfConfirmedUninstalled('antigravity', snap.antigravity);
  if (allow('kimi') && snap.kimi.exists === false && snap.kimi.kap?.installed === false && snap.kimi.probeState !== 'unknown') {
    void store.clearEngine('kimi').catch(() => undefined);
  }

  if (allow('codex') && !isConfirmedUninstalled(snap.codex)) {
    const codexLabels: Record<string, string> = {};
    for (const m of snap.codex.catalogModels ?? []) {
      if (m.slug && m.displayName) codexLabels[m.slug] = m.displayName;
    }
    persistBootstrapDisplayEntry('codex', opts, codexLabels);
  }

  if (allow('claude') && !isConfirmedUninstalled(snap.claude) && snap.claude.modelLabels) {
    persistBootstrapDisplayEntry('claude', opts, snap.claude.modelLabels);
  }
  if (allow('kimi')) {
    const kimiLabels: Record<string, string> = {};
    for (const p of snap.kimi.providers ?? []) {
      for (const m of p.models) {
        if (m.alias && m.model && m.alias !== m.model) kimiLabels[m.alias] = m.model;
      }
    }
    persistBootstrapDisplayEntry('kimi', opts, kimiLabels, undefined, true);
  }

  if (allow('pi') && !isConfirmedUninstalled(snap.pi)) {
    const piLabels: Record<string, string> = {};
    for (const m of snap.pi.models ?? []) {
      if (m.slug && m.displayName) piLabels[m.slug] = m.displayName;
    }
    persistBootstrapDisplayEntry('pi', opts, piLabels);
  }
}

function withLiveCustomAcpOverlay(snap: EngineConfigsSnapshot): EngineConfigsSnapshot {
  return { ...snap, acp: customAcpProfileStore.getAggregateSnapshot() };
}

function summarizeCustomAcpUpsertArgs(args: unknown[]): unknown {
  const input = args[0] && typeof args[0] === 'object' ? (args[0] as Record<string, unknown>) : undefined;
  if (!input) return [];
  const envPatch = input.envPatch && typeof input.envPatch === 'object' ? (input.envPatch as Record<string, unknown>) : undefined;
  const setKeys = envPatch?.set && typeof envPatch.set === 'object' ? Object.keys(envPatch.set as Record<string, unknown>) : [];
  const removeKeys = Array.isArray(envPatch?.remove) ? envPatch.remove.length : 0;
  return [
    {
      id: typeof input.id === 'string' ? input.id : undefined,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : undefined,
      argsCount: Array.isArray(input.args) ? input.args.length : 0,
      hasNodeRuntime: typeof input.nodeRuntime === 'string' && input.nodeRuntime.trim().length > 0,
      envSetKeys: setKeys,
      envRemoveCount: removeKeys,
      hasSystemPrompt: typeof input.systemPrompt === 'string' && input.systemPrompt.trim().length > 0,
    },
  ];
}

function summarizeCustomAcpProbeArgs(args: unknown[]): unknown {
  return [
    {
      profileId: typeof args[0] === 'string' ? args[0].slice(0, 64) : undefined,
      mode: args[1] === 'session' ? 'session' : 'handshake',
    },
  ];
}

/** 快照 → 单引擎计划读数（版本 + 安装态）的映射在 `engine/engineCliReadings`。 */
function readEngineConfigsCached(
  force: boolean,
  opts: EngineProbeOpts,
  tier: EngineProbeTier = 'full',
): Promise<EngineConfigsSnapshot> {
  const configKey = engineConfigProbeKey(tier, opts);
  if (force) {
    const clearedProbes = invalidateFailedCliVersionProbes() > 0;
    const hadForceInFlight = engineProbeStore.hasInFlight(tier, configKey, BUILT_IN_ENGINE_IDS, { forceOnly: true });
    if (clearedProbes) {
      invalidateEngineConfigsSnapshot();
      invalidateEngineSettingsCatalog({ invalidateConfigSnap: true });
    } else if (!hadForceInFlight) {
      if (tier === 'full') {
        invalidateEngineSettingsCatalog({ invalidateConfigSnap: true });
      } else {
        engineProbeStore.invalidateTier(tier);
      }
    }
  }
  const now = Date.now();
  if (!force) {
    const cached = engineProbeStore.getFullSnapshot(tier, { configKey });
    if (cached && now - cached.oldestStoredAt < ENGINE_CONFIGS_CACHE_TTL) {
      return Promise.resolve(withLiveCustomAcpOverlay(cached.snap));
    }
  }
  return engineProbeStore
    .load(
      {
        tier,
        configKey,
        force,
        // 含未确认（unknown）探针结果的 full 单元不钉入 10s 缓存，允许下次读取即时自愈；fast tier 保留 unknown 缓存 10s。
        shouldCommitCell: (_id, value) => tier === 'fast' || !entryHasUnknownProbe(value),
        onSettled: ({ snap, currentEngines }) => {
          if (tier === 'full' && currentEngines.length > 0) {
            const onlyEngines =
              currentEngines.length === BUILT_IN_ENGINE_IDS.length ? undefined : new Set<EngineId>(currentEngines);
            persistBootstrapDisplayFromSnapshot(snap, opts, onlyEngines);
          }
        },
      },
      () => readEngineConfigs({ ...opts, force, tier }),
    )
    .then((res) => withLiveCustomAcpOverlay(res.snap));
}

export function registerEngineIpc({
  sessions,
  settings,
  opencodeHost,
  dshCatalog,
  onEngineCliUpdateOutcome,
  onEngineCliUpdateProgress,
}: IpcRegisterContext): void {
  // 用量统计 — 异步扫描各会话消息文件的 turn_end 统计行按时间桶聚合（冷会话零同步读盘）。
  handle(IPC.usageStats, (_e, query: UsageStatsQuery) => sessions.usageStatsAsync(query));
  // 会话顶栏累计费用：非驻留异步计价，与该会话 usageRows 同口径（fork/切引擎历史自然保留）。
  handle(IPC.sessionUsageCost, (_e, sessionId: string) => sessions.sessionUsageCostAsync(sessionId));
  // 单条回答费用：渲染层传 turn_end 快照批量计算（同费率表/归一/错峰口径）。
  handle(IPC.turnUsageCosts, (_e, sessionId: string, turns: TurnUsageCostRequest[]) => sessions.turnUsageCosts(sessionId, turns));
  // 供应商套餐余量/余额 — key 只在主进程使用，结果不含任何密钥。
  // deepseek 余额固定追加 dsh 凭据链探测（dsh 引擎默认启用，dshCredential.ts）。
  handle(IPC.providerQuota, (_e, force?: boolean) => getProviderQuotas(!!force));
  // 当前生效费率表（含来源标记）— 设置页费率管理展示。
  handle(IPC.pricingTable, () => effectivePricingTable());
  // 在线费率表现状与手动刷新：自动刷新只有「启动后台 + 7 天节流」一条路，
  // 用户看到用量页费用 `—` 时无从判断是模型上游无价还是本机缓存旧 ——
  // 故给出状态（更新时刻/在线条目/上次失败）与跳过净流的刷新入口（同节假日日历）。
  handle(IPC.pricingStatus, () => pricingRefreshStatus());
  handle(IPC.pricingRefresh, async () => {
    await refreshModelPricing(join(app.getPath('userData'), 'model-pricing.json'), { force: true });
    return pricingRefreshStatus();
  });
  // 非工作日日历（法定节假日 + 调休补班）— 「非工作日全天谷价」的判定依据。
  // 数据源是第三方开放镜像（非官方 API），拿不到时降级为只认周末；状态查询
  // 必须把降级态透出，刷新入口让用户可手动重试（新年份通知未发布时如此）。
  handle(IPC.holidayCalendarStatus, () => holidayCalendarStatus());
  handle(IPC.holidayCalendarRefresh, async () => {
    await refreshHolidayCalendar(join(app.getPath('userData'), 'holiday-cn.json'), true);
    setHolidayCalendar(holidayCalendar());
    return holidayCalendarStatus();
  });

  // CLI 配置只读快照 — key 从不跨进 renderer（只有 hasKey 标记）。
  // 短 TTL 结果缓存：选择器每次展开都会调这里；版本/auth 探测走异步 spawn，
  // 不会再因 spawnSync 卡住主进程。非显式场景复用缓存；设置页显式「刷新」传 force。
  handle(IPC.engineConfigsGet, async (_e, force?: boolean, opts?: { tier?: 'fast' | 'full' }) => {
    await waitForDarwinLoginShellEnv();
    return readEngineConfigsCached(!!force, engineConfigProbeOpts(settings.get()), opts?.tier ?? 'full');
  });
  handle(IPC.engineBootstrapDisplayGet, () => getBootstrapDisplayStore()?.loadSettled() ?? {});
  // Claude ProposeSkills 能力探针（设置页开关用；5min 缓存，force = 重新检测）。
  handle(IPC.claudeSkillProposalsProbe, (_e, force?: boolean) =>
    probePluginSkillProposals('claude', settings.get(), !!force),
  );
  // 引擎 CLI 版本检测：current 复用 engineConfigs 快照（10s TTL，选择器高频路径），
  // latest 走 engineCliUpdate 自己的 registry 缓存（10min TTL，force = 显式「检查更新」）。
  // 两条缓存的 TTL 差异是刻意的：版本读数要跟手，registry 查询是外网动作。
  handle(IPC.engineCliVersionsGet, async (_e, force?: boolean) => {
    await waitForDarwinLoginShellEnv();
    const s = settings.get();
    const snap = await readEngineConfigsCached(!!force, engineConfigProbeOpts(s));
    const versions = await computeAllEngineCliPlans(s, engineCliReadingsFromSnapshot(snap), !!force, {
      allowUncertified: true,
      historyDir: app.getPath('userData'),
    });
    return {
      versions,
      updating: engineCliUpdateRunning(),
      rollingBack: engineCliUpdateRollingBack(),
      queued: engineCliUpdateQueued(),
      queuedRollingBack: engineCliUpdateQueuedRollingBack(),
      // 设置页是「关即卸载」的覆盖层：在途进度与终态必须随快照下发，
      // 否则重进设置只剩一句「升级中」，失败原因（npm 超时等）也永远看不到。
      progress: engineCliUpdateProgressSnapshot(),
      terminals: engineCliUpdateTerminals(),
    };
  });
  // 一键升级：忙闸（在跑的引擎**入队等空闲**）+ 停引擎 + 锚定 npm 安装 + 版本校验。
  // 版本探测缓存的作废在 core 的回读校验前完成（契约 336）；这里只负责让
  // engineConfigs 的 10s 快照失效（含在途读取），否则升级结束后的首屏会读到旧值。
  const cliUpdateDeps = {
    // 升级中断标记落在 userData：只有应用被硬杀/崩溃时才会留下，下次启动据此对账。
    markerDir: app.getPath('userData'),
    gate: {
      busySessions: (e: EngineId) => sessions.engineCliUpdateBlockers(e),
      // 明细只用于日志/诊断：与计数同源（同一 SessionManager 方法产出），不会分叉。
      blockersDetail: (e: EngineId) => sessions.engineCliUpdateBlockersDetail(e),
      stopEngine: (e: EngineId) => sessions.stopEngineForCliUpdate(e),
      // 外部实例（用户自己起的 kimi web）停不掉也不该被替换：有就拒绝升级。
      externalRunning: (e: EngineId) => sessions.externalEngineRunning(e),
    },
    readCurrent: async (e: EngineId) => {
      const opts = engineConfigProbeOpts(settings.get());
      invalidateFailedCliVersionProbes();
      engineProbeStore.invalidateEngine(e);
      const configKey = engineConfigProbeKey('full', opts);
      const res = await engineProbeStore.load(
        {
          tier: 'full',
          configKey,
          engines: [e],
          force: true,
          bypassInFlight: true,
          shouldCommitCell: (_id, value) => !entryHasUnknownProbe(value),
        },
        () => readEngineConfigs({ ...opts, force: true, tier: 'full', engines: [e] }),
      );
      return engineCliReadingFromSnapshot(res.snap, e).version;
    },
  };
  const invalidateCliSnapshots = (engine?: EngineId): void => {
    emitMetadataInvalidated('cli-update-done', engine ? { engines: [engine] } : undefined);
  };
  // 引擎回到空闲 → 收口排队中的升级（与子代理账本同一批钩子：判据同为「能否停引擎进程」）。
  sessions.onEngineIdleForCliUpdate = (engine) => {
    void flushQueuedEngineCliUpdate(engine, settings.get(), cliUpdateDeps).then(() => {
      // 升级可能刚替换了包文件：让设置页下次读取拿到新版本（含作废在途读取）与新目录。
      invalidateCliSnapshots(engine);
    });
  };
  // 安全网：排队收口主要靠事件钩子（会话转 idle / 后台账本归零），但「挡住升级」
  // 的条件不止回合在跑 —— 例如会话 idle 却挂着活跃 goal（canSuspendAdapter 明拒），
  // 其结束路径未必发 session.status 事件。低频兜底扫描保证排队项最终一定收敛，
  // 不会因为某条结束路径没发事件而永久挂着（用户以为排了队、实际永远不执行）。
  // flush 内部会复查忙闸，仍忙则原样保留，故这里无脑调用是幂等且廉价的。
  registerManagedInterval('cli-update-queue-sweep', 30_000, () => {
    for (const engine of engineCliUpdateQueued()) {
      void flushQueuedEngineCliUpdate(engine, settings.get(), cliUpdateDeps).then(() => {
        invalidateCliSnapshots(engine);
      });
    }
  });
  // 升级状态告知：用户点下按钮后可能已离开设置页，结果必须主动推。
  // 推送出口由 index.ts 注入（mainWindow 归它持有）—— 这里只负责先让快照失效。
  // 版本探测缓存的作废在 core 里（成功：回读校验前；失败：finally），此处不重复清。
  setEngineCliUpdateOutcomeListener((outcome) => {
    invalidateCliSnapshots(outcome.engine);
    onEngineCliUpdateOutcome?.(outcome);
  });
  /**
   * 上次升级是否被硬杀/崩溃打断（POSIX 上 npm 子进程 detached，退出后仍会跑完）。
   *
   * 只做「如实对账 + 留痕」：装到目标 / 仍是起点都清标记；既不是起点也不是目标、
   * 或读不到版本时保留标记并 warn —— 这时 CLI 可能处于半替换状态，界面版本表会
   * 显示「未安装/读不到」，比假装无事发生更容易被用户发现。
   */
  const reconcileInterruptedUpgrade = async (): Promise<void> => {
    const dir = cliUpdateDeps.markerDir;
    const marker = readUpgradeMarker(dir);
    if (!marker) return;
    const engine = marker.engine as EngineId;
    let installed: string | undefined;
    try {
      installed = await cliUpdateDeps.readCurrent(engine);
    } catch {
      installed = undefined;
    }
    const verdict = reconcileUpgradeMarker({ marker, installed });
    if (verdict.kind === 'completed' || verdict.kind === 'not-applied') {
      clearUpgradeMarker(dir);
      log.info('engine.update', 'interrupted upgrade reconciled', {
        engine,
        from: marker.from,
        to: marker.to,
        installed,
        verdict: verdict.kind,
      });
      invalidateCliSnapshots(engine);
      if (antigravityAccountPoolSupported(engine)) invalidateAntigravityCliPresence();
      if (verdict.kind === 'completed') {
        onEngineCliUpdateOutcome?.({
          ok: true,
          engine,
          action: 'upgrade',
          from: marker.from,
          to: installed ?? marker.to,
        });
      }
      return;
    }
    log.warn('engine.update', 'interrupted upgrade left an unverified CLI', {
      engine,
      from: marker.from,
      to: marker.to,
      installed,
      verdict: verdict.kind,
      phase: marker.phase,
      at: marker.at,
    });
    invalidateCliSnapshots(engine);
    if (antigravityAccountPoolSupported(engine)) invalidateAntigravityCliPresence();
  };
  setTimeout(() => {
    void reconcileInterruptedUpgrade().catch(() => undefined);
  }, 3_000).unref?.();

  handle(IPC.engineCliUpdate, async (_e, engine: EngineId, options?: { allowUncertified?: boolean }) => {
    // 方案 A：日常引擎升级默认放行（弹窗内提供非阻塞兼容提示 + 运行期诊断 + 一键回退兜底），
    // 不再因上游小版本未进精确认证清单而拦截用户升级。
    const result = await runEngineCliUpdate(engine, settings.get(), cliUpdateDeps, {
      allowUncertified: options?.allowUncertified ?? true,
    });
    // 升级尝试**无论成败**都可能动过包文件：engineConfigs 的 10s 快照与设置页目录聚合缓存必须失效，
    // 否则升级结束后的首屏仍可能读到替换窗口里的「未安装 / 无法自动升级」或旧版本目录。
    engineProbeStore.invalidateEngine(engine);
    invalidateCliSnapshots(engine);
    return result;
  });
  handle(IPC.engineCliRollback, async (_e, engine: EngineId, targetVersion: string) => {
    if (!BUILT_IN_ENGINE_IDS.includes(engine as (typeof BUILT_IN_ENGINE_IDS)[number]) || typeof targetVersion !== 'string') {
      return { ok: false, engine, action: 'rollback' as const, code: 'not-upgradable' as const };
    }
    const result = await runEngineCliRollback(engine, targetVersion, settings.get(), cliUpdateDeps);
    engineProbeStore.invalidateEngine(engine);
    invalidateCliSnapshots(engine);
    return result;
  });
  // 升级进度（阶段 / 字节 / 速度 / ETA）：主进程节流后推，渲染层只做展示。
  setEngineCliUpdateProgressListener((progress) => onEngineCliUpdateProgress?.(progress));
  // 取消：排队项直接撤销；正在跑的直接中止（直连下载保留分片，更新器杀进程）。
  handle(IPC.engineCliUpdateCancel, (_e, engine: EngineId) => cancelEngineCliUpdate(engine));
  // 引擎兼容性审计快照（设置页诊断卡首次打开时拉取；增量走推送）。
  handle(IPC.compatAuditGet, () => compatAudit.snapshot());
  // opencode 模型目录 — 主进程代理 /config/providers（renderer 不直连
  // serve 端口，server 密码不出主进程）；按需启动 server。
  handle(IPC.opencodeCatalogGet, async (_e, force?: boolean) => {
    const cat = await opencodeHost.getCatalog(force);
    if (!cat.error && cat.models.length > 0) {
      const labels: Record<string, string> = {};
      for (const m of cat.models) {
        if (m.slug && m.displayName) labels[m.slug] = m.displayName;
      }
      persistBootstrapDisplayEntry('opencode', engineConfigProbeOpts(settings.get()), labels);
    }
    return cat;
  });
  handle(IPC.opencodeIntegrationsGet, (_e, refresh?: boolean) =>
    opencodeHost.getIntegrationsSnapshot?.(refresh) ?? Promise.resolve({ integrations: [] }),
  );
  // dsh 模型目录 — 主进程代理 session/modelCatalog（renderer 不直连 server 端口）；
  // 按 server 代次缓存（force = 重拉），按需启动 server。
  handle(IPC.dshCatalogGet, async (_e, force?: boolean) => {
    const cat = await dshCatalog.get(force);
    if (!cat.error && cat.models.length > 0) {
      const labels: Record<string, string> = {};
      for (const m of cat.models) {
        if (m.slug && m.displayName) labels[m.slug] = m.displayName;
      }
      persistBootstrapDisplayEntry('dsh', engineConfigProbeOpts(settings.get()), labels);
    }
    return cat;
  });
  // Kimi KAP 运行时目录：config 未声明的模型也由主进程补齐；失败交给渲染层保留重试态。
  handle(IPC.kimiCatalogGet, async (_e, force?: boolean) => {
    if (harnessEnabled() && harnessOffline()) return [];
    const models = await sessions.kimiCatalog(!!force, true, false);
    const labels: Record<string, string> = {};
    for (const m of models) {
      if (m.model && m.displayName) labels[m.model] = m.displayName;
    }
    if (Object.keys(labels).length > 0) persistBootstrapDisplayEntry('kimi', engineConfigProbeOpts(settings.get()), labels);
    return models;
  });
  // omp 模型目录 — 主进程代理 `omp models --json`，进程级缓存（force = 重拉）。
  // 注意：fast 路径（--no-extensions）只含静态模型，会丢 codebuddy 等运行时扩展。
  // 如果 renderer 端发现"已知运行时 provider 缺失"，应 force=true 重拉一次 full 路径。
  handle(IPC.ompCatalogGet, async (_e, force?: boolean) => {
    const cat = await fetchPluginCatalogSnapshot('omp', {
      settings: settings.get(),
      userDataDir: app.getPath('userData'),
      force: !!force,
    });
    if (cat && !cat.error && cat.models.length > 0) {
      const labels: Record<string, string> = {};
      for (const m of cat.models) {
        if (m.slug && m.displayName) labels[m.slug] = m.displayName;
      }
      persistBootstrapDisplayEntry('omp', engineConfigProbeOpts(settings.get()), labels);
    }
    return cat;
  });
  // Pi 模型目录 — 无活会话时由主进程起一次性只读 RPC 探针（复用 PiTransport /
  // resolvePiCli / rememberPiCatalog）。renderer 只在 Pi 消费点懒调用；force =
  // 显式刷新（绕过成功缓存与失败冷却）。
  handle(IPC.piCatalogGet, async (_e, force?: boolean) => {
    const cat = await fetchPluginCatalogSnapshot('pi', {
      settings: settings.get(),
      userDataDir: app.getPath('userData'),
      force: !!force,
    });
    if (cat && !cat.error && cat.models.length > 0) {
      const labels: Record<string, string> = {};
      for (const m of cat.models) {
        if (m.slug && m.displayName) labels[m.slug] = m.displayName;
      }
      persistBootstrapDisplayEntry('pi', engineConfigProbeOpts(settings.get()), labels);
    }
    return cat;
  });
  handle(IPC.codexProviderCatalog, async (_e, providerId: string, opts?: { force?: boolean }) => {
    await waitForDarwinLoginShellEnv();
    const snap = await readEngineConfigsCached(Boolean(opts?.force), engineConfigProbeOpts(settings.get()));
    return discoverCodexProviderCatalog(providerId, {
      home: snap.codex.home,
      version: snap.codex.version,
      force: Boolean(opts?.force),
    });
  });
  handle(IPC.codexProviderCatalogsGet, async () => codexProviderCatalogsWithActiveProfile(await readCodexConfigAsync({ skipRuntimeProbe: true })));
  const accountPool = () =>
    openPluginAccountPool('antigravity', {
      rootDir: join(app.getPath('userData'), 'antigravity'),
      cliPath: settings.get().antigravityCliPath,
    });
  const accountSlot = (slot: unknown): AntigravityAccountSlotId => {
    if (!isAntigravityAccountSlot(slot)) throw new Error('Invalid Antigravity account slot');
    return slot;
  };
  // 模型目录唯一真源：
  // - slot === undefined：跨账号池级总集（活跃槽 + 其余健康槽本地缓存并集，供 XAgent / 赛马 / 自动任务 / 设置页选型）；
  // - slot === 'active' 或显式数字槽位：仅该槽单槽目录（供对话内模型选择器使用，不混入他槽）。
  handle(IPC.antigravityCatalogGet, async (_e, force?: boolean, slot?: unknown) => {
    if (harnessEnabled() && harnessOffline()) {
      return { models: [], error: 'Antigravity account slot is disabled in offline Harness mode' };
    }
    const targetSlot = slot === undefined ? undefined : slot === 'active' ? 'active' : accountSlot(slot);
    const cat = await fetchPluginCatalogSnapshot('antigravity', {
      settings: settings.get(),
      userDataDir: app.getPath('userData'),
      force: !!force,
      slot: targetSlot,
    });
    if (cat && !cat.error && cat.models.length > 0) {
      const labels: Record<string, string> = {};
      for (const m of cat.models) {
        if (m.slug && m.displayName) labels[m.slug] = m.displayName;
      }
      const slotKey = typeof targetSlot === 'number' ? `#account-${targetSlot}` : undefined;
      persistBootstrapDisplayEntry('antigravity', engineConfigProbeOpts(settings.get()), labels, slotKey);
    }
    return cat;
  });
  handle(IPC.antigravityAccountsGet, (_e, refresh?: boolean, prioritySlot?: unknown) =>
    accountPool().queryAll(
      !!refresh,
      false,
      isAntigravityAccountSlot(prioritySlot) ? { prioritySlot } : undefined,
    ),
  );
  handle(IPC.antigravityAccountRefresh, (_e, slot: unknown) => accountPool().refreshSlot(accountSlot(slot)));
  handle(IPC.antigravityAccountAdd, () => accountPool().addSlot());
  handle(IPC.antigravityAccountRemove, (_e, slot: unknown) => accountPool().removeSlot(accountSlot(slot)));
  handle(IPC.antigravityAccountSelect, (_e, slot: unknown) => accountPool().setActiveSlot(accountSlot(slot)));
  handle(IPC.antigravityAccountSkipAutoSwitch, (_e, slot: unknown, skip: unknown) => {
    if (typeof skip !== 'boolean') throw new Error('Invalid skipAutoSwitch flag');
    return accountPool().setAutoSwitchExcluded(accountSlot(slot), skip);
  });
  handle(IPC.sessionSwitchAntigravityAccount, async (_e, sessionId: string, slot: unknown) =>
    projectMetaForBroadcast(await sessions.switchAntigravityAccount(sessionId, accountSlot(slot))),
  );
  handle(IPC.antigravityAccountLogin, (_e, slot: unknown) => accountPool().login(accountSlot(slot)));
  handle(IPC.antigravityAccountAuthSubmit, (_e, slot: unknown, input: string) => accountPool().submitLogin(accountSlot(slot), input), 'ipc', (args) => [
    { slot: (summarizeIpcArgs([args[0]]) as unknown[])[0], input: { len: typeof args[1] === 'string' ? (args[1] as string).length : 0 } },
  ]);
  handle(IPC.antigravityAccountLoginCancel, (_e, slot: unknown) => accountPool().cancelLogin(accountSlot(slot)));
  handle(IPC.antigravityAccountLogout, (_e, slot: unknown) => accountPool().logout(accountSlot(slot)));
  handle(IPC.antigravityWarmupStatus, () =>
    getPluginWarmupService('antigravity')?.status() ?? { running: false, activeSlots: [], accounts: [] },
  );
  handle(IPC.antigravityWarmupRun, (_e, slots?: unknown) => {
    const validSlots = Array.isArray(slots) ? slots.filter(isAntigravityAccountSlot) : undefined;
    const svc = getPluginWarmupService('antigravity');
    return svc ? svc.runNow(validSlots) : { running: false, activeSlots: [], accounts: [] };
  });
  // omp Claude 系列余量 — 调 `omp usage --json --provider google-antigravity`，无需活跃会话。
  handle(IPC.ompQuota, (_e, force?: boolean) => queryOmpQuota(!!force));

  // 自定义 ACP CLI 引擎管理（仅桌面本地 IPC；env 写入经专用 summarize 绝不入日志）。
  handle(IPC.customAcpList, () => customAcpProfileStore.getAdminSnapshot(), 'custom-acp');
  handle(
    IPC.customAcpUpsert,
    (_e, input: AdminCustomAcpProfileInput) => customAcpProfileStore.upsert(input),
    'custom-acp',
    summarizeCustomAcpUpsertArgs,
  );
  handle(IPC.customAcpDelete, (_e, id: string) => customAcpProfileStore.delete(id), 'custom-acp');
  handle(IPC.customAcpReorder, (_e, ids: string[]) => customAcpProfileStore.reorder(ids), 'custom-acp');
  handle(
    IPC.customAcpSetGroupAnchor,
    (_e, anchor: CustomAcpGroupAnchor) => customAcpProfileStore.setGroupAnchor(anchor),
    'custom-acp',
  );
  handle(
    IPC.customAcpProbe,
    async (_e, id: string, mode: 'handshake' | 'session') => {
      await waitForDarwinLoginShellEnv();
      return probePluginCustomAcp(id, mode === 'session' ? 'session' : 'handshake');
    },
    'custom-acp',
    summarizeCustomAcpProbeArgs,
  );
  handle(
    IPC.customAcpDiscover,
    async () => {
      await waitForDarwinLoginShellEnv();
      return discoverPluginCustomAcp();
    },
    'custom-acp',
  );
  handle(
    IPC.customAcpPickExecutable,
    async (e) => {
      const win = BrowserWindow.fromWebContents(e.sender);
      const filters =
        process.platform === 'win32'
          ? [
              { name: 'Executables', extensions: ['exe', 'cmd', 'bat', 'ps1', 'js', 'mjs', 'cjs'] },
              { name: 'All Files', extensions: ['*'] },
            ]
          : undefined;
      const opts = {
        properties: ['openFile' as const],
        ...(filters ? { filters } : {}),
      };
      const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (result.canceled || !result.filePaths[0]) return null;
      return result.filePaths[0];
    },
    'custom-acp',
  );
  handle(
    IPC.customAcpGetTrustSummary,
    async (_e, profileId: string, cwd: string) => {
      await waitForDarwinLoginShellEnv();
      return customAcpProfileStore.getTrustSummary(profileId, cwd);
    },
    'custom-acp',
  );
}
