import { useEffect, useState } from 'react';
import { fmtDurationShort } from '@shared/format';
import { subagentIdleMs, subagentLiveness, subagentLivenessKey, type SubagentActivity } from '@shared/subagentLiveness';
import { useT } from '../i18n';

/**
 * 子代理存活微标：`等待模型 · 12s` / `执行工具 · 3s` / `已静默 6m 2s`。
 *
 * 判据全在 `@shared/subagentLiveness`（桌面/手机共用）；本件只负责「按 1s 刷新已静默时长」。
 * 计时是**本地流逝**：主进程只在子代理转写文件有新写入时才发帧，静默期不发心跳，所以
 * 「已静默多久」必须由这里按 `activity.at` 自行走表（新帧到达 `at` 前移，计时自然归零）。
 *
 * 静默态只**陈述事实**（`已静默 N`），中性色、不加警示、不加新徽标 —— 本应用只知道多久没写入，
 * 不知道进程是否真的死了（真死由引擎进程退出扫卡处理，契约 212 的三态微标不扩）。
 */
export function SubagentLivenessChip({ activity }: { activity: SubagentActivity }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const idle = subagentIdleMs(activity, now);
  const quiet = subagentLiveness(idle) === 'quiet';
  return (
    <span className={`shrink-0 tabular-nums ${quiet ? 'text-ink-soft' : 'text-ink-faint'}`}>
      {t(subagentLivenessKey(activity.phase, quiet ? 'quiet' : 'active'))} · {fmtDurationShort(idle)}
    </span>
  );
}
