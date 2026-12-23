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
import { client, useRemoteStore } from '../store/remoteStore';
import { clearMobileProviderCatalogCache } from '../services/sessionProviderController';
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
    // 有效候选跨 wb / kimi 两个 provider 且默认显示 provider（宽视口未折叠）→ `Kimi/K3.1 Pro`。
    expect(trigger.textContent).toBe('Kimi/K3.1 Pro');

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

  it('★ 多 provider 引擎（omp/opencode/dsh/pi/kimi）：按 3A 实际多 provider 口径决定 `<provider 友好名>/<短名>`（胶囊受 width 控制）', () => {
    // 1. opencode：组头友好名取 providerNames，短名已带前缀/同名不重复拼
    render(
      baseRuntime({
        models: {
          current: 'wb/b',
          available: ['wb/a', 'wb/b', 'zen/one'],
          labels: { 'wb/a': 'WB Studio/gpt-5', 'wb/b': 'Claude', 'zen/one': 'Zen' },
          providers: { 'wb/a': 'wb', 'wb/b': 'wb', 'zen/one': 'zen' },
          providerNames: { wb: 'WB Studio', zen: 'Zen' },
        },
      }),
    );
    // baseRuntime 的 render 默认用 engine: 'claude'，下面显式以各多 provider 引擎挂载验证
    const renderEngine = (
      eng: string,
      models: SessionRuntimeView['models'],
      hideModelProvider = false,
    ): HTMLButtonElement => {
      act(() => {
        root.render(
          React.createElement(ModelEffortPicker, {
            sessionId: 's1',
            runtime: baseRuntime({ models }),
            engine: eng,
            hideModelProvider,
            onToast: () => undefined,
          }),
        );
      });
      return host.querySelector('button')!;
    };

    // opencode: 多 provider 且未窄宽折叠 → 胶囊与仪表盘主模型行均显示 `WB Studio/Claude`
    const ocBtn = renderEngine('opencode', {
      current: 'wb/b',
      available: ['wb/a', 'wb/b', 'zen/one'],
      labels: { 'wb/a': 'WB Studio/gpt-5', 'wb/b': 'Claude', 'zen/one': 'Zen' },
      providers: { 'wb/a': 'wb', 'wb/b': 'wb', 'zen/one': 'zen' },
      providerNames: { wb: 'WB Studio', zen: 'Zen' },
    });
    expect(ocBtn.textContent).toBe('WB Studio/Claude');
    // 窄宽退避（hideModelProvider=true）：胶囊只留短名，仪表盘仍显示完整 `WB Studio/Claude`
    expect(
      renderEngine(
        'opencode',
        {
          current: 'wb/b',
          available: ['wb/a', 'wb/b', 'zen/one'],
          labels: { 'wb/a': 'WB Studio/gpt-5', 'wb/b': 'Claude', 'zen/one': 'Zen' },
          providers: { 'wb/a': 'wb', 'wb/b': 'wb', 'zen/one': 'zen' },
          providerNames: { wb: 'WB Studio', zen: 'Zen' },
        },
        true,
      ).textContent,
    ).toBe('Claude');
    act(() => {
      ocBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('WB Studio/Claude');

    // 短名已带前缀 / 同名时不重复拼
    renderEngine('opencode', {
      current: 'wb/a',
      available: ['wb/a', 'zen/one'],
      labels: { 'wb/a': 'WB Studio/gpt-5', 'zen/one': 'Zen' },
      providers: { 'wb/a': 'wb', 'zen/one': 'zen' },
      providerNames: { wb: 'WB Studio', zen: 'Zen' },
    });
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('WB Studio/gpt-5');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).not.toContain('WB Studio/WB Studio');

    renderEngine('opencode', {
      current: 'zen/one',
      available: ['zen/one'],
      labels: { 'zen/one': 'Zen' },
      providers: { 'zen/one': 'zen' },
      providerNames: { zen: 'Zen' },
    });
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('Zen');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).not.toContain('Zen/Zen');

    // omp：多 provider 时静态品牌表优先（trae -> Trae，即便 providerNames 为 TRAEWORK）；单 provider 时不加前缀
    const ompBtn = renderEngine('omp', {
      current: 'trae/minimax-m4',
      available: ['trae/minimax-m4', 'qoder/ultimate'],
      labels: { 'trae/minimax-m4': 'MiniMax M4', 'qoder/ultimate': 'Ultimate' },
      providers: { 'trae/minimax-m4': 'trae', 'qoder/ultimate': 'qoder' },
      providerNames: { trae: 'TRAEWORK', qoder: 'QODER' },
    });
    expect(ompBtn.textContent).toBe('Trae/MiniMax M4');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('Trae/MiniMax M4');

    const ompSingleBtn = renderEngine('omp', {
      current: 'trae/minimax-m4',
      available: ['trae/minimax-m4'],
      labels: { 'trae/minimax-m4': 'MiniMax M4' },
      providers: { 'trae/minimax-m4': 'trae' },
      providerNames: { trae: 'TRAEWORK' },
    });
    expect(ompSingleBtn.textContent).toBe('MiniMax M4');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).not.toContain('Trae/');

    // dsh / pi：多 provider 回落 slug 首段 + 静态品牌表；单 provider 不加前缀
    const dshBtn = renderEngine('dsh', {
      current: 'deepseek/deepseek-r1',
      available: ['deepseek/deepseek-r1', 'openai/gpt-5'],
      labels: { 'deepseek/deepseek-r1': 'DeepSeek R1', 'openai/gpt-5': 'GPT-5' },
    });
    expect(dshBtn.textContent).toBe('DeepSeek/DeepSeek R1');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('DeepSeek/DeepSeek R1');

    const piBtn = renderEngine('pi', {
      current: 'google-antigravity/claude-opus-4-6',
      available: ['google-antigravity/claude-opus-4-6', 'anthropic/claude-sonnet'],
      labels: { 'google-antigravity/claude-opus-4-6': 'Claude Opus 4.6', 'anthropic/claude-sonnet': 'Claude Sonnet' },
    });
    expect(piBtn.textContent).toBe('Antigravity/Claude Opus 4.6');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('Antigravity/Claude Opus 4.6');

    // kimi：仅 1 个权威 provider 时不加前缀；未命中 `p2/ghost` 不按 `/` 拆组
    const kimiBtn = renderEngine('kimi', {
      current: 'kimi/k3.1-pro',
      available: ['kimi/k3.1-pro', 'p2/ghost'],
      labels: { 'kimi/k3.1-pro': 'K3.1 Pro', 'p2/ghost': 'Ghost' },
      providers: { 'kimi/k3.1-pro': 'kimi' },
    });
    expect(kimiBtn.textContent).toBe('K3.1 Pro');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('K3.1 Pro');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).not.toContain('Kimi/');

    renderEngine('kimi', {
      current: 'p2/ghost',
      available: ['kimi/k3.1-pro', 'p2/ghost'],
      labels: { 'kimi/k3.1-pro': 'K3.1 Pro', 'p2/ghost': 'Ghost' },
      providers: { 'kimi/k3.1-pro': 'kimi' },
    });
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('Ghost');
    expect(document.querySelector('[data-model-dashboard-row]')?.textContent).not.toContain('p2/');

    // 无 provider 维度引擎（codex / claude / antigravity）：带 `/` 也不分组不加前缀
    for (const eng of ['codex', 'antigravity'] as const) {
      const nonProvBtn = renderEngine(eng, {
        current: 'vendor/model-x',
        available: ['vendor/model-x'],
        labels: { 'vendor/model-x': 'Model X' },
      });
      expect(nonProvBtn.textContent).toBe('Model X');
      expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('Model X');
      expect(document.querySelector('[data-model-dashboard-row]')?.textContent).not.toContain('vendor/');
    }

    // 确认二级列表行仍为短名（不含重复前缀）
    renderEngine('opencode', {
      current: 'wb/b',
      available: ['wb/a', 'wb/b'],
      labels: { 'wb/a': 'GPT-5', 'wb/b': 'Claude' },
      providers: { 'wb/a': 'wb', 'wb/b': 'wb' },
      providerNames: { wb: 'WB Studio' },
    });
    act(() => {
      document.querySelector('[data-model-dashboard-row]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const listRowText = document.querySelector('[data-model-option="wb/b"]')?.textContent ?? '';
    expect(listRowText).toBe('Claude');
  });

  it('Codex providerScope：场景 A 单 provider 无前缀无切换条；场景 B 多 provider 保留 wb/ 且模型列表渲染切换条', () => {
    // 场景 A：仅 1 个有效 provider，完全零前缀、无切换条
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's-codex-a',
          runtime: baseRuntime({
            models: { current: 'wb/g:deepseek-flash', available: ['wb/g:deepseek-flash', 'minimax-m4'] },
            providerScope: {
              kind: 'codex-provider',
              current: 'custom',
              currentLabel: 'custom',
              providers: [{ id: 'custom', label: 'custom', ready: true }],
              effectiveMultiProvider: false,
            },
          }),
          engine: 'codex',
          onToast: () => undefined,
        }),
      );
    });
    expect(host.querySelector('button')!.textContent).toBe('wb/g:deepseek-flash');

    // 场景 B：>=2 个有效 provider，胶囊显示 provider / 完整模型名（不剥 wb/），且二级列表渲染 provider 切换栏
    act(() => {
      root.render(
        React.createElement(ModelEffortPicker, {
          sessionId: 's-codex-b',
          runtime: baseRuntime({
            models: { current: 'wb/g:deepseek-flash', available: ['wb/g:deepseek-flash', 'minimax-m4'] },
            providerScope: {
              kind: 'codex-provider',
              current: 'custom',
              currentLabel: 'Custom',
              providers: [
                { id: 'custom', label: 'Custom', ready: true, isDefault: true },
                { id: 'deepseek', label: 'DeepSeek', ready: true },
              ],
              effectiveMultiProvider: true,
            },
          }),
          engine: 'codex',
          onToast: () => undefined,
        }),
      );
    });
    const trigger = host.querySelector('button')!;
    expect(trigger.textContent).toBe('Custom/wb/g:deepseek-flash');

    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    act(() => {
      document.querySelector('[data-model-dashboard-row]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-codex-provider-switcher]')).toBeTruthy();
    expect(document.querySelector('[data-codex-provider-tab="deepseek"]')?.textContent).toContain('DeepSeek');
  });

  it('Codex 浏览其他 Provider 时应用 codexHiddenModels，隐藏模型不可选也不可手输', async () => {
    clearMobileProviderCatalogCache();
    useRemoteStore.setState({
      settings: { language: 'zh', codexHiddenModels: ['ds/hidden'] } as never,
    });
    const spy = vi.spyOn(client, 'call').mockImplementation(async (method: string) => {
      if (method === 'session.getProviderCatalog') {
        return {
          providerId: 'ds',
          providerLabel: 'DeepSeek',
          models: [
            { slug: 'ds/hidden', displayName: 'Hidden' },
            { slug: 'ds/visible', displayName: 'Visible' },
          ],
          source: 'endpoint',
          ready: true,
        };
      }
      return undefined;
    });
    try {
      act(() => {
        root.render(
          React.createElement(ModelEffortPicker, {
            sessionId: 's-codex-hidden',
            runtime: baseRuntime({
              models: { current: 'custom/cur', available: ['custom/cur'] },
              providerScope: {
                kind: 'codex-provider',
                current: 'custom',
                currentLabel: 'Custom',
                providers: [
                  { id: 'custom', label: 'Custom', ready: true, isDefault: true },
                  { id: 'ds', label: 'DeepSeek', ready: true },
                ],
                effectiveMultiProvider: true,
              },
            }),
            engine: 'codex',
            onToast: () => undefined,
          }),
        );
      });
      act(() => {
        host.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      act(() => {
        document.querySelector('[data-model-dashboard-row]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        document.querySelector('[data-codex-provider-tab="ds"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      const values = [...document.querySelectorAll('[data-model-option]')].map((el) => el.getAttribute('data-value'));
      expect(values).toContain('ds/visible');
      expect(values).not.toContain('ds/hidden');

      const input = document.querySelector<HTMLInputElement>('input[type="text"]');
      expect(input).toBeTruthy();
      const setQuery = async (value: string): Promise<void> => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        await act(async () => {
          setter.call(input!, value);
          input!.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };
      await setQuery('ds/hidden');
      expect(document.body.textContent ?? '').not.toContain('使用模型：ds/hidden');
      await act(async () => {
        input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(spy.mock.calls.some((call) => call[0] === 'session.switchProvider' || call[0] === 'session.setModel')).toBe(false);
      await setQuery('ds/custom-ok');
      expect(document.body.textContent ?? '').toContain('使用模型：ds/custom-ok');
    } finally {
      spy.mockRestore();
      clearMobileProviderCatalogCache();
    }
  });

  it('★ 方案 Y：modelBaseUrls 模型级覆盖、always 仪表盘同步单 Provider、Claude 尾随点官方排除与 Host 显隐', () => {
    useRemoteStore.setState({
      settings: {
        composerLayout: {
          mobile: { showSingleProvider: true, showProviderHost: true },
        },
      } as never,
    });
    try {
      // 1) Pi 混合模型级 modelBaseUrls：仪表盘与胶囊同显单 Provider，且显示当前模型自身 host
      act(() => {
        root.render(
          React.createElement(ModelEffortPicker, {
            sessionId: 's-pi-mix',
            runtime: baseRuntime({
              models: {
                current: 'mix/m2',
                available: ['mix/m1', 'mix/m2'],
                labels: { 'mix/m1': 'M1', 'mix/m2': 'M2' },
                providers: { 'mix/m1': 'mix', 'mix/m2': 'mix' },
                modelBaseUrls: {
                  'mix/m1': 'https://a.example.com',
                  'mix/m2': 'https://b.example.com',
                },
                multiProvider: false,
              },
            }),
            engine: 'pi',
            onToast: () => undefined,
          }),
        );
      });
      const piTrigger = host.querySelector('button')!;
      expect(piTrigger.textContent).toBe('mix/M2');
      act(() => {
        piTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(document.querySelector('[data-model-dashboard-row]')?.textContent).toContain('mix/M2');
      expect(document.querySelector('[data-model-dashboard-host]')?.textContent).toBe('b.example.com');

      // 2) Claude 官方域名带尾随点 → 判为官方 Anthropic，不出现 dashboard host
      act(() => {
        root.render(
          React.createElement(ModelEffortPicker, {
            sessionId: 's-claude-dot',
            runtime: baseRuntime({
              models: {
                current: 'sonnet',
                available: ['sonnet'],
                endpointBaseUrl: 'https://api.anthropic.com./v1',
              },
            }),
            engine: 'claude',
            onToast: () => undefined,
          }),
        );
      });
      expect(host.querySelector('button')!.textContent).toBe('Anthropic/Claude Sonnet');
      expect(document.querySelector('[data-model-dashboard-host]')).toBeNull();
    } finally {
      useRemoteStore.setState({ settings: null as never });
    }
  });
});
