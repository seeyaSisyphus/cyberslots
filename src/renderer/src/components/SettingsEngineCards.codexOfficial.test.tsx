/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CodexConfigSnapshot } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { CodexConfigCard } from './SettingsEngineCards';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
    openIn: vi.fn(),
  };
  const state = useChatStore.getState();
  useChatStore.setState({
    ...state,
    settings: { ...(state.settings ?? {}), language: 'zh' },
  } as never);
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container.remove();
  vi.restoreAllMocks();
});

async function renderCodexCard(snap: CodexConfigSnapshot): Promise<string> {
  root = createRoot(container);
  await act(async () => {
    root!.render(<CodexConfigCard snap={snap} />);
    await Promise.resolve();
  });
  return container.textContent ?? '';
}

describe('CodexConfigCard — 官方订阅无 config.toml 展示', () => {
  it('CLI 已装且 ChatGPT 登录但无 config.toml 时正常展示可选提示、目录默认模型与登录态（绝不误报未找到配置）', async () => {
    const text = await renderCodexCard({
      home: '/home/user/.codex',
      configPath: '/home/user/.codex/config.toml',
      exists: false,
      version: '0.118.0',
      authMode: 'chatgpt',
      providers: [],
      catalogModels: [
        { slug: 'gpt-5.3-codex' },
        { slug: 'gpt-5.4', isDefault: true },
      ],
    });

    expect(text).not.toContain('未找到配置文件');
    expect(text).toContain('config.toml');
    expect(text).toContain('未创建（可选）');
    expect(text).toContain('gpt-5.4');
    expect(text).toContain('ChatGPT 登录');
    expect(text).toContain('openai（内置）');
  });

  it('免 OpenAI 鉴权的内置 provider（requiresOpenaiAuth=false，如 ollama）不误报未登录', async () => {
    const text = await renderCodexCard({
      home: '/home/user/.codex',
      configPath: '/home/user/.codex/config.toml',
      exists: true,
      version: '0.118.0',
      authMode: 'none',
      requiresOpenaiAuth: false,
      activeProvider: 'ollama',
      providers: [],
      catalogModels: [{ slug: 'llama3.3', isDefault: true }],
    });

    expect(text).not.toContain('未找到配置文件');
    expect(text).not.toContain('未登录');
    expect(text).toContain('ollama');
    expect(text).toContain('llama3.3');
  });

  it('激活已配密钥自定义 provider 且跳过探针（requiresOpenaiAuth 未回填）时不误报未登录', async () => {
    const text = await renderCodexCard({
      home: '/home/user/.codex',
      configPath: '/home/user/.codex/config.toml',
      exists: true,
      version: '0.118.0',
      authMode: 'none',
      activeProvider: 'proxy',
      providers: [
        { id: 'proxy', name: 'My Proxy', baseUrl: 'https://proxy.example/v1', wireApi: 'responses', envKey: 'PROXY_KEY', hasKey: true },
      ],
      catalogModels: [{ slug: 'gpt-5.4', isDefault: true }],
    });

    expect(text).not.toContain('未登录');
    expect(text).toContain('My Proxy');
    expect(text).toContain('已配密钥');
  });

  it('未安装 CLI、无 config.toml 且无登录态时仍诚实提示未找到配置文件', async () => {
    const text = await renderCodexCard({
      home: '/home/user/.codex',
      configPath: '/home/user/.codex/config.toml',
      exists: false,
      authMode: 'none',
      providers: [],
    });

    expect(text).toContain('未找到配置文件');
  });
});
