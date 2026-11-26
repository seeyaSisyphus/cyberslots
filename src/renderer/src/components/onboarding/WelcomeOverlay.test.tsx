// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, EngineConfigsSnapshot, EngineMap } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { setEngineConfigsSnapshot } from '../../store/engineConfigsSnapshot';
import WelcomeOverlay from './WelcomeOverlay';
import OnboardingTipBanner from './OnboardingTipBanner';

const roots: Root[] = [];

function makeSnap(overrides: Partial<EngineConfigsSnapshot> = {}): EngineConfigsSnapshot {
  return {
    kimi: { home: '/home/.kimi-code', configPath: '/home/.kimi-code/config.toml', exists: false, providers: [] },
    codex: { home: '/home/.codex', configPath: '/home/.codex/config.toml', exists: false, authMode: 'none', providers: [] },
    opencode: { installed: false },
    dsh: { installed: false },
    pi: { installed: false },
    omp: { installed: false },
    claude: { installed: false },
    antigravity: { installed: false },
    ...overrides,
  };
}

function makeAvailability(overrides: Partial<EngineMap<boolean>> = {}): EngineMap<boolean> {
  return {
    kimi: false,
    codex: false,
    opencode: false,
    omp: false,
    claude: false,
    dsh: false,
    pi: false,
    antigravity: false,
    ...overrides,
  };
}

async function mountWelcome(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<WelcomeOverlay />);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    platform: 'linux',
  };
  setEngineConfigsSnapshot(makeSnap());
  useChatStore.setState({
    onboardingOpen: true,
    sessions: [],
    engineAvailability: makeAvailability(),
    settings: {
      workspaces: [],
      engineOrder: ['codex', 'kimi', 'claude', 'opencode', 'omp', 'dsh', 'pi', 'antigravity'],
      language: 'zh',
      themeMode: 'system',
      onboardingCompleted: false,
    } as unknown as AppSettings,
    saveSettings: vi.fn().mockResolvedValue(undefined),
    refreshEngineConfigs: vi.fn().mockResolvedValue(makeSnap()),
    openSettings: vi.fn(),
    openNewSession: vi.fn(),
  });
});

describe('WelcomeOverlay 自适应首启引导', () => {
  it('Branch B（0 就绪引擎）：展示三态区分、展开后支持复制命令与深链跳设置，点击仍要继续在空会话时直达新建页', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const openSettings = vi.fn();
    const openNewSession = vi.fn();
    setEngineConfigsSnapshot(
      makeSnap({
        codex: {
          home: '/home/.codex',
          configPath: '/home/.codex/config.toml',
          exists: false,
          version: '0.48.0',
          authMode: 'none',
          providers: [],
        },
      }),
    );
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    useChatStore.setState({ saveSettings, openSettings, openNewSession });
    const container = await mountWelcome();

    const codexRow = container.querySelector('[data-testid="engine-row-codex"]');
    expect(codexRow?.textContent).toContain('需登录 / 配置');

    const claudeRow = container.querySelector('[data-testid="engine-row-claude"]');
    expect(claudeRow?.textContent).toContain('未检测到');

    const codexToggle = codexRow?.querySelector('button[aria-expanded]') as HTMLButtonElement | null;
    expect(codexToggle).toBeTruthy();
    await act(async () => {
      codexToggle!.click();
    });
    expect(codexRow!.textContent).toContain('codex login');

    const copyBtn = Array.from(codexRow!.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('复制'),
    );
    expect(copyBtn).toBeTruthy();
    await act(async () => {
      copyBtn!.click();
    });
    expect(writeText).toHaveBeenCalledWith('npm i -g @openai/codex');

    const settingsBtn = Array.from(codexRow!.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('去设置指定 CLI 路径'),
    );
    expect(settingsBtn).toBeTruthy();
    await act(async () => {
      settingsBtn!.click();
    });
    expect(openSettings).toHaveBeenCalledWith({ engine: 'codex' });
    expect(useChatStore.getState().onboardingOpen).toBe(false);
    expect(saveSettings).toHaveBeenCalledWith({ onboardingCompleted: true });

    // 重新挂载测试「仍要继续」按钮
    useChatStore.setState({ onboardingOpen: true });
    const container2 = await mountWelcome();
    const continueBtn = Array.from(container2.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('仍要继续'),
    );
    expect(continueBtn).toBeTruthy();
    await act(async () => {
      continueBtn!.click();
    });
    expect(openNewSession).toHaveBeenCalledWith();
  });

  it('Branch A（≥1 就绪引擎）：紧凑徽章居中展示、默认折叠未装引擎，主按钮「创建新对话」打开新建页', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const openNewSession = vi.fn();
    setEngineConfigsSnapshot(
      makeSnap({
        codex: {
          home: '/home/.codex',
          configPath: '/home/.codex/config.toml',
          exists: true,
          version: '0.48.0',
          authMode: 'chatgpt',
          providers: [],
        },
        claude: {
          installed: true,
          version: '2.1.0',
          loggedIn: false,
          authMethod: 'none',
        },
      }),
    );
    useChatStore.setState({
      engineAvailability: makeAvailability({ codex: true }),
      saveSettings,
      openNewSession,
    });

    const container = await mountWelcome();
    const readyStrip = container.querySelector('[data-testid="onboarding-ready-strip"]');
    expect(readyStrip?.textContent).toContain('Codex');
    expect(readyStrip?.className).toContain('items-center');
    // 已装 CLI 但未登录的引擎仍保留为可见提示行，未装引擎默认折叠。
    expect(container.querySelector('[data-testid="engine-row-claude"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="engine-row-kimi"]')).toBeNull();

    const toggleMissing = container.querySelector('[data-testid="onboarding-toggle-missing"]') as HTMLButtonElement;
    expect(toggleMissing).toBeTruthy();
    await act(async () => {
      toggleMissing.click();
    });
    expect(container.querySelector('[data-testid="engine-row-kimi"]')).not.toBeNull();

    const createChatBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('创建新对话'),
    );
    expect(createChatBtn).toBeTruthy();
    await act(async () => {
      createChatBtn!.click();
    });
    expect(useChatStore.getState().onboardingOpen).toBe(false);
    expect(saveSettings).toHaveBeenCalledWith({ onboardingCompleted: true });
    expect(openNewSession).toHaveBeenCalledWith();
  });

  it('语言与主题快捷栏位于 Logo 与标题下方且居中对齐，可即时切换设置', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ saveSettings });
    const container = await mountWelcome();

    const h1 = container.querySelector('h1')!;
    const bar = container.querySelector('[data-testid="onboarding-quick-prefs"]')!;
    expect(bar.className).toContain('justify-center');
    // 确保语言/主题条排在欢迎标题之后，而不是压在 Logo 上方。
    expect(h1.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const enBtn = Array.from(bar.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('English'));
    const darkBtn = Array.from(bar.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('深色'));
    expect(enBtn).toBeTruthy();
    expect(darkBtn).toBeTruthy();

    await act(async () => {
      enBtn!.click();
      darkBtn!.click();
    });
    expect(saveSettings).toHaveBeenCalledWith({ language: 'en' });
    expect(saveSettings).toHaveBeenCalledWith({ themeMode: 'dark' });
  });
});

describe('OnboardingTipBanner 按需微提示', () => {
  it('点击知道了后立即隐藏并持久化到 localStorage', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <OnboardingTipBanner
          storageKey="cyberslots:test-tip"
          text="Flow preview tip"
          testId="test-onboarding-tip"
        />,
      );
    });

    const banner = container.querySelector('[data-testid="test-onboarding-tip"]');
    expect(banner?.textContent).toContain('Flow preview tip');
    const dismissBtn = banner!.querySelector('button')!;
    await act(async () => {
      dismissBtn.click();
    });
    expect(container.querySelector('[data-testid="test-onboarding-tip"]')).toBeNull();
    expect(localStorage.getItem('cyberslots:test-tip')).toBe('true');
  });
});
