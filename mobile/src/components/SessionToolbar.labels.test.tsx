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
          engine: 'omp',
          onToast: () => undefined,
        }),
      );
    });
    expect(bodyText()).toContain('deepseek-v4.1-flash');
  });

  it('omp 带 labels：胶囊与抽屉显示目录展示名，点选仍下发原始 slug', () => {
    const slug = 'workbuddy/global:deepseek-v4.1-flash';
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's1',
          runtime: baseRuntime({
            models: { current: slug, available: [slug, 'workbuddy/deepseek-v4.1-flash'], labels: { [slug]: 'Global DeepSeek Flash', 'workbuddy/deepseek-v4.1-flash': 'WorkBuddy DeepSeek V4.1 Flash' } },
          }),
          engine: 'omp',
          onToast: () => undefined,
        }),
      );
    });
    // 回归本体：用户在 omp 目录里改的 name 就是手机端选择器读到的名字。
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

  it('★ kimi 带 providers：无 `/` 的用户别名也归到真实 provider 组头（不再出现无组头中间块）', () => {
    // 实测配置（2026-10-26）：`[models."GLM 5.3"]` / `[models."Kimi K3"]` 都是
    // `provider = "wb"`，但 id 没有 `/` —— 按 id 前缀分组会拆出一个无组头的中间块。
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's1',
          runtime: baseRuntime({
            models: {
              current: 'kimi/k3.1-pro',
              available: ['wb/deepseek-flash', 'wb/g:deepseek-flash', 'GLM 5.3', 'Kimi K3', 'kimi/k3.1-pro'],
              labels: { 'kimi/k3.1-pro': 'K3.1 Pro' },
              providers: {
                'wb/deepseek-flash': 'wb',
                'wb/g:deepseek-flash': 'wb',
                'GLM 5.3': 'wb',
                'Kimi K3': 'wb',
                'kimi/k3.1-pro': 'kimi',
              },
            },
          }),
          engine: 'kimi',
          onToast: () => undefined,
        }),
      );
    });
    const trigger = host.querySelector('button')!;
    expect(trigger.textContent).toBe('K3.1 Pro');

    // 进入模型列表二级视图（仪表盘主模型行 onClick，非 button）
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('div')).find(
      (d) => d.className?.includes?.('cursor-pointer') && d.textContent?.includes('K3.1 Pro'),
    );
    act(() => {
      mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 两个组头（wb / kimi），且 GLM 5.3 与 Kimi K3 落在 wb 组容器内 ——
    // 修复前它们是第三个「空 group」容器（无组头），断言会红。
    const list = document.querySelector('[data-model-list]')!;
    const headers = Array.from(list.querySelectorAll('div')).filter((d) => d.className.includes('font-mono'));
    expect(headers.map((h) => h.textContent)).toEqual(['wb', 'kimi']);
    expect(list.children).toHaveLength(2);
    expect(headers[0]!.parentElement!.textContent).toContain('GLM 5.3');
    expect(headers[0]!.parentElement!.textContent).toContain('Kimi K3');
    expect(headers[1]!.parentElement!.textContent).toContain('K3.1 Pro');
  });
});
