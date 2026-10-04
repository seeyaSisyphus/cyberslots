import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import type { SettingsStore } from '../config/settings';
import { sanitizeKimiSubagentModel } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { AppSettings } from '@shared/types';
import { RpcHandler, sanitizeRemotePublicPatch, type RpcCtx } from './rpcHandler';
import type { RemoteService } from './remoteService';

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

  it('硬件告警阈值：部分更新保住另一字段，越界钳位，非法回退当前值', () => {
    const base = settings({
      deviceMonitor: { thresholdPercent: 80, minDurationSec: 20 },
    });

    // 只传阈值：时长必须保住旧值（部分更新语义）
    expect(sanitizeRemotePublicPatch({ deviceMonitor: { thresholdPercent: 70 } }, base)?.deviceMonitor)
      .toEqual({ thresholdPercent: 70, minDurationSec: 20 });

    // 只传时长：阈值保住旧值
    expect(sanitizeRemotePublicPatch({ deviceMonitor: { minDurationSec: 30 } }, base)?.deviceMonitor)
      .toEqual({ thresholdPercent: 80, minDurationSec: 30 });

    // 越界钳位到共享边界
    expect(sanitizeRemotePublicPatch({ deviceMonitor: { thresholdPercent: 0 } }, base)?.deviceMonitor)
      .toEqual({ thresholdPercent: 1, minDurationSec: 20 });
    expect(sanitizeRemotePublicPatch({ deviceMonitor: { minDurationSec: 99999 } }, base)?.deviceMonitor)
      .toEqual({ thresholdPercent: 80, minDurationSec: 600 });

    // 低阈值原样透传（不受人为下限影响）
    expect(sanitizeRemotePublicPatch({ deviceMonitor: { thresholdPercent: 10 } }, base)?.deviceMonitor)
      .toEqual({ thresholdPercent: 10, minDurationSec: 20 });

    // 非法值回退当前值；非对象形状整条不写
    expect(sanitizeRemotePublicPatch({ deviceMonitor: { thresholdPercent: 'abc' } }, base)?.deviceMonitor)
      .toEqual({ thresholdPercent: 80, minDurationSec: 20 });
    expect(sanitizeRemotePublicPatch({ deviceMonitor: [] }, base)?.deviceMonitor).toBeUndefined();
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

describe('settings.update — 内置代理开关（手机端写入链）', () => {
  const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

  /** 最小 RpcHandler 夹具：settings 用可变 current 模拟真落库，sessions 只注册我们
   *  要观察的副作用（refreshBuiltinAgentSwitches）。 */
  function harness(before: AppSettings): { rpc: RpcHandler; refresh: ReturnType<typeof vi.fn> } {
    const refresh = vi.fn();
    let current = before;
    const rpc = new RpcHandler({
      settings: {
        get: () => current,
        set: (p: Partial<AppSettings>) => {
          current = { ...current, ...p } as AppSettings;
          return current;
        },
      } as unknown as SettingsStore,
      sessions: { refreshBuiltinAgentOverrides: refresh } as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn() } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    });
    return { rpc, refresh };
  }

  it('开关可写：白名单放行（值只做选择，逐键合法性仍归 SettingsStore.set）', () => {
    expect(sanitizeRemotePublicPatch({ builtinAgentSwitches: ['claude:Explore'] }, settings())?.builtinAgentSwitches)
      .toEqual(['claude:Explore']);
    expect(sanitizeRemotePublicPatch({ builtinAgentSwitches: [] }, settings())?.builtinAgentSwitches).toEqual([]);
    // 形状非法（非数组 / 含非字符串项）→ 整 patch 拒绝，不产生半截写入。
    for (const bad of ['claude:Explore', { 0: 'claude:Explore' }, ['claude:Explore', 42]]) {
      expect(sanitizeRemotePublicPatch({ builtinAgentSwitches: bad }, settings())).toBeNull();
    }
    expect(sanitizeRemotePublicPatch({ builtinAgentTakeovers: ['claude:Explore'] }, settings())?.builtinAgentTakeovers)
      .toEqual(['claude:Explore']);
    for (const bad of ['claude:Explore', ['claude:Explore', 42]]) {
      expect(sanitizeRemotePublicPatch({ builtinAgentTakeovers: bad }, settings())).toBeNull();
    }
  });

  it('开启与关闭都刷新涉及引擎（漏了这一步手机改了不生效 —— 桌面 IPC 同一条链）', async () => {
    const on = harness(settings());
    await on.rpc.handle('settings.update', { builtinAgentSwitches: ['claude:Explore'] }, ctx);
    expect(on.refresh).toHaveBeenCalledWith(['claude']);

    const takeover = harness(settings());
    await takeover.rpc.handle('settings.update', { builtinAgentTakeovers: ['claude:Explore'] }, ctx);
    expect(takeover.refresh).toHaveBeenCalledWith(['claude']);

    const off = harness(settings({ builtinAgentSwitches: ['claude:Explore'] }));
    await off.rpc.handle('settings.update', { builtinAgentSwitches: [] }, ctx);
    expect(off.refresh).toHaveBeenCalledWith(['claude']);
  });

  it('形状非法 → -32602 且不落库不刷新', async () => {
    const { rpc, refresh } = harness(settings());
    await expect(rpc.handle('settings.update', { builtinAgentSwitches: 'claude:Explore' }, ctx)).rejects.toThrow();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('settings.update — kimi 统一子代理模型（2026-10-04「设置保存失败」回归）', () => {
  const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

  /** 夹具：settings.set 走**真** sanitizeKimiSubagentModel，才能复现「入口判非法 →
   *  patch 为 null → -32602」这条真实链路（假 set 会把事故掩盖成假绿）。 */
  function harness(before: AppSettings): { rpc: RpcHandler; current: () => AppSettings } {
    let current = before;
    const rpc = new RpcHandler({
      settings: {
        get: () => current,
        set: (p: Partial<AppSettings>) => {
          const clean = { ...p };
          if (p.kimiSubagentModel !== undefined) clean.kimiSubagentModel = sanitizeKimiSubagentModel(p.kimiSubagentModel);
          current = { ...current, ...clean } as AppSettings;
          return current;
        },
      } as unknown as SettingsStore,
      sessions: { requestSubagentApply: vi.fn() } as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn() } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    });
    return { rpc, current: () => current };
  }

  /** 用户机器上 config.toml 的**真实**别名 —— 手机端下拉铺的就是这些值。 */
  const REAL_ALIASES = ['k3', 'k3-256k', 'm3', 'wb/deepseek-flash', 'wb/g:deepseek-flash', 'GLM 5.3', 'Kimi K3'];

  it('真别名经 RPC 写入不报 -32602，且如实落库（手机端点一下就该成功）', async () => {
    for (const model of REAL_ALIASES) {
      const { rpc, current } = harness(settings());
      const res = await rpc.handle('settings.update', { kimiSubagentModel: { model, force: false } }, ctx);
      expect((res as { kimiSubagentModel: unknown }).kimiSubagentModel, `alias ${JSON.stringify(model)}`).toEqual({ model, force: false });
      expect(current().kimiSubagentModel, `alias ${JSON.stringify(model)} must persist`).toEqual({ model, force: false });
    }
  });

  it('控制字符仍走整包拒绝（-32602）—— 放行真别名不等于放开注入面', async () => {
    const { rpc } = harness(settings());
    await expect(rpc.handle('settings.update', { kimiSubagentModel: { model: 'bad\nmodel', force: false } }, ctx))
      .rejects.toMatchObject({ code: -32602 });
  });
});
