/**
 * probeCustomAcp — 通用自定义 ACP 引擎双模式显式连通性探针。
 *
 * 模式：
 *  - `handshake`：仅执行 `initialize`（零外部模型/会话副作用），区分 `initialized` / `unsupported` / `not-found` / `spawn-failed`；
 *  - `session`：在 `initialize` 后显式尝试 `session/new`，区分 `session-ready` 与 `-32000 auth-required`。
 *
 * 安全红线：绝不透传明文 env，所有错误与 stderr 均经 `createCustomAcpRedactor` 脱敏。
 */

import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import type { CustomAcpProbeResult } from '@shared/customAcp';
import { findCatalogPresetById } from '@shared/customAcpCatalog';
import { customAcpProfileStore, type CustomAcpProfileStore } from '../../config/customAcpProfileStore';
import { log } from '../../log/logger';
import { ACP_METHOD } from '../acp/acpChannel';
import { acpInitialize } from '../acp/acpHandshake';
import { spawnAcpProcess, type AcpProcessExitInfo } from '../acp/acpProcess';
import { buildCustomAcpSpawnEnv, createCustomAcpRedactor } from './acpEnv';
import {
  classifyCustomAcpError,
  deriveCustomAcpModelAndEffort,
  parseCustomAcpConfigOptions,
  parseCustomAcpInitialize,
  parseCustomAcpSessionOpen,
  parseSessionUpdateParams,
  type ParsedCustomAcpConfigOption,
} from './dialect/jsonRpc';
import { NdjsonAcpChannel } from './ndjsonAcpChannel';

export interface ProbeCustomAcpOptions {
  readonly store?: CustomAcpProfileStore;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly exitDrainTimeoutMs?: number;
  readonly lateCatalogWait?: boolean;
  readonly lateCatalogWaitMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 25_000;
const DEFAULT_EXIT_DRAIN_TIMEOUT_MS = 1_500;
const DEFAULT_LATE_CATALOG_WAIT_MS = 3_000;
const PROBE_SESSION_CLOSE_TIMEOUT_MS = 1_500;
const PROBE_PIPE_DESTROY_GRACE_MS = 1_200;
const MAX_NON_JSON_STDOUT_LINES = 8;
const MAX_STDERR_SUMMARY_CHARS = 1_500;

function mergeProbeConfigOptions(
  base: readonly ParsedCustomAcpConfigOption[],
  incoming: readonly ParsedCustomAcpConfigOption[] | undefined,
): ParsedCustomAcpConfigOption[] {
  if (!incoming || incoming.length === 0) return [...base];
  if (base.length === 0) return [...incoming];
  const incomingIds = new Set(incoming.map((o) => o.id));
  return [...incoming, ...base.filter((o) => !incomingIds.has(o.id))];
}

function formatProbeErrorMessage(
  baseMessage: string,
  exitInfo: AcpProcessExitInfo | undefined,
  stderrSummary?: string,
): string {
  if (exitInfo?.error?.message && baseMessage === 'ACP stdout stream ended') {
    return exitInfo.error.message;
  }
  if (baseMessage !== 'ACP stdout stream ended') return baseMessage;
  const firstStderrLine = stderrSummary
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.slice(0, 240);
  if (exitInfo?.code === 127 && /github copilot cli was not found/i.test(stderrSummary ?? '')) {
    return 'GitHub Copilot CLI is not installed (exit code 127). Install via `npm i -g @github/copilot` or see https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli, then rescan and select the real CLI path.';
  }
  const suffix =
    exitInfo?.code !== null && exitInfo?.code !== undefined
      ? ` (exit code ${exitInfo.code})`
      : exitInfo?.signal
        ? ` (signal ${exitInfo.signal})`
        : '';
  return firstStderrLine ? `${baseMessage}${suffix}: ${firstStderrLine}` : `${baseMessage}${suffix}`;
}

export async function probeCustomAcpProfile(
  profileId: string,
  mode: 'handshake' | 'session',
  opts: ProbeCustomAcpOptions = {},
): Promise<CustomAcpProbeResult> {
  const store = opts.store ?? customAcpProfileStore;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const exitDrainTimeoutMs = opts.exitDrainTimeoutMs ?? DEFAULT_EXIT_DRAIN_TIMEOUT_MS;
  const startedAt = Date.now();
  const checkedAt = startedAt;
  const resolved = store.resolveForSpawn(profileId, { allowDisabled: true });
  if (!resolved.ok) {
    const status =
      resolved.code === 'not-found'
        ? 'not-found'
        : resolved.code === 'needs-rebind'
          ? 'needs-rebind'
          : resolved.code === 'deleted'
            ? 'deleted'
            : 'spawn-failed';
    log.warn('engine.acp-custom', 'custom ACP probe resolve failed', {
      profileId,
      mode,
      status,
      code: resolved.code,
      error: resolved.message,
    });
    const result: CustomAcpProbeResult = {
      profileId,
      mode,
      status,
      error: resolved.message,
      checkedAt,
    };
    if (status !== 'deleted') {
      await store.updateProbeResult(result, store.getProfile(profileId)?.configRevision, store.getProfile(profileId)?.generation);
    }
    return result;
  }

  const redact = createCustomAcpRedactor(Object.values(resolved.decryptedEnv));
  let probeCwd = tmpdir();
  if (opts.cwd) {
    try {
      await access(opts.cwd);
      probeCwd = opts.cwd;
    } catch {
      /* fallback to tmpdir */
    }
  }
  const env = buildCustomAcpSpawnEnv({
    decryptedEnv: resolved.decryptedEnv,
    usesElectronNode: resolved.usesElectronNode,
  });
  // 探针期大小写不敏感默认叠 NO_BROWSER=true，防止未登录 CLI 弹出浏览器阻塞探针。
  if (!Object.keys(env).some((key) => key.toUpperCase() === 'NO_BROWSER')) {
    env.NO_BROWSER = 'true';
  }

  const deadlineAt = startedAt + timeoutMs;
  const remainingMs = (): number => deadlineAt - Date.now();

  let exitInfo: AcpProcessExitInfo | undefined;
  let channel: NdjsonAcpChannel | undefined;
  let channelClosed = false;
  let closingExpected = false;
  let exitLogged = false;
  const nonJsonStdoutTail: string[] = [];
  let earlyConfigOptions: ParsedCustomAcpConfigOption[] = [];
  let lateConfigOptions: ParsedCustomAcpConfigOption[] = [];
  let sessionOpened = false;
  let openedModels: ReturnType<typeof parseCustomAcpSessionOpen>['models'];
  let openedBaseConfigOptions: ParsedCustomAcpConfigOption[] = [];
  let lateCatalogWaiter: (() => void) | undefined;

  const proc = spawnAcpProcess({
    command: resolved.spawnSpec.command,
    args: resolved.spawnSpec.args,
    cwd: probeCwd,
    env,
    shell: false,
    rawStdioOnly: true,
    destroyPipesAfterExitGraceMs: PROBE_PIPE_DESTROY_GRACE_MS,
    redactStderrLine: redact,
    logScope: 'engine.acp-custom',
    onExit: (info) => {
      exitInfo = info;
      const errMsg = info.error?.message ?? `Process exited (code=${String(info.code)}, signal=${String(info.signal)})`;
      channel?.notifyProcessExit(new Error(redact(errMsg)));
    },
  });

  log.info('engine.acp-custom', 'custom ACP probe spawn', {
    profileId,
    mode,
    pid: proc.pid,
    command: redact(resolved.spawnSpec.command),
    entry: redact(resolved.realPath),
    argCount: resolved.profile.args.length,
    runtimeSource: resolved.runtimeSource,
    usesElectronNode: resolved.usesElectronNode,
    unwrapped: resolved.spawnSpec.unwrapped,
  });

  const logExitOnce = (info: AcpProcessExitInfo | undefined, expected: boolean): void => {
    if (exitLogged || !info) return;
    exitLogged = true;
    const summaryTail = info.stderrTail.length > 0 ? redact(info.stderrTail.slice(-6).join('\n')).slice(0, 500) : undefined;
    const payload = {
      profileId,
      mode,
      pid: proc.pid,
      code: info.code,
      signal: info.signal,
      durationMs: Date.now() - startedAt,
      expected,
      ...(info.error ? { spawnError: redact(info.error.message).slice(0, 300) } : {}),
      ...(!expected && summaryTail ? { stderrTail: summaryTail } : {}),
    };
    if (expected) {
      log.info('engine.acp-custom', 'custom ACP probe process exited', payload);
    } else {
      log.warn('engine.acp-custom', 'custom ACP probe process exited unexpectedly', payload);
    }
  };

  if (!proc.child) {
    await proc.dispose();
    const result: CustomAcpProbeResult = {
      profileId,
      mode,
      status: 'spawn-failed',
      error: 'Failed to open child stdio pipes',
      checkedAt,
    };
    log.warn('engine.acp-custom', 'custom ACP probe failed', {
      profileId,
      mode,
      status: result.status,
      durationMs: Date.now() - startedAt,
      runtimeSource: resolved.runtimeSource,
      error: result.error,
    });
    await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
    return result;
  }

  channel = new NdjsonAcpChannel({
    stdin: proc.child.stdin,
    stdout: proc.child.stdout,
    close: () => proc.dispose(),
    logScope: 'engine.acp-custom',
    redact,
    onNonJsonLine: (line) => {
      if (!line.trim()) return;
      nonJsonStdoutTail.push(line);
      if (nonJsonStdoutTail.length > MAX_NON_JSON_STDOUT_LINES) nonJsonStdoutTail.shift();
    },
    onClosed: () => {
      channelClosed = true;
      lateCatalogWaiter?.();
    },
  });

  // 在 initialize 之前注册 session/update，区分早到（opened 优先）与晚到（晚到推送覆盖 opened）（H10）。
  channel.onRequest(ACP_METHOD.sessionUpdate, (params) => {
    const parsed = parseSessionUpdateParams(params);
    if (!parsed.update || parsed.update.sessionUpdate !== 'config_option_update') return;
    if (!Array.isArray(parsed.update.configOptions)) return;
    const next = parseCustomAcpConfigOptions(parsed.update.configOptions);
    if (next.length === 0) return;
    if (!sessionOpened) {
      earlyConfigOptions = mergeProbeConfigOptions(earlyConfigOptions, next);
      return;
    }
    lateConfigOptions = mergeProbeConfigOptions(lateConfigOptions, next);
    if (lateCatalogWaiter) {
      const merged = mergeProbeConfigOptions(openedBaseConfigOptions, lateConfigOptions);
      const nextDerived = deriveCustomAcpModelAndEffort({ models: openedModels, configOptions: merged });
      if ((nextDerived.model?.available.length ?? 0) > 0) {
        lateCatalogWaiter();
      }
    }
  });

  const collectFailureDiagnostics = async (
    shouldWaitForExit: boolean,
  ): Promise<{ exit?: AcpProcessExitInfo; stderrSummary?: string }> => {
    const drained = shouldWaitForExit
      ? (await proc.waitForExitAndDrain?.(exitDrainTimeoutMs)) ?? exitInfo
      : exitInfo;
    if (drained) {
      exitInfo = drained;
      logExitOnce(drained, false);
    }
    const tail = drained?.stderrTail?.length ? drained.stderrTail : proc.stderrTail;
    if (tail.length > 0) {
      return {
        exit: drained,
        stderrSummary: redact(tail.slice(-12).join('\n')).slice(0, MAX_STDERR_SUMMARY_CHARS),
      };
    }
    if (nonJsonStdoutTail.length > 0) {
      return {
        exit: drained,
        stderrSummary: redact(`[stdout] ${nonJsonStdoutTail.join('\n')}`).slice(0, MAX_STDERR_SUMMARY_CHARS),
      };
    }
    return { exit: drained };
  };

  let protocolMismatch = false;
  try {
    const initTimeout = remainingMs();
    if (initTimeout <= 0) {
      throw new Error(`ACP initialize timed out after ${timeoutMs}ms`);
    }
    const init = await acpInitialize(channel, {
      protocolVersion: 1,
      expectedProtocolVersion: 1,
      timeoutMs: initTimeout,
      clientInfo: { name: 'CyberSlots', version: '1.0.0' },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      onProtocolMismatch: (actual) => {
        protocolMismatch = true;
        return new Error(`Unsupported ACP protocol version: ${String(actual)} (expected 1)`);
      },
    });
    const parsedInit = parseCustomAcpInitialize(init.raw);

    if (mode === 'handshake') {
      const result: CustomAcpProbeResult = {
        profileId,
        mode,
        status: 'initialized',
        protocolVersion: parsedInit.protocolVersion,
        ...(parsedInit.agentName ? { agentName: parsedInit.agentName } : {}),
        ...(parsedInit.agentVersion ? { agentVersion: parsedInit.agentVersion } : {}),
        supportsLoadSession: parsedInit.supportsLoadSession,
        supportsResumeSession: parsedInit.supportsResumeSession,
        supportsImagePrompt: parsedInit.supportsImagePrompt,
        checkedAt,
      };
      log.info('engine.acp-custom', 'custom ACP probe finished', {
        profileId,
        mode,
        status: result.status,
        durationMs: Date.now() - startedAt,
        runtimeSource: resolved.runtimeSource,
        agentName: result.agentName,
        agentVersion: result.agentVersion,
      });
      await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
      return result;
    }

    try {
      const openTimeout = remainingMs();
      if (openTimeout <= 0) {
        throw new Error(`ACP session/new timed out after ${timeoutMs}ms`);
      }
      const openRaw = await channel.request(ACP_METHOD.sessionNew, { cwd: probeCwd, mcpServers: [] }, openTimeout);
      const opened = parseCustomAcpSessionOpen(openRaw);
      if (!opened.sessionId) {
        throw new Error('ACP session/new response did not include sessionId');
      }
      sessionOpened = true;
      openedModels = opened.models;
      openedBaseConfigOptions = mergeProbeConfigOptions(earlyConfigOptions, opened.configOptions);
      let mergedConfigOptions = mergeProbeConfigOptions(openedBaseConfigOptions, lateConfigOptions);
      let derived = deriveCustomAcpModelAndEffort({
        models: opened.models,
        configOptions: mergedConfigOptions,
      });

      const wantLateWait = opts.lateCatalogWait ?? findCatalogPresetById(resolved.profile.id)?.lateCatalogWait === true;
      const lateWaitBudget = remainingMs();
      if (wantLateWait && (derived.model?.available.length ?? 0) === 0 && !channelClosed && lateWaitBudget > 0) {
        const waitMs = Math.min(opts.lateCatalogWaitMs ?? DEFAULT_LATE_CATALOG_WAIT_MS, lateWaitBudget);
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            lateCatalogWaiter = undefined;
            resolve();
          };
          const timer = setTimeout(done, waitMs);
          timer.unref?.();
          lateCatalogWaiter = done;
        });
        mergedConfigOptions = mergeProbeConfigOptions(openedBaseConfigOptions, lateConfigOptions);
        derived = deriveCustomAcpModelAndEffort({
          models: opened.models,
          configOptions: mergedConfigOptions,
        });
      }

      const closeBudget = remainingMs();
      if (parsedInit.supportsCloseSession && opened.sessionId && !channelClosed && closeBudget > 0) {
        await channel
          .request(
            ACP_METHOD.sessionClose,
            { sessionId: opened.sessionId },
            Math.min(PROBE_SESSION_CLOSE_TIMEOUT_MS, closeBudget),
          )
          .catch(() => undefined);
      }

      const result: CustomAcpProbeResult = {
        profileId,
        mode,
        status: 'session-ready',
        protocolVersion: parsedInit.protocolVersion,
        ...(parsedInit.agentName ? { agentName: parsedInit.agentName } : {}),
        ...(parsedInit.agentVersion ? { agentVersion: parsedInit.agentVersion } : {}),
        supportsLoadSession: parsedInit.supportsLoadSession,
        supportsResumeSession: parsedInit.supportsResumeSession,
        supportsImagePrompt: parsedInit.supportsImagePrompt,
        ...(derived.model ? { modelCount: derived.model.available.length || (derived.model.current ? 1 : 0) } : {}),
        ...(derived.model?.current ? { currentModel: derived.model.current } : {}),
        ...(derived.model?.optionsMeta.length ? { availableModels: derived.model.optionsMeta.slice(0, 200) } : {}),
        ...(derived.effort ? { effortOptions: derived.effort.available, currentEffort: derived.effort.current } : {}),
        checkedAt,
      };
      log.info('engine.acp-custom', 'custom ACP probe finished', {
        profileId,
        mode,
        status: result.status,
        durationMs: Date.now() - startedAt,
        runtimeSource: resolved.runtimeSource,
        agentName: result.agentName,
        modelCount: result.modelCount ?? 0,
      });
      await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
      return result;
    } catch (sessionErr) {
      const classified = classifyCustomAcpError(sessionErr);
      const diag = await collectFailureDiagnostics(!classified.isAuthRequired && (channelClosed || proc.exited === true));
      const errorMessage = redact(formatProbeErrorMessage(classified.message, diag.exit, diag.stderrSummary));
      const result: CustomAcpProbeResult = {
        profileId,
        mode,
        status: classified.isAuthRequired ? 'auth-required' : 'spawn-failed',
        protocolVersion: parsedInit.protocolVersion,
        ...(parsedInit.agentName ? { agentName: parsedInit.agentName } : {}),
        ...(parsedInit.agentVersion ? { agentVersion: parsedInit.agentVersion } : {}),
        supportsLoadSession: parsedInit.supportsLoadSession,
        supportsResumeSession: parsedInit.supportsResumeSession,
        supportsImagePrompt: parsedInit.supportsImagePrompt,
        error: errorMessage,
        ...(diag.exit ? { exitCode: diag.exit.code, exitSignal: diag.exit.signal } : {}),
        ...(diag.stderrSummary ? { stderrSummary: diag.stderrSummary } : {}),
        checkedAt,
      };
      log.warn('engine.acp-custom', 'custom ACP probe failed', {
        profileId,
        mode,
        status: result.status,
        durationMs: Date.now() - startedAt,
        runtimeSource: resolved.runtimeSource,
        exitCode: diag.exit?.code,
        exitSignal: diag.exit?.signal,
        error: errorMessage.slice(0, 300),
        hasStderr: Boolean(diag.stderrSummary),
      });
      await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
      return result;
    }
  } catch (err) {
    const classified = classifyCustomAcpError(err);
    const diag = await collectFailureDiagnostics(
      !protocolMismatch && !classified.isAuthRequired && (channelClosed || proc.exited === true),
    );
    const errorMessage = redact(formatProbeErrorMessage(classified.message, diag.exit, diag.stderrSummary));
    const result: CustomAcpProbeResult = {
      profileId,
      mode,
      status: protocolMismatch
        ? 'unsupported'
        : classified.isAuthRequired
          ? 'auth-required'
          : 'spawn-failed',
      error: errorMessage,
      ...(diag.exit ? { exitCode: diag.exit.code, exitSignal: diag.exit.signal } : {}),
      ...(diag.stderrSummary ? { stderrSummary: diag.stderrSummary } : {}),
      checkedAt,
    };
    log.warn('engine.acp-custom', 'custom ACP probe failed', {
      profileId,
      mode,
      status: result.status,
      durationMs: Date.now() - startedAt,
      runtimeSource: resolved.runtimeSource,
      exitCode: diag.exit?.code,
      exitSignal: diag.exit?.signal,
      error: errorMessage.slice(0, 300),
      hasStderr: Boolean(diag.stderrSummary),
    });
    await store.updateProbeResult(result, resolved.profile.configRevision, resolved.profile.generation);
    return result;
  } finally {
    closingExpected = true;
    await channel.close().catch(() => undefined);
    const finalExit = (await proc.waitForExitAndDrain?.(300)) ?? exitInfo;
    logExitOnce(finalExit, closingExpected);
  }
}
