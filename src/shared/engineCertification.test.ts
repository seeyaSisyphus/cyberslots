import { describe, expect, it } from 'vitest';

import { certifiedState, certifiedVersionList, isVersionCertified, testedRange } from './engineCertification';

describe('引擎版本认证清单', () => {
  it('只有 probe 证据版本可认证：未登记版本/未知版本一律 false，认证体系始终生效', () => {
    // 清单只收有 recorded + engineVersionSource=probe 台账条目的版本（见台账）。
    expect(isVersionCertified('kimi', '2.5.2')).toBe(true);
    expect(isVersionCertified('kimi', '2.5.0')).toBe(false);
    expect(isVersionCertified('kimi', '2.6.0')).toBe(false);
    // 有清单但目标版本未知 = 无法证明已认证，必须 false（不能与「未建立清单」混同）。
    expect(isVersionCertified('kimi', undefined)).toBe(false);
    // 有清单（即使为空）≠ 未建立体系：闸门必须仍然生效。
    expect(certifiedVersionList('kimi')).toEqual(['2.5.2']);
    expect(certifiedVersionList('kimi')).not.toBeUndefined();
    // 用**当前确实没有认证体系**的引擎做对照：claude 2.1.322 / codex 0.167.0 已认证，
    // opencode 还没有录到 probe 证据。
    expect(certifiedVersionList('opencode')).toBeUndefined();
    expect(isVersionCertified('opencode', undefined)).toBeUndefined();
    expect(isVersionCertified('opencode', '9.9.9')).toBeUndefined();
  });
});

describe('certifiedState：当前安装版本的四态（设置页徽标唯一判据）', () => {
  it('命中清单 → certified，不含清单的版本 → uncertified', () => {
    // 三条现有认证版本都必须落 certified（否则设置页会给已认证版本挂徽标）。
    expect(certifiedState('dsh', '0.2.2-rc.1')).toBe('certified');
    expect(certifiedState('kimi', '2.5.2')).toBe('certified');
    expect(certifiedState('omp', '18.18.6')).toBe('certified');
    expect(certifiedState('kimi', '2.5.0')).toBe('uncertified');
    expect(certifiedState('kimi', '9.9.9')).toBe('uncertified');
  });

  it('当前版本未探到 / 空串 → unknown（读不到 ≠ 未认证，与升级闸刻意相反）', () => {
    expect(certifiedState('kimi', undefined)).toBe('unknown');
    expect(certifiedState('kimi', null)).toBe('unknown');
    expect(certifiedState('kimi', '')).toBe('unknown');
    expect(certifiedState('kimi', '   ')).toBe('unknown');
  });

  it('无认证体系 → no-system（先判体系，current 未知也不落 unknown）', () => {
    expect(certifiedState('opencode', '1.0.0')).toBe('no-system');
    expect(certifiedState('opencode', '9.9.9')).toBe('no-system');
    expect(certifiedState('opencode', undefined)).toBe('no-system');
  });

  it('版本串同源规范化：截断掉预发布尾巴仍认作同版，不同预发布/主版本必须未认证', () => {
    // engineConfigs 的 `--version` 兜底正则只取 x.y.z，dsh 的认证条目是 0.2.2-rc.1：
    // 若只做精确比较，已认证的 rc 版会被永久误判为未认证。
    expect(certifiedState('dsh', '0.2.2')).toBe('certified');
    // 不同预发布是不同构建，不能被主版本号吞掉。
    expect(certifiedState('dsh', '0.2.2-rc.2')).toBe('uncertified');
    expect(certifiedState('dsh', '0.2.3')).toBe('uncertified');
    // 稳定版清单条目不被预发布串冒认。
    expect(certifiedState('kimi', '2.5.2-rc.1')).toBe('uncertified');
    // 四段版本不能被截成三段后与清单假匹配（解析必须整串锚定）。
    expect(certifiedState('kimi', '2.5.2.1')).toBe('uncertified');
    // checkCurrent 会剥掉 v 前缀；两种形态都按同版处理。
    expect(certifiedState('kimi', 'v2.5.2')).toBe('certified');
  });

  it('前后空格 trim 后比较', () => {
    expect(certifiedState('kimi', ' 2.5.2 ')).toBe('certified');
    expect(certifiedState('kimi', '  2.5.0  ')).toBe('uncertified');
  });
});

describe('testedRange：已测区间由证据集合派生（G5）', () => {
  it('每个有认证体系的引擎：versions 与认证清单逐项一致，min/max 是端点', () => {
    for (const engine of ['dsh', 'kimi', 'omp', 'claude', 'codex', 'antigravity'] as const) {
      const range = testedRange(engine);
      expect(range, `${engine} 缺少 testedRange`).toBeDefined();
      // 顺序由实现决定（按版本核心号），这里只断言**集合一致**，避免与排序细节耦合。
      expect([...range!.versions].sort()).toEqual([...(certifiedVersionList(engine) ?? [])].sort());
      expect(range!.min).toBe(range!.versions[0]);
      expect(range!.max).toBe(range!.versions[range!.versions.length - 1]);
      expect(range!.versions).toContain(range!.min);
      expect(range!.versions).toContain(range!.max);
    }
  });

  it('无认证体系的引擎 → undefined（与 certifiedVersionList 同口径）', () => {
    // pi 自 2026-11-11 起已建立认证体系（1.5.2 probe 证据），不再是无体系引擎；
    // 无体系样本改用仍未登记的 opencode / qoder。
    expect(testedRange('opencode')).toBeUndefined();
    expect(testedRange('qoder')).toBeUndefined();
    expect(testedRange('qoder')).toBeUndefined();
  });

  it('区间不是「字符串范围」：未录过的版本不在 versions 里', () => {
    expect(testedRange('kimi')!.versions).not.toContain('2.5.3');
    expect(testedRange('codex')!.versions).not.toContain('0.168.0');
  });
});
