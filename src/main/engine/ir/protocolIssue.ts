import type { CompatAuditKind, EngineId } from '@shared/types';

import { compatAudit } from '../compatAudit';

export type ProtocolIssueKind =
  | 'unknown'
  | 'schema-drift'
  | 'unsupported'
  | 'parse-fail'
  | 'safe-ignore';

export interface ProtocolIssue {
  kind: ProtocolIssueKind;
  engine: EngineId;
  detail: string;
  raw?: unknown;
}

const AUDIT_KIND_BY_ISSUE: Record<Exclude<ProtocolIssueKind, 'safe-ignore'>, CompatAuditKind> = {
  unknown: 'unknown-event',
  'schema-drift': 'protocol-mismatch',
  unsupported: 'rejected-method',
  'parse-fail': 'parse-error',
};

/**
 * 统一上报解码/生命周期核中发现的协议问题：
 * `safe-ignore` 表示已验证安全可忽略的遥测帧（静默跳过）；其余类型映射入
 * `compatAudit` 并推送至渲染层，驱动非阻塞告警提示。
 */
export function reportProtocolIssue(issue: ProtocolIssue): void {
  if (issue.kind === 'safe-ignore') return;
  compatAudit.record(issue.engine, AUDIT_KIND_BY_ISSUE[issue.kind], issue.detail, issue.raw);
}
