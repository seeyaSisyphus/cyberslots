/**
 * cliUpdateRollback — 引擎 CLI 一键回退执行器（从 engineCliUpdate.ts 拆出的独立叶子）。
 *
 * 纪律：
 *  1. 绝不信任渲染层传来的命令、包名或备份路径：主进程按 `targetVersion` 重新解析计划
 *     （跳过外网 latest 检查，零网络开销），只允许回退到 `rollbackTargets` 集合内的精确目标；
 *  2. 共享升级通道的忙闸、排队、停引擎、`stableInfo`（契约 336）、`upgradeMarker` 对账、
 *     进度推送与终态广播（进入 `running` 立刻清掉陈旧 `queued` 项，防 30s sweep 误回放）；
 *  3. 回退失败绝不触发自动二次回滚（避免套娃），直接向用户汇报失败原因供重试；
 *  4. 成功后作废全部版本缓存并精确校验回读版本等于目标版本，再将刚离开的版本写入 `rolledBackFrom`。
 */
import type { AppSettings, EngineId } from '@shared/types';
import { sanitizeEngineUpdateRegistry } from '@shared/engineDefaults';
import { invalidateEngineConfigVersionCache } from '../config/engineConfigs';
import { L } from '../i18n';
import { log } from '../log/logger';
import { blockersOf } from './cliUpdateBusyGate';
import {
  invalidateSelfCheckCache,
  npmRegistryAsync,
  resetNpmCacheDirCache,
  resetNpmGlobalPrefixCache,
  resetNpmRegistryCache,
} from './cliUpdateDiscovery';
import { restoreNativeBinaryBackup, spawnNpmInstall, tail } from './cliUpdateExecutors';
import { recordCliRollbackSuccess } from './cliUpdateHistory';
import {
  cleanArboristPackageArtifacts,
  cleanupNpmPackageBackup,
  createNpmPackageBackup,
  hasBrokenNpmInstallState,
  NpmPrefixWaitCancelledError,
  restoreNpmPackageBackup,
  withNpmPrefixLock,
  type NpmPackageBackupSnapshot,
} from './cliUpdateNpmBackup';
import { computeEngineCliPlan, npmAllowScripts } from './cliUpdatePlan';
import {
  aborters,
  beginProgress,
  busyForEngine,
  cancelledEngines,
  CliUpdateWaitCancelledError,
  clearEngineCliTerminal,
  emitEngineCliUpdateOutcome,
  emitProgress,
  endProgress,
  enqueue,
  FAILURE_TAIL_LINES,
  isAuthoritativeInfo,
  NPM_INSTALL_STALL_TIMEOUT_MS,
  NPM_INSTALL_TIMEOUT_MS,
  queued,
  recordObservedEngineVersion,
  rollingBack,
  running,
  runWithGlobalCliUpdateLock,
  stableInfo,
  stopEngineFamily,
  type EngineCliUpdateDeps,
  type EngineCliUpdateOutcome,
  type EngineCliUpdateQueued,
  type NpmUpdatePlan,
} from './cliUpdateState';
import { invalidateAllCliVersionProbes } from './cliVersionProbe';
import { explainNpmFailure, formatNpmTimeoutMessage, npmLogDiagForLog } from './engineCliUpdateParsers';
import { clearPiCatalog } from './pi/piCatalog';
import { enginePlugin } from './plugins';
import { compareSemver, parseSemver } from './semver';
import { clearUpgradeMarker, writeUpgradeMarker } from './upgradeMarker';

function versionsMatch(a: string, b: string): boolean {
  if (parseSemver(a) && parseSemver(b)) return compareSemver(a, b) === 0;
  return a.trim() === b.trim();
}

/**
 * 执行一次引擎 CLI 一键回退（唯一入口）。
 */
export async function runEngineCliRollback(
  engine: EngineId,
  targetVersion: string,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  const outcome = await runEngineCliRollbackCore(engine, targetVersion, settings, deps);
  emitEngineCliUpdateOutcome(outcome);
  return outcome;
}

async function runEngineCliRollbackCore(
  engine: EngineId,
  rawTargetVersion: unknown,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  const targetVersion = typeof rawTargetVersion === 'string' ? rawTargetVersion.trim() : '';
  if (!targetVersion) {
    return {
      ok: false,
      engine,
      action: 'rollback',
      code: 'not-upgradable',
      message: L('未指定回退目标版本', 'No rollback target version specified'),
    };
  }

  if (running.has(engine)) {
    return {
      ok: false,
      engine,
      action: 'rollback',
      code: 'busy',
      message: L('该引擎已有升级或回退在进行中', 'An upgrade or rollback for this engine is already running'),
    };
  }

  const blocking = busyForEngine(engine, deps.gate);
  if (blocking > 0) {
    clearEngineCliTerminal(engine);
    return enqueue(engine, blocking, { rollbackTo: targetVersion }, blockersOf(deps.gate, engine));
  }

  // 立即启动前清除该引擎陈旧的 queued 项，防止 30s 兜底 sweep 事后静默回放反方向操作。
  queued.delete(engine);
  running.add(engine);
  rollingBack.add(engine);
  cancelledEngines.delete(engine);
  clearEngineCliTerminal(engine);
  beginProgress(engine, 'rollback');
  aborters.set(engine, () => undefined);
  emitProgress(engine, { phase: 'preparing', action: 'rollback' }, true);

  let shouldInvalidate = false;
  let destructiveStarted = false;
  let preRollbackBackup: NpmPackageBackupSnapshot | undefined;
  let succeeded = false;
  const markInFlight = (from: string | undefined, to: string, phase: 'npm' | 'direct-download'): void => {
    const dir = deps.markerDir;
    if (!dir) return;
    try {
      writeUpgradeMarker(dir, { engine, from, to, at: new Date().toISOString(), phase });
    } catch (err) {
      log.warn('engine.update', 'rollback marker write failed', { engine, error: String(err) });
    }
  };

  try {
    resetNpmGlobalPrefixCache();
    resetNpmRegistryCache();
    resetNpmCacheDirCache();
    const current = await deps.readCurrent(engine);
    const computed = await computeEngineCliPlan({
      engine,
      settings,
      currentVersion: current,
      force: false,
      allowUncertified: true,
      historyDir: deps.markerDir,
      skipLatestCheck: true,
    });
    const { info } = computed;
    // 契约 336：回退替换窗口内保持权威读数，避免并发 engineCliVersionsGet 闪现「未安装」。
    if (isAuthoritativeInfo(info)) stableInfo.set(engine, info);

    if (cancelledEngines.has(engine)) {
      return {
        ok: false,
        engine,
        action: 'rollback',
        from: current,
        to: targetVersion,
        code: 'cancelled',
        message: L('已取消回退', 'Rollback cancelled'),
      };
    }

    const target = info.rollbackTargets?.find((t) => versionsMatch(t.version, targetVersion));
    if (!target) {
      return {
        ok: false,
        engine,
        action: 'rollback',
        from: current,
        to: targetVersion,
        code: 'not-upgradable',
        message: L(
          `当前无法自动回退到 ${targetVersion}（版本已变化或缺少回退来源）`,
          `Cannot automatically roll back to ${targetVersion} (version changed or rollback source unavailable)`,
        ),
      };
    }

    if (deps.gate.externalRunning?.(engine) === true) {
      log.warn('engine.update', 'rollback blocked: external host instance', {
        engine,
        from: current,
        to: target.version,
      });
      return {
        ok: false,
        engine,
        action: 'rollback',
        from: current,
        to: target.version,
        code: 'busy',
        reason: 'external-instance',
        message: L(
          '该引擎有一个在本次运行之外启动的实例正在运行。回退会替换它正在用的程序文件，请先关闭该实例再回退。',
          'An instance of this engine started outside this run is still running. Rolling back would replace the files it is using — close it first.',
        ),
      };
    }

    if (cancelledEngines.has(engine)) {
      return {
        ok: false,
        engine,
        action: 'rollback',
        from: current,
        to: target.version,
        code: 'cancelled',
        message: L('已取消回退', 'Rollback cancelled'),
      };
    }

    const blockingAfterPlan = busyForEngine(engine, deps.gate);
    if (blockingAfterPlan > 0) {
      return enqueue(engine, blockingAfterPlan, { rollbackTo: target.version }, blockersOf(deps.gate, engine));
    }

    if (target.method === 'npm' && (!info.package || !info.anchorRoot)) {
      return {
        ok: false,
        engine,
        action: 'rollback',
        from: current,
        to: target.version,
        code: 'not-upgradable',
        message: L('无法定位 npm 全局安装根，取消回退', 'Could not locate the npm global prefix; rollback aborted'),
      };
    }

    const npmPlan: NpmUpdatePlan | undefined =
      target.method === 'npm' && info.package && info.anchorRoot
        ? {
            engine,
            method: 'npm',
            package: info.package,
            from: current,
            to: target.version,
            prefix: info.anchorRoot,
            packageRoot: info.anchorRoot,
            ...(sanitizeEngineUpdateRegistry(settings.engineUpdateRegistry)
              ? { registry: sanitizeEngineUpdateRegistry(settings.engineUpdateRegistry) }
              : {}),
            command: target.command,
          }
        : undefined;

    const recoverInterruptedNpm = async (reason: string, forceRestore = false): Promise<void> => {
      if (!npmPlan) return;
      if (preRollbackBackup && !cancelledEngines.has(engine) && (forceRestore || (await hasBrokenNpmInstallState(preRollbackBackup)))) {
        try {
          await restoreNpmPackageBackup(preRollbackBackup, current);
          await cleanupNpmPackageBackup(preRollbackBackup);
          log.warn('engine.update', 'restored pre-rollback npm snapshot after interrupted rollback', {
            engine,
            package: npmPlan.package,
            restoredVersion: current,
            reason,
          });
          return;
        } catch (restoreErr) {
          log.warn('engine.update', 'failed to restore pre-rollback npm snapshot', {
            engine,
            package: npmPlan.package,
            reason,
            error: restoreErr instanceof Error ? restoreErr.message : String(restoreErr),
          });
        }
      }
      await cleanArboristPackageArtifacts({
        prefix: npmPlan.prefix,
        packageName: npmPlan.package,
        extraCommand: npmPlan.command,
        includeBrokenPackageRoot: true,
      }).catch(() => undefined);
    };

    const runRollbackCriticalSection = async (): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> => {
      aborters.set(engine, () => undefined);
      if (cancelledEngines.has(engine)) {
        return {
          ok: false,
          engine,
          action: 'rollback',
          from: current,
          to: target.version,
          code: 'cancelled',
          message: L('已取消回退', 'Rollback cancelled'),
        };
      }
      if (deps.gate.externalRunning?.(engine) === true) {
        log.warn('engine.update', 'rollback blocked: external host instance', {
          engine,
          from: current,
          to: target.version,
        });
        return {
          ok: false,
          engine,
          action: 'rollback',
          from: current,
          to: target.version,
          code: 'busy',
          reason: 'external-instance',
          message: L(
            '该引擎有一个在本次运行之外启动的实例正在运行。回退会替换它正在用的程序文件，请先关闭该实例再回退。',
            'An instance of this engine started outside this run is still running. Rolling back would replace the files it is using — close it first.',
          ),
        };
      }
      const blockingInLock = busyForEngine(engine, deps.gate);
      if (blockingInLock > 0) {
        return enqueue(engine, blockingInLock, { rollbackTo: target.version }, blockersOf(deps.gate, engine));
      }

      log.info('engine.update', 'engine CLI rollback started (user-initiated)', {
        engine,
        method: target.method,
        source: target.source,
        from: current,
        to: target.version,
      });

      emitProgress(engine, { phase: 'stopping', action: 'rollback' }, true);
      shouldInvalidate = true;
      await stopEngineFamily(engine, deps.gate);
      if (cancelledEngines.has(engine)) {
        return {
          ok: false,
          engine,
          action: 'rollback',
          from: current,
          to: target.version,
          code: 'cancelled',
          message: L('已取消回退', 'Rollback cancelled'),
        };
      }

      emitProgress(engine, { phase: 'installing', action: 'rollback', via: 'npm' }, true);

      if (target.method === 'npm' && npmPlan) {
        destructiveStarted = true;
        markInFlight(current, target.version, 'npm');
        preRollbackBackup = await createNpmPackageBackup(npmPlan);
        await cleanArboristPackageArtifacts({
          prefix: npmPlan.prefix,
          packageName: npmPlan.package,
          extraCommand: npmPlan.command,
          includeBrokenPackageRoot: true,
        }).catch(() => undefined);
        const run = await spawnNpmInstall(npmPlan, target.version).finally(() => aborters.delete(engine));
        if (run.res.timedOut) {
          await recoverInterruptedNpm('rollback-timeout');
          const mins = Math.max(1, Math.round(NPM_INSTALL_TIMEOUT_MS / 60_000));
          const stallMins = Math.max(1, Math.round(NPM_INSTALL_STALL_TIMEOUT_MS / 60_000));
          log.warn('engine.update', 'engine CLI rollback timed out', {
            engine,
            from: current,
            to: target.version,
            stalled: run.res.stalled === true,
            ...npmLogDiagForLog(run.logDiag),
          });
          return {
            ok: false,
            engine,
            action: 'rollback',
            from: current,
            to: target.version,
            code: 'npm-failed',
            message: formatNpmTimeoutMessage({
              action: 'rollback',
              stalled: run.res.stalled === true,
              stalledMinutes: stallMins,
              timeoutMinutes: mins,
              logDiag: run.logDiag,
            }),
          };
        }
        if (run.res.status !== 0) {
          await recoverInterruptedNpm('rollback-failed');
          const combined = `${run.res.stderr}\n${run.res.stdout}`;
          const detail = tail(run.res.stderr || run.res.stdout, FAILURE_TAIL_LINES);
          const registryHint = explainNpmFailure({
            stderr: combined,
            registry: npmPlan.registry || (await npmRegistryAsync()),
            packageName: npmPlan.package,
            target: target.version,
            prefix: npmPlan.prefix,
            allowScripts: npmAllowScripts(npmPlan.package, enginePlugin(engine)?.cliSpec),
          });
          const rawMessage = detail || run.res.error || L(`npm 退出码 ${run.res.status}`, `npm exited with code ${run.res.status}`);
          log.warn('engine.update', 'engine CLI npm rollback failed', {
            engine,
            from: current,
            to: target.version,
            status: run.res.status,
          });
          return {
            ok: false,
            engine,
            action: 'rollback',
            from: current,
            to: target.version,
            code: 'npm-failed',
            message: registryHint ? `${registryHint}\n\n${rawMessage}` : rawMessage,
          };
        }
      } else {
        const targetPath = info.anchorEntry;
        if (!targetPath || !target.backupPath) {
          return {
            ok: false,
            engine,
            action: 'rollback',
            from: current,
            to: target.version,
            code: 'updater-failed',
            message: L('本地备份路径不可用，无法自动恢复', 'Local backup path unavailable; cannot restore automatically'),
          };
        }
        destructiveStarted = true;
        markInFlight(current, target.version, 'direct-download');
        try {
          await restoreNativeBinaryBackup(targetPath, target.backupPath, target.version);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn('engine.update', 'engine CLI native backup restore failed', { engine, from: current, to: target.version }, err);
          return {
            ok: false,
            engine,
            action: 'rollback',
            from: current,
            to: target.version,
            code: 'updater-failed',
            message: L(`从本地备份恢复失败：${msg}`, `Failed to restore from local backup: ${msg}`),
          };
        }
      }

      emitProgress(engine, { phase: 'verifying', action: 'rollback' }, true);
      invalidateAllCliVersionProbes();
      invalidateEngineConfigVersionCache();
      clearPiCatalog();
      invalidateSelfCheckCache();

      let after = await deps.readCurrent(engine);
      if (!after) {
        // Newly restored binaries can cold-start timeout once right after extraction; retry once before reporting unreadable.
        invalidateAllCliVersionProbes();
        invalidateEngineConfigVersionCache();
        after = await deps.readCurrent(engine);
      }
      if (!after) {
        await recoverInterruptedNpm('rollback-unreadable', true);
        return {
          ok: false,
          engine,
          action: 'rollback',
          from: current,
          to: target.version,
          code: 'version-unchanged',
          reason: 'version-unreadable',
          message: L(
            '回退命令已执行，但回退后无法读取版本 —— CLI 可能无法启动。',
            'The rollback command ran, but the version is unreadable afterwards — the CLI may fail to start.',
          ),
        };
      }
      if (!versionsMatch(after, target.version)) {
        return {
          ok: false,
          engine,
          action: 'rollback',
          from: current,
          to: target.version,
          code: 'version-unchanged',
          reason: 'version-unchanged',
          message: L(
            `回退命令已执行，但版本为 ${after}（期望 ${target.version}）—— 可能被另一处安装遮蔽或备份版本不符。`,
            `The rollback command ran, but the detected version is ${after} (expected ${target.version}) — another install may be shadowing it or the backup version differs.`,
          ),
        };
      }

      await cleanupNpmPackageBackup(preRollbackBackup);
      if (npmPlan) {
        await cleanArboristPackageArtifacts({
          prefix: npmPlan.prefix,
          packageName: npmPlan.package,
          extraCommand: npmPlan.command,
          includeBrokenPackageRoot: false,
        }).catch(() => undefined);
      }
      recordObservedEngineVersion(engine, after);
      recordCliRollbackSuccess(deps.markerDir, { engine, from: current, to: after });
      emitProgress(engine, { phase: 'done', action: 'rollback' }, true);
      log.info('engine.update', 'engine CLI rollback finished', {
        engine,
        method: target.method,
        from: current,
        to: after,
      });
      succeeded = true;
      return { ok: true, engine, action: 'rollback', from: current, to: after };
    };

    const runLockedRollback = async (): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> => {
      // 锁顺序契约：globalCliUpdateSemaphore(1) -> withNpmPrefixLock(prefix)
      if (npmPlan) {
        return await withNpmPrefixLock(
          npmPlan.prefix,
          {
            isCancelled: () => cancelledEngines.has(engine),
            onWaitRegister: (cancelWait) => aborters.set(engine, cancelWait),
          },
          runRollbackCriticalSection,
        );
      }
      return await runRollbackCriticalSection();
    };
    try {
      return await runWithGlobalCliUpdateLock(engine, runLockedRollback);
    } catch (lockErr) {
      if (
        lockErr instanceof CliUpdateWaitCancelledError ||
        lockErr instanceof NpmPrefixWaitCancelledError ||
        cancelledEngines.has(engine)
      ) {
        return {
          ok: false,
          engine,
          action: 'rollback',
          from: current,
          to: target.version,
          code: 'cancelled',
          message: L('已取消回退', 'Rollback cancelled'),
        };
      }
      throw lockErr;
    }
  } catch (err) {
    log.warn('engine.update', 'engine CLI rollback threw', { engine, to: targetVersion }, err);
    return {
      ok: false,
      engine,
      action: 'rollback',
      to: targetVersion,
      code: 'updater-failed',
      reason: 'rollback-threw',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (succeeded || !destructiveStarted || cancelledEngines.has(engine)) {
      await cleanupNpmPackageBackup(preRollbackBackup);
    }
    running.delete(engine);
    rollingBack.delete(engine);
    aborters.delete(engine);
    cancelledEngines.delete(engine);
    endProgress(engine);
    if (deps.markerDir !== undefined && (destructiveStarted || succeeded)) {
      try {
        clearUpgradeMarker(deps.markerDir);
      } catch (err) {
        log.warn('engine.update', 'rollback marker clear failed', { engine, error: String(err) });
      }
    }
    stableInfo.delete(engine);
    if (!succeeded && shouldInvalidate) {
      invalidateAllCliVersionProbes();
      invalidateEngineConfigVersionCache();
      clearPiCatalog();
      invalidateSelfCheckCache();
    }
  }
}
