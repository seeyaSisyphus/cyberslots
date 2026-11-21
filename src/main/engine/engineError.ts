/**
 * engineError — 引擎启动失败的标准错误事实与统一归因。
 *
 * 适配器/宿主只负责把各自差异（stderr、exit code、spawn errno、typed throw）
 * 转成 `EngineStartError`；SessionManager 只调用 `attributeStartupError()`，
 * 不再硬编码 `source:'client'`，也不从 message 文本猜根因。
 */

import {
  normalizeErrorMessage,
  normalizeErrorRaw,
  redactErrorMessage,
  sourceForErrorCause,
  type ErrorCause,
  type ErrorDetail,
  type ErrorImpact,
  type ErrorPhase,
  type ConfigStage,
} from '@shared/errorDetail';
import { L } from '../i18n';

export interface EngineStartAttribution {
  detail: ErrorDetail;
  message: string;
  /** 保留多行且不被卡面 1000 字上限截断的完整脱敏错误正文。 */
  fullMessage?: string;
}

/** 类型化启动错误：适配器/宿主抛出它，统一处理器原样信任。 */
export class EngineStartError extends Error {
  readonly detail: ErrorDetail;
  readonly fullMessage: string;

  constructor(detail: ErrorDetail, message: string) {
    super(normalizeErrorMessage(message) ?? message);
    this.name = 'EngineStartError';
    this.fullMessage = redactErrorMessage(message) ?? this.message;
    // 331：raw 必须在适配层出口完成脱敏 + 截断，不能把结构化 raw 原样信任。
    const raw = normalizeErrorRaw(detail.raw?.text);
    this.detail = { ...detail, ...(raw ? { raw } : {}) };
  }
}

function makeAttribution(input: {
  cause: ErrorCause;
  impact: ErrorImpact;
  phase: ErrorPhase;
  configStage?: ConfigStage;
  code: string;
  message: string;
  evidence?: ErrorDetail['evidence'];
  raw?: string;
  status?: number;
}): EngineStartAttribution {
  const message = normalizeErrorMessage(input.message) ?? input.message;
  const fullMessage = redactErrorMessage(input.message) ?? message;
  const raw = normalizeErrorRaw(input.raw);
  return {
    message,
    ...(fullMessage !== message ? { fullMessage } : {}),
    detail: {
      source: sourceForErrorCause(input.cause),
      cause: input.cause,
      impact: input.impact,
      phase: input.phase,
      ...(input.configStage ? { configStage: input.configStage } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}),
      code: input.code,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(raw ? { raw } : {}),
    },
  };
}

function isWorkspaceMissing(err: unknown): err is Error & { cwd?: string; reason?: 'missing' | 'file' } {
  return err instanceof Error && err.name === 'WorkspaceMissingError';
}

function isSpawnErrno(err: unknown): err is NodeJS.ErrnoException {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR';
}

/**
 * 启动失败统一归因。`stage` 由 SessionManager 传入：
 * - preflight/build：本程序编排/适配器构建
 * - start：引擎 spawn/握手
 * - unknown：无法判定
 */
export function attributeStartupError(err: unknown, stage: 'preflight' | 'build' | 'start' | 'unknown'): EngineStartAttribution {
  if (err instanceof EngineStartError) {
    return {
      detail: err.detail,
      message: err.message,
      ...(err.fullMessage !== err.message ? { fullMessage: err.fullMessage } : {}),
    };
  }

  if (isWorkspaceMissing(err)) {
    const cwd = err.cwd ?? '';
    const reason = err.reason === 'file' ? '路径被文件占用' : '不存在';
    return makeAttribution({
      cause: 'app',
      impact: 'blocking',
      phase: 'config',
      code: 'workspace.missing',
      message: L(`工作目录${reason}：${cwd}`, `Working directory ${err.reason === 'file' ? 'is occupied by a file' : 'does not exist'}: ${cwd}`),
      evidence: { sourceId: 'workspace', locator: 'file', displayPath: cwd },
    });
  }

  if (isSpawnErrno(err)) {
    const code = err.code === 'EACCES' || err.code === 'ENOTDIR' ? 'cli.not-executable' : 'cli.not-found';
    const fact = err.code === 'ENOENT' ? '未找到可执行文件' : err.code === 'EACCES' ? '没有执行权限' : '路径不是可执行文件';
    return makeAttribution({
      cause: 'environment',
      impact: 'blocking',
      phase: 'spawn',
      code,
      message: L(`${fact}：${err.path ?? err.message}`, `Executable not found or not executable: ${err.path ?? err.message}`),
    });
  }

  const text = err instanceof Error ? err.message : String(err);
  if (/Failed to start server|port\s+\d+\s+in use|ServeError/i.test(text)) {
    return makeAttribution({
      cause: 'environment',
      impact: 'blocking',
      phase: 'ready',
      code: 'port.in-use',
      message: L(`端口被占用：${text}`, `Port in use: ${text}`),
    });
  }
  if (/版本过低|version too old|protocol.*v1|v1.*not supported/i.test(text)) {
    return makeAttribution({
      cause: 'engine',
      impact: 'blocking',
      phase: 'version-gate',
      code: 'engine.version-gate',
      message: L(`引擎版本过低：${text}`, `Engine version unsupported: ${text}`),
    });
  }

  const cause: ErrorCause = stage === 'build' || stage === 'preflight' ? 'app' : stage === 'start' ? 'engine' : 'unknown';
  const phase: ErrorPhase = stage === 'build' || stage === 'preflight' ? 'config' : stage === 'start' ? 'spawn' : 'unknown';
  return makeAttribution({
    cause,
    impact: 'blocking',
    phase,
    code: cause === 'app' ? 'app.startup' : cause === 'engine' ? 'engine.startup' : 'unknown.startup',
    message: text,
  });
}
