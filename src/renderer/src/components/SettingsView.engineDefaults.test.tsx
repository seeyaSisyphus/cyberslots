// @vitest-environment jsdom
/**
 * 桌面端 EngineDefaultsCard 与 formatComposerEffortDisplay 直接显示实际值回归：
 * - 未显式覆盖 modelId / effort 时直接展示引擎实际默认模型名与思考档位，不出现「跟随引擎默认 / 跟随引擎配置默认 / 跟随默认」；
 * - 显式选回引擎默认模型或默认思考档时，仍以空串清除覆写字段（保持 merge 语义）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { resetEngineConfigsSnapshotForTest, setEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import { formatComposerEffortDisplay } from './composerBarLayout';
import SettingsView from './SettingsView';

const roots: Root[] = [];

function baseSettings(engineDefaults: Record<string, unknown> = {}): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineAvailability: null,
    pricing: { currency: 'usd', usdCnyRate: 7.2, sources: [] },
    engineDefaults,
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMin: 1 },
    collapseLines: 20,
    rightPanelWidth: 420,
    treeWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
  } as never;
}

let saveSettings: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.body.innerHTML = '';
  saveSettings = vi.fn().mockResolvedValue(undefined);
  Reflect.set(
    window,
    'cyberslots',
    new Proxy(
      {
        appLoginItemGet: () => Promise.resolve({ supported: false, enabled: false }),
        appContextMenuGet: () => Promise.resolve({ supported: false, enabled: false }),
        engineConfigsRefresh: () => Promise.resolve(undefined),
      },
      {
        get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
      },
    ),
  );
  setEngineConfigsSnapshot({
    codex: {
      model: 'gpt-5-default',
      reasoningEffort: 'medium',
      catalogModels: [
        { slug: 'gpt-5-default', displayName: 'GPT-5 Default', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: true },
        { slug: 'o3-pro', displayName: 'O3 Pro', efforts: ['medium', 'high'], defaultEffort: 'high' },
      ],
      providers: [],
    },
    claude: { modelLabels: {} },
    kimi: { providers: [] },
  } as never);
  useChatStore.setState({
    settings: baseSettings(),
    saveSettings: saveSettings as never,
    shellView: { kind: 'settings' },
    sessions: [],
    activeSessionId: null,
    codexCatalog: [
      { slug: 'gpt-5-default', displayName: 'GPT-5 Default', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: true },
      { slug: 'o3-pro', displayName: 'O3 Pro', efforts: ['medium', 'high'], defaultEffort: 'high' },
    ],
    codexDefaultEffort: 'medium',
  } as never);
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
  resetEngineConfigsSnapshotForTest();
  useChatStore.setState({ shellView: null, settings: null });
});

describe('桌面端引擎默认与思考档直接显示实际值', () => {
  it('formatComposerEffortDisplay 在 explicit=false 时如实返回 —（绝不拿预览档位冒充实际值）', () => {
    const t = (k: string) => (k === 'effortHigh' ? 'High' : k === 'effortFollowDefault' ? '跟随默认' : k);
    expect(formatComposerEffortDisplay({ explicit: false, value: 'high' }, t as never)).toBe('—');
    expect(formatComposerEffortDisplay({ explicit: true, value: 'low' }, t as never)).toBe('effortLow');
    expect(formatComposerEffortDisplay(null, t as never)).toBe('');
  });

  it('EngineDefaultsCard 直接展示引擎实际默认模型与思考档，选回默认（含冗余同值覆写）仍写空串清空', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<SettingsView />);
    });

    const engineNav = Array.from(container.querySelectorAll<HTMLButtonElement>('aside button')).find((b) =>
      b.textContent?.includes('Codex'),
    );
    expect(engineNav).toBeTruthy();
    await act(async () => {
      engineNav!.click();
    });

    const text = container.textContent ?? '';
    expect(text).toContain('GPT-5 Default');
    expect(text).toContain('Medium');
    expect(text).not.toContain('跟随引擎配置默认');
    expect(text).not.toContain('跟随引擎默认');

    // 从 O3 Pro 切回引擎默认 GPT-5 Default 时写空串清空覆写字段
    await act(async () => {
      useChatStore.setState({ settings: baseSettings({ codex: { modelId: 'o3-pro', effort: 'high' } }) });
    });
    const modelTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('O3 Pro'),
    );
    expect(modelTrigger).toBeTruthy();
    await act(async () => {
      modelTrigger!.click();
    });
    const defOption = Array.from(document.body.querySelectorAll<HTMLElement>('[data-model-option]')).find((el) =>
      el.getAttribute('data-value') === 'gpt-5-default',
    );
    expect(defOption).toBeTruthy();
    await act(async () => {
      defOption!.click();
    });
    expect(saveSettings).toHaveBeenLastCalledWith({
      engineDefaults: { codex: { modelId: '', effort: '' } },
    });

    // 显式冗余覆写恰好等于默认模型时，再点默认模型仍须写空串清除（不能被同值 guard 吞掉）
    saveSettings.mockClear();
    await act(async () => {
      useChatStore.setState({ settings: baseSettings({ codex: { modelId: 'gpt-5-default', effort: 'medium' } }) });
    });
    const sameDefTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('GPT-5 Default'),
    );
    await act(async () => {
      sameDefTrigger!.click();
    });
    const sameDefOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[data-model-option]')).find((el) =>
      el.getAttribute('data-value') === 'gpt-5-default',
    );
    await act(async () => {
      sameDefOpt!.click();
    });
    expect(saveSettings).toHaveBeenLastCalledWith({
      engineDefaults: { codex: { modelId: '', effort: '' } },
    });
  });

  it('陈旧不支持的 effort 按契约 734 钳位显示（不冒充 Max），且默认值不可解析时保留空值清除入口', async () => {
    setEngineConfigsSnapshot({
      codex: {
        model: 'gpt-5-lh',
        reasoningEffort: 'low',
        catalogModels: [
          { slug: 'gpt-5-lh', displayName: 'GPT-5 LH', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true },
        ],
        providers: [],
      },
      claude: { modelLabels: {} },
      kimi: { providers: [] },
    } as never);
    useChatStore.setState({
      settings: baseSettings({ codex: { modelId: 'gpt-5-lh', effort: 'max' } }),
      codexCatalog: [
        { slug: 'gpt-5-lh', displayName: 'GPT-5 LH', efforts: ['low', 'high'], defaultEffort: 'low', isDefault: true },
      ],
      codexDefaultEffort: 'low',
    } as never);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<SettingsView />);
    });
    const engineNav = Array.from(container.querySelectorAll<HTMLButtonElement>('aside button')).find((b) =>
      b.textContent?.includes('Codex'),
    );
    await act(async () => {
      engineNav!.click();
    });
    const effortTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.trim() === 'High' || b.textContent?.trim() === 'Max',
    );
    expect(effortTrigger?.textContent?.trim()).toBe('High');

    // 目录为空但有旧覆写时，必须保留空值清除入口（'' → '—'）
    setEngineConfigsSnapshot({
      codex: { model: '', reasoningEffort: '', catalogModels: [], providers: [] },
      claude: { modelLabels: {} },
      kimi: { providers: [] },
    } as never);
    await act(async () => {
      useChatStore.setState({
        settings: baseSettings({ codex: { modelId: 'stale-legacy-model' } }),
        codexCatalog: [],
      } as never);
    });
    const staleTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('stale-legacy-model'),
    );
    expect(staleTrigger).toBeTruthy();
    await act(async () => {
      staleTrigger!.click();
    });
    const clearOpt = Array.from(document.body.querySelectorAll<HTMLElement>('[data-model-option]')).find((el) =>
      el.getAttribute('data-value') === '',
    );
    expect(clearOpt).toBeTruthy();
    expect(clearOpt!.textContent?.trim()).toBe('—');
  });
});
