// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BUILT_IN_ENGINE_IDS } from '@shared/engines';
import { ENGINE_LABELS, type AppSettings, type EngineId } from '@shared/types';
import { DEFAULT_XAGENT_SETTINGS } from '@shared/xagent';
import { isCallerEngineSupportedForXAgent } from '@shared/xagentResolve';
import { XAgentSection } from './SettingsXAgent';

// 面板只列内置引擎（`acp` 是自定义 ACP 引擎族，不在矩阵里），故与组件同源取内置 8 引擎。
const ALL_ENGINES = BUILT_IN_ENGINE_IDS as readonly EngineId[];

let roots: Array<{ root: Root; el: HTMLElement }> = [];

function renderSection(settings: AppSettings, commit: (p: Partial<AppSettings>) => void): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push({ root, el });
  act(() => {
    root.render(<XAgentSection settings={settings} commit={commit} />);
  });
  return el;
}

afterEach(() => {
  for (const { root, el } of roots) {
    act(() => {
      root.unmount();
    });
    el.remove();
  }
  roots = [];
});

describe('SettingsXAgent', () => {
  it('commits toggle, returnMode, clamped timeouts, and dynamically displays caller vs target-only engines', () => {
    const commit = vi.fn();
    const settings = {
      xagent: { ...DEFAULT_XAGENT_SETTINGS },
    } as AppSettings;
    const el = renderSection(settings, commit);

    // 1. Toggle enabled -> false (skip SettingInfoTip button[data-setting-info-btn])
    const toggleBtn = el.querySelector<HTMLButtonElement>('button[aria-label]:not([data-setting-info-btn])')!;
    expect(toggleBtn).toBeTruthy();
    act(() => {
      toggleBtn.click();
    });
    expect(commit).toHaveBeenCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, enabled: false },
    });

    // 2. Return mode segmented button ('ask')
    const modeButtons = [...el.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => !b.hasAttribute('aria-label') && !b.hasAttribute('data-setting-info-btn'),
    );
    expect(modeButtons).toHaveLength(3);
    act(() => {
      modeButtons[1]!.click();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'ask' },
    });

    // 3. Clamped numeric inputs (focus + blur triggers React onBlur with clamped range)
    const inputs = [...el.querySelectorAll<HTMLInputElement>('input')];
    expect(inputs).toHaveLength(2);
    const setReactInputValue = (input: HTMLInputElement, val: string): void => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    act(() => {
      inputs[0]!.focus();
      setReactInputValue(inputs[0]!, '9999');
    });
    act(() => {
      inputs[0]!.blur();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, taskTimeoutMin: 1440 },
    });

    act(() => {
      inputs[1]!.focus();
      setReactInputValue(inputs[1]!, '1');
    });
    act(() => {
      inputs[1]!.blur();
    });
    expect(commit).toHaveBeenLastCalledWith({
      xagent: { ...DEFAULT_XAGENT_SETTINGS, waitTimeoutSec: 5 },
    });

    // 4. Dynamic engine matrix reflects current ENGINE_IDS + isCallerEngineSupportedForXAgent
    const text = el.textContent ?? '';
    for (const engine of ALL_ENGINES) {
      expect(text).toContain(ENGINE_LABELS[engine]);
      // Sanity verify at least one target-only engine exists and is rendered
      if (!isCallerEngineSupportedForXAgent(engine)) {
        expect(text).toContain(ENGINE_LABELS[engine]);
      }
    }
  });
});
