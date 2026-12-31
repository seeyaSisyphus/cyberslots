/**
 * @vitest-environment jsdom
 *
 * 手机端单档位思考深度回归（pi / omp 只有 high 一档的模型），与桌面 `ModelPicker` 同口径：
 *  - 底栏胶囊带档位后缀（`hideEffort` 宽度退避时仍可隐藏，能力不丢）；
 *  - 抽屉内渲染思考深度区块（档位名 + 「该模型只有一个思考深度」），不得整块消失；
 *  - 单档不渲染滑轨（`role="slider"`），也不把同一个档位名印两遍（首末刻度行仅多档出现）；
 *  - 零档（模型无思考面 / 投影未给值域）底栏后缀与抽屉区块都不渲染；
 *  - 多档保持滑轨与刻度行不变；
 *  - 两个宽度求解接线（会话底栏 / SideChat 底栏）必须把单档后缀喂给求解器：
 *    宽卡保留、窄卡按 `effortMinCardWidthPx` 退避（否则窄卡上后缀会挤爆模型名）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { ModelEffortPicker } from './SessionToolbar';
import { useMobileSideChatBarLayout, type MobileSideChatBarLayout } from '../hooks/useMobileSideChatBarLayout';
import {
  useSessionComposerLayout,
  type SessionComposerLayoutInput,
  type SessionComposerLayoutView,
} from '../pages/session/useSessionComposerLayout';
import { resetMobileSettingControllerForTest } from '../services/sessionSettingController';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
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

const baseRuntime: SessionRuntimeView = {
  models: { current: 'wb/g:hy4.1-flash', available: ['wb/g:hy4.1-flash'] },
  modes: { current: 'default', available: ['default'], planMode: false },
};

function renderPicker(
  runtime: SessionRuntimeView,
  engine = 'pi',
  props: { hideEffort?: boolean } = {},
): void {
  act(() => {
    root.render(
      React.createElement(ModelEffortPicker, {
        sessionId: 's-single',
        runtime,
        engine,
        onToast: () => undefined,
        ...props,
      }),
    );
  });
}

function openDrawer(): void {
  act(() => {
    host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('SessionToolbar — 单档位思考深度（pi / omp 仅 high）', () => {
  it('单档：底栏胶囊带后缀；抽屉内显示档位名与「该模型只有一个思考深度」，无滑轨、档位名不重复', () => {
    renderPicker({ ...baseRuntime, thinking: { current: 'high', available: ['high'] } });
    expect(host.textContent ?? '').toContain('High');

    openDrawer();
    const text = document.body.textContent ?? '';
    expect(text).toContain('该模型只有一个思考深度');
    // 底栏后缀 1 次 + 抽屉标题行 1 次；刻度行不得把同一个档位名再印一遍
    expect(countOf(text, 'High')).toBe(2);
    expect(document.querySelector('[role="slider"]')).toBeNull();
  });

  it('宽度退避（hideEffort）：底栏后缀隐藏，抽屉内仍完整显示', () => {
    renderPicker({ ...baseRuntime, thinking: { current: 'high', available: ['high'] } }, 'pi', { hideEffort: true });
    expect(host.textContent ?? '').not.toContain('High');

    openDrawer();
    const text = document.body.textContent ?? '';
    expect(text).toContain('该模型只有一个思考深度');
    expect(countOf(text, 'High')).toBe(1);
  });

  it('omp 单档（引擎 model info 只报一档）同样显示，不因引擎而异', () => {
    renderPicker(
      { ...baseRuntime, thinking: { current: 'high', available: ['high'], model: 'wb/g:hy4.1-flash' } },
      'omp',
    );
    expect(host.textContent ?? '').toContain('High');

    openDrawer();
    const text = document.body.textContent ?? '';
    expect(text).toContain('该模型只有一个思考深度');
    expect(countOf(text, 'High')).toBe(2);
    expect(document.querySelector('[role="slider"]')).toBeNull();
  });

  it('单档且引擎未报当前档：底栏与抽屉如实显示 — + 单档提示（不拿预览值冒充实际档位），仍不渲染滑轨', () => {
    renderPicker({ ...baseRuntime, thinking: { current: '', available: ['high'] } });
    expect(host.textContent ?? '').toContain('—');
    expect(host.textContent ?? '').not.toContain('High');
    expect(host.textContent ?? '').not.toContain('跟随引擎默认');

    openDrawer();
    const text = document.body.textContent ?? '';
    expect(text).toContain('该模型只有一个思考深度');
    expect(countOf(text, '—')).toBe(2);
    expect(text).not.toContain('跟随引擎默认');
    expect(document.querySelector('[role="slider"]')).toBeNull();
  });

  it('零档（无 thinking 投影 / 空值域）：底栏后缀与抽屉区块都不渲染', () => {
    renderPicker({ ...baseRuntime });
    expect(host.textContent ?? '').not.toContain('High');
    openDrawer();
    expect(document.body.textContent ?? '').not.toContain('该模型只有一个思考深度');
    expect(document.querySelector('[role="slider"]')).toBeNull();

    act(() => root.unmount());
    root = createRoot(host);
    renderPicker({ ...baseRuntime, thinking: { current: '', available: [] } });
    expect(host.textContent ?? '').not.toContain('High');
    openDrawer();
    expect(document.body.textContent ?? '').not.toContain('该模型只有一个思考深度');
    expect(document.querySelector('[role="slider"]')).toBeNull();
  });

  it('多档：保持底栏后缀、滑轨与刻度行', () => {
    renderPicker({ ...baseRuntime, thinking: { current: 'high', available: ['off', 'high'] } });
    expect(host.textContent ?? '').toContain('High');

    openDrawer();
    const text = document.body.textContent ?? '';
    expect(document.querySelector('[role="slider"]')).not.toBeNull();
    expect(text).not.toContain('该模型只有一个思考深度');
    // 刻度行首末档仍在：底栏后缀 1 + 抽屉标题行 1 + 刻度行 1
    expect(countOf(text, 'Off')).toBe(1);
    expect(countOf(text, 'High')).toBe(3);
  });
});

const BASE_LAYOUT_INPUT: Omit<SessionComposerLayoutInput, 'cardRef' | 'runtime'> = {
  engine: 'pi',
  isPlan: false,
  planCapable: true,
  goalCapable: true,
  goalMode: false,
  towerCapable: false,
  towerActive: false,
  raceActive: false,
  xagentCapable: false,
  xagentActive: false,
  sttEnabled: false,
  sttActive: false,
  isOverThreeLines: false,
  showExpandedInput: false,
};

const singleThinking: SessionRuntimeView['thinking'] = { current: 'high', available: ['high'] };

describe('宽度求解接线 — 单档后缀必须喂给求解器', () => {
  it('useSessionComposerLayout：宽卡保留后缀，窄卡（< effortMinCardWidthPx）退避', () => {
    let latest: SessionComposerLayoutView | null = null;
    function Probe({ width }: { width: number }): JSX.Element {
      const ref = useRef<HTMLDivElement | null>(null);
      latest = useSessionComposerLayout({
        ...BASE_LAYOUT_INPUT,
        runtime: { ...baseRuntime, thinking: singleThinking },
        cardRef: ref,
      });
      return React.createElement('div', {
        ref: (el: HTMLDivElement | null) => {
          ref.current = el;
          if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
        },
      });
    }

    act(() => root.render(React.createElement(Probe, { width: 420 })));
    expect(latest!.hideEffort).toBe(false);

    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(React.createElement(Probe, { width: 240 })));
    expect(latest!.hideEffort).toBe(true);
  });

  it('useMobileSideChatBarLayout：宽卡保留后缀，窄卡退避', () => {
    let latest: MobileSideChatBarLayout | null = null;
    function Probe({ width }: { width: number }): JSX.Element {
      const layout = useMobileSideChatBarLayout({
        engine: 'omp',
        runtime: { ...baseRuntime, thinking: singleThinking },
        canMutateMode: false,
        hasVoice: false,
      });
      latest = layout;
      return React.createElement('div', {
        ref: (el: HTMLDivElement | null) => {
          if (el) Object.defineProperty(el, 'clientWidth', { configurable: true, value: width });
          layout.cardRef(el);
        },
      });
    }

    act(() => root.render(React.createElement(Probe, { width: 420 })));
    expect(latest!.hideEffort).toBe(false);

    act(() => root.unmount());
    root = createRoot(host);
    act(() => root.render(React.createElement(Probe, { width: 240 })));
    expect(latest!.hideEffort).toBe(true);
  });
});
