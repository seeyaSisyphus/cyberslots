// @vitest-environment jsdom
/**
 * SettingsAboutPane 单测：
 *   1) 动态版本号：优先读取 appInfoGet IPC 的版本并回退到编译期 __APP_VERSION__（非硬编码 v0.1.0）；
 *   2) 全部已接入引擎由共享注册表驱动展示，不遗漏任意 EngineId；
 *   3) 构建时间经 @shared/dates#formatBuildTime 按本地时区格式化；
 *   4) 复制版本信息与重看新手引导（force 刷新引擎配置 + 打开欢迎层 + 关闭设置页）；
 *   5) 英文界面下整页不含中文字符，中文界面正常展示核心能力、开源协议与仓库链接。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { formatBuildTime } from '@shared/dates';
import { ENGINE_IDS } from '@shared/engines';
import { ENGINE_LABELS } from '@shared/types';
import { setI18nLang } from '../i18nLang';
import { useChatStore } from '../store/chatStore';
import { AboutPane } from './SettingsAboutPane';

let container: HTMLDivElement;
let root: Root;

async function flushEffects(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderAbout(): void {
  act(() => {
    root.render(<AboutPane />);
  });
}

beforeEach(() => {
  setI18nLang('zh');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: { engineOrder: [...ENGINE_IDS] } as never,
    settingsOpen: true,
    onboardingOpen: false,
    engineAvailability: {
      codex: true,
      kimi: true,
      opencode: false,
      omp: false,
      claude: true,
      dsh: false,
      pi: false,
      antigravity: true,
    },
    refreshEngineConfigs: vi.fn(async () => undefined) as never,
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  setI18nLang('zh');
  vi.restoreAllMocks();
});

describe('SettingsAboutPane — 「关于」页', () => {
  it('动态读取 appInfoGet 版本号、运行时环境、本地构建时间与全部已注册引擎', async () => {
    window.cyberslots = {
      appInfoGet: vi.fn(async () => ({
        version: '1.2.3-rc1',
        electron: '44.5.1',
        chrome: '152.0.7977.130',
        node: '24.14.0',
        platform: 'linux',
        arch: 'x64',
      })),
    } as unknown as typeof window.cyberslots;

    renderAbout();
    await flushEffects();

    expect(container.querySelector('[data-testid="about-version-badge"]')?.textContent).toBe('v1.2.3-rc1');
    const text = container.textContent ?? '';
    expect(text).toContain('Electron 44.5.1 · Chromium 152.0.7977.130 · Node 24.14.0');
    expect(text).toContain('Linux (x64)');
    expect(text).toContain(formatBuildTime((globalThis as { __BUILD_AT__?: string }).__BUILD_AT__ ?? ''));
    expect(text).toContain(`已接入引擎（${ENGINE_IDS.length}）`);
    for (const id of ENGINE_IDS) {
      const card = container.querySelector(`[data-about-engine="${id}"]`);
      expect(card, `缺少引擎卡片 ${id}`).not.toBeNull();
      expect(card?.textContent).toContain(ENGINE_LABELS[id]);
    }
    expect(text).toContain('MIT');
    expect(text).toContain('seeyaSisyphus');
    const repoLink = container.querySelector('a[href="https://github.com/seeyaSisyphus/cyberslots"]');
    expect(repoLink).not.toBeNull();
  });

  it('appInfoGet 不可用时回退到编译期 __APP_VERSION__', async () => {
    window.cyberslots = {} as unknown as typeof window.cyberslots;
    const prevVersion = (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__;
    (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = '0.9.8';
    try {
      renderAbout();
      await flushEffects();
      expect(container.querySelector('[data-testid="about-version-badge"]')?.textContent).toBe('v0.9.8');
    } finally {
      (globalThis as { __APP_VERSION__?: string }).__APP_VERSION__ = prevVersion;
    }
  });

  it('点击「重看新手引导」强刷引擎探测并切开欢迎层', async () => {
    window.cyberslots = {
      appInfoGet: vi.fn(async () => ({
        version: '0.1.0',
        electron: '44.5.1',
        chrome: '152.0.0.0',
        node: '24.0.0',
        platform: 'win32',
        arch: 'x64',
      })),
    } as unknown as typeof window.cyberslots;

    renderAbout();
    await flushEffects();

    const replayBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('重看新手引导'),
    );
    expect(replayBtn).toBeDefined();
    act(() => replayBtn!.click());

    expect(useChatStore.getState().refreshEngineConfigs).toHaveBeenCalledWith(true);
    expect(useChatStore.getState().settingsOpen).toBe(false);
    expect(useChatStore.getState().onboardingOpen).toBe(true);
  });

  it('点击「复制版本信息」写入剪贴板并切换已复制反馈', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    window.cyberslots = {
      appInfoGet: vi.fn(async () => ({
        version: '0.1.0',
        electron: '44.5.1',
        chrome: '152.0.0.0',
        node: '24.0.0',
        platform: 'win32',
        arch: 'x64',
      })),
    } as unknown as typeof window.cyberslots;

    renderAbout();
    await flushEffects();

    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('复制版本信息'),
    );
    expect(copyBtn).toBeDefined();
    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedText = (writeText.mock.calls as unknown as [[string]])[0][0];
    expect(copiedText).toContain('CyberSlots v0.1.0');
    expect(copiedText).toContain(`Engines (${ENGINE_IDS.length}):`);
    expect(copyBtn!.textContent).toContain('已复制');
  });

  it('英文界面渲染纯净无中文', async () => {
    setI18nLang('en');
    window.cyberslots = {
      appInfoGet: vi.fn(async () => ({
        version: '0.1.0',
        electron: '44.5.1',
        chrome: '152.0.0.0',
        node: '24.0.0',
        platform: 'darwin',
        arch: 'arm64',
      })),
    } as unknown as typeof window.cyberslots;

    renderAbout();
    await flushEffects();

    const text = container.textContent ?? '';
    expect(text).toContain('CyberSlots');
    expect(text).toContain(`Supported Engines (${ENGINE_IDS.length})`);
    expect(text).toContain('macOS (arm64)');
    expect(text).not.toMatch(/[\u4e00-\u9fff]/);
  });
});
