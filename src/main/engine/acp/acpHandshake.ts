/**
 * ACP 握手与会话开启 —— 两家已知同形的两段：
 *   1. `initialize`：载荷参数化（clientInfo / clientCapabilities / elicitation 开关），
 *      返回 `{protocolVersion, agentCapabilities, agentInfo}`（协议版本校验按参数执行）；
 *   2. `session/new | session/load`：把「恢复失败降级新建」的骨架收进来，错误分类、
 *      审计与事件仍由各自适配器的回调决定（AG 的 `antigravity-resume-missing` /
 *      qoder 的 load→fork→load 不在这里合并）。
 */

import { withDeadline } from '../../util/async';
import { ACP_METHOD, type AcpRequestChannel } from './acpChannel';

export interface AcpClientCapabilities {
  fs?: { readTextFile: boolean; writeTextFile: boolean };
  terminal?: boolean;
  /** 声明 `elicitation.form` 能力（只有 antigravity 有该通道，默认不声明）。 */
  elicitation?: boolean;
}

export interface AcpInitializeOptions {
  /** 缺省 1（两家都只接受 1）。 */
  protocolVersion?: number;
  clientInfo?: { name: string; version: string };
  clientCapabilities?: AcpClientCapabilities;
  /** initialize 的硬截止（缺省 30s）。 */
  timeoutMs?: number;
  timeoutError?: (timeoutMs: number) => Error;
  /** 传入即校验；不等则调用 `onProtocolMismatch`（调用方负责审计/文案）。 */
  expectedProtocolVersion?: number;
  /** 应答 `protocolVersion` 缺失/非数字时的回落值（qoder 按 1 处理；不设则原样校验）。 */
  protocolVersionFallback?: number;
  onProtocolMismatch?: (actual: unknown) => Error;
}

export interface AcpHandshakeResult {
  /** 原始 initialize 应答；严格解析仍由各引擎自己的 parser 负责。 */
  raw: Record<string, unknown>;
  protocolVersion: number;
  agentCapabilities?: Record<string, unknown>;
  agentInfo?: { name?: string; version?: string };
}

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 构造 initialize 出站载荷（字段形状与两家录制逐字节对齐）。 */
export function buildAcpInitializePayload(options: AcpInitializeOptions): Record<string, unknown> {
  const capabilities = options.clientCapabilities ?? {};
  return {
    protocolVersion: options.protocolVersion ?? 1,
    ...(options.clientInfo ? { clientInfo: options.clientInfo } : {}),
    clientCapabilities: {
      ...(capabilities.fs
        ? { fs: { readTextFile: capabilities.fs.readTextFile, writeTextFile: capabilities.fs.writeTextFile } }
        : {}),
      ...(capabilities.terminal !== undefined ? { terminal: capabilities.terminal } : {}),
      ...(capabilities.elicitation ? { elicitation: { form: {} } } : {}),
    },
  };
}

export async function acpInitialize(
  channel: AcpRequestChannel,
  options: AcpInitializeOptions = {},
): Promise<AcpHandshakeResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS;
  const response = await withDeadline(
    channel.request(ACP_METHOD.initialize, buildAcpInitializePayload(options)),
    timeoutMs,
    () => options.timeoutError?.(timeoutMs) ?? new Error(`ACP initialize timed out after ${timeoutMs}ms`),
  );
  // 畸形应答不在这里另造一种错误：交给 expectedProtocolVersion 分支，与既有
  // 「不支持的协议版本：<原值>」路径保持同一出口（调用方决定审计与文案）。
  const raw: Record<string, unknown> = isRecord(response) ? response : {};
  const reported = raw.protocolVersion;
  // qoder 的回落语义：非数字按 1 处理（AG 不传 fallback，保持原样比较）。
  const actual = typeof reported === 'number' ? reported : (options.protocolVersionFallback ?? reported);
  if (options.expectedProtocolVersion !== undefined && actual !== options.expectedProtocolVersion) {
    throw options.onProtocolMismatch?.(actual) ?? new Error(`Unsupported ACP protocol version: ${String(actual)}`);
  }
  const agentInfo = isRecord(raw.agentInfo) ? raw.agentInfo : undefined;
  return {
    raw,
    protocolVersion: actual as number,
    ...(isRecord(raw.agentCapabilities) ? { agentCapabilities: raw.agentCapabilities } : {}),
    ...(agentInfo
      ? {
          agentInfo: {
            ...(typeof agentInfo.name === 'string' ? { name: agentInfo.name } : {}),
            ...(typeof agentInfo.version === 'string' ? { version: agentInfo.version } : {}),
          },
        }
      : {}),
  };
}

export interface AcpOpenSessionOptions<T> {
  /** `session/new` 参数（cwd / mcpServers / additionalDirectories / _meta …）原样透传。 */
  params: object;
  resumeSessionId?: string;
  /** `session/load` 参数（缺省 `{ ...params, sessionId }`）。 */
  loadParams?: (params: object, sessionId: string) => object;
  /** 恢复失败是否降级新建（缺省：任何错误都降级）。 */
  shouldFallback?: (error: unknown) => boolean;
  onResumeStart?: () => void;
  onResumeEnd?: () => void;
  /** 优先使用 `session/resume`（不回放历史）；失败仍按旧链路回退 `session/load`。 */
  preferNativeResume?: boolean;
  /** 降级钩子；`createFresh` 由基座提供，调用方可决定审计/事件的先后与文案。 */
  onFallback?: (error: unknown, createFresh: () => Promise<T>) => Promise<T>;
}

/** 开启会话：无恢复 id 走 `session/new`；有则按能力走 resume/load，失败按回调降级。 */
export async function acpOpenSession<T = unknown>(
  channel: AcpRequestChannel,
  options: AcpOpenSessionOptions<T>,
): Promise<T> {
  const createFresh = (): Promise<T> =>
    channel.request(ACP_METHOD.sessionNew, options.params) as Promise<T>;
  const resumeSessionId = options.resumeSessionId;
  if (!resumeSessionId) return createFresh();
  try {
    options.onResumeStart?.();
    try {
      const params = options.loadParams?.(options.params, resumeSessionId) ?? {
        ...options.params,
        sessionId: resumeSessionId,
      };
      if (options.preferNativeResume) {
        try {
          return (await channel.request(ACP_METHOD.sessionResume, params)) as T;
        } catch (error) {
          if (options.shouldFallback && !options.shouldFallback(error)) throw error;
        }
      }
      return (await channel.request(ACP_METHOD.sessionLoad, params)) as T;
    } finally {
      options.onResumeEnd?.();
    }
  } catch (error) {
    if (options.shouldFallback && !options.shouldFallback(error)) throw error;
    if (options.onFallback) return options.onFallback(error, createFresh);
    return createFresh();
  }
}
