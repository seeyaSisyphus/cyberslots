import { certifiedVersions, isVersionCertified } from './engineCertification';
import type {
  CompatAuditSnapshot,
  EngineCliVersionInfo,
  EngineCliVersionsSnapshot,
  EngineId,
} from './types';

export type EngineCompatWarningReason = 'compat-audit' | 'uncertified-version';

export interface EngineCompatWarning {
  engine: EngineId;
  reasons: EngineCompatWarningReason[];
  auditCount: number;
  latestDetail?: string;
  installedVersion?: string;
  certifiedList: readonly string[];
}

/**
 * 计算某个会话在当前引擎下是否需要展示**非阻塞**协议兼容性或未认证版本警告条。
 * 绝不阻塞会话运行；若既无 compatAudit 降级项且版本非未认证，返回 `null`。
 */
export function selectEngineCompatWarning(input: {
  engine: EngineId | undefined;
  compatAudit: CompatAuditSnapshot | null | undefined;
  cliVersions: EngineCliVersionsSnapshot | null | undefined;
}): EngineCompatWarning | null {
  const { engine, compatAudit, cliVersions } = input;
  if (!engine) return null;

  const auditEntries = compatAudit?.engines?.[engine] ?? [];
  const auditCount = auditEntries.reduce((sum, item) => sum + item.count, 0);
  const latestEntry =
    auditEntries.length > 0
      ? [...auditEntries].sort((a, b) => b.lastTs - a.lastTs)[0]
      : undefined;

  const versionInfo: EngineCliVersionInfo | undefined = cliVersions?.versions?.find(
    (item) => item.engine === engine,
  );
  const installedVersion = versionInfo?.current;
  const certified =
    installedVersion !== undefined ? isVersionCertified(engine, installedVersion) : undefined;
  const uncertified = certified === false;

  const reasons: EngineCompatWarningReason[] = [];
  if (auditCount > 0) reasons.push('compat-audit');
  if (uncertified) reasons.push('uncertified-version');
  if (reasons.length === 0) return null;

  return {
    engine,
    reasons,
    auditCount,
    ...(latestEntry ? { latestDetail: latestEntry.detail } : {}),
    ...(installedVersion ? { installedVersion } : {}),
    certifiedList: certifiedVersions(engine),
  };
}

/** 构造警告条「忽略本次」稳定键：新增降级条目、计数增加或版本变化时自动解除忽略。 */
export function compatWarningDismissKey(warning: EngineCompatWarning): string {
  return `${warning.engine}|${warning.reasons.join(',')}|${warning.auditCount}|${warning.latestDetail ?? ''}|${warning.installedVersion ?? ''}`;
}
