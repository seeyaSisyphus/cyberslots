import { describe, expect, it } from 'vitest';

import { isVersionCertified } from './engineCertification';

describe('引擎版本认证清单', () => {
  it('精确匹配：清单内 true、清单外 false、未建立清单 undefined', () => {
    expect(isVersionCertified('kimi', '2.5.0')).toBe(true);
    expect(isVersionCertified('kimi', '2.6.0')).toBe(false);
    // 有清单但目标版本未知 = 无法证明已认证，必须 false（不能与「未建立清单」混同）。
    expect(isVersionCertified('kimi', undefined)).toBe(false);
    expect(isVersionCertified('claude', undefined)).toBeUndefined();
    expect(isVersionCertified('claude', '9.9.9')).toBeUndefined();
  });
});
