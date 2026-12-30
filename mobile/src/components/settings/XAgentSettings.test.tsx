/**
 * @vitest-environment jsdom
 *
 * XAgentSettings 移动端设置卡单测：
 * - 开关、`defaultReturnMode` 分段切换、`taskTimeoutMin` / `waitTimeoutSec` 失焦钳位提交；
 * - 动态展示基于 `ENGINE_IDS` + `isCallerEngineSupportedForXAgent` 的主调/目标引擎矩阵；
 * - `applyPublicSettingsPatch` 合并 `xagent` 补丁不污染无关设置。
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-11-14T00:00:00.000Z';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../../rpc/client')>()),
);
vi.mock('../../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import { BUILT_IN_ENGINE_IDS } from '@shared/engines';
import { ENGINE_LABELS, type EngineId } from '@shared/types';
import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import { isCallerEngineSupportedForXAgent } from '@shared/xagentResolve';
import type { PublicSettings, PublicSettingsPatch } from '../../rpc/protocol';
import { applyPublicSettingsPatch } from '../../pages/SettingsPage';
import { useI18nStore } from '../../i18n';
import { useRemoteStore } from '../../store/remoteStore';
import { XAgentSettings } from './XAgentSettings';

const ALL_ENGINES = Object.keys(ENGINE_LABELS) as EngineId[];
const roots: Root[] = [];
const prevSettings = useRemoteStore.getState().settings;

function baseSettings(over: Partial<PublicSettings> = {}): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex'],
    workspaces: [],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: true, mode: 'builtin' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 60,
    engineDefaults: {},
    xagent: { ...DEFAULT_XAGENT_SETTINGS },
    ...over,
  };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
  document.body.innerHTML = '';
  useI18nStore.getState().setLocale('zh');
  useRemoteStore.setState({ settings: prevSettings });
  vi.clearAllMocks();
});

describe('mobile XAgentSettings', () => {
  it('切换总开关、回传模式、失焦钳位超时并展示最新引擎矩阵', () => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ settings: baseSettings() });
    const commit = vi.fn<(patch: PublicSettingsPatch) => void>();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<XAgentSettings commit={commit} />);
    });

    // 1. Toggle 开关
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-pressed][aria-label]')!;
    expect(toggle).not.toBeNull();
    act(() => {
      toggle.click();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: false },
    });

    // 2. Segmented 回传模式 ('ask')
    const modeButtons = [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')].filter(
      (b) => b !== toggle,
    );
    expect(modeButtons).toHaveLength(3);
    act(() => {
      modeButtons[1]!.click();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'ask' },
    });

    // 3. 数字框失焦钳位
    const inputs = [...host.querySelectorAll<HTMLInputElement>('input[inputmode="numeric"]')];
    expect(inputs).toHaveLength(2);
    const setReactInput = (el: HTMLInputElement, val: string): void => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    act(() => {
      inputs[0]!.focus();
      setReactInput(inputs[0]!, '9999');
    });
    act(() => {
      inputs[0]!.blur();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, taskTimeoutMin: 1440 },
    });

    act(() => {
      inputs[1]!.focus();
      setReactInput(inputs[1]!, '1');
    });
    act(() => {
      inputs[1]!.blur();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, waitTimeoutSec: 5 },
    });

    // 4. 引擎矩阵完整反映当前「内置引擎」名单与 caller 支持表
    // （自定义 ACP 是用户自建 profile，不属内置引擎，矩阵刻意不列它 —— 与组件真源一致）
    const text = host.textContent ?? '';
    const callers = ALL_ENGINES.filter((e) => isCallerEngineSupportedForXAgent(e));
    expect(callers.length).toBeGreaterThan(0);
    for (const engine of BUILT_IN_ENGINE_IDS) {
      expect(text).toContain(ENGINE_LABELS[engine]);
    }
  });

  it('applyPublicSettingsPatch 仅更新并归一 xagent 子段，保留其他配置', () => {
    const prev = baseSettings({ defaultPlanMode: true });
    const next = applyPublicSettingsPatch(prev, {
      xagent: { defaultReturnMode: 'ask', waitTimeoutSec: 120 },
    });
    expect(next.defaultPlanMode).toBe(true);
    expect(next.xagent).toEqual({
      ...DEFAULT_XAGENT_SETTINGS,
      defaultReturnMode: 'ask',
      waitTimeoutSec: 120,
    });
  });
});
