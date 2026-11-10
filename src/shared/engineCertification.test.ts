import { describe, expect, it } from 'vitest';

import { certifiedVersionList, isVersionCertified } from './engineCertification';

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
    expect(certifiedVersionList('claude')).toBeUndefined();
    expect(isVersionCertified('claude', undefined)).toBeUndefined();
    expect(isVersionCertified('claude', '9.9.9')).toBeUndefined();
  });
});
