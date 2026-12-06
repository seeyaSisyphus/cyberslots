// @vitest-environment jsdom
/**
 * AppUpdateBanner 单测：公告卡的上屏条件（cardVisible / 启动蒙层 / 详情弹窗 / 顶部槽位仲裁）、
 * 四个决策按钮各自的 IPC、30 秒自动收起与悬停暂停、dock 让位、离场动画期间内容不闪空。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppUpdateState } from '@shared/appUpdate';
import { setI18nLang } from '../i18nLang';
import { useAppUpdateStore } from '../store/appUpdateStore';
import { showToast, useToastStore } from '../store/toastStore';
import { useTopOverlayStore } from '../store/topOverlayStore';
import AppUpdateBanner from './AppUpdateBanner';
import Toast from './Toast';

const APPIMAGE = 'CyberSlots-1.0.3-linux-x86_64.AppImage';
const WIN_EXE = 'CyberSlots-1.0.3-win-x64-setup.exe';

function makeState(over: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    status: 'available',
    currentVersion: '1.0.2',
    release: {
      version: '1.0.3',
      tag: 'v1.0.3',
      htmlUrl: 'https://github.com/seeyaSisyphus/cyberslots/releases/tag/v1.0.3',
      publishedAt: null,
      body: '## Features\n\n- **engine** 新增 <https://example.com/a>\n\n<div align="center">\n\n[![dl](https://img.shields.io/x)](https://github.com/x)\n\n</div>',
      assets: [
        {
          name: APPIMAGE,
          url: `https://github.com/seeyaSisyphus/cyberslots/releases/download/v1.0.3/${APPIMAGE}`,
          size: 135_038_608,
          digest: null,
        },
        {
          name: WIN_EXE,
          url: `https://github.com/seeyaSisyphus/cyberslots/releases/download/v1.0.3/${WIN_EXE}`,
          size: 149_715_372,
          digest: null,
        },
      ],
    },
    degraded: false,
    cardVisible: true,
    autoCheck: true,
    lastCheckedAt: Date.now(),
    manual: false,
    error: null,
    skippedVersion: null,
    snoozedUntil: null,
    host: { platform: 'linux', arch: 'x64', translated: false },
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
let api: {
  appUpdateOpenDownload: ReturnType<typeof vi.fn>;
  appUpdateOpenRelease: ReturnType<typeof vi.fn>;
  appUpdateSnooze: ReturnType<typeof vi.fn>;
  appUpdateHideCard: ReturnType<typeof vi.fn>;
  appUpdateSkip: ReturnType<typeof vi.fn>;
};

function setState(over: Partial<AppUpdateState> = {}): void {
  act(() => {
    useAppUpdateStore.setState({ state: makeState(over), dialogOpen: false });
  });
}

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui);
  });
}

async function click(el: Element | null): Promise<void> {
  expect(el, '目标按钮不存在').not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  setI18nLang('zh');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  api = {
    appUpdateOpenDownload: vi.fn(async () => true),
    appUpdateOpenRelease: vi.fn(async () => true),
    appUpdateSnooze: vi.fn(async () => makeState({ cardVisible: false, snoozedUntil: Date.now() + 86_400_000 })),
    appUpdateHideCard: vi.fn(async () => makeState({ cardVisible: false })),
    appUpdateSkip: vi.fn(async () => makeState({ status: 'upToDate', cardVisible: false, skippedVersion: '1.0.3' })),
  };
  window.cyberslots = api as unknown as typeof window.cyberslots;
  useAppUpdateStore.setState({ state: null, dialogOpen: false });
  useToastStore.setState({ active: null });
  useTopOverlayStore.setState({
    active: { toast: false, undo: false, settingEffect: false, banner: false, webNotify: false, appUpdate: false },
  });
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  document.querySelectorAll('[data-web-dock-placeholder]').forEach((el) => el.remove());
  vi.useRealTimers();
  setI18nLang('zh');
});

describe('AppUpdateBanner', () => {
  it('没有状态 / 卡片不可见 / 启动蒙层期间 / 详情弹窗打开时都不渲染', () => {
    // 状态与 props 分两次 act 变更时，中间那一拍仍是旧 props（卡片已开）→ 关掉要走离场动画，
    // 所以每次切换后推进过离场时长再断言「不渲染」。
    const settle = (): void => {
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(container.querySelector('[data-app-update-banner]')).toBeNull();
    };

    render(<AppUpdateBanner suppressed={false} />);
    settle();

    setState({ cardVisible: false });
    render(<AppUpdateBanner suppressed={false} />);
    settle();

    setState();
    render(<AppUpdateBanner suppressed />);
    settle();

    setState();
    render(<AppUpdateBanner suppressed={false} />);
    expect(container.querySelector('[data-app-update-banner]')).not.toBeNull();
    act(() => {
      useAppUpdateStore.setState({ dialogOpen: true });
    });
    render(<AppUpdateBanner suppressed={false} />);
    settle();
  });

  it('上屏：标题、版本区间与清洗后的说明摘要（第一条列表项，去掉强调标记）', () => {
    setState();
    render(<AppUpdateBanner suppressed={false} />);
    const card = container.querySelector('[data-app-update-banner]');
    expect(card).not.toBeNull();
    const text = card!.textContent ?? '';
    expect(text).toContain('发现新版本');
    expect(text).toContain('v1.0.2 → v1.0.3');
    expect(text).toContain('engine 新增 https://example.com/a');
    expect(text).not.toContain('<div');
    expect(text).not.toContain('img.shields.io');
    // 非模态：外层 pointer-events-none，不抢焦点
    const outer = container.querySelector('[role="status"]') as HTMLElement;
    expect(outer.className).toContain('pointer-events-none');
    expect(card!.className).toContain('pointer-events-auto');
    expect(document.activeElement).not.toBe(card);
  });

  it('摘要清理 Markdown 链接、图片与分隔线', () => {
    setState({
      release: {
        ...makeState().release!,
        body: '---\n\n- [新增引擎](https://example.com/a) ![shot](https://example.com/s.png)',
      },
    });
    render(<AppUpdateBanner suppressed={false} />);
    const text = container.querySelector('[data-app-update-banner]')!.textContent ?? '';
    expect(text).toContain('新增引擎');
    expect(text).not.toContain('https://example.com/a');
    expect(text).not.toContain('shot');
    expect(text).not.toContain('---');
  });

  it('摘要首行是纯图片时继续取后续正文，不提前返回空', () => {
    setState({
      release: {
        ...makeState().release!,
        body: '![shot](https://example.com/s.png)\n\n后续正文',
      },
    });
    render(<AppUpdateBanner suppressed={false} />);
    expect(container.querySelector('[data-app-update-banner]')!.textContent).toContain('后续正文');
  });

  it('四个决策按钮各自调用对应 IPC；「查看详情」只开弹窗', async () => {
    setState();
    render(<AppUpdateBanner suppressed={false} />);

    await click(container.querySelector('[data-app-update-download]'));
    expect(api.appUpdateOpenDownload).toHaveBeenCalledWith(
      `https://github.com/seeyaSisyphus/cyberslots/releases/download/v1.0.3/${APPIMAGE}`,
    );

    await click(container.querySelector('[data-app-update-later]'));
    expect(api.appUpdateSnooze).toHaveBeenCalledTimes(1);

    await click(container.querySelector('[data-app-update-skip]'));
    expect(api.appUpdateSkip).toHaveBeenCalledWith('1.0.3');

    await click(container.querySelector('[data-app-update-details]'));
    expect(useAppUpdateStore.getState().dialogOpen).toBe(true);
    expect(api.appUpdateOpenDownload).toHaveBeenCalledTimes(1);
  });

  it('当前平台没有可识别安装包时「立即下载」打开发布页', async () => {
    setState({ host: { platform: 'freebsd', arch: 'x64', translated: false } });
    render(<AppUpdateBanner suppressed={false} />);
    await click(container.querySelector('[data-app-update-download]'));
    expect(api.appUpdateOpenDownload).not.toHaveBeenCalled();
    expect(api.appUpdateOpenRelease).toHaveBeenCalledTimes(1);
  });

  it('30 秒后自动收起；悬停期间不倒数，移出后重新计时', async () => {
    setState();
    render(<AppUpdateBanner suppressed={false} />);
    const card = container.querySelector('[data-app-update-banner]') as HTMLElement;

    act(() => {
      vi.advanceTimersByTime(29_000);
    });
    expect(api.appUpdateHideCard).not.toHaveBeenCalled();

    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(api.appUpdateHideCard).not.toHaveBeenCalled();

    act(() => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(29_000);
    });
    expect(api.appUpdateHideCard).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
    });
    expect(api.appUpdateHideCard).toHaveBeenCalledTimes(1);
  });

  it('收起后播离场动画期间内容仍在（不闪空），动画结束才卸载', async () => {
    setState();
    render(<AppUpdateBanner suppressed={false} />);
    await click(container.querySelector('[data-app-update-banner] button[aria-label]'));

    const leaving = container.querySelector('[data-app-update-banner]') as HTMLElement | null;
    expect(leaving, '离场期间节点应仍在').not.toBeNull();
    expect(leaving!.className).toContain('pop-out');
    expect(leaving!.className).toContain('pointer-events-none');
    expect(leaving!.textContent).toContain('发现新版本');

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector('[data-app-update-banner]')).toBeNull();
  });

  it('顶部槽位被 Toast 占用时排队（不渲染、不计时），Toast 退场后上屏', () => {
    setState();
    render(
      <>
        <Toast />
        <AppUpdateBanner suppressed={false} />
      </>,
    );
    expect(container.querySelector('[data-app-update-banner]')).not.toBeNull();

    act(() => {
      showToast({ message: '占用顶部槽位', duration: 0 });
    });
    expect(container.querySelector('[data-app-update-banner]')).toBeNull();
    // 被压住期间不倒数：即便过了 30 秒也不会在用户看到之前就收起
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(api.appUpdateHideCard).not.toHaveBeenCalled();

    act(() => {
      useToastStore.getState().dismiss();
    });
    // Toast 自身也要播完离场动画才让出槽位
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector('[data-app-update-banner]')).not.toBeNull();
    expect(api.appUpdateHideCard).not.toHaveBeenCalled();
  });

  it('悬停时被 Toast 抢占：复位悬停态，重新上屏后仍会在 30 秒收起', async () => {
    setState();
    render(
      <>
        <Toast />
        <AppUpdateBanner suppressed={false} />
      </>,
    );
    const card = container.querySelector('[data-app-update-banner]') as HTMLElement;
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      showToast({ message: '抢占', duration: 0 });
    });
    expect(container.querySelector('[data-app-update-banner]')).toBeNull();

    act(() => {
      useToastStore.getState().dismiss();
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector('[data-app-update-banner]')).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    expect(api.appUpdateHideCard).toHaveBeenCalledTimes(1);
  });

  it('dock 让位：卡片水平范围收窄到 dock 左缘（不压原生视图）', () => {
    const dock = document.createElement('div');
    dock.setAttribute('data-web-dock-placeholder', '');
    dock.getBoundingClientRect = () =>
      ({ left: 800, top: 40, right: 1280, bottom: 700, width: 480, height: 660, x: 800, y: 40, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(dock);
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });

    setState();
    render(<AppUpdateBanner suppressed={false} />);
    const outer = container.querySelector('[role="status"]') as HTMLElement;
    // dockRect 的左缘含 4px 内缩（col-resize 把手恒在原生 view 之下）：1280 − (800 + 4)
    expect(outer.style.right).toBe('476px');

    dock.remove();
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(outer.style.right).toBe('0px');
  });
});
