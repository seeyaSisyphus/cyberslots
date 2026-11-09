import { afterEach, describe, expect, it } from 'vitest';

import { rememberAntigravityCatalog, setAntigravityCatalogAuthority } from './antigravity/antigravityCatalog';
import { engineEffortsFor } from './engineEffortProviders';

const hosts = {} as never;

afterEach(() => setAntigravityCatalogAuthority('test-missing-catalog'));

describe('engineEffortProviders · Antigravity 目录身份', () => {
  it('按会话 catalogKey 读取对应账号的档位，不串用最近探测目录', async () => {
    rememberAntigravityCatalog([{ slug: 'm', efforts: ['low'], defaultEffort: 'low' }], 'account-1');
    rememberAntigravityCatalog([{ slug: 'm', efforts: ['low', 'medium'], defaultEffort: 'medium' }], 'account-2');
    await expect(engineEffortsFor('antigravity', 'm', { antigravityCatalogKey: 'account-2' } as never)).resolves.toEqual({ efforts: ['low', 'medium'], defaultEffort: 'medium' });
    setAntigravityCatalogAuthority('account-1');
    await expect(engineEffortsFor('antigravity', 'm', hosts)).resolves.toEqual({ efforts: ['low'], defaultEffort: 'low' });
  });
});
