/**
 * cronFmt — 手机端定时任务「可视化 cron」入口。
 *
 * 解析 / 序列化 / 人话摘要 / 本地校验的真源已统一到 `@shared/cronFmt`（桌面与手机
 * 同源，含 zh/en 双语分支）；本文件只保留**端内刻意分叉**的 `fmtEta`。
 *
 * 历史缺陷：本文件此前是一份「文案固定中文」的精简同构副本，`describeState` /
 * `describeCrons` 的 lang 参数带下划线前缀被彻底忽略、内部写死 zh，英文界面下
 * 显示中文排期描述；已随下沉删除，散文真源见 shared。
 */

export * from '@shared/cronFmt';

/** 相对时间「人话档」（3分钟 / 2小时 / 1天）。
 *  **刻意分叉**：桌面端同位置用紧凑款（src/renderer/src/components/mission/cronNext.ts），
 *  两端表款不同属产品决定，已在 scripts/check-reuse.mjs 的 divergence allowlist 登记，勿顺手统一。 */
export function fmtEta(ts: number, now = Date.now(), isZh = true): string {
  const diff = Math.max(0, ts - now);
  const m = Math.ceil(diff / 60_000);
  if (m < 60) return isZh ? `${m}分钟` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return isZh ? (remM ? `${h}小时${remM}分` : `${h}小时`) : (remM ? `${h}h${remM}m` : `${h}h`);
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return isZh ? (remH ? `${d}天${remH}小时` : `${d}天`) : (remH ? `${d}d${remH}h` : `${d}d`);
}
