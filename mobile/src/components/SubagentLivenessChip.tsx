import { useEffect, useRef, useState } from 'react';
import { fmtDurationShort } from '@shared/format';
import { remoteIdleMs, subagentLiveness, subagentLivenessKey, type RemoteSubagentActivity } from '@shared/subagentLiveness';
import { useT } from '../i18n';

/**
 * 子代理存活微标（手机端；桌面同名件的同判据实现，判据单一真源 `@shared/subagentLiveness`）。
 *
 * 钟差（契约 44）：手机与桌面**非 NTP 对齐**，这里绝不裸减桌面时钟 —— 投影层已把
 * 「最后写入时刻」折算成主进程时钟下的 `idleMs`，本件只记「本端观察到该 idleMs 的本地时刻」，
 * 其后按本地流逝累加。`idleMs`/`phase` 变化 = 收到新帧，起算点重置。
 */
export function SubagentLivenessChip({ activity }: { activity: RemoteSubagentActivity }) {
  const t = useT();
  const seen = useRef({ idleMs: activity.idleMs, phase: activity.phase, at: Date.now() });
  if (seen.current.idleMs !== activity.idleMs || seen.current.phase !== activity.phase) {
    seen.current = { idleMs: activity.idleMs, phase: activity.phase, at: Date.now() };
  }
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const idle = remoteIdleMs(activity, seen.current.at, now);
  const quiet = subagentLiveness(idle) === 'quiet';
  return (
    <span className={`shrink-0 tabular-nums ${quiet ? 'text-ink-soft' : 'text-ink-faint'}`}>
      {t(subagentLivenessKey(activity.phase, quiet ? 'quiet' : 'active'))} · {fmtDurationShort(idle)}
    </span>
  );
}
