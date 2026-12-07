/**
 * antigravityPoolCache —— 双端共享账号池快照缓存的行为锚点。
 *
 * 该模块此前没有独立用例：它的三条关键语义（按调用源分桶、poolId+revision 防旧快照倒灌、
 * 最后一个订阅退订时释放主进程推送订阅）只在端到端用例里被间接覆盖，缺口长期存在。
 * 这里直接对公开入口做定向覆盖。
 */
import { describe, expect, it, vi } from 'vitest';

import type { AntigravityAccountPoolSnapshot } from './antigravity';
import {
  antigravityPoolCatalogSignature,
  clearAntigravityPoolCache,
  readAntigravityPoolCache,
  resetAntigravityPoolCache,
  subscribeAntigravityPoolCache,
  writeAntigravityPoolCache,
} from './antigravityPoolCache';

function snapshot(over: Partial<AntigravityAccountPoolSnapshot> = {}): AntigravityAccountPoolSnapshot {
  return { activeSlot: 1, accounts: [], queriedAt: 0, poolId: 'pool-a', revision: 1, ...over };
}

describe('antigravityPoolCache', () => {
  it('非对象调用源一律不落桶：读写重置订阅都安全退化为 no-op', () => {
    expect(readAntigravityPoolCache(undefined)).toBeUndefined();
    expect(readAntigravityPoolCache(null)).toBeUndefined();
    expect(readAntigravityPoolCache(42 as unknown as object)).toBeUndefined();

    const snap = snapshot();
    expect(writeAntigravityPoolCache(undefined, snap)).toBe(snap);
    expect(writeAntigravityPoolCache('bridge' as unknown as object, snap)).toBe(snap);

    expect(() => resetAntigravityPoolCache(undefined)).not.toThrow();
    // 从未写过的调用源：reset 无桶可清，安全返回
    expect(() => resetAntigravityPoolCache({})).not.toThrow();
    expect(() => clearAntigravityPoolCache(undefined)).not.toThrow();
    const off = subscribeAntigravityPoolCache(undefined, () => undefined);
    expect(typeof off).toBe('function');
    expect(() => off()).not.toThrow();
  });

  it('同 pool 内低 revision 的旧快照被拦截；跨 poolId 或缺失 revision 时放行', () => {
    const key = {};
    const first = snapshot({ revision: 5 });
    expect(writeAntigravityPoolCache(key, first)).toBe(first);
    expect(readAntigravityPoolCache(key)).toBe(first);

    // 同 pool + 更低 revision → 丢弃晚到的旧快照
    const stale = snapshot({ revision: 4 });
    expect(writeAntigravityPoolCache(key, stale)).toBe(first);
    expect(readAntigravityPoolCache(key)).toBe(first);

    // 换 poolId（重启）→ revision 不可比，放行
    const nextPool = snapshot({ poolId: 'pool-b', revision: 1 });
    expect(writeAntigravityPoolCache(key, nextPool)).toBe(nextPool);
    expect(readAntigravityPoolCache(key)).toBe(nextPool);

    // 缺失 revision → 不参与防倒灌
    const noRevision = snapshot({ poolId: 'pool-b', revision: undefined });
    expect(writeAntigravityPoolCache(key, noRevision)).toBe(noRevision);
  });

  it('订阅者在写入时收到快照、reset 时收到 undefined，退订后不再收到', () => {
    const key = {};
    const seen: Array<AntigravityAccountPoolSnapshot | undefined> = [];
    const off = subscribeAntigravityPoolCache(key, (s) => seen.push(s));

    const snap = snapshot();
    writeAntigravityPoolCache(key, snap);
    resetAntigravityPoolCache(key);
    expect(seen).toEqual([snap, undefined]);

    off();
    writeAntigravityPoolCache(key, snapshot({ revision: 2 }));
    expect(seen).toHaveLength(2);
  });

  it('主进程推送订阅只注册一次，最后一个订阅退订时释放；clear 同样释放', () => {
    const key = {};
    const pushUnsub = vi.fn();
    let pushOnUpdate: ((s: AntigravityAccountPoolSnapshot) => void) | undefined;
    const pushRegister = vi.fn((onUpdate: (s: AntigravityAccountPoolSnapshot) => void) => {
      pushOnUpdate = onUpdate;
      return pushUnsub;
    });

    const seen: Array<AntigravityAccountPoolSnapshot | undefined> = [];
    const offA = subscribeAntigravityPoolCache(key, (s) => seen.push(s), pushRegister);
    const offB = subscribeAntigravityPoolCache(key, () => undefined, pushRegister);
    expect(pushRegister).toHaveBeenCalledTimes(1);

    // 主进程推送回调直接写入缓存并广播给订阅者
    const pushed = snapshot({ revision: 7 });
    pushOnUpdate?.(pushed);
    expect(readAntigravityPoolCache(key)).toBe(pushed);
    expect(seen.at(-1)).toBe(pushed);

    offA();
    expect(pushUnsub).not.toHaveBeenCalled();
    offB();
    expect(pushUnsub).toHaveBeenCalledTimes(1);

    // 重新订阅后 clear 直接释放
    const pushUnsub2 = vi.fn();
    subscribeAntigravityPoolCache(key, () => undefined, () => pushUnsub2);
    clearAntigravityPoolCache(key);
    expect(pushUnsub2).toHaveBeenCalledTimes(1);
    expect(readAntigravityPoolCache(key)).toBeUndefined();
  });

  it('目录变化指纹：空快照为空串，unknown/ready 归一为 ok，其余维度全部参与签名', () => {
    expect(antigravityPoolCatalogSignature(undefined)).toBe('');

    const base = snapshot({
      cliMissing: false,
      activeSlot: 1,
      accounts: [
        { slot: 1, isolated: true, status: 'ready', configured: true, email: 'a@example.com', tier: { id: 'free' }, catalogModels: ['m1'] },
        { slot: 2, isolated: true, status: 'unknown', configured: false },
      ],
    });
    const sig = antigravityPoolCatalogSignature(base);
    expect(sig).toBe('0|1|1:1:ok:a@example.com:free:m1;2:0:ok:::')

    // unknown 与 ready 等价（避免 /usage 轮询风暴），但其它维度变化必须改签名
    const readyInsteadOfUnknown = snapshot({
      ...base,
      accounts: [base.accounts[0]!, { ...base.accounts[1]!, status: 'ready' }],
    });
    expect(antigravityPoolCatalogSignature(readyInsteadOfUnknown)).toBe(sig);

    expect(antigravityPoolCatalogSignature({ ...base, cliMissing: true })).not.toBe(sig);
    expect(antigravityPoolCatalogSignature({ ...base, activeSlot: 2 })).not.toBe(sig);
    expect(
      antigravityPoolCatalogSignature({
        ...base,
        accounts: [base.accounts[0]!, { ...base.accounts[1]!, status: 'auth-required' }],
      }),
    ).not.toBe(sig);
  });
});
