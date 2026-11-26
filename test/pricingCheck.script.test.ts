import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

import { buildBundleEntry } from '../scripts/pricing-check.mjs';

describe('pricing-check：entry.ts 路径生成跨平台安全', () => {
  it('★ Windows 反斜杠根路径统一转成正斜杠并通过 esbuild TS 解析', () => {
    const entry = buildBundleEntry('D:\\demo\\cyberslots');
    expect(entry).toContain('"D:/demo/cyberslots/src/main/usage/pricing.ts"');
    expect(entry).toContain('"D:/demo/cyberslots/src/main/usage/pricingPages.ts"');
    expect(entry).not.toContain('D:\\demo');

    const transformed = transformSync(entry, { loader: 'ts' });
    expect(transformed.code).toContain('D:/demo/cyberslots/src/main/usage/pricing.ts');
    expect(transformed.code).not.toContain('D:democyberslots');
  });

  it('★ 含 $ 与空格的 Windows 根路径不被 replaceAll 替换规则吞写', () => {
    const entry = buildBundleEntry('C:\\Users\\my$dir\\Cyber Slots');
    expect(entry).toContain('"C:/Users/my$dir/Cyber Slots/src/shared/pricingCheck.ts"');
    const transformed = transformSync(entry, { loader: 'ts' });
    expect(transformed.code).toContain('C:/Users/my$dir/Cyber Slots/src/shared/pricingCheck.ts');
  });
});
