import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import { sanitizeRemotePublicPatch } from './rpcHandler';
import type { AppSettings } from '@shared/types';

function settings(extra: Record<string, unknown> = {}): AppSettings {
  return {
    language: 'zh',
    themeMode: 'dark',
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'managed' },
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
    contextFallbackRules: [{ match: 'k3 256k', to: 'k3' }],
    remote: { enabled: false, relayUrl: 'wss://relay.example', hostId: 'host', hostSecretEncrypted: 'x'.repeat(64), devices: [] },
    ...extra,
  } as unknown as AppSettings;
}

describe('sanitizeRemotePublicPatch — 手机端可写字段白名单', () => {
  it('此前被静默丢弃的字段现在能写：主题/语言/币种/汇率/代码折叠', () => {
    const patch = sanitizeRemotePublicPatch(
      { mobileTheme: 'light', mobileLanguage: 'en', displayCurrency: 'cny', cnyRate: 7.34567, codeCollapseThreshold: 42 },
      settings(),
    );
    expect(patch).not.toBeNull();
    expect(patch?.remote?.mobileTheme).toBe('light');
    expect(patch?.remote?.mobileLanguage).toBe('en');
    // 合并写回不得丢掉配对凭据
    expect(patch?.remote?.hostSecretEncrypted).toBe('x'.repeat(64));
    expect(patch?.displayCurrency).toBe('cny');
    expect(patch?.cnyRate).toBeCloseTo(7.3457, 4);
    expect(patch?.codeCollapseThreshold).toBe(42);
  });

  it('Kimi 统一子代理模型可写并可显式恢复 inherit；force 可缺省按 false；非法对象拒绝', () => {
    for (const cfg of [{ model: 'kimi-alias', force: true }, { model: 'inherit', force: false }]) {
      expect(sanitizeRemotePublicPatch({ kimiSubagentModel: cfg }, settings())?.kimiSubagentModel).toEqual(cfg);
    }
    expect(sanitizeRemotePublicPatch({ kimiSubagentModel: { model: 'kimi-alias' } }, settings())?.kimiSubagentModel)
      .toEqual({ model: 'kimi-alias', force: false });
    for (const cfg of [null, [], { model: '', force: false }, { model: 'k', force: 'true' }]) {
      expect(sanitizeRemotePublicPatch({ kimiSubagentModel: cfg }, settings())).toBeNull();
    }
    expect(sanitizeRemotePublicPatch({}, settings({ kimiSubagentModel: { model: 'k', force: true } }))?.kimiSubagentModel).toBeUndefined();
  });

  it('非法枚举不写；数值越界按区间钳位', () => {
    const patch = sanitizeRemotePublicPatch(
      { mobileTheme: 'neon', mobileLanguage: 'fr', displayCurrency: 'eur', cnyRate: 0, codeCollapseThreshold: -5 },
      settings(),
    );
    // 枚举非法 = 不落该字段（不产生无意义回写）
    expect(patch?.remote).toBeUndefined();
    expect(patch?.displayCurrency).toBeUndefined();
    // 数值越界与其它数值项同口径：钳到区间边界
    expect(patch?.cnyRate).toBe(1);
    expect(patch?.codeCollapseThreshold).toBe(0);
  });

  it('HTML 预览开关：合法布尔值落盘，非法值静默忽略', () => {
    const ok = sanitizeRemotePublicPatch({ htmlPreviewEnabled: false, htmlPreviewExternalResources: true }, settings());
    expect(ok?.htmlPreviewEnabled).toBe(false);
    expect(ok?.htmlPreviewExternalResources).toBe(true);

    // 非法值（字符串/数值/缺失）不写入，也不报错
    const bad = sanitizeRemotePublicPatch(
      { htmlPreviewEnabled: 'yes', htmlPreviewExternalResources: 1 } as unknown as Record<string, unknown>,
      settings(),
    );
    expect(bad?.htmlPreviewEnabled).toBeUndefined();
    expect(bad?.htmlPreviewExternalResources).toBeUndefined();
  });

  it('新增的无人值守/自动信任/终端回滚/降切规则走各自校验', () => {
    const patch = sanitizeRemotePublicPatch(
      {
        workspaceAutoTrust: true,
        terminalScrollback: true,
        errorRetry: { enabled: true, maxAttempts: 99, initialDelayMs: 5 },
        contextFallbackRules: [{ match: ' k3 256k ', to: 'k3' }, { match: 'a', to: 'a' }],
      },
      settings(),
    );
    expect(patch?.workspaceAutoTrust).toBe(true);
    expect(patch?.terminalScrollback).toBe(true);
    // 次数钳到 10；退避字段不接受远端覆盖
    expect(patch?.errorRetry).toEqual({ enabled: true, maxAttempts: 10, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 });
    expect(patch?.contextFallbackRules).toEqual([{ match: 'k3 256k', to: 'k3' }]);
  });
});
