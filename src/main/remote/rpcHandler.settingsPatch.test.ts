import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-test', on: () => undefined, whenReady: () => Promise.resolve() },
  BrowserWindow: class {},
  powerMonitor: { on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
}));

import { SettingsStore, sanitizeKimiSubagentModel } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { AppSettings, RaceSettings } from '@shared/types';
import type { PublicSettings, RemoteRaceDefaults } from '@shared/remote';
import { RpcHandler, sanitizeRemotePublicPatch, type RpcCtx } from './rpcHandler';
import { sessionContinue, sessionRetryNow, type RpcSessionControlHost } from './rpcSessionControlHandlers';
import { mergeComposerLayout, resolveComposerPlacement } from '@shared/composerLayout';
import type { RemoteService } from './remoteService';

function settings(extra: Record<string, unknown> = {}): AppSettings {
  return {
    language: 'zh',
    themeMode: 'dark',
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'managed' },
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 },
    remote: { enabled: false, relayUrl: 'wss://relay.example', hostId: 'host', hostSecretEncrypted: 'x'.repeat(64), devices: [] },
    // 各栏黑名单各自独立（opencode / omp / pi）：夹具给全各栏，「互不串写」类断言才有真实基准。
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    piHiddenModels: [],
    ...extra,
  } as unknown as AppSettings;
}

describe('sanitizeRemotePublicPatch — 手机端可写字段白名单', () => {
  it('旧手机包 POST 已移除的 vision 字段：静默忽略、不报错、不产生 vision 写入', () => {
    const patch = sanitizeRemotePublicPatch({ language: 'en', vision: { enabled: true } }, settings());
    expect(patch).not.toBeNull();
    expect(patch?.language).toBe('en');
    expect(Object.prototype.hasOwnProperty.call(patch, 'vision')).toBe(false);
  });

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

  it('新增的无人值守/自动信任走各自校验', () => {
    const patch = sanitizeRemotePublicPatch(
      {
        workspaceAutoTrust: true,
        errorRetry: { enabled: true, maxAttempts: 99, initialDelayMs: 5 },
      },
      settings(),
    );
    expect(patch?.workspaceAutoTrust).toBe(true);
    // 次数钳到 10；退避字段不接受远端覆盖
    expect(patch?.errorRetry).toEqual({ enabled: true, maxAttempts: 10, initialDelayMs: 1000, maxDelayMs: 60_000, jitterRatio: 0.2 });
  });
});

describe('sanitizeRemotePublicPatch — Composer 布局增量写', () => {
  const base = (): AppSettings =>
    settings({
      composerLayout: {
        desktop: {
          placements: { plan: 'menu', goal: 'inline', race: 'menu' },
        },
        mobile: {
          placements: { expand: 'menu' },
        },
        mobileActiveShortcuts: false,
      },
    });

  it('只改移动端与快捷开关：忽略桌面端修改与移动端非法 inline，保留其它设备动作', () => {
    const patch = sanitizeRemotePublicPatch(
      {
        composerLayout: {
          desktop: { placements: { plan: 'inline' } },
          mobile: { placements: { plan: 'inline', expand: 'auto' }, order: ['plan', 'goal'] },
        },
      },
      base(),
    );
    expect(patch?.composerLayout).toEqual({
      mobile: {
        placements: { expand: 'auto' },
        order: [
          'plan',
          'goal',
          'photos',
          'files',
          'expand',
          'permission',
          'prompts',
          'swarm',
          'tower',
          'race',
          'xagent',
          'sessionLink',
        ],
      },
    });

    const layout = mergeComposerLayout(base().composerLayout, patch?.composerLayout);
    expect(layout.desktop).toEqual(base().composerLayout?.desktop);
    expect(layout.mobile?.placements).toBeUndefined();
    expect(layout.mobile?.order?.[0]).toBe('plan');
  });

  it('动作 null 只清该动作并回落到默认；mobile: null 可整端复位且桌面不动', () => {
    const patch = sanitizeRemotePublicPatch(
      {
        composerLayout: {
          desktop: null,
          mobile: { placements: { expand: null }, order: null },
        },
      },
      base(),
    );
    expect(patch?.composerLayout).toEqual({ mobile: { placements: { expand: null }, order: null } });

    const layout = mergeComposerLayout(base().composerLayout, patch?.composerLayout);
    expect(layout.desktop?.placements).toEqual({ plan: 'menu', goal: 'inline', race: 'menu' });
    expect(layout.mobile).toBeUndefined();
    expect(layout.mobileActiveShortcuts).toBe(false);
    // 动作覆盖清掉后查询回落到移动端默认 auto。
    expect(resolveComposerPlacement(layout, 'mobile', 'expand')).toBe('auto');

    const withExpandMenu = mergeComposerLayout(layout, { mobile: { placements: { expand: 'menu' } } });
    const fullReset = sanitizeRemotePublicPatch({ composerLayout: { mobile: null } }, base());
    expect(fullReset?.composerLayout).toEqual({ mobile: null });
    const resetMerged = mergeComposerLayout(withExpandMenu, fullReset?.composerLayout);
    expect(resetMerged.mobile).toBeUndefined();
    expect(resetMerged.desktop).toEqual(layout.desktop);
  });

  it('非法 auto 不进入设置；mobileActiveShortcuts 可写可清', () => {
    const invalidAuto = sanitizeRemotePublicPatch(
      { composerLayout: { mobile: { placements: { plan: 'auto', expand: 'auto' } } } },
      settings(),
    );
    expect(invalidAuto?.composerLayout).toEqual({ mobile: { placements: { expand: 'auto' } } });
    expect(
      mergeComposerLayout(undefined, invalidAuto?.composerLayout).mobile?.placements?.plan,
    ).toBeUndefined();

    const toggled = sanitizeRemotePublicPatch(
      { composerLayout: { mobileActiveShortcuts: true } },
      base(),
    );
    expect(toggled?.composerLayout).toEqual({ mobileActiveShortcuts: true });
    const toggledLayout = mergeComposerLayout(base().composerLayout, toggled?.composerLayout);
    expect(toggledLayout.mobileActiveShortcuts).toBe(true);
    expect(toggledLayout.desktop).toEqual(base().composerLayout?.desktop);
    expect(toggledLayout.mobile).toEqual(base().composerLayout?.mobile);

    const cleared = sanitizeRemotePublicPatch(
      { composerLayout: { mobileActiveShortcuts: null } },
      base(),
    );
    expect(cleared?.composerLayout).toEqual({ mobileActiveShortcuts: null });
    const clearedLayout = mergeComposerLayout(base().composerLayout, cleared?.composerLayout);
    expect(clearedLayout.mobileActiveShortcuts).toBeUndefined();
    expect(clearedLayout.desktop).toEqual(base().composerLayout?.desktop);
    expect(clearedLayout.mobile).toEqual(base().composerLayout?.mobile);
  });

  it('非对象 composerLayout 整 patch 拒绝，不产生半截写入', () => {
    for (const bad of [[], 'layout', null]) {
      expect(sanitizeRemotePublicPatch({ composerLayout: bad }, base())).toBeNull();
    }
  });

  it('不含合法移动端字段的 composerLayout 补丁不附带空 composerLayout: {} 对象', () => {
    const desktopOnly = sanitizeRemotePublicPatch(
      {
        composerLayout: { desktop: { placements: { files: 'menu' }, order: ['files', 'photos'] } },
        htmlPreviewEnabled: false,
      },
      base(),
    );
    expect(desktopOnly).toEqual({ htmlPreviewEnabled: false });
    expect('composerLayout' in desktopOnly!).toBe(false);

    const invalidMobileInline = sanitizeRemotePublicPatch(
      {
        composerLayout: { mobile: { placements: { files: 'inline', unknown: 'menu' } } },
      },
      base(),
    );
    expect(invalidMobileInline).toEqual({});
    expect('composerLayout' in invalidMobileInline!).toBe(false);
  });
});

describe('SettingsStore — composerLayout 迁移与增量 set', () => {
  it('migrate 消毒、set 按设备/子字段增量合并并落盘；非法 auto 不进入设置', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cyberslots-composer-layout-'));
    try {
      writeFileSync(
        join(dir, 'settings.json'),
        JSON.stringify({
          composerLayout: {
            desktop: { placements: { plan: 'auto', goal: 'menu', photos: 'inline' } },
            mobile: { placements: { expand: 'menu', swarm: 'inline' } },
            mobileActiveShortcuts: false,
          },
        }),
        'utf8',
      );

      const store = new SettingsStore(dir);
      expect(store.get().composerLayout).toEqual({
        desktop: { placements: { goal: 'menu' } },
        mobile: { placements: { expand: 'menu' } },
        mobileActiveShortcuts: false,
      });

      const merged = store.set({
        composerLayout: { desktop: { placements: { plan: 'inline', files: 'inline', race: 'menu' } } },
      });
      expect(merged.composerLayout).toEqual({
        desktop: { placements: { goal: 'menu', files: 'inline', race: 'menu' } },
        mobile: { placements: { expand: 'menu' } },
        mobileActiveShortcuts: false,
      });

      const cleared = store.set({
        composerLayout: { desktop: null, mobile: { placements: { expand: null } } },
      });
      expect(cleared.composerLayout).toEqual({
        mobileActiveShortcuts: false,
      });

      const disk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as {
        composerLayout?: unknown;
      };
      expect(disk.composerLayout).toEqual(cleared.composerLayout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('settings.update — Composer 布局真实 handler 接缝', () => {
  const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

  it('只写 mobile，回包与权威值保留其他档案；清除后不复活', async () => {
    let current = settings({
      composerLayout: {
        desktop: { placements: { race: 'menu' } },
        mobile: { placements: { expand: 'menu' } },
        mobileActiveShortcuts: false,
      },
    });
    const rpc = new RpcHandler({
      settings: {
        get: () => current,
        set: (p: Partial<AppSettings>) => {
          current = {
            ...current,
            ...p,
            composerLayout: mergeComposerLayout(current.composerLayout, p.composerLayout),
          };
          return current;
        },
      } as unknown as SettingsStore,
      sessions: {} as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push: vi.fn() } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    });

    const res = await rpc.handle('settings.update', {
      composerLayout: {
        desktop: { placements: { race: 'inline' } },
        mobile: { placements: { expand: 'menu' }, order: ['swarm', 'photos'] },
      },
    }, ctx);
    expect(current.composerLayout).toEqual({
      desktop: { placements: { race: 'menu' } },
      mobile: {
        placements: { expand: 'menu' },
        order: ['swarm', 'photos', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'tower', 'race', 'xagent', 'sessionLink'],
      },
      mobileActiveShortcuts: false,
    });
    expect((res as PublicSettings).composerLayout).toEqual(current.composerLayout);

    const cleared = await rpc.handle('settings.update', {
      composerLayout: { mobile: null },
    }, ctx);
    expect(current.composerLayout?.mobile).toBeUndefined();
    expect((cleared as PublicSettings).composerLayout?.mobile).toBeUndefined();
    expect(current.composerLayout?.desktop).toEqual({ placements: { race: 'menu' } });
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

/**
 * 模型展示黑名单（opencode / omp）的**增量**写入链。
 *
 * 这组用例守「不丢更新」：用户的动作是「点某一行的眼睛」，他从未检视数组里另外那几百项，
 * 故写入只报**被改动的 slug**，由主进程对权威当前值合并。整表写入会替用户没看过的每一项
 * 做断言，把另一端在此期间改的 slug 静默抹掉 —— 且两端会**一致地**显示错误结果，
 * 任何「比对两端快照」的验收都抓不到。故这里的断言全部打在**载荷与合并结果**上。
 */
describe('settings.update — 模型展示黑名单增量写', () => {
  const ctx: RpcCtx = { connId: 'c1', deviceId: 'd1' };

  /** 夹具：settings.set 走真展开语义（`{...get(), ...patch}`），才能复现
   *  「未提供的字段保留旧值」这条真实链路。
   *  `sessions` 默认给**两个可见会话**：重推链路的判据必须能在「有会话」时变红，
   *  给空列表会让 `pushRuntimeFor` 恒为 0、用例无论对错都绿（假绿）。 */
  function harness(
    before: AppSettings,
    sessions: Array<{ id: string; archived?: boolean; raceId?: string }> = [{ id: 's1' }, { id: 's2' }],
  ): {
    rpc: RpcHandler;
    current: () => AppSettings;
    push: ReturnType<typeof vi.fn>;
    pushRuntimeFor: ReturnType<typeof vi.fn>;
  } {
    let current = before;
    const push = vi.fn();
    const pushRuntimeFor = vi.fn();
    const rpc = new RpcHandler({
      settings: {
        get: () => current,
        set: (p: Partial<AppSettings>) => {
          current = { ...current, ...p } as AppSettings;
          return current;
        },
      } as unknown as SettingsStore,
      sessions: { list: () => sessions, refreshBuiltinAgentOverrides: vi.fn(), requestSubagentApply: vi.fn(), refreshSubagentRoles: vi.fn() } as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push, pushRuntimeFor } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged: vi.fn(),
    });
    return { rpc, current: () => current, push, pushRuntimeFor };
  }

  it('★ 增量合并：另一端的隐藏项不被抹掉（整表写入会丢，这是本设计的核心）', async () => {
    // a/x 是「另一台设备此前隐藏的」；本次只点 b/y。
    const { rpc, current } = harness(settings({ opencodeHiddenModels: ['a/x'] }));
    const res = await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { add: ['b/y'] } }, ctx);
    expect(current().opencodeHiddenModels).toEqual(['a/x', 'b/y']);
    // 回包与落库同口径（手机端拿回包覆盖本地乐观值）。
    expect((res as { opencodeHiddenModels: unknown }).opencodeHiddenModels).toEqual(['a/x', 'b/y']);
  });

  it('★ 取消隐藏可表达：remove 真的删掉，且删空如实为 []（不是 undefined）', async () => {
    const { rpc, current } = harness(settings({ opencodeHiddenModels: ['a/x', 'b/y'] }));
    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { remove: ['a/x'] } }, ctx);
    expect(current().opencodeHiddenModels).toEqual(['b/y']);

    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { remove: ['b/y'] } }, ctx);
    // 空数组必须如实落库：收敛成 undefined 会被 set 的展开当成「未提供」而保留旧值，
    // 用户侧就是「全部显示点了没反应、界面回弹」。
    expect(current().opencodeHiddenModels).toEqual([]);
    expect(current().opencodeHiddenModels).not.toBeUndefined();
  });

  it('形状非法 → 整包拒绝（-32602）且不落库，不产生半截写入', async () => {
    for (const bad of ['a/x', ['a/x'], { add: 'a/x' }, null, { add: [42] }, { remove: [null] }]) {
      const { rpc, current } = harness(settings({ opencodeHiddenModels: ['keep/me'] }));
      await expect(
        rpc.handle('settings.update', { opencodeHiddenModelsDelta: bad }, ctx),
        `bad payload ${JSON.stringify(bad)}`,
      ).rejects.toMatchObject({ code: -32602 });
      expect(current().opencodeHiddenModels).toEqual(['keep/me']);
    }
  });

  it('整表字段不再是可写入口（防「顺手加回整表」把增量语义架空）', async () => {
    const { rpc, current } = harness(settings({ opencodeHiddenModels: ['a/x'] }));
    await rpc.handle('settings.update', { opencodeHiddenModels: ['only/this'] }, ctx);
    // 整表键不在白名单里 → 静默忽略（既不写也不报错），黑名单保持原值。
    expect(current().opencodeHiddenModels).toEqual(['a/x']);
  });

  it('★ 真变化才逐会话重推 runtime；同集合重放不推（幂等重放不该惊动全部会话）', async () => {
    const { rpc, pushRuntimeFor } = harness(settings({ opencodeHiddenModels: ['a/x'] }));
    // 重复提交同一集合 = 无变化 → 一次都不推。
    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { add: ['a/x'] } }, ctx);
    expect(pushRuntimeFor).not.toHaveBeenCalled();
    // 真变化 → 每个**远程可见**会话各推一次（手机端选择器的 available 由服务端过滤，
    // 不重推的话刚隐藏的模型会一直留在会话内的选择器里）。
    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { add: ['b/y'] } }, ctx);
    expect(pushRuntimeFor.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
  });

  it('归档 / 赛马角色会话不参与重推（与事件可见性同口径）', async () => {
    const { rpc, pushRuntimeFor } = harness(settings({}), [
      { id: 'visible' },
      { id: 'archived', archived: true },
      { id: 'race', raceId: 'r1' },
    ]);
    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { add: ['a/x'] } }, ctx);
    expect(pushRuntimeFor.mock.calls.map((c) => c[0])).toEqual(['visible']);
  });

  it('落库后广播 settings.updated（手机端与桌面渲染层同一出口）', async () => {
    const { rpc, push } = harness(settings({}));
    await rpc.handle('settings.update', { opencodeHiddenModelsDelta: { add: ['a/x'] } }, ctx);
    const call = push.mock.calls.find((c) => c[0] === 'settings.updated');
    expect(call, '必须广播权威投影').toBeTruthy();
    expect((call![1] as { opencodeHiddenModels: string[] }).opencodeHiddenModels).toEqual(['a/x']);
  });

  it('★ before 缺省时不抛错（桌面 workspace.* 四条路径不带前值，靠被调方容忍）', () => {
    // 安全性做进被调方而不是调用点的 `if (before)`：index.ts 的启动闭包单测覆盖不到，
    // 守卫一旦被删就会在「改设置」路径上抛 TypeError 打断整条链。
    const { rpc } = harness(settings({}));
    const next = settings({ opencodeHiddenModels: ['a/x'] });
    expect(() => rpc.applyHiddenModelsSideEffects(undefined, next)).not.toThrow();
    // 有 before 且真变了 → 正常触发（不因容忍 undefined 而整体失效）。
    expect(() => rpc.applyHiddenModelsSideEffects(settings({}), next)).not.toThrow();
  });

  // ── omp 的第三栏：与既有两栏同构，但**各自独立互不套用** ──────────────────
  // omp 与 omp 复用同一条目录（同二进制、同 `omp models --json`），但黑名单是
  // 两栏各管各的。若把任一边的 delta 键漏接（不在白名单数组里）或把两栏写串，
  // 用户就会看到「在 A 隐藏，B 也跟着变了」这类沉默耦合 —— 下面这组是它的锚点。

  it('★ omp 增量合并：另一端隐藏项不被抹掉（与 omp 同款，主进程对权威值合并）', async () => {
    // a/x 是「另一台设备此前隐藏的」；本次只点 b/y。整表写入会把 a/x 抹掉。
    const { rpc, current } = harness(settings({ ompHiddenModels: ['a/x'] }));
    const res = await rpc.handle('settings.update', { ompHiddenModelsDelta: { add: ['b/y'] } }, ctx);
    expect(current().ompHiddenModels).toEqual(['a/x', 'b/y']);
    expect((res as { ompHiddenModels: unknown }).ompHiddenModels).toEqual(['a/x', 'b/y']);
  });

  it('★ omp 取消隐藏可表达：remove 删空如实落 []（不是 undefined）', async () => {
    const { rpc, current } = harness(settings({ ompHiddenModels: ['a/x', 'b/y'] }));
    await rpc.handle('settings.update', { ompHiddenModelsDelta: { remove: ['a/x'] } }, ctx);
    expect(current().ompHiddenModels).toEqual(['b/y']);

    await rpc.handle('settings.update', { ompHiddenModelsDelta: { remove: ['b/y'] } }, ctx);
    // 收敛成 undefined 会被 set 的展开当成「未提供」而保留旧值 → 用户侧「全部显示」点了没反应。
    expect(current().ompHiddenModels).toEqual([]);
    expect(current().ompHiddenModels).not.toBeUndefined();
  });

  it('★ 两栏互不串写：改 omp 不动 opencode（本设计的核心语义）', async () => {
    const { rpc, current } = harness(settings({ opencodeHiddenModels: ['oc/x'] }));
    await rpc.handle('settings.update', { ompHiddenModelsDelta: { add: ['rpc/z'] } }, ctx);
    expect(current().ompHiddenModels).toEqual(['rpc/z']);
    expect(current().opencodeHiddenModels, 'opencode 栏不得被 omp 的写牵连').toEqual(['oc/x']);
  });

  it('★ omp delta 形状非法 → 整包拒绝（-32602）且不落库', async () => {
    for (const bad of ['a/x', ['a/x'], { add: 'a/x' }, null, { add: [42] }, { remove: [null] }]) {
      const { rpc, current } = harness(settings({ ompHiddenModels: ['keep/me'] }));
      await expect(
        rpc.handle('settings.update', { ompHiddenModelsDelta: bad }, ctx),
        `bad payload ${JSON.stringify(bad)}`,
      ).rejects.toMatchObject({ code: -32602 });
      expect(current().ompHiddenModels).toEqual(['keep/me']);
    }
  });

  it('★ omp 整表键不在白名单 → 静默忽略（防「顺手加回整表」架空增量语义）', async () => {
    const { rpc, current } = harness(settings({ ompHiddenModels: ['a/x'] }));
    await rpc.handle('settings.update', { ompHiddenModels: ['only/this'] }, ctx);
    expect(current().ompHiddenModels).toEqual(['a/x']);
  });

  it('★ omp 黑名单真变化才逐会话重推 runtime；同集合重放不推', async () => {
    const { rpc, pushRuntimeFor } = harness(settings({ ompHiddenModels: ['a/x'] }));
    // 重复提交同一集合 = 无变化 → 一次都不推（判据必须覆盖第三栏）。
    await rpc.handle('settings.update', { ompHiddenModelsDelta: { add: ['a/x'] } }, ctx);
    expect(pushRuntimeFor).not.toHaveBeenCalled();
    // 真变化 → 每个**远程可见**会话各推一次，否则刚隐藏的模型会一直留在会话内选择器里。
    await rpc.handle('settings.update', { ompHiddenModelsDelta: { add: ['b/y'] } }, ctx);
    expect(pushRuntimeFor.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
  });

  it('★ omp 落库后广播 settings.updated，且投影带新字段', async () => {
    const { rpc, push } = harness(settings({}));
    await rpc.handle('settings.update', { ompHiddenModelsDelta: { add: ['a/x'] } }, ctx);
    const call = push.mock.calls.find((c) => c[0] === 'settings.updated');
    expect(call, '必须广播权威投影').toBeTruthy();
    expect((call![1] as { ompHiddenModels: string[] }).ompHiddenModels).toEqual(['a/x']);
  });

  it('★ 退役 ompRpcHiddenModelsDelta 在 RPC 入口仍被承认并归一落当前键', async () => {
    const { rpc, current } = harness(settings({ ompHiddenModels: ['a/x'] }));
    const res = await rpc.handle('settings.update', { ompRpcHiddenModelsDelta: { add: ['legacy/z'] } }, ctx);
    expect(current().ompHiddenModels).toEqual(['a/x', 'legacy/z']);
    const out = res as Record<string, unknown>;
    expect(out).not.toHaveProperty('ompRpcHiddenModelsDelta');
    expect(out).not.toHaveProperty('ompHiddenModelsDelta');
    expect(out.ompHiddenModels).toEqual(['a/x', 'legacy/z']);

    // 非法形状整包拒绝，不落库。
    const bad = harness(settings({ ompHiddenModels: ['keep/me'] }));
    await expect(
      bad.rpc.handle('settings.update', { ompRpcHiddenModelsDelta: { add: 'oops' } }, ctx),
    ).rejects.toMatchObject({ code: -32602 });
    expect(bad.current().ompHiddenModels).toEqual(['keep/me']);

    // 当前键与 legacy 键同到：当前键优先。
    const both = harness(settings({ ompHiddenModels: [] }));
    await both.rpc.handle(
      'settings.update',
      { ompHiddenModelsDelta: { add: ['current/x'] }, ompRpcHiddenModelsDelta: { add: ['legacy/x'] } },
      ctx,
    );
    expect(both.current().ompHiddenModels).toEqual(['current/x']);
  });

  // ── pi 黑名单 ───────────────────────────────────────────────────────────

  it('★ pi 增量合并、删空落 []、不串写 opencode/omp', async () => {
    const { rpc, current } = harness(settings({ opencodeHiddenModels: ['oc/x'], ompHiddenModels: ['omp/y'], piHiddenModels: ['pi/a'] }));
    const res = await rpc.handle('settings.update', { piHiddenModelsDelta: { add: ['pi/b'] } }, ctx);
    expect(current().piHiddenModels).toEqual(['pi/a', 'pi/b']);
    expect((res as { piHiddenModels: unknown }).piHiddenModels).toEqual(['pi/a', 'pi/b']);
    expect(current().opencodeHiddenModels).toEqual(['oc/x']);
    expect(current().ompHiddenModels).toEqual(['omp/y']);

    await rpc.handle('settings.update', { piHiddenModelsDelta: { remove: ['pi/a', 'pi/b'] } }, ctx);
    expect(current().piHiddenModels).toEqual([]);
    expect(current().piHiddenModels).not.toBeUndefined();
  });

  it('★ pi delta 形状非法 → -32602 拒绝且不落库；整表 piHiddenModels 忽略', async () => {
    for (const bad of ['a/x', ['a/x'], { add: 'a/x' }, null, { add: [42] }, { remove: [null] }]) {
      const { rpc, current } = harness(settings({ piHiddenModels: ['keep/me'] }));
      await expect(rpc.handle('settings.update', { piHiddenModelsDelta: bad }, ctx)).rejects.toMatchObject({ code: -32602 });
      expect(current().piHiddenModels).toEqual(['keep/me']);
    }
    const { rpc, current } = harness(settings({ piHiddenModels: ['a/x'] }));
    await rpc.handle('settings.update', { piHiddenModels: ['only/this'] }, ctx);
    expect(current().piHiddenModels).toEqual(['a/x']);
  });

  it('★ pi 黑名单真变化才逐会话重推 runtime 并广播 settings.updated', async () => {
    const { rpc, pushRuntimeFor, push } = harness(settings({ piHiddenModels: ['a/x'] }));
    await rpc.handle('settings.update', { piHiddenModelsDelta: { add: ['a/x'] } }, ctx);
    expect(pushRuntimeFor).not.toHaveBeenCalled();

    await rpc.handle('settings.update', { piHiddenModelsDelta: { add: ['b/y'] } }, ctx);
    expect(pushRuntimeFor.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
    const call = push.mock.calls.filter((c) => c[0] === 'settings.updated').at(-1);
    expect(call, '必须广播权威投影').toBeTruthy();
    expect((call![1] as { piHiddenModels: string[] }).piHiddenModels).toEqual(['a/x', 'b/y']);
  });

  it.each([
    { field: 'kimiHiddenModels', deltaField: 'kimiHiddenModelsDelta' },
    { field: 'dshHiddenModels', deltaField: 'dshHiddenModelsDelta' },
    { field: 'codexHiddenModels', deltaField: 'codexHiddenModelsDelta' },
    { field: 'antigravityHiddenModels', deltaField: 'antigravityHiddenModelsDelta' },
  ] as const)('★ $deltaField：RPC 合并、广播、runtime 重推与非法载荷拒绝', async ({ field, deltaField }) => {
    const { rpc, current, pushRuntimeFor, push } = harness(settings({ [field]: ['keep/x'] } as never));
    const res = await rpc.handle('settings.update', { [deltaField]: { add: ['new/y'] } }, ctx);
    expect(current()[field]).toEqual(['keep/x', 'new/y']);
    expect((res as Record<string, unknown>)[field]).toEqual(['keep/x', 'new/y']);
    expect(pushRuntimeFor.mock.calls.map((c) => c[0])).toEqual(['s1', 's2']);
    const broadcast = push.mock.calls.filter((c) => c[0] === 'settings.updated').at(-1);
    expect((broadcast?.[1] as Record<string, unknown>)[field]).toEqual(['keep/x', 'new/y']);

    await rpc.handle('settings.update', { [deltaField]: { remove: ['keep/x', 'new/y'] } }, ctx);
    expect(current()[field]).toEqual([]);
    await expect(rpc.handle('settings.update', { [deltaField]: { add: [42] } }, ctx)).rejects.toMatchObject({ code: -32602 });
    expect(current()[field]).toEqual([]);
  });
});

describe('settings.update — 赛马默认配置', () => {
  const ctx: RpcCtx = { connId: 'race-settings', deviceId: 'mobile' };

  function raceSettings(): RaceSettings {
    return {
      enableRacerC: false,
      defaultPreJudgeMode: 'off',
      defaultDesignateStrategy: 'adoptA',
      worktreeIsolation: true,
      diffReview: true,
      raceReport: false,
      snapshotReplay: true,
      diffArena: false,
      roleLibrary: true,
      resumeTimeline: false,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-a', effort: 'low' },
        racerB: { engine: 'kimi', modelId: 'kimi-b', effort: 'medium' },
        judge: { engine: 'claude', modelId: 'sonnet', effort: 'high' },
        preJudge: { engine: 'codex', modelId: 'gpt-pre', effort: 'high' },
      },
    };
  }

  function harness(before: AppSettings) {
    let current = before;
    const push = vi.fn();
    const onSettingsChanged = vi.fn();
    const rpc = new RpcHandler({
      settings: {
        get: () => current,
        set: (patch: Partial<AppSettings>) => {
          current = { ...current, ...patch } as AppSettings;
          return current;
        },
      } as unknown as SettingsStore,
      sessions: { list: () => [] } as unknown as SessionManager,
      notifications: {} as never,
      cron: {} as never,
      registry: {} as never,
      tracker: {} as never,
      service: { push } as unknown as RemoteService,
      webPush: {} as never,
      onSettingsChanged,
    });
    return { rpc, push, onSettingsChanged, current: () => current };
  }

  it('按角色增量写入，保留高级开关，并让回包、广播和 race.defaults 同源', async () => {
    const { rpc, push, onSettingsChanged, current } = harness(settings({ race: raceSettings() }));
    const res = (await rpc.handle('settings.update', {
      race: {
        enableRacerC: true,
        defaultPreJudgeMode: 'suggest',
        roles: { racerA: { engine: 'omp-rpc', modelId: ' GLM 5.3 ', effort: '' } },
      },
    }, ctx)) as PublicSettings;

    expect(current().race.roles.racerA).toEqual({ engine: 'omp', modelId: 'GLM 5.3', effort: '' });
    expect(current().race.roles.racerB).toEqual(raceSettings().roles.racerB);
    expect(current().race.worktreeIsolation).toBe(true);
    expect(current().race.diffReview).toBe(true);
    expect(current().race.snapshotReplay).toBe(true);
    expect(current().race.roleLibrary).toBe(true);
    expect(res.race.enableRacerC).toBe(true);
    expect(res.race.defaultPreJudgeMode).toBe('suggest');
    expect(res.race.roles.racerA).toEqual({ engine: 'omp', modelId: 'GLM 5.3', effort: '' });
    expect(res.race).not.toHaveProperty('worktreeIsolation');
    expect(onSettingsChanged).toHaveBeenCalledWith(current());

    const broadcast = push.mock.calls.find((call) => call[0] === 'settings.updated');
    expect((broadcast?.[1] as PublicSettings).race).toEqual(res.race);
    const defaults = (await rpc.handle('race.defaults', {}, ctx)) as RemoteRaceDefaults;
    expect(defaults).toEqual(res.race);
  });

  it('非法角色或模式整包拒绝且不改变权威配置', async () => {
    const { rpc, current } = harness(settings({ race: raceSettings() }));
    const before = JSON.stringify(current());
    for (const race of [
      { roles: { mystery: { engine: 'codex' } } },
      { defaultPreJudgeMode: 'sometimes' },
    ]) {
      await expect(rpc.handle('settings.update', { race }, ctx)).rejects.toMatchObject({ code: -32602 });
    }
    expect(JSON.stringify(current())).toBe(before);
    expect(sanitizeRemotePublicPatch({ race: { defaultDesignateStrategy: null } }, current())?.race?.defaultDesignateStrategy).toBeUndefined();
  });
});

describe('rpcSessionControlHandlers — session.retryNow 与 session.continue', () => {
  function controlHost(opts: { archived?: boolean; retryTriggered?: boolean; continued?: boolean } = {}) {
    const meta = { id: 's1', archived: opts.archived === true, sidechat: false };
    const retryAutoRetryNow = vi.fn().mockReturnValue(opts.retryTriggered ?? true);
    const continueTurn = vi.fn().mockResolvedValue(opts.continued ?? true);
    const host = {
      deps: {
        sessions: {
          list: () => [meta],
          isUndoing: () => false,
          continueTurn,
        },
      },
      apps: {
        sessionDispatch: {
          retryAutoRetryNow,
        },
      },
    } as unknown as RpcSessionControlHost;
    return { host, retryAutoRetryNow, continueTurn };
  }

  it('sessionRetryNow 转调 sessionDispatch.retryAutoRetryNow 并返回 triggered 布尔', async () => {
    const { host, retryAutoRetryNow } = controlHost({ retryTriggered: true });
    await expect(sessionRetryNow(host, { sessionId: 's1' })).resolves.toEqual({ triggered: true });
    expect(retryAutoRetryNow).toHaveBeenCalledWith('s1');

    const inactive = controlHost({ retryTriggered: false });
    await expect(sessionRetryNow(inactive.host, { sessionId: 's1' })).resolves.toEqual({ triggered: false });
  });

  it('sessionContinue 转调 sessions.continueTurn 并拦截已归档会话', async () => {
    const { host, continueTurn } = controlHost({ continued: true });
    await expect(sessionContinue(host, { sessionId: 's1' })).resolves.toEqual({ continued: true });
    expect(continueTurn).toHaveBeenCalledWith('s1');

    const archived = controlHost({ archived: true });
    await expect(sessionContinue(archived.host, { sessionId: 's1' })).rejects.toMatchObject({ code: 4004 });
  });
});
