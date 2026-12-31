/**
 * @vitest-environment jsdom
 *
 * 手机端 EffortSlider / EffortPicker / ModelEffortPicker 在 Claude「跟随引擎默认」（`thinking.current === ''`）态下的交互回归：
 *  - 未显选时展示「跟随引擎默认」文案及无障碍 slider 语义；
 *  - 点击滑轨第 0 档（`low`）、或按下非 0 档再向左滑回第 0 档，均必须下发 `session.setEffort({ effort: 'low' })`；
 *  - `EffortPicker` 独立弹出层与 `ModelEffortPicker` 复合抽屉同口径透传 `followDefault`；
 *  - 零宽容器（`rect.width === 0`）不产生 `NaN` 错发。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { EffortPicker, ModelEffortPicker } from './SessionToolbar';
import { resetMobileSettingControllerForTest } from '../services/sessionSettingController';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';

const setEffort = vi.fn((..._args: unknown[]) => Promise.resolve({}));
vi.mock('../store/remoteStore', async (orig) => {
  const mod = (await orig()) as Record<string, unknown>;
  const realCall = (mod.client as { call: (...args: unknown[]) => Promise<unknown> }).call.bind(mod.client);
  return {
    ...mod,
    client: {
      call: (method: string, ...rest: unknown[]) =>
        method === 'session.setEffort' ? setEffort(method, rest[0], rest[1]) : realCall(method, ...rest),
    },
  };
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setEffort.mockClear();
  resetMobileSettingControllerForTest();
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const followDefaultRuntime: SessionRuntimeView = {
  models: { current: 'default', available: ['default', 'sonnet', 'opus'] },
  modes: { current: 'default', available: ['default'], planMode: false },
  thinking: { current: '', available: ['low', 'medium', 'high', 'max'] },
};

function mockSliderRect(el: HTMLElement, width: number): void {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    right: width,
    bottom: 32,
    width,
    height: 32,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

describe('SessionToolbar — Claude 未显选态思考深度滑轨', () => {
  it('ModelEffortPicker：followDefault 态如实显示 — 且休息态 aria-valuenow 为 null；拖拽预览同步更新 aria-valuenow 与 aria-valuetext，松手提交 low', async () => {
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's1',
          runtime: followDefaultRuntime,
          engine: 'claude',
          onToast: () => undefined,
        }),
      );
    });

    const trigger = host.querySelector('button')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('—');
    expect(document.body.textContent).not.toContain('跟随引擎默认');

    const slider = document.querySelector('[role="slider"]') as HTMLDivElement | null;
    expect(slider).not.toBeNull();
    expect(slider!.getAttribute('aria-valuetext')).toBe('—');
    expect(slider!.getAttribute('aria-valuenow')).toBeNull();
    mockSliderRect(slider!, 300);

    // 1) 直接点击最左侧（target=0，与 followDefault 预览下标 0 重合）→ 必须下发 'low'
    await act(async () => {
      slider!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5 }));
      slider!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 5 }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setEffort).toHaveBeenCalledTimes(1);
    expect(setEffort).toHaveBeenLastCalledWith('session.setEffort', { sessionId: 's1', effort: 'low' }, 60_000);

    // 2) 拖拽局部预览、松手单次提交：按下第 2 档（high）并左滑回第 0 档（low）：
    //    预览期同步暴露具体 aria-valuenow（2 → 0）与 aria-valuetext，pointerup 才下发 1 次 'low'
    setEffort.mockClear();
    act(() => {
      slider!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 200 }));
    });
    expect(setEffort).not.toHaveBeenCalled();
    expect(slider!.getAttribute('aria-valuetext')).toBe('High');
    expect(slider!.getAttribute('aria-valuenow')).toBe('2');

    act(() => {
      slider!.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 5 }));
    });
    expect(setEffort).not.toHaveBeenCalled();
    expect(slider!.getAttribute('aria-valuetext')).toBe('Low');
    expect(slider!.getAttribute('aria-valuenow')).toBe('0');

    await act(async () => {
      slider!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 5 }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(setEffort.mock.calls.map((c) => (c[1] as { effort: string }).effort)).toEqual(['low']);

    // 3) 非 followDefault 态：从 A('medium') 拖到 B('high') 再拖回 A('medium') 后松手 → 零净变化，零写入
    const mediumRuntime: SessionRuntimeView = {
      ...followDefaultRuntime,
      thinking: { current: 'medium', available: ['low', 'medium', 'high', 'max'] },
    };
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's1',
          runtime: mediumRuntime,
          engine: 'claude',
          onToast: () => undefined,
        }),
      );
    });
    const sliderMedium = document.querySelector('[role="slider"]') as HTMLDivElement;
    mockSliderRect(sliderMedium, 300);
    setEffort.mockClear();
    act(() => {
      sliderMedium.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 200 }));
      sliderMedium.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 100 }));
      sliderMedium.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 100 }));
    });
    expect(setEffort).not.toHaveBeenCalled();

    // 4) pointercancel：清预览且零写入
    act(() => {
      sliderMedium.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 200 }));
    });
    expect(sliderMedium.getAttribute('aria-valuetext')).toBe('High');
    act(() => {
      sliderMedium.dispatchEvent(new MouseEvent('pointercancel', { bubbles: true }));
    });
    expect(setEffort).not.toHaveBeenCalled();
    expect(sliderMedium.getAttribute('aria-valuetext')).toBe('Medium');
  });

  it('EffortPicker 独立弹出层同样透传 followDefault 且零宽容器不触发误发', () => {
    act(() => {
      root.render(
        React.createElement(EffortPicker, {
          sessionId: 's2',
          runtime: followDefaultRuntime,
          engine: 'claude',
          onToast: () => undefined,
        }),
      );
    });

    const trigger = host.querySelector('button')!;
    expect(trigger.textContent).toContain('—');
    expect(trigger.textContent).not.toContain('High');
    expect(trigger.textContent).not.toContain('跟随引擎默认');
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const slider = document.querySelector('[role="slider"]') as HTMLDivElement | null;
    expect(slider).not.toBeNull();

    // 零宽防护：不产生 NaN 导致传 undefined
    mockSliderRect(slider!, 0);
    act(() => {
      slider!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5 }));
      slider!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 5 }));
    });
    expect(setEffort).not.toHaveBeenCalled();

    // 恢复正常宽度：点击第 0 档必须触发 low
    mockSliderRect(slider!, 240);
    act(() => {
      slider!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 2 }));
      slider!.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 2 }));
    });
    expect(setEffort).toHaveBeenCalledTimes(1);
    expect(setEffort).toHaveBeenLastCalledWith('session.setEffort', { sessionId: 's2', effort: 'low' }, 60_000);
  });
});
