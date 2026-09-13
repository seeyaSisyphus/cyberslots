/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetInstallForTest, initInstallPrompt, installState, requestInstall, subscribeInstall } from './install';

function fireBeforeInstallPrompt(outcome: 'accepted' | 'dismissed' = 'accepted') {
  const prompt = vi.fn(async () => {});
  const event = new Event('beforeinstallprompt');
  Object.assign(event, { prompt, userChoice: Promise.resolve({ outcome, platform: 'web' }) });
  window.dispatchEvent(event);
  return { prompt };
}

describe('install.ts 安装入口状态机', () => {
  beforeEach(() => {
    __resetInstallForTest();
    initInstallPrompt();
  });

  it('未收到 beforeinstallprompt 且非独立窗口时判定为 manual（给出手动引导而非死按钮）', () => {
    expect(installState()).toBe('manual');
  });

  it('收到 beforeinstallprompt 后转为 ready，并通知订阅者', () => {
    const seen: string[] = [];
    subscribeInstall(() => seen.push(installState()));
    fireBeforeInstallPrompt();
    expect(installState()).toBe('ready');
    expect(seen).toEqual(['ready']);
  });

  it('ready 态下 requestInstall 调用一次 prompt 并回传 accepted；事件对象一次性消费', async () => {
    const { prompt } = fireBeforeInstallPrompt('accepted');
    await expect(requestInstall()).resolves.toBe('accepted');
    expect(prompt).toHaveBeenCalledTimes(1);
    // 同一事件对象不再复用：再次点击直接判定不可用，交由手动引导
    await expect(requestInstall()).resolves.toBe('unavailable');
    expect(installState()).toBe('manual');
  });

  it('用户取消时回传 dismissed', async () => {
    fireBeforeInstallPrompt('dismissed');
    await expect(requestInstall()).resolves.toBe('dismissed');
  });

  it('未收到事件时 requestInstall 回传 unavailable（不抛错、不静默）', async () => {
    await expect(requestInstall()).resolves.toBe('unavailable');
  });

  it('appinstalled 事件后转为 installed', () => {
    fireBeforeInstallPrompt();
    window.dispatchEvent(new Event('appinstalled'));
    expect(installState()).toBe('installed');
  });

  it('已在独立窗口运行时直接判定 installed', () => {
    __resetInstallForTest();
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query === '(display-mode: standalone)',
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      initInstallPrompt();
      expect(installState()).toBe('installed');
    } finally {
      window.matchMedia = original;
    }
  });
});
