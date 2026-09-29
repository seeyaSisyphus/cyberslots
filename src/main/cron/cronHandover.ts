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
 * 值域（2026-09-27 收敛后）：`'auto'` | `'full-or-fail'`；其余一切（null/字符串/
 * 数组/非有限数/非法字面量/**已删除的 `{recent:N}` 旧档**）一律归一为 undefined
 * （= 缺省 auto 档），**绝不抛错** —— 定时任务的脏配置不该让整个任务保存失败。
 * 旧档为何按 auto 而非「保留原值」：auto = 装得下全量、装不下 keep-prose 正文全留，
 * 两条路的信息量都 ≥ 旧的「只带最近 N 轮」（后者会整轮丢弃正文）。
 */

import type { CronTask } from '@shared/types';

/** 归一化结果 + 「是否来自已删除的历史档」标记（调用方据此留痕）。 */
export interface CronHandoverNormalized {
  value: CronTask['handover'];
  /** true = 入参是已删除的 `{recent:N}` 形状，已按 auto 处理（2026-09-27 用户口径）。 */
  legacyRecent: boolean;
}

/** `{recent:N}` 是**已删除**的历史档（2026-09-27：只带最近 N 轮会整轮丢弃正文，与
 *  「最大可能保留信息」的用户口径冲突）—— 旧任务文件里可能仍有，一律按 **auto** 处理
 *  （不报错、不抛错），由调用方留痕。 */
export function normalizeCronHandover(v: unknown): CronHandoverNormalized {
  if (v === 'auto' || v === 'full-or-fail') return { value: v, legacyRecent: false };
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const recent = (v as Record<string, unknown>).recent;
    if (typeof recent === 'number' && Number.isFinite(recent)) return { value: undefined, legacyRecent: true };
  }
  return { value: undefined, legacyRecent: false };
}
