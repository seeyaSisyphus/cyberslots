/**
 * engineCliUpdate — 引擎 CLI「版本检测 + 一键升级已装引擎」的主进程唯一门面。
 *
 * 按职责拆分后的模块分布：
 *   · `cliUpdateDiscovery.ts`  — npm 锚定 / PATH shim / registry 查询 / self check
 *   · `cliUpdatePlan.ts`       — 单引擎升级计划推导与状态判定
 *   · `cliUpdateState.ts`      — 运行中 / 稳定快照 / 排队 / 取消账本与进度广播
 *   · `cliUpdateExecutors.ts`  — 自带更新器 / 可续传直连 / npm 安装 / 回滚执行器
 * 本门面保留全部原有公开出口与主流程编排（`runEngineCliUpdate` / `computeAllEngineCliPlans` /
 * `flushQueuedEngineCliUpdate`），不 import `electron`。
 */

import { existsSync, statSync } from 'node:fs';

import type {
  AppSettings,
  EngineCliUpdatePlan,
  EngineCliVersionInfo,
  EngineId,
  PartialEngineMap,
} from '@shared/types';
import { ENGINE_IDS } from '@shared/engines';
import { certifiedVersionList } from '@shared/engineCertification';
import { L } from '../i18n';
import { log } from '../log/logger';
import { blockersOf, planBlockedRecheck } from './cliUpdateBusyGate';
import { invalidateAllCliVersionProbes } from './cliVersionProbe';
import { invalidateEngineConfigVersionCache } from '../config/engineConfigs';
import { clearPiCatalog } from './pi/piCatalog';
import { compareVersions } from './npmGlobal';
import { clearUpgradeMarker, writeUpgradeMarker } from './upgradeMarker';
import { decideAfterInstall, needsCertification } from './engineCliUpdatePolicy';
import { explainNpmFailure } from './engineCliUpdateParsers';
import type { SpawnProbeResult } from './spawnProbe';
import { backupPathFor, partPathFor, type ReleaseAsset } from './engineResumableDownload';
import type { EngineCliPlanReading } from './engineCliReadings';
import { ENGINE_PLUGINS, enginePlugin } from './plugins';
import {
  invalidateSelfCheckCache,
  npmGlobalPrefixForProbe,
  npmRegistry,
  npmRegistryForProbe,
  packageFromShimText,
  resetLatestCache,
  resetNpmGlobalPrefixCache,
  resetNpmRegistryCache,
} from './cliUpdateDiscovery';
import {
  adoptVendorTempFor,
  backupNativeBinaryIfPlain,
  buildDirectPlan,
  cleanupUnusedBackup,
  cleanStaleArtifacts,
  phaseFromUpdaterLine,
  pruneNativeBackups,
  rollbackDestructiveFailure,
  runDirectDownload,
  spawnNpmInstall,
  spawnSelfUpdate,
  tail,
  type NativePreBackup,
} from './cliUpdateExecutors';
import { recordCliAutoRollback, recordCliUpgradeSuccess } from './cliUpdateHistory';
import { computeEngineCliPlan, npmAllowScripts } from './cliUpdatePlan';
import { runEngineCliRollback } from './cliUpdateRollback';
import {
  aborters,
  beginProgress,
  busyForEngine,
  cancelEngineCliUpdate,
  cancelQueuedEngineCliUpdate,
  cancelledEngines,
  clearEngineCliTerminal,
  emitEngineCliUpdateOutcome,
  emitProgress,
  endProgress,
  engineCliUpdateProgressSnapshot,
  engineCliUpdateQueued,
  engineCliUpdateQueuedRollingBack,
  engineCliUpdateRollingBack,
  engineCliUpdateRunning,
  engineCliUpdateTerminals,
  engineFamily,
  enqueue,
  FAILURE_TAIL_LINES,
  flushing,
  getObservedEngineVersion,
  isAuthoritativeInfo,
  NPM_INSTALL_STALL_TIMEOUT_MS,
  NPM_INSTALL_TIMEOUT_MS,
  onEngineCliUpdateOutcome,
  onEngineCliUpdateProgress,
  queued,
  recordObservedEngineVersion,
  resetEngineCliUpdateQueue,
  resetEngineCliUpdateRunning,
  resetEngineCliUpdateStableInfo,
  running,
  SELF_UPDATE_STALL_TIMEOUT_MS,
  setEngineCliUpdateOutcomeListener,
  setEngineCliUpdateProgressListener,
  stableInfo,
  stopEngineFamily,
  type EngineCliExec,
  type EngineCliPlanInternal,
  type EngineCliUpdateBlocker,
  type EngineCliUpdateBlockReason,
  type EngineCliUpdateDeps,
  type EngineCliUpdateErrorCode,
  type EngineCliUpdateGate,
  type EngineCliUpdateOptions,
  type EngineCliUpdateOutcome,
  type EngineCliUpdateQueued,
  type NpmUpdatePlan,
  type PlanInput,
  type RollbackPatch,
} from './cliUpdateState';

export {
  cancelEngineCliUpdate,
  cancelQueuedEngineCliUpdate,
  clearEngineCliTerminal,
  computeEngineCliPlan,
  engineCliUpdateProgressSnapshot,
  engineCliUpdateTerminals,
  emitEngineCliUpdateOutcome,
  engineCliUpdateQueued,
  engineCliUpdateQueuedRollingBack,
  engineCliUpdateRollingBack,
  engineCliUpdateRunning,
  getObservedEngineVersion,
  npmGlobalPrefixForProbe,
  npmRegistryForProbe,
  onEngineCliUpdateOutcome,
  onEngineCliUpdateProgress,
  packageFromShimText,
  phaseFromUpdaterLine,
  recordObservedEngineVersion,
  resetEngineCliUpdateQueue,
  resetEngineCliUpdateRunning,
  resetEngineCliUpdateStableInfo,
  resetLatestCache,
  resetNpmGlobalPrefixCache,
  resetNpmRegistryCache,
  runEngineCliRollback,
  setEngineCliUpdateOutcomeListener,
  setEngineCliUpdateProgressListener,
};

export type {
  EngineCliExec,
  EngineCliPlanInternal,
  EngineCliUpdateBlocker,
  EngineCliUpdateBlockReason,
  EngineCliUpdateDeps,
  EngineCliUpdateErrorCode,
  EngineCliUpdateGate,
  EngineCliUpdateOptions,
  EngineCliUpdateOutcome,
  EngineCliUpdateQueued,
  PlanInput,
};

async function probeCurrentSafe(deps: EngineCliUpdateDeps, engine: EngineId): Promise<string | undefined> {
  try {
    return await deps.readCurrent(engine);
  } catch {
    return undefined;
  }
}

async function settleRollbackOutcome(
  engine: EngineId,
  deps: EngineCliUpdateDeps,
  failure: EngineCliUpdateOutcome,
  patch: RollbackPatch,
  onWarmed?: () => void,
): Promise<EngineCliUpdateOutcome> {
  if (patch.rolledBack) {
    emitProgress(engine, { phase: 'verifying', action: 'rollback' }, true);
    invalidateAllCliVersionProbes();
    invalidateEngineConfigVersionCache();
    clearPiCatalog();
    invalidateSelfCheckCache();
    // Restored binaries (e.g. Gatekeeper cold-start on macOS) can fail the first probe; warm with a retry
    // and clear any transient failure cache so post-rollback reload never sticks on unknown version.
    let restored = await probeCurrentSafe(deps, engine);
    if (!restored) {
      invalidateAllCliVersionProbes();
      invalidateEngineConfigVersionCache();
      restored = await probeCurrentSafe(deps, engine);
    }
    if (restored) {
      onWarmed?.();
    } else {
      invalidateAllCliVersionProbes();
      invalidateEngineConfigVersionCache();
    }
  }
  return { ...failure, ...patch };
}

/**
 * 执行一次引擎 CLI 升级（**唯一入口**）。
 *
 * 顺序是契约（Windows 上引擎持有 exe 句柄时 npm 写不进去）：
 *   忙闸 → 重新解析计划（不信渲染层）→ 停引擎并等死透 → npm → 校验版本
 *   → 破坏性失败自动回滚（npm 钉确切 from；self 仅恢复已确认的备份）→ 作废缓存
 */
export async function runEngineCliUpdate(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
  options: EngineCliUpdateOptions = {},
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  const outcome = await runEngineCliUpdateCore(engine, settings, deps, options);
  emitEngineCliUpdateOutcome(outcome);
  return outcome;
}

async function runEngineCliUpdateCore(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
  options: EngineCliUpdateOptions = {},
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  if (running.has(engine)) {
    return {
      ok: false,
      engine,
      code: 'busy',
      message: L('该引擎已有升级在进行中', 'An upgrade for this engine is already running'),
    };
  }

  const blocking = busyForEngine(engine, deps.gate);
  if (blocking > 0) {
    clearEngineCliTerminal(engine);
    return enqueue(engine, blocking, options, blockersOf(deps.gate, engine));
  }

  // 立即启动升级前，若存在反方向的陈旧排队回退项则立刻清除，防止 30s 兜底 sweep 事后静默回退；
  // 同方向排队升级在本次升级进行期间保留（避免并发 flush 误删），升级成功后于 finally 清理。
  if (queued.get(engine)?.rollbackTo) queued.delete(engine);
  running.add(engine);
  cancelledEngines.delete(engine);
  clearEngineCliTerminal(engine);
  beginProgress(engine);
  aborters.set(engine, () => undefined);
  emitProgress(engine, { phase: 'preparing' }, true);
  let method: 'npm' | 'self' = 'npm';
  let npmExecuted = false;
  let destructiveStarted = false;
  let updaterCommand: string | undefined;
  let selfBackup: NativePreBackup | undefined;
  let selfBackupPath: string | undefined;
  let plan: EngineCliUpdatePlan | undefined;
  const markInFlight = (phase: 'npm' | 'self-updater' | 'direct-download'): void => {
    const dir = deps.markerDir;
    if (!dir || plan === undefined) return;
    try {
      writeUpgradeMarker(dir, {
        engine,
        from: plan.from,
        to: plan.to,
        at: new Date().toISOString(),
        phase,
      });
    } catch (err) {
      log.warn('engine.update', 'upgrade marker write failed', { engine, error: String(err) });
    }
  };
  let succeeded = false;
  let shouldInvalidate = false;
  const finishWithRollback = (failure: EngineCliUpdateOutcome, patch: RollbackPatch) =>
    settleRollbackOutcome(engine, deps, failure, patch, () => {
      shouldInvalidate = false;
    });
  try {
    resetNpmGlobalPrefixCache();
    resetNpmRegistryCache();
    const computed = await computeEngineCliPlan({
      engine,
      settings,
      currentVersion: await deps.readCurrent(engine),
      force: true,
      allowUncertified: options.allowUncertified,
      historyDir: deps.markerDir,
    });
    const { info, exec } = computed;
    plan = computed.plan;
    if (isAuthoritativeInfo(info)) stableInfo.set(engine, info);
    if (!plan) {
      shouldInvalidate ||= !info.current && (info.state === 'not-installed' || info.state === 'unknown');
      if (cancelledEngines.has(engine)) {
        return {
          ok: false,
          engine,
          from: undefined,
          to: undefined,
          code: 'cancelled',
          message: L('已取消升级', 'Upgrade cancelled'),
        };
      }
      return {
        ok: false,
        engine,
        code: info.state === 'current' || info.state === 'ahead' ? 'not-outdated' : 'not-upgradable',
        message:
          info.reason ??
          (info.state === 'current' || info.state === 'ahead'
            ? L('该引擎已是最新版本', 'This engine is already up to date')
            : info.state === 'not-installed'
              ? L(
                  '未探到当前版本（可能正在升级或探测失败），请稍后重试',
                  'Could not read the current version (an upgrade or probe may be in progress); please retry shortly',
                )
              : L('该引擎当前无法自动升级', 'This engine cannot be upgraded automatically right now')),
      };
    }

    method = plan.method;
    if (deps.gate.externalRunning?.(engine) === true) {
      // 拒绝分支留痕：用户看到的「外部实例」可能不是他自己起的，而是上次异常退出
      // 留下的孤儿宿主（自愈链未覆盖时的残留）。没有这条日志，只能靠用户复述。
      log.warn('engine.update', 'upgrade blocked: external host instance', {
        engine,
        from: plan.from,
        to: plan.to,
      });
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'busy',
        reason: 'external-instance',
        message: L(
          '该引擎有一个在本次运行之外启动的实例正在运行（可能是你手动启动的，也可能是上次异常退出的残留）。升级会替换它正在用的程序文件，请先关闭该实例再升级。',
          'An instance of this engine started outside this run is still running (it may be one you started yourself, or a leftover from an abnormal exit). Upgrading would replace the files it is using — close it first.',
        ),
      };
    }
    if (
      options.enforceCertification === true &&
      needsCertification({
        certifiedList: certifiedVersionList(engine),
        version: plan.to,
        allowUncertified: options.allowUncertified,
      })
    ) {
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'uncertified',
        message: L(
          `目标版本 ${plan.to ?? ''} 尚未通过兼容性认证。请先运行 npm run engine:doctor -- --engine ${engine} 录制并审阅差异，再升级。`,
          `Target version ${plan.to ?? ''} is not compatibility-certified yet. Run npm run engine:doctor -- --engine ${engine} first, review the diff, then upgrade.`,
        ),
      };
    }
    const blockingAfterPlan = busyForEngine(engine, deps.gate);
    if (blockingAfterPlan > 0) {
      if (cancelledEngines.has(engine)) {
        return {
          ok: false,
          engine,
          from: plan.from,
          to: plan.to,
          code: 'cancelled',
          message: L('已取消升级', 'Upgrade cancelled'),
        };
      }
      return enqueue(engine, blockingAfterPlan, options, blockersOf(deps.gate, engine));
    }

    if (method === 'self' && !exec) {
      log.warn('engine.update', 'self-updater exec spec missing', { engine });
      return {
        ok: false,
        engine,
        code: 'updater-failed',
        message: L('更新器执行规格缺失，请重试', 'The updater execution spec is missing; please retry'),
      };
    }

    log.info('engine.update', 'engine CLI upgrade started', {
      engine,
      method,
      from: plan.from,
      to: plan.to,
      package: plan.package,
      prefix: plan.prefix,
      ...(plan.registry ? { registry: plan.registry } : {}),
      updater: method === 'self' ? exec?.command : undefined,
    });

    const directMeta: { asset?: ReleaseAsset } = {};
    const direct =
      method === 'self' ? await buildDirectPlan(engine, plan, exec!, { out: directMeta }) : undefined;
    if (cancelledEngines.has(engine)) {
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'cancelled',
        message: L('已取消升级', 'Upgrade cancelled'),
      };
    }
    const blockingAfterProbe = busyForEngine(engine, deps.gate);
    if (blockingAfterProbe > 0) return enqueue(engine, blockingAfterProbe, options, blockersOf(deps.gate, engine));

    emitProgress(engine, { phase: 'stopping' }, true);
    shouldInvalidate = true;
    await stopEngineFamily(engine, deps.gate);
    if (cancelledEngines.has(engine)) {
      return {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'cancelled',
        message: L('已取消升级', 'Upgrade cancelled'),
      };
    }

    let res: SpawnProbeResult & { stalled?: boolean };
    if (method === 'self') {
      if (direct) {
        destructiveStarted = true;
        markInFlight('direct-download');
        updaterCommand = exec!.command;
        const outcome = await runDirectDownload(engine, direct);
        if (!outcome.ok) {
          if (outcome.rolledBack) recordCliAutoRollback(deps.markerDir, { engine, badVersion: plan.to });
          return { engine, from: plan.from, to: plan.to, ...outcome };
        }
        selfBackupPath = outcome.backupPath ?? direct.backupPath;
        res = { status: 0, stdout: '', stderr: '', timedOut: false };
      } else {
        const vendorStartedAt = Date.now();
        destructiveStarted = true;
        markInFlight('self-updater');
        updaterCommand = exec!.command;
        selfBackup = backupNativeBinaryIfPlain(exec!, plan.from);
        selfBackupPath = selfBackup?.backupPath;
        cleanStaleArtifacts(exec!.command);
        const vendor = await spawnSelfUpdate(engine, exec!, {
          totalBytes: directMeta.asset?.size,
          onChild: (kill) => aborters.set(engine, kill),
        }).finally(() => aborters.delete(engine));
        res = vendor.res;
        if (res.timedOut || res.status !== 0) {
          if (cancelledEngines.has(engine)) {
            cleanupUnusedBackup(selfBackup?.backupPath);
            selfBackup = undefined;
            selfBackupPath = undefined;
            const asset = directMeta.asset;
            if (asset) {
              const targetPath = exec!.command;
              await adoptVendorTempFor(
                {
                  asset,
                  targetPath,
                  partPath: partPathFor(targetPath, asset.version),
                  backupPath: backupPathFor(targetPath, plan.from),
                  fromVersion: plan.from,
                },
                vendorStartedAt,
              );
              let partialBytes = 0;
              try {
                const part = partPathFor(targetPath, asset.version);
                partialBytes = existsSync(part) ? statSync(part).size : 0;
              } catch {
                partialBytes = 0;
              }
              return {
                ok: false,
                engine,
                from: plan.from,
                to: plan.to,
                code: 'cancelled',
                message: L('已取消升级（已下载部分已保留，可继续）', 'Upgrade cancelled (downloaded bytes are kept for resume)'),
                resumable: partialBytes > 0,
                partialBytes,
                totalBytes: asset.size,
              };
            }
            return {
              ok: false,
              engine,
              from: plan.from,
              to: plan.to,
              code: 'cancelled',
              message: L('已取消升级', 'Upgrade cancelled'),
            };
          }
          const updaterOut = `${res.stderr}\n${res.stdout}`;
          const updaterSpec = enginePlugin(engine)?.cliSpec?.selfUpdater;
          const managed =
            updaterSpec?.manualPattern?.test(updaterOut) === true ||
            updaterSpec?.upToDatePattern?.test(updaterOut) === true;
          const fallback = managed ? undefined : await buildDirectPlan(engine, plan, exec!, { force: true });
          if (fallback) {
            // 直连下载会自行创建受控备份：清掉厂商阶段未用上的预备份，避免同版本生成两份 .bak。
            cleanupUnusedBackup(selfBackup?.backupPath);
            selfBackup = undefined;
            selfBackupPath = undefined;
            await adoptVendorTempFor(fallback, vendorStartedAt);
            const outcome = await runDirectDownload(engine, fallback);
            if (outcome.ok) {
              selfBackupPath = outcome.backupPath ?? fallback.backupPath;
              res = { status: 0, stdout: '', stderr: '', timedOut: false };
            } else {
              if (outcome.rolledBack) recordCliAutoRollback(deps.markerDir, { engine, badVersion: plan.to });
              return { engine, from: plan.from, to: plan.to, ...outcome };
            }
          } else {
            log.info('engine.update', 'vendor updater failed; keeping temp for later resume', {
              engine,
              bytes: vendor.partialBytes,
            });
          }
        }
      }
    } else {
      emitProgress(engine, { phase: 'installing', via: 'npm' }, true);
      destructiveStarted = true;
      markInFlight('npm');
      const npmRun = await spawnNpmInstall(plan as NpmUpdatePlan).finally(() => aborters.delete(engine));
      npmExecuted = npmRun.executed;
      res = npmRun.res;
    }

    const timeoutMinutes = Math.max(
      1,
      Math.round(((method === 'self' ? exec?.timeoutMs : NPM_INSTALL_TIMEOUT_MS) ?? 0) / 60_000),
    );
    if (res.timedOut) {
      const stalledMinutes = Math.max(
        1,
        Math.round(
          ((method === 'self' ? exec?.stallTimeoutMs : NPM_INSTALL_STALL_TIMEOUT_MS) ?? SELF_UPDATE_STALL_TIMEOUT_MS) /
            60_000,
        ),
      );
      log.warn('engine.update', 'engine CLI upgrade timed out', {
        engine,
        method,
        package: plan.package,
        stalled: res.stalled === true,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: method === 'self' ? 'updater-timeout' : 'npm-failed',
        message:
          method === 'self'
            ? res.stalled
              ? L(
                  `更新器 ${stalledMinutes} 分钟无任何进展（无输出、无文件增长），已中止`,
                  `Updater made no progress for ${stalledMinutes} minutes; aborted`,
                )
              : L(`更新器超时（${timeoutMinutes} 分钟）`, `Updater timed out (${timeoutMinutes} minutes)`)
            : res.stalled
              ? L(
                  `npm 安装 ${stalledMinutes} 分钟无任何进展（无输出、npm 日志无新增），已中止。通常是镜像无响应或连接挂死，可更换更新源后重试。`,
                  `npm install made no progress for ${stalledMinutes} minutes (no output, no npm log growth); aborted. The registry mirror is likely unresponsive — try another update registry.`,
                )
              : L(`npm 安装超时（${timeoutMinutes} 分钟）`, `npm install timed out (${timeoutMinutes} minutes)`),
      };
      const patch = await rollbackDestructiveFailure({
        engine,
        method,
        plan,
        execCommand: method === 'self' ? exec?.command : undefined,
        npmExecuted,
        reason: 'upgrade-timeout',
        backupPath: selfBackup?.backupPath,
        preTargetIdentity: selfBackup?.targetIdentity,
      });
      return await finishWithRollback(failure, patch);
    }
    if (res.status !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`;
      const detail = tail(method === 'self' ? combined : res.stderr || res.stdout, FAILURE_TAIL_LINES);
      const vendorCap = /Timed out downloading release binary after (\d+) minutes/i.exec(combined);
      const registryHint =
        method === 'npm'
          ? explainNpmFailure({
              stderr: combined,
              registry: plan.registry || npmRegistry(),
              packageName: plan.package,
              target: plan.to,
              prefix: plan.prefix,
              allowScripts: plan.package
                ? npmAllowScripts(plan.package, enginePlugin(engine)?.cliSpec)
                : undefined,
            })
          : undefined;
      log.warn('engine.update', 'engine CLI upgrade failed', {
        engine,
        method,
        package: plan.package,
        status: res.status,
        error: res.error,
        vendorCap: vendorCap?.[1],
        registryHint: registryHint !== undefined,
      });
      const rawMessage =
        (vendorCap
          ? L(
              `更新器自身的 ${vendorCap[1]} 分钟下载上限触发（不是本程序超时）。${detail}`,
              `The updater's own ${vendorCap[1]}-minute download cap fired (not this app). ${detail}`,
            )
          : detail) ||
        res.error ||
        (method === 'self'
          ? L(`更新器退出码 ${res.status}`, `Updater exited with code ${res.status}`)
          : L(`npm 退出码 ${res.status}`, `npm exited with code ${res.status}`));
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: method === 'self' ? 'updater-failed' : 'npm-failed',
        message: registryHint ? `${registryHint}\n\n${rawMessage}` : rawMessage,
      };
      const updaterRan = method !== 'self' || res.error === undefined;
      const patch = updaterRan
        ? await rollbackDestructiveFailure({
            engine,
            method,
            plan,
            execCommand: method === 'self' ? exec?.command : undefined,
            npmExecuted,
            reason: 'upgrade-failed',
            backupPath: selfBackup?.backupPath,
            preTargetIdentity: selfBackup?.targetIdentity,
          })
        : {};
      return await finishWithRollback(failure, patch);
    }

    invalidateAllCliVersionProbes();
    invalidateEngineConfigVersionCache();
    clearPiCatalog();
    invalidateSelfCheckCache();
    const after = await deps.readCurrent(engine);
    if (plan.from && !after) {
      const detail = enginePlugin(engine)?.cliSpec?.versionError?.();
      log.warn('engine.update', 'engine CLI unreadable after upgrade', {
        engine,
        method,
        before: plan.from,
        target: plan.to,
        detail,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'version-unchanged',
        reason: 'version-unreadable',
        message: L(
          `升级命令已成功执行，但升级后无法读取版本 —— CLI 可能无法启动。${detail ? `\n${detail}` : ''}`,
          `The upgrade command succeeded but the version is unreadable afterwards — the CLI may fail to start.${detail ? `\n${detail}` : ''}`,
        ),
      };
      const rollbackPatch = await rollbackDestructiveFailure({
        engine,
        method,
        plan,
        execCommand: method === 'self' ? exec?.command : undefined,
        npmExecuted,
        reason: 'version-unreadable',
        backupPath: selfBackup?.backupPath,
        preTargetIdentity: selfBackup?.targetIdentity,
      });
      if (rollbackPatch.rolledBack) recordCliAutoRollback(deps.markerDir, { engine, badVersion: plan.to });
      return await finishWithRollback(failure, rollbackPatch);
    }
    const updater = enginePlugin(engine)?.cliSpec?.selfUpdater;
    const updaterOutput = `${res.stdout}\n${res.stderr}`;
    if (method === 'self' && !plan.to) {
      if (updater?.manualPattern?.test(updaterOutput)) {
        cleanupUnusedBackup(selfBackup?.backupPath);
        log.warn('engine.update', 'self-updater requires manual update', { engine, from: plan.from });
        return {
          ok: false,
          engine,
          code: 'updater-manual',
          message:
            tail(updaterOutput, FAILURE_TAIL_LINES) ||
            L('更新器未自动安装，请按更新器输出手动升级', 'The updater did not install automatically; upgrade manually as instructed'),
        };
      }
      if (after && plan.from && after === plan.from && !updater?.upToDatePattern?.test(updaterOutput)) {
        log.warn('engine.update', 'self-updater reported success but version unchanged', {
          engine,
          from: plan.from,
          after,
        });
      }
    }
    if (plan.to && after && compareVersions(after, plan.to) < 0) {
      log.warn('engine.update', 'engine CLI version unchanged after upgrade', {
        engine,
        method,
        before: plan.from,
        after,
        target: plan.to,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        code: 'version-unchanged',
        reason: 'version-unchanged',
        message: L(
          `升级命令已成功执行，但版本仍为 ${after}（目标 ${plan.to}）—— 可能被另一处安装遮蔽。`,
          `The upgrade command succeeded but the version is still ${after} (target ${plan.to}) — another install may be shadowing it.`,
        ),
      };
      const patch = await rollbackDestructiveFailure({
        engine,
        method,
        plan,
        execCommand: method === 'self' ? exec?.command : undefined,
        npmExecuted,
        reason: 'version-unchanged',
        backupPath: selfBackup?.backupPath,
        preTargetIdentity: selfBackup?.targetIdentity,
      });
      return await finishWithRollback(failure, patch);
    }

    const afterDecision = decideAfterInstall({
      before: plan.from,
      after,
      target: plan.to,
      certifiedList:
        options.enforceCertification === true ? certifiedVersionList(engine) : undefined,
      allowUncertified: options.allowUncertified,
      method,
    });
    if (afterDecision.code === 'uncertified-after-install') {
      log.warn('engine.update', 'engine CLI uncertified after upgrade', {
        engine,
        method,
        before: plan.from,
        after,
        target: plan.to,
        allowUncertified: options.allowUncertified === true,
      });
      const failure: EngineCliUpdateOutcome = {
        ok: false,
        engine,
        from: plan.from,
        to: plan.to,
        code: 'uncertified',
        reason: 'uncertified-after-install',
        message: L(
          `升级后版本 ${after} 未通过兼容性认证（目标 ${plan.to ?? ''}），已自动回滚。` +
            '请先运行 npm run engine:doctor 认证该版本；用户显式「仍要升级」时才能跳过此闸。',
          `Installed version ${after} is not compatibility-certified (target ${plan.to ?? ''}); rolled back. ` +
            'Certify it with npm run engine:doctor first; only an explicit "upgrade anyway" may skip this gate.',
        ),
      };
      const patch = await rollbackDestructiveFailure({
        engine,
        method,
        plan,
        execCommand: method === 'self' ? exec?.command : undefined,
        npmExecuted,
        reason: 'uncertified-after-install',
        backupPath: selfBackup?.backupPath,
        preTargetIdentity: selfBackup?.targetIdentity,
      });
      return await finishWithRollback(failure, patch);
    }

    const to = after ?? plan.to;
    const upToDate =
      method === 'self' && !plan.to && updater?.upToDatePattern?.test(updaterOutput) === true;
    const actuallyChanged = Boolean(plan.from && to && plan.from !== to);
    if (!actuallyChanged) {
      cleanupUnusedBackup(selfBackup?.backupPath);
      selfBackupPath = undefined;
    } else if (method === 'self' && selfBackup && exec?.command) {
      pruneNativeBackups(exec.command, 2);
    }
    recordObservedEngineVersion(engine, to);
    recordCliUpgradeSuccess(deps.markerDir, {
      engine,
      from: plan.from,
      to,
      backupPath: selfBackupPath,
    });
    emitProgress(engine, { phase: 'done' }, true);
    log.info('engine.update', 'engine CLI upgrade finished', {
      engine,
      method,
      from: plan.from,
      to,
      upToDate,
    });
    succeeded = true;
    return { ok: true, engine, from: plan.from, to };
  } catch (err) {
    log.warn('engine.update', 'engine CLI upgrade threw', { engine, method }, err);
    const patch: RollbackPatch =
      destructiveStarted && plan !== undefined
        ? await rollbackDestructiveFailure({
            engine,
            method,
            plan,
            execCommand: updaterCommand,
            npmExecuted,
            reason: 'upgrade-threw',
            backupPath: selfBackup?.backupPath,
            preTargetIdentity: selfBackup?.targetIdentity,
          })
        : {};
    const failure: EngineCliUpdateOutcome = {
      ok: false,
      engine,
      code: method === 'self' ? 'updater-failed' : 'npm-failed',
      reason: 'upgrade-threw',
      message: err instanceof Error ? err.message : String(err),
    };
    return await finishWithRollback(failure, patch);
  } finally {
    if (succeeded) queued.delete(engine);
    running.delete(engine);
    aborters.delete(engine);
    cancelledEngines.delete(engine);
    endProgress(engine);
    if (deps.markerDir !== undefined && destructiveStarted) {
      try {
        clearUpgradeMarker(deps.markerDir);
      } catch (err) {
        log.warn('engine.update', 'upgrade marker clear failed', { engine, error: String(err) });
      }
    }
    stableInfo.delete(engine);
    if (!succeeded && shouldInvalidate) {
      invalidateAllCliVersionProbes();
      invalidateEngineConfigVersionCache();
      invalidateSelfCheckCache();
    }
  }
}

export async function computeAllEngineCliPlans(
  settings: AppSettings,
  readings: PartialEngineMap<EngineCliPlanReading>,
  force: boolean,
  options: { allowUncertified?: boolean; historyDir?: string } = {},
): Promise<EngineCliVersionInfo[]> {
  const engines = ENGINE_IDS.filter((id) => ENGINE_PLUGINS[id].cliSpec !== undefined);
  if (force) {
    resetNpmGlobalPrefixCache();
    resetNpmRegistryCache();
  }
  const plans = await Promise.all(
    engines.map(async (engine) => {
      if (running.has(engine)) {
        const stable = stableInfo.get(engine);
        if (stable) return stable;
      }
      const reading = readings[engine];
      const info = (
        await computeEngineCliPlan({
          engine,
          settings,
          currentVersion: reading?.version,
          installed: reading?.installed,
          force,
          allowUncertified: options.allowUncertified,
          historyDir: options.historyDir,
        })
      ).info;
      if (running.has(engine)) {
        const stable = stableInfo.get(engine);
        if (stable) return stable;
      }
      if (isAuthoritativeInfo(info)) stableInfo.set(engine, info);
      return info;
    }),
  );
  return plans;
}

export async function flushQueuedEngineCliUpdate(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
): Promise<void> {
  const target = engineFamily(engine).find((e) => queued.has(e));
  if (!target || flushing.has(target)) return;
  if (running.has(target)) return;
  const blocking = busyForEngine(target, deps.gate);
  if (blocking > 0) {
    const previous = queued.get(target)!;
    const plan = planBlockedRecheck(previous, blocking, Date.now(), deps.gate, target);
    queued.set(target, { ...previous, ...plan.patch });
    if (plan.log) log.info('engine.update', 'queued engine CLI upgrade still blocked', plan.log);
    return;
  }
  const queuedEntry = queued.get(target)!;
  flushing.add(target);
  queued.delete(target);
  try {
    if (queuedEntry.rollbackTo) {
      await runEngineCliRollback(target, queuedEntry.rollbackTo, settings, deps);
    } else {
      await runEngineCliUpdate(target, settings, deps, {
        allowUncertified: queuedEntry.allowUncertified === true,
        enforceCertification: queuedEntry.enforceCertification === true,
      });
    }
  } catch (err) {
    log.warn('engine.update', 'queued engine CLI upgrade flush failed', { engine: target }, err);
  } finally {
    flushing.delete(target);
  }
}
