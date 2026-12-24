/**
 * cliUpdatePlan —— 引擎 CLI 升级计划推导（native/self vs npm 全局锚定）。
 * 从 engineCliUpdate.ts 抽出。
 */
import { basename } from 'node:path';

import type { EngineCliVersionInfo } from '@shared/types';
import { certifiedVersionList, latestTestedVersion } from '@shared/engineCertification';
import { registryHost, sanitizeEngineUpdateRegistry } from '@shared/engineDefaults';
import { L } from '../i18n';
import { isSamePath } from '../util/pathFlavor';
import { classifyEntry, normalizeInstallType, type CliInstallType } from './cliInstallType';
import {
  anchorCandidates,
  checkSelfUpdate,
  latestFor,
  locateAnchorViaShim,
  locateNpmAnchor,
  npmGlobalPrefixAsync,
  npmRegistryAsync,
} from './cliUpdateDiscovery';
import { computeRollbackTargets, readEngineCliHistoryEntry } from './cliUpdateHistory';
import {
  DEFAULT_SELF_UPDATE_TIMEOUT_MS,
  recordObservedEngineVersion,
  SELF_UPDATE_STALL_TIMEOUT_MS,
  type EngineCliPlanInternal,
  type PlanInput,
} from './cliUpdateState';
import { resolveUpdateTarget } from './engineCliUpdatePolicy';
import { compareVersions, newestNpmPackage } from './npmGlobal';
import { enginePlugin, type EngineCliSpec, type ResolvedCliSpec as ResolvedSpec } from './plugins';
import { compareSemver, parseSemver } from './semver';

function isDifferentVersion(a: string | undefined, b: string | undefined): boolean {
  if (!a) return false;
  if (!b) return true;
  if (parseSemver(a) && parseSemver(b)) return compareSemver(a, b) !== 0;
  return a.trim() !== b.trim();
}

function installTypeOf(resolved: ResolvedSpec): CliInstallType {
  const explicit = normalizeInstallType(resolved.installType);
  if (explicit) return explicit;
  if (resolved.managedRoot) return 'npm';
  for (const p of [resolved.command, ...resolved.args]) {
    if (p && classifyEntry(p) === 'npm') return 'npm';
  }
  if (resolved.shell || classifyEntry(resolved.command) === 'path') return 'path';
  return 'native';
}

function isNodeDriven(resolved: ResolvedSpec): boolean {
  if (resolved.command === process.execPath) return true;
  const base = basename(resolved.command).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

function displayCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

export function npmAllowScripts(packageName: string, spec: EngineCliSpec | undefined): string {
  return [packageName, ...(spec?.allowScripts ?? [])].join(',');
}

export function npmInstallTarget(_spec: EngineCliSpec | undefined, target: string | undefined): string {
  return target ?? 'latest';
}

function versionState(
  latest: string | undefined,
  current: string | undefined,
): EngineCliVersionInfo['state'] {
  if (!latest || !current) return latest && !current ? 'not-installed' : 'unknown';
  const cmp = compareVersions(latest, current);
  return cmp > 0 ? 'outdated' : cmp < 0 ? 'ahead' : 'current';
}

function aheadReason(registry: string, distTag?: string): string {
  const host = registryHost(registry) ?? registry;
  const tag = distTag ?? 'latest';
  if (registry === 'https://registry.npmjs.org') {
    return L(
      `更新源（${host}）报告的 ${tag} 低于本机版本：当前本机可能安装了预发布或更高版本。`,
      `The registry (${host}) reports a lower ${tag} version than installed: a pre-release or newer build may be installed locally.`,
    );
  }
  return L(
    `更新源（${host}）报告的 ${tag} 低于本机版本：通常是该源尚未同步新版本，不是本机装错。可更换更新源复核。`,
    `The registry (${host}) reports a lower ${tag} version than installed: this mirror is usually behind upstream, not a local install error. Switch the update registry to re-check.`,
  );
}

async function computeSelfPlan(
  input: PlanInput,
  spec: EngineCliSpec,
  resolved: ResolvedSpec,
  installType: CliInstallType,
  base: EngineCliVersionInfo,
): Promise<EngineCliPlanInternal> {
  const { engine, currentVersion, force, skipLatestCheck } = input;
  const updater = spec.selfUpdater!;
  const check = skipLatestCheck ? undefined : await checkSelfUpdate(engine, spec, resolved, force);
  const checkCurrent = check?.current;
  const current =
    checkCurrent && currentVersion
      ? compareVersions(currentVersion, checkCurrent) >= 0
        ? currentVersion
        : checkCurrent
      : (checkCurrent ?? currentVersion);
  recordObservedEngineVersion(engine, current);
  const latest = check?.latest;
  const certifiedList = certifiedVersionList(engine);
  const target = resolveUpdateTarget({
    latest,
    current,
    certified: certifiedList,
    allowUncertified: input.allowUncertified === true,
    pinnable: false,
  });
  const channel: EngineCliVersionInfo['channel'] = installType === 'native' ? 'native' : 'path';
  const updateCommand = displayCommand(resolved.command, [...resolved.args, ...updater.updateArgs]);

  if (!current && !check && installType !== 'native') {
    return {
      info: {
        ...base,
        current: undefined,
        state: 'unmanaged',
        channel: 'path',
        reason: L(
          '未探到版本（当前经 PATH 解析），无法确认安装状态',
          'No version detected (resolved via PATH); installation state cannot be confirmed',
        ),
      },
    };
  }

  let state: EngineCliVersionInfo['state'];
  if (!current && !check) {
    state = 'delegated';
  } else if (check?.hasUpdate === true) {
    state = latest && current ? versionState(latest, current) : 'outdated';
  } else if (check?.hasUpdate === false) {
    state = latest && current ? versionState(latest, current) : 'current';
  } else {
    state = 'delegated';
  }

  const anchorEntry =
    resolved.command === process.execPath
      ? resolved.args.find((a) => /[\\/]/.test(a))
      : /[\\/]/.test(resolved.command)
        ? resolved.command
        : undefined;
  const historyEntry = readEngineCliHistoryEntry(input.historyDir, engine);
  const rollbackTargets =
    installType === 'native' && anchorEntry
      ? computeRollbackTargets({
          engine,
          currentVersion: current,
          method: 'self',
          nativeTargetPath: anchorEntry,
          historyEntry,
        })
      : [];
  const rolledBackFrom =
    historyEntry?.rolledBackFrom && isDifferentVersion(historyEntry.rolledBackFrom, current)
      ? historyEntry.rolledBackFrom
      : undefined;

  const info: EngineCliVersionInfo = {
    ...base,
    current,
    latest,
    state,
    channel,
    certified: target.certified,
    anchorEntry,
    updateMethod: 'self',
    updateCommand,
    resumable: !!updater.resumable && installType === 'native' && !!latest,
    ...(rollbackTargets.length > 0 ? { rollbackTargets } : {}),
    ...(rolledBackFrom ? { rolledBackFrom } : {}),
  };
  if (state !== 'outdated' && state !== 'delegated') return { info };

  return {
    info,
    plan: {
      engine,
      method: 'self',
      from: current,
      to: target.to,
      command: updateCommand,
      certified: target.certified,
    },
    exec: {
      method: 'self',
      command: resolved.command,
      args: [...resolved.args, ...updater.updateArgs],
      shell: resolved.shell,
      timeoutMs: updater.timeoutMs ?? DEFAULT_SELF_UPDATE_TIMEOUT_MS,
      stallTimeoutMs:
        updater.stallTimeoutMs ??
        (updater.resumable ? SELF_UPDATE_STALL_TIMEOUT_MS : 10 * 60_000),
      prependCommandDir: updater.prependCommandDir,
    },
  };
}

export async function computeEngineCliPlan(input: PlanInput): Promise<EngineCliPlanInternal> {
  const { engine, settings, currentVersion, installed, force } = input;
  recordObservedEngineVersion(engine, currentVersion);
  const spec = enginePlugin(engine)?.cliSpec;
  const currentError = !currentVersion ? spec?.versionError?.() : undefined;
  const testedVersion = latestTestedVersion(engine);
  const base: EngineCliVersionInfo = {
    engine,
    current: currentVersion,
    state: 'unknown',
    channel: 'unknown',
    ...(testedVersion ? { testedVersion } : {}),
    ...(currentError ? { reason: currentError } : {}),
  };

  if (!spec) {
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('本程序不代为升级该引擎', 'This app does not upgrade this engine'),
      },
    };
  }
  if (installed === false && !currentVersion && !currentError) {
    return {
      info: {
        ...base,
        current: undefined,
        state: 'not-installed',
        channel: 'unknown',
      },
    };
  }

  let resolved: ResolvedSpec;
  try {
    resolved = spec.resolveAsync ? await spec.resolveAsync(settings) : spec.resolve(settings);
  } catch {
    return { info: base };
  }

  const installType = installTypeOf(resolved);

  if (installType === 'bundled') {
    return {
      info: {
        ...base,
        state: 'unmanaged',
        // 避免展示「原生安装」与契约 437（原生形态须委托厂商更新器）冲突；说明文案标明归桌面客户端托管。
        channel: 'unknown',
        anchorEntry: /[\\/]/.test(resolved.command) ? resolved.command : undefined,
        reason: L(
          '由桌面客户端内置管理，本程序不代为升级；请通过桌面客户端更新或安装独立 CLI',
          'Bundled with the desktop client and managed by it; not upgraded by this app. Update via the desktop client or install the standalone CLI.',
        ),
      },
    };
  }

  if (installType === 'native') {
    if (isNodeDriven(resolved)) {
      return {
        info: {
          ...base,
          state: 'unmanaged',
          channel: 'native',
          reason: L('自定义 JS 入口（源码检出），本程序不代为升级', 'Custom JS entry (source checkout); not upgraded by this app'),
        },
      };
    }
    if (spec.selfUpdater) return computeSelfPlan(input, spec, resolved, installType, base);
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('原生安装（未声明自带更新器），本程序不代为升级', 'Native install without a self-updater; not upgraded by this app'),
      },
    };
  }

  const anchor =
    locateNpmAnchor(anchorCandidates(resolved)) ?? locateAnchorViaShim(resolved.command, spec.npmPackage);

  if (!anchor && installType === 'path') {
    if (spec.selfUpdater && !isNodeDriven(resolved)) {
      return computeSelfPlan(input, spec, resolved, installType, base);
    }
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'path',
        reason: L('未定位到 npm 全局安装（当前经 PATH 解析），无法确定升级目标', 'No npm global install located (resolved via PATH); the upgrade target cannot be determined'),
      },
    };
  }

  const packageName = anchor?.packageName ?? spec.npmPackage;
  if (!packageName) {
    return { info: { ...base, state: 'unmanaged', channel: 'native' } };
  }

  const overrideRegistry = sanitizeEngineUpdateRegistry(settings.engineUpdateRegistry);
  const latestLookup = input.skipLatestCheck
    ? { value: undefined, error: undefined }
    : await latestFor(packageName, force, spec.distTag, overrideRegistry);
  const activeRegistry = overrideRegistry || (await npmRegistryAsync());
  const latest = latestLookup.value;
  const latestError = latestLookup.error;
  const certifiedList = certifiedVersionList(engine);
  const target = resolveUpdateTarget({
    latest,
    current: currentVersion,
    certified: certifiedList,
    allowUncertified: input.allowUncertified === true,
  });

  if (!anchor) {
    const fallback = newestNpmPackage(packageName);
    return {
      info: {
        ...base,
        latest,
        registry: activeRegistry,
        state: 'unmanaged',
        channel: 'path',
        package: packageName,
        anchorEntry: fallback?.packageRoot,
        reason: L('未定位到 npm 全局安装（当前经 PATH 解析），无法确定升级目标', 'No npm global install located (resolved via PATH); the upgrade target cannot be determined'),
      },
    };
  }

  const globalPrefix = await npmGlobalPrefixAsync();
  const state: EngineCliVersionInfo['state'] =
    !currentVersion && anchor
      ? 'unknown'
      : currentVersion && !latest && latestError
        ? 'check-failed'
        : versionState(target.to ?? latest, currentVersion);

  if (!globalPrefix) {
    return {
      info: {
        ...base,
        latest,
        registry: activeRegistry,
        state: 'unmanaged',
        channel: 'unknown',
        package: packageName,
        anchorRoot: anchor.prefix,
        anchorEntry: anchor.entry,
        reason: L(
          '无法读取 npm 全局根（npm prefix -g 失败），无法确认升级目标；修复 npm/PATH 后点「检查更新」重试',
          'Could not read the npm global root (npm prefix -g failed), so the upgrade target cannot be confirmed. Fix npm/PATH and retry with "Check for updates".',
        ),
      },
    };
  }

  if (!isSamePath(globalPrefix, anchor.prefix)) {
    return {
      info: {
        ...base,
        latest,
        registry: activeRegistry,
        state: 'unmanaged',
        channel: 'npm-external',
        package: packageName,
        anchorRoot: anchor.prefix,
        anchorEntry: anchor.entry,
        reason: L(
          `安装位置不在 npm 全局根（${anchor.prefix}），本程序不代为升级`,
          `Installed outside the npm global root (${anchor.prefix}); not upgraded by this app`,
        ),
      },
    };
  }

  const registryArg = overrideRegistry ? ` --registry=${overrideRegistry}` : '';
  const formatNpmCommand = (ver: string | undefined): string =>
    `npm install -g --prefix "${anchor.prefix}" --allow-scripts=${npmAllowScripts(packageName, spec)}${registryArg} ${packageName}@${npmInstallTarget(spec, ver)}`;
  const updateCommand = formatNpmCommand(target.to);
  const historyEntry = readEngineCliHistoryEntry(input.historyDir, engine);
  const rollbackTargets = computeRollbackTargets({
    engine,
    currentVersion,
    method: 'npm',
    formatNpmCommand,
    historyEntry,
  });
  const rolledBackFrom =
    historyEntry?.rolledBackFrom && isDifferentVersion(historyEntry.rolledBackFrom, currentVersion)
      ? historyEntry.rolledBackFrom
      : undefined;
  const reason =
    state === 'check-failed'
      ? L(
          `已安装，更新检查失败（${latestError}）`,
          `Installed, but the update check failed (${latestError})`,
        )
      : state === 'ahead'
        ? aheadReason(activeRegistry, spec.distTag)
        : undefined;
  const info: EngineCliVersionInfo = {
    ...base,
    latest,
    state,
    channel: packageName === '@oh-my-pi/pi-coding-agent' ? 'npm-bun' : 'npm',
    package: packageName,
    registry: activeRegistry,
    anchorRoot: anchor.prefix,
    anchorEntry: anchor.entry,
    updateMethod: 'npm',
    updateCommand,
    certified: target.certified,
    ...(rollbackTargets.length > 0 ? { rollbackTargets } : {}),
    ...(rolledBackFrom ? { rolledBackFrom } : {}),
    ...(reason ? { reason } : {}),
  };

  if (state !== 'outdated' || target.to === undefined) return { info };

  return {
    info,
    plan: {
      engine,
      method: 'npm',
      package: packageName,
      from: currentVersion,
      to: target.to,
      prefix: anchor.prefix,
      packageRoot: anchor.packageRoot,
      ...(overrideRegistry ? { registry: overrideRegistry } : {}),
      command: updateCommand,
      certified: target.certified,
    },
  };
}
