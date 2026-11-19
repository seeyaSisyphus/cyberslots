/**
 * UpdateSettingsService — 跨端设置写入的应用服务单测。
 *
 * 桌面 `IPC.settingsSet` 与手机 RPC `settings.update` 现在共用这一份实现。这里用
 * 真实 service + 可控 deps 钉住「before/patch/next + 全部公共副作用」：任何一端
 * 若把副作用搬回传输层（或漏接一条），下面的组合断言会变红。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const sideEffects = vi.hoisted(() => ({
  setMainLang: vi.fn(),
  setUserPricing: vi.fn(),
  setPricingExcluded: vi.fn(),
}));

vi.mock('../i18n', () => ({ setMainLang: sideEffects.setMainLang }));
vi.mock('../usage/pricing', () => ({
  setUserPricing: sideEffects.setUserPricing,
  setPricingExcluded: sideEffects.setPricingExcluded,
}));

import type { AppSettings, PricingEntry, SubagentRole } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import { UpdateSettingsService } from './updateSettings';

function role(slug: string, model: string): SubagentRole {
  return { slug, displayName: slug, description: `${slug} role`, prompt: `act as ${slug}`, model };
}

function baseSettings(extra: Partial<AppSettings> = {}): AppSettings {
  return {
    language: 'zh',
    themeMode: 'dark',
    opencodeHiddenModels: [],
    ompHiddenModels: [],
    piHiddenModels: [],
    subagentRoles: {},
    builtinAgentSwitches: [],
    builtinAgentTakeovers: [],
    userPricing: [],
    pricingExcluded: [],
    ...extra,
  } as unknown as AppSettings;
}

/** 真实 service + 模拟 SettingsStore.set 的落库语义（subagentRoles 逐引擎合并，
 *  其余字段整字段覆盖）——「before 是权威前值」这条判据才有真实基准。 */
function harness(initial: AppSettings) {
  let current = initial;
  const setSpy = vi.fn((patch: Partial<AppSettings>) => {
    const clean: Partial<AppSettings> = { ...patch };
    if (patch.subagentRoles !== undefined) {
      clean.subagentRoles = { ...current.subagentRoles, ...patch.subagentRoles };
    }
    current = { ...current, ...clean } as AppSettings;
    return current;
  });
  const sessions = {
    refreshSubagentRoles: vi.fn(),
    refreshBuiltinAgentOverrides: vi.fn(),
    requestSubagentApply: vi.fn(),
  };
  const service = new UpdateSettingsService({
    settings: { get: () => current, set: setSpy } as unknown as SettingsStore,
    sessions: sessions as unknown as SessionManager,
  });
  return { service, setSpy, sessions, current: () => current };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('UpdateSettingsService.update — before/patch/next', () => {
  it('before 是权威前值；delta 命令字段落成最终数组并从 patch 剥离后才落库', () => {
    const initial = baseSettings({ opencodeHiddenModels: ['a/x'] });
    const { service, setSpy } = harness(initial);
    const result = service.update({ language: 'en', opencodeHiddenModelsDelta: { add: ['b/y'], remove: ['a/x'] } });

    expect(result.before).toBe(initial);
    expect(result.patch).toMatchObject({ language: 'en', opencodeHiddenModels: ['b/y'] });
    expect(result.patch).not.toHaveProperty('opencodeHiddenModelsDelta');
    // 命令键漏进 set 会被 `{...get(), ...clean}` 当成设置项写进 settings.json。
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0]?.[0]).toBe(result.patch);
    expect(result.next).toBe(setSpy.mock.results[0]?.value);
    expect(result.next.language).toBe('en');
  });

  it('退役的 ompRpcHiddenModelsDelta 只承认、绝不落盘', () => {
    const { service, setSpy } = harness(baseSettings({ ompHiddenModels: ['o/keep'] }));
    const raw: SettingsWritePatch = { ompRpcHiddenModelsDelta: { add: ['o/new'] } };
    const result = service.update(raw);

    expect(result.patch.ompHiddenModels).toEqual(['o/keep', 'o/new']);
    expect(result.patch).not.toHaveProperty('ompRpcHiddenModelsDelta');
    expect(setSpy.mock.calls[0]?.[0]).not.toHaveProperty('ompRpcHiddenModelsDelta');
  });

  it('重复提交同一条增量不重复追加（合并基准是落库后的权威值，不是端侧快照）', () => {
    const { service, current } = harness(baseSettings());
    service.update({ opencodeHiddenModelsDelta: { add: ['b/y'] } });
    const second = service.update({ opencodeHiddenModelsDelta: { add: ['b/y'] } });

    expect(current().opencodeHiddenModels).toEqual(['b/y']);
    expect(second.patch.opencodeHiddenModels).toEqual(['b/y']);
  });

  it('piHiddenModelsDelta 落成 piHiddenModels 并从 patch 剥离（绝不写进 settings.json）', () => {
    const { service, setSpy } = harness(baseSettings({ piHiddenModels: ['pi/keep'] }));
    const result = service.update({ piHiddenModelsDelta: { add: ['pi/new'], remove: ['pi/keep'] } });

    expect(result.patch.piHiddenModels).toEqual(['pi/new']);
    expect(result.patch).not.toHaveProperty('piHiddenModelsDelta');
    expect(setSpy.mock.calls[0]?.[0]).not.toHaveProperty('piHiddenModelsDelta');
  });
});

describe('UpdateSettingsService.update — 公共副作用', () => {
  it('语言：每次写入都把主进程文案语言同步到落库值（与桌面路径同口径）', () => {
    const { service } = harness(baseSettings({ language: 'zh' }));
    service.update({ language: 'en' });
    expect(sideEffects.setMainLang).toHaveBeenLastCalledWith('en');
    service.update({ themeMode: 'light' });
    expect(sideEffects.setMainLang).toHaveBeenLastCalledWith('en');
  });

  it('子代理角色：只刷新内容真的变了的引擎；整表回传同一内容不挂起任何引擎', () => {
    const { service, sessions } = harness(
      baseSettings({ subagentRoles: { claude: [role('explorer', 'opus')], codex: [role('worker', 'gpt-5')] } }),
    );
    service.update({ subagentRoles: { claude: [role('explorer', 'inherit')] } });
    expect(sessions.refreshSubagentRoles).toHaveBeenLastCalledWith(['claude']);

    // 同一内容再回传一次：codex 未被提交也应保持原值，claude 内容未变 → 空名单。
    service.update({ subagentRoles: { claude: [role('explorer', 'inherit')] } });
    expect(sessions.refreshSubagentRoles).toHaveBeenLastCalledWith([]);
  });

  it('引擎内置代理开关/接管：开启、关闭都刷新涉及引擎', () => {
    const on = harness(baseSettings());
    on.service.update({ builtinAgentSwitches: ['claude:Explore'] });
    expect(on.sessions.refreshBuiltinAgentOverrides).toHaveBeenLastCalledWith(['claude']);

    const off = harness(baseSettings({ builtinAgentSwitches: ['claude:Explore'] }));
    off.service.update({ builtinAgentSwitches: [] });
    expect(off.sessions.refreshBuiltinAgentOverrides).toHaveBeenLastCalledWith(['claude']);

    const takeover = harness(baseSettings());
    takeover.service.update({ builtinAgentTakeovers: ['claude:Explore'] });
    expect(takeover.sessions.refreshBuiltinAgentOverrides).toHaveBeenLastCalledWith(['claude']);
  });

  it('kimi 统一子代理模型：值真的变了才请求落地', () => {
    const { service, sessions } = harness(baseSettings({ kimiSubagentModel: { model: 'k3', force: false } }));
    service.update({ kimiSubagentModel: { model: 'k3', force: false } });
    expect(sessions.requestSubagentApply).not.toHaveBeenCalled();

    service.update({ kimiSubagentModel: { model: 'k3-256k', force: true } });
    expect(sessions.requestSubagentApply).toHaveBeenCalledWith('kimi');
  });

  it('费率：用户覆盖与排除项当场注入费率模块', () => {
    const { service } = harness(baseSettings());
    const pricing: PricingEntry[] = [{ model: 'm/x', input: 1, output: 2, cacheRead: 0.5 }];
    const result = service.update({ userPricing: pricing, pricingExcluded: ['m/x'] });

    expect(result.next.userPricing).toEqual(pricing);
    expect(sideEffects.setUserPricing).toHaveBeenCalledWith(result.next.userPricing);
    expect(sideEffects.setPricingExcluded).toHaveBeenCalledWith(result.next.pricingExcluded);
  });

  it('一次写入兑现全部公共副作用（任一端漏接一条都会在这里变红）', () => {
    const { service, sessions } = harness(
      baseSettings({
        subagentRoles: { claude: [role('explorer', 'opus')] },
        kimiSubagentModel: { model: 'k3', force: false },
      }),
    );
    const pricing: PricingEntry[] = [{ model: 'm/y', input: 1, output: 1, cacheRead: 0 }];
    const result = service.update({
      language: 'en',
      subagentRoles: { claude: [role('explorer', 'inherit')] },
      builtinAgentSwitches: ['claude:Explore'],
      kimiSubagentModel: { model: 'k3-256k', force: false },
      userPricing: pricing,
      pricingExcluded: ['m/y'],
    });

    expect(sideEffects.setMainLang).toHaveBeenCalledWith('en');
    expect(sessions.refreshSubagentRoles).toHaveBeenCalledWith(['claude']);
    expect(sessions.refreshBuiltinAgentOverrides).toHaveBeenCalledWith(['claude']);
    expect(sessions.requestSubagentApply).toHaveBeenCalledWith('kimi');
    expect(sideEffects.setUserPricing).toHaveBeenCalledWith(result.next.userPricing);
    expect(sideEffects.setPricingExcluded).toHaveBeenCalledWith(result.next.pricingExcluded);
  });
});

describe('UpdateSettingsService.update — 异常传播', () => {
  it('落库异常如实上抛，后续副作用一律不执行', () => {
    const sessions = {
      refreshSubagentRoles: vi.fn(),
      refreshBuiltinAgentOverrides: vi.fn(),
      requestSubagentApply: vi.fn(),
    };
    const service = new UpdateSettingsService({
      settings: {
        get: () => baseSettings(),
        set: () => {
          throw new Error('disk full');
        },
      } as unknown as SettingsStore,
      sessions: sessions as unknown as SessionManager,
    });

    expect(() => service.update({ themeMode: 'light', builtinAgentSwitches: ['claude:Explore'] })).toThrow('disk full');
    expect(sideEffects.setMainLang).not.toHaveBeenCalled();
    expect(sessions.refreshBuiltinAgentOverrides).not.toHaveBeenCalled();
  });
});
