import { describe, expect, it } from 'vitest';

import {
  decideAfterInstall,
  needsCertification,
  resolveUpdateTarget,
  verifyConfirmReceipt,
} from './engineCliUpdatePolicy';

describe('resolveUpdateTarget：钉版本而不是把 @latest 交给 npm 漂移', () => {
  it('latest 已认证 → 目标 latest', () => {
    expect(
      resolveUpdateTarget({ latest: '2.5.0', current: '2.4.0', certified: ['2.5.0'] }),
    ).toEqual({ to: '2.5.0', certified: true, reason: 'latest' });
  });

  it('latest 未认证（2.5.3）→ 取最高已认证且 > current（2.5.2）', () => {
    const target = resolveUpdateTarget({
      latest: '2.5.3',
      current: '2.5.0',
      certified: ['2.5.0', '2.5.2'],
    });
    // 关键负例：改回「普通引擎恒返回 latest」→ 这里变成 2.5.3，用例红。
    expect(target).toEqual({ to: '2.5.2', certified: true, reason: 'certified-newer' });
  });

  it('已认证候选不高于 current → 不降级，保留 latest（未认证）由认证闸拦截', () => {
    expect(
      resolveUpdateTarget({ latest: '2.5.3', current: '2.5.2', certified: ['2.5.0', '2.5.2'] }),
    ).toEqual({ to: '2.5.3', certified: false, reason: 'unknown' });
  });

  it('allowUncertified：目标仍是 latest（不得静默改成旧认证版）', () => {
    expect(
      resolveUpdateTarget({
        latest: '2.5.3',
        current: '2.5.0',
        certified: ['2.5.2'],
        allowUncertified: true,
      }),
    ).toEqual({ to: '2.5.3', certified: false, reason: 'latest' });
  });

  it('无认证体系：目标 latest，certified=undefined（不冒充认证）', () => {
    expect(resolveUpdateTarget({ latest: '9.9.9', current: '1.0.0' })).toEqual({
      to: '9.9.9',
      certified: undefined,
      reason: 'latest',
    });
  });

  it('latest 未知 → 不凭空钉版本（交给认证闸拒绝，而不是猜一个目标去装）', () => {
    // 目标必须落在「registry 确认可达」的范围内：latest 未知时无法判断上限，
    // 猜一个更高的认证版本会让执行器去装一个未确认存在的版本。
    expect(
      resolveUpdateTarget({ latest: undefined, current: '1.0.0', certified: ['1.1.0', '2.0.0'] }),
    ).toEqual({ to: undefined, certified: false, reason: 'unknown' });
  });

  it('latest 未知 + 用户显式 allowUncertified → 仍无目标（不猜）', () => {
    expect(
      resolveUpdateTarget({
        latest: undefined,
        current: '1.0.0',
        certified: ['1.1.0'],
        allowUncertified: true,
      }),
    ).toEqual({ to: undefined, certified: false, reason: 'unknown' });
  });

  it('有体系但零认证版本（[]）：目标 latest 但 certified=false', () => {
    expect(resolveUpdateTarget({ latest: '2.5.3', current: '2.5.0', certified: [] })).toEqual({
      to: '2.5.3',
      certified: false,
      reason: 'unknown',
    });
  });
});

describe('needsCertification：装前/装后同一谓词', () => {
  it('无清单引擎永不设闸；空清单/未知版本必须设闸', () => {
    expect(needsCertification({ certifiedList: undefined, version: '9.9.9' })).toBe(false);
    expect(needsCertification({ certifiedList: [], version: '9.9.9' })).toBe(true);
    expect(needsCertification({ certifiedList: ['2.5.0'], version: undefined })).toBe(true);
    expect(needsCertification({ certifiedList: ['2.5.0'], version: '2.5.0' })).toBe(false);
    expect(needsCertification({ certifiedList: ['2.5.0'], version: '2.5.1' })).toBe(true);
  });

  it('allowUncertified 只放行（谓词返回 false），不改动清单', () => {
    expect(
      needsCertification({ certifiedList: ['2.5.0'], version: '2.5.3', allowUncertified: true }),
    ).toBe(false);
  });
});

describe('decideAfterInstall：装后闸与回滚口径', () => {
  it('读不到版本 → version-unreadable 且回滚', () => {
    expect(
      decideAfterInstall({ before: '1.0.0', target: '2.0.0', method: 'npm', certifiedList: [] }),
    ).toEqual({ code: 'version-unreadable', rollback: true, reason: 'version-unreadable' });
  });

  it('版本仍低于目标 → version-unchanged 且回滚', () => {
    expect(
      decideAfterInstall({
        before: '1.0.0',
        after: '1.0.0',
        target: '2.0.0',
        method: 'npm',
        certifiedList: ['2.0.0'],
      }),
    ).toEqual({ code: 'version-unchanged', rollback: true, reason: 'version-unchanged' });
  });

  it('装后未认证 → uncertified-after-install 回滚', () => {
    expect(
      decideAfterInstall({
        before: '1.0.0',
        after: '2.5.3',
        target: '2.5.3',
        method: 'npm',
        certifiedList: ['2.5.0'],
      }),
    ).toEqual({
      code: 'uncertified-after-install',
      rollback: true,
      reason: 'uncertified-after-install',
    });
  });

  it('allowUncertified=true → 装后**不得**再撤销用户选择（rollback:false）', () => {
    expect(
      decideAfterInstall({
        before: '1.0.0',
        after: '2.5.3',
        target: '2.5.3',
        method: 'npm',
        certifiedList: ['2.5.0'],
        allowUncertified: true,
      }),
    ).toEqual({ code: 'ok', rollback: false });
  });

  it('无认证清单 → 永不因认证回滚', () => {
    expect(
      decideAfterInstall({
        before: '1.0.0',
        after: '9.9.9',
        target: '9.9.9',
        method: 'npm',
        certifiedList: undefined,
      }),
    ).toEqual({ code: 'ok', rollback: false });
  });

  it('self 形态无 target → 不做认证判定', () => {
    expect(
      decideAfterInstall({
        before: '2.1.0',
        after: '2.1.0',
        method: 'self',
        certifiedList: [],
      }),
    ).toEqual({ code: 'ok', rollback: false });
  });

  it('装后已认证但版本 ≠ target → 不回滚（避免二次破坏性重装）', () => {
    expect(
      decideAfterInstall({
        before: '1.0.0',
        after: '2.0.1',
        target: '2.0.0',
        method: 'npm',
        certifiedList: ['2.0.0', '2.0.1'],
      }),
    ).toEqual({ code: 'ok', rollback: false });
  });
});

describe('verifyConfirmReceipt：确认时目标 = 执行时目标', () => {
  const base = { engine: 'kimi', from: '2.5.0', to: '2.5.2' };

  it('一致放行；缺失/引擎/from/to 不一致都拒绝', () => {
    expect(verifyConfirmReceipt({ ...base, receipt: { ...base } })).toEqual({ ok: true });
    expect(verifyConfirmReceipt({ ...base, receipt: undefined })).toEqual({
      ok: false,
      reason: 'missing-receipt',
    });
    expect(
      verifyConfirmReceipt({ ...base, receipt: { ...base, engine: 'omp' } }),
    ).toEqual({ ok: false, reason: 'engine-mismatch' });
    expect(
      verifyConfirmReceipt({ ...base, receipt: { ...base, from: '2.4.0' } }),
    ).toEqual({ ok: false, reason: 'from-mismatch' });
    expect(
      verifyConfirmReceipt({ ...base, receipt: { ...base, to: '2.5.3' } }),
    ).toEqual({ ok: false, reason: 'to-mismatch' });
  });

  it('可选的 from/to 必须逐项相等（undefined 不能与字符串混同）', () => {
    expect(
      verifyConfirmReceipt({
        engine: 'claude',
        receipt: { engine: 'claude', to: '2.1.0' },
        to: '2.1.0',
      }),
    ).toEqual({ ok: true });
    expect(
      verifyConfirmReceipt({ engine: 'claude', receipt: { engine: 'claude' }, to: '2.1.0' }),
    ).toEqual({ ok: false, reason: 'to-mismatch' });
  });
});
