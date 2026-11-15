/**
 * xlog — XAgent 领域结构化诊断日志包装器。
 *
 * 强制约束：
 *   1. 事件名必须属于 `@shared/xagentLogEvents` 的 `XAGENT_LOG_EVENTS`；
 *   2. 编译期 + 运行期双保险剥离/禁止任何正文或敏感负载键（prompt/result/text/content/...）；
 *   3. 统一写入 `scope = 'xagent'`，供 `.agents/skills/xagent-diagnostics/scan.mjs` 离线扫描。
 */

import { XAGENT_FORBIDDEN_LOG_KEYS, type XAgentLogEvent } from '@shared/xagentLogEvents';
import { log } from '../log/logger';

export type XLogLevel = 'debug' | 'info' | 'warn' | 'error';

type ForbiddenKey = (typeof XAGENT_FORBIDDEN_LOG_KEYS)[number];

type PrimitiveOrList = string | number | boolean | null | undefined | readonly (string | number | boolean)[];

export type XLogFields = Record<string, PrimitiveOrList> & {
  [K in ForbiddenKey]?: never;
};

const FORBIDDEN_SET: ReadonlySet<string> = new Set<string>(XAGENT_FORBIDDEN_LOG_KEYS);

export function sanitizeXLogFields(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (FORBIDDEN_SET.has(key)) {
      out[`_redacted_${key}`] = true;
      continue;
    }
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function xlog(
  level: XLogLevel,
  event: XAgentLogEvent,
  fields?: XLogFields,
  err?: unknown,
): void {
  const payload = {
    event,
    ...sanitizeXLogFields(fields as Record<string, unknown> | undefined),
  };
  if (err !== undefined) {
    log[level]('xagent', event, payload, err);
  } else {
    log[level]('xagent', event, payload);
  }
}
