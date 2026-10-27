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

    // 进入模型列表二级视图（仪表盘主模型行，语义锚点）
    const mainRow = document.querySelector('[data-model-dashboard-row]');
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
    const mainRow = document.querySelector('[data-model-dashboard-row]');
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

    // 进入模型列表二级视图（仪表盘主模型行，语义锚点）
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = document.querySelector('[data-model-dashboard-row]');
    act(() => {
      mainRow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 两个组头（wb / kimi），且 GLM 5.3 与 Kimi K3 落在 wb 组容器内 ——
    // 修复前它们是第三个「空 group」容器（无组头），断言会红。
    // 组头文案由共享 provider 友好名表决定（`kimi` → `Kimi`），分组键仍是权威 provider id。
    const list = document.querySelector('[data-model-list]')!;
    const groups = Array.from(list.querySelectorAll('[data-model-group]'));
    expect(groups.map((g) => g.getAttribute('data-provider'))).toEqual(['wb', 'kimi']);
    expect(groups.map((g) => g.getAttribute('data-group-count'))).toEqual(['4', '1']);
    expect(groups[0]!.textContent).toContain('GLM 5.3');
    expect(groups[0]!.textContent).toContain('Kimi K3');
    expect(groups[1]!.textContent).toContain('K3.1 Pro');
    expect(groups[1]!.textContent).toContain('Kimi');

    // 当前值恰一行：淡金底衬 + 右侧 Accent 勾（契约 102）。
    const currentRows = list.querySelectorAll('[data-model-option][data-current]');
    expect(currentRows).toHaveLength(1);
    expect(currentRows[0]!.getAttribute('data-value')).toBe('kimi/k3.1-pro');
    expect(list.querySelectorAll('svg.lucide-check')).toHaveLength(1);
  });

  it('★ 搜索框可见性按**查询前**候选数（过滤后变少不能把搜索框自己弄没）', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `wb/m${i}`);
    render(
      baseRuntime({
        models: {
          current: nine[0]!,
          available: nine,
          providers: Object.fromEntries(nine.map((m) => [m, 'wb'])),
          providerNames: { wb: 'WorkBuddy' },
        },
      }),
    );
    act(() => {
      host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      document.querySelector('[data-model-dashboard-row]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const input = document.querySelector('[data-model-list]')!.parentElement!.querySelector('input') as HTMLInputElement | null;
    expect(input, '9 条候选（>8）必须出搜索框').toBeTruthy();

    // 输入一个把所有结果压到 1 条的查询：搜索框必须仍在（否则无法继续输入）。
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'm8');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(document.querySelectorAll('[data-model-option]')).toHaveLength(1);
    expect(document.querySelector('[data-model-list]')!.parentElement!.querySelector('input')).toBeTruthy();
  });

  it('候选 ≤ 8 时不出搜索框（阈值与共享 shouldShowModelSearch 同源）', () => {
    const eight = Array.from({ length: 8 }, (_, i) => `wb/m${i}`);
    render(baseRuntime({ models: { current: eight[0]!, available: eight } }));
    act(() => {
      host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      document.querySelector('[data-model-dashboard-row]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-list]')).toBeTruthy();
    expect(document.querySelector('[data-model-list]')!.parentElement!.querySelector('input')).toBeNull();
  });
});
