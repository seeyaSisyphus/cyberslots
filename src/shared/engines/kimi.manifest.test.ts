import { describe, expect, it } from 'vitest';

import { kimiKapCatalogAvailable } from './kimi.manifest';

describe('kimiKapCatalogAvailable — KAP 目录通道单一谓词', () => {
  it('仅已安装 KAP 包或已有活实例时可用，普通 CLI version 不算', () => {
    expect(kimiKapCatalogAvailable(undefined)).toBe(false);
    expect(kimiKapCatalogAvailable({ installed: false, running: false })).toBe(false);
    expect(kimiKapCatalogAvailable({ installed: false, running: false, version: '1.2.3' })).toBe(false);
    expect(kimiKapCatalogAvailable({ installed: true, running: false })).toBe(true);
    expect(kimiKapCatalogAvailable({ installed: false, running: true })).toBe(true);
  });
});
