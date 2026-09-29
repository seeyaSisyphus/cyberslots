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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore, type SessionUiState } from '../store/chatStore';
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
