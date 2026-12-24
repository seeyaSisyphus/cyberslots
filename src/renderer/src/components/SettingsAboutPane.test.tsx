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

import type { AppUpdateState } from '@shared/appUpdate';
import { formatBuildTime } from '@shared/dates';
import { ENGINE_IDS } from '@shared/engines';
import { ENGINE_LABELS } from '@shared/types';
import { setI18nLang } from '../i18nLang';
import { useAppUpdateStore } from '../store/appUpdateStore';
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
    shellView: { kind: 'settings' },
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
  useAppUpdateStore.setState({ state: null, dialogOpen: false });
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
    expect(useChatStore.getState().shellView).toBeNull();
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

function makeUpdateState(over: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    status: 'idle',
    currentVersion: '1.0.2',
    release: null,
    degraded: false,
    cardVisible: false,
    autoCheck: true,
    lastCheckedAt: null,
    manual: false,
    error: null,
    skippedVersion: null,
    snoozedUntil: null,
    host: { platform: 'linux', arch: 'x64', translated: false },
    ...over,
  };
}

describe('SettingsAboutPane \u2014 \u5e94\u7528\u66f4\u65b0\u533a\u5757', () => {
  let api: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    api = {
      appInfoGet: vi.fn(async () => ({ version: '1.0.2', electron: '44.5.1', chrome: '152', node: '24', platform: 'linux', arch: 'x64' })),
      appUpdateCheck: vi.fn(async () => makeUpdateState({ status: 'upToDate', lastCheckedAt: Date.now() })),
      appUpdateSkip: vi.fn(async () => makeUpdateState()),
      appUpdateSetAutoCheck: vi.fn(async () => makeUpdateState({ autoCheck: false })),
    };
    window.cyberslots = api as unknown as typeof window.cyberslots;
  });

  it('\u672a\u68c0\u67e5\u65f6\u5982\u5b9e\u663e\u793a\u300c\u5c1a\u672a\u68c0\u67e5\u300d\uff1b\u70b9\u300c\u68c0\u67e5\u66f4\u65b0\u300d\u8c03 appUpdateCheck', async () => {
    renderAbout();
    await flushEffects();
    expect(container.querySelector('[data-about-update-status]')?.textContent).toContain('\u5c1a\u672a\u68c0\u67e5');
    const btn = container.querySelector('[data-about-check-update]') as HTMLButtonElement;
    expect(btn.textContent).toContain('\u68c0\u67e5\u66f4\u65b0');
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(api.appUpdateCheck).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-about-update-status]')?.textContent).toContain('\u5df2\u662f\u6700\u65b0\u7248\u672c');
  });

  it('检查中：按钮禁用并显示「检查中」，且整条仅一个 loading 动效、不残留旧错误', async () => {
    useAppUpdateStore.setState({ state: makeUpdateState({ status: 'checking', manual: true }) });
    renderAbout();
    await flushEffects();
    const strip = container.querySelector('[data-about-update-strip]')!;
    const btn = strip.querySelector('[data-about-check-update]') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toContain('检查中');
    expect(strip.querySelectorAll('.brand-sparkle')).toHaveLength(3);
    expect(strip.querySelector('[data-about-update-status]')?.textContent).toBe('');
  });

  it('有新版：状态胶囊与「查看更新」「检查更新」同处顶部更新条，「查看更新」打开详情弹窗', async () => {
    useAppUpdateStore.setState({
      state: makeUpdateState({
        status: 'available',
        lastCheckedAt: Date.now(),
        release: { version: '1.0.3', tag: 'v1.0.3', htmlUrl: 'https://github.com/a/b/releases/tag/v1.0.3', publishedAt: null, body: '', assets: [] },
      }),
    });
    renderAbout();
    await flushEffects();
    const strip = container.querySelector('[data-about-update-strip]')!;
    expect(strip.querySelector('[data-about-update-status]')?.textContent).toContain('发现新版本 v1.0.3');
    expect(strip.querySelector('[data-about-check-update]')).not.toBeNull();
    act(() => {
      (strip.querySelector('[data-about-view-update]') as HTMLButtonElement).click();
    });
    expect(useAppUpdateStore.getState().dialogOpen).toBe(true);
    expect(strip.querySelector('[data-about-unskip]')).toBeNull();
  });

  it('更新状态、操作按钮与自动检查开关均收归顶部更新条，底部版本信息分组不再重复展示', async () => {
    useAppUpdateStore.setState({
      state: makeUpdateState({
        status: 'upToDate',
        lastCheckedAt: Date.now(),
      }),
    });
    renderAbout();
    await flushEffects();
    const strip = container.querySelector('[data-about-update-strip]')!;
    const bottomGroup = container.querySelector('[data-settings-group]')!;
    expect(strip.querySelector('[data-about-check-update]')).not.toBeNull();
    expect(strip.querySelector('[data-about-update-status]')?.textContent).toContain('已是最新版本');
    expect(strip.querySelector('button[aria-label="自动检查更新"]')).not.toBeNull();
    expect(bottomGroup.querySelector('[data-about-update-status]')).toBeNull();
    expect(bottomGroup.querySelector('[data-about-check-update]')).toBeNull();
    expect(bottomGroup.querySelector('button[aria-label="自动检查更新"]')).toBeNull();
    expect(bottomGroup.textContent).not.toContain('应用更新');
    expect(bottomGroup.textContent).toContain('版本');
  });

  it('已跳过版本：同条显示「已跳过」、「恢复提醒」与「检查更新」', async () => {
    useAppUpdateStore.setState({
      state: makeUpdateState({
        status: 'upToDate',
        lastCheckedAt: Date.now(),
        skippedVersion: '1.0.3',
        release: { version: '1.0.3', tag: 'v1.0.3', htmlUrl: 'https://github.com/a/b/releases/tag/v1.0.3', publishedAt: null, body: '', assets: [] },
      }),
    });
    renderAbout();
    await flushEffects();
    const strip = container.querySelector('[data-about-update-strip]')!;
    expect(strip.querySelector('[data-about-update-status]')?.textContent).toContain('已跳过 v1.0.3');
    expect(strip.querySelector('[data-about-view-update]')).toBeNull();
    expect(strip.querySelector('[data-about-check-update]')).not.toBeNull();
    await act(async () => {
      (strip.querySelector('[data-about-unskip]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(api.appUpdateSkip).toHaveBeenCalledWith(null);
  });

  it('检查中：携带历史检查时间且曾出错时，仅展示单个 loading 与上次检查时间，不泄露旧错误', async () => {
    useAppUpdateStore.setState({
      state: makeUpdateState({ status: 'checking', manual: true, error: 'offline', lastCheckedAt: Date.now() }),
    });
    renderAbout();
    await flushEffects();
    const strip = container.querySelector('[data-about-update-strip]')!;
    expect(strip.querySelectorAll('.brand-sparkle')).toHaveLength(3);
    const status = strip.querySelector('[data-about-update-status]')?.textContent ?? '';
    expect(status).toContain('上次检查');
    expect(status).not.toContain('网络不可用');
  });

  it('\u624b\u52a8\u68c0\u67e5\u5931\u8d25\uff1a\u663e\u793a\u539f\u56e0\u5e76\u53ef\u91cd\u8bd5\uff08\u4e0d\u4f2a\u9020\u6210\u529f\uff09', async () => {
    useAppUpdateStore.setState({ state: makeUpdateState({ status: 'error', manual: true, error: 'rateLimited' }) });
    renderAbout();
    await flushEffects();
    const status = container.querySelector('[data-about-update-status]')?.textContent ?? '';
    expect(status).toContain('\u68c0\u67e5\u66f4\u65b0\u5931\u8d25');
    expect(status).toContain('GitHub \u63a5\u53e3\u9650\u6d41');
    expect(status).not.toContain('\u5df2\u662f\u6700\u65b0');
    await act(async () => {
      (container.querySelector('[data-about-retry]') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(api.appUpdateCheck).toHaveBeenCalledTimes(1);
  });

  it('\u5df2\u6709\u65b0\u7248\u65f6\u624b\u52a8\u68c0\u67e5\u5931\u8d25\uff1a\u65b0\u7248\u4e0e\u5931\u8d25\u539f\u56e0\u540c\u65f6\u663e\u793a\uff0c\u5e76\u4fdd\u7559\u91cd\u8bd5\u5165\u53e3', async () => {
    useAppUpdateStore.setState({
      state: makeUpdateState({
        status: 'available',
        manual: true,
        error: 'offline',
        lastCheckedAt: Date.now(),
        release: { version: '1.0.3', tag: 'v1.0.3', htmlUrl: 'https://github.com/a/b/releases/tag/v1.0.3', publishedAt: null, body: '', assets: [] },
      }),
    });
    renderAbout();
    await flushEffects();
    const status = container.querySelector('[data-about-update-status]')?.textContent ?? '';
    expect(status).toContain('\u53d1\u73b0\u65b0\u7248\u672c v1.0.3');
    expect(status).toContain('\u68c0\u67e5\u66f4\u65b0\u5931\u8d25');
    expect(status).toContain('\u7f51\u7edc\u4e0d\u53ef\u7528');
    expect(container.querySelector('[data-about-view-update]')).not.toBeNull();
    expect(container.querySelector('[data-about-retry]')).not.toBeNull();
  });

  it('\u5347\u7ea7\u5230\u5df2\u8df3\u8fc7\u7684\u7248\u672c\u540e\uff1a\u4e0d\u518d\u6b8b\u7559\u300c\u5df2\u8df3\u8fc7\u300d\u4e0e\u6062\u590d\u63d0\u9192', async () => {
    useAppUpdateStore.setState({
      state: makeUpdateState({
        status: 'upToDate',
        currentVersion: '1.0.3',
        lastCheckedAt: Date.now(),
        skippedVersion: '1.0.3',
        release: { version: '1.0.3', tag: 'v1.0.3', htmlUrl: 'https://github.com/a/b/releases/tag/v1.0.3', publishedAt: null, body: '', assets: [] },
      }),
    });
    renderAbout();
    await flushEffects();
    const status = container.querySelector('[data-about-update-status]')?.textContent ?? '';
    expect(status).not.toContain('\u5df2\u8df3\u8fc7');
    expect(status).toContain('\u5df2\u662f\u6700\u65b0\u7248\u672c');
    expect(container.querySelector('[data-about-unskip]')).toBeNull();
  });

  it('\u81ea\u52a8\u68c0\u67e5\u5f00\u5173\uff1a\u5207\u6362\u8c03 appUpdateSetAutoCheck', async () => {
    renderAbout();
    await flushEffects();
    const toggle = Array.from(container.querySelectorAll('button[aria-label="\u81ea\u52a8\u68c0\u67e5\u66f4\u65b0"]'))[0] as HTMLButtonElement;
    expect(toggle).toBeDefined();
    await act(async () => {
      toggle.click();
      await Promise.resolve();
    });
    expect(api.appUpdateSetAutoCheck).toHaveBeenCalledWith(false);
  });
});
