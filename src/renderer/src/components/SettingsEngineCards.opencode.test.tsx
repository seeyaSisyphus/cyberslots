/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { OpencodeCatalog, OpencodeConfigSnapshot, OpencodeIntegrationsSnapshot } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { confirmAction } from '../store/confirmStore';
import { OpencodeConfigCard } from './SettingsEngineCards';

vi.mock('../store/confirmStore', () => ({ confirmAction: vi.fn() }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root | null = null;
let openInSpy: ReturnType<typeof vi.fn>;
let loadCatalogSpy: ReturnType<typeof vi.fn>;
let loadIntegrationsSpy: ReturnType<typeof vi.fn>;

const originalLoadCatalog = useChatStore.getState().loadOpencodeCatalog;
const originalLoadIntegrations = useChatStore.getState().loadOpencodeIntegrations;

const SNAP: OpencodeConfigSnapshot = {
  installed: true,
  version: '2.2.6',
  cliPath: '/usr/local/bin/opencode',
  configPath: '/home/user/.config/opencode/opencode.json',
  configExists: true,
};

function findButton(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text)) as
    | HTMLButtonElement
    | undefined;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  openInSpy = vi.fn(async () => undefined);
  loadCatalogSpy = vi.fn(async () => undefined);
  loadIntegrationsSpy = vi.fn(async () => undefined);
  vi.mocked(confirmAction).mockReset().mockResolvedValue(true);
  (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
    openIn: openInSpy,
  };
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  container.remove();
  useChatStore.setState({
    opencodeCatalog: null,
    opencodeIntegrations: null,
    loadOpencodeCatalog: originalLoadCatalog,
    loadOpencodeIntegrations: originalLoadIntegrations,
  });
  vi.restoreAllMocks();
});

async function renderOpencodeCard(opts: {
  snap?: OpencodeConfigSnapshot;
  catalog: OpencodeCatalog | null;
  integrations?: OpencodeIntegrationsSnapshot | null;
}): Promise<string> {
  const state = useChatStore.getState();
  useChatStore.setState({
    ...state,
    settings: { ...(state.settings ?? {}), language: 'zh', opencodeHiddenModels: [] },
    opencodeCatalog: opts.catalog,
    opencodeIntegrations: opts.integrations ?? null,
    loadOpencodeCatalog: loadCatalogSpy,
    loadOpencodeIntegrations: loadIntegrationsSpy,
  } as never);
  root = createRoot(container);
  await act(async () => {
    root!.render(<OpencodeConfigCard snap={opts.snap ?? SNAP} />);
    await Promise.resolve();
  });
  return container.textContent ?? '';
}

describe('OpencodeConfigCard — OAuth 集成与重启重载', () => {
  it('展示已连接 OAuth 凭据、needs_auth 去认证按钮、credentialsStale 横幅及确认后重启服务并重载', async () => {
    const text = await renderOpencodeCard({
      catalog: {
        models: [
          { slug: 'opencode/zen', providerID: 'opencode', providerName: 'opencode', modelID: 'zen', costInput: 0, costOutput: 0 },
          { slug: 'openai/gpt-5.4', providerID: 'openai', providerName: 'ChatGPT', modelID: 'gpt-5.4' },
        ],
        defaults: { openai: 'gpt-5.4' },
        settled: false,
      },
      integrations: {
        credentialsStale: true,
        integrations: [
          {
            id: 'openai',
            name: 'ChatGPT',
            supportsOAuth: true,
            connections: [
              {
                type: 'credential',
                id: 'cred-1',
                label: 'alice@example.com',
                method: 'oauth',
                needsAuth: {
                  message: 'Session expired',
                  url: 'https://auth.example.com/reauth',
                },
              },
            ],
          },
        ],
      },
    });

    expect(text).toContain('ChatGPT');
    expect(text).toContain('OAuth');
    expect(text).toContain('alice@example.com');
    expect(text).toContain('需要重新认证');
    expect(text).toContain('Session expired');
    expect(text).toContain('部分 provider 仍在异步加载，完成后会自动更新');
    expect(text).toContain('检测到外部凭据变更，当前有运行中的 opencode 会话');
    expect(loadIntegrationsSpy).toHaveBeenCalledTimes(1);

    const reauthBtn = findButton('去认证');
    expect(reauthBtn).toBeDefined();
    await act(async () => {
      reauthBtn!.click();
    });
    expect(openInSpy).toHaveBeenCalledWith('browser', 'https://auth.example.com/reauth');

    const reloadBtn = findButton('重启服务并重载');
    expect(reloadBtn).toBeDefined();
    // 取消确认时不得调用 loadCatalog(true)
    vi.mocked(confirmAction).mockResolvedValueOnce(false);
    await act(async () => {
      reloadBtn!.click();
      await Promise.resolve();
    });
    expect(confirmAction).toHaveBeenCalledTimes(1);
    expect(loadCatalogSpy).not.toHaveBeenCalled();

    // 确认后才执行重启并重载（且不再由卡片冗余调二次 loadIntegrations）
    vi.mocked(confirmAction).mockResolvedValueOnce(true);
    await act(async () => {
      reloadBtn!.click();
      await Promise.resolve();
    });
    expect(loadCatalogSpy).toHaveBeenCalledWith(true);
    expect(loadIntegrationsSpy).toHaveBeenCalledTimes(1);
  });

  it('区分服务未启动、空集成、集成拉取失败与未安装四类状态', async () => {
    const stoppedText = await renderOpencodeCard({
      catalog: null,
      integrations: { integrations: [], serverStopped: true },
    });
    expect(stoppedText).toContain('opencode 服务尚未启动');

    act(() => {
      root!.unmount();
    });
    root = null;
    const emptyText = await renderOpencodeCard({
      catalog: null,
      integrations: { integrations: [] },
    });
    expect(emptyText).toContain('暂未检测到已连接凭据');

    act(() => {
      root!.unmount();
    });
    root = null;
    const errText = await renderOpencodeCard({
      catalog: null,
      integrations: { integrations: [], error: 'HTTP 503' },
    });
    expect(errText).toContain('连接状态读取失败：HTTP 503');

    act(() => {
      root!.unmount();
    });
    root = null;
    const notInstalled = await renderOpencodeCard({
      snap: { installed: false },
      catalog: null,
      integrations: null,
    });
    expect(notInstalled).toContain('未找到 opencode CLI');
  });

  it('catalog 报错态也提供「重启服务并重载」按钮并触发强制重载', async () => {
    const text = await renderOpencodeCard({
      catalog: {
        models: [],
        defaults: {},
        error: 'server exited',
      },
    });

    expect(text).toContain('server exited');
    const reloadBtn = findButton('重启服务并重载');
    expect(reloadBtn).toBeDefined();
    await act(async () => {
      reloadBtn!.click();
      await Promise.resolve();
    });
    expect(loadCatalogSpy).toHaveBeenCalledWith(true);
  });

  it('integrations 既含既有已连接凭据又带刷新 error 时，同时保留连接展示与错误提示', async () => {
    const text = await renderOpencodeCard({
      catalog: null,
      integrations: {
        integrations: [
          {
            id: 'openai',
            name: 'ChatGPT',
            supportsOAuth: true,
            connections: [{ type: 'credential', id: 'cred-1', label: 'a@example.com', method: 'oauth' }],
          },
        ],
        error: 'HTTP 502',
      },
    });

    expect(text).toContain('连接状态读取失败：HTTP 502');
    expect(text).toContain('a@example.com');
    expect(text).not.toContain('暂未检测到已连接凭据');
  });
});
