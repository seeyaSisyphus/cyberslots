/**
 * cronHandover 归一化回归锚点。
 *
 * 背景（为何需要单一真源）：`CronTask.handover` 有两条写入路径 —— 手机 RPC
 * `cron.save`（白名单重建对象）与桌面 IPC `cron:save`（直通）。二者曾各写一份
 * 夹取逻辑，导致「RPC 侧夹到 1..200、落库侧无上限」，桌面可把 `{ recent: 1e9 }`
 * 写进 cron-tasks.json 再流转到手机端。本文件锁住唯一实现的值域与不抛错语义。
 */

import { describe, expect, it } from 'vitest';

import { CRON_HANDOVER_MAX_RECENT, normalizeCronHandover } from './cronHandover';

describe('normalizeCronHandover（CronTask.handover 唯一归一化）', () => {
  it('两个字面量原样放行', () => {
    expect(normalizeCronHandover('auto')).toBe('auto');
    expect(normalizeCronHandover('full-or-fail')).toBe('full-or-fail');
  });

  it('{ recent } 取整并夹到 1..上界', () => {
    expect(normalizeCronHandover({ recent: 6 })).toEqual({ recent: 6 });
    expect(normalizeCronHandover({ recent: 6.9 })).toEqual({ recent: 6 });
    expect(normalizeCronHandover({ recent: 0 })).toEqual({ recent: 1 });
    expect(normalizeCronHandover({ recent: -5 })).toEqual({ recent: 1 });
    expect(normalizeCronHandover({ recent: 1e9 })).toEqual({ recent: CRON_HANDOVER_MAX_RECENT });
  });

  it('非法形状一律忽略为 undefined（缺省 auto），绝不抛错', () => {
    for (const bad of [undefined, null, '', 'bogus', 0, [], {}, { recent: 'x' }, { recent: NaN }, { recent: Infinity }]) {
      expect(normalizeCronHandover(bad)).toBeUndefined();
    }
  });
});
