/**
 * Antigravity 预热请求执行器 — 通过隔离账号环境起一次性只读无文件工具的 ACP 进程，
 * 在单进程内按通道依次切换目标模型与思考深度并发送极简预热词，触发服务端周限额计时器，
 * 同时顺带提取并缓存可用模型目录，避免额外起探测进程。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import { type SessionConfigOption } from '@agentclientprotocol/sdk';

import {
  antigravityCanonicalModelId,
  antigravityChannelForModel,
  antigravityEffortFromModelId,
  type AntigravityQuotaChannel,
} from '@shared/antigravity';
import { isWarmupModelCompatibleWithChannel } from '@shared/antigravityWarmup';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { detectTransientAuthNetworkError } from '../../providers/antigravity/accountCliLog';
import type { AntigravityAccountEnvironment } from '../../providers/antigravity/accountEnvironment';
import {
  DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
  parseAntigravityQuotaResetMs,
} from '../../providers/antigravity/antigravityQuota';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import {
  rememberAntigravityCatalog,
  rememberAntigravityCatalogTier,
  setAntigravityCatalogAuthority,
} from './antigravityCatalog';
import {
  canonicalModelOptions,
  extractAntigravityCatalogFromSession,
  fallbackModelOptions,
} from './antigravityCatalogProbe';
import { compatAudit } from '../compatAudit';
import {
  antigravityCliLogDir,
  antigravityFailureLogMark,
  antigravityTerminalFailure,
  parseAntigravityFailureLog,
  parseAntigravityTerminalNotice,
  readAntigravityFailureLog,
  type AntigravityFailureDetail,
} from './antigravityFailure';
import { configOption, configValues } from '../acp/acpWire';
import {
  antigravityDiagnostic as diagnostic,
  isAntigravityAuthRequired,
  str,
} from './antigravityProtocol';
import { decidePromptStop } from './antigravityStopPolicy';
import { isAntigravityConfirmedQuotaDetail } from './antigravityTurnError';
import {
  antigravityCliMissingMessage,
  antigravitySpawnEnv,
  probeAntigravityVersion,
  resolveAntigravityCli,
  type AntigravitySpawnSpec,
} from './resolveAntigravity';

export const DEFAULT_WARMUP_EXECUTION_TIMEOUT_MS = 45_000;

export interface AntigravityWarmupChannelRequest {
  channel: AntigravityQuotaChannel;
  requestedModelId?: string;
  requestedEffort?: string;
}

export interface AntigravityWarmupExecuteOptions {
  account: AntigravityAccountEnvironment;
  cliPath?: string;
  cwd: string;
  prompt: string;
  channel: AntigravityQuotaChannel;
  requestedModelId?: string;
  requestedEffort?: string;
  hiddenSlugs?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 只读账号错误分类端口（provider 层注入，解耦具体账号池实现）。 */
  quota?: AntigravityQuotaClassifier;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
}

export interface AntigravityWarmupBatchExecuteOptions {
  account: AntigravityAccountEnvironment;
  cliPath?: string;
  cwd: string;
  prompt: string;
  channels: readonly AntigravityWarmupChannelRequest[];
  hiddenSlugs?: readonly string[];
  timeoutMs?: number;
  interChannelDelayMs?: number | (() => number);
  signal?: AbortSignal;
  quota?: AntigravityQuotaClassifier;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
  onChannelComplete?: (channel: AntigravityQuotaChannel, result: AntigravityWarmupExecuteResult) => void;
}

export type AntigravityWarmupExecuteResult =
  | {
      outcome: 'ok';
      modelId: string;
      effort?: string;
    }
  | {
      outcome: 'skipped-no-model';
      reason?: string;
    }
  | {
      outcome: 'error';
      error: string;
      authRequired?: boolean;
      restricted?: boolean;
      quotaExhausted?: boolean;
      quotaResetMs?: number;
    };

export type AntigravityWarmupBatchExecuteResult = Partial<Record<AntigravityQuotaChannel, AntigravityWarmupExecuteResult>>;

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new Error('Antigravity warmup aborted'));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Antigravity warmup aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function resolveChannelWarmupModel(
  req: AntigravityWarmupChannelRequest,
  sourceIds: readonly string[],
  advertised: ReadonlyArray<{ modelId: string }>,
  hiddenSlugs?: readonly string[],
): { chosenModel?: string; skipReason?: string } {
  const hidden = new Set((hiddenSlugs ?? []).map((id) => antigravityCanonicalModelId(id, sourceIds)));
  const channelModels = sourceIds.filter((slug) =>
    antigravityChannelForModel(slug) === req.channel && !hidden.has(antigravityCanonicalModelId(slug, sourceIds)),
  );
  if (req.requestedModelId?.trim()) {
    const trimmedReq = req.requestedModelId.trim();
    const requested = antigravityCanonicalModelId(trimmedReq, sourceIds);
    if (
      isWarmupModelCompatibleWithChannel(trimmedReq, req.channel) &&
      sourceIds.includes(requested) &&
      isWarmupModelCompatibleWithChannel(requested, req.channel)
    ) {
      return { chosenModel: requested };
    }
    if (
      isWarmupModelCompatibleWithChannel(trimmedReq, req.channel) &&
      advertised.some((m) => m.modelId === trimmedReq)
    ) {
      return { chosenModel: trimmedReq };
    }
    return {
      skipReason: `configured model ${req.requestedModelId} unavailable for channel ${req.channel}`,
    };
  }
  const first = channelModels[0];
  return first
    ? { chosenModel: first }
    : { skipReason: `no available models for channel ${req.channel}` };
}

function extractWarmupErrorTexts(error: unknown): { combined: string; detailsOnly?: string } {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { message?: unknown; data?: unknown };
    const msg = typeof rec.message === 'string' ? rec.message : error instanceof Error ? error.message : '';
    const dataObj =
      typeof rec.data === 'object' && rec.data !== null
        ? (rec.data as { details?: unknown; message?: unknown })
        : undefined;
    const dataStr =
      typeof rec.data === 'string'
        ? rec.data
        : typeof dataObj?.details === 'string'
          ? dataObj.details
          : typeof dataObj?.message === 'string'
            ? dataObj.message
            : '';
    if (msg && dataStr && !msg.includes(dataStr)) {
      return { combined: `${msg}: ${dataStr}`, detailsOnly: dataStr };
    }
    if (msg || dataStr) return { combined: msg || dataStr };
  }
  return { combined: error instanceof Error ? error.message : String(error) };
}

function classifyWarmupError(
  error: unknown,
  options: Pick<AntigravityWarmupBatchExecuteOptions, 'account' | 'quota' | 'createProcess'>,
  startedAt: number,
  channel?: AntigravityQuotaChannel,
  stderrTail?: readonly string[],
): Extract<AntigravityWarmupExecuteResult, { outcome: 'error' }> {
  const classifier = options.quota ?? DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER;
  const extracted = extractWarmupErrorTexts(error);
  const fullText = extracted.combined.slice(0, 4096);
  let rawMessage = diagnostic(fullText);
  if (
    stderrTail?.length &&
    /ACP connection closed|process exited|Unexpected end of JSON input/i.test(rawMessage)
  ) {
    const tailSnippet = diagnostic(stderrTail.slice(-6).join(' | '));
    if (tailSnippet && !rawMessage.includes(tailSnippet)) {
      rawMessage = diagnostic(`${rawMessage} (${tailSnippet})`);
    }
  }
  const failureDetail =
    typeof error === 'object' && error !== null
      ? (error as { failureDetail?: AntigravityFailureDetail }).failureDetail
      : undefined;
  const classifyTarget =
    extracted.detailsOnly && /^Internal error$/i.test(extracted.combined.slice(0, extracted.combined.indexOf(':')))
      ? extracted.detailsOnly.slice(0, 4096)
      : fullText;
  const kind = classifier.classifyAccountError(fullText);
  let authRequired = isAntigravityAuthRequired(error) || kind === 'auth-required' || failureDetail?.kind === 'auth';
  let message = rawMessage;
  if (authRequired && !options.createProcess) {
    const geminiHome = options.account.slot === 1
      ? join(homedir(), '.gemini')
      : options.account.env?.GEMINI_HOME;
    if (geminiHome) {
      const networkDetail = detectTransientAuthNetworkError(
        join(geminiHome, 'antigravity-cli', 'log'),
        startedAt,
        'acp-server-',
      );
      if (networkDetail) {
        authRequired = false;
        message = L(
          `刷新登录态网络超时（凭据可能仍有效），请稍后重试：${networkDetail}`,
          `Network timeout refreshing sign-in state (credentials may still be valid); please retry shortly: ${networkDetail}`,
        );
      }
    }
  }
  const restricted = !authRequired && kind === 'restricted';
  const resetMs =
    parseAntigravityQuotaResetMs(fullText) ?? parseAntigravityQuotaResetMs(classifyTarget);
  const quotaNoticeHit =
    typeof error === 'object' &&
    error !== null &&
    (error as { quotaNoticeHit?: unknown }).quotaNoticeHit === true;
  const quotaExhausted =
    !authRequired &&
    !restricted &&
    Boolean(
      quotaNoticeHit ||
      failureDetail?.kind === 'quota' ||
      resetMs !== undefined ||
      isAntigravityConfirmedQuotaDetail(fullText, classifier) ||
      isAntigravityConfirmedQuotaDetail(classifyTarget, classifier),
    );
  const quotaResetMs = quotaExhausted ? resetMs : undefined;
  log.warn('engine.antigravity', 'warmup prompt failed', {
    slot: options.account.slot,
    ...(channel ? { channel } : {}),
    authRequired,
    restricted,
    quotaExhausted,
    ...(quotaResetMs !== undefined ? { quotaResetMs } : {}),
    error: message,
    durationMs: Date.now() - startedAt,
  });
  return {
    outcome: 'error',
    error: message,
    ...(authRequired ? { authRequired: true } : {}),
    ...(restricted ? { restricted: true } : {}),
    ...(quotaExhausted ? { quotaExhausted: true } : {}),
    ...(quotaResetMs !== undefined ? { quotaResetMs } : {}),
  };
}

async function applyWarmupEffort(
  acpProcess: AntigravityAcpProcess,
  sessionId: string,
  cwd: string,
  initialOptions: SessionConfigOption[],
  advertisedEfforts: readonly string[],
  effort: string | undefined,
  deadline: <T>(promise: Promise<T>, phase: string) => Promise<T>,
  shouldRethrowLoadError: (err: unknown) => boolean,
): Promise<{ effort?: string; configs: SessionConfigOption[] }> {
  let configs = initialOptions;
  if (!effort) return { configs };
  if (advertisedEfforts.length > 0) {
    if (!advertisedEfforts.includes(effort)) return { configs };
    const resp = await deadline(
      acpProcess.connection.setSessionConfigOption({
        sessionId,
        configId: 'thought_level',
        value: effort,
      }),
      'session/set_config_option',
    );
    if (resp?.configOptions?.length) configs = resp.configOptions;
    return { effort, configs };
  }
  try {
    const loaded = await deadline(
      acpProcess.connection.loadSession({ sessionId, cwd, mcpServers: [] }),
      'session/load',
    );
    if (loaded.configOptions?.length) configs = loaded.configOptions;
  } catch (err) {
    if (shouldRethrowLoadError(err)) throw err;
    // 兼容不支持 loadSession 的旧版本 CLI：用当前 thought_level 幂等读写拿最新选项
    const cur = configOption(configs, 'thought_level')?.currentValue;
    if (typeof cur === 'string') {
      const resp = await deadline(
        acpProcess.connection.setSessionConfigOption({
          sessionId,
          configId: 'thought_level',
          value: cur,
        }),
        'session/set_config_option',
      ).catch((fallbackErr) => {
        if (shouldRethrowLoadError(fallbackErr)) throw fallbackErr;
        return undefined;
      });
      if (resp?.configOptions?.length) configs = resp.configOptions;
    }
  }
  const thoughtOption = configOption(configs, 'thought_level');
  const available = configValues(thoughtOption);
  if (!thoughtOption || !available.includes(effort)) return { configs };
  const resp = await deadline(
    acpProcess.connection.setSessionConfigOption({
      sessionId,
      configId: 'thought_level',
      value: effort,
    }),
    'session/set_config_option',
  );
  if (resp?.configOptions?.length) configs = resp.configOptions;
  return { effort, configs };
}

export async function runAntigravityWarmupBatch(
  options: AntigravityWarmupBatchExecuteOptions,
): Promise<AntigravityWarmupBatchExecuteResult> {
  const results: AntigravityWarmupBatchExecuteResult = {};
  if (options.channels.length === 0) return results;
  if (options.signal?.aborted) {
    for (const req of options.channels) {
      const errRes: AntigravityWarmupExecuteResult = { outcome: 'error', error: 'Antigravity warmup aborted' };
      results[req.channel] = errRes;
      options.onChannelComplete?.(req.channel, errRes);
    }
    return results;
  }

  const classifier = options.quota ?? DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER;
  const startedAt = Date.now();
  const defaultTimeoutMs =
    DEFAULT_WARMUP_EXECUTION_TIMEOUT_MS + Math.max(0, options.channels.length - 1) * 30_000;
  const timeoutMs = Math.max(100, options.timeoutMs ?? defaultTimeoutMs);
  const overallDeadlineAt = startedAt + timeoutMs;
  let acpProcess: AntigravityAcpProcess | undefined;
  let disposePromise: Promise<void> | undefined;
  let timedOut = false;
  let aborted = false;
  let turnTextTail = '';

  const disposeProcess = (): Promise<void> => {
    if (!acpProcess) return Promise.resolve();
    disposePromise ??= Promise.resolve()
      .then(() => acpProcess!.dispose())
      .catch(() => undefined);
    return disposePromise;
  };

  const onAbort = (): void => {
    aborted = true;
    void disposeProcess();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const deadline = <T>(promise: Promise<T>, phase: string, onExpire?: () => void): Promise<T> => {
    if (aborted || options.signal?.aborted) {
      onExpire?.();
      return Promise.reject(new Error(`Antigravity warmup ${phase} aborted`));
    }
    if (timedOut) {
      onExpire?.();
      return Promise.reject(new Error(`Antigravity warmup ${phase} timed out after ${timeoutMs}ms`));
    }
    const remainingMs = overallDeadlineAt - Date.now();
    if (remainingMs <= 0) {
      timedOut = true;
      onExpire?.();
      void disposeProcess();
      return Promise.reject(new Error(`Antigravity warmup ${phase} timed out after ${timeoutMs}ms`));
    }
    return withDeadline(promise, remainingMs, () => {
      timedOut = true;
      onExpire?.();
      void disposeProcess();
      return new Error(`Antigravity warmup ${phase} timed out after ${timeoutMs}ms`);
    });
  };

  const shouldRethrowLoadError = (err: unknown): boolean => {
    if (timedOut || aborted || options.signal?.aborted) return true;
    if (isAntigravityAuthRequired(err)) return true;
    const kind = classifier.classifyAccountError(diagnostic(err));
    return kind === 'auth-required' || kind === 'restricted';
  };

  try {
    const spec = (options.resolveSpawn ?? resolveAntigravityCli)(options.account.acpArgs, options.cliPath);
    // 未安装：不得 spawn（Windows 上 .cmd 是同步 EINVAL），直接落成带可读文案的失败结论。
    if (spec.missing) throw new Error(antigravityCliMissingMessage(options.cliPath));
    acpProcess = (options.createProcess ?? createAntigravityAcpProcess)({
      command: spec.command,
      args: spec.args,
      cwd: options.cwd,
      env: antigravitySpawnEnv(spec, options.account.env),
      shell: spec.shell === true,
      handlers: {
        sessionUpdate: async (params) => {
          const update = params?.update;
          if (
            update?.sessionUpdate === 'agent_message_chunk' &&
            update.content?.type === 'text' &&
            typeof update.content.text === 'string'
          ) {
            turnTextTail = (turnTextTail + update.content.text).slice(-2048);
          }
        },
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
    });
    if (aborted || options.signal?.aborted) {
      throw new Error('Antigravity warmup aborted');
    }

    const initResult = await deadline(
      acpProcess.connection.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'CyberSlots', version: '0.1.0' },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }),
      'initialize',
    );
    const initVersion =
      str(initResult?.agentInfo?.version) ??
      (options.resolveSpawn ? undefined : probeAntigravityVersion(options.cliPath));
    let session = await deadline(
      acpProcess.connection.newSession({ cwd: options.cwd, mcpServers: [] }),
      'session/new',
    );

    const extracted = extractAntigravityCatalogFromSession(session);
    if (!(aborted || options.signal?.aborted || timedOut)) {
      if (extracted.hasVariantMatrix && extracted.models.length > 0) {
        if (options.account.slot === 1) setAntigravityCatalogAuthority(options.account.catalogKey);
        rememberAntigravityCatalog(extracted.models, options.account.catalogKey, initVersion, extracted.tier, {
          skipIfUnchanged: true,
        });
      } else if (extracted.tier) {
        rememberAntigravityCatalogTier(options.account.catalogKey, extracted.tier);
      }
    }

    let currentConfigs = Array.isArray(session.configOptions) ? session.configOptions : [];
    const configModels = canonicalModelOptions(currentConfigs);
    const advertised = Array.isArray(session.models?.availableModels) ? session.models.availableModels : [];
    const sourceModels = configModels.length ? configModels : fallbackModelOptions(advertised);
    const sourceIds = sourceModels.map((m) => m.slug);
    let activeSessionId: string | undefined = session.sessionId;
    let currentModel = antigravityCanonicalModelId(
      str(configOption(currentConfigs, 'model')?.currentValue) ?? str(session.models?.currentModelId) ?? '',
      sourceIds,
    );
    let promptSentOnCurrentSession = false;
    let lastChannelFailed = false;
    let anyPromptSent = false;
    let fatalBreakError: Extract<AntigravityWarmupExecuteResult, { outcome: 'error' }> | undefined;

    for (const req of options.channels) {
      if (aborted || options.signal?.aborted || timedOut) break;
      const { chosenModel, skipReason } = resolveChannelWarmupModel(req, sourceIds, advertised, options.hiddenSlugs);
      if (!chosenModel) {
        const skipped: AntigravityWarmupExecuteResult = { outcome: 'skipped-no-model', reason: skipReason };
        results[req.channel] = skipped;
        options.onChannelComplete?.(req.channel, skipped);
        continue;
      }

      if (anyPromptSent) {
        const delayMs = typeof options.interChannelDelayMs === 'function'
          ? options.interChannelDelayMs()
          : (options.interChannelDelayMs ?? 0);
        if (delayMs > 0) {
          const sleepAbort = new AbortController();
          const onParentAbort = (): void => sleepAbort.abort();
          options.signal?.addEventListener('abort', onParentAbort, { once: true });
          try {
            await deadline(
              abortableSleep(delayMs, sleepAbort.signal),
              'inter_channel_wait',
              () => sleepAbort.abort(),
            );
          } finally {
            options.signal?.removeEventListener('abort', onParentAbort);
          }
        }
      }

      try {
        const advertisedEfforts = advertised
          .filter(
            (m) =>
              Boolean(m && typeof m.modelId === 'string' && m.modelId) &&
              antigravityCanonicalModelId(m.modelId, sourceIds) === chosenModel,
          )
          .map((m) => antigravityEffortFromModelId(m.modelId, sourceIds))
          .filter((e): e is string => Boolean(e));
        const requestedEffort = req.requestedEffort?.trim() || undefined;
        const needsCleanSession =
          activeSessionId === undefined ||
          lastChannelFailed ||
          (promptSentOnCurrentSession && Boolean(requestedEffort) && advertisedEfforts.length === 0);

        if (needsCleanSession) {
          if (activeSessionId !== undefined) {
            const closingId = activeSessionId;
            activeSessionId = undefined;
            await withDeadline(
              acpProcess.connection.closeSession({ sessionId: closingId }),
              Math.max(100, Math.min(2_000, overallDeadlineAt - Date.now())),
              () => new Error('Antigravity warmup session/close timed out'),
            ).catch(() => undefined);
          }
          session = await deadline(
            acpProcess.connection.newSession({ cwd: options.cwd, mcpServers: [] }),
            'session/new',
          );
          activeSessionId = session.sessionId;
          currentConfigs = Array.isArray(session.configOptions) ? session.configOptions : [];
          currentModel = antigravityCanonicalModelId(
            str(configOption(currentConfigs, 'model')?.currentValue) ?? str(session.models?.currentModelId) ?? '',
            sourceIds,
          );
          promptSentOnCurrentSession = false;
          lastChannelFailed = false;
        }

        if (chosenModel !== currentModel) {
          await deadline(
            acpProcess.connection.unstable_setSessionModel({ sessionId: activeSessionId!, modelId: chosenModel }),
            'session/set_model',
          );
          currentModel = chosenModel;
        }

        const effortOutcome = await applyWarmupEffort(
          acpProcess,
          activeSessionId!,
          options.cwd,
          currentConfigs,
          advertisedEfforts,
          requestedEffort,
          deadline,
          shouldRethrowLoadError,
        );
        currentConfigs = effortOutcome.configs;

        turnTextTail = '';
        const logMark = !options.createProcess
          ? antigravityFailureLogMark(antigravityCliLogDir(options.account.env), acpProcess.pid)
          : undefined;
        promptSentOnCurrentSession = true;
        const promptResp = await deadline(
          acpProcess.connection.prompt({
            sessionId: activeSessionId!,
            prompt: [{ type: 'text', text: options.prompt }],
          }),
          'session/prompt',
        );
        anyPromptSent = true;

        const stopReason =
          typeof promptResp?.stopReason === 'string' && promptResp.stopReason
            ? promptResp.stopReason
            : 'end_turn';
        const stopDecision = decidePromptStop({
          stopReason,
          tail: turnTextTail,
          quotaNotice: classifier.quotaNotice(turnTextTail) ?? undefined,
          terminalFailure: antigravityTerminalFailure(turnTextTail),
        });
        if (stopDecision.kind === 'end' && stopDecision.unrecognizedQuota) {
          compatAudit.record(
            'antigravity',
            'protocol-mismatch',
            'unrecognized quota notice suffix',
            turnTextTail.length,
          );
        }
        if (stopDecision.kind === 'quota') {
          throw Object.assign(new Error(stopDecision.notice), { quotaNoticeHit: true });
        }
        if (stopDecision.kind === 'terminal') {
          const termFailure = antigravityTerminalFailure(turnTextTail);
          const logDetail =
            (logMark ? readAntigravityFailureLog(logMark) : undefined) ??
            parseAntigravityFailureLog((acpProcess.stderrTail ?? []).slice(-12).join('\n')) ??
            parseAntigravityTerminalNotice(termFailure);
          throw Object.assign(
            new Error(logDetail?.detail ?? termFailure ?? 'Agent execution terminated due to error.'),
            ...(logDetail ? [{ failureDetail: logDetail }] : []),
          );
        }
        if (stopDecision.kind === 'cancelled') {
          throw new Error('Antigravity warmup cancelled');
        }
        if (stopDecision.kind === 'error') {
          throw new Error(stopDecision.message);
        }
        if (stopDecision.kind === 'unknown') {
          throw new Error(`Antigravity returned an unknown stop reason: ${stopDecision.stopReason}`);
        }

        log.info('engine.antigravity', 'warmup prompt ok', {
          slot: options.account.slot,
          channel: req.channel,
          modelId: chosenModel,
          effort: effortOutcome.effort,
          durationMs: Date.now() - startedAt,
        });
        const okRes: AntigravityWarmupExecuteResult = {
          outcome: 'ok',
          modelId: chosenModel,
          ...(effortOutcome.effort ? { effort: effortOutcome.effort } : {}),
        };
        results[req.channel] = okRes;
        options.onChannelComplete?.(req.channel, okRes);
      } catch (channelErr) {
        lastChannelFailed = true;
        const errRes = classifyWarmupError(
          channelErr,
          options,
          startedAt,
          req.channel,
          acpProcess?.stderrTail,
        );
        results[req.channel] = errRes;
        options.onChannelComplete?.(req.channel, errRes);
        if (errRes.authRequired || errRes.restricted || timedOut || aborted || options.signal?.aborted) {
          fatalBreakError = errRes;
          break;
        }
      }
    }

    if (fatalBreakError || timedOut || aborted || options.signal?.aborted) {
      const fallbackErr =
        fatalBreakError ??
        classifyWarmupError(
          new Error(
            timedOut
              ? `Antigravity warmup timed out after ${timeoutMs}ms`
              : 'Antigravity warmup aborted',
          ),
          options,
          startedAt,
          undefined,
          acpProcess?.stderrTail,
        );
      for (const req of options.channels) {
        if (results[req.channel]) continue;
        results[req.channel] = fallbackErr;
        options.onChannelComplete?.(req.channel, fallbackErr);
      }
    }

    if (activeSessionId !== undefined && !timedOut && !aborted && !options.signal?.aborted) {
      await withDeadline(
        acpProcess.connection.closeSession({ sessionId: activeSessionId }),
        Math.max(100, Math.min(5_000, overallDeadlineAt - Date.now())),
        () => new Error('Antigravity warmup session/close timed out'),
      ).catch(() => undefined);
    }
    return results;
  } catch (error) {
    const errRes = classifyWarmupError(error, options, startedAt, undefined, acpProcess?.stderrTail);
    for (const req of options.channels) {
      if (results[req.channel]) continue;
      results[req.channel] = errRes;
      options.onChannelComplete?.(req.channel, errRes);
    }
    return results;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await disposeProcess();
  }
}

export async function runAntigravityWarmupPrompt(
  options: AntigravityWarmupExecuteOptions,
): Promise<AntigravityWarmupExecuteResult> {
  const batch = await runAntigravityWarmupBatch({
    account: options.account,
    cliPath: options.cliPath,
    cwd: options.cwd,
    prompt: options.prompt,
    channels: [
      {
        channel: options.channel,
        requestedModelId: options.requestedModelId,
        requestedEffort: options.requestedEffort,
      },
    ],
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    hiddenSlugs: options.hiddenSlugs,
    quota: options.quota,
    resolveSpawn: options.resolveSpawn,
    createProcess: options.createProcess,
  });
  return batch[options.channel] ?? { outcome: 'error', error: 'Antigravity warmup produced no result' };
}
