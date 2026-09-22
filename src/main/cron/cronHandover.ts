/**
 * cronHandover — `CronTask.handover` 的**唯一归一化实现**（主进程两条入口共用）。
 *
 * 为什么必须共用一份：该字段有两条写入路径 ——
 *  · 手机 RPC `cron.save`（信任边界，白名单重建任务对象）；
 *  · 桌面 IPC `cron:save`（直通，无白名单）。
 * 两处各写一份夹取逻辑必然漂移：实测出现过「RPC 侧夹到 1..200、落库侧无上限」，
 * 于是桌面能把 `{ recent: 1e9 }` 写进 cron-tasks.json 再流转到手机端。
 * 归一化收在这里，两侧都只调它 —— 脏数据在**落库前**就被夹住，而不是只在
 * 信任边界夹住。
 *
 * 值域：`'auto'` | `'full-or-fail'` | `{ recent: 1..CRON_HANDOVER_MAX_RECENT }`；
 * 其余一切（null/字符串/数组/非有限数/非法字面量）一律忽略为 undefined
 * （= 缺省 auto 档），**绝不抛错** —— 定时任务的脏配置不该让整个任务保存失败。
 */

import type { CronTask } from '@shared/types';
import { CRON_HANDOVER_MAX_RECENT } from '@shared/types';

/** `{ recent: N }` 的 N 上界：真源在 `@shared/types`（双端表单与主进程归一共用），
 *  此处 re-export 保持主进程既有 import 路径稳定。依据：真实会话轮次远小于 200，
 *  超出的 N 语义上等价于「全量」。 */
export { CRON_HANDOVER_MAX_RECENT };

export function normalizeCronHandover(v: unknown): CronTask['handover'] {
  if (v === 'auto' || v === 'full-or-fail') return v;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const recent = (v as Record<string, unknown>).recent;
  if (typeof recent !== 'number' || !Number.isFinite(recent)) return undefined;
  return { recent: Math.min(CRON_HANDOVER_MAX_RECENT, Math.max(1, Math.floor(recent))) };
}
