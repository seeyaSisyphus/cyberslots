import type { CompatAuditKind, EngineId } from '@shared/types';

import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';

export type ProtocolIssueKind =
  | 'unknown'
  | 'schema-drift'
  | 'unsupported'
  | 'parse-fail'
  | 'safe-ignore';

export type ProtocolIssueSeverity = 'info' | 'warn' | 'error';

export interface ProtocolIssue {
  kind: ProtocolIssueKind;
  engine: EngineId;
  detail: string;
  sessionId?: string;
  raw?: unknown;
  severity?: ProtocolIssueSeverity;
}

const AUDIT_KIND_BY_ISSUE: Record<Exclude<ProtocolIssueKind, 'safe-ignore'>, CompatAuditKind> = {
  unknown: 'unknown-event',
  'schema-drift': 'protocol-mismatch',
  unsupported: 'rejected-method',
  'parse-fail': 'parse-error',
};

const DEFAULT_SEVERITY_BY_KIND: Record<ProtocolIssueKind, ProtocolIssueSeverity> = {
  'safe-ignore': 'info',
  unknown: 'warn',
  unsupported: 'warn',
  'schema-drift': 'warn',
  'parse-fail': 'error',
};

let issueObserver: ((issue: ProtocolIssue, severity: ProtocolIssueSeverity) => void) | undefined;
const issueListeners = new Set<(issue: ProtocolIssue, severity: ProtocolIssueSeverity) => void>();

/** 注册诊断旁路观察者（主要供单测/影子比对验证告警分级；传 undefined 清除）。 */
export function setProtocolIssueObserver(
  observer: ((issue: ProtocolIssue, severity: ProtocolIssueSeverity) => void) | undefined,
): void {
  issueObserver = observer;
}

/** 订阅协议问题事件流（供 FlightRecorder 等常驻观测面使用；返回退订函数）。 */
export function addProtocolIssueListener(
  listener: (issue: ProtocolIssue, severity: ProtocolIssueSeverity) => void,
): () => void {
  issueListeners.add(listener);
  return () => {
    issueListeners.delete(listener);
  };
}
/** 计算协议问题的有效严重度，显式指定优先。 */
export function issueSeverityOf(issue: ProtocolIssue): ProtocolIssueSeverity {
  return issue.severity ?? DEFAULT_SEVERITY_BY_KIND[issue.kind];
}

/**
 * 统一上报解码/生命周期核中发现的协议问题：
 *  - `safe-ignore` / `'info'`：已验证安全可忽略或信息性遥测，只记 debug 与观察者，不污染 `compatAudit`；
 *  - `'warn'`：记录入 `compatAudit` 并推送至渲染层，驱动非阻塞告警提示（`EngineCompatBanner` / Toast）；
 *  - `'error'`：同时写 `log.error('compat', ...)` 并记录入 `compatAudit`，确保结构性损坏可见。
 */
export function reportProtocolIssue(issue: ProtocolIssue): void {
  const severity = issueSeverityOf(issue);
  issueObserver?.(issue, severity);
  for (const listener of issueListeners) {
    try {
      listener(issue, severity);
    } catch {
      /* 旁路监听器失败不得弄崩主链路 */
    }
  }
  if (issue.kind === 'safe-ignore' || severity === 'info') {
    log.debug('compat', 'protocol issue ignored', {
      engine: issue.engine,
      kind: issue.kind,
      detail: issue.detail,
    });
    return;
  }
  if (severity === 'error') {
    log.error('compat', 'protocol issue error', {
      engine: issue.engine,
      kind: issue.kind,
      detail: issue.detail,
    });
  }
  compatAudit.record(issue.engine, AUDIT_KIND_BY_ISSUE[issue.kind], issue.detail, issue.raw);
}

/** 批量上报纯解码器产出的协议问题（不抛错、不静默丢帧）。 */
export function reportProtocolIssues(issues: readonly ProtocolIssue[]): void {
  for (const issue of issues) {
    reportProtocolIssue(issue);
  }
}
