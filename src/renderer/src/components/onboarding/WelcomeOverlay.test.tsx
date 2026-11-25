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
  it('Branch B（0 就绪引擎）：展示三态区分、展开后支持复制命令与深链跳设置，点击继续幂等落完成标记', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    const openSettings = vi.fn();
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

    useChatStore.setState({ saveSettings, openSettings });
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
  });

  it('Branch A（≥1 就绪引擎）：紧凑徽章展示就绪引擎、默认折叠未装引擎，并直达选择项目目录', async () => {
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
    expect(container.querySelector('[data-testid="onboarding-ready-strip"]')?.textContent).toContain('Codex');
    // 已装 CLI 但未登录的引擎仍保留为可见提示行，未装引擎默认折叠。
    expect(container.querySelector('[data-testid="engine-row-claude"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="engine-row-kimi"]')).toBeNull();

    const toggleMissing = container.querySelector('[data-testid="onboarding-toggle-missing"]') as HTMLButtonElement;
    expect(toggleMissing).toBeTruthy();
    await act(async () => {
      toggleMissing.click();
    });
    expect(container.querySelector('[data-testid="engine-row-kimi"]')).not.toBeNull();

    const pickBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('选择项目目录开始'),
    );
    expect(pickBtn).toBeTruthy();
    await act(async () => {
      pickBtn!.click();
    });
    expect(useChatStore.getState().onboardingOpen).toBe(false);
    expect(saveSettings).toHaveBeenCalledWith({ onboardingCompleted: true });
    expect(openNewSession).toHaveBeenCalledWith({ pickFolder: true });
  });

  it('顶部快速偏好栏可直接切换语言与主题', async () => {
    const saveSettings = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ saveSettings });
    const container = await mountWelcome();

    const bar = container.querySelector('[data-testid="onboarding-quick-prefs"]')!;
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
