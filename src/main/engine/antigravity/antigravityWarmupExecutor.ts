/**
 * Antigravity 单次预热请求执行器 — 通过隔离账号环境起一次性只读无文件工具的 ACP 会话，
 * 切换目标模型与思考深度后发送极简预热词，触发服务端周限额计时器开始滚动，然后立即销毁会话。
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

import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { detectTransientAuthNetworkError } from '../../providers/antigravity/accountCliLog';
import type { AntigravityAccountEnvironment } from '../../providers/antigravity/accountEnvironment';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import {
  createAntigravityAcpProcess,
  type AntigravityAcpProcess,
  type AntigravityAcpProcessOptions,
} from './AntigravityAcpProcess';
import { canonicalModelOptions, fallbackModelOptions } from './antigravityCatalogProbe';
import { configOption, configValues } from '../acp/acpWire';
import {
  antigravityDiagnostic as diagnostic,
  isAntigravityAuthRequired,
  isRecord,
  str,
} from './antigravityProtocol';
import { resolveAntigravityCli, antigravityCliMissingMessage, type AntigravitySpawnSpec } from './resolveAntigravity';

export const DEFAULT_WARMUP_EXECUTION_TIMEOUT_MS = 45_000;

export interface AntigravityWarmupExecuteOptions {
  account: AntigravityAccountEnvironment;
  cliPath?: string;
  cwd: string;
  prompt: string;
  channel: AntigravityQuotaChannel;
  requestedModelId?: string;
  requestedEffort?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 只读账号错误分类端口（provider 层注入，解耦具体账号池实现）。 */
  quota?: AntigravityQuotaClassifier;
  resolveSpawn?: (args: string[], explicitPath?: string) => AntigravitySpawnSpec;
  createProcess?: (options: AntigravityAcpProcessOptions) => AntigravityAcpProcess;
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
    };

async function applyWarmupEffort(
  acpProcess: AntigravityAcpProcess,
  sessionId: string,
  cwd: string,
  initialOptions: SessionConfigOption[],
  advertisedEfforts: readonly string[],
  effort: string | undefined,
  deadline: <T>(promise: Promise<T>, phase: string) => Promise<T>,
  isInterrupted: () => boolean,
): Promise<string | undefined> {
  if (!effort) return undefined;
  if (advertisedEfforts.length > 0) {
    if (!advertisedEfforts.includes(effort)) return undefined;
    await deadline(
      acpProcess.connection.setSessionConfigOption({
        sessionId,
        configId: 'thought_level',
        value: effort,
      }),
      'session/set_config_option',
    );
    return effort;
  }
  let configs = initialOptions;
  try {
    const loaded = await deadline(
      acpProcess.connection.loadSession({ sessionId, cwd, mcpServers: [] }),
      'session/load',
    );
    if (loaded.configOptions?.length) configs = loaded.configOptions;
  } catch (err) {
    if (isInterrupted()) throw err;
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
        if (isInterrupted()) throw fallbackErr;
        return undefined;
      });
      if (resp?.configOptions?.length) configs = resp.configOptions;
    }
  }
  const thoughtOption = configOption(configs, 'thought_level');
  const available = configValues(thoughtOption);
  if (!thoughtOption || !available.includes(effort)) return undefined;
  await deadline(
    acpProcess.connection.setSessionConfigOption({
      sessionId,
      configId: 'thought_level',
      value: effort,
    }),
    'session/set_config_option',
  );
  return effort;
}

export async function runAntigravityWarmupPrompt(
  options: AntigravityWarmupExecuteOptions,
): Promise<AntigravityWarmupExecuteResult> {
  if (options.signal?.aborted) {
    return { outcome: 'error', error: 'Antigravity warmup aborted' };
  }
  const startedAt = Date.now();
  const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_WARMUP_EXECUTION_TIMEOUT_MS);
  const overallDeadlineAt = startedAt + timeoutMs;
  let acpProcess: AntigravityAcpProcess | undefined;
  let timedOut = false;
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    void acpProcess?.dispose();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  const deadline = <T>(promise: Promise<T>, phase: string): Promise<T> => {
    if (aborted || options.signal?.aborted) {
      return Promise.reject(new Error(`Antigravity warmup ${phase} aborted`));
    }
    if (timedOut) {
      return Promise.reject(new Error(`Antigravity warmup ${phase} timed out after ${timeoutMs}ms`));
    }
    const remainingMs = overallDeadlineAt - Date.now();
    if (remainingMs <= 0) {
      timedOut = true;
      void acpProcess?.dispose();
      return Promise.reject(new Error(`Antigravity warmup ${phase} timed out after ${timeoutMs}ms`));
    }
    return withDeadline(promise, remainingMs, () => {
      timedOut = true;
      void acpProcess?.dispose();
      return new Error(`Antigravity warmup ${phase} timed out after ${timeoutMs}ms`);
    });
  };

  try {
    const spec = (options.resolveSpawn ?? resolveAntigravityCli)(options.account.acpArgs, options.cliPath);
    // 未安装：不得 spawn（Windows 上 .cmd 是同步 EINVAL），直接落成带可读文案的失败结论。
    if (spec.missing) throw new Error(antigravityCliMissingMessage(options.cliPath));
    acpProcess = (options.createProcess ?? createAntigravityAcpProcess)({
      command: spec.command,
      args: spec.args,
      cwd: options.cwd,
      env: options.account.env,
      ...(spec.shell ? { shell: true } : {}),
      handlers: {
        sessionUpdate: async () => undefined,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      },
    });
    if (aborted || options.signal?.aborted) {
      throw new Error('Antigravity warmup aborted');
    }

    await deadline(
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
    const session = await deadline(
      acpProcess.connection.newSession({ cwd: options.cwd, mcpServers: [] }),
      'session/new',
    );
    const configOptions = session.configOptions ?? [];
    const configModels = canonicalModelOptions(configOptions);
    const advertised = session.models?.availableModels ?? [];
    const sourceModels = configModels.length ? configModels : fallbackModelOptions(advertised);
    const sourceIds = sourceModels.map((m) => m.slug);
    const channelModels = sourceIds.filter((slug) => antigravityChannelForModel(slug) === options.channel);

    let chosenModel: string | undefined;
    if (options.requestedModelId?.trim()) {
      const trimmedReq = options.requestedModelId.trim();
      const requested = antigravityCanonicalModelId(trimmedReq, sourceIds);
      if (
        isWarmupModelCompatibleWithChannel(trimmedReq, options.channel) &&
        sourceIds.includes(requested) &&
        isWarmupModelCompatibleWithChannel(requested, options.channel)
      ) {
        chosenModel = requested;
      } else if (
        isWarmupModelCompatibleWithChannel(trimmedReq, options.channel) &&
        isRecord(session.models) &&
        advertised.some((m) => m.modelId === trimmedReq)
      ) {
        chosenModel = trimmedReq;
      } else {
        return {
          outcome: 'skipped-no-model',
          reason: `configured model ${options.requestedModelId} unavailable for channel ${options.channel}`,
        };
      }
    } else {
      chosenModel = channelModels[0];
    }

    if (!chosenModel) {
      return {
        outcome: 'skipped-no-model',
        reason: `no available models for channel ${options.channel}`,
      };
    }

    const initialModel = antigravityCanonicalModelId(
      str(configOption(configOptions, 'model')?.currentValue) ?? session.models?.currentModelId ?? '',
      sourceIds,
    );
    if (chosenModel !== initialModel) {
      await deadline(
        acpProcess.connection.unstable_setSessionModel({ sessionId: session.sessionId, modelId: chosenModel }),
        'session/set_model',
      );
    }

    const advertisedEfforts = advertised
      .filter((m) => Boolean(m.modelId) && antigravityCanonicalModelId(m.modelId, sourceIds) === chosenModel)
      .map((m) => antigravityEffortFromModelId(m.modelId, sourceIds))
      .filter((e): e is string => Boolean(e));

    const appliedEffort = await applyWarmupEffort(
      acpProcess,
      session.sessionId,
      options.cwd,
      configOptions,
      advertisedEfforts,
      options.requestedEffort?.trim() || undefined,
      deadline,
      () => timedOut || aborted || options.signal?.aborted === true,
    );

    await deadline(
      acpProcess.connection.prompt({
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: options.prompt }],
      }),
      'session/prompt',
    );
    await withDeadline(
      acpProcess.connection.closeSession({ sessionId: session.sessionId }),
      Math.max(100, Math.min(5_000, overallDeadlineAt - Date.now())),
      () => new Error('Antigravity warmup session/close timed out'),
    ).catch(() => undefined);
    log.info('engine.antigravity', 'warmup prompt ok', {
      slot: options.account.slot,
      channel: options.channel,
      modelId: chosenModel,
      effort: appliedEffort,
      durationMs: Date.now() - startedAt,
    });
    return { outcome: 'ok', modelId: chosenModel, ...(appliedEffort ? { effort: appliedEffort } : {}) };
  } catch (error) {
    const rawMessage = diagnostic(error);
    const kind = options.quota?.classifyAccountError(rawMessage);
    let authRequired = isAntigravityAuthRequired(error) || kind === 'auth-required';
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
          message = `刷新登录态网络超时（凭据可能仍有效），请稍后重试：${networkDetail}`;
        }
      }
    }
    const restricted = !authRequired && kind === 'restricted';
    log.warn('engine.antigravity', 'warmup prompt failed', {
      slot: options.account.slot,
      channel: options.channel,
      authRequired,
      restricted,
      error: message,
      durationMs: Date.now() - startedAt,
    });
    return {
      outcome: 'error',
      error: message,
      ...(authRequired ? { authRequired: true } : {}),
      ...(restricted ? { restricted: true } : {}),
    };
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    await acpProcess?.dispose();
  }
}
