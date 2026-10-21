/**
 * @vitest-environment jsdom
 *
 * Claude 模型展示名消费回归（2026-09-17）：runtime.models.labels 存在时，
 * 抽屉/模型列表显示「自定义名（别名）」；输入框触发胶囊（宽度敏感位）紧凑化为
 * 仅自定义名（2026-09-18）；点击列表行仍下发原始别名。
 * 旧服务端（无 labels 字段）回落友好别名，不猜实际版本。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { ModelEffortPicker } from './SessionToolbar';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
}

const setModel = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('../store/remoteStore', async (orig) => {
  const mod = (await orig()) as Record<string, unknown>;
  const realCall = (mod.client as { call: (...args: unknown[]) => Promise<unknown> }).call.bind(mod.client);
  return {
    ...mod,
    client: {
      call: (method: string, ...rest: unknown[]) =>
        method === 'session.setModel' ? setModel(method, rest[0], rest[1]) : realCall(method, ...rest),
    },
  };
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const baseRuntime = (over: Partial<SessionRuntimeView> = {}): SessionRuntimeView => ({
  models: { current: 'sonnet', available: ['default', 'sonnet', 'opus'] },
  modes: { current: 'default', available: ['default'], planMode: false },
  ...over,
});

const claudeLabels = { sonnet: 'deepseek-chat', default: 'glm-5' };

function render(runtime: SessionRuntimeView): void {
  act(() => {
    root.render(React.createElement(ModelEffortPicker, { sessionId: 's1', runtime, engine: 'claude', onToast: () => undefined }));
  });
}

const bodyText = (): string => document.body.textContent ?? '';

describe('Claude 模型展示名（labels 投影消费）', () => {
  it('胶囊紧凑显示自定义名，抽屉与列表保留「自定义名（别名）」，点选仍下发别名', () => {
    render(baseRuntime({ models: { current: 'sonnet', available: ['default', 'sonnet'], labels: claudeLabels } }));

    // 触发胶囊（Sheet portal 到 body，host 内仅胶囊）：紧凑形态只有自定义名
    const trigger = host.querySelector('button')!;
    expect(trigger.getAttribute('aria-label')).toBe('模型: deepseek-chat');
    expect(trigger.textContent).toBe('deepseek-chat');
    expect(bodyText()).not.toContain('deepseek-chat（Sonnet）');

    // 打开抽屉：仪表盘主模型行保持完整形态
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(bodyText()).toContain('deepseek-chat（Sonnet）');

    // 进入模型列表二级视图（仪表盘主模型行 onClick，非 button）
    const mainRow = Array.from(document.querySelectorAll('div')).find((d) => d.className?.includes?.('cursor-pointer') && d.textContent?.includes('deepseek-chat（Sonnet）'));
    act(() => {
      mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = bodyText();
    expect(text).toContain('glm-5（Default）');
    expect(text).toContain('deepseek-chat（Sonnet）');
    expect(text).not.toContain('跟随登录');

    const rows = Array.from(document.querySelectorAll('button')).filter((b) => (b.textContent ?? '') === 'glm-5（Default）');
    expect(rows).toHaveLength(1);
    act(() => {
      rows[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(setModel).toHaveBeenCalledWith('session.setModel', { sessionId: 's1', modelId: 'default' }, 60_000);
  });

  it('旧服务端无 labels：回落内置友好别名', () => {
    render(baseRuntime());
    expect(bodyText()).toContain('Claude Sonnet');
    expect(bodyText()).not.toContain('deepseek-chat');
  });

  it('其他引擎无 labels：回落原始 slug 去 provider 前缀（raw id 口径）', () => {
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's1',
          runtime: baseRuntime({ models: { current: 'workbuddy/deepseek-v4.1-flash', available: ['workbuddy/deepseek-v4.1-flash'] } }),
          engine: 'omp-rpc',
          onToast: () => undefined,
        }),
      );
    });
    expect(bodyText()).toContain('deepseek-v4.1-flash');
  });

  it('omp-rpc 带 labels：胶囊与抽屉显示目录展示名，点选仍下发原始 slug', () => {
    const slug = 'workbuddy/global:deepseek-v4.1-flash';
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's1',
          runtime: baseRuntime({
            models: { current: slug, available: [slug, 'workbuddy/deepseek-v4.1-flash'], labels: { [slug]: 'Global DeepSeek Flash', 'workbuddy/deepseek-v4.1-flash': 'WorkBuddy DeepSeek V4.1 Flash' } },
          }),
          engine: 'omp-rpc',
          onToast: () => undefined,
        }),
      );
    });
    // 回归本体：用户在 omp-rpc 目录里改的 name 就是手机端选择器读到的名字。
    const trigger = host.querySelector('button')!;
    expect(trigger.getAttribute('aria-label')).toBe('模型: Global DeepSeek Flash');
    expect(trigger.textContent).toBe('Global DeepSeek Flash');
    expect(bodyText()).not.toContain('global:deepseek-v4.1-flash');

    // 进入模型列表：另一条也按目录展示名列出（不是裸 slug）
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('div')).find((d) => d.className?.includes?.('cursor-pointer') && d.textContent?.includes('Global DeepSeek Flash'));
    act(() => {
      mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(bodyText()).toContain('WorkBuddy DeepSeek V4.1 Flash');

    const rows = Array.from(document.querySelectorAll('button')).filter((b) => (b.textContent ?? '').includes('WorkBuddy DeepSeek V4.1 Flash'));
    expect(rows).toHaveLength(1);
    act(() => {
      rows[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(setModel).toHaveBeenCalledWith('session.setModel', { sessionId: 's1', modelId: 'workbuddy/deepseek-v4.1-flash' }, 60_000);
  });
});
