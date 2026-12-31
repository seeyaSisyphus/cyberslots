// @vitest-environment jsdom
// 需要 jsdom：渲染层模块（logger.ts 等）模块级访问 window。
/**
 * ModelPicker hook-order regression test.
 *
 * 背景：ModelPicker 曾在早期 return（模型列表为空时）之后才调用 useMemo。
 * 切引擎时 forkToEngine 会把新会话 ui 重置为 emptyUi（models 为空），引擎
 * 尚未推送 models.update 前 ModelPicker 走早期 return —— 同实例上次渲染有
 * 2 个 hook、本次只有 1 个 → React 抛 "Rendered fewer hooks than expected"，
 * ErrorBoundary 接管，重试渲染（模型已就绪）才恢复正常。
 *
 * 本测试复现该瞬时：先以全量模型渲染（2 hooks），再把 ui 置空重渲染
 * （修复前抛错），随后模型恢复再渲染（修复前抛 "more hooks"）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore, type SessionUiState } from '../store/chatStore';
import { resetAntigravityCatalogLoaderForTest } from '../store/antigravityCatalogLoader';
import {
  resetDshCatalogLoaderForTest,
  resetOmpCatalogLoaderForTest,
  resetOpencodeCatalogLoaderForTest,
} from '../store/chatStoreCatalogInit';
import { resetEngineConfigsSnapshotForTest, setEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import { resetPiCatalogLoaderForTest } from '../store/piCatalogLoader';
import { ModelPicker } from './Composer';

const SID = 's1';

const meta = (): SessionMeta => ({
  id: SID,
  engine: 'kimi',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const uiWithModels = (): SessionUiState => ({
  messages: [],
  models: { current: 'kimi-k3', available: ['kimi-k3', 'kimi-k3-thinking'] },
  modes: { current: 'default', available: [], planMode: false },
  commands: [],
});

const emptyUi = (): SessionUiState => ({
  messages: [],
  models: { current: '', available: [] },
  modes: { current: 'default', available: [], planMode: false },
  commands: [],
});

const MODEL_BUTTON_TITLE = 'kimi-k3 ·';

function mountPicker(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  return { container, root };
}

describe('ModelPicker hook order across engine-switch transient', () => {
  beforeEach(() => {
    useChatStore.setState({
      sessions: [meta()],
      ui: { [SID]: uiWithModels() },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
  });

  afterEach(() => {
    useChatStore.setState({ sessions: [], ui: {}, efforts: {}, activeSessionId: null });
  });

  it('does not throw when the model list is emptied mid-flight (engine switch) and recovers', async () => {
    const { container, root } = mountPicker();
    // 首次渲染有模型：选择器可见。
    expect(() => root.render(<ModelPicker sessionId={SID} />)).not.toThrow();
    await act(async () => {});
    expect(container.textContent).toContain('kimi-k3');

    // 切引擎瞬时：新会话 ui 被 emptyUi 重置，模型列表为空 → 早期 return 路径。
    // 修复前此步抛 "Rendered fewer hooks than expected"。
    expect(() =>
      act(() => {
        useChatStore.setState((s) => ({ ...s, sessions: [meta()], ui: { [SID]: emptyUi() } }));
      }),
    ).not.toThrow();
    expect(container.textContent).toBe('');

    // 引擎推送 models.update：模型恢复 → 选择器重新出现（hook 数回到满额）。
    // 修复前此步抛 "Rendered more hooks than during the previous render"。
    expect(() =>
      act(() => {
        useChatStore.setState((s) => ({ ...s, ui: { [SID]: uiWithModels() } }));
      }),
    ).not.toThrow();
    expect(container.textContent).toContain('kimi-k3');

    root.unmount();
    container.remove();
  });

  it('renders empty state when a fresh session mounts with no models yet', async () => {
    useChatStore.setState({ sessions: [meta()], ui: { [SID]: emptyUi() } });
    const { container, root } = mountPicker();
    expect(() => root.render(<ModelPicker sessionId={SID} />)).not.toThrow();
    await act(async () => {});
    expect(container.textContent).not.toContain(MODEL_BUTTON_TITLE);
    root.unmount();
    container.remove();
  });
});

describe('ModelPicker claude 网关映射展示', () => {
  beforeEach(() => {
    // jsdom 无 matchMedia；展开选择器会渲染 HeightMorph（usePrefersReducedMotion）。
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as never;
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'claude', modelId: 'sonnet' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'sonnet', available: ['default', 'sonnet', 'opus'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: { sonnet: 'deepseek-chat', default: 'glm-5' },
      ompCatalog: null,
      efforts: {},
    });
  });

  afterEach(() => {
    useChatStore.setState({ sessions: [], ui: {}, efforts: {}, activeSessionId: null });
  });

  it('触发胶囊紧凑显示自定义名，选择器内保留「自定义名（别名）」', async () => {
    const { container, root } = mountPicker();
    root.render(<ModelPicker sessionId={SID} />);
    await act(async () => {});

    // 胶囊（宽度敏感位）：仅自定义名，省略（Sonnet）后缀
    const trigger = container.querySelector('button')!;
    expect(trigger.textContent).toContain('deepseek-chat');
    expect(trigger.textContent).not.toContain('Sonnet');

    // 打开选择器：仪表盘主模型行保持完整形态
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('deepseek-chat（Sonnet）');

    // 进入模型列表：逐行完整形态
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('deepseek-chat（Sonnet）'))!;
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('glm-5（Default）');

    root.unmount();
    container.remove();
  });

  it('启动候选未就绪时显示公共加载态，models.update 后展开完整目录', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'claude', modelId: 'sonnet', status: 'starting' }],
      ui: { [SID]: emptyUi() },
      claudeModelLabels: { sonnet: 'deepseek-flash', opus: 'k3.1-pro' },
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      const trigger = container.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('deepseek-flash（Sonnet）'))!;
      await act(async () => {
        mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });

      // 启动期只有 current 兜底项时也必须明确表达「目录仍在读取」，不能伪装成单模型目录。
      expect(document.body.textContent).toContain('加载中…');
      expect(document.querySelector('[data-model-loading]')).not.toBeNull();
      expect(document.querySelectorAll('[data-model-option]')).toHaveLength(1);
      expect(document.querySelector('[data-model-option]')?.hasAttribute('disabled')).toBe(true);

      await act(async () => {
        useChatStore.setState({
          ui: {
            [SID]: {
              ...emptyUi(),
              models: { current: 'sonnet', available: ['default', 'sonnet', 'opus', 'haiku', 'fable'] },
            },
          },
        });
      });
      expect(document.body.textContent).not.toContain('加载中…');
      expect(document.querySelectorAll('[data-model-option]')).toHaveLength(5);
      expect(document.querySelector('[data-model-option]')?.hasAttribute('disabled')).toBe(false);
      expect(document.body.textContent).toContain('k3.1-pro（Opus）');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});

describe('ModelPicker Codex 跨 Provider 启动加载态', () => {
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as never;
  });

  it('主 Provider 的 current 兜底禁用不影响另一已就绪 Provider 的候选', async () => {
    setEngineConfigsSnapshot({
      codex: {
        installed: true,
        home: '',
        configPath: '',
        exists: true,
        activeProvider: 'openai',
        authMode: 'apiKey',
        requiresOpenaiAuth: false,
        providers: [
          { id: 'other', name: 'Other', baseUrl: 'https://other.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
        catalogModels: [],
      },
      kimi: { providers: [] },
      claude: {},
    } as never);
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', modelId: 'gpt-current', status: 'starting' }],
      ui: { [SID]: emptyUi() },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      codexProviderCatalogs: {
        other: {
          providerId: 'other',
          providerLabel: 'Other',
          models: [{ slug: 'other/model', displayName: 'Other Model' }],
          source: 'probe',
          ready: true,
        },
      } as never,
      loadCodexProviderCatalog: vi.fn(async () => null),
      maybeRefreshEngineConfigs: vi.fn(async () => undefined),
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      const trigger = container.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
      await act(async () => {
        mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(document.querySelector('[data-model-option="gpt-current"]')?.hasAttribute('disabled')).toBe(true);

      await act(async () => {
        document.querySelector('[data-codex-provider-tab="other"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(document.querySelector('[data-model-option="other/model"]')?.hasAttribute('disabled')).toBe(false);
      expect(document.querySelector('[data-model-loading]')).toBeNull();

      await act(async () => {
        document.querySelector('[data-codex-provider-tab="openai"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(document.querySelector('[data-model-option="gpt-current"]')?.hasAttribute('disabled')).toBe(true);
      expect(document.querySelector('[data-model-loading]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      resetEngineConfigsSnapshotForTest();
    }
  });

  it('浏览其他 Codex Provider 时应用 codexHiddenModels，隐藏模型不出现在候选', async () => {
    setEngineConfigsSnapshot({
      codex: {
        installed: true,
        home: '',
        configPath: '',
        exists: true,
        activeProvider: 'openai',
        authMode: 'apiKey',
        requiresOpenaiAuth: false,
        providers: [
          { id: 'other', name: 'Other', baseUrl: 'https://other.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
        catalogModels: [],
      },
      kimi: { providers: [] },
      claude: {},
    } as never);
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', modelId: 'gpt-current', status: 'idle' }],
      ui: { [SID]: emptyUi() },
      settings: { language: 'zh', codexHiddenModels: ['other/hidden'] } as never,
      codexCatalog: [],
      codexProviderCatalogs: {
        other: {
          providerId: 'other',
          providerLabel: 'Other',
          models: [
            { slug: 'other/hidden', displayName: 'Hidden' },
            { slug: 'other/visible', displayName: 'Visible' },
          ],
          source: 'probe',
          ready: true,
        },
      } as never,
      loadCodexProviderCatalog: vi.fn(async () => null),
      maybeRefreshEngineConfigs: vi.fn(async () => undefined),
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
    const switchProvider = vi.fn(async () => ({
      sessionId: SID,
      providerId: 'other',
      providerLabel: 'Other',
      modelId: 'other/custom-ok',
      rebuiltThread: false,
      pinned: true,
    }));
    useChatStore.setState({ switchSessionProvider: switchProvider as never });
    const { container, root } = mountPicker();
    try {
      await act(async () => root.render(<ModelPicker sessionId={SID} />));
      await act(async () => container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
      await act(async () => mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      await act(async () => {
        document.querySelector('[data-codex-provider-tab="other"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const values = [...document.querySelectorAll('[data-model-option]')].map((el) => el.getAttribute('data-value'));
      expect(values).toContain('other/visible');
      expect(values).not.toContain('other/hidden');

      // 自定义模型输入同样不得绕过隐藏黑名单；未隐藏的自定义模型输入仍可用。
      const input = document.querySelector<HTMLInputElement>('input[type="text"]');
      expect(input).toBeTruthy();
      const setQuery = async (value: string): Promise<void> => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        await act(async () => {
          setter.call(input!, value);
          input!.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };
      await setQuery('other/hidden');
      expect(document.body.textContent ?? '').not.toContain('使用模型：other/hidden');
      await act(async () => {
        input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(switchProvider).not.toHaveBeenCalled();
      await setQuery('other/custom-ok');
      expect(document.body.textContent ?? '').toContain('使用模型：other/custom-ok');
      const customButton = Array.from(document.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('使用模型：other/custom-ok'),
      );
      expect(customButton).toBeTruthy();
      await act(async () => customButton!.click());
      expect(switchProvider).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: SID,
        providerId: 'other',
        modelId: 'other/custom-ok',
        confirmRebuild: true,
      }));
    } finally {
      act(() => root.unmount());
      container.remove();
      useChatStore.setState({ codexProviderCatalogs: {}, settings: { language: 'zh' } as never });
      resetEngineConfigsSnapshotForTest();
    }
  });
});

describe('ModelPicker 触发胶囊不挂子代理角标', () => {
  beforeEach(() => {
    // jsdom 无 matchMedia；展开选择器会渲染 HeightMorph（usePrefersReducedMotion）。
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as never;
    useChatStore.setState({
      // codex = per-role 能力 + 3 个内置角色（default/explorer/worker）。
      sessions: [{ ...meta(), engine: 'codex', modelId: 'gpt-5', subagentOverrides: { codex: { default: 'gpt-5' } } }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'gpt-5', available: ['gpt-5'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
  });

  afterEach(() => {
    useChatStore.setState({ sessions: [], ui: {}, efforts: {}, activeSessionId: null });
  });

  it('子代理展开列表复用 ModelList：inherit 哨兵 + 当前值恰 1 个 + pl-6 缩进', async () => {
    const { container, root } = mountPicker();
    root.render(<ModelPicker sessionId={SID} />);
    await act(async () => {});

    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const subagentRow = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('子代理模型'),
    )!;
    await act(async () => {
      subagentRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const roleRow = Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Default'),
    )!;
    await act(async () => {
      roleRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const list = document.querySelector<HTMLElement>('[data-model-list]')!;
    expect(list).not.toBeNull();
    expect(list.className).toContain('pl-6');
    expect(
      [...list.querySelectorAll('[data-model-option]')].map((o) => o.getAttribute('data-value')),
    ).toEqual(['inherit', 'gpt-5']);
    expect(list.querySelectorAll('[data-model-option][data-current]')).toHaveLength(1);

    root.unmount();
    container.remove();
  });

  it('底栏胶囊不含 👥 角标，入口与数量仍在下拉仪表盘里', async () => {
    const { container, root } = mountPicker();
    root.render(<ModelPicker sessionId={SID} />);
    await act(async () => {});

    // ① 触发胶囊（输入框底栏那个宽度敏感位）：**不**挂 Users 角标。
    //    修复前这里会渲染 <Users size={10} /> + 已指定数量，常驻底栏是噪音。
    const trigger = container.querySelector('button')!;
    expect(trigger.querySelector('svg.lucide-users')).toBeNull();
    expect(trigger.textContent).not.toContain('/3');

    // ② 入口本身照旧保留：下拉仪表盘的「子代理模型」行如实呈现 N/M。
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.body.textContent).toContain('子代理模型 (1/3)');

    root.unmount();
    container.remove();
  });
});

describe('ModelPicker 多 Provider 分组与卡片排版规范', () => {
  beforeEach(() => {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as never;
  });

  afterEach(() => {
    document.body.innerHTML = '';
    useChatStore.setState({ sessions: [], ui: {}, efforts: {}, activeSessionId: null });
  });

  it('opencode 多 Provider 正确分组展示、选中项高亮并带 Check 勾号、彻底移除底部连接更多小字', async () => {
    const ocCatalog = {
      models: [
        { slug: 'zen/glm-5', modelID: 'glm-5', provider: 'zen', providerName: 'Zen' },
        { slug: 'zen/kimi-k3', modelID: 'kimi-k3', provider: 'zen', providerName: 'Zen' },
        { slug: 'openai/gpt-5', modelID: 'gpt-5', provider: 'openai', providerName: 'OpenAI' },
      ],
    };

    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'opencode', modelId: 'zen/glm-5' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'zen/glm-5', available: ['zen/glm-5', 'zen/kimi-k3', 'openai/gpt-5'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: ocCatalog as never,
      efforts: {},
    });

    const { container, root } = mountPicker();
    root.render(<ModelPicker sessionId={SID} />);
    await act(async () => {});

    // 打开选择器
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 点击主控模型行（包含 ✦）进入 models 列表视图
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(mainRow).toBeDefined();
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // ① Provider 组头正常展示（共享 ModelList 的分组结构；组序 = 首次出现序）
    expect(document.body.textContent).toContain('Zen');
    expect(document.body.textContent).toContain('OpenAI');
    const groups = [...document.querySelectorAll('[data-model-group]')].map((g) =>
      g.getAttribute('data-model-group'),
    );
    expect(groups).toEqual(['zen', 'openai']);
    expect([...document.querySelectorAll('[data-group-count]')].map((g) => g.getAttribute('data-group-count'))).toEqual([
      '2',
      '1',
    ]);

    // ② 行来自共享 ModelList：data-model-option 保留下发真值；当前行恰 1 个
    expect(
      [...document.querySelectorAll('[data-model-option]')].map((o) => o.getAttribute('data-value')),
    ).toEqual(['zen/glm-5', 'zen/kimi-k3', 'openai/gpt-5']);
    expect(document.querySelectorAll('[data-model-option][data-current]')).toHaveLength(1);

    // ③ 选中的项渲染了 Check 勾号图标（svg.lucide-check）
    const checkIcons = document.querySelectorAll('svg.lucide-check');
    expect(checkIcons.length).toBe(1);

    // ③ 彻底移除底部小字：不包含 'opencode auth login'，不包含 '连接更多'
    expect(document.body.textContent).not.toContain('opencode auth login');
    expect(document.body.textContent).not.toContain('连接更多');

    // ④ 吸顶导航栏返回按钮可正常工作（语义钩子，不依赖文案）
    const backBtn = document.querySelector<HTMLButtonElement>('[data-nav="back"]')!;
    expect(backBtn).not.toBeNull();
    expect(backBtn.textContent).toContain('返回');
    await act(async () => {
      backBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 回到 dashboard，看到主模型识别行
    expect(document.body.textContent).toContain('✦');

    root.unmount();
    container.remove();
  });

  it('★ 多 provider 引擎：仪表盘当前模型行补 `<provider>/` 前缀，输入框触发胶囊保持短名', async () => {
    const ompCatalog = {
      models: [
        { slug: 'trae/minimax-m4', provider: 'trae', providerName: 'TRAEWORK', modelID: 'minimax-m4', displayName: 'MiniMax M4' },
        { slug: 'qoder/ultimate', provider: 'qoder', providerName: 'QODER', modelID: 'ultimate', displayName: 'Ultimate' },
      ],
    };
    const mountWith = async (available: string[]): Promise<{ trigger: HTMLButtonElement; root: Root; container: HTMLDivElement }> => {
      useChatStore.setState({
        sessions: [{ ...meta(), engine: 'omp', modelId: 'trae/minimax-m4' }],
        ui: { [SID]: { ...uiWithModels(), models: { current: 'trae/minimax-m4', available } } },
        settings: { language: 'zh' } as never,
        codexCatalog: [],
        kimiModels: [],
        claudeModelLabels: {},
        ompCatalog: ompCatalog as never,
        opencodeCatalog: null,
        efforts: {},
      });
      const { container, root } = mountPicker();
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      return { trigger: container.querySelector('button')!, root, container };
    };

    // ① 可见目录跨多个 provider（3A + 默认 2A 开启）：胶囊与仪表盘主模型行均显示 `Trae/MiniMax M4`（静态品牌表优先于目录 providerName）。
    const { trigger, root, container } = await mountWith(['trae/minimax-m4', 'qoder/ultimate']);
    expect(trigger.textContent).toContain('Trae/MiniMax M4');
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(mainRow.textContent).toContain('Trae/MiniMax M4');
    root.unmount();
    container.remove();

    // ② 可见目录只剩单个 provider：按 3A 口径不显示 provider 前缀。
    const single = await mountWith(['trae/minimax-m4']);
    expect(single.trigger.textContent).toContain('MiniMax M4');
    expect(single.trigger.textContent).not.toContain('Trae/');
    await act(async () => {
      single.trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const singleRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(singleRow.textContent).toContain('MiniMax M4');
    expect(singleRow.textContent).not.toContain('Trae/');
    single.root.unmount();
    single.container.remove();
  });

  it('★ opencode：标题与组头按 provider 首条友好名统一；短名已带前缀/同名不重复拼；多 provider 胶囊同步显示前缀', async () => {
    const ocCatalog = {
      models: [
        { slug: 'wb/a', providerID: 'wb', providerName: 'WB', modelID: 'a', displayName: 'WB/gpt-5' },
        { slug: 'wb/b', providerID: 'wb', providerName: 'WB Alt', modelID: 'b', displayName: 'Claude' },
        { slug: 'zen/one', providerID: 'zen', providerName: 'Zen', modelID: 'one', displayName: 'Zen' },
      ],
    };
    const mountWith = async (current: string): Promise<{ trigger: HTMLButtonElement; root: Root; container: HTMLDivElement }> => {
      useChatStore.setState({
        sessions: [{ ...meta(), engine: 'opencode', modelId: current }],
        ui: { [SID]: { ...uiWithModels(), models: { current, available: ['wb/a', 'wb/b', 'zen/one'] } } },
        settings: { language: 'zh' } as never,
        codexCatalog: [],
        kimiModels: [],
        claudeModelLabels: {},
        ompCatalog: null,
        opencodeCatalog: ocCatalog as never,
        efforts: {},
      });
      const { container, root } = mountPicker();
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      return { trigger: container.querySelector('button')!, root, container };
    };
    const headingOf = async (trigger: HTMLButtonElement): Promise<string> => {
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      return Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!.textContent ?? '';
    };

    // ① 短名已带 provider 前缀（大小写不同）→ 不重复拼成 `WB/WB/gpt-5`。
    const a = await mountWith('wb/a');
    const aHeading = await headingOf(a.trigger);
    expect(aHeading).toContain('WB/gpt-5');
    expect(aHeading).not.toContain('WB/WB');
    expect(a.trigger.textContent).toBe('WB/gpt-5');
    a.root.unmount();
    a.container.remove();
    document.body.innerHTML = '';

    // ② 同 provider 第二条目：标题/组头与胶囊都取首条友好名（不随条目 providerName 分裂）。
    const b = await mountWith('wb/b');
    expect(await headingOf(b.trigger)).toContain('WB/Claude');
    expect(b.trigger.textContent).toBe('WB/Claude');
    b.root.unmount();
    b.container.remove();
    document.body.innerHTML = '';

    // ③ 短名与 provider 友好名同字符串 → 不拼成 `Zen/Zen`。
    const z = await mountWith('zen/one');
    const zHeading = await headingOf(z.trigger);
    expect(zHeading).toContain('Zen');
    expect(zHeading).not.toContain('Zen/Zen');
    expect(z.trigger.textContent).toBe('Zen');
    z.root.unmount();
    z.container.remove();
  });

  it('★ 目录晚到：单 provider 不加前缀，挂载后目录补齐 → 标题随之更新（钉住 activeHeading 的 memo 依赖完整）', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'opencode', modelId: 'wb/b' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'wb/b', available: ['wb/b'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      efforts: {},
    });
    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    // 单 provider（wb）未到目录：label 回落去前缀的 `b`，按 3A 口径不拼 `wb/`。
    expect(mainRow.textContent).toContain('b');
    expect(mainRow.textContent).not.toContain('wb/');
    expect(mainRow.textContent).not.toContain('WB Studio');

    // 目录补齐（displayName 更新为 Claude）：标题必须跟着更新，memo 依赖漏掉 opencodeCatalog 就会停在旧值。
    await act(async () => {
      useChatStore.setState({
        opencodeCatalog: {
          models: [{ slug: 'wb/b', providerID: 'wb', providerName: 'WB Studio', modelID: 'b', displayName: 'Claude' }],
          defaults: {},
        } as never,
      });
    });
    expect(mainRow.textContent).toContain('Claude');
    expect(mainRow.textContent).not.toContain('WB Studio');

    // 单 provider 下触发胶囊的 Tip 内容为短名 `Claude`。
    const nameSpan = trigger.querySelector('span.truncate')!;
    // jsdom 无布局（scrollWidth/clientWidth 恒 0）→ onlyOverflow 门禁恒拦截：显式造出溢出。Tip 默认 400ms 进入延迟。
    Object.defineProperty(nameSpan, 'scrollWidth', { value: 200, configurable: true });
    Object.defineProperty(nameSpan, 'clientWidth', { value: 100, configurable: true });
    act(() => {
      nameSpan.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const tip = document.body.querySelector('[role="tooltip"]');
    expect(tip, '悬停胶囊应出现 Tip 浮层').not.toBeNull();
    expect(tip?.textContent).toBe('Claude');
    expect(tip?.textContent).not.toContain('WB Studio');

    root.unmount();
    container.remove();
  });

  it('★ 目录缺当前 slug（pi）：单 provider 时不加前缀；多 provider 时回落 slug 首段作 provider', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi', modelId: 'wb/g:minimax-m4' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'wb/g:minimax-m4', available: ['wb/g:minimax-m4'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: [] as never,
      efforts: {},
    });
    // jsdom 无 preload 桥：pi 目录懒加载会读 `window.cyberslots.piCatalogGet`（此处返回空目录）。
    Object.assign(window, { cyberslots: { piCatalogGet: vi.fn(async () => ({ models: [] })) } });

    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(mainRow.textContent).toContain('g:minimax-m4');
    expect(mainRow.textContent).not.toContain('wb/');
    root.unmount();
    container.remove();

    // 多 provider 场景：缺目录的 slug 仍回落首段作 provider 前缀。
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi', modelId: 'wb/g:minimax-m4' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'wb/g:minimax-m4', available: ['wb/g:minimax-m4', 'zen/one'] } } },
    });
    const multi = mountPicker();
    await act(async () => {
      multi.root.render(<ModelPicker sessionId={SID} />);
    });
    const multiTrigger = multi.container.querySelector('button')!;
    await act(async () => {
      multiTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const multiRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(multiRow.textContent).toContain('wb/g:minimax-m4');
    multi.root.unmount();
    multi.container.remove();
  });

  it('★ 无 provider 维度引擎（codex）：带 `/` 的 slug 不分组、标题不加前缀', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', modelId: 'openai/gpt-5' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'openai/gpt-5', available: ['openai/gpt-5'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [{ slug: 'openai/gpt-5', displayName: 'GPT-5' }] as never,
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      efforts: {},
    });

    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(mainRow.textContent).toContain('GPT-5');
    expect(mainRow.textContent).not.toContain('openai/');

    // 列表也不得凭 slug 前缀凭空造组头（无 provider 维度 = 不分组）。
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelectorAll('[data-model-group-header]')).toHaveLength(0);

    root.unmount();
    container.remove();
  });

  it('omp 多 Provider 分组展示、各组数量计数与模型项排版正常', async () => {
    const ompCatalog = {
      models: [
        { slug: 'trae/glm-5.3', provider: 'trae', providerName: 'TRAEWORK' },
        { slug: 'trae/glm-5.3[1M]', provider: 'trae', providerName: 'TRAEWORK' },
        { slug: 'qoder/ultimate', provider: 'qoder', providerName: 'QODER' },
      ],
    };

    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'omp', modelId: 'trae/glm-5.3' }],
      ui: { [SID]: { ...uiWithModels(), models: { current: 'trae/glm-5.3', available: ['trae/glm-5.3', 'trae/glm-5.3[1M]', 'qoder/ultimate'] } } },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: ompCatalog as never,
      opencodeCatalog: null,
      efforts: {},
    });

    const { container, root } = mountPicker();
    root.render(<ModelPicker sessionId={SID} />);
    await act(async () => {});

    // 打开选择器
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 进入 models 列表视图（包含 ✦）
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(mainRow).toBeDefined();
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // ① Provider 友好名正确展示（trae 映射为 Trae，qoder 回退 providerName QODER）
    expect(document.body.textContent).toContain('Trae');
    expect(document.body.textContent).toContain('QODER');

    // ② 组内计数展示（语义属性，不靠正文里偶然出现的数字）
    expect([...document.querySelectorAll('[data-group-count]')].map((g) => g.getAttribute('data-group-count'))).toEqual([
      '2',
      '1',
    ]);
    expect([...document.querySelectorAll('[data-model-group]')].map((g) => g.getAttribute('data-model-group'))).toEqual([
      'trae',
      'qoder',
    ]);

    // ③ 当前行恰 1 个 + Check 勾号
    expect(document.querySelectorAll('[data-model-option][data-current]')).toHaveLength(1);
    const checkIcons = document.querySelectorAll('svg.lucide-check');
    expect(checkIcons.length).toBe(1);

    root.unmount();
    container.remove();
  });

  it('OMP 运行时候选已到时，独立静态目录仍在加载也不禁用任何已有选项', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'omp', modelId: 'trae/glm-5.3' }],
      ui: {
        [SID]: {
          ...uiWithModels(),
          models: { current: 'trae/glm-5.3', available: ['trae/glm-5.3', 'qoder/ultimate'] },
        },
      },
      settings: { language: 'zh' } as never,
      ompCatalog: null,
      opencodeCatalog: null,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      efforts: {},
    });
    Object.assign(window, {
      cyberslots: {
        ...(window as unknown as { cyberslots?: object }).cyberslots,
        // 让独立静态目录请求保持在途，验证加载提示与可点性不再共用同一开关。
        ompCatalogGet: vi.fn(() => new Promise(() => {})),
      },
    });
    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-loading]')).not.toBeNull();
    expect(document.querySelectorAll('[data-model-option]')).toHaveLength(2);
    expect(
      Array.from(document.querySelectorAll('[data-model-option]')).every((el) => !el.hasAttribute('disabled')),
    ).toBe(true);
    root.unmount();
    container.remove();
  });
});

describe('ModelPicker Pi 无活会话冷目录（真实消费端）', () => {
  const PI_MODELS = [
    {
      slug: 'anthropic/faux-chat',
      provider: 'anthropic',
      modelID: 'faux-chat',
      displayName: 'Faux Chat',
      efforts: ['off', 'low', 'high', 'max'],
      defaultEffort: 'max',
    },
    {
      slug: 'anthropic/faux-reason',
      provider: 'anthropic',
      modelID: 'faux-reason',
      displayName: 'Faux Reason',
      efforts: ['off', 'high'],
      defaultEffort: 'high',
    },
  ];

  beforeEach(() => {
    // Pi 探针的 effect 会调用该桥；返回空目录，目录由测试直接预置。
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      piCatalogGet: vi.fn().mockResolvedValue({ models: [] }),
    };
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi', modelId: '' }],
      ui: { [SID]: emptyUi() },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: null,
      piModels: PI_MODELS as never,
      efforts: {},
    });
  });

  afterEach(() => {
    useChatStore.setState({ sessions: [], ui: {}, piModels: [], efforts: {}, activeSessionId: null });
  });

  it('★ 无活会话 + piModels 两项 + modelId 空 → 渲染目录而不是 null', async () => {
    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    // 回归点：rawAvailable 必须并入 piModels；否则此处在空 current/available 时返回 null。
    expect(container.textContent).toContain('Faux Chat');
    expect(container.textContent).not.toBe('');
    root.unmount();
    container.remove();
  });

  it('★ piModels 为空时 current 才作有效 fallback（有目录时以目录为准）', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi', modelId: 'anthropic/faux-chat' }],
      piModels: [],
    });
    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    expect(container.textContent).toContain('faux-chat');

    // idle 冷会话只有 current 兜底且后续不会有 models.update：不得误报加载中或禁用唯一选项。
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-loading]')).toBeNull();
    expect(document.querySelector('[data-model-option]')?.hasAttribute('disabled')).toBe(false);
    root.unmount();
    container.remove();
  });
});

describe('ModelPicker opencode 默认模型解析与目录入口（C1）', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    useChatStore.setState({ sessions: [], ui: {}, opencodeCatalog: null, efforts: {}, activeSessionId: null });
  });

  it('C1：opencode 冷会话优先展示 opencodeCatalog.defaultModel（非 models[0]），且点击顶部模型行可进入模型目录', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'opencode', modelId: '' }],
      ui: { [SID]: emptyUi() },
      settings: { language: 'zh' } as never,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      opencodeCatalog: {
        models: [
          {
            slug: 'openrouter/stepfun/step-5',
            providerID: 'openrouter',
            providerName: 'OpenRouter',
            modelID: 'stepfun/step-5',
            displayName: 'Step 5',
          },
          {
            slug: 'deepseek/deepseek-flash',
            providerID: 'deepseek',
            providerName: 'DeepSeek',
            modelID: 'deepseek-flash',
            displayName: 'DeepSeek Flash',
          },
        ],
        defaults: { deepseek: 'deepseek-flash' },
        defaultModel: 'deepseek/deepseek-flash',
      } as never,
      efforts: {},
    });

    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });

    // 触发胶囊呈现配置默认模型，而不是目录下第 0 条（Step 5）
    const trigger = container.querySelector('button')!;
    expect(trigger.textContent).toContain('DeepSeek Flash');
    expect(trigger.textContent).not.toContain('Step 5');

    // 点开 Dashboard：顶部模型行带 ✦ 与当前默认模型名
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    expect(mainRow).toBeDefined();
    expect(mainRow.textContent).toContain('DeepSeek Flash');
    expect(mainRow.textContent).not.toContain('切换模型');

    // 点击该行可正常进入模型目录
    await act(async () => {
      mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelectorAll('[data-model-option]')).toHaveLength(2);
    expect(
      Array.from(document.querySelectorAll('[data-model-option]')).every((el) => !el.hasAttribute('disabled')),
    ).toBe(true);

    root.unmount();
    container.remove();
  });

  it('★ hideModelProvider=true 时胶囊隐藏前缀，悬停 Tip 无需溢出即显示完整 `<provider>/<model>`', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'omp', modelId: 'trae/minimax-m4' }],
      ui: {
        [SID]: {
          ...uiWithModels(),
          models: { current: 'trae/minimax-m4', available: ['trae/minimax-m4', 'qoder/ultimate'] },
        },
      },
      settings: { language: 'zh' } as never,
      ompCatalog: {
        models: [
          { slug: 'trae/minimax-m4', provider: 'trae', providerName: 'TRAEWORK', modelID: 'minimax-m4', displayName: 'MiniMax M4' },
          { slug: 'qoder/ultimate', provider: 'qoder', providerName: 'QODER', modelID: 'ultimate', displayName: 'Ultimate' },
        ],
      } as never,
      opencodeCatalog: null,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      efforts: {},
    });
    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} hideModelProvider />);
    });
    const trigger = container.querySelector('button')!;
    expect(trigger.querySelector('[data-model-pill-provider]')).toBeNull();
    const nameSpan = trigger.querySelector('[data-model-pill-name]')!;
    expect(nameSpan.textContent).toBe('MiniMax M4');
    act(() => {
      nameSpan.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('Trae/MiniMax M4');
    root.unmount();
    container.remove();
  });

  it('★ 仪表盘标题复用 ModelPillLabel：Provider 柔和截断优先保模型名，且仅 Provider 溢出时悬停 Tip 仍显示完整组合', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'omp', modelId: 'deepseek-official/DeepSeek-V4.1-Flash' }],
      ui: {
        [SID]: {
          ...uiWithModels(),
          models: {
            current: 'deepseek-official/DeepSeek-V4.1-Flash',
            available: ['deepseek-official/DeepSeek-V4.1-Flash', 'openai/gpt-5'],
          },
        },
      },
      settings: { language: 'zh' } as never,
      ompCatalog: {
        models: [
          {
            slug: 'deepseek-official/DeepSeek-V4.1-Flash',
            provider: 'deepseek-official',
            providerName: 'deepseek-official',
            modelID: 'DeepSeek-V4.1-Flash',
            displayName: 'DeepSeek-V4.1-Flash',
          },
          { slug: 'openai/gpt-5', provider: 'openai', providerName: 'OpenAI', modelID: 'gpt-5', displayName: 'GPT-5' },
        ],
      } as never,
      opencodeCatalog: null,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      efforts: {},
    });
    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
    const providerSpan = mainRow.querySelector('[data-model-pill-provider]') as HTMLElement | null;
    const modelSpan = mainRow.querySelector('[data-model-pill-name]') as HTMLElement | null;
    expect(providerSpan?.textContent).toBe('deepseek-official');
    expect(providerSpan?.className).toContain('max-w-[72px]');
    expect(providerSpan?.className).toContain('shrink-[2]');
    expect(modelSpan?.textContent).toBe('DeepSeek-V4.1-Flash');
    expect(modelSpan?.className).toContain('shrink');
    expect(modelSpan?.className).not.toContain('shrink-[2]');

    Object.defineProperty(providerSpan!, 'scrollWidth', { value: 140, configurable: true });
    Object.defineProperty(providerSpan!, 'clientWidth', { value: 72, configurable: true });
    act(() => {
      providerSpan!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(document.body.querySelector('[role="tooltip"]')?.textContent).toBe('deepseek-official/DeepSeek-V4.1-Flash');
    root.unmount();
    container.remove();
  });

  it('★ 方案 Y：默认关闭 Host 时零域名露出（悬停 Tip 可见），开启 showProviderHost 后仪表盘副行展示脱敏 host', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'pi', modelId: 'relay/deepseek-flash' }],
      ui: {
        [SID]: {
          ...uiWithModels(),
          models: {
            current: 'relay/deepseek-flash',
            available: ['relay/deepseek-flash'],
          },
        },
      },
      settings: { language: 'zh', composerLayout: { desktop: { showSingleProvider: true } } } as never,
      piModels: [
        {
          slug: 'relay/deepseek-flash',
          provider: 'relay',
          modelID: 'deepseek-flash',
          displayName: 'DeepSeek Flash',
          baseUrl: 'https://relay-a.example.com/v1',
          efforts: ['low', 'high'],
        },
      ] as never,
      ompCatalog: null,
      opencodeCatalog: null,
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      efforts: {},
    });

    const { container, root } = mountPicker();
    await act(async () => {
      root.render(<ModelPicker sessionId={SID} />);
    });
    const trigger = container.querySelector('button')!;
    // always 模式下单 Provider 也显示 provider 前缀
    expect(trigger.querySelector('[data-model-pill-provider]')?.textContent).toBe('relay');
    expect(trigger.querySelector('[data-model-pill-name]')?.textContent).toBe('DeepSeek Flash');

    // 打开仪表盘：默认 showProviderHost=false → 无常驻 host 副行
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(document.querySelector('[data-model-dashboard-host]')).toBeNull();

    // 悬停胶囊无需溢出即可在 Tip 中看到脱敏 origin（不含 /v1 路径）
    const pillSpan = trigger.querySelector('[data-model-pill-name]')!;
    act(() => {
      pillSpan.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const tipText = document.body.querySelector('[role="tooltip"]')?.textContent ?? '';
    expect(tipText).toContain('https://relay-a.example.com');
    expect(tipText).not.toContain('/v1');

    // 开启 showProviderHost=true → 仪表盘标题下方显示脱敏 host
    await act(async () => {
      useChatStore.setState({
        settings: {
          language: 'zh',
          composerLayout: { desktop: { showSingleProvider: true, showProviderHost: true } },
        } as never,
      });
    });
    expect(document.querySelector('[data-model-dashboard-host]')?.textContent).toBe('relay-a.example.com');

    // 切到 never 模式后悬停胶囊：Tip 首行仅显示模型短名，绝不拼出 provider 前缀
    act(() => {
      pillSpan.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
    });
    await act(async () => {
      useChatStore.setState({
        settings: {
          language: 'zh',
          composerLayout: { desktop: { showModelProvider: false } },
        } as never,
      });
    });
    act(() => {
      pillSpan.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const neverTipText = document.body.querySelector('[role="tooltip"]')?.textContent ?? '';
    expect(neverTipText).toContain('DeepSeek Flash');
    expect(neverTipText).not.toContain('relay/DeepSeek Flash');
    expect(neverTipText).toContain('https://relay-a.example.com');

    root.unmount();
    container.remove();
  });
});

describe('ModelPicker 全引擎启动期与异步目录统一加载态', () => {
  let originalCyberslots: unknown;
  let originalMatchMedia: typeof window.matchMedia;
  let deferredResolvers: Array<() => void> = [];

  const createDeferred = <T,>(fallback: T): (() => Promise<T>) =>
    vi.fn(
      () =>
        new Promise<T>((resolve) => {
          deferredResolvers.push(() => resolve(fallback));
        }),
    );

  beforeEach(() => {
    originalCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
    originalMatchMedia = window.matchMedia;
    deferredResolvers = [];
    resetPiCatalogLoaderForTest();
    resetAntigravityCatalogLoaderForTest();
    resetOmpCatalogLoaderForTest();
    resetOpencodeCatalogLoaderForTest();
    resetDshCatalogLoaderForTest();
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as never;
    Object.assign(window, {
      cyberslots: {
        ompCatalogGet: createDeferred({ models: [] }),
        opencodeCatalogGet: createDeferred({ models: [], defaults: {} }),
        dshCatalogGet: createDeferred({ models: [], presets: [] }),
        kimiCatalogGet: createDeferred([]),
        piCatalogGet: createDeferred({ models: [] }),
        antigravityCatalogGet: createDeferred({ models: [] }),
      },
    });
  });

  afterEach(async () => {
    for (const resolve of deferredResolvers.splice(0)) resolve();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    resetPiCatalogLoaderForTest();
    resetAntigravityCatalogLoaderForTest();
    resetOmpCatalogLoaderForTest();
    resetOpencodeCatalogLoaderForTest();
    resetDshCatalogLoaderForTest();
    resetEngineConfigsSnapshotForTest();
    (window as unknown as { cyberslots?: unknown }).cyberslots = originalCyberslots;
    window.matchMedia = originalMatchMedia;
    document.body.innerHTML = '';
    useChatStore.setState({
      sessions: [],
      ui: {},
      ompCatalog: null,
      ompCatalogLoading: false,
      opencodeCatalog: null,
      opencodeCatalogLoading: false,
      dshCatalog: null,
      dshCatalogLoading: false,
      kimiCatalog: [],
      kimiCatalogLoading: false,
      piModels: [],
      piCatalogLoading: false,
      antigravitySlotModels: {},
      antigravityActiveSlotModels: [],
      antigravityCatalogLoading: {},
      codexCatalog: [],
      codexProviderCatalogs: {},
      codexProviderCatalogLoading: {},
      efforts: {},
      activeSessionId: null,
    });
  });

  it('全 8 引擎在 status=starting 且无 modelId/运行时候选时统一渲染可点击加载按钮，展开可见加载行', async () => {
    const engines = ['claude', 'codex', 'kimi', 'opencode', 'omp', 'pi', 'dsh', 'antigravity'] as const;
    for (const engine of engines) {
      useChatStore.setState({
        sessions: [{ ...meta(), engine, modelId: '', status: 'starting' }],
        ui: { [SID]: emptyUi() },
        ompCatalog: null,
        ompCatalogLoading: false,
        opencodeCatalog: null,
        opencodeCatalogLoading: false,
        dshCatalog: null,
        dshCatalogLoading: false,
        kimiCatalog: [],
        kimiCatalogLoading: false,
        codexCatalog: [],
        piModels: [],
        antigravityActiveSlotModels: [],
        antigravitySlotModels: {},
      });
      const { container, root } = mountPicker();
      try {
        await act(async () => {
          root.render(<ModelPicker sessionId={SID} />);
        });
        const loadingBtn = container.querySelector<HTMLButtonElement>('button[data-model-loading-trigger]');
        expect(loadingBtn, `${engine} 启动期空模型应显示可点击加载按钮`).not.toBeNull();
        expect(loadingBtn?.getAttribute('role')).toBeNull();
        expect(loadingBtn?.getAttribute('aria-haspopup')).toBe('menu');
        expect(loadingBtn?.getAttribute('aria-expanded')).toBe('false');
        expect(loadingBtn?.querySelector('.brand-sparkle'), `${engine} 加载按钮应含 BrandSpinner`).not.toBeNull();
        expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
        await act(async () => {
          loadingBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        });
        expect(loadingBtn?.getAttribute('aria-expanded')).toBe('true');
        const statusNodes = document.querySelectorAll('[role="status"]');
        expect(statusNodes).toHaveLength(1);
        const loadingRow = document.querySelector<HTMLElement>('div[data-model-loading][role="status"][aria-live="polite"]');
        expect(loadingRow?.textContent, `${engine} 点击加载按钮应展开加载行`).toContain('模型加载中…');
      } finally {
        act(() => root.unmount());
        container.remove();
        document.body.innerHTML = '';
      }
    }
  });

  it('无目录加载态时仅 starting+空 modelId 显示加载按钮，idle/closed/error 保持空白', async () => {
    for (const status of ['starting', 'idle', 'closed', 'error'] as const) {
      useChatStore.setState({
        sessions: [{ ...meta(), engine: 'claude', modelId: '', status }],
        ui: { [SID]: emptyUi() },
      });
      const { container, root } = mountPicker();
      try {
        await act(async () => {
          root.render(<ModelPicker sessionId={SID} />);
        });
        if (status === 'starting') {
          expect(container.querySelector('button[data-model-loading-trigger]')).not.toBeNull();
        } else {
          expect(container.textContent).toBe('');
          expect(container.querySelector('button[data-model-loading-trigger]')).toBeNull();
        }
      } finally {
        act(() => root.unmount());
        container.remove();
        document.body.innerHTML = '';
      }
    }
  });

  it('Claude 在 starting 且 modelId 为空时展示加载按钮，models.update 到达后切换为可选列表', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'claude', modelId: '', status: 'starting' }],
      ui: { [SID]: emptyUi() },
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      expect(container.querySelector('button[data-model-loading-trigger]')).not.toBeNull();
      await act(async () => {
        useChatStore.setState({
          sessions: [{ ...meta(), engine: 'claude', modelId: 'sonnet', status: 'idle' }],
          ui: { [SID]: { ...emptyUi(), models: { current: 'sonnet', available: ['sonnet', 'opus'] } } },
        });
      });
      expect(container.querySelector('button[data-model-loading-trigger]')).toBeNull();
      expect(container.textContent).toContain('Sonnet');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('DSH 异步目录加载（含空目录未拉取/强刷在途/已失败不加载）与仪表盘、子代理 footer 加载行均正确呈现', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'dsh', modelId: 'deepseek/chat', status: 'idle' }],
      ui: { [SID]: emptyUi() },
      dshCatalog: null,
      dshCatalogLoading: true,
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      const trigger = container.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      // dashboard 视图 footer 加载行
      const dashFooter = document.querySelector<HTMLElement>('[data-model-loading]');
      expect(dashFooter?.className).toContain('px-3 py-2 text-[11px]');

      // 进入 models 视图：加载行可见且不与 ocNoMatch 并存
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
      await act(async () => {
        mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(document.querySelector('[data-model-loading]')).not.toBeNull();
      expect(document.querySelector('[data-model-option]')?.hasAttribute('disabled')).toBe(false);
      expect(document.body.textContent).not.toContain('无匹配模型');

      // 已有目录但强制刷新在途：仍展示非阻断加载行
      await act(async () => {
        useChatStore.setState({
          dshCatalog: {
            models: [{ slug: 'deepseek/chat', provider: 'deepseek', model: 'chat', displayName: 'DeepSeek Chat' }],
            presets: [{ id: 'standard' }],
          } as never,
          dshCatalogLoading: true,
        });
      });
      expect(document.querySelector('[data-model-loading]')).not.toBeNull();
      expect(document.querySelector('[data-model-option]')?.hasAttribute('disabled')).toBe(false);
      expect(document.body.textContent).toContain('DeepSeek Chat');

      // 完成后加载行消失
      await act(async () => {
        useChatStore.setState({ dshCatalogLoading: false });
      });
      expect(document.querySelector('[data-model-loading]')).toBeNull();

      // 失败兜底结算（非 null + error）且未在加载：不永久转圈
      await act(async () => {
        useChatStore.setState({
          dshCatalog: { models: [], presets: [{ id: 'standard' }, { id: 'minimal' }], error: 'boom' } as never,
          dshCatalogLoading: false,
        });
      });
      expect(document.querySelector('[data-model-loading]')).toBeNull();

      // 尚未拉取（dshCatalog === null 且未设 loading）：treatUnloadedAsLoading=true 下仍呈加载态
      await act(async () => {
        useChatStore.setState({ dshCatalog: null, dshCatalogLoading: false });
      });
      expect(document.querySelector('[data-model-loading]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('子代理视图在加载中时同样渲染 footer 变体加载行', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', modelId: 'gpt-5', status: 'starting' }],
      ui: { [SID]: emptyUi() },
      codexCatalog: [{ slug: 'gpt-5', displayName: 'GPT-5' }] as never,
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      await act(async () => {
        container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const subagentRow = Array.from(document.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('子代理模型'),
      )!;
      await act(async () => {
        subagentRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const footer = document.querySelector<HTMLElement>('[data-model-loading]');
      expect(footer).not.toBeNull();
      expect(footer?.className).toContain('px-3 py-2 text-[11px]');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('DSH 在 starting 且已有静态目录/未到 models.update 时展示非阻断加载行', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'dsh', modelId: '', status: 'starting' }],
      ui: { [SID]: emptyUi() },
      dshCatalog: {
        models: [
          { slug: 'deepseek/chat', provider: 'deepseek', model: 'chat', displayName: 'DeepSeek Chat' },
          { slug: 'deepseek/reasoner', provider: 'deepseek', model: 'reasoner', displayName: 'DeepSeek Reasoner' },
        ],
        presets: [{ id: 'standard' }],
      } as never,
      dshCatalogLoading: false,
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      const trigger = container.querySelector('button')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
      await act(async () => {
        mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(document.querySelector('[data-model-loading]')).not.toBeNull();
      expect(document.querySelectorAll('[data-model-option]')).toHaveLength(2);
      expect(
        Array.from(document.querySelectorAll('[data-model-option]')).every((el) => !el.hasAttribute('disabled')),
      ).toBe(true);

      await act(async () => {
        useChatStore.setState({
          sessions: [{ ...meta(), engine: 'dsh', modelId: 'deepseek/chat', status: 'idle' }],
          ui: {
            [SID]: {
              ...emptyUi(),
              models: { current: 'deepseek/chat', available: ['deepseek/chat', 'deepseek/reasoner'] },
            },
          },
        });
      });
      expect(document.querySelector('[data-model-loading]')).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('OMP 与 OpenCode 在 idle/closed/error 且目录已落盘但运行时候选为空时不永久转圈', async () => {
    for (const status of ['idle', 'closed', 'error'] as const) {
      for (const engine of ['omp', 'opencode'] as const) {
        useChatStore.setState({
          sessions: [{ ...meta(), engine, modelId: 'p/a', status }],
          ui: { [SID]: emptyUi() },
          ompCatalog: engine === 'omp' ? ({ models: [{ slug: 'p/a', provider: 'p', modelID: 'a' }] } as never) : null,
          ompCatalogLoading: false,
          opencodeCatalog: engine === 'opencode' ? ({ models: [{ slug: 'p/a', providerID: 'p', modelID: 'a' }], defaults: {} } as never) : null,
          opencodeCatalogLoading: false,
        });
        const { container, root } = mountPicker();
        try {
          await act(async () => {
            root.render(<ModelPicker sessionId={SID} />);
          });
          const trigger = container.querySelector('button')!;
          await act(async () => {
            trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          });
          const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
          await act(async () => {
            mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          });
          expect(document.querySelector('[data-model-loading]'), `${engine}/${status} 已结算不应恒亮`).toBeNull();
        } finally {
          act(() => root.unmount());
          container.remove();
          document.body.innerHTML = '';
        }
      }
    }
  });

  it('Codex 切换至加载中的空 Provider 时使用统一 ModelLoadingRow 且不重复展示 switcher 转圈或空文案', async () => {
    setEngineConfigsSnapshot({
      codex: {
        installed: true,
        home: '',
        configPath: '',
        exists: true,
        activeProvider: 'openai',
        authMode: 'apiKey',
        requiresOpenaiAuth: false,
        providers: [
          { id: 'pending-p', name: 'PendingP', baseUrl: 'https://pending.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
        catalogModels: [{ slug: 'gpt-5', displayName: 'GPT-5' }],
      },
      kimi: { providers: [] },
      claude: {},
    } as never);
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', modelId: 'gpt-5', status: 'idle' }],
      ui: { [SID]: emptyUi() },
      codexCatalog: [{ slug: 'gpt-5', displayName: 'GPT-5' }] as never,
      codexProviderCatalogs: {},
      codexProviderCatalogLoading: { 'pending-p': true },
      loadCodexProviderCatalog: vi.fn(async () => null),
      maybeRefreshEngineConfigs: vi.fn(async () => undefined),
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      await act(async () => {
        container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
      await act(async () => {
        mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        document.querySelector('[data-codex-provider-tab="pending-p"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const rows = document.querySelectorAll('[data-model-loading]');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.textContent).toContain('正在获取该 Provider 模型列表…');
      expect(document.querySelector('[data-codex-provider-switcher] .brand-sparkle')).toBeNull();
      expect(document.body.textContent).not.toContain('无匹配模型');
      // 空目录加载中仍允许输入并使用自定义模型 ID
      const input = document.querySelector<HTMLInputElement>('input[type="text"]');
      expect(input).toBeTruthy();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(input!, 'my-custom-pending');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(document.body.textContent).toContain('使用模型：my-custom-pending');
      expect(document.querySelectorAll('[data-model-loading]')).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('Codex 切换至 authUnknown Provider 时点击模型会真实调用 switchSessionProvider（与移动端对齐）', async () => {
    const switchSessionProvider = vi.fn(async () => true);
    setEngineConfigsSnapshot({
      codex: {
        installed: true,
        home: '',
        configPath: '',
        exists: true,
        activeProvider: 'openai',
        authMode: 'unknown',
        authProbeState: 'unknown',
        requiresOpenaiAuth: true,
        providers: [
          { id: 'custom-p', name: 'CustomP', baseUrl: 'https://custom.example/v1', wireApi: 'responses', hasKey: true, ready: true },
        ],
        catalogModels: [{ slug: 'c-model-1', displayName: 'C Model 1' }],
      },
      kimi: { providers: [] },
      claude: {},
    } as never);
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'codex', modelId: 'c-model-1', codexProviderId: 'custom-p', status: 'idle' } as never],
      ui: { [SID]: emptyUi() },
      codexCatalog: [{ slug: 'c-model-1', displayName: 'C Model 1' }] as never,
      codexProviderCatalogs: {
        openai: {
          providerId: 'openai',
          providerLabel: 'OpenAI',
          ready: true,
          source: 'probe',
          models: [{ slug: 'gpt-5', displayName: 'GPT-5' }],
        },
      } as never,
      codexProviderCatalogLoading: {},
      loadCodexProviderCatalog: vi.fn(async () => null),
      switchSessionProvider: switchSessionProvider as never,
      maybeRefreshEngineConfigs: vi.fn(async () => undefined),
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      await act(async () => {
        container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const mainRow = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('✦'))!;
      await act(async () => {
        mainRow.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        document.querySelector('[data-codex-provider-tab="openai"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      const modelBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('GPT-5'));
      expect(modelBtn).toBeTruthy();
      await act(async () => {
        modelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(switchSessionProvider).toHaveBeenCalledWith({
        sessionId: SID,
        providerId: 'openai',
        modelId: 'gpt-5',
        confirmRebuild: true,
      });
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });

  it('自定义 ACP 回退 CLI 默认且目录为空时保留「CLI 默认」占位胶囊，目录补推后自动升级，内置引擎仍返回 null', async () => {
    useChatStore.setState({
      sessions: [{ ...meta(), engine: 'acp', customAcpEngineId: 'mcode', modelId: '', status: 'idle' }],
      ui: { [SID]: { ...emptyUi(), models: { current: '', available: [] } } },
    });
    const { container, root } = mountPicker();
    try {
      await act(async () => {
        root.render(<ModelPicker sessionId={SID} />);
      });
      const fallbackPill = container.querySelector('[data-model-cli-default-trigger]');
      expect(fallbackPill).not.toBeNull();
      expect(fallbackPill!.textContent).toContain('CLI 默认');

      // 后续 ACP 补推模型目录后，自动替换占位胶囊为真实模型名
      await act(async () => {
        useChatStore.setState({
          sessions: [{ ...meta(), engine: 'acp', customAcpEngineId: 'mcode', modelId: 'minimax/MiniMax-M4', status: 'idle' }],
          ui: {
            [SID]: {
              ...emptyUi(),
              models: {
                current: 'minimax/MiniMax-M4',
                available: ['minimax/MiniMax-M4'],
                labels: { 'minimax/MiniMax-M4': 'M4' },
              },
            },
          },
        });
      });
      expect(container.querySelector('[data-model-cli-default-trigger]')).toBeNull();
      expect(container.textContent).toContain('M4');

      // 内置引擎（claude）空目录非加载态仍保持 return null
      await act(async () => {
        useChatStore.setState({
          sessions: [{ ...meta(), engine: 'claude', modelId: '', status: 'idle' }],
          ui: { [SID]: { ...emptyUi(), models: { current: '', available: [] } } },
        });
      });
      expect(container.querySelector('[data-model-cli-default-trigger]')).toBeNull();
      expect(container.innerHTML).toBe('');
    } finally {
      act(() => root.unmount());
      container.remove();
    }
  });
});
