/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { KimiConfigProvider, KimiConfigSnapshot } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { KimiConfigCard } from './SettingsEngineCards';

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

function snap(over: Partial<KimiConfigSnapshot> = {}): KimiConfigSnapshot {
  return {
    home: '/home/user/.kimi-code',
    configPath: '/home/user/.kimi-code/config.toml',
    exists: true,
    providers: [],
    ...over,
  };
}

function provider(over: Partial<KimiConfigProvider> = {}): KimiConfigProvider {
  return {
    id: 'managed:kimi-code',
    type: 'kimi',
    baseUrl: 'https://api.example.test',
    hasKey: false,
    models: [],
    ...over,
  };
}

async function renderKimiCard(s: KimiConfigSnapshot): Promise<string> {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  root = createRoot(container);
  await act(async () => {
    root!.render(<KimiConfigCard snap={s} />);
    await Promise.resolve();
  });
  return container.textContent ?? '';
}

describe('KimiConfigCard — 认证徽章与首启引导同一谓词', () => {
  it('OAuth 与云厂商环境凭据显示「已认证」，api_key_env 与子表键显示「已配密钥」——都不再标「缺密钥」', async () => {
    const authShapes: Array<[Partial<KimiConfigProvider>, string]> = [
      [{ hasOAuth: true }, '已认证'],
      [{ hasAmbientAuth: true }, '已认证'],
      [{ hasEnvKey: true }, '已配密钥'],
      [{ hasEnvTableKey: true }, '已配密钥'],
    ];
    for (const [auth, label] of authShapes) {
      const text = await renderKimiCard(snap({ providers: [provider(auth)] }));
      expect(text, JSON.stringify(auth)).toContain(label);
      expect(text, JSON.stringify(auth)).not.toContain('缺密钥');
    }
  });

  it('内联 key 仍显示「已配密钥」；无凭据「缺密钥」；冲突「配置冲突」', async () => {
    expect(await renderKimiCard(snap({ providers: [provider({ hasKey: true })] }))).toContain('已配密钥');
    expect(await renderKimiCard(snap({ providers: [provider()] }))).toContain('缺密钥');

    const conflict = await renderKimiCard(snap({ providers: [provider({ hasKey: true, hasOAuth: true, conflict: true })] }));
    expect(conflict).toContain('配置冲突');
    expect(conflict).not.toContain('已配密钥');
  });

  it('模型级凭据给出快照级说明；无 config.toml 时如实显示「未找到配置文件」', async () => {
    expect(await renderKimiCard(snap({ hasModelAuth: true }))).toContain('模型自带凭据');
    expect(await renderKimiCard(snap({ exists: false }))).toContain('未找到配置文件');
  });
});
