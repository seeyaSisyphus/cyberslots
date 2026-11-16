import { findNewCompatAuditFingerprints } from '@shared/engineCompatBanner';
import { ENGINE_LABELS, type CompatAuditSnapshot, type EngineId } from '@shared/types';
import { showToast } from './toastStore';

const seenAlertFingerprints = new Set<string>();

/** 将主进程拉取的初始兼容性审计快照标记为已见过，避免启动加载历史条目时弹干扰性 toast。 */
export function seedCompatAuditBaseline(snap: CompatAuditSnapshot | null | undefined): void {
  if (!snap?.engines) return;
  for (const [engine, list] of Object.entries(snap.engines)) {
    if (!list) continue;
    for (const entry of list) {
      seenAlertFingerprints.add(`${engine}:${entry.kind}:${entry.detail}`);
    }
  }
}

/**
 * 实时收到 `compatAudit` 增量推送时，为本会话内首次出现的兼容降级指纹弹非阻塞 warning Toast。
 * 优先提示当前活动会话所属引擎；同一指纹在当前进程内只弹一次。
 */
export function notifyNewCompatAudit(
  prev: CompatAuditSnapshot | null | undefined,
  next: CompatAuditSnapshot | null | undefined,
  activeEngine?: EngineId,
  formatMessage?: (engineLabel: string, detail: string) => string,
): void {
  const added = findNewCompatAuditFingerprints(prev, next).filter(
    (item) => !seenAlertFingerprints.has(item.key),
  );
  if (added.length === 0) return;

  for (const item of added) {
    seenAlertFingerprints.add(item.key);
  }

  const picked = (activeEngine ? added.find((item) => item.engine === activeEngine) : undefined) ?? added[0];
  if (!picked) return;

  const label = ENGINE_LABELS[picked.engine] ?? picked.engine;
  const message = formatMessage ? formatMessage(label, picked.entry.detail) : `${label}: ${picked.entry.detail}`;
  showToast({
    message,
    kind: 'warn',
    duration: 6000,
  });
}

export function resetCompatAlertBridgeForTest(): void {
  seenAlertFingerprints.clear();
}
