/**
 * cronHandover 归一化回归锚点。
 *
 * 背景（为何需要单一真源）：`CronTask.handover` 有两条写入路径 —— 手机 RPC
 * `cron.save`（白名单重建对象）与桌面 IPC `cron:save`（直通）。二者曾各写一份
 * 夹取逻辑，导致「RPC 侧夹到 1..200、落库侧无上限」，桌面可把 `{ recent: 1e9 }`
 * 写进 cron-tasks.json 再流转到手机端。本文件锁住唯一实现的值域与不抛错语义。
 *
 * 2026-09-27：`{recent:N}` 档**已删除**（只带最近 N 轮会整轮丢弃正文，与「最大可能
 * 保留信息」的用户口径冲突）→ 该形状一律归一为 auto，并以 `legacyRecent` 标记回报，
 * 由落库侧留痕。
 */

import { describe, expect, it } from 'vitest';

import { normalizeCronHandover } from './cronHandover';

describe('normalizeCronHandover（CronTask.handover 唯一归一化）', () => {
  it('两个字面量原样放行', () => {
    expect(normalizeCronHandover('auto')).toEqual({ value: 'auto', legacyRecent: false });
    expect(normalizeCronHandover('full-or-fail')).toEqual({ value: 'full-or-fail', legacyRecent: false });
  });

  it('★ 已删除的 { recent:N } → 归一为 auto 并标记 legacyRecent（留痕依据）', () => {
    for (const v of [{ recent: 6 }, { recent: 6.9 }, { recent: 0 }, { recent: 1e9 }]) {
      expect(normalizeCronHandover(v)).toEqual({ value: undefined, legacyRecent: true });
    }
  });

  it('非法形状一律忽略为 undefined（缺省 auto）且**不**标 legacy，绝不抛错', () => {
    for (const bad of [undefined, null, '', 'bogus', 0, [], {}, { recent: 'x' }, { recent: NaN }, { recent: Infinity }]) {
      expect(normalizeCronHandover(bad)).toEqual({ value: undefined, legacyRecent: false });
    }
  });
});
