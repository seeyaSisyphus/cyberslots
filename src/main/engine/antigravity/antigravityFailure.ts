import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { L } from '../../i18n';
import { antigravityDiagnostic } from './antigravityProtocol';
import { isAntigravityModelUnavailableDetail } from './antigravityTurnError';

const TERMINAL_FAILURE_PATTERN =
  /(?:^|\n)\s*(?:⚠?\s*(?:Agent execution terminated due to error\.|NOT_FOUND \(code 404\): Requested entity was not found\.)|⚠\s+(?:agent executor error|failed to construct executor):[^\n]+)\s*$/i;
const LOG_TAIL_BYTES = 128 * 1024;

export type AntigravityFailureKind = 'location' | 'quota' | 'auth' | 'model-unavailable' | 'upstream';

export interface AntigravityFailureDetail {
  kind: AntigravityFailureKind;
  /** 仅含日志中的服务端错误摘要，绝不携带用户提示词或页面正文。 */
  detail: string;
  /** 地区限制时可从日志提取到的两位国家/地区码。 */
  location?: string;
}

export interface AntigravityFailureLogMark {
  file: string;
  offset: number;
}

export interface AntigravityFailureError {
  message: string;
  code: string;
  transient?: boolean;
  quotaExhausted?: boolean;
}

/** 真实日志原因 → 双端统一错误条文案与恢复器认识的错误码。 */
export function antigravityFailureError(detail?: AntigravityFailureDetail): AntigravityFailureError {
  if (detail?.kind === 'location') {
    const region = detail.location ? `（${detail.location}）` : '';
    return {
      message: L(
        `Antigravity 被 Google 拒绝：当前网络位置${region}不受支持。请切换到官方支持地区的网络出口；切换账号不会解决。原始错误：${detail.detail}`,
        `Google rejected Antigravity: the current network location${region} is not supported. Use a supported-region network exit; switching accounts will not help. Upstream error: ${detail.detail}`,
      ),
      code: 'antigravity-location-unsupported',
    };
  }
  if (detail?.kind === 'quota') {
    return {
      message: L(`Antigravity 当前账号或模型通道额度已耗尽：${detail.detail}`, `Antigravity quota is exhausted: ${detail.detail}`),
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    };
  }
  if (detail?.kind === 'auth') {
    return {
      message: L(`Antigravity 登录已失效：${detail.detail}`, `Antigravity authentication expired: ${detail.detail}`),
      code: 'antigravity-auth-required',
    };
  }
  if (detail?.kind === 'model-unavailable') {
    return {
      message: L(
        `Antigravity 当前账号不支持所选模型或思考深度（可能 Pro 会员已失效）：${detail.detail}`,
        `Antigravity current account does not support the requested model or thinking level (Pro membership may have expired): ${detail.detail}`,
      ),
      code: 'antigravity-model-unavailable',
      transient: false,
    };
  }
  if (detail) {
    return {
      message: L(`Antigravity 上游执行被终止：${detail.detail}`, `Antigravity upstream execution terminated: ${detail.detail}`),
      code: 'antigravity-upstream-terminated',
    };
  }
  return {
    message: L(
      'Antigravity 上游执行被终止，且未能从 agy 日志取得具体原因。请检查 agy 日志后重试；本次未自动切换账号。',
      'Antigravity upstream execution terminated, and no specific cause was available in the agy log. Check the agy log and retry; no automatic account switch was attempted.',
    ),
    code: 'antigravity-upstream-terminated',
  };
}

/** agy 会把部分上游错误压成普通 assistant 文本 + end_turn；只认末尾完整的终止句或官方状态行。 */
export function antigravityTerminalFailure(text: string): string | undefined {
  return TERMINAL_FAILURE_PATTERN.exec(text)?.[0].trim();
}

/** 解析 agy 自身日志尾部中的白名单错误行；普通正文即使包含相同单词也不参与。 */
export function parseAntigravityFailureLog(text: string): AntigravityFailureDetail | undefined {
  const detected = /Detected location:\s*([A-Z]{2})/i.exec(text)?.[1];
  const locationError = (detail: string): AntigravityFailureDetail => ({
    kind: 'location',
    detail: antigravityDiagnostic(detail),
    ...(detected ? { location: detected } : {}),
  });
  // 只看 errorreport / agent executor 行；后台 FetchConfig / ListExperiments 的 403
  // 与当前回合失败无关，不能拿来冒充真实原因。
  const lines = text
    .split(/\r?\n/)
    .filter((line) => /agent executor error|failed to construct executor|generating and executing|errorreport\.go/i.test(line));
  for (const line of lines.reverse()) {
    const locationPhrase = /User location is not supported for the API use\.|Your location is not eligible for this service at this time\./i.exec(line);
    if (locationPhrase) return locationError(locationPhrase[0]);
    const match = /((?:FAILED_PRECONDITION|PERMISSION_DENIED|RESOURCE_EXHAUSTED|UNAUTHENTICATED|INVALID_ARGUMENT|NOT_FOUND|INTERNAL|UNAVAILABLE)\b.*)$/i.exec(line);
    if (!match?.[1]) {
      const executorMatch = /((?:failed to construct executor|agent executor error):\s*.+)$/i.exec(line);
      if (!executorMatch?.[1]) continue;
      const detail = antigravityDiagnostic(executorMatch[1]);
      if (isAntigravityModelUnavailableDetail(detail)) return { kind: 'model-unavailable', detail };
      return { kind: 'upstream', detail };
    }
    const raw = match[1];
    if (/LOCATION_NOT_ELIGIBLE/i.test(raw)) return locationError(raw);
    const detail = antigravityDiagnostic(raw);
    if (/RESOURCE_EXHAUSTED|quota|usage limit/i.test(detail)) return { kind: 'quota', detail };
    if (/UNAUTHENTICATED|authentication required|not signed in/i.test(detail)) return { kind: 'auth', detail };
    if (isAntigravityModelUnavailableDetail(detail)) return { kind: 'model-unavailable', detail };
    return { kind: 'upstream', detail };
  }
  return undefined;
}

/** 当前槽位的 agy 日志目录（隔离槽使用该槽自己的 GEMINI_HOME）。 */
export function antigravityCliLogDir(env?: NodeJS.ProcessEnv): string {
  const geminiHome = env?.GEMINI_HOME ?? process.env.GEMINI_HOME ?? join(homedir(), '.gemini');
  return join(geminiHome, 'antigravity-cli', 'log');
}

function latestAntigravityLogFile(logDir: string, pid?: number): string | undefined {
  const suffix = pid ? `-${pid}.log` : '.log';
  const files = readdirSync(logDir)
    .filter((name) => name.startsWith('acp-server-') && name.endsWith(suffix))
    .map((name) => join(logDir, name));
  return files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

/** 回合开始时记下当前 ACP 进程日志的文件与偏移，避免把历史错误当成本回合原因。 */
export function antigravityFailureLogMark(logDir: string, pid?: number): AntigravityFailureLogMark | undefined {
  try {
    const file = latestAntigravityLogFile(logDir, pid);
    return file ? { file, offset: statSync(file).size } : undefined;
  } catch {
    return undefined;
  }
}

function readFdTail(fd: number, start: number, size: number): string {
  const length = Math.max(0, size - start);
  if (!length) return '';
  const buffer = Buffer.alloc(length);
  readSync(fd, buffer, 0, length, start);
  return buffer.toString('utf8');
}

function readLogTail(file: string, offset: number): { nextOffset: number; detail?: AntigravityFailureDetail } {
  const stat = statSync(file);
  if (stat.size === offset) return { nextOffset: offset };
  const effectiveOffset = stat.size < offset ? 0 : offset;
  const start = Math.max(effectiveOffset, stat.size - LOG_TAIL_BYTES);
  const fd = openSync(file, 'r');
  try {
    return { nextOffset: stat.size, detail: parseAntigravityFailureLog(readFdTail(fd, start, stat.size)) };
  } finally {
    closeSync(fd);
  }
}

/** 只读取回合标记之后新增的日志，并从中提取可展示的真实错误。 */
export function readAntigravityFailureLog(mark: AntigravityFailureLogMark): AntigravityFailureDetail | undefined {
  try {
    return readLogTail(mark.file, mark.offset).detail;
  } catch {
    return undefined;
  }
}

export interface AntigravityFailurePollResult {
  mark: AntigravityFailureLogMark | undefined;
  detail: AntigravityFailureDetail | undefined;
}

/** 增量轮询自起接续回合期间新增的 ACP 进程日志，推进游标避免同波日志重复告警。 */
export function pollAntigravityFailureLog(
  mark: AntigravityFailureLogMark | undefined,
  logDir: string,
  pid?: number,
): AntigravityFailurePollResult {
  try {
    let target = mark;
    const latest = latestAntigravityLogFile(logDir, pid);
    if (!target) {
      if (!latest) return { mark: undefined, detail: undefined };
      target = { file: latest, offset: pid === undefined ? statSync(latest).size : 0 };
    } else if (latest && latest !== target.file) {
      target = { file: latest, offset: pid === undefined ? statSync(latest).size : 0 };
    }
    const read = readLogTail(target.file, target.offset);
    return { mark: { file: target.file, offset: read.nextOffset }, detail: read.detail };
  } catch {
    return { mark, detail: undefined };
  }
}
